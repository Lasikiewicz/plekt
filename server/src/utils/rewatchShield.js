// Show rewatch sync shields (plan/active/show-rewatch, Step 2). Every sync
// path asks this module, never rewatch_targets directly:
//  - inbound: an automatic unplayed event or poll for a protected episode must
//    not delete Plekt history (episode-wide, whichever connection reports it);
//  - outbound: an ordinary watched push must not overwrite a protected target
//    connection unless the payload carries Stop-restore authorization;
//  - explicit Plekt unwatch: cancels the episode's outstanding rewatch work.
//
// Plekt sync media carries an episode's *show* IDs in `ids` (episode-level IDs,
// when known, are in `episodeIds`), so this adapter maps them onto the Step 1
// match shape before asking rewatchState.js.
import { db } from "../db.js";
import { canonicalShowTitleKey, mediaKeyFor, showTitleFrom } from "./dataRepo.js";
import { cancelRewatchEpisodeWork, findRewatchEpisodeMatches, targetState } from "./rewatchState.js";
import { inboundTargetConnectionId } from "./syncConnectionRouting.js";
import { namesDifferToChange, namesDifferToRecognise } from "./mediaRecordIdentity.js";

export const REWATCH_UNPLAYED_SKIP = "Ignored unplayed for a rewatch reset";
export const REWATCH_WATCHED_SKIP = "Skipped: this episode is intentionally unplayed on this server for a rewatch";
// Step 4 Stop restoration puts the authorized target IDs on the payload.
export const REWATCH_RESTORE_KEY = "rewatchRestoreTargetIds";

const text = (value) => String(value ?? "").trim();
const intOrNull = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));
const pickIds = (...sources) => {
  const out = {};
  for (const key of ["imdb", "tmdb", "tvdb"]) out[key] = text(sources.map((source) => source?.[key]).find((value) => text(value)));
  return out;
};

// Cheap fast path: nothing to shield unless some run is active or some target
// still protects (an unresolved restore after Stop included).
const anyRewatchStmt = db.prepare(`SELECT EXISTS (SELECT 1 FROM rewatch_runs WHERE status = 'active')
  OR EXISTS (SELECT 1 FROM rewatch_targets WHERE settlement IS NULL)
  OR EXISTS (SELECT 1 FROM rewatch_targets WHERE echo_expires_at IS NOT NULL AND echo_expires_at > ?) AS any_state`);
const settledSinceStmt = db.prepare("SELECT EXISTS (SELECT 1 FROM rewatch_targets WHERE settled_at IS NOT NULL AND settled_at >= ?) AS any_state");
const episodeTargetsStmt = db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ?");
const itemTargetsStmt = db.prepare(`SELECT e.*, r.status AS run_status FROM rewatch_targets t
  JOIN rewatch_episodes e ON e.run_id = t.run_id AND e.episode_key = t.episode_key JOIN rewatch_runs r ON r.id = t.run_id
  WHERE t.connection_id = ? AND t.item_id = ?`);

export function hasAnyRewatchState(now = Date.now()) {
  return Boolean(anyRewatchStmt.get(now)?.any_state);
}

function isEpisodeMedia(media = {}) {
  const type = text(media.type || media.media_type || media.mediaType).toLowerCase();
  return type === "episode" || (!type && intOrNull(media.season) != null && intOrNull(media.episode) != null);
}

// Step 4 must store rewatch_episodes.show_title_key with this same function.
export function rewatchShowTitleKey(title) {
  return canonicalShowTitleKey(showTitleFrom(text(title)));
}

export function rewatchIdentity(media = {}) {
  if (!media || !isEpisodeMedia(media)) return null;
  const explicitShow = pickIds(media.showIds, media.show_ids, {
    imdb: media.show_imdb_id || media.showImdbId, tmdb: media.show_tmdb_id || media.showTmdbId, tvdb: media.show_tvdb_id || media.showTvdbId,
  });
  const episodeScoped = text(media.idScope).toLowerCase() === "episode";
  const showIds = pickIds(explicitShow, episodeScoped ? {} : media.ids);
  const ids = pickIds(media.episodeIds, media.episode_ids, { tvdb: media.episode_tvdb_id || media.episodeTvdbId }, episodeScoped ? media.ids : {});
  const showTitle = text(media.showTitle || media.show_title) || showTitleFrom(text(media.title));
  let episodeKey = "";
  try { episodeKey = mediaKeyFor({ ...media, type: "episode" }); } catch { episodeKey = ""; }
  return {
    episodeKey, ids, showIds, season: intOrNull(media.season), episode: intOrNull(media.episode),
    showTitle, showKey: text(media.showKey || media.show_key), showTitleKey: showTitle ? canonicalShowTitleKey(showTitle) : "",
  };
}

