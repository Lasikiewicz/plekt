import crypto from "node:crypto";
import { db, parseJson, toJson, transaction } from "../db.js";
import { resolveDefaultConnectionId } from "./mediaConnectionRepo.js";
import { createRatingSourceLookup, normalizePersonalRatingMedia, personalRatingMediaAliases, ratingMediaForStorage, recognisedRatingTitle, showTitleKey } from "./personalRatingIdentity.js";
import { idsConflict } from "./personalWatchlistIdentity.js";
import { trackerRatingProviderIds } from "./trackers/registry.js";

// The rating tables' provider columns are free text (migration 58); this list,
// derived from the tracker registry, is the authority every write checks.
export const PERSONAL_RATING_PROVIDERS = ["plex", "emby", "jellyfin", ...trackerRatingProviderIds()];
// Rows naming a provider outside that list (a restore or downgrade) are
// quarantined: kept untouched, and never claimed, listed or counted.
const KNOWN_PROVIDER_SQL = `provider IN (${PERSONAL_RATING_PROVIDERS.map((provider) => `'${provider}'`).join(",")})`;
const QUEUE_STATUSES = ["pending", "processing", "succeeded", "not_found", "reauth_required", "failed", "held"];
const SOURCE_STATUSES = ["unknown", "synced", "pending", "conflict", "not_found", "reauth_required", "failed", "held"];
const MAX_ERROR_LENGTH = 1000;

function cleanError(value) {
  return String(value || "").trim().slice(0, MAX_ERROR_LENGTH) || null;
}

function providerOrThrow(provider) {
  const value = String(provider || "").trim().toLowerCase();
  if (!PERSONAL_RATING_PROVIDERS.includes(value)) throw new Error(`Unsupported rating provider: ${provider}`);
  return value;
}

function resolveRatingConnectionId(provider, connectionId) {
  return connectionId == null ? resolveDefaultConnectionId(provider) : String(connectionId).trim();
}

function ratingStateOrThrow(state) {
  const value = String(state || "").trim().toLowerCase();
  if (!new Set(["rated", "unrated"]).has(value)) throw new Error("Rating desired state must be rated or unrated");
  return value;
}

function mapSourceRow(row) {
  if (!row) return null;
  return {
    ...row,
    connectionId: row.connection_id || "",
    media: parseJson(row.media_json, {}),
    provider_ids: parseJson(row.provider_ids_json, {}),
    remote_rating: row.remote_rating == null ? null : Number(row.remote_rating),
    remote_state: row.remote_state || "unknown",
  };
}

function mapQueueRow(row) {
  if (!row) return null;
  return {
    ...row,
    connectionId: row.connection_id || "",
    media: parseJson(row.media_json, {}),
    desired_rating: row.desired_rating == null ? null : Number(row.desired_rating),
    canonical_version: Number(row.canonical_version || 0),
    attempt_count: Number(row.attempt_count || 0),
  };
}

function mapRunRow(row) {
  if (!row) return null;
  return {
    ...row,
    connectionId: row.connection_id || "",
    baseline_complete: Boolean(row.baseline_complete),
    status: row.status !== "running" && parseJson(row.cursor_json, null)?.ratingHold ? "held" : row.status,
    generation: Number(row.generation || 0),
    scanned_count: Number(row.scanned_count || 0),
    changed_count: Number(row.changed_count || 0),
    imported_count: Number(row.imported_count || 0),
    cleared_count: Number(row.cleared_count || 0),
    queued_count: Number(row.queued_count || 0),
    cursor: parseJson(row.cursor_json, null),
  };
}

export function listCanonicalPersonalRatings({ limit = 0, offset = 0 } = {}) {
  const safeLimit = Math.max(0, Math.round(Number(limit) || 0));
  const safeOffset = Math.max(0, Math.round(Number(offset) || 0));
  const sql = safeLimit > 0
    ? "SELECT * FROM personal_ratings ORDER BY canonical_updated_at DESC, updated_at DESC, media_key ASC LIMIT ? OFFSET ?"
    : "SELECT * FROM personal_ratings ORDER BY canonical_updated_at DESC, updated_at DESC, media_key ASC";
  return (safeLimit > 0 ? db.prepare(sql).all(safeLimit, safeOffset) : db.prepare(sql).all());
}

export function getCanonicalPersonalRating(mediaKey) {
  return db.prepare("SELECT * FROM personal_ratings WHERE media_key = ?").get(String(mediaKey || "")) || null;
}

