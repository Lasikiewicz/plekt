import crypto from "node:crypto";
import { db, bumpUpNextVersion, parseJson, toJson } from "../db.js";
import { normalizeUpNextCandidate, upNextIdentityAliases } from "./upNextIdentity.js";

// Dismissals were browser-local until this module existed, which meant the
// server's queue and the user's queue were different lists. Anything pushing
// from outside that one browser session - the API, a second device, a
// scheduled job - sent the dismissed items straight back to every media
// server. See docs/decisions.md entry 23.
const MAX_DISMISSALS = 500;

function queueAutomaticUpNextSync(reason) {
  void import("./upNextAutoSync.js")
    .then(({ requestUpNextAutoSync }) => requestUpNextAutoSync(reason))
    .catch((error) => console.error(`[up-next] Automatic sync request failed: ${error?.message || error}`));
}

const upsertStmt = db.prepare(`
  INSERT INTO up_next_dismissals
    (id, aliases_json, media_key, media_type, title, show_title, episode_title, season, episode, snapshot_json, dismissed_at,
     dismissal_scope, source_provider, source_connection_id, event_at, window_start_at, window_end_at, detected_at, prior_source_updated_at)
  VALUES
    (@id, @aliases_json, @media_key, @media_type, @title, @show_title, @episode_title, @season, @episode, @snapshot_json, @dismissed_at,
     @dismissal_scope, @source_provider, @source_connection_id, @event_at, @window_start_at, @window_end_at, @detected_at, @prior_source_updated_at)
  ON CONFLICT(id) DO UPDATE SET
    aliases_json = excluded.aliases_json,
    media_key = excluded.media_key,
    media_type = excluded.media_type,
    title = excluded.title,
    show_title = excluded.show_title,
    episode_title = excluded.episode_title,
    season = excluded.season,
    episode = excluded.episode,
    snapshot_json = excluded.snapshot_json,
    dismissed_at = excluded.dismissed_at,
    dismissal_scope = excluded.dismissal_scope,
    source_provider = excluded.source_provider,
    source_connection_id = excluded.source_connection_id,
    event_at = excluded.event_at,
    window_start_at = excluded.window_start_at,
    window_end_at = excluded.window_end_at,
    detected_at = excluded.detected_at,
    prior_source_updated_at = excluded.prior_source_updated_at
`);
const selectAllStmt = db.prepare("SELECT * FROM up_next_dismissals ORDER BY dismissed_at DESC");
const selectUnwatchedHistoryStmt = db.prepare(
  "SELECT * FROM watch_history WHERE sync_action IN ('unwatched', 'unplayed') AND updated_at > ? ORDER BY updated_at DESC",
);
const deleteStmt = db.prepare("DELETE FROM up_next_dismissals WHERE id = ?");
const deleteAllStmt = db.prepare("DELETE FROM up_next_dismissals");
const cancelJobsForDismissalStmt = db.prepare(`
  UPDATE up_next_removal_jobs
     SET status = 'cancelled', updated_at = ?
   WHERE dismissal_id = ? AND status IN ('pending', 'failed')
`);
const cancelAllJobsStmt = db.prepare(`
  UPDATE up_next_removal_jobs
     SET status = 'cancelled', updated_at = ?
   WHERE status IN ('pending', 'failed')
`);
const trimStmt = db.prepare(`
  DELETE FROM up_next_dismissals
   WHERE id IN (SELECT id FROM up_next_dismissals ORDER BY dismissed_at DESC LIMIT -1 OFFSET ?)
`);

function text(value = "") {
  return String(value ?? "").trim();
}

