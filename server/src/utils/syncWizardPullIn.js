import { groupReconciliationRecords, resolveReconciliationState } from "./reconciliationIdentity.js";
import { reconciliationRecordsFromSnapshot } from "./reconciliationSnapshot.js";
import { getDataVersion, refreshDataVersion } from "../db.js";
import { isImplausibleWatchDate } from "./watchDatePlausibility.js";
import { loadMediaConfig } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import {
  findWatchedByAnyMediaKeySync, getCanonicalWatchState, insertWatchRecord, invalidateHistoryDerivedCaches, mediaKeyFor, mediaToWatchRecord,
  supersedeUnwatchedTransitionsForRecordSync, upsertPlaystateForMedia,
} from "./dataRepo.js";
import { assertOrderInsert } from "./episodeOrder.js";
import { fileEpisodes } from "./sharedEpisodeFiles.js";
import { enqueueWizardManualWatchReview, getPendingWizardReview, hasPendingReviewForConnection, wizardItemStateToken, wizardReviewPlaystateWatched } from "./manualWatchReview.js";
import { settledDispatchTelemetry } from "./trackers/telemetry.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { defaultProviderOps } from "./syncWizardProviderOps.js";
import { conflictingOwnIdsUnresolved, listConflictingOwnIds } from "./conflictingOwnIds.js";
import { countByReason, identityLabel, plektRecordIndex, summarizeCouldntMatch, unresolvedSample } from "./syncWizardUnresolved.js";
import { fencedWizardWrite } from "./syncWizardStore.js";
import { lockedMatchKeys } from "./syncWizardLockIn.js";
import { MATCH_ACTION_KIND, matchOnServerAction } from "./syncWizardMatchCore.js";
import { createMatchHandlers as createPlexMatch } from "./syncWizardMatchPlex.js";
import { createJellyfinMatchHandlers } from "./syncWizardMatchJellyfin.js";
import { createEmbyMatchHandlers } from "./syncWizardMatchEmby.js";
import { fillPlexEpisodeIds, loadAlternateOrders, placeOnAired } from "./syncWizardOrderCoordinates.js";
import { coordKey, identityMergePlans, mergeExplain, newestPlaystate, ownPlektRecords, ownTitleWatches, wrongMatchActions, wrongMatchExplain } from "./syncWizardIdentityFixes.js";
import { createMergeHandlers, MERGE_ACTION_KIND } from "./syncWizardIdentityMerge.js";

// Pull in: Plekt is the source of truth, so a server's watched items flow into Plekt and
// nothing else does. A server's unwatched or absent items never change Plekt.
//
// Decisions (user, 8 December 2026):
//  - A server watch meeting ANY current Plekt unwatch (playstate unwatched, whatever its
//    last_source, including a watch newer than the unwatch) is queued to Manual Review.
//  - An uncertain identity match is queued to Manual Review when a server has it watched and
//    Plekt does not. Items with no verified ID are not queued; they are reported unresolved.
//  - (9 December 2026) Queueing to Manual Review is automatic: the stage job applies the
//    `queue_review` actions itself right after the preview is built (no approval). Approve and
//    apply cover the imports only.

// Reasons that mean "the identity is not certain", from group flags and ambiguous sets.
export const UNCERTAIN_FLAG_REASONS = Object.freeze(["ambiguous_same_title", "alternate_episode_order", "episode_series_id_mismatch"]);
export const UNCERTAIN_SET_REASONS = Object.freeze(["conflicting_verified_ids", "unclassified_id_scope"]);
export { MAX_STORED_UNRESOLVED as MAX_SUMMARY_UNRESOLVED } from "./syncWizardUnresolved.js";
// Per server, unresolved counts by reason (complete, unlike the stored sample).
const unresolvedByServer = (list) => { const servers = {}; for (const entry of list) (servers[entry.connectionId] ||= []).push(entry); return Object.fromEntries(Object.entries(servers).map(([id, entries]) => [id, countByReason(entries)])); };

const pad = (value) => String(value).padStart(2, "0");
const isProviderPlaystate = (record) => record.source === "provider" && record.kind === "playstate";