export function findCanonicalPersonalRating(media = {}) {
  const aliases = personalRatingMediaAliases(media);
  if (aliases.length) {
    const placeholders = aliases.map(() => "?").join(",");
    const exact = db.prepare(`
      SELECT *
      FROM personal_ratings
      WHERE media_key IN (${placeholders})
      ORDER BY canonical_updated_at DESC, updated_at DESC, media_key ASC
      LIMIT 1
    `).get(...aliases);
    if (exact) return exact;
  }
  const type = String(media.media_type || media.mediaType || media.type || "").toLowerCase();
  const showTitle = String(media.show_title || media.showTitle || "").trim();
  if (type === "episode" && showTitle && media.season != null && media.episode != null) {
    const wanted = showTitleKey(showTitle);
    if (!wanted) return null;
    const candidates = db.prepare(`
      SELECT *
      FROM personal_ratings
      WHERE media_type = 'episode'
        AND season = ?
        AND episode = ?
      ORDER BY canonical_updated_at DESC, updated_at DESC, media_key ASC
    `).all(Number(media.season), Number(media.episode));
    const show = normalizePersonalRatingMedia({ ...media, media_type: "episode" });
    return candidates.find((row) => showTitleKey(row.show_title) === wanted && !idsConflict(show, row)) || null;
  }
  return null;
}

const hasRatingIds = (row) => Boolean(row.tmdb_id || row.tvdb_id || row.imdb_id);

// A rating without ids whose name differs from a stored one only in punctuation
// is that title: an import must not store and send it a second time.
export function hasRecognisedPersonalRating(media = {}) {
  const wanted = normalizePersonalRatingMedia(media);
  if (hasRatingIds(wanted)) return false;
  const episode = wanted.media_type === "episode";
  const name = recognisedRatingTitle(episode ? wanted.show_title : wanted.title);
  if (!name) return false;
  return db.prepare("SELECT * FROM personal_ratings WHERE media_type = ? AND season IS ? AND episode IS ?")
    .all(wanted.media_type, wanted.season, wanted.episode)
    .some((row) => !hasRatingIds(row) && recognisedRatingTitle(episode ? row.show_title : row.title) === name);
}

// Episode ratings of one show can sit under several keys. A same-named show with
// other ids is not that show.
export function deleteEpisodeRatingAliases(media, { keepMediaKey = "" } = {}) {
  if (media.media_type !== "episode") return;
  const rows = db.prepare("SELECT media_key, tmdb_id, tvdb_id, imdb_id FROM personal_ratings WHERE media_type = 'episode' AND lower(trim(show_title)) = lower(trim(?)) AND season = ? AND episode = ?")
    .all(media.show_title, media.season, media.episode);
  const remove = db.prepare("DELETE FROM personal_ratings WHERE media_key = ?");
  for (const row of rows) {
    if (row.media_key !== keepMediaKey && !idsConflict(media, row)) remove.run(row.media_key);
  }
}

export function upsertCanonicalPersonalRating(media = {}, rating, { origin = "manual", timestamp = Date.now() } = {}) {
  const value = Number(rating);
  if (!Number.isInteger(value) || value < 1 || value > 10) throw new Error("Rating must be a whole number from 1 to 10");
  const stored = ratingMediaForStorage(media);
  const safeOrigin = ["manual", "import", "reconcile"].includes(origin) ? origin : "manual";
  const existing = getCanonicalPersonalRating(stored.media_key);
  db.prepare(`
    INSERT INTO personal_ratings
      (media_key, media_type, title, tmdb_id, tvdb_id, imdb_id, poster_url, overview, release_date,
       show_title, season, episode, episode_tmdb_id, episode_tvdb_id, episode_imdb_id, rating,
       origin, canonical_updated_at, created_at, updated_at)
    VALUES (@media_key, @media_type, @title, @tmdb_id, @tvdb_id, @imdb_id, @poster_url, @overview, @release_date,
       @show_title, @season, @episode, @episode_tmdb_id, @episode_tvdb_id, @episode_imdb_id, @rating,
       @origin, @canonical_updated_at, @created_at, @updated_at)
    ON CONFLICT(media_key) DO UPDATE SET
      media_type=excluded.media_type, title=excluded.title, tmdb_id=excluded.tmdb_id,
      tvdb_id=excluded.tvdb_id, imdb_id=excluded.imdb_id, poster_url=excluded.poster_url,
      overview=excluded.overview, release_date=excluded.release_date, show_title=excluded.show_title,
      season=excluded.season, episode=excluded.episode, episode_tmdb_id=excluded.episode_tmdb_id,
      episode_tvdb_id=excluded.episode_tvdb_id, episode_imdb_id=excluded.episode_imdb_id,
      rating=excluded.rating, origin=excluded.origin,
      canonical_updated_at=excluded.canonical_updated_at, updated_at=excluded.updated_at
  `).run({
    ...stored,
    rating: value,
    origin: safeOrigin,
    canonical_updated_at: Number(timestamp) || Date.now(),
    created_at: existing?.created_at || Number(timestamp) || Date.now(),
    updated_at: Number(timestamp) || Date.now(),
  });
  return getCanonicalPersonalRating(stored.media_key);
}