// A match found only through the show title is dropped when both sides carry
// show IDs of the same kind and none of them agree (a same-named other show).
function titleOnlyConflict(row, identity, namesDiffer) {
  if (identity.episodeKey && row.episode_key === identity.episodeKey) return false;
  if (["imdb", "tmdb", "tvdb"].some((key) => identity.ids[key] && row[`${key}_id`] === identity.ids[key])) return false;
  if (identity.showKey && row.show_key === identity.showKey) return false;
  const compared = ["imdb", "tmdb", "tvdb"].filter((key) => identity.showIds[key] && row[`show_${key}_id`]);
  if (!compared.length) {
    const named = (title, ids) => ({ title, ids: Object.keys(ids).length ? ids : undefined });
    return namesDiffer(named(identity.showTitle, { ...identity.showIds, ...identity.ids }),
      { title: row.title, imdb_id: row.imdb_id || row.show_imdb_id, tmdb_id: row.tmdb_id || row.show_tmdb_id, tvdb_id: row.tvdb_id || row.show_tvdb_id }, true);
  }
  return compared.every((key) => row[`show_${key}_id`] !== identity.showIds[key]);
}

function itemIdsOf(media = {}) {
  return [...new Set([media.itemId, media.providerItemId, media.provider_item_id, media.ratingKey, media.source_item_id]
    .map(text).filter(Boolean))];
}

// The rewatch episodes this media item names: alias matches plus frozen item
// IDs on the reporting connection (robust to alternate episode numbering).
export function rewatchEpisodesFor(media = {}, { connectionId = "", namesDiffer = namesDifferToRecognise } = {}) {
  const identity = rewatchIdentity(media);
  if (!identity) return [];
  const byKey = new Map();
  for (const row of findRewatchEpisodeMatches(identity)) {
    if (!titleOnlyConflict(row, identity, namesDiffer)) byKey.set(`${row.run_id}\u0000${row.episode_key}`, row);
  }
  const connId = text(connectionId) || text(inboundTargetConnectionId(media, media.source));
  if (connId) {
    for (const itemId of itemIdsOf(media)) {
      for (const row of itemTargetsStmt.all(connId, itemId)) byKey.set(`${row.run_id}\u0000${row.episode_key}`, row);
    }
  }
  return [...byKey.values()].map((row) => ({ ...row, targets: episodeTargetsStmt.all(row.run_id, row.episode_key) }));
}

const episodeProtected = (episode) => (episode.status === "pending" && episode.run_status === "active")
  || episode.targets.some((row) => targetState(row).protects);

