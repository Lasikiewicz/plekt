import {
  cleanString, normalizeMediaType, showTitleFrom, progressProfileForIds,
  disagreesWithSoleProfile,
} from "./mediaRecordIdentity.js";
import { progressProviderIds, profileIdsFilledFromRecord } from "./playbackProgressRepository.js";
import { db } from "../db.js";
import { createPerUserState } from "./perUserState.js";
import { titleKeyWithAsciiPart } from "./titleMatch.js";

export function normalizeRepairShowTitle(value = "") {
  return titleKeyWithAsciiPart(String(value || "").replace(/\s*\((?:19|20)\d\d\)\s*$/, ""));
}

export function showTitleFromEpisodeTitle(value = "") {
  return String(value || "").replace(/\s*-\s*S\d+E\d+.*$/i, "");
}

export function seriesCoordinate(row = {}) {
  const season = Number(row.season);
  const episode = Number(row.episode);
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode <= 0) return "";
  return `${season}:${episode}`;
}

function seriesIdValue(row = {}, provider = "") {
  return cleanString(row[`${provider}_id`]);
}

function mergeSeriesProfile(target, source) {
  for (const entry of source.entries) target.entries.push(entry);
  for (const provider of ["imdb", "tmdb", "tvdb"]) {
    const ids = new Map(target.idCounts[provider]);
    for (const [id, coordinates] of source.idCounts[provider]) {
      const existing = ids.get(id) || new Set();
      for (const coordinate of coordinates) existing.add(coordinate);
      ids.set(id, existing);
    }
    target.idCounts[provider] = ids;
  }
}

function buildSeriesIdentityProfiles() {
  const rows = db.prepare(
    // Unary plus: read the table in stored order, not one scattered row at a time through the type index.
    "SELECT title, show_title, season, episode, imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE +media_type = 'episode'",
  ).all();
  const byShow = new Map();
  for (const row of rows) {
    const showKey = normalizeRepairShowTitle(row.show_title || showTitleFromEpisodeTitle(row.title));
    const coordinate = seriesCoordinate(row);
    if (!showKey || !coordinate) continue;
    if (!byShow.has(showKey)) byShow.set(showKey, []);
    byShow.get(showKey).push({ row, showKey, coordinate });
  }

  const result = new Map();
  for (const [showKey, entries] of byShow) {
    const globalIdCounts = new Map();
    for (const entry of entries) {
      for (const provider of ["imdb", "tmdb", "tvdb"]) {
        const id = seriesIdValue(entry.row, provider);
        if (!id) continue;
        const key = `${provider}:${id.toLowerCase()}`;
        if (!globalIdCounts.has(key)) globalIdCounts.set(key, new Set());
        globalIdCounts.get(key).add(entry.coordinate);
      }
    }

    const profiles = [];
    for (const entry of entries) {
      const provenIds = ["imdb", "tmdb", "tvdb"]
        .map((provider) => {
          const id = seriesIdValue(entry.row, provider);
          const count = id ? globalIdCounts.get(`${provider}:${id.toLowerCase()}`)?.size || 0 : 0;
          return count > 1 ? { provider, id } : null;
        })
        .filter(Boolean);
      if (!provenIds.length) continue;

      const matching = profiles.filter((profile) => provenIds.some(({ provider, id }) => (
        profile.idCounts[provider].has(id)
      )));
      const profile = matching[0] || {
        entries: [],
        idCounts: { imdb: new Map(), tmdb: new Map(), tvdb: new Map() },
      };
      for (const other of matching.slice(1)) {
        mergeSeriesProfile(profile, other);
        const index = profiles.indexOf(other);
        if (index >= 0) profiles.splice(index, 1);
      }
      for (const { provider, id } of provenIds) {
        const coordinates = profile.idCounts[provider].get(id) || new Set();
        coordinates.add(entry.coordinate);
        profile.idCounts[provider].set(id, coordinates);
      }
      profile.entries.push(entry);
      if (!profiles.includes(profile)) profiles.push(profile);
    }

    const shaped = profiles.map((profile) => {
      const ids = {};
      for (const provider of ["imdb", "tmdb", "tvdb"]) {
        const candidates = [...profile.idCounts[provider].entries()]
          .sort((left, right) => right[1].size - left[1].size || left[0].localeCompare(right[0]));
        if (candidates.length && (candidates.length === 1 || candidates[0][1].size > candidates[1][1].size)) {
          ids[provider] = candidates[0][0];
        } else {
          ids[provider] = "";
        }
      }
      return {
        ids: { imdb: ids.imdb || "", tmdb: ids.tmdb || "", tvdb: ids.tvdb || "" },
        entries: profile.entries,
      };
    }).filter((profile) => Object.values(profile.ids).some(Boolean));
    if (shaped.length) result.set(showKey, shaped);
  }
  return result;
}