export function listRatingSourceRows(provider = "", { connectionId = null } = {}) {
  const source = provider ? providerOrThrow(provider) : "";
  const clauses = [source ? "provider = ?" : KNOWN_PROVIDER_SQL];
  const params = source ? [source] : [];
  if (connectionId != null) {
    clauses.push("connection_id = ?");
    params.push(String(connectionId).trim());
  }
  return db.prepare(`SELECT * FROM personal_rating_sources WHERE ${clauses.join(" AND ")} ORDER BY provider ASC, connection_id ASC, media_key ASC`).all(...params).map(mapSourceRow);
}

export function getRatingSourceRow(provider, mediaKey, { connectionId = null } = {}) {
  const source = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(source, connectionId);
  return mapSourceRow(db.prepare("SELECT * FROM personal_rating_sources WHERE provider = ? AND connection_id = ? AND media_key = ?").get(source, connId, String(mediaKey || "")));
}

// One Trakt queue batch can span many network awaits. SQLite data_version
// covers other connections. Temporary triggers cover writes by this connection
// without invalidating on the queue's own Trakt acknowledgements.
export function createTraktEpisodeSourceLookup() {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS rating_source_changes (revision INTEGER NOT NULL);
    INSERT INTO rating_source_changes SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM rating_source_changes);
    CREATE TEMP TRIGGER IF NOT EXISTS rating_source_insert AFTER INSERT ON main.personal_rating_sources
      WHEN NEW.provider != 'trakt' BEGIN UPDATE rating_source_changes SET revision = revision + 1; END;
    CREATE TEMP TRIGGER IF NOT EXISTS rating_source_delete AFTER DELETE ON main.personal_rating_sources
      WHEN OLD.provider != 'trakt' BEGIN UPDATE rating_source_changes SET revision = revision + 1; END;
    CREATE TEMP TRIGGER IF NOT EXISTS rating_source_update AFTER UPDATE OF provider, connection_id, media_key, media_json, provider_ids_json
      ON main.personal_rating_sources WHEN OLD.provider != 'trakt' OR NEW.provider != 'trakt'
      BEGIN UPDATE rating_source_changes SET revision = revision + 1; END;
  `);
  const revision = db.prepare("SELECT revision FROM temp.rating_source_changes");
  const lookups = new Map();
  let lastVersion;
  return (provider, media) => {
    const exact = getRatingSourceRow(provider, media.media_key);
    if (exact) return exact;
    const version = db.pragma("data_version", { simple: true }) + ":" + revision.get().revision;
    if (version !== lastVersion) {
      lookups.clear();
      lastVersion = version;
    }
    if (!lookups.has(provider)) lookups.set(provider, createRatingSourceLookup(listRatingSourceRows(provider), { apart: true }));
    return lookups.get(provider)(media);
  };
}

// A check reports every rating each time, nearly all of them unchanged. Those
// rows are left alone: last_seen_at, last_snapshot_generation and
// last_complete_snapshot_at date the last change, not the last check. When the
// last check ran, and whether it was complete, is in personal_rating_sync_runs.
// Removals come from comparing a check's own list with the stored rated rows.
export function upsertRatingSourceObservation({
  provider,
  connectionId = null,
  media,
  providerItemId = null,
  providerIds = {},
  remoteRating = null,
  remoteState = "unknown",
  remoteRatedAt = null,
  generation = null,
  lastSeenAt = Date.now(),
  lastInboundAt = null,
  syncStatus = "synced",
  lastError = null,
} = {}) {
  const source = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(source, connectionId);
  const normalizedState = ["rated", "unrated", "unknown"].includes(remoteState) ? remoteState : "unknown";
  const value = remoteRating == null ? null : Number(remoteRating);
  if (value != null && (!Number.isInteger(value) || value < 1 || value > 10)) throw new Error("Remote rating must be a whole number from 1 to 10");
  if (!SOURCE_STATUSES.includes(syncStatus)) syncStatus = "unknown";
  const stored = ratingMediaForStorage(media);
  const existing = getRatingSourceRow(source, stored.media_key, { connectionId: connId });
  db.prepare(`
    INSERT INTO personal_rating_sources
      (provider, connection_id, media_key, media_json, provider_item_id, provider_ids_json, remote_rating, remote_state,
       remote_rated_at, last_seen_at, last_snapshot_generation, last_complete_snapshot_at,
       last_inbound_at, last_outbound_rating, last_outbound_state, last_outbound_intent_id,
       last_outbound_at, sync_status, last_error)
    VALUES (@provider, @connection_id, @media_key, @media_json, @provider_item_id, @provider_ids_json, @remote_rating, @remote_state,
       @remote_rated_at, @last_seen_at, @last_snapshot_generation, @last_complete_snapshot_at,
       @last_inbound_at, @last_outbound_rating, @last_outbound_state, @last_outbound_intent_id,
       @last_outbound_at, @sync_status, @last_error)
    ON CONFLICT(provider, connection_id, media_key) DO UPDATE SET
      media_json=excluded.media_json, provider_item_id=COALESCE(excluded.provider_item_id, personal_rating_sources.provider_item_id),
      provider_ids_json=excluded.provider_ids_json, remote_rating=excluded.remote_rating,
      remote_state=excluded.remote_state, remote_rated_at=excluded.remote_rated_at,
      last_seen_at=excluded.last_seen_at, last_snapshot_generation=COALESCE(excluded.last_snapshot_generation, personal_rating_sources.last_snapshot_generation),
      last_complete_snapshot_at=COALESCE(excluded.last_complete_snapshot_at, personal_rating_sources.last_complete_snapshot_at),
      last_inbound_at=COALESCE(excluded.last_inbound_at, personal_rating_sources.last_inbound_at),
      sync_status=excluded.sync_status, last_error=excluded.last_error
    WHERE personal_rating_sources.media_json IS NOT excluded.media_json
      OR personal_rating_sources.provider_item_id IS NOT COALESCE(excluded.provider_item_id, personal_rating_sources.provider_item_id)
      OR personal_rating_sources.provider_ids_json IS NOT excluded.provider_ids_json
      OR personal_rating_sources.remote_rating IS NOT excluded.remote_rating
      OR personal_rating_sources.remote_state IS NOT excluded.remote_state
      OR personal_rating_sources.remote_rated_at IS NOT excluded.remote_rated_at
      OR personal_rating_sources.last_inbound_at IS NOT COALESCE(excluded.last_inbound_at, personal_rating_sources.last_inbound_at)
      OR personal_rating_sources.sync_status IS NOT excluded.sync_status
      OR personal_rating_sources.last_error IS NOT excluded.last_error
  `).run({
    provider: source,
    connection_id: connId,
    media_key: stored.media_key,
    media_json: toJson(stored),
    provider_item_id: providerItemId == null ? null : String(providerItemId),
    provider_ids_json: toJson(providerIds || {}),
    remote_rating: value,
    remote_state: normalizedState,
    remote_rated_at: remoteRatedAt == null ? null : Number(remoteRatedAt),
    last_seen_at: Number(lastSeenAt) || Date.now(),
    last_snapshot_generation: generation == null ? existing?.last_snapshot_generation ?? null : Number(generation),
    last_complete_snapshot_at: existing?.last_complete_snapshot_at ?? null,
    last_inbound_at: lastInboundAt == null ? existing?.last_inbound_at ?? null : Number(lastInboundAt),
    last_outbound_rating: existing?.last_outbound_rating ?? null,
    last_outbound_state: existing?.last_outbound_state ?? null,
    last_outbound_intent_id: existing?.last_outbound_intent_id ?? null,
    last_outbound_at: existing?.last_outbound_at ?? null,
    sync_status: syncStatus,
    last_error: cleanError(lastError),
  });
  return getRatingSourceRow(source, stored.media_key, { connectionId: connId });
}

export function ensureRatingSourceRow(provider, media, { now = Date.now(), connectionId = null } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const stored = ratingMediaForStorage(media);
  const existing = getRatingSourceRow(target, stored.media_key, { connectionId: connId });
  if (existing) return existing;
  return upsertRatingSourceObservation({
    provider: target,
    connectionId: connId,
    media: stored,
    providerIds: media?.provider_item_ids || {},
    remoteState: "unknown",
    syncStatus: "pending",
    lastSeenAt: now,
  });
}

export function markRatingSourceSnapshotComplete(provider, generation, completedAt = Date.now(), { connectionId = null } = {}) {
  const source = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(source, connectionId);
  return db.prepare(`
    UPDATE personal_rating_sources
    SET last_complete_snapshot_at = ?, sync_status = CASE WHEN sync_status = 'unknown' THEN 'synced' ELSE sync_status END
    WHERE provider = ? AND connection_id = ? AND last_snapshot_generation = ?
  `).run(Number(completedAt) || Date.now(), source, connId, Number(generation)).changes;
}

export function updateRatingSourceSyncStatus(provider, mediaKey, status, error = null, { connectionId = null } = {}) {
  const source = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(source, connectionId);
  const safeStatus = SOURCE_STATUSES.includes(status) ? status : "failed";
  return db.prepare(`
    UPDATE personal_rating_sources SET sync_status = ?, last_error = ? WHERE provider = ? AND connection_id = ? AND media_key = ?
  `).run(safeStatus, cleanError(error), source, connId, String(mediaKey || "")).changes;
}

export function markRatingSourceOutbound({ provider, connectionId = null, mediaKey, desiredState, desiredRating = null, intentId, timestamp = Date.now() } = {}) {
  const source = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(source, connectionId);
  const state = ratingStateOrThrow(desiredState);
  return db.prepare(`
    UPDATE personal_rating_sources
    SET last_outbound_rating = ?, last_outbound_state = ?, last_outbound_intent_id = ?,
        last_outbound_at = ?, sync_status = 'synced', last_error = NULL
    WHERE provider = ? AND connection_id = ? AND media_key = ?
  `).run(
    state === "rated" ? Number(desiredRating) : null,
    state,
    String(intentId || ""),
    Number(timestamp) || Date.now(),
    source,
    connId,
    String(mediaKey || ""),
  ).changes;
}

export function enqueuePersonalRatingMutation({
  provider,
  connectionId = null,
  media,
  desiredState,
  desiredRating = null,
  source = "manual",
  canonicalVersion = 0,
  intentId = crypto.randomUUID(),
  timestamp = Date.now(),
} = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const state = ratingStateOrThrow(desiredState);
  const safeSource = ["manual", "import", "reconcile", "push"].includes(source) ? source : "manual";
  const rating = desiredRating == null ? null : Number(desiredRating);
  if (state === "rated" && (!Number.isInteger(rating) || rating < 1 || rating > 10)) throw new Error("A rated queue item needs a whole number from 1 to 10");
  const stored = ratingMediaForStorage(media);
  const now = Number(timestamp) || Date.now();
  db.prepare(`
    INSERT INTO personal_rating_sync_queue
      (provider, connection_id, media_key, media_json, desired_state, desired_rating, source, intent_id,
       canonical_version, status, attempt_count, next_attempt_at, lease_owner, lease_expires_at,
       last_error, created_at, updated_at, succeeded_at)
    VALUES (@provider, @connection_id, @media_key, @media_json, @desired_state, @desired_rating, @source, @intent_id,
       @canonical_version, 'pending', 0, @next_attempt_at, NULL, NULL, NULL, @created_at, @updated_at, NULL)
    ON CONFLICT(provider, connection_id, media_key) DO UPDATE SET
      media_json=excluded.media_json, desired_state=excluded.desired_state, desired_rating=excluded.desired_rating,
      source=excluded.source, intent_id=excluded.intent_id, canonical_version=excluded.canonical_version,
      status='pending', attempt_count=0, next_attempt_at=excluded.next_attempt_at,
      lease_owner=NULL, lease_expires_at=NULL, last_error=NULL, updated_at=excluded.updated_at, succeeded_at=NULL
  `).run({
    provider: target,
    connection_id: connId,
    media_key: stored.media_key,
    media_json: toJson(stored),
    desired_state: state,
    desired_rating: state === "rated" ? rating : null,
    source: safeSource,
    intent_id: String(intentId),
    canonical_version: Number(canonicalVersion) || 0,
    next_attempt_at: now,
    created_at: now,
    updated_at: now,
  });
  return mapQueueRow(db.prepare("SELECT * FROM personal_rating_sync_queue WHERE provider = ? AND connection_id = ? AND media_key = ?").get(target, connId, stored.media_key));
}

export function claimPersonalRatingQueue({ provider = "", connectionId = null, limit = 20, owner = crypto.randomUUID(), now = Date.now(), leaseMs = 120_000 } = {}) {
  const target = provider ? providerOrThrow(provider) : "";
  const hasConnFilter = connectionId != null;
  const safeLimit = Math.max(1, Math.min(100, Math.round(Number(limit) || 20)));
  const current = Number(now) || Date.now();
  const rows = transaction(() => {
    const clauses = [
      target ? "provider = @provider" : KNOWN_PROVIDER_SQL,
      ...(hasConnFilter ? ["connection_id = @connectionId"] : []),
      `((status IN ('pending', 'failed') AND next_attempt_at <= @now)
        OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= @now))`,
    ];
    const candidates = db.prepare(`
      SELECT *
      FROM personal_rating_sync_queue
      WHERE ${clauses.join(" AND ")}
      ORDER BY updated_at ASC, provider ASC, connection_id ASC, media_key ASC
      LIMIT @limit
    `).all({ provider: target, ...(hasConnFilter ? { connectionId: String(connectionId).trim() } : {}), now: current, limit: safeLimit });
    const claimed = [];
    const update = db.prepare(`
      UPDATE personal_rating_sync_queue
      SET status='processing', attempt_count=attempt_count+1, lease_owner=?, lease_expires_at=?, updated_at=?
      WHERE provider=? AND connection_id=? AND media_key=? AND intent_id=?
    `);
    for (const row of candidates) {
      const result = update.run(String(owner), current + Math.max(10_000, Number(leaseMs) || 120_000), current, row.provider, row.connection_id, row.media_key, row.intent_id);
      if (result.changes) claimed.push(mapQueueRow({ ...row, status: "processing", attempt_count: Number(row.attempt_count || 0) + 1, lease_owner: String(owner), lease_expires_at: current + Math.max(10_000, Number(leaseMs) || 120_000) }));
    }
    return claimed;
  });
  return { owner: String(owner), rows };
}

export function acknowledgePersonalRatingQueue({ provider, connectionId = null, mediaKey, media = null, intentId, desiredState, desiredRating = null, timestamp = Date.now() } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const state = ratingStateOrThrow(desiredState);
  const result = transaction(() => {
    const updated = db.prepare(`
      UPDATE personal_rating_sync_queue
      SET status='succeeded', lease_owner=NULL, lease_expires_at=NULL, last_error=NULL,
          updated_at=?, succeeded_at=?
      WHERE provider=? AND connection_id=? AND media_key=? AND intent_id=? AND status='processing'
    `).run(Number(timestamp) || Date.now(), Number(timestamp) || Date.now(), target, connId, String(mediaKey || ""), String(intentId || ""));
    if (!updated.changes) return false;
    if (media) ensureRatingSourceRow(target, media, { now: timestamp, connectionId: connId });
    markRatingSourceOutbound({ provider: target, connectionId: connId, mediaKey, desiredState: state, desiredRating, intentId, timestamp });
    return true;
  });
  return result;
}

export function failPersonalRatingQueue({ provider, connectionId = null, mediaKey, intentId, status = "failed", error = "", nextAttemptAt = Date.now() + 60_000, timestamp = Date.now() } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const safeStatus = QUEUE_STATUSES.includes(status) && status !== "processing" && status !== "pending" ? status : "failed";
  const result = transaction(() => {
    const updated = db.prepare(`
      UPDATE personal_rating_sync_queue
      SET status=?, lease_owner=NULL, lease_expires_at=NULL, last_error=?, next_attempt_at=?, updated_at=?
      WHERE provider=? AND connection_id=? AND media_key=? AND intent_id=? AND status='processing'
    `).run(safeStatus, cleanError(error), Number(nextAttemptAt) || Date.now() + 60_000, Number(timestamp) || Date.now(), target, connId, String(mediaKey || ""), String(intentId || ""));
    if (updated.changes) updateRatingSourceSyncStatus(target, mediaKey, safeStatus === "failed" ? "failed" : safeStatus, error, { connectionId: connId });
    return updated.changes > 0;
  });
  return result;
}

// A local intent that has not yet been confirmed on this provider. Plex, Emby,
// and Jellyfin expose no rating-modified time, so an undelivered local edit is
// the only evidence that Plembfin's value is newer than what the provider holds.
const OUTSTANDING_QUEUE_STATUSES = ["pending", "processing", "failed", "reauth_required"];

export function getOutstandingPersonalRatingIntent(provider, mediaKeys = [], { connectionId = null } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const keys = [...new Set((Array.isArray(mediaKeys) ? mediaKeys : [mediaKeys]).map((key) => String(key || "")).filter(Boolean))];
  if (!keys.length) return null;
  const row = db.prepare(`
    SELECT * FROM personal_rating_sync_queue
    WHERE provider = ? AND connection_id = ? AND media_key IN (${keys.map(() => "?").join(",")})
      AND status IN (${OUTSTANDING_QUEUE_STATUSES.map(() => "?").join(",")})
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(target, connId, ...keys, ...OUTSTANDING_QUEUE_STATUSES);
  return row ? mapQueueRow(row) : null;
}