function eventTimeMs(media = {}) {
  const raw = media.eventAt ?? media.sourceTimestamp ?? media.source_timestamp ?? media.watchProvenance?.source_timestamp;
  const parsed = typeof raw === "number" ? raw : Date.parse(text(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// Returns the reason an automatic inbound unplayed must be ignored, or "".
// Protection is episode-wide; after it ends, a restore's echo window and an
// event older than the episode's settlement are still rejected as stale.
export function rewatchInboundUnplayedBlock(media = {}, { now = Date.now() } = {}) {
  const eventAt = eventTimeMs(media);
  if (!hasAnyRewatchState(now) && !(eventAt && settledSinceStmt.get(eventAt)?.any_state)) return "";
  const episodes = rewatchEpisodesFor(media);
  if (!episodes.length) return "";
  if (episodes.some(episodeProtected)) return REWATCH_UNPLAYED_SKIP;
  if (episodes.some((episode) => episode.targets.some((row) => Number(row.echo_expires_at) > now))) return REWATCH_UNPLAYED_SKIP;
  if (eventAt && episodes.some((episode) => episode.targets.some((row) => Number(row.settled_at) >= eventAt))) return REWATCH_UNPLAYED_SKIP;
  return "";
}

// The applyUnwatchedTransition result for a shielded event: nothing deleted,
// nothing dispatched, not counted toward the automatic-unwatch burst guard.
export function rewatchShieldedUnwatchResult(id = "") {
  return {
    wasDeleted: false, id, alreadyUnwatched: true, deferred: true, rewatchShielded: true,
    summary: { skipped: true, status: "skipped", details: REWATCH_UNPLAYED_SKIP, targetStates: [] },
  };
}

// Webhook unplayed hook for routes/sync.js. Returns the response body, or null.
export function rewatchWebhookUnplayedResponse(media = {}) {
  return rewatchInboundUnplayedBlock(media) ? { ok: true, deleted: false, unplayed: true, inserted: false, skipped: true, reason: REWATCH_UNPLAYED_SKIP } : null;
}

// Explicit Plekt unwatch: the user's decision wins, so the episode's
// outstanding rewatch work (reset, read or restore) is cancelled first.
export function cancelRewatchForExplicitUnwatch(media = {}, { now = Date.now() } = {}) {
  if (!hasAnyRewatchState(now)) return 0;
  let cancelled = 0;
  for (const episode of rewatchEpisodesFor(media, { namesDiffer: namesDifferToChange })) {
    if (episodeProtected(episode) && cancelRewatchEpisodeWork({ runId: episode.run_id, episodeKey: episode.episode_key, now }).ok) cancelled += 1;
  }
  return cancelled;
}

function targetConnection(target) {
  if (target && typeof target === "object") {
    return { provider: text(target.provider || target.target).toLowerCase(), connectionId: text(target.connectionId || target.connection_id) };
  }
  return { provider: text(target).toLowerCase(), connectionId: "" };
}

// Per connection. A target without a connection ID (legacy single-server
// config) matches the provider's rows. Rows named in the payload's Stop-restore
// authorization are allowed through only while they are restore writes.
export function rewatchWatchedPushBlock(media = {}, target, { now = Date.now() } = {}) {
  if (!media || !hasAnyRewatchState(now)) return "";
  const { provider, connectionId } = targetConnection(target);
  if (!provider && !connectionId) return "";
  const authorized = new Set((Array.isArray(media[REWATCH_RESTORE_KEY]) ? media[REWATCH_RESTORE_KEY] : []).map(text));
  for (const episode of rewatchEpisodesFor(media, { connectionId })) {
    const rows = episode.targets.filter((row) => (connectionId ? row.connection_id === connectionId : row.provider === provider)
      && targetState(row).protects);
    if (rows.some((row) => !(authorized.has(row.id) && row.operation === "restore"))) return REWATCH_WATCHED_SKIP;
  }
  return "";
}

export const isRewatchTargetShielded = (media, target, options) => Boolean(rewatchWatchedPushBlock(media, target, options));

// Central syncMediaPlaystate guard: returns the targets still allowed and
// policy-style skip entries for the rest (reported, never counted as sent).
export function partitionRewatchWatchedTargets(media, targets = [], decision = "skipped_by_policy") {
  const allowed = [];
  const skipped = [];
  for (const target of targets) {
    const detail = rewatchWatchedPushBlock(media, target);
    if (detail) skipped.push({ ...target, decision, detail });
    else allowed.push(target);
  }
  return { allowed, skipped };
}

// Force Sync planner: moves planned watched writes to protected targets into
// the plan's skipped list, so the summary shows why they were left alone.
export function withoutRewatchProtectedWrites(actions = [], skipped = []) {
  if (!hasAnyRewatchState()) return actions;
  return actions.filter((action) => {
    if (action.kind !== "mark_played") return true;
    const detail = rewatchWatchedPushBlock(action.media, { provider: action.target, connectionId: action.connectionId });
    if (!detail) return true;
    skipped.push({ code: "rewatch_target", kind: "withheld", side: action.connectionId || action.target, mediaKey: action.mediaKey, title: action.media?.title, target: action.target,
      ...(action.connectionId ? { connectionId: action.connectionId } : {}), reason: detail });
    return false;
  });
}

// Force Sync executor and Full Sync push-out recheck at execution time, so a
// plan computed before a reset never overwrites it.
export function rewatchActionBlocked(action = {}) {
  return action.kind === "mark_played"
    ? rewatchWatchedPushBlock(action.media, { provider: action.target || action.provider, connectionId: action.connectionId })
    : "";
}
