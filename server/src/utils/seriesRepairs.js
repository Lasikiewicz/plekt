import { cleanString, mediaKeyFor, newestByUpdatedAt } from "./mediaRecordIdentity.js";
import { progressShowTitle, progressProviderIds, profileIdsFilledFromRecord } from "./playbackProgressRepository.js";
import { db, transaction } from "../db.js";
import { getCachedTmdbExternalIdKind } from "./tmdbGateway.js";
import { getCachedTvdbEpisodeKind } from "./tvdbGateway.js";
import { yieldToEventLoop } from "./eventLoop.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";
import {
  normalizeRepairShowTitle, showTitleFromEpisodeTitle, seriesCoordinate,
  IDENTITY_REPAIR_BATCH_SIZE, IDENTITY_REPAIR_YIELD_EVERY,
  seriesIdentityProfilesForShowTitle, seriesIdsForRow, sameProgressGroupRows,
  invalidateSeriesIdentityIndex, idsShareAny,
} from "./historySeriesIdentity.js";

// A restore replaces the rows a repair has already read, so a repair stops as
// soon as one is active. The next scheduled pass does the work instead.
const RESTORE_STARTED = Symbol("restore started");
function stopIfRestoring() {
  if (isAuthoritativeRestoreActive()) throw RESTORE_STARTED;
}
async function yieldUnlessRestoring() {
  await yieldToEventLoop();
  stopIfRestoring();
}
// `whenStopped` gives the result of a pass cut short by a restore.
function stoppedByRestore(pass, whenStopped) {
  return async (...args) => {
    try {
      stopIfRestoring();
      return await pass(...args);
    } catch (error) {
      if (error !== RESTORE_STARTED) throw error;
      invalidateSeriesIdentityIndex();
      return whenStopped();
    }
  };
}