// Drops an undelivered local intent for one provider once a newer value from
// that same provider has become canonical, so the stale local value is not
// written back over it. In-flight (processing) rows are left to finish.
export function supersedePersonalRatingIntent(provider, mediaKeys = [], { connectionId = null } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const keys = [...new Set((Array.isArray(mediaKeys) ? mediaKeys : [mediaKeys]).map((key) => String(key || "")).filter(Boolean))];
  if (!keys.length) return 0;
  return db.prepare(`
    DELETE FROM personal_rating_sync_queue
    WHERE provider = ? AND connection_id = ? AND media_key IN (${keys.map(() => "?").join(",")})
      AND status IN ('pending', 'failed', 'reauth_required', 'held')
  `).run(target, connId, ...keys).changes;
}

export function retryPersonalRatingQueue({ provider = "", connectionId = null, mediaKey = "", now = Date.now() } = {}) {
  const target = provider ? providerOrThrow(provider) : "";
  const clauses = ["status IN ('not_found','reauth_required','failed','held')", KNOWN_PROVIDER_SQL];
  const params = { now: Number(now) || Date.now() };
  if (target) { clauses.push("provider = @provider"); params.provider = target; }
  if (connectionId != null) { clauses.push("connection_id = @connectionId"); params.connectionId = String(connectionId).trim(); }
  if (mediaKey) { clauses.push("media_key = @mediaKey"); params.mediaKey = String(mediaKey); }
  return db.prepare(`
    UPDATE personal_rating_sync_queue
    SET status='pending', next_attempt_at=@now, last_error=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=@now
    WHERE ${clauses.join(" AND ")}
  `).run(params).changes;
}