// Plekt's current state for the records of ONE item: playstate before history, and the newest playstate row decides
// (Plekt can hold a stale second row for one episode under an older key). A tie is unwatched, so it still asks.
export function plektStateOf(records) {
  const plekt = records.filter((record) => record.source === "plekt");
  const newest = newestPlaystate(plekt);
  if (newest) return newest;
  return resolveReconciliationState(plekt, { mode: "plekt" }).state || null;
}

// A conflicting-ID set holds several titles, so any unwatched one keeps the whole set from counting as watched.
export const setStateOf = (records) => (records.some((record) => record.source === "plekt" && record.kind === "playstate" && record.state === "unwatched") ? "unwatched" : plektStateOf(records));

function serverSides(records) {
  const sides = new Map();
  for (const record of records.filter(isProviderPlaystate)) {
    const side = sides.get(record.connectionId) || sides.set(record.connectionId, {
      connectionId: record.connectionId, provider: record.provider || "", itemIds: [], watchedItemIds: [], copies: [], libraryIds: [], lastPlayedAt: 0, releaseDate: null, record: null,
    }).get(record.connectionId);
    side.itemIds.push(String(record.itemId));
    for (const libraryId of record.libraryIds || []) if (!side.libraryIds.includes(String(libraryId))) side.libraryIds.push(String(libraryId));
    side.copies.push(...(record.copies || []).map(String));
    if (record.state === "watched") {
      side.watchedItemIds.push(String(record.itemId));
      side.lastPlayedAt = Math.max(side.lastPlayedAt, Number(record.lastPlayedAt) || 0);
      side.releaseDate ||= record.releaseDate || null;
      side.record ||= record;
    }
  }
  return [...sides.values()].filter((side) => side.watchedItemIds.length).sort((a, b) => a.connectionId.localeCompare(b.connectionId));
}

// A server lists a file holding several episodes as its first one. Each other
// episode of a watched file gets its own record, without the first one's ids.
function otherEpisodesOfFile(record) {
  const media = record.media || {};
  if (record.state !== "watched" || media.type !== "episode" || media.season == null) return [];
  return fileEpisodes(media).slice(1).map((episode) => {
    const { episodeIds: _ids, episodeEnd: _end, ...shared } = media;
    return { ...record, media: { ...shared, episode } };
  });
}

// A server record moved to aired numbers (syncWizardOrderCoordinates) keeps the server's own numbers for
// its import or review: those are what the server item and the episode-order resolver work from.
function buildMedia({ type, season: groupSeason, episode: groupEpisode, ids, record }) {
  const name = String(record.media?.title || "").trim();
  const episodeLike = type === "episode";
  const season = record.media?.serverSeason ?? groupSeason;
  const episode = record.media?.serverEpisode ?? groupEpisode;
  return {
    type, title: episodeLike ? `${name} - S${pad(season)}E${pad(episode)}` : name,
    ...(episodeLike ? { showTitle: name, season: Number(season), episode: Number(episode) } : {}),
    ids: { ...(ids || {}) }, isValid: true,
  };
}

// Per server: watched episodes with a known play date, found by any shared series ID, so an
// undated episode can borrow the date of its neighbour on the same server.
function siblingIndex(inventories) {
  const index = new Map();
  for (const inventory of inventories) {
    const byToken = new Map();
    for (const record of inventory.records) {
      if (!isProviderPlaystate(record) || record.state !== "watched" || !(Number(record.lastPlayedAt) > 0)) continue;
      const media = record.media || {};
      if (String(media.type) !== "episode" || media.season == null || media.episode == null) continue;
      for (const [namespace, value] of Object.entries(media.ids || {})) {
        const token = `${namespace}:${String(value).toLowerCase()}`;
        (byToken.get(token) || byToken.set(token, []).get(token)).push({ season: Number(media.season), episode: Number(media.episode), at: Number(record.lastPlayedAt) });
      }
    }
    index.set(inventory.connectionId, byToken);
  }
  return index;
}

