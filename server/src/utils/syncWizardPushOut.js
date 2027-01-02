import { groupReconciliationRecords } from "./reconciliationIdentity.js";
import { withoutRestoredSnapshot } from "./lostWatchHolds.js";
import { clearLeftOutTitle, leftOutTitleReason } from "./leftOutTitles.js";
import { isRewatchTargetShielded } from "./rewatchShield.js";
import { reconciliationRecordsFromSnapshot } from "./reconciliationSnapshot.js";
import { loadMediaConfig } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { getCanonicalWatchState } from "./dataRepo.js";
import { db } from "../db.js";
import { missingPlexIds, missingPlexMovieIds, sameServerIds } from "./plexIdWrite.js";
import { createLoopStore } from "./loopStore.js";
import { getManualWatchReview, listPendingWizardReviews, manualWatchReviewMedia, wizardItemStateToken } from "./manualWatchReview.js";
import { recordOutboundWizardPlayedMarks } from "./wizardEchoMarks.js";
import { makeUnknownDateFallback, newestUsableWatchedAt, plektWatchedAt } from "./plektWatchDates.js";
import { plektStateOf, setStateOf, UNCERTAIN_FLAG_REASONS } from "./syncWizardPullIn.js";
import { baseTitle, identityLabel, notOnServerSample, plektRecordIndex, summarizeCouldntMatch, unresolvedSample } from "./syncWizardUnresolved.js";
import { recordIds, wrongIdServersByTitle } from "./syncWizardIdentityFixes.js";
import { rejectWizardReview } from "./syncWizardReview.js";
import { defaultProviderOps } from "./syncWizardProviderOps.js";
import { sharedFileHold } from "./sharedEpisodeFiles.js";
import { fillPlexEpisodeIds, isAlternateOrderEpisode, loadAlternateOrders, placeOnAired } from "./syncWizardOrderCoordinates.js";
import { adjustPreviewFingerprint, assertWizardLease, getCurrentPreview, getWizardRun, listActionsByStatus, listPreviews } from "./syncWizardStore.js";

// Push out: Plekt is the source of truth, so every scoped server receives the watched items it
// lacks, on every native copy. The only unwatches are retries of rejected reviews whose reject
// write failed or was decided later in the run. Plekt itself is never changed here.
//
// Dates: Plekt's newest believable watched date (plektWatchDates.js) goes to Emby and Jellyfin (DatePlayed) and Silo (source timestamp).
// Plex's scrobble cannot carry a date, so the server records the push time and the action's
// outcome says so.
//
// IDs: a movie whose Fix match was approved in Pull in (the picked identity is now in Plekt's copy, or Plex-only) gets a
// `push_ids` action when its own IDs lack the approved IDs. Plex writes the IDs by its match call; Emby and Jellyfin by
// their identify API (one agreeing candidate only). Nothing is written at plan time: the recheck reads the item and
// Plekt's copy again, apply writes, and the readback compares the item's IDs with the approved IDs.

export const PLEX_DATE_NOTE = "Plex cannot set a play date; the server recorded the time of the push.";
// Shown on the preview, before anything is written.
export const PUSH_IDS_KIND = "push_ids";
export const PLEX_PREVIEW_DATE_NOTE = "Plex will record the push time as the watch date; it cannot set Plekt's date.";
const WRITE_PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo"]);
const ID_WRITE_PROVIDERS = new Set(["plex", "emby", "jellyfin"]);
const pad = (value) => String(value).padStart(2, "0");
const isProviderPlaystate = (record) => record.source === "provider" && record.kind === "playstate";

function titleOf(records) {
  const named = records.find((record) => record.media?.title) || records[0];
  return String(named?.media?.title || named?.media?.show_title || "");
}

// An alternate-order episode is written at Plekt's aired numbers with its proven identity, so the
// server write goes through the episode-order resolver to that server's own item for it.
function writeMedia(group, record) {
  const name = String(record.media?.title || "").trim();
  const episode = group.type === "episode";
  const identity = episode ? record.media?.episodeOrder : null;
  return {
    type: group.type, title: episode ? `${name} - S${pad(group.season)}E${pad(group.episode)}` : name,
    ...(episode ? { showTitle: name, season: Number(group.season), episode: Number(group.episode) } : {}),
    ids: { ...(group.ids || {}) }, ...(record.media?.episodeIds ? { episodeIds: record.media.episodeIds } : {}), isValid: true,
    ...(identity ? { watchProvenance: { episode_order: identity } } : {}),
  };
}

// Servers that number episodes themselves; Silo keys its episodes by TVDB aired numbers.
const NATIVE_ORDER_PROVIDERS = new Set(["plex", "emby", "jellyfin"]);