export function listPersonalRatingQueue({ provider = "", connectionId = null, statuses = QUEUE_STATUSES, limit = 100 } = {}) {
  const target = provider ? providerOrThrow(provider) : "";
  const allowed = statuses.filter((value) => QUEUE_STATUSES.includes(value));
  if (!allowed.length) return [];
  const placeholders = allowed.map(() => "?").join(",");
  const clauses = [target ? "provider = ?" : KNOWN_PROVIDER_SQL];
  const params = target ? [target] : [];
  if (connectionId != null) {
    clauses.push("connection_id = ?");
    params.push(String(connectionId).trim());
  }
  clauses.push(`status IN (${placeholders})`);
  params.push(...allowed, Math.max(1, Math.min(500, Number(limit) || 100)));
  return db.prepare(`SELECT * FROM personal_rating_sync_queue WHERE ${clauses.join(" AND ")} ORDER BY updated_at ASC LIMIT ?`).all(...params).map(mapQueueRow);
}

export function ratingQueueCounts(provider = "", { connectionId = null } = {}) {
  const target = provider ? providerOrThrow(provider) : "";
  const clauses = [target ? "provider = ?" : KNOWN_PROVIDER_SQL];
  const params = target ? [target] : [];
  if (connectionId != null) {
    clauses.push("connection_id = ?");
    params.push(String(connectionId).trim());
  }
  const rows = db.prepare(`SELECT status, COUNT(*) AS count FROM personal_rating_sync_queue WHERE ${clauses.join(" AND ")} GROUP BY status`).all(...params);
  return Object.fromEntries(QUEUE_STATUSES.map((status) => [status, Number(rows.find((row) => row.status === status)?.count || 0)]));
}