export function createSeriesRepairs({ invalidateHistoryDerivedCaches }) {
  const repairEpisodeSeriesIdentity = stoppedByRestore(repairEpisodeSeriesIdentityPass, () => 0);
  const repairPlaystateEpisodeIdAliases = stoppedByRestore(repairPlaystateEpisodeIdAliasesPass, () => ({
    deleted: 0, rekeyed: 0, conflicts: [], pendingLookups: [], pendingTvdbLookups: [],
  }));

  async function repairEpisodeSeriesIdentityPass() {
    invalidateSeriesIdentityIndex();
    const profilesByShow = new Map();
    const historyRows = db.prepare(
      "SELECT id, media_key, title, show_title, season, episode, imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type = 'episode'",
    ).all();
    for (let index = 0; index < historyRows.length; index += 1) {
      const row = historyRows[index];
      const key = normalizeRepairShowTitle(row.show_title || showTitleFromEpisodeTitle(row.title));
      if (key && !profilesByShow.has(key)) profilesByShow.set(key, seriesIdentityProfilesForShowTitle(key));
      if ((index + 1) % IDENTITY_REPAIR_YIELD_EVERY === 0) await yieldUnlessRestoring();
    }

    const historyUpdateStmt = db.prepare(
      "UPDATE watch_history SET imdb_id = ?, tmdb_id = ?, tvdb_id = ?, media_key = ?, updated_at = ? WHERE id = ?",
    );
    const progressUpdateStmt = db.prepare(
      "UPDATE playback_progress SET imdb_id = ?, tmdb_id = ?, tvdb_id = ?, media_key = ? WHERE media_key = ?",
    );
    const progressDeleteStmt = db.prepare("DELETE FROM playback_progress WHERE media_key = ?");
    const progressRows = db.prepare(
      "SELECT * FROM playback_progress WHERE media_type = 'episode' ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC",
    ).all();
    await yieldUnlessRestoring();
    const now = Date.now();
    const historyRepairs = [];
    for (let index = 0; index < historyRows.length; index += 1) {
      const row = historyRows[index];
      const key = normalizeRepairShowTitle(row.show_title || showTitleFromEpisodeTitle(row.title));
      const ids = seriesIdsForRow(row, profilesByShow.get(key) || []);
      if (ids) {
        const nextKey = mediaKeyFor({ ...row, media_type: "episode", ...ids, imdb_id: ids.imdb, tmdb_id: ids.tmdb, tvdb_id: ids.tvdb });
        if (!(row.imdb_id === (ids.imdb || null) && row.tmdb_id === (ids.tmdb || null)
          && row.tvdb_id === (ids.tvdb || null) && row.media_key === nextKey)) {
          historyRepairs.push({
            ids,
            nextKey,
            id: row.id,
          });
        }
      }
      if ((index + 1) % IDENTITY_REPAIR_YIELD_EVERY === 0) await yieldUnlessRestoring();
    }

    const buckets = new Map();
    for (let index = 0; index < progressRows.length; index += 1) {
      const row = progressRows[index];
      const key = `${normalizeRepairShowTitle(progressShowTitle(row))}|${seriesCoordinate(row)}`;
      if (!key.startsWith("|")) {
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(row);
      }
      if ((index + 1) % IDENTITY_REPAIR_YIELD_EVERY === 0) await yieldUnlessRestoring();
    }

    const progressRepairs = [];
    let progressDuplicatesRemoved = 0;
    for (const rows of buckets.values()) {
      const showKey = normalizeRepairShowTitle(progressShowTitle(rows[0]));
      const profiles = profilesByShow.get(showKey) || [];
      const groups = sameProgressGroupRows(rows, profiles);
      for (const group of groups) {
        if (!group.profile?.ids) continue;
        const winner = group.rows.slice().sort((left, right) => Number(right.updated_at || 0) - Number(left.updated_at || 0))[0];
        const ids = profileIdsFilledFromRecord(group.profile.ids, progressProviderIds(winner));
        const nextKey = mediaKeyFor({ ...winner, media_type: "episode", imdb_id: ids.imdb, tmdb_id: ids.tmdb, tvdb_id: ids.tvdb });
        const deleteKeys = group.rows
          .filter((row) => row.media_key !== winner.media_key)
          .map((row) => row.media_key);
        progressDuplicatesRemoved += deleteKeys.length;
        const idsChanged = ["imdb", "tmdb", "tvdb"].some((provider) => (
          cleanString(winner[`${provider}_id`]) !== cleanString(ids[provider])
        ));
        const shouldUpdate = winner.media_key !== nextKey || idsChanged;
        progressRepairs.push({
          deleteKeys,
          deleteNextKey: shouldUpdate && nextKey !== winner.media_key ? nextKey : "",
          update: shouldUpdate ? {
            imdb: ids.imdb || null,
            tmdb: ids.tmdb || null,
            tvdb: ids.tvdb || null,
            nextKey,
            previousKey: winner.media_key,
          } : null,
        });
      }
      if (progressRepairs.length > 0 && progressRepairs.length % IDENTITY_REPAIR_YIELD_EVERY === 0) await yieldUnlessRestoring();
    }

    for (let offset = 0; offset < historyRepairs.length; offset += IDENTITY_REPAIR_BATCH_SIZE) {
      const batch = historyRepairs.slice(offset, offset + IDENTITY_REPAIR_BATCH_SIZE);
      transaction(() => {
        stopIfRestoring();
        for (const repair of batch) {
          historyUpdateStmt.run(repair.ids.imdb || null, repair.ids.tmdb || null, repair.ids.tvdb || null, repair.nextKey, now, repair.id);
        }
      });
      await yieldUnlessRestoring();
    }

    for (let offset = 0; offset < progressRepairs.length; offset += IDENTITY_REPAIR_BATCH_SIZE) {
      const batch = progressRepairs.slice(offset, offset + IDENTITY_REPAIR_BATCH_SIZE);
      transaction(() => {
        stopIfRestoring();
        for (const repair of batch) {
          for (const key of repair.deleteKeys) progressDeleteStmt.run(key);
          if (repair.deleteNextKey) progressDeleteStmt.run(repair.deleteNextKey);
          if (repair.update) {
            progressUpdateStmt.run(
              repair.update.imdb,
              repair.update.tmdb,
              repair.update.tvdb,
              repair.update.nextKey,
              repair.update.previousKey,
            );
          }
        }
      });
      await yieldUnlessRestoring();
    }

    const historyFixed = historyRepairs.length;
    const progressFixed = progressRepairs.filter((repair) => repair.update).length;

    invalidateSeriesIdentityIndex();
    if (historyFixed || progressFixed || progressDuplicatesRemoved) {
      await invalidateHistoryDerivedCaches("repairEpisodeSeriesIdentity");
      console.log(
        `[dataRepo] repairEpisodeSeriesIdentity: repaired ${historyFixed} watch record(s), rekeyed ${progressFixed} resume position(s), removed ${progressDuplicatesRemoved} duplicate resume alias(es)`,
      );
    }
    return historyFixed + progressFixed + progressDuplicatesRemoved;
  }

  // The one proven profile an episode-id playstate row belongs to, or null.
  // Every IMDb/TVDB id on the row must have a cached TMDB `find` answer; the ids
  // must resolve as episodes (a `tv_results` hit means the row really is keyed
  // on a series), all of the same show, at the row's own coordinate, and that
  // show's TMDB id must belong to exactly one proven profile for the title.
  //
  // Tier 2, for rows tier 1 cannot prove (TMDB `find` empty, a TMDB coordinate
  // that differs from TVDB aired order, or a profile with no TMDB id): the row's
  // TVDB id, looked up as a TVDB episode, must name exactly one profile's TVDB
  // series id at the row's coordinate. It is consulted only once every TMDB
  // answer is cached, never overrides a `series` answer, and never accepts a
  // TMDB episode answer that names another show than the profile's TMDB id.
  function provenPlaystateAliasProfile(row, profiles, { findCached, tvdbCached, pendingLookups, pendingTvdbLookups }) {
    const answers = [];
    let missing = false;
    for (const [provider, source] of [["imdb", "imdb_id"], ["tvdb", "tvdb_id"]]) {
      const id = cleanString(row[`${provider}_id`]);
      if (!id) continue;
      const answer = findCached(source, id);
      if (answer) {
        answers.push(answer);
      } else {
        missing = true;
        pendingLookups.set(`${source}:${id.toLowerCase()}`, { source, id });
      }
    }
    if (missing || answers.some((answer) => answer.kind === "series")) return null;
    const episodes = answers.filter((answer) => answer.kind === "episode");
    const season = Number(row.season);
    const episode = Number(row.episode);
    const showIds = new Set(episodes.map((answer) => String(answer.showId || "")));
    if (episodes.length && showIds.size === 1
      && episodes.every((answer) => Number(answer.season) === season && Number(answer.episode) === episode)) {
      const [showId] = showIds;
      const matches = profiles.filter((profile) => profile.ids.tmdb && String(profile.ids.tmdb) === showId);
      if (matches.length === 1) return matches[0];
      if (!matches.length) {
        const bridged = bridgedPlaystateAliasProfile(showId, profiles, { findCached, pendingLookups });
        if (bridged) return bridged;
      }
    }

    const tvdbId = cleanString(row.tvdb_id);
    if (!tvdbId) return null;
    const tvdbAnswer = tvdbCached(tvdbId);
    if (!tvdbAnswer) {
      pendingTvdbLookups.set(tvdbId, { id: tvdbId });
      return null;
    }
    if (tvdbAnswer.kind !== "episode") return null;
    if (Number(tvdbAnswer.season) !== season || Number(tvdbAnswer.episode) !== episode) return null;
    const matches = profiles.filter((profile) => profile.ids.tvdb && String(profile.ids.tvdb) === String(tvdbAnswer.seriesId));
    if (matches.length !== 1) return null;
    const [profile] = matches;
    if (profile.ids.tmdb && episodes.some((answer) => String(answer.showId || "") !== String(profile.ids.tmdb))) return null;
    return profile;
  }

  // Tier 3, the profile id bridge: when TMDB names a show no profile's TMDB id
  // matches, a profile with no TMDB id is that show when one of its own IMDb/TVDB
  // series ids resolves under `tv_results` to the same show and none resolves to
  // anything else. Exactly one profile must bridge, and every candidate's ids
  // must be cached (uncached ones are queued). A profile that carries a TMDB id
  // is never bridged: one that disagrees with `find` (the Kin case) is the user's
  // call, not a proof.
  function bridgedPlaystateAliasProfile(showId, profiles, { findCached, pendingLookups }) {
    let pending = false;
    const bridged = [];
    for (const profile of profiles) {
      if (profile.ids.tmdb) continue;
      const answers = [];
      for (const [provider, source] of [["imdb", "imdb_id"], ["tvdb", "tvdb_id"]]) {
        const id = cleanString(profile.ids[provider]);
        if (!id) continue;
        const answer = findCached(source, id);
        if (answer) {
          answers.push(answer);
        } else {
          pending = true;
          pendingLookups.set(`${source}:${id.toLowerCase()}`, { source, id });
        }
      }
      const sameShow = (answer) => answer.kind === "series" && String(answer.showId || "") === showId;
      if (answers.some(sameShow) && answers.every((answer) => answer.kind === "none" || sameShow(answer))) {
        bridged.push(profile);
      }
    }
    return !pending && bridged.length === 1 ? bridged[0] : null;
  }

  // Episode playstate rows keyed on the episode's own ids instead of its show's
  // (plan/active/playstate-episode-id-repair/plan.md). Decision 34 rightly stops the local
  // repair from folding them, so each alias is proven by an exact TMDB `find`
  // lookup of its own ids (bridged by the profile's own ids when the profile has
  // no TMDB id, tier 3), or failing that a TVDB episode lookup (tier 2), read
  // from the gateway caches only (no outbound call; uncached ids are returned
  // for the background lookup job). A proven alias is
  // deleted when the show-keyed row is at least as new or agrees with it, and
  // rekeyed onto the show when no show-keyed row exists. A newer alias whose
  // state conflicts is never auto-resolved; it is returned for the user.
  async function repairPlaystateEpisodeIdAliasesPass({
    findCached = getCachedTmdbExternalIdKind,
    tvdbCached = getCachedTvdbEpisodeKind,
    skipKeys = new Set(), // rows the user marked "Different show" (playstateAliasReview.js)
  } = {}) {
    invalidateSeriesIdentityIndex();
    const rows = db.prepare("SELECT * FROM playstate WHERE media_type = 'episode'").all().filter((row) => !skipKeys.has(row.media_key));
    const byShowCoordinate = new Map();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const showKey = normalizeRepairShowTitle(showTitleFromEpisodeTitle(row.title));
      const coordinate = seriesCoordinate(row);
      if (showKey && coordinate) {
        const key = `${showKey}|${coordinate}`;
        if (!byShowCoordinate.has(key)) byShowCoordinate.set(key, { showKey, rows: [] });
        byShowCoordinate.get(key).rows.push(row);
      }
      if ((index + 1) % IDENTITY_REPAIR_YIELD_EVERY === 0) await yieldUnlessRestoring();
    }

    const pendingLookups = new Map();
    const pendingTvdbLookups = new Map();
    const proof = { findCached, tvdbCached, pendingLookups, pendingTvdbLookups };
    const conflicts = [];
    const deleteKeys = [];
    const rekeys = [];
    // A rekey never lands on a key another row (another title spelling, a
    // dismissed row) already holds; such a row is left for the next pass.
    const takenKeys = new Set(db.prepare("SELECT media_key FROM playstate").pluck().all());
    let groupIndex = 0;
    for (const { showKey, rows: group } of byShowCoordinate.values()) {
      groupIndex += 1;
      if (groupIndex % IDENTITY_REPAIR_YIELD_EVERY === 0) await yieldUnlessRestoring();
      const profiles = seriesIdentityProfilesForShowTitle(showKey);
      if (!profiles.length) continue;
      const aliasesByProfile = new Map();
      for (const row of group) {
        const rowIds = progressProviderIds(row);
        if (profiles.some((profile) => idsShareAny(rowIds, profile.ids))) continue;
        // An id-less `episode:S:E:title:` row (phase 5 step 2) is proven by its
        // title alone when the title has exactly one profile; with several
        // (Scrubs and Scrubs (2026)) it is left for the Maintenance card.
        const idless = !rowIds.imdb && !rowIds.tmdb && !rowIds.tvdb;
        const profile = idless
          ? (profiles.length === 1 ? profiles[0] : null)
          : provenPlaystateAliasProfile(row, profiles, proof);
        if (!profile) continue;
        if (!aliasesByProfile.has(profile)) aliasesByProfile.set(profile, []);
        aliasesByProfile.get(profile).push(row);
      }
      for (const [profile, aliases] of aliasesByProfile) {
        const seriesKey = mediaKeyFor({
          media_type: "episode",
          season: aliases[0].season,
          episode: aliases[0].episode,
          imdb_id: profile.ids.imdb,
          tmdb_id: profile.ids.tmdb,
          tvdb_id: profile.ids.tvdb,
        });
        const siblings = group.filter((row) => idsShareAny(progressProviderIds(row), profile.ids));
        const ordered = aliases.slice().sort((left, right) => Number(right.updated_at || 0) - Number(left.updated_at || 0));
        let series = siblings.find((row) => row.media_key === seriesKey) || newestByUpdatedAt(siblings);
        if (!series) {
          if (takenKeys.has(seriesKey)) continue;
          takenKeys.add(seriesKey);
          series = ordered.shift();
          rekeys.push({ previousKey: series.media_key, nextKey: seriesKey, ids: profile.ids });
        }
        for (const alias of ordered) {
          if (Number(alias.updated_at || 0) <= Number(series.updated_at || 0) || alias.state === series.state) {
            deleteKeys.push(alias.media_key);
          } else {
            conflicts.push({
              title: alias.title,
              aliasKey: alias.media_key,
              aliasState: alias.state,
              aliasUpdatedAt: Number(alias.updated_at || 0),
              seriesKey: series.media_key,
              seriesState: series.state,
              seriesUpdatedAt: Number(series.updated_at || 0),
            });
          }
        }
      }
    }

    if (deleteKeys.length || rekeys.length) {
      const deleteStmt = db.prepare("DELETE FROM playstate WHERE media_key = ?");
      const rekeyStmt = db.prepare("UPDATE playstate SET media_key = ?, imdb_id = ?, tmdb_id = ?, tvdb_id = ? WHERE media_key = ?");
      transaction(() => {
        stopIfRestoring();
        for (const key of deleteKeys) deleteStmt.run(key);
        for (const rekey of rekeys) {
          rekeyStmt.run(rekey.nextKey, rekey.ids.imdb || null, rekey.ids.tmdb || null, rekey.ids.tvdb || null, rekey.previousKey);
        }
      });
      await invalidateHistoryDerivedCaches("repairPlaystateEpisodeIdAliases");
      console.log(
        `[dataRepo] repairPlaystateEpisodeIdAliases: removed ${deleteKeys.length} episode-id or title-keyed playstate alias(es), rekeyed ${rekeys.length}; ${conflicts.length} conflicting alias(es) left for review`,
      );
    }
    invalidateSeriesIdentityIndex();
    return {
      deleted: deleteKeys.length,
      rekeyed: rekeys.length,
      conflicts,
      pendingLookups: [...pendingLookups.values()],
      pendingTvdbLookups: [...pendingTvdbLookups.values()],
    };
  }

  return { repairEpisodeSeriesIdentity, provenPlaystateAliasProfile, repairPlaystateEpisodeIdAliases };
}