// Per server: every identity token (type, coordinate, verified id) and title token (type, coordinate, show or
// movie title) its scanned items carry. A server with neither token for an item has no candidate for it at all.
const candidateTokens = (type, season, episode, ids = {}, title = "") => {
  const position = type === "episode" ? `${Number(season)}:${Number(episode)}` : "";
  const tokens = Object.entries(ids || {}).filter(([namespace, value]) => ["imdb", "tmdb", "tvdb"].includes(namespace) && value).map(([namespace, value]) => `${type}|${position}|${namespace}|${String(value).toLowerCase()}`);
  const name = baseTitle(title).toLowerCase();
  if (name) tokens.push(`${type}|${position}|title|${name}`);
  return tokens;
};
function serverCandidates(inventories) {
  const byServer = new Map();
  for (const inventory of inventories) {
    const tokens = new Set();
    for (const record of inventory.records) {
      const media = record.media || {};
      const type = String(media.type || "").toLowerCase() === "show" ? "episode" : String(media.type || "").toLowerCase();
      for (const token of candidateTokens(type, media.season, media.episode, media.ids, media.title)) tokens.add(token);
    }
    byServer.set(inventory.connectionId, tokens);
  }
  return byServer;
}

/**
 * Approved Fix match IDs of this run: the succeeded Plex `match_server` actions of its Pull in previews that recorded
 * `approvedIds` in their outcome (syncWizardMatchPlex apply). One entry per connection and item; the newest wins.
 */
export function approvedIdFixes(run) {
  const found = new Map();
  for (const preview of listPreviews(run.id).filter((entry) => entry.stage === "pull_in")) {
    for (const action of listActionsByStatus(preview.id, "succeeded")) {
      const ids = action.outcome?.approvedIds;
      if (action.kind !== "match_server" || action.payload?.fix !== "wrong_ids" || !ids || !Object.keys(ids).length) continue;
      found.set(`${action.payload.connectionId}:${action.payload.itemId}`, {
        connectionId: action.payload.connectionId, itemId: String(action.payload.itemId), ids, serverIds: action.payload.serverIds,
        title: action.payload.media?.title || "", year: action.payload.year || null,
        searchTitle: action.payload.pickedIdentity?.title || action.payload.media?.title || "",
        searchYear: action.payload.pickedIdentity?.year || action.payload.year || null,
        plexOnly: action.outcome.plexOnly === true,
      });
    }
  }
  return [...found.values()];
}

// Plekt's own copy of the movie still carries every approved ID (the check before a Plex ID write).
function plektHoldsIds(ids = {}, allowAbsent = false) {
  const names = ["imdb", "tmdb", "tvdb"].filter((name) => ids[name]);
  if (!names.length) return false;
  const rows = db.prepare(`SELECT imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type = 'movie' AND (${names.map((name) => `lower(${name}_id) = ?`).join(" OR ")})`).all(...names.map((name) => String(ids[name]).toLowerCase()));
  if (!rows.length) return allowAbsent;
  // A matching copy does not override a conflicting one that appeared after lock-in.
  const matches = (row, name) => String(row[`${name}_id`] || "").trim().toLowerCase() === String(ids[name]).toLowerCase();
  if (rows.some((row) => names.some((name) => row[`${name}_id`] && !matches(row, name)))) return false;
  return rows.some((row) => names.every((name) => matches(row, name)));
}

const recordOrder = (record) => [record.provider, record.connectionId, record.itemId, record.media?.type, record.media?.title, record.media?.season, record.media?.episode, record.state].map((part) => String(part ?? "")).join("");

/**
 * Pure: the watched items each server lacks, as one action per unwatched native item, plus the
 * unresolved items (missing item, ambiguous identity, provider limitation) that are reported and
 * never written. `retryRejects` are rejected-review unwatches to repeat; no other unwatch exists.
 * A write carries Plekt's newest believable date. Without one, `unknownDate` decides: null (the Full Sync wizard)
 * sends the date as stored, "hold" reports the title instead of writing it, and the other setup choices date it the
 * way they do for trackers, holding only what they cannot date. Plex can never store a date, so it is never held.
 */