function number(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveIntOrNull(value) {
  const parsed = number(value);
  return parsed !== null && parsed > 0 ? Math.trunc(parsed) : null;
}

function nonNegativeIntOrNull(value) {
  const parsed = number(value);
  return parsed !== null && parsed >= 0 ? Math.trunc(parsed) : null;
}

function normalizeScope(value) {
  const raw = text(value).toLowerCase();
  return ["item", "season", "show", "rewatch"].includes(raw) ? raw : "show";
}

// A card from an active show rewatch carries its run id. A "rewatch" scope
// dismissal stores only this alias, so it hides that run's rewatch card and
// nothing else: not the show's "new" card, not a later run, not the episode
// once the run is over (plan/active/show-rewatch, Step 5).
function rewatchRunAlias(item = {}) {
  const lane = text(item.up_next_lane ?? item.upNextLane).toLowerCase();
  const runId = text(item.rewatch_run_id ?? item.rewatchRunId).toLowerCase();
  return lane === "rewatch" && runId ? `rewatch-run:${runId}` : "";
}

// An episode keeps its identity across re-matches and provider id changes, so
// the coordinate is stored alongside the provider aliases. Without it a
// dismissal would be lost the moment the item's native id changed.
function coordinateAlias(item = {}) {
  const showTitle = showTitleKey(item);
  const season = number(item.season);
  const episode = number(item.episode);
  if (!showTitle || season === null || episode === null) return "";
  return `coordinate:${showTitle}:s${season}:e${episode}`;
}

function showTitleKey(item = {}) {
  return text(item.show_title || item.showTitle)
    .toLowerCase()
    .replace(/\(\d{4}\)/g, "")
    .replace(/\([^)]*\)$/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function showIdentityIds(item = {}) {
  const candidate = normalizeUpNextCandidate(item);
  const ids = {};
  for (const provider of ["imdb", "tmdb", "tvdb"]) {
    const values = [
      candidate[`show_${provider}_id`],
      item[`show_${provider}_id`],
      item[`show${provider[0].toUpperCase()}${provider.slice(1)}Id`],
      // Older dismissal snapshots stored the series id in the episode id
      // field, so keep that value as a migration bridge too.
      item[`${provider}_id`],
    ].map((value) => text(value).toLowerCase()).filter(Boolean);
    if (values.length) ids[provider] = new Set(values);
  }
  return ids;
}

// Two shows can share a title (Scrubs 2001 and its reboot), and so share the
// show:title and coordinate aliases. A TMDB or TVDB show id that disagrees
// proves they are different shows, so one's dismissal never hides, replaces
// or restores the other's.
function provenDifferentShow(dismissal, item = {}) {
  const left = normalizeUpNextCandidate(dismissal.snapshot || dismissal);
  const right = normalizeUpNextCandidate(item);
  return ["tmdb", "tvdb"].some((provider) => {
    const leftId = text(left[`show_${provider}_id`]).toLowerCase();
    const rightId = text(right[`show_${provider}_id`]).toLowerCase();
    return Boolean(leftId && rightId && leftId !== rightId);
  });
}

// Same show by provider id, or by title. A title-only dismissal may predate a
// corrected provider match, so a trailing disambiguator such as "(UK)" is
// presentation metadata here, not identity.
function sameShowIdentity(dismissal, item = {}) {
  const dismissalIds = showIdentityIds(dismissal.snapshot || dismissal);
  const itemIds = showIdentityIds(item);
  if (Object.keys(itemIds).some((provider) => [...(itemIds[provider] || [])].some((id) => dismissalIds[provider]?.has(id)))) {
    return true;
  }
  return Boolean(showTitleKey(dismissal) && showTitleKey(item) && showTitleKey(dismissal) === showTitleKey(item));
}

function dismissalMatchesRematchedEpisode(dismissal, item = {}) {
  if (dismissal.media_type !== "episode" || dismissal.dismissal_scope === "rewatch") return false;
  const candidate = normalizeUpNextCandidate(item);
  if (candidate.media_type !== "episode") return false;
  const dismissalSeason = number(dismissal.season);
  const dismissalEpisode = number(dismissal.episode);
  if (dismissalSeason === null || dismissalEpisode === null) return false;
  if (dismissalSeason !== number(candidate.season) || dismissalEpisode !== number(candidate.episode)) return false;
  // A title-only match here allows the corrected watch record to retire the stale row
  // without relying on a media-server lookup.
  return sameShowIdentity(dismissal, item);
}

function showAliases(item = {}) {
  const candidate = normalizeUpNextCandidate(item);
  if (candidate.media_type !== "episode") return [];
  const aliases = [];
  for (const provider of ["imdb", "tmdb", "tvdb"]) {
    const id = text(candidate[`show_${provider}_id`]);
    if (id) aliases.push(`show:${provider}:${id.toLowerCase()}`);
  }
  const nativeSeriesId = text(candidate.series_provider_item_id);
  const nativeProvider = text(candidate.provider || candidate.source).toLowerCase();
  if (nativeSeriesId && nativeProvider) aliases.push(`show:native:${nativeProvider}:${nativeSeriesId.toLowerCase()}`);
  const showTitle = text(candidate.show_title)
    .toLowerCase()
    .replace(/\(\d{4}\)/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (showTitle) aliases.push(`show:title:${showTitle}`);
  return aliases;
}

// A show beside a rewatch has two cards, and Remove asks whether to hide that
// card's season or the whole show (loose-ends step 20). Every episode is
// looked up under both, so a season dismissal stores only its season aliases.
function seasonAliases(candidate, shows) {
  const season = number(candidate.season);
  if (season == null) return [];
  return shows.map((alias) => `season:${alias.slice("show:".length)}:s${season}`);
}

export function dismissalAliases(item = {}) {
  const runAlias = rewatchRunAlias(item);
  if (normalizeScope(item.dismissal_scope ?? item.dismissalScope) === "rewatch") return runAlias ? [runAlias] : [];
  const candidateInput = item.provider_items || item.providerItems || !item.providerItemIds
    ? item
    : { ...item, provider_items: item.providerItemIds };
  const candidate = normalizeUpNextCandidate(candidateInput);
  const aliases = new Set(upNextIdentityAliases(candidate));
  const scope = normalizeScope(item.dismissal_scope ?? item.dismissalScope);
  if (scope !== "item") {
    const shows = showAliases(candidate);
    if (scope !== "season") {
      for (const alias of shows) aliases.add(alias);
    }
    for (const alias of seasonAliases(candidate, shows)) aliases.add(alias);
  }
  for (const key of [item.id, item.media_key, item.mediaKey]) {
    const value = text(key);
    if (value) aliases.add(`key:${value.toLowerCase()}`);
  }
  const siloIds = new Set();
  const collectSiloValues = (raw) => {
    for (const value of (Array.isArray(raw) ? raw : [raw])) {
      const id = text(value);
      if (id) siloIds.add(id.toLowerCase());
    }
  };
  for (const providerMap of [item.provider_items, item.providerItems, item.providerItemIds, item.provider_item_ids]) {
    if (!providerMap || typeof providerMap !== "object") continue;
    for (const [provider, values] of Object.entries(providerMap)) {
      const provLower = String(provider).toLowerCase();
      if (provLower === "silo" || provLower.startsWith("silo:")) collectSiloValues(values);
      for (const value of (Array.isArray(values) ? values : [values])) {
        const id = text(value);
        if (id) aliases.add(`provider:${provLower}:${id.toLowerCase()}`);
      }
    }
  }
  collectSiloValues([item.silo_id, item.siloId]);
  if (text(item.provider || item.source).toLowerCase() === "silo") {
    collectSiloValues([item.provider_item_id, item.providerItemId]);
  }
  for (const id of siloIds) {
    aliases.add(`provider:silo:${id}`);
    aliases.add(`native:silo:${id}`);
  }
  const coordinate = coordinateAlias(item);
  if (coordinate) aliases.add(coordinate);
  if (runAlias) aliases.add(runAlias);
  return [...aliases].filter(Boolean);
}

export function recordUpNextDismissal(item = {}, { now = Date.now(), queueAutoSync = true } = {}) {
  const aliases = dismissalAliases(item);
  if (!aliases.length) return null;
  const id = text(item.dismissal_id) || crypto.randomUUID();
  const dismissedAt = Number(now) || Date.now();
  const dismissalScope = normalizeScope(item.dismissal_scope ?? item.dismissalScope);
  const sourceProvider = text(item.source_provider ?? item.sourceProvider).toLowerCase();
  const sourceConnectionId = text(item.source_connection_id ?? item.sourceConnectionId);
  const explicitEventAt = positiveIntOrNull(item.event_at ?? item.eventAt);
  const isManualPlekt = (!sourceProvider || sourceProvider === "plekt") && explicitEventAt === null;
  const eventAt = isManualPlekt ? dismissedAt : explicitEventAt;
  const windowStartAt = isManualPlekt
    ? (nonNegativeIntOrNull(item.window_start_at ?? item.windowStartAt) ?? dismissedAt)
    : nonNegativeIntOrNull(item.window_start_at ?? item.windowStartAt);
  const windowEndAt = isManualPlekt
    ? (nonNegativeIntOrNull(item.window_end_at ?? item.windowEndAt) ?? dismissedAt)
    : nonNegativeIntOrNull(item.window_end_at ?? item.windowEndAt);
  const detectedAt = positiveIntOrNull(item.detected_at ?? item.detectedAt) ?? dismissedAt;
  const priorSourceUpdatedAt = nonNegativeIntOrNull(item.prior_source_updated_at ?? item.priorSourceUpdatedAt);

  const row = {
    id,
    aliases_json: toJson(aliases),
    media_key: text(item.media_key || item.mediaKey) || null,
    media_type: text(item.media_type || item.mediaType || item.type) || null,
    title: text(item.title) || null,
    show_title: text(item.show_title || item.showTitle) || null,
    episode_title: text(item.episode_title || item.episodeTitle) || null,
    season: number(item.season),
    episode: number(item.episode),
    snapshot_json: toJson(item),
    dismissed_at: dismissedAt,
    dismissal_scope: dismissalScope,
    source_provider: sourceProvider,
    source_connection_id: sourceConnectionId,
    event_at: eventAt,
    window_start_at: windowStartAt,
    window_end_at: windowEndAt,
    detected_at: detectedAt,
    prior_source_updated_at: priorSourceUpdatedAt,
  };
  // One dismissal per identity: re-dismissing an item that already has a row
  // under an overlapping alias replaces it rather than accumulating rows that
  // all resolve to the same card.
  const existing = findDismissalByAliases(aliases, item);
  db.transaction(() => {
    if (existing && existing.id !== id) {
      cancelJobsForDismissalStmt.run(dismissedAt, existing.id);
      deleteStmt.run(existing.id);
    }
    upsertStmt.run(row);
    trimStmt.run(MAX_DISMISSALS);
  }).immediate();
  bumpUpNextVersion();
  if (queueAutoSync !== false) queueAutomaticUpNextSync("Up Next dismissal changed");
  return id;
}

function rowToDismissal(row) {
  return {
    id: row.id,
    aliases: parseJson(row.aliases_json, []) || [],
    media_key: row.media_key || "",
    media_type: row.media_type || "",
    title: row.title || "",
    show_title: row.show_title || "",
    episode_title: row.episode_title || "",
    season: row.season,
    episode: row.episode,
    snapshot: parseJson(row.snapshot_json, {}) || {},
    dismissed_at: Number(row.dismissed_at || 0),
    dismissal_scope: normalizeScope(row.dismissal_scope),
    source_provider: text(row.source_provider).toLowerCase(),
    source_connection_id: text(row.source_connection_id),
    event_at: row.event_at != null ? Number(row.event_at) : null,
    window_start_at: row.window_start_at != null ? Number(row.window_start_at) : null,
    window_end_at: row.window_end_at != null ? Number(row.window_end_at) : null,
    detected_at: row.detected_at != null ? Number(row.detected_at) : null,
    prior_source_updated_at: row.prior_source_updated_at != null ? Number(row.prior_source_updated_at) : null,
  };
}

export function listUpNextDismissals() {
  return selectAllStmt.all().map(rowToDismissal);
}

function findDismissalByAliases(aliases = [], item = {}) {
  const wanted = new Set(aliases);
  if (!wanted.size) return null;
  for (const row of selectAllStmt.all()) {
    const stored = parseJson(row.aliases_json, []) || [];
    if (!stored.some((alias) => wanted.has(alias))) continue;
    const dismissal = rowToDismissal(row);
    if (!provenDifferentShow(dismissal, item)) return dismissal;
  }
  return null;
}

export function findMatchingUpNextDismissals(item = {}) {
  const lookupItem = item?.dismissal_scope || item?.dismissalScope
    ? { ...item, dismissal_scope: "show", dismissalScope: "show" }
    : item;
  const wanted = new Set(dismissalAliases(lookupItem));
  if (!wanted.size && !text(item?.show_title || item?.showTitle)) return [];
  return listUpNextDismissals()
    .filter((dismissal) => !provenDifferentShow(dismissal, item))
    .filter((dismissal) => (
      dismissal.aliases.some((alias) => wanted.has(alias))
      || dismissalMatchesRematchedEpisode(dismissal, item)
    ));
}

export function isDismissalSupersededByPlayback(dismissal, { sourceUpdatedAt = 0, hasRealProgress = true } = {}) {
  const playAt = Number(sourceUpdatedAt);
  if (!hasRealProgress || !Number.isFinite(playAt) || playAt <= 0) return false;
  const eventAt = Number(dismissal?.event_at || 0);
  if (eventAt > 0) return playAt > eventAt;
  // Legacy rows created prior to migration 73 have no event_at or window_start_at.
  if ((!dismissal?.source_provider || dismissal.source_provider === "plekt") && !Number(dismissal?.window_start_at || 0)) {
    return playAt > Number(dismissal?.dismissed_at || 0);
  }
  const windowStart = Number(dismissal?.window_start_at || dismissal?.dismissed_at || 0);
  const prior = Number(dismissal?.prior_source_updated_at || 0);
  return playAt >= windowStart && playAt > prior;
}

export function evaluatePlaybackAgainstDismissal(item = {}, { sourceUpdatedAt = 0, hasRealProgress = true } = {}) {
  const dismissals = findMatchingUpNextDismissals(item);
  if (!dismissals.length) {
    return { dismissed: false, superseded: false, reason: "not_dismissed", dismissals: [] };
  }
  const allSuperseded = dismissals.every((dismissal) => (
    isDismissalSupersededByPlayback(dismissal, { sourceUpdatedAt, hasRealProgress })
  ));
  if (allSuperseded) {
    return { dismissed: true, superseded: true, reason: "superseded_by_newer_playback", dismissals };
  }
  const numericUpdatedAt = Number(sourceUpdatedAt || 0);
  return {
    dismissed: true,
    superseded: false,
    reason: (!hasRealProgress || !Number.isFinite(numericUpdatedAt) || numericUpdatedAt <= 0)
      ? "undated_or_no_progress"
      : "stale_before_dismissal",
    dismissals,
  };
}

function deleteDismissalRows(dismissals = [], { now = Date.now(), queueAutoSync = false, reason = "" } = {}) {
  const updatedAt = Number(now) || Date.now();
  const dismissalIds = [];
  const retired = db.transaction(() => {
    let count = 0;
    for (const dismissal of dismissals) {
      cancelJobsForDismissalStmt.run(updatedAt, dismissal.id);
      const changes = deleteStmt.run(dismissal.id).changes;
      if (changes > 0) {
        count += changes;
        dismissalIds.push(dismissal.id);
      }
    }
    return count;
  }).immediate();
  if (retired > 0) {
    bumpUpNextVersion();
    if (queueAutoSync) queueAutomaticUpNextSync(reason);
  }
  return { retired, dismissalIds };
}

export function retireSupersededUpNextDismissals(item = {}, { sourceUpdatedAt = 0, hasRealProgress = true, queueAutoSync = false, now = Date.now() } = {}) {
  const evaluation = evaluatePlaybackAgainstDismissal(item, { sourceUpdatedAt, hasRealProgress });
  if (!evaluation.dismissed || !evaluation.superseded) {
    return { retired: 0, dismissalIds: [] };
  }
  return deleteDismissalRows(evaluation.dismissals, { now, queueAutoSync, reason: "Up Next dismissal superseded by newer playback" });
}

// Run-scoped rewatch card dismissals (scope "rewatch", keyed by run id) whose
// episode is this item. Ordinary matching never sees them, so they never hide
// or block the episode's other cards. Used only to revive the card on playback
// (Decision 31); see rewatchCardRevival.js.
export function findRewatchCardDismissalsForEpisode(item = {}) {
  const candidate = normalizeUpNextCandidate(item);
  if (candidate.media_type !== "episode") return [];
  const season = number(candidate.season);
  const episode = number(candidate.episode);
  if (season === null || episode === null) return [];
  return listUpNextDismissals().filter((dismissal) => (
    dismissal.dismissal_scope === "rewatch"
    && Number(dismissal.season) === season
    && Number(dismissal.episode) === episode
    && !provenDifferentShow(dismissal, item)
    && sameShowIdentity(dismissal, item)
  ));
}

export function retireUpNextDismissals(dismissals = [], { now = Date.now(), queueAutoSync = false, reason = "Up Next dismissal retired" } = {}) {
  return deleteDismissalRows(dismissals, { now, queueAutoSync, reason });
}

export function restoreUpNextDismissal(id) {
  const key = text(id);
  if (!key) return false;
  const now = Date.now();
  const removed = db.transaction(() => {
    cancelJobsForDismissalStmt.run(now, key);
    return deleteStmt.run(key).changes > 0;
  }).immediate();
  if (removed) {
    bumpUpNextVersion();
    queueAutomaticUpNextSync("Up Next dismissal restored");
  }
  return removed;
}

export function restoreAllUpNextDismissals() {
  const now = Date.now();
  const removed = db.transaction(() => {
    cancelAllJobsStmt.run(now);
    return deleteAllStmt.run().changes;
  }).immediate();
  if (removed) {
    bumpUpNextVersion();
    queueAutomaticUpNextSync("All Up Next dismissals restored");
  }
  return removed;
}

// An explicit local unwatch makes any matching dismissal stale: the item is
// eligible to enter Up Next again. Keep this server-side so the cleanup still
// happens when a provider is unavailable, the browser is stale, or the
// unwatch originated from another Plembfin client.
export function restoreUpNextDismissalsForMedia(item = {}, { after = 0 } = {}) {
  const lookupItem = item?.dismissal_scope || item?.dismissalScope
    ? { ...item, dismissal_scope: "show", dismissalScope: "show" }
    : item;
  const wanted = new Set(dismissalAliases(lookupItem));
  if (!wanted.size) return 0;
  const threshold = Number(after) || 0;
  const matches = selectAllStmt.all()
    .map(rowToDismissal)
    .filter((dismissal) => threshold <= 0 || dismissal.dismissed_at <= threshold)
    .filter((dismissal) => !provenDifferentShow(dismissal, item))
    .filter((dismissal) => dismissal.aliases.some((alias) => wanted.has(alias)) || dismissalMatchesRematchedEpisode(dismissal, item));
  if (!matches.length) return 0;
  const now = Date.now();
  const removed = db.transaction(() => matches.reduce((count, dismissal) => {
    cancelJobsForDismissalStmt.run(now, dismissal.id);
    return count + deleteStmt.run(dismissal.id).changes;
  }, 0)).immediate();
  if (removed) {
    bumpUpNextVersion();
    queueAutomaticUpNextSync("Up Next dismissal restored after unwatch");
  }
  return removed;
}

// Clean up rows written before the server-side unwatch hook existed. The
// dismissed popup is allowed to reconcile itself from canonical local history,
// so a stale browser or an older build cannot leave a permanently visible
// dismissal behind. The unwatch time is the row's created_at: later bookkeeping
// (dispatch telemetry, artwork, ids) bumps updated_at, and comparing against
// that deleted the dismissal Remove from Up Next records just after its unwatch.
export function restoreUpNextDismissalsSupersededByUnwatch() {
  let restored = 0;
  for (const row of selectUnwatchedHistoryStmt.all(0)) {
    restored += restoreUpNextDismissalsForMedia({
      ...row,
      media_type: row.media_type || "episode",
      show_title: row.show_title || "",
      show_tmdb_id: row.tmdb_id || "",
      show_tvdb_id: row.tvdb_id || "",
      show_imdb_id: row.imdb_id || "",
    }, { after: row.created_at || row.updated_at });
  }
  return restored;
}

// Returns a predicate rather than testing one item at a time: the projection
// checks every candidate, and re-reading and re-parsing the table for each one
// turns a cheap filter into a per-item table scan.
export function createUpNextDismissalFilter() {
  const dismissals = listUpNextDismissals();
  if (!dismissals.length) {
    return { isDismissed: () => false, dismissedAt: () => 0, count: 0 };
  }
  // An alias can belong to several dismissals (two same-title shows share
  // show:title), so keep them all, newest first, and skip a different show's.
  const byAlias = new Map();
  for (const dismissal of dismissals) {
    for (const alias of dismissal.aliases) {
      if (!byAlias.has(alias)) byAlias.set(alias, []);
      byAlias.get(alias).push(dismissal);
    }
  }
  for (const list of byAlias.values()) list.sort((a, b) => b.dismissed_at - a.dismissed_at);
  const lookup = (candidate) => {
    for (const alias of dismissalAliases(candidate)) {
      const hit = byAlias.get(alias)?.find((dismissal) => !provenDifferentShow(dismissal, candidate));
      if (hit) return hit;
    }
    return null;
  };
  return {
    count: dismissals.length,
    dismissedAt: (candidate) => lookup(candidate)?.dismissed_at || 0,
    isDismissed: (candidate) => Boolean(lookup(candidate)),
    match: lookup,
  };
}