// The date an import is stamped with, and where it came from: a server's own last play, else the
// movie's release date, else (episodes) the nearest preceding then following watched episode of the
// same show on the same server. null means undated: it goes to Manual Review instead.
export function resolveImportDate({ group, sides, siblings }) {
  const played = Math.max(...sides.map((side) => side.lastPlayedAt));
  if (played > 0) return { at: played, source: "server_last_played" };
  if (group.type === "movie") {
    for (const side of sides) {
      const released = Date.parse(side.releaseDate || "");
      if (Number.isFinite(released) && released > 0) return { at: released, source: "release_date" };
    }
    return null;
  }
  const position = (entry) => entry.season * 100000 + entry.episode;
  const mine = position(group);
  const tokens = Object.entries(group.ids).map(([namespace, value]) => `${namespace}:${String(value).toLowerCase()}`);
  for (const side of sides) {
    const byToken = siblings.get(side.connectionId);
    if (!byToken) continue;
    let before;
    let after;
    let beforePosition = -Infinity;
    let afterPosition = Infinity;
    // The first copy wins equal positions, in the same token and inventory order as the lookup.
    for (const token of tokens) {
      for (const entry of byToken.get(token) || []) {
        const coordinate = position(entry);
        if (coordinate < mine && (!before || coordinate > beforePosition)) {
          before = entry;
          beforePosition = coordinate;
        } else if (coordinate > mine && (!after || coordinate < afterPosition)) {
          after = entry;
          afterPosition = coordinate;
        }
      }
    }
    if (before) return { at: before.at, source: "preceding_episode" };
    if (after) return { at: after.at, source: "following_episode" };
  }
  return null;
}

// Neighbour-episode dates are copies of real plays; a server's last play and the release date are checked.
function hasImplausibleImportDate(dated, sides) {
  if (dated.source !== "server_last_played" && dated.source !== "release_date") return false;
  const releaseDate = sides.map((side) => side.releaseDate).find(Boolean) || "";
  return isImplausibleWatchDate(new Date(dated.at).toISOString(), releaseDate, null, { observed: dated.source === "server_last_played" });
}

// Each server's review keeps that server's own numbers: one group can hold a server's DVD numbers moved
// to aired beside another server's numbers that needed no move (or could not be moved).
function mediaForSide(side, media) {
  const own = side.record?.media;
  if (media.type !== "episode" || !own) return media;
  const season = Number(own.serverSeason ?? own.season);
  const episode = Number(own.serverEpisode ?? own.episode);
  if (season === media.season && episode === media.episode) return media;
  return { ...media, season, episode, title: `${media.showTitle} - S${pad(season)}E${pad(episode)}` };
}

const idKey = (media) => `${media.type}:${media.season ?? ""}:${media.episode ?? ""}:${Object.entries(media.ids || {}).sort().map(([k, v]) => `${k}=${v}`).join(",")}`;
const isoOrNull = (ms) => (ms > 0 ? new Date(ms).toISOString() : null);

/**
 * Pure: turns the snapshot plus complete inventories into import actions, review actions and
 * unresolved items. Performs no reads or writes of its own.
 */