const SERIES_IDS_CACHE_TTL_MS = 60_000;
// One index per user data folder: a module-level index built for one user was
// served to every other user for 60 seconds (10 November 2026 audit, step 2).
const seriesIdentityIndexCache = createPerUserState(() => ({ expiresAt: 0, values: new Map() }), { maxEntries: 8 });
const IDENTITY_REPAIR_BATCH_SIZE = 100;
const IDENTITY_REPAIR_YIELD_EVERY = 100;

// True when stored history proves two or more shows share this title, so a
// title-and-coordinate match would be ambiguous. Built fresh, not from the
// 60 s index cache: it guards one explicit user action.
export function showTitleNamesSeveralShows(showTitle = "") {
  const key = normalizeRepairShowTitle(showTitle);
  if (!key) return false;
  return (buildSeriesIdentityProfiles().get(key) || []).length > 1;
}

export function seriesIdentityProfilesForShowTitle(showTitle = "") {
  const key = normalizeRepairShowTitle(showTitle);
  if (!key) return [];
  const index = seriesIdentityIndexCache();
  if (index.expiresAt <= Date.now()) {
    index.values = buildSeriesIdentityProfiles();
    index.expiresAt = Date.now() + SERIES_IDS_CACHE_TTL_MS;
  }
  return index.values.get(key) || [];
}

// Two episode records under one show title describe different shows when their
// ids resolve to two different proven series profiles for that title ("Scrubs -
// S01E04" is both the 2001 show and the 2026 reboot), or when one matches the
// sole profile and the other disagrees with it (entry 34). Title and coordinate
// alias matching must not cross them: a clear or watch of one show wrote the
// other's playstate and deleted its history rows. When neither side resolves to
// a proven profile (a show watched only once has none), two records whose
// TMDB and TVDB ids both disagree and that share no id are two shows as well:
// a UK "The Assembly" unwatch otherwise superseded the Australian show's only
// watch. Missing ids, a single mismatched id, or an IMDb-only disagreement
// (the id providers leak from the episode) never split, so rematch aliases
// still converge.
function episodeRecordsNameDifferentShows(showTitle = "", leftIds = {}, rightIds = {}) {
  const profiles = seriesIdentityProfilesForShowTitle(showTitle);
  const left = progressProfileForIds(leftIds, profiles);
  const right = progressProfileForIds(rightIds, profiles);
  if (!left && !right) return unprovenSeriesIdsConflict(leftIds, rightIds);
  if (profiles.length === 1) {
    const [profile] = profiles;
    return Boolean((left && disagreesWithSoleProfile(rightIds, profile))
      || (right && disagreesWithSoleProfile(leftIds, profile)));
  }
  return Boolean(left && right && left !== right);
}

// Both sides must carry a full TMDB and TVDB series identity that disagrees on
// each: a row with one mismatched id (a wrong library match) still converges.
function unprovenSeriesIdsConflict(leftIds = {}, rightIds = {}) {
  const same = (provider) => leftIds[provider] && rightIds[provider]
    && leftIds[provider].toLowerCase() === rightIds[provider].toLowerCase();
  if (["imdb", "tmdb", "tvdb"].some(same)) return false;
  return ["tmdb", "tvdb"].every((provider) => leftIds[provider] && rightIds[provider]);
}

function mediaIdsForShowMatch(media = {}) {
  const ids = media.ids || {};
  return {
    imdb: cleanString(media.imdb_id || ids.imdb),
    tmdb: cleanString(media.tmdb_id || ids.tmdb),
    tvdb: cleanString(media.tvdb_id || ids.tvdb),
  };
}