export function getPersonalRatingSyncRun(provider, { connectionId = null } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  return mapRunRow(db.prepare("SELECT * FROM personal_rating_sync_runs WHERE provider = ? AND connection_id = ?").get(target, connId));
}

export function listPersonalRatingSyncRuns({ provider = "", connectionId = null } = {}) {
  const target = provider ? providerOrThrow(provider) : "";
  const clauses = [target ? "provider = ?" : KNOWN_PROVIDER_SQL];
  const params = target ? [target] : [];
  if (connectionId != null) {
    clauses.push("connection_id = ?");
    params.push(String(connectionId).trim());
  }
  return db.prepare(`SELECT * FROM personal_rating_sync_runs WHERE ${clauses.join(" AND ")} ORDER BY provider ASC, connection_id ASC`).all(...params).map(mapRunRow);
}

export function startPersonalRatingSyncRun(provider, mode = "baseline", timestamp = Date.now(), { connectionId = null } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const safeMode = mode === "import" ? "import" : "baseline";
  const now = Number(timestamp) || Date.now();
  const existing = getPersonalRatingSyncRun(target, { connectionId: connId });
  const generation = Number(existing?.generation || 0) + 1;
  const runId = crypto.randomUUID();
  db.prepare(`
    INSERT INTO personal_rating_sync_runs
      (provider, connection_id, run_id, generation, mode, status, baseline_complete, started_at, completed_at,
       scanned_count, changed_count, imported_count, cleared_count, queued_count, cursor_json, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL, 0, 0, 0, 0, 0, NULL, NULL, ?)
    ON CONFLICT(provider, connection_id) DO UPDATE SET
      run_id=excluded.run_id, generation=excluded.generation, mode=excluded.mode, status='running',
      started_at=excluded.started_at, completed_at=NULL, scanned_count=0, changed_count=0,
      imported_count=0, cleared_count=0, queued_count=0, cursor_json=NULL, last_error=NULL, updated_at=excluded.updated_at
  `).run(target, connId, runId, generation, safeMode, existing?.baseline_complete ? 1 : 0, now, now);
  return getPersonalRatingSyncRun(target, { connectionId: connId });
}