export function planPullIn({ snapshot, inventories: listed, hasPendingReview = () => false, placementProblem = () => null, blockedOwnIds = [], orders = null, lockedKeys = new Set() }) {
  // A file claiming more episodes than can be checked adds none.
  const scanned = listed.map((inventory) => ({ ...inventory, records: inventory.records.flatMap((record) => [record,
    ...(fileEpisodes(record.media || {}).claimedEnd ? [] : otherEpisodesOfFile(record))]) }));
  // Shows Plekt keeps in an alternate order: server episodes are compared at their aired numbers.
  const inventories = orders?.size ? scanned.map((inventory) => ({ ...inventory, records: inventory.records.map((record) => placeOnAired(record, orders)) })) : scanned;
  const records = [
    ...reconciliationRecordsFromSnapshot(snapshot),
    ...inventories.flatMap((inventory) => inventory.records.map((record) => ({ ...record, provider: inventory.provider }))),
  ];
  const tooLong = new Map();
  for (const inventory of listed) {
    for (const { state, itemId, media } of inventory.records) {
      if (state !== "watched" || !fileEpisodes(media || {}).claimedEnd) continue;
      tooLong.set(`${inventory.connectionId}:${itemId}`, { reason: "file_too_long", connectionId: inventory.connectionId, title: media.title || "", season: media.season ?? null, episode: media.episode ?? null });
    }
  }
  // Grouping and "first record wins" choices depend on input order; sorting makes the same
  // inputs always build the same preview.
  const recordOrder = (record) => [record.provider, record.connectionId, record.itemId, record.media?.type, record.media?.title, record.media?.season, record.media?.episode, record.state].map((part) => String(part ?? "")).join("");
  records.sort((a, b) => { const x = recordOrder(a); const y = recordOrder(b); return x < y ? -1 : x > y ? 1 : 0; });
  const grouped = groupReconciliationRecords(records);
  const flags = new Map();
  for (const flag of grouped.flagged) {
    if (!UNCERTAIN_FLAG_REASONS.includes(flag.reason)) continue;
    for (const group of flag.groups) (flags.get(group) || flags.set(group, new Set()).get(group)).add(flag.reason);
  }
  const siblings = siblingIndex(inventories);
  const imports = [];
  const reviews = [];
  const unresolved = [];
  const matches = [];
  const seen = new Set();
  const counts = { groups: grouped.groups.length, alreadyQueued: 0, unresolved: 0 };
  const queueReviews = (sides, groupMedia, kind, reasons, extra = {}) => {
    for (const side of sides) {
      const media = mediaForSide(side, groupMedia);
      const key = `review:${side.connectionId}:${mediaKeyFor(media)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (hasPendingReview(media, side.connectionId)) { counts.alreadyQueued += 1; continue; }
      reviews.push({ key, connectionId: side.connectionId, kind: "queue_review", payload: {
        media, connectionId: side.connectionId, provider: side.provider, observedWatchedAt: isoOrNull(side.lastPlayedAt),
        wizard: { kind, reasons, provider: side.provider, ...(side.record?.media?.episodeIds?.tvdb ? { episodeTvdbId: String(side.record.media.episodeIds.tvdb) } : {}), libraryIds: side.libraryIds, itemIds: [...new Set(side.itemIds)], watchedItemIds: [...new Set(side.watchedItemIds)], copies: [...new Set(side.copies)], ...extra },
      } });
    }
  };

  for (const group of grouped.groups) {
    const sides = serverSides(group.records);
    if (!sides.length) continue;
    const plekt = plektStateOf(group.records);
    if (plekt === "watched") continue; // nothing to pull in
    const media = buildMedia({ type: group.type, season: group.season, episode: group.episode, ids: group.ids, record: sides[0].record });
    const uncertain = [...(flags.get(group) || [])];
    if (plekt === "unwatched") { queueReviews(sides, media, "plekt_unwatch", ["plekt_unwatch", ...uncertain]); continue; }
    if (uncertain.length) { queueReviews(sides, media, "uncertain_identity", uncertain); continue; }
    // An episode the import cannot place in Plekt (alternate episode order with no verified
    // mapping) would only fail at apply time, so it is decided by a person instead.
    // Servers that number an alternate-order show differently share this group only by its aired numbers.
    const mixed = sides.some((side) => mediaForSide(side, media) !== media);
    const placement = mixed ? "episode_order_unplaceable" : placementProblem(media, sides[0].provider);
    if (placement) { queueReviews(sides, media, "uncertain_identity", [placement]); continue; }
    const key = `import:${idKey(media)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dated = resolveImportDate({ group, sides, siblings });
    if (!dated) { queueReviews(sides, media, "undated_import", ["no_date"]); continue; }
    // A release-day, January 1, pre-release or placeholder date is not a real watch date: a person decides (decision 74).
    if (hasImplausibleImportDate(dated, sides)) { queueReviews(sides, media, "undated_import", ["implausible_date"]); continue; }
    imports.push({ key, connectionId: sides[0].connectionId, kind: "import", payload: {
      media, watchedAt: new Date(dated.at).toISOString(), dateSource: dated.source,
      sources: sides.map((side) => ({ connectionId: side.connectionId, provider: side.provider, itemIds: [...new Set(side.watchedItemIds)] })),
    } });
  }

  // Plex movies matched to other IDs than every other copy of the title: "Fix the match on Plex" (candidate check first).
  // A title this run already locked in (Plekt holds the approved IDs) is resolved here: Plex gets the IDs in Push out, so it is not listed again.
  for (const match of wrongMatchActions(records, { kind: MATCH_ACTION_KIND })) if (!seen.has(match.key) && !lockedKeys.has(match.key)) { seen.add(match.key); matches.push(match); }
  // Merges are offered only where the split identity blocks a write: a set Plekt holds watched with a server copy
  // still unwatched (Push out lists it under "Couldn't match"). Elsewhere two identities are left alone.
  const blockedCoords = new Set(grouped.ambiguous
    .filter((entry) => UNCERTAIN_SET_REASONS.includes(entry.reason) && setStateOf(entry.records) === "watched" && entry.records.some((record) => isProviderPlaystate(record) && record.state === "unwatched"))
    .flatMap((entry) => entry.records.filter((record) => record.source === "plekt").map(coordKey)));
  const merges = identityMergePlans(records, { kind: MERGE_ACTION_KIND, coords: blockedCoords });
  for (const entry of grouped.ambiguous) {
    const sides = serverSides(entry.records);
    if (!sides.length) continue;
    if (UNCERTAIN_SET_REASONS.includes(entry.reason)) {
      const plekt = setStateOf(entry.records);
      if (plekt === "watched") {
        // The set is watched in Plekt for another title. A title that only joined it through a wrong server ID is
        // judged on its own IDs: watched on a server with no Plekt watch asks "Is this watched?".
        if (entry.reason === "conflicting_verified_ids") {
          for (const own of ownTitleWatches(entry.records, records, { wrongMatches: matches })) {
            const [side] = serverSides([own.side]);
            if (!side) continue;
            queueReviews([side], buildMedia({ type: "movie", ids: own.ids, record: side.record }), "server_watched", [entry.reason, "wrong_id_on_server"], { evidence: own.evidence });
          }
        }
        continue;
      }
      for (const side of sides) {
        // Judged on this title's own verified IDs first: The Ring is watched in Plekt although Plex gives it a TVDB ID
        // that Plekt holds on an unwatched film.
        if (entry.reason === "conflicting_verified_ids" && plektStateOf(ownPlektRecords(side.record, entry.records)) === "watched") continue;
        const own = side.record.media || {};
        queueReviews([side], buildMedia({ type: String(own.type || "").toLowerCase() === "show" ? "episode" : own.type, season: own.season, episode: own.episode, ids: own.ids, record: side.record }),
          plekt === "unwatched" ? "plekt_unwatch" : "uncertain_identity", plekt === "unwatched" ? ["plekt_unwatch", entry.reason] : [entry.reason]);
      }
      continue;
    }
    // missing_verified_id and the structural reasons: never queued, never guessed.
    // One report per server, native item and reason, even when the item sits in several ambiguous sets.
    for (const side of sides) {
      const key = `unresolved:${side.connectionId}:${entry.reason}:${[...new Set(side.itemIds || [])].map(String).sort().join(",")}`;
      if (side.itemIds?.length && seen.has(key)) continue;
      seen.add(key);
      counts.unresolved += 1;
      const ids = identityLabel(side.record?.media?.ids);
      const own = side.record.media || {};
      unresolved.push({ reason: entry.reason, connectionId: side.connectionId, title: own.title || "", season: own.serverSeason ?? own.season ?? null, episode: own.serverEpisode ?? own.episode ?? null, ...(ids ? { ids } : {}) });
      const match = entry.reason === "missing_verified_id" ? matchOnServerAction(side, records) : null;
      if (match && !seen.has(match.key)) { seen.add(match.key); matches.push(match); }
    }
  }
  // Decision 73: blocked lookups whose own IMDb and TMDB ids name different films. Report only.
  for (const item of [...conflictingOwnIdsUnresolved(blockedOwnIds), ...tooLong.values()]) { counts.unresolved += 1; unresolved.push(item); }
  const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  imports.sort(byKey);
  reviews.sort(byKey);
  matches.sort(byKey);
  merges.sort(byKey);
  unresolved.sort((a, b) => `${a.connectionId}|${a.title}|${a.season}|${a.episode}|${a.reason}`.localeCompare(`${b.connectionId}|${b.title}|${b.season}|${b.episode}|${b.reason}`));
  return { imports, reviews, matches, merges, unresolved, counts, plektIndex: plektRecordIndex(records) };
}

// Runs the same insertion guard the import will meet, with no write: an episode whose show uses an
// alternate episode order and has no verified mapping is "episode_order_unplaceable".
function importPlacementProblem(media, provider) {
  if (media.type !== "episode") return null;
  try {
    assertOrderInsert(mediaToWatchRecord({ ...media, source: provider, watched_at: new Date().toISOString() }, provider));
    return null;
  } catch (error) {
    return error?.code === "EPISODE_MAPPING_REQUIRED" ? "episode_order_unplaceable" : null;
  }
}

const readRevision = () => { refreshDataVersion(); return getDataVersion(); };
const sameMedia = (payload) => ({ ...payload.media, isValid: true });

/**
 * Stage handlers for the wizard's pull_in stage (see syncWizardApply for the contract).
 * Writes go to Plekt only: no tracker dispatch and no write to any media server.
 */
export function createPullInHandlers(deps = {}) {
  const d = {
    loadConfig: loadMediaConfig, ops: defaultProviderOps, readRevision, probeServers: true,
    hasPendingReview: hasPendingReviewForConnection, loadBlockedOwnIds: listConflictingOwnIds, lockedMatchKeys, placementProblem: importPlacementProblem, loadOrders: loadAlternateOrders, fillEpisodeIds: fillPlexEpisodeIds, ...deps,
  };
  const configOf = async (ctx) => (ctx.config ||= await d.loadConfig());
  // "Match on server": Jellyfin and Emby write the server's own match (syncWizardMatch{Jellyfin,Emby}.js); a candidate whose IDs
  // differ goes to Manual Review. Plex never gets a match write: the user picks a Plekt identity (syncWizardMatchPlex.js).
  const matchOptions = {
    connectionOf: async (ctx, connectionId) => getConnectionConfig(await configOf(ctx), connectionId),
    queueReview: (action, reason, ctx) => {
      const { connectionId, wizard, observedWatchedAt, media, provider } = action.payload;
      const libraryId = wizard.libraryIds?.[0];
      return fencedWizardWrite(() => enqueueWizardManualWatchReview({ ...media, source: provider, ...(libraryId ? { librarySectionId: libraryId, libraryId } : {}) }, {
        connectionId, observedWatchedAt, reason, wizard: { ...wizard, kind: "uncertain_identity", reasons: ["match_candidate_ids_differ"], runId: ctx?.runId },
      }));
    },
    ...(deps.matchOps ? { ops: deps.matchOps } : {}), ...(deps.matchReadback ? { readbackOptions: deps.matchReadback } : {}),
  };
  const matchers = { plex: createPlexMatch({ connectionOf: matchOptions.connectionOf, ...(matchOptions.ops ? { ops: matchOptions.ops } : {}) }), jellyfin: createJellyfinMatchHandlers(matchOptions), emby: createEmbyMatchHandlers(matchOptions) };
  const matching = (action) => matchers[action.payload.provider] || matchers.plex;
  const merging = createMergeHandlers(deps.mergeUpdate ? { update: deps.mergeUpdate } : {});
  const PROVIDER_NAMES = { plex: "Plex", jellyfin: "Jellyfin", emby: "Emby", silo: "Silo" };

  // The plain lines of every wrong-IDs match action. No Plex candidate lookup: the user searches Plekt's own sources.
  function explainWrongMatches(matches) {
    for (const match of matches) if (match.payload.fix === "wrong_ids") match.payload.explain = wrongMatchExplain(match.payload);
    return matches;
  }

  async function stillWatchedOnServer(source, ctx) {
    const config = await configOf(ctx);
    const connection = getConnectionConfig(config, source.connectionId);
    if (!connection) return null;
    let unknown = false;
    for (const itemId of source.itemIds) {
      const played = await d.ops.readPlayed(source.provider, connection, itemId);
      if (played === true) return true;
      if (played === null) unknown = true;
    }
    return unknown ? null : false;
  }

  return {
    // Queued to Manual Review by the stage job itself, never approved (syncWizardEngine applyAutoActions).
    autoKinds: ["queue_review"],

    async buildPreview({ run, inventories, snapshot, excluded = [] }) {
      // Pending reviews this run already queued (a rebuilt preview) are told apart from older ones.
      let alreadyQueuedThisRun = 0;
      const hasPendingReview = (media, connectionId) => {
        const pending = d.hasPendingReview(media, connectionId);
        if (pending && run?.id && getPendingWizardReview(media, connectionId)?.media?.wizardReview?.runId === run.id) alreadyQueuedThisRun += 1;
        return pending;
      };
      const orders = await d.loadOrders(inventories).catch(() => null);
      const planned = orders?.size ? await d.fillEpisodeIds(inventories, orders).catch(() => inventories) : inventories;
      const plan = planPullIn({ snapshot, inventories: planned, hasPendingReview, placementProblem: d.placementProblem, blockedOwnIds: await d.loadBlockedOwnIds(), orders, lockedKeys: d.lockedMatchKeys(run?.id) });
      // "Fix match" on a Plex movie: the lines say what disagrees; the user picks the right film in the popup.
      explainWrongMatches(plan.matches);
      const providerOf = new Map(inventories.map((inventory) => [inventory.connectionId, PROVIDER_NAMES[inventory.provider] || inventory.provider]));
      for (const merge of plan.merges) merge.payload.explain = mergeExplain(merge.payload, (id) => providerOf.get(id) || id);
      const titles = summarizeCouldntMatch(plan.unresolved, { plektIndex: plan.plektIndex });
      const byReason = {};
      for (const item of plan.unresolved) byReason[item.reason] = (byReason[item.reason] || 0) + 1;
      const reviewKinds = {};
      for (const review of plan.reviews) reviewKinds[review.payload.wizard.kind] = (reviewKinds[review.payload.wizard.kind] || 0) + 1;
      return {
        actions: [...plan.imports, ...plan.reviews, ...plan.matches, ...plan.merges],
        summary: {
          imports: plan.imports.length, matchesOnServer: plan.matches.length, identityMerges: plan.merges.length, dateSources: plan.imports.reduce((counts, action) => ({ ...counts, [action.payload.dateSource]: (counts[action.payload.dateSource] || 0) + 1 }), {}), reviewsToQueue: plan.reviews.length, reviewKinds, alreadyQueued: plan.counts.alreadyQueued, alreadyQueuedThisRun,
          unresolvedCount: plan.unresolved.length, unresolvedByReason: byReason, unresolved: unresolvedSample(plan.unresolved),
          unresolvedTitleCount: titles.count, unresolvedTitles: titles.titles, wrongIdTitles: titles.wrongIds,
          unresolvedByServer: unresolvedByServer(plan.unresolved),
          groups: plan.counts.groups, excludedServers: excluded.length,
        },
      };
    },

    /** Per-title Reject on a match fix: the title goes to Manual Review with its evidence; nothing is written to the server. */
    sendToReview(action, ctx) {
      return matchOptions.queueReview(action, "Sent to Manual Review from Pull in. Nothing was written to the server.", ctx);
    },

    // Digest of Plekt's own state for this item, so revision drift is judged per item.
    stateToken(payload) { return wizardItemStateToken(sameMedia(payload)); },

    async recheck(action, ctx) {
      if (action.kind === MATCH_ACTION_KIND) return matching(action).recheck(action, ctx);
      if (action.kind === MERGE_ACTION_KIND) return merging.recheck(action, ctx);
      const media = sameMedia(action.payload);
      const state = await getCanonicalWatchState(media);
      if (action.kind === "import") {
        if (state === "watched") return { skip: true, reason: "already_watched_in_plekt" };
        if (state === "unwatched") return { skip: true, reason: "plekt_unwatched_since_preview" };
      } else {
        // Canonical state matches by title, so for an uncertain identity it would count a different
        // remake as this item; the human decides those. A plekt_unwatch conflict ends when Plekt
        // itself watched the item.
        if (action.payload.wizard.kind === "plekt_unwatch" && wizardReviewPlaystateWatched(media, action.payload.wizard)) return { skip: true, reason: "already_watched_in_plekt" };
        if (d.hasPendingReview(media, action.payload.connectionId)) return { skip: true, reason: "review_already_pending" };
      }
      if (d.probeServers) {
        const sources = action.kind === "import" ? action.payload.sources
          : [{ connectionId: action.payload.connectionId, provider: action.payload.provider, itemIds: action.payload.wizard.watchedItemIds }];
        let anyWatched = false;
        for (const source of sources) {
          const watched = await stillWatchedOnServer(source, ctx);
          if (watched === null) return { skip: true, reason: "server_state_unverified" };
          anyWatched ||= watched;
        }
        // The server no longer shows the watch the preview was built from.
        if (!anyWatched) return { skip: true, reason: "server_no_longer_watched" };
      }
      return { ok: true };
    },

    async apply(action, ctx) {
      if (action.kind === MATCH_ACTION_KIND) return matching(action).apply(action, ctx);
      if (action.kind === MERGE_ACTION_KIND) return { ...(await merging.apply(action, ctx)), plektRevision: d.readRevision() };
      const media = sameMedia(action.payload);
      if (action.kind === "queue_review") {
        const { connectionId, provider, wizard, observedWatchedAt } = action.payload;
        const libraryId = wizard.libraryIds?.[0];
        // Fenced: the Manual Review row is written in one transaction with the lease check.
        const result = fencedWizardWrite(() => enqueueWizardManualWatchReview({ ...media, source: provider, ...(libraryId ? { librarySectionId: libraryId, libraryId } : {}) }, {
          connectionId, observedWatchedAt, reason: wizard.kind === "plekt_unwatch" ? "A server shows this watched while Plekt has it unwatched."
            : wizard.kind === "server_watched" ? "A server shows this watched and Plekt has no watch for it. A server copy carries an ID that belongs to another title."
            : wizard.reasons?.includes("implausible_date") ? "The only date available is the release date or a placeholder, so it needs a person to confirm it."
            : wizard.kind === "undated_import" ? "A server shows this watched but gave no play date and none could be inferred."
              : "The match between the server item and Plekt is not certain.",
          wizard: { ...wizard, runId: ctx.runId },
        }));
        return { outcome: { queued: result.queued, status: result.status, reviewId: result.review?.id }, plektRevision: d.readRevision() };
      }
      const config = await configOf(ctx);
      const source = action.payload.sources[0];
      const watchedAt = action.payload.watchedAt;
      if (!watchedAt) throw new Error("The import has no date; it should have been queued for review.");
      const full = {
        ...media, source: source.provider, sourceConnectionId: source.connectionId, watched_at: watchedAt, itemId: source.itemIds[0],
        watchProvenance: buildWatchProvenance({ source: source.provider, event: "full_sync_wizard_import", phase: "completed", itemId: source.itemIds[0] }, {
          ingestPath: "full_sync_wizard", sourceTimestamp: watchedAt, confidence: "library_scan",
          note: "Watched on a media server and imported by the Full Sync wizard after identity verification.",
        }),
      };
      const settled = settledDispatchTelemetry(source.provider, "Imported by the Full Sync wizard; push out and trackers are separate steps.", {
        targetDetail: "Full Sync wizard import; not re-propagated", ingestPath: "full_sync_wizard", originConnectionId: source.connectionId, action: "watched",
      });
      const record = mediaToWatchRecord(full, source.provider);
      record.sync_action = "watched";
      record.sync_dispatch_telemetry = settled.text;
      record.sync_dispatch_json = settled.json;
      const inserted = await insertWatchRecord(record, { skipInvalidate: true, watchlistConfig: config, prefetch: false });
      supersedeUnwatchedTransitionsForRecordSync({ ...inserted.record, id: inserted.id });
      await upsertPlaystateForMedia(full, "watched", inserted.record.watched_at, { skipInvalidate: true });
      await invalidateHistoryDerivedCaches("syncWizardPullIn", { skipUpNextAutoSync: true });
      return { outcome: { watchRecordId: inserted.id, dateSource: action.payload.dateSource, watchedAt }, plektRevision: d.readRevision() };
    },

    // Reads Plekt's own database, never a provider: did the write land?
    async readback(action, ctx) {
      if (action.kind === MATCH_ACTION_KIND) return matching(action).readback(action, ctx);
      if (action.kind === MERGE_ACTION_KIND) return merging.readback(action, ctx);
      const media = sameMedia(action.payload);
      if (action.kind === "queue_review") {
        const review = getPendingWizardReview(media, action.payload.connectionId);
        return { applied: Boolean(review), outcome: review ? { reviewId: review.id } : undefined };
      }
      const state = await getCanonicalWatchState(media);
      const row = findWatchedByAnyMediaKeySync(media);
      return { applied: state === "watched" && Boolean(row) };
    },
  };
}