function seriesIdsForRow(row = {}, profiles = []) {
  const ids = progressProviderIds(row);
  if (profiles.length === 1) return disagreesWithSoleProfile(ids, profiles[0]) ? null : profiles[0].ids;
  return progressProfileForIds(ids, profiles)?.ids || null;
}

function sameProgressGroupRows(rows = [], profiles = []) {
  if (!rows.length) return [];
  const groups = [];
  for (const row of rows) {
    const rowIds = progressProviderIds(row);
    const profile = progressProfileForIds(rowIds, profiles);
    const disagrees = profiles.length === 1 && disagreesWithSoleProfile(rowIds, profiles[0]);
    let group = profile ? groups.find((candidate) => candidate.profile === profile) : null;
    if (!group && !profile && disagrees) {
      group = groups.find((candidate) => candidate.disagrees && candidate.rows.some((other) => (
        ["tmdb", "tvdb"].some((provider) => rowIds[provider] && progressProviderIds(other)[provider] === rowIds[provider])
      )));
      if (!group) {
        group = { profile: null, disagrees: true, rows: [] };
        groups.push(group);
      }
    }
    if (!group && !profile && profiles.length === 1) {
      // A title with one proven series identity is safe to repair even when
      // every stored progress row contains only an episode-level id.
      group = groups.find((candidate) => candidate.profile === profiles[0]);
      if (!group) {
        group = { profile: profiles[0], rows: [] };
        groups.push(group);
      }
    }
    if (!group) {
      group = { profile: profile || null, rows: [] };
      groups.push(group);
    }
    group.rows.push(row);
  }
  if (profiles.length === 1) {
    const identified = groups.find((group) => group.profile === profiles[0]);
    const unresolved = groups.filter((group) => !group.profile && !group.disagrees);
    if (identified && unresolved.length) {
      for (const group of unresolved) identified.rows.push(...group.rows);
      return groups.filter((group) => !unresolved.includes(group));
    }
  }
  return groups;
}

export function invalidateSeriesIdentityIndex() {
  const index = seriesIdentityIndexCache();
  index.expiresAt = 0;
  index.values = new Map();
}

// Read-side identity lookup used by artwork and progress routes. It returns an
// id set only when the title maps to one proven series; ambiguous same-title
// reboots intentionally fall back to title/provider artwork resolution.
export function seriesIdsForShowTitle(showTitle) {
  const rawTitle = cleanString(showTitle);
  const resolvedTitle = /\s+-\s+S\d{1,3}E\d{1,3}(?:\s+-\s+.*)?$/i.test(rawTitle)
    ? showTitleFrom(rawTitle)
    : rawTitle;
  const profiles = seriesIdentityProfilesForShowTitle(resolvedTitle);
  return profiles.length === 1 ? { ...profiles[0].ids } : null;
}

// The series ids an episode media object should carry, by the rule the
// scheduled repair applies to history (seriesIdsForRow): the title's proven
// profile, unless the object's own TMDB/TVDB ids disagree with a sole profile
// (decision 34). Null when no profile applies.
export function seriesIdsForEpisodeMedia(media = {}) {
  if (normalizeMediaType(media.media_type || media.mediaType || media.type) !== "episode") return null;
  const showTitle = media.show_title || media.showTitle || showTitleFromEpisodeTitle(media.title);
  const profiles = seriesIdentityProfilesForShowTitle(showTitle);
  const ids = mediaIdsForShowMatch(media);
  const profileIds = seriesIdsForRow({ imdb_id: ids.imdb, tmdb_id: ids.tmdb, tvdb_id: ids.tvdb }, profiles);
  return profileIds ? profileIdsFilledFromRecord(profileIds, ids) : null;
}

export function idsShareAny(left = {}, right = {}) {
  return ["imdb", "tmdb", "tvdb"].some((provider) => (
    left[provider] && right[provider] && left[provider].toLowerCase() === right[provider].toLowerCase()
  ));
}

export {
  IDENTITY_REPAIR_BATCH_SIZE, IDENTITY_REPAIR_YIELD_EVERY, seriesIdsForRow,
  sameProgressGroupRows, episodeRecordsNameDifferentShows, mediaIdsForShowMatch,
};