export function updatePersonalRatingSyncRun(provider, fields = {}, { connectionId = null } = {}) {
  const target = providerOrThrow(provider);
  const { connectionId: fieldConnId, ...restFields } = fields || {};
  const connId = resolveRatingConnectionId(target, connectionId ?? fieldConnId);
  const allowed = ["scanned_count", "changed_count", "imported_count", "cleared_count", "queued_count", "cursor_json", "last_error", "status", "baseline_complete"];
  const entries = Object.entries(restFields).filter(([key]) => allowed.includes(key));
  if (!entries.length) return getPersonalRatingSyncRun(target, { connectionId: connId });
  const values = { provider: target, connection_id: connId, updated_at: Date.now() };
  const setters = entries.map(([key, value]) => {
    values[key] = key === "cursor_json" ? (value == null ? null : toJson(value)) : key === "last_error" ? cleanError(value) : value;
    return `${key} = @${key}`;
  });
  setters.push("updated_at = @updated_at");
  db.prepare(`UPDATE personal_rating_sync_runs SET ${setters.join(", ")} WHERE provider = @provider AND connection_id = @connection_id`).run(values);
  return getPersonalRatingSyncRun(target, { connectionId: connId });
}

export function finishPersonalRatingSyncRun(provider, { status = "succeeded", completedAt = Date.now(), connectionId = null, ...fields } = {}) {
  const target = providerOrThrow(provider);
  const connId = resolveRatingConnectionId(target, connectionId);
  const safeStatus = ["succeeded", "partial", "failed"].includes(status) ? status : "failed";
  const values = { provider: target, connection_id: connId, status: safeStatus, completed_at: Number(completedAt) || Date.now(), updated_at: Number(completedAt) || Date.now() };
  const setters = ["status=@status", "completed_at=@completed_at", "updated_at=@updated_at"];
  for (const key of ["scanned_count", "changed_count", "imported_count", "cleared_count", "queued_count", "baseline_complete", "last_error", "cursor_json"]) {
    if (!(key in fields)) continue;
    values[key] = key === "cursor_json" ? (fields[key] == null ? null : toJson(fields[key])) : key === "last_error" ? cleanError(fields[key]) : fields[key];
    setters.push(`${key}=@${key}`);
  }
  db.prepare(`UPDATE personal_rating_sync_runs SET ${setters.join(", ")} WHERE provider=@provider AND connection_id=@connection_id`).run(values);
  return getPersonalRatingSyncRun(target, { connectionId: connId });
}

export function personalRatingRepositoryStatus() {
  return {
    queue: ratingQueueCounts(),
    runs: listPersonalRatingSyncRuns(),
    canonicalCount: Number(db.prepare("SELECT COUNT(*) AS count FROM personal_ratings").get()?.count || 0),
  };
}