export function planPushOut({ snapshot, inventories: scanned, retryRejects = [], idFixes = [], supports = (provider) => WRITE_PROVIDERS.has(provider), orders = null, rewatchProtected = () => false, releaseDateOf = () => "", unknownDate = null, onConverged = null }) {
  // Shows Plekt keeps in an alternate order: server episodes are compared at their aired numbers.
  const inventories = orders?.size ? scanned.map((inventory) => ({ ...inventory, records: inventory.records.map((record) => placeOnAired(record, orders)) })) : scanned;
  const records = [
    ...reconciliationRecordsFromSnapshot(withoutRestoredSnapshot(snapshot)),
    ...inventories.flatMap((inventory) => inventory.records.map((record) => ({ ...record, provider: inventory.provider }))),
  ];
  records.sort((a, b) => { const x = recordOrder(a); const y = recordOrder(b); return x < y ? -1 : x > y ? 1 : 0; });
  const grouped = groupReconciliationRecords(records);
  const flags = new Map();
  for (const flag of grouped.flagged) {
    if (!UNCERTAIN_FLAG_REASONS.includes(flag.reason)) continue;
    for (const group of flag.groups) (flags.get(group) || flags.set(group, new Set()).get(group)).add(flag.reason);
  }
  // The other titles an uncertain one could be, so a held line can name them.
  const named = (title, ids) => { const label = identityLabel(ids); return `"${title}"${label ? ` (${label})` : ""}`; };
  const rivalsOf = (group) => [...new Set(grouped.flagged
    .filter((flag) => UNCERTAIN_FLAG_REASONS.includes(flag.reason) && flag.groups.includes(group))
    .flatMap((flag) => flag.groups.filter((other) => other !== group).map((other) => named(titleOf(other.records), other.ids || {}))))].sort().slice(0, 3);
  const servers = new Map(inventories.map((inventory) => [inventory.connectionId, { connectionId: inventory.connectionId, provider: inventory.provider, writes: 0, idWrites: 0, unwatches: 0, converged: 0, unresolved: {} }]));
  const candidates = serverCandidates(inventories);
  const dateFallback = unknownDate && unknownDate !== "hold" ? makeUnknownDateFallback(grouped.groups, releaseDateOf, unknownDate) : null;
  // Read only for a title that is about to be written, so a caller can collect the release dates it still needs.
  const sentDateOf = (group) => {
    const releaseDate = releaseDateOf(group) || "";
    const usable = newestUsableWatchedAt(group.records, releaseDate);
    if (usable) return { at: usable, source: "plekt_watched_at" };
    const fallback = dateFallback?.(group, releaseDate);
    if (fallback) return fallback;
    const stored = plektWatchedAt(group.records);
    return { at: stored, source: stored ? "plekt_watched_at" : "none", unknown: stored ? "implausible_watch_date" : "no_watched_date" };
  };
  const writes = [];
  const unwatches = [];
  const unresolved = [];
  const seen = new Set();
  // One report per server, reason and item: `nativeIds` are the server's own item ids when it has the item,
  // else the identity's ids. `ids` labels the identity, so two Plekt identities with one title stay apart.
  const reported = new Set();
  const report = (server, reason, detail, media, { ids = {}, nativeIds = [], wrongIdOn = [], rivals = [] } = {}) => {
    const label = identityLabel(ids);
    const key = [server.connectionId, reason, media.title || "", media.season ?? "", media.episode ?? "", nativeIds.length ? [...nativeIds].map(String).sort().join(",") : `ids:${label}`].join("");
    if (reported.has(key)) return;
    reported.add(key);
    server.unresolved[reason] = (server.unresolved[reason] || 0) + 1;
    unresolved.push({ reason, detail, connectionId: server.connectionId, title: media.title || "", season: media.season ?? null, episode: media.episode ?? null, ...(label ? { ids: label } : {}), identity: { ...ids }, itemIds: nativeIds.map(String), ...(wrongIdOn.length ? { wrongIdOn } : {}), ...(rivals.length ? { rivals } : {}) });
  };

  for (const group of grouped.groups) {
    if (plektStateOf(group.records) !== "watched") continue;
    const uncertain = [...(flags.get(group) || [])];
    let dated = null;
    const label = { title: titleOf(group.records), season: group.season, episode: group.episode };
    for (const server of servers.values()) {
      const copies = group.records.filter((record) => isProviderPlaystate(record) && record.connectionId === server.connectionId);
      const identity = { ids: group.ids || {} };
      if (!copies.length) {
        // Reporting only (nothing is written either way): an uncertain identity counts as couldn't match on a
        // server that has some candidate for it (a shared ID or the same title at the same position), and as not
        // on server when it has none at all.
        const known = candidates.get(server.connectionId);
        const candidate = uncertain.length && candidateTokens(group.type, group.season, group.episode, group.ids, label.title).some((token) => known?.has(token));
        report(server, candidate ? "ambiguous_identity" : "missing_item", candidate ? uncertain.join(",") : "not_on_server", label, candidate ? { ...identity, rivals: rivalsOf(group) } : identity);
        continue;
      }
      if (uncertain.length) { if (copies.some((record) => record.state === "unwatched")) report(server, "ambiguous_identity", uncertain.join(","), label, { ...identity, nativeIds: copies.map((record) => record.itemId), rivals: rivalsOf(group) }); continue; }
      const unplayed = copies.filter((record) => record.state === "unwatched");
      if (!unplayed.length) {
        server.converged += 1;
        onConverged?.({ connectionId: server.connectionId, provider: server.provider, media: writeMedia(group, copies[0]), itemIds: copies.map((record) => String(record.itemId)) });
        continue;
      }
      // Show rewatch: a copy that is intentionally unplayed for a rewatch is never pushed back to watched.
      const missing = unplayed.filter((record) => !rewatchProtected(record.media, server));
      if (missing.length < unplayed.length) server.rewatchSkipped = (server.rewatchSkipped || 0) + unplayed.length - missing.length;
      if (!missing.length) continue;
      // Silo resolves a write by provider IDs, not by native item: one write per group, every native copy read back.
      const targets = server.provider === "silo" ? [missing[0]] : missing;
      const siloIds = server.provider === "silo" ? [...new Set(missing.map((record) => String(record.itemId)))] : null;
      for (const record of targets) {
        const key = `push:${server.connectionId}:${record.itemId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // A server episode of an alternate-order show whose aired episode is not proven is never written.
        if (NATIVE_ORDER_PROVIDERS.has(server.provider) && isAlternateOrderEpisode(record.media, orders) && !record.media.episodeOrder) {
          report(server, "ambiguous_identity", "episode_order_unproven", label, { ids: group.ids || {}, nativeIds: [record.itemId] }); continue;
        }
        if (!supports(server.provider)) { report(server, "provider_limitation", "provider_cannot_mark_played", label, { ids: group.ids || {}, nativeIds: [record.itemId] }); continue; }
        dated ||= sentDateOf(group);
        if (unknownDate && dated.unknown && server.provider !== "plex") {
          // The show name alone, as the tracker holds store it: the Initial sync page looks titles up by it.
          const title = group.type === "episode" ? label.title.replace(/\s+-\s+S\d{1,3}E\d{1,3}.*$/i, "") : label.title;
          report(server, dated.unknown, dated.unknown === "no_watched_date" ? "plekt_has_no_watched_date" : "plekt_watch_date_placeholder", { ...label, title }, identity);
          continue;
        }
        server.writes += 1;
        writes.push({ key, connectionId: server.connectionId, kind: "push_watched", payload: {
          connectionId: server.connectionId, provider: server.provider, itemId: String(record.itemId), libraryIds: (record.libraryIds || []).map(String),
          copies: (record.copies || []).map(String), ...(siloIds ? { itemIds: siloIds } : {}), media: writeMedia(group, record), watchedAt: dated.at, dateSource: dated.source,
        } });
      }
    }
  }
  // Conflicting-ID sets that include Plekt rows: a server item in one is never written.
  // Plekt watches with no external IDs at all cannot match any server; track them so
  // callers can log and skip them without holding scheduled sync.
  const skippedNoIds = [];
  const seenNoId = new Set();
  for (const entry of grouped.ambiguous) {
    if (setStateOf(entry.records) !== "watched") continue;
    if (entry.reason === "missing_verified_id") {
      for (const record of entry.records) {
        if (record.source !== "plekt") continue;
        const title = String(record.media?.title || record.media?.show_title || "").trim();
        const season = record.media?.season ?? null;
        const episode = record.media?.episode ?? null;
        const type = record.media?.media_type || record.media?.type || "";
        const key = `${type}|${title.toLowerCase()}|${season ?? ""}|${episode ?? ""}`;
        if (seenNoId.has(key)) continue;
        seenNoId.add(key);
        skippedNoIds.push({ title, type, season, episode, reason: "missing_verified_id" });
      }
      continue;
    }
    // Titles that only joined the set through a wrong ID on a server (Sketch, via Emby's copy).
    const wrongIds = entry.reason === "conflicting_verified_ids" ? wrongIdServersByTitle(entry.records) : new Map();
    for (const record of entry.records.filter((row) => isProviderPlaystate(row) && row.state === "unwatched")) {
      const server = servers.get(record.connectionId);
      const wrongIdOn = [...(wrongIds.get(baseTitle(record.media?.title).toLowerCase()) || [])];
      const own = named(record.media?.title || record.media?.show_title || "", recordIds(record));
      const rivals = [...new Set(entry.records.map((other) => named(other.media?.title || other.media?.show_title || "", recordIds(other))))].filter((name) => name !== own).sort().slice(0, 3);
      if (server) report(server, "ambiguous_identity", entry.reason, { title: record.media?.title, season: record.media?.season, episode: record.media?.episode }, { ids: record.media?.ids || {}, nativeIds: [record.itemId], wrongIdOn, rivals });
    }
  }
  for (const retry of retryRejects) {
    const server = servers.get(retry.connectionId);
    if (!server) continue;
    server.unwatches += 1;
    unwatches.push({ key: `unwatch:${retry.reviewId}`, connectionId: retry.connectionId, kind: "retry_reject", payload: retry });
  }
  // ID writes for approved Fix matches: only a scanned item whose IDs lack the approved ones (Plex: Guids; Emby and Jellyfin: ProviderIds).
  const idWrites = [];
  for (const fix of idFixes) {
    const server = servers.get(fix.connectionId);
    const record = ID_WRITE_PROVIDERS.has(server?.provider) ? inventories.find((inventory) => inventory.connectionId === fix.connectionId)?.records.find((row) => String(row.itemId) === String(fix.itemId)) : null;
    const missingIds = server?.provider === "plex" ? missingPlexMovieIds(record?.media?.ids || {}, fix.ids) : missingPlexIds(record?.media?.ids || {}, fix.ids);
    if (!record || (record.media?.media_type || record.media?.type) !== "movie" || !missingIds.length) continue;
    server.idWrites += 1;
    idWrites.push({ key: `ids:${fix.connectionId}:${fix.itemId}`, connectionId: fix.connectionId, kind: PUSH_IDS_KIND, payload: {
      connectionId: fix.connectionId, provider: server.provider, itemId: String(fix.itemId), libraryIds: (record.libraryIds || []).map(String), ids: { ...fix.ids }, year: fix.year,
      searchTitle: fix.searchTitle || fix.title || String(record.media?.title || ""), searchYear: fix.searchYear ?? fix.year ?? null,
      plexOnly: fix.plexOnly === true,
      expectedIds: fix.serverIds ?? recordIds(record),
      media: { type: "movie", title: fix.title || String(record.media?.title || ""), ids: { ...fix.ids }, isValid: true },
    } });
  }
  const byKey = (a, b) => `${a.connectionId}|${a.key}`.localeCompare(`${b.connectionId}|${b.key}`);
  writes.sort(byKey);
  unwatches.sort(byKey);
  idWrites.sort(byKey);
  unresolved.sort((a, b) => `${a.connectionId}|${a.title}|${a.season}|${a.episode}|${a.reason}`.localeCompare(`${b.connectionId}|${b.title}|${b.season}|${b.episode}|${b.reason}`));
  return { writes, idWrites, unwatches, unresolved, skippedNoIds, servers: [...servers.values()], plektIndex: plektRecordIndex(records) };
}

/**
 * Read-only: the Couldn't match titles, ID mismatches and not-on-server counts, planned the same way Push out plans them.
 * Review shows them (they are decisions for the user, not writes), so this runs when the Review stage starts and is stored
 * on the run as `reviewPlan`. Nothing is written, and Push out still only writes what it plans and the user approves.
 */
export async function planReviewUnresolved({ run, inventories, snapshot, loadOrders = loadAlternateOrders, fillEpisodeIds = fillPlexEpisodeIds }) {
  const orders = await loadOrders(inventories);
  const planned = orders?.size ? await fillEpisodeIds(inventories, orders).catch(() => inventories) : inventories;
  const plan = planPushOut({ snapshot, inventories: planned, idFixes: approvedIdFixes(run), orders, rewatchProtected: isRewatchTargetShielded });
  const byReason = {};
  for (const item of plan.unresolved) byReason[item.reason] = (byReason[item.reason] || 0) + 1;
  const titles = summarizeCouldntMatch(plan.unresolved, { plektIndex: plan.plektIndex });
  return {
    unresolvedCount: plan.unresolved.length, unresolvedByReason: byReason,
    unresolved: unresolvedSample(plan.unresolved), notOnServer: notOnServerSample(plan.unresolved),
    unresolvedTitleCount: titles.count, unresolvedTitles: titles.titles, wrongIdTitles: titles.wrongIds,
    servers: plan.servers,
  };
}

// Rejected reviews to repeat: a reject that failed (the review stayed pending with the failure
// recorded), and reject decisions still queued in the current review preview (cancelled or made
// after the review stage). Both are the user's own earlier decision.
export function pendingRejectRetries(run) {
  const wanted = new Set((run.scope?.servers || []).map((server) => server.connectionId));
  const found = new Map();
  const add = (review) => {
    const meta = review?.media?.wizardReview;
    if (!meta || review.status !== "pending" || found.has(review.id)) return;
    const connectionId = meta.connectionId || review.connectionId;
    if (!wanted.has(connectionId)) return;
    found.set(review.id, { reviewId: review.id, connectionId, provider: String(meta.provider || review.source || "").toLowerCase(),
      itemIds: [...(meta.itemIds || [])], libraryIds: [...(meta.libraryIds || [])], title: review.title || "", media: manualWatchReviewMedia(review) });
  };
  for (const review of listPendingWizardReviews()) if (review.media.wizardReview.rejectRequested === true) add(review);
  const current = getCurrentPreview(run.id, "review");
  if (current) {
    for (const action of listActionsByStatus(current.id, "pending")) {
      if (action.payload?.decision === "reject") add(getManualWatchReview(action.payload.reviewId));
    }
  }
  return [...found.values()];
}

const inScope = (run, payload) => {
  const server = (run?.scope?.servers || []).find((entry) => entry.connectionId === payload.connectionId);
  if (!server) return false;
  const allowed = new Set((server.libraryIds || []).map(String));
  return payload.libraryIds?.length > 0 && payload.libraryIds.every((id) => allowed.has(String(id)));
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEFAULT_PUSH_IDS_READBACK_DELAYS = Object.freeze([500, 1000, 1500, 2000]);

/** Stage handlers for push_out (see syncWizardApply for the contract). */
export function createPushOutHandlers(deps = {}) {
  const d = {
    loadConfig: loadMediaConfig, ops: defaultProviderOps, loopStore: null, assertLease: assertWizardLease, loadRun: getWizardRun,
    loadRejectRetries: pendingRejectRetries, loadIdFixes: approvedIdFixes, plektHoldsIds, rejectDeps: {}, loadOrders: loadAlternateOrders, fillEpisodeIds: fillPlexEpisodeIds,
    sleep: defaultSleep, readbackDelays: DEFAULT_PUSH_IDS_READBACK_DELAYS, ...deps,
  };
  const configOf = async (ctx) => (ctx.config ||= await d.loadConfig());
  const connectionOf = async (action, ctx) => getConnectionConfig(await configOf(ctx), action.payload.connectionId);
  const target = (payload) => ({ provider: payload.provider, connectionId: payload.connectionId, serverId: "", serverName: "" });
  const media = (payload) => ({ ...payload.media, isValid: true });

  const leftOutOf = (payload) => leftOutTitleReason(payload.media, payload, { itemIds: payload.itemIds?.length ? payload.itemIds : [payload.itemId] });
  const settleLeftOut = (action, result) => {
    if (result.applied === true) clearLeftOutTitle(action.payload.media, action.payload, { itemIds: action.payload.itemIds?.length ? action.payload.itemIds : [action.payload.itemId] });
    return result;
  };

  return {
    // Drift never voids a push-out preview (held actions would be skipped with it): each action is
    // rechecked against Plekt and the server item immediately before its own write.
    itemScopedDrift: true,

    async buildPreview({ run, inventories, snapshot, excluded = [], fingerprint }) {
      const orders = await d.loadOrders(inventories);
      const planned = orders?.size ? await d.fillEpisodeIds(inventories, orders).catch(() => inventories) : inventories;
      const plan = planPushOut({ snapshot, inventories: planned, retryRejects: d.loadRejectRetries(run), idFixes: d.loadIdFixes(run), orders, rewatchProtected: isRewatchTargetShielded });
      // Left out of this server on the Initial sync page: shown unticked, and sent only when that very row is approved.
      for (const action of [...plan.writes, ...plan.idWrites, ...plan.unwatches]) {
        const leftOut = leftOutOf(action.payload);
        if (leftOut) action.payload.leftOutTitle = leftOut;
      }
      // Fresh per-library watched counts, taken now: the wizard's own writes adjust them as they land.
      const fingerprints = [];
      if (typeof fingerprint === "function") {
        for (const inventory of inventories) {
          for (const libraryId of inventory.libraryIds || []) {
            let print = "";
            try { print = String(await fingerprint({ connectionId: inventory.connectionId, libraryId }) || ""); } catch { print = ""; }
            fingerprints.push({ connectionId: inventory.connectionId, libraryId, fingerprint: print });
          }
        }
      }
      const byReason = {};
      for (const item of plan.unresolved) byReason[item.reason] = (byReason[item.reason] || 0) + 1;
      const titles = summarizeCouldntMatch(plan.unresolved, { plektIndex: plan.plektIndex });
      return {
        actions: [...plan.writes, ...plan.idWrites, ...plan.unwatches], fingerprints, replaceFingerprints: true,
        summary: {
          writes: plan.writes.length, idWrites: plan.idWrites.length, unwatches: plan.unwatches.length, unresolvedCount: plan.unresolved.length, unresolvedByReason: byReason,
          unresolved: unresolvedSample(plan.unresolved), notOnServer: notOnServerSample(plan.unresolved), unresolvedTitleCount: titles.count, unresolvedTitles: titles.titles, wrongIdTitles: titles.wrongIds, servers: plan.servers.map((server) => ({
            ...server, dateNote: server.provider === "plex" && server.writes ? PLEX_PREVIEW_DATE_NOTE :
              server.provider === "silo" && server.writes ? "Silo may confirm a watch without preserving its original date." : "",
          })), excludedServers: excluded.length,
        },
      };
    },

    // Digest of Plekt's own state for the item; reject retries are the user's decisions, not Plekt state.
    stateToken(payload) { return payload.reviewId ? "decision" : wizardItemStateToken(media(payload)); },

    async recheck(action, ctx) {
      const run = d.loadRun(ctx.runId);
      if (action.kind === "retry_reject") {
        if (!(run?.scope?.servers || []).some((server) => server.connectionId === action.payload.connectionId)) return { skip: true, reason: "out_of_scope" };
        const review = getManualWatchReview(action.payload.reviewId);
        if (!review || review.status !== "pending") return { skip: true, reason: "not_pending" };
        if (!action.payload.leftOutTitle && leftOutOf(action.payload)) return { skip: true, reason: "left_out_title" };
        return review.media?.wizardReview ? { ok: true } : { skip: true, reason: "not_a_wizard_review" };
      }
      const payload = action.payload;
      if (!inScope(run, payload)) return { skip: true, reason: "out_of_scope" };
      const connection = await connectionOf(action, ctx);
      if (!connection) return { skip: true, reason: "connection_unavailable" };
      // Left out since the preview was made. The first sync's own Retry (run "onboarding") is the person asking again.
      if (ctx.runId !== "onboarding" && !payload.leftOutTitle && leftOutOf(payload)) return { skip: true, reason: "left_out_title" };
      if (action.kind === PUSH_IDS_KIND) {
        // Plekt's copy still carries the approved IDs, and the Plex item still exists and still lacks them.
        // A server-only fix may still have no local copy. Any new copy must agree.
        if (!d.plektHoldsIds(payload.ids, payload.plexOnly === true)) return { skip: true, reason: "plekt_ids_changed_since_approval" };
        const held = await d.ops.readIds(payload.provider, connection, payload.itemId);
        if (held === null) return { skip: true, reason: "server_item_missing" };
        const missingFn = payload.provider === "plex" ? missingPlexMovieIds : missingPlexIds;
        if (!missingFn(held, payload.ids).length) return { skip: true, reason: "already_has_ids" };
        if (!payload.expectedIds || !sameServerIds(held, payload.expectedIds)) return { skip: true, reason: "server_ids_changed_since_preview" };
        return { ok: true };
      }
      if (isRewatchTargetShielded(media(payload), target(payload))) return { skip: true, reason: "rewatch_active" };
      // Plekt side: still watched, and this item's own state is what the preview saw.
      if (payload.plektToken != null && wizardItemStateToken(media(payload)) !== payload.plektToken) return { skip: true, reason: "plekt_changed_since_preview" };
      if (await getCanonicalWatchState(media(payload)) !== "watched") return { skip: true, reason: "plekt_no_longer_watched" };
      // Server side: this native item must still read unwatched.
      const state = d.ops.readState ? await d.ops.readState(payload.provider, connection, payload.itemId) : { played: await d.ops.readPlayed(payload.provider, connection, payload.itemId) };
      const { played } = state;
      if (played === null) return { skip: true, reason: "server_item_missing" };
      if (played === true) return { skip: true, reason: "already_watched_on_server" };
      // A write by file ID marks every episode in the file.
      if (state.file && await sharedFileHold(media(payload), "watched")([state.file])) return { skip: true, reason: "shared_file_state" };
      // The remote read can outlive an intervening local unwatch or correction.
      if (payload.plektToken != null && wizardItemStateToken(media(payload)) !== payload.plektToken) return { skip: true, reason: "plekt_changed_since_preview" };
      if (await getCanonicalWatchState(media(payload)) !== "watched") return { skip: true, reason: "plekt_no_longer_watched" };
      return { ok: true, ...(d.ops.readState ? { state } : {}) };
    },

    async apply(action, ctx) {
      if (action.kind === "retry_reject") {
        const review = getManualWatchReview(action.payload.reviewId);
        const result = await rejectWizardReview(review, { loadConfig: async () => configOf(ctx), ops: d.ops, assertLease: d.assertLease, ...(d.loopStore ? { loopStore: d.loopStore } : {}), ...d.rejectDeps });
        const written = result.written?.length || 0;
        if (written && ctx.preview) for (const libraryId of action.payload.libraryIds || []) adjustPreviewFingerprint(ctx.preview.id, action.payload.connectionId, libraryId, -written);
        return { outcome: { decision: "reject", result: result.action || result.status, written: result.written } };
      }
      const payload = action.payload;
      const config = await configOf(ctx);
      const connection = getConnectionConfig(config, payload.connectionId);
      if (!connection) throw new Error("the server connection is not available");
      if (action.kind === PUSH_IDS_KIND) {
        // The provider can spend several requests finding candidates. Check again at the write boundary.
        const beforeWrite = () => {
          d.assertLease();
          if (!d.plektHoldsIds(payload.ids, payload.plexOnly === true)) throw new Error("plekt_ids_changed_since_approval");
        };
        beforeWrite();
        const result = await d.ops.writeIds(payload.provider, connection, { itemId: payload.itemId, ids: payload.ids, expectedIds: payload.expectedIds, title: payload.media?.title, year: payload.year, searchTitle: payload.searchTitle, searchYear: payload.searchYear }, beforeWrite);
        if (!result || !["fulfilled", "already_has_ids"].includes(result.status)) throw new Error(result?.error || result?.detail || result?.status || "no result");
        return { outcome: { itemId: payload.itemId, approvedIds: payload.ids, writeStatus: result.status, ...(result.matchedTo ? { matchedTo: result.matchedTo } : {}) } };
      }
      const store = d.loopStore || createLoopStore();
      const echoMedia = { ...media(payload), itemId: payload.itemId };
      // The wizard marker goes down before the write (the callback can beat the response) and again after it.
      await recordOutboundWizardPlayedMarks(echoMedia, [target(payload)], store).catch(() => null);
      d.assertLease(); // the last check before the only call that writes to a server
      const result = await d.ops.markPlayed(payload.provider, connection, { itemId: payload.itemId, media: { ...echoMedia, source: "manual" }, playedAt: payload.watchedAt, appConfig: config });
      if (!result || ["error", "not_found", "skipped", "skipped_by_policy"].includes(result.status)) throw Object.assign(new Error(result?.error || result?.detail || result?.status || "no result"), { reason: result?.reason || "" });
      await recordOutboundWizardPlayedMarks(echoMedia, [target(payload)], store).catch(() => null);
      if (result.itemId && String(result.itemId) !== payload.itemId) await recordOutboundWizardPlayedMarks({ ...echoMedia, itemId: result.itemId }, [target(payload)], store).catch(() => null);
      // Account for the write so the library's watched-count fingerprint does not read it as outside drift.
      if (ctx.preview) for (const libraryId of payload.libraryIds || []) adjustPreviewFingerprint(ctx.preview.id, payload.connectionId, libraryId, 1);
      const dated = result.dateApplied === true && Boolean(payload.watchedAt);
      return { outcome: { itemId: payload.itemId, watchedAt: dated ? payload.watchedAt : null, dateApplied: dated,
        ...(["emby", "jellyfin"].includes(payload.provider) && payload.watchedAt && !dated ? { dateNote: "The server refused Plekt's watch date and set its own." } : {}),
        ...(payload.provider === "silo" && payload.watchedAt && !dated ? { dateNote: "Silo did not confirm the original watch date." } : {}),
        ...(payload.provider === "plex" ? { dateNote: PLEX_DATE_NOTE } : {}), ...(!payload.watchedAt ? { dateNote: "Plekt had no watched date; the server used the time of the push." } : {}) } };
    },

    // Reads the server item itself (or Plekt's review table for a reject), never the write's response.
    async readback(action, ctx) {
      if (action.kind === "retry_reject") return settleLeftOut(action, { applied: getManualWatchReview(action.payload.reviewId)?.status === "dismissed" });
      const connection = await connectionOf(action, ctx);
      if (!connection) return { applied: null };
      if (action.kind === PUSH_IDS_KIND) {
        const missingFn = action.payload.provider === "plex" ? missingPlexMovieIds : missingPlexIds;
        const delays = action.payload.provider === "plex" && Array.isArray(d.readbackDelays) ? d.readbackDelays : [];
        for (let attempt = 0; ; attempt += 1) {
          const held = await d.ops.readIds(action.payload.provider, connection, action.payload.itemId);
          if (held === null) return { applied: null };
          const missing = missingFn(held, action.payload.ids);
          if (!missing.length || attempt >= delays.length) {
            return { applied: !missing.length, outcome: { readIds: held, approvedIds: action.payload.ids, ...(missing.length ? { stillMissing: missing } : {}) } };
          }
          // Plex processes PUT /match metadata refreshes asynchronously for 1-3s after returning 200 OK.
          await d.sleep(delays[attempt]);
        }
      }
      const played = await d.ops.readPlayed(action.payload.provider, connection, action.payload.itemId);
      if (played === null) return { applied: null };
      if (played !== true) return { applied: false, outcome: { readPlayed: played } };
      // Silo: the other native copies of the group are read back too. A copy that still reads unwatched is a
      // provider limitation of the one write, recorded on the outcome; it is neither a failure nor retried.
      const limited = [];
      for (const itemId of (action.payload.itemIds || []).filter((id) => id !== action.payload.itemId)) {
        if (await d.ops.readPlayed(action.payload.provider, connection, itemId) !== true) limited.push(itemId);
      }
      return settleLeftOut(action, { applied: true, outcome: { readPlayed: true, ...(limited.length ? { providerLimitation: limited, copyOutcomes: Object.fromEntries(limited.map((id) => [id, "provider_limitation"])) } : {}) } });
    },
  };
}
