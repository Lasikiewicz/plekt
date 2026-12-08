// Durable SQLite repository and Migration 69 schema for Silo ongoing sync:
// playback checkpoints, session receipts, profile state observations,
// encrypted outbound writeback webhook configs, and writeback delivery ledgers.
import { db } from "../db.js";
import { decryptCredential, encryptCredential } from "./credentialVault.js";
import { assertSafeOutboundUrl, normalizeHttpUrl } from "./outbound.js";

const VALID_RECEIPT_OUTCOMES = new Set([
  "recorded", "partial_progress", "ignored_incomplete", "ignored_replaced",
  "ignored_unscoped_library", "ignored_duplicate", "unresolved", "suppressed",
]);
const VALID_OBSERVATION_MEDIA_TYPES = new Set(["movie", "episode", "series", "season"]);
const VALID_WRITEBACK_MODES = new Set(["auto", "manual"]);
const VALID_WRITEBACK_ACTIONS = new Set(["watched", "unwatched", "progress"]);
const VALID_DELIVERY_STATUSES = new Set([
  "pending", "uncertain", "confirmed", "skipped_newer", "skipped_unmatched", "deferred_future_clock", "failed",
]);

const getDb = (database = null) => database || db;
const nowIso = () => new Date().toISOString();
const cleanText = (v) => String(v ?? "").trim();
const nullableText = (v) => (v === undefined || v === null ? null : (cleanText(v) || null));
const nullableNumber = (v) => (v === undefined || v === null || v === "" ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const nullableInt = (v) => (v === undefined || v === null || v === "" ? null : (Number.isInteger(Number(v)) ? Number(v) : null));
const nullableBoolInt = (v) => (v === undefined || v === null ? null : (v ? 1 : 0));
const clampLimit = (v, fallback, max = 500) => Math.max(1, Math.min(max, Math.trunc(Number(v) || fallback)));

function requireText(value, label) {
  const text = cleanText(value);
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function appendEqFilter(clauses, params, column, value) {
  const text = cleanText(value);
  if (text) { clauses.push(`${column} = ?`); params.push(text); }
}

function appendOrPairFilter(clauses, params, colA, valA, colB, valB) {
  const a = cleanText(valA);
  const b = cleanText(valB);
  if (a && b) { clauses.push(`(${colA} = ? OR ${colB} = ?)`); params.push(a, b); return true; }
  if (a) { clauses.push(`${colA} = ?`); params.push(a); return true; }
  if (b) { clauses.push(`${colB} = ?`); params.push(b); return true; }
  return false;
}

function appendInFilter(clauses, params, column, values) {
  if (!Array.isArray(values) || !values.length) return;
  const clean = values.map(cleanText).filter(Boolean);
  if (clean.length) { clauses.push(`${column} IN (${clean.map(() => "?").join(", ")})`); params.push(...clean); }
}

// Hoisted and self-contained (zero top-level const references) so Migration 69
// can invoke it safely from db.js even during circular ESM module evaluation.
export function migrateSiloSyncTables(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS silo_playback_checkpoints (
      connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL, profile_id TEXT NOT NULL,
      window_ended_after TEXT, last_completed_ended_at TEXT, active_cursor TEXT,
      active_window_start TEXT, active_window_end TEXT, last_polled_at TEXT, last_error TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, silo_server_id, profile_id)
    );
    CREATE TABLE IF NOT EXISTS silo_playback_receipts (
      connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL, profile_id TEXT NOT NULL, session_id TEXT NOT NULL,
      media_item_id TEXT, media_type TEXT, library_id TEXT, completed INTEGER NOT NULL DEFAULT 0,
      end_reason TEXT, started_at TEXT, ended_at TEXT, played_seconds REAL, end_position_seconds REAL,
      duration_seconds REAL, compat_origin INTEGER, is_jellyfin_client INTEGER NOT NULL DEFAULT 0,
      replaced_by_session_id TEXT, outcome TEXT NOT NULL, watch_history_id TEXT, media_key TEXT,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, silo_server_id, profile_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_silo_playback_receipts_item_ended
      ON silo_playback_receipts(connection_id, silo_server_id, profile_id, media_item_id, ended_at);
    CREATE INDEX IF NOT EXISTS idx_silo_playback_receipts_media_key
      ON silo_playback_receipts(connection_id, media_key);
    CREATE TABLE IF NOT EXISTS silo_state_observations (
      connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL, profile_id TEXT NOT NULL, content_id TEXT NOT NULL,
      media_type TEXT NOT NULL, series_id TEXT, season_number INTEGER, episode_number INTEGER,
      library_id TEXT, media_key TEXT, played INTEGER NOT NULL DEFAULT 0, watched_count INTEGER,
      unplayed_count INTEGER, position_seconds REAL, duration_seconds REAL, progress_updated_at TEXT,
      observed_at TEXT NOT NULL, confirmed_played_at TEXT, last_source TEXT, last_writeback_at TEXT,
      last_writeback_state TEXT,
      PRIMARY KEY (connection_id, silo_server_id, profile_id, content_id)
    );
    CREATE INDEX IF NOT EXISTS idx_silo_state_observations_series
      ON silo_state_observations(connection_id, silo_server_id, profile_id, series_id);
    CREATE INDEX IF NOT EXISTS idx_silo_state_observations_media_key
      ON silo_state_observations(connection_id, media_key);
    CREATE TABLE IF NOT EXISTS silo_writeback_configs (
      connection_id TEXT PRIMARY KEY, mode TEXT NOT NULL, webhook_connection_id TEXT,
      external_user_id TEXT NOT NULL, webhook_url_ciphertext TEXT NOT NULL, webhook_url_iv TEXT NOT NULL,
      webhook_url_tag TEXT NOT NULL, token_version INTEGER NOT NULL DEFAULT 1,
      provisioned_at TEXT, last_verified_at TEXT, last_error TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS silo_writeback_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id TEXT NOT NULL, silo_server_id TEXT NOT NULL,
      profile_id TEXT NOT NULL, media_key TEXT NOT NULL, content_id TEXT, action TEXT NOT NULL,
      source_timestamp TEXT NOT NULL, position_seconds REAL, duration_seconds REAL, payload_json TEXT,
      status TEXT NOT NULL, delivery_http_status INTEGER, readback_checked_at TEXT, readback_detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_silo_writeback_deliveries_item_status
      ON silo_writeback_deliveries(connection_id, silo_server_id, profile_id, media_key, status);
    CREATE INDEX IF NOT EXISTS idx_silo_writeback_deliveries_status_ts
      ON silo_writeback_deliveries(status, source_timestamp);
  `);
}

// Playback checkpoints
const hydrateCheckpoint = (r) => (r ? {
  connectionId: r.connection_id, siloServerId: r.silo_server_id, profileId: r.profile_id,
  windowEndedAfter: r.window_ended_after ?? null, lastCompletedEndedAt: r.last_completed_ended_at ?? null,
  activeCursor: r.active_cursor ?? null, activeWindowStart: r.active_window_start ?? null,
  activeWindowEnd: r.active_window_end ?? null, lastPolledAt: r.last_polled_at ?? null,
  lastError: r.last_error ?? null, updatedAt: r.updated_at,
} : null);

export function getSiloPlaybackCheckpoint({ connectionId, siloServerId, profileId, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  return hydrateCheckpoint(database.prepare(
    "SELECT * FROM silo_playback_checkpoints WHERE connection_id = ? AND silo_server_id = ? AND profile_id = ?",
  ).get(cleanText(connectionId), cleanText(siloServerId), cleanText(profileId)));
}

export function upsertSiloPlaybackCheckpoint(input = {}, opts = {}) {
  const database = getDb(opts.db || input.db);
  const connectionId = requireText(input.connectionId, "connectionId");
  const siloServerId = requireText(input.siloServerId, "siloServerId");
  const profileId = requireText(input.profileId, "profileId");
  const existing = getSiloPlaybackCheckpoint({ connectionId, siloServerId, profileId }, { db: database });
  const pick = (key) => (input[key] !== undefined ? nullableText(input[key]) : (existing ? existing[key] : null));

  database.prepare(`
    INSERT INTO silo_playback_checkpoints (
      connection_id, silo_server_id, profile_id, window_ended_after, last_completed_ended_at,
      active_cursor, active_window_start, active_window_end, last_polled_at, last_error, updated_at
    ) VALUES (
      @connectionId, @siloServerId, @profileId, @windowEndedAfter, @lastCompletedEndedAt,
      @activeCursor, @activeWindowStart, @activeWindowEnd, @lastPolledAt, @lastError, @updatedAt
    ) ON CONFLICT(connection_id, silo_server_id, profile_id) DO UPDATE SET
      window_ended_after = excluded.window_ended_after, last_completed_ended_at = excluded.last_completed_ended_at,
      active_cursor = excluded.active_cursor, active_window_start = excluded.active_window_start,
      active_window_end = excluded.active_window_end, last_polled_at = excluded.last_polled_at,
      last_error = excluded.last_error, updated_at = excluded.updated_at
  `).run({
    connectionId, siloServerId, profileId,
    windowEndedAfter: pick("windowEndedAfter"), lastCompletedEndedAt: pick("lastCompletedEndedAt"),
    activeCursor: pick("activeCursor"), activeWindowStart: pick("activeWindowStart"),
    activeWindowEnd: pick("activeWindowEnd"), lastPolledAt: pick("lastPolledAt"),
    lastError: pick("lastError"), updatedAt: nullableText(input.updatedAt) || nowIso(),
  });
  return getSiloPlaybackCheckpoint({ connectionId, siloServerId, profileId }, { db: database });
}

export function clearSiloPlaybackCheckpointCursor(input = {}, opts = {}) {
  return upsertSiloPlaybackCheckpoint({ ...input, activeCursor: null, activeWindowStart: null, activeWindowEnd: null }, opts);
}

// Playback session receipts
const hydrateReceipt = (r) => (r ? {
  connectionId: r.connection_id, siloServerId: r.silo_server_id, profileId: r.profile_id, sessionId: r.session_id,
  mediaItemId: r.media_item_id ?? null, mediaType: r.media_type ?? null, libraryId: r.library_id ?? null,
  completed: Boolean(r.completed), endReason: r.end_reason ?? null, startedAt: r.started_at ?? null, endedAt: r.ended_at ?? null,
  playedSeconds: r.played_seconds ?? null, endPositionSeconds: r.end_position_seconds ?? null, durationSeconds: r.duration_seconds ?? null,
  compatOrigin: r.compat_origin === null || r.compat_origin === undefined ? null : Boolean(r.compat_origin),
  isJellyfinClient: Boolean(r.is_jellyfin_client), replacedBySessionId: r.replaced_by_session_id ?? null,
  outcome: r.outcome, watchHistoryId: r.watch_history_id ?? null, mediaKey: r.media_key ?? null, processedAt: r.processed_at,
} : null);

export function getSiloPlaybackReceipt({ connectionId, siloServerId, profileId, sessionId, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  return hydrateReceipt(database.prepare(
    "SELECT * FROM silo_playback_receipts WHERE connection_id = ? AND silo_server_id = ? AND profile_id = ? AND session_id = ?",
  ).get(cleanText(connectionId), cleanText(siloServerId), cleanText(profileId), cleanText(sessionId)));
}

export function upsertSiloPlaybackReceipt(input = {}, opts = {}) {
  const database = getDb(opts.db || input.db);
  const connectionId = requireText(input.connectionId, "connectionId");
  const siloServerId = requireText(input.siloServerId, "siloServerId");
  const profileId = requireText(input.profileId, "profileId");
  const sessionId = requireText(input.sessionId, "sessionId");
  const outcome = requireText(input.outcome, "outcome");
  if (!VALID_RECEIPT_OUTCOMES.has(outcome)) throw new Error(`Unsupported Silo playback receipt outcome: ${outcome}`);

  database.prepare(`
    INSERT INTO silo_playback_receipts (
      connection_id, silo_server_id, profile_id, session_id, media_item_id, media_type, library_id,
      completed, end_reason, started_at, ended_at, played_seconds, end_position_seconds, duration_seconds,
      compat_origin, is_jellyfin_client, replaced_by_session_id, outcome, watch_history_id, media_key, processed_at
    ) VALUES (
      @connectionId, @siloServerId, @profileId, @sessionId, @mediaItemId, @mediaType, @libraryId,
      @completed, @endReason, @startedAt, @endedAt, @playedSeconds, @endPositionSeconds, @durationSeconds,
      @compatOrigin, @isJellyfinClient, @replacedBySessionId, @outcome, @watchHistoryId, @mediaKey, @processedAt
    ) ON CONFLICT(connection_id, silo_server_id, profile_id, session_id) DO UPDATE SET
      media_item_id = COALESCE(excluded.media_item_id, silo_playback_receipts.media_item_id),
      media_type = COALESCE(excluded.media_type, silo_playback_receipts.media_type),
      library_id = COALESCE(excluded.library_id, silo_playback_receipts.library_id),
      completed = excluded.completed, end_reason = COALESCE(excluded.end_reason, silo_playback_receipts.end_reason),
      started_at = COALESCE(excluded.started_at, silo_playback_receipts.started_at),
      ended_at = COALESCE(excluded.ended_at, silo_playback_receipts.ended_at),
      played_seconds = COALESCE(excluded.played_seconds, silo_playback_receipts.played_seconds),
      end_position_seconds = COALESCE(excluded.end_position_seconds, silo_playback_receipts.end_position_seconds),
      duration_seconds = COALESCE(excluded.duration_seconds, silo_playback_receipts.duration_seconds),
      compat_origin = COALESCE(excluded.compat_origin, silo_playback_receipts.compat_origin),
      is_jellyfin_client = excluded.is_jellyfin_client,
      replaced_by_session_id = COALESCE(excluded.replaced_by_session_id, silo_playback_receipts.replaced_by_session_id),
      outcome = excluded.outcome, watch_history_id = COALESCE(excluded.watch_history_id, silo_playback_receipts.watch_history_id),
      media_key = COALESCE(excluded.media_key, silo_playback_receipts.media_key), processed_at = excluded.processed_at
  `).run({
    connectionId, siloServerId, profileId, sessionId,
    mediaItemId: nullableText(input.mediaItemId), mediaType: nullableText(input.mediaType), libraryId: nullableText(input.libraryId),
    completed: input.completed ? 1 : 0, endReason: nullableText(input.endReason),
    startedAt: nullableText(input.startedAt), endedAt: nullableText(input.endedAt),
    playedSeconds: nullableNumber(input.playedSeconds), endPositionSeconds: nullableNumber(input.endPositionSeconds),
    durationSeconds: nullableNumber(input.durationSeconds), compatOrigin: nullableBoolInt(input.compatOrigin),
    isJellyfinClient: input.isJellyfinClient ? 1 : 0, replacedBySessionId: nullableText(input.replacedBySessionId),
    outcome, watchHistoryId: nullableText(input.watchHistoryId), mediaKey: nullableText(input.mediaKey),
    processedAt: nullableText(input.processedAt) || nowIso(),
  });
  return getSiloPlaybackReceipt({ connectionId, siloServerId, profileId, sessionId }, { db: database });
}

export function listSiloPlaybackReceiptsForItem({ connectionId, siloServerId, profileId, mediaItemId = null, mediaKey = null, limit = 50, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  const clauses = ["connection_id = ?"];
  const params = [cleanText(connectionId)];
  appendEqFilter(clauses, params, "silo_server_id", siloServerId);
  appendEqFilter(clauses, params, "profile_id", profileId);
  if (!appendOrPairFilter(clauses, params, "media_item_id", mediaItemId, "media_key", mediaKey)) return [];
  params.push(clampLimit(limit, 50));
  return database.prepare(`SELECT * FROM silo_playback_receipts WHERE ${clauses.join(" AND ")} ORDER BY COALESCE(ended_at, processed_at) DESC, session_id DESC LIMIT ?`).all(...params).map(hydrateReceipt);
}

export function hasSiloPlaybackReceiptForItem({ connectionId, siloServerId, profileId, mediaItemId = null, mediaKey = null, outcomes = null, sinceIso = null, untilIso = null, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  const clauses = ["connection_id = ?"];
  const params = [cleanText(connectionId)];
  appendEqFilter(clauses, params, "silo_server_id", siloServerId);
  appendEqFilter(clauses, params, "profile_id", profileId);
  if (!appendOrPairFilter(clauses, params, "media_item_id", mediaItemId, "media_key", mediaKey)) return false;
  appendInFilter(clauses, params, "outcome", outcomes);
  if (cleanText(sinceIso)) { clauses.push("COALESCE(ended_at, processed_at) >= ?"); params.push(cleanText(sinceIso)); }
  if (cleanText(untilIso)) { clauses.push("COALESCE(ended_at, processed_at) <= ?"); params.push(cleanText(untilIso)); }
  return Boolean(database.prepare(`SELECT 1 FROM silo_playback_receipts WHERE ${clauses.join(" AND ")} LIMIT 1`).get(...params));
}

// Profile state observations
const hydrateObservation = (r) => (r ? {
  connectionId: r.connection_id, siloServerId: r.silo_server_id, profileId: r.profile_id, contentId: r.content_id,
  mediaType: r.media_type, seriesId: r.series_id ?? null, seasonNumber: r.season_number ?? null, episodeNumber: r.episode_number ?? null,
  libraryId: r.library_id ?? null, mediaKey: r.media_key ?? null, played: Boolean(r.played),
  watchedCount: r.watched_count ?? null, unplayedCount: r.unplayed_count ?? null,
  positionSeconds: r.position_seconds ?? null, durationSeconds: r.duration_seconds ?? null,
  progressUpdatedAt: r.progress_updated_at ?? null, observedAt: r.observed_at,
  confirmedPlayedAt: r.confirmed_played_at ?? null, lastSource: r.last_source ?? null,
  lastWritebackAt: r.last_writeback_at ?? null, lastWritebackState: r.last_writeback_state ?? null,
} : null);

export function getSiloStateObservation({ connectionId, siloServerId, profileId, contentId, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  return hydrateObservation(database.prepare(
    "SELECT * FROM silo_state_observations WHERE connection_id = ? AND silo_server_id = ? AND profile_id = ? AND content_id = ?",
  ).get(cleanText(connectionId), cleanText(siloServerId), cleanText(profileId), cleanText(contentId)));
}

export function upsertSiloStateObservation(input = {}, opts = {}) {
  const database = getDb(opts.db || input.db);
  const connectionId = requireText(input.connectionId, "connectionId");
  const siloServerId = requireText(input.siloServerId, "siloServerId");
  const profileId = requireText(input.profileId, "profileId");
  const contentId = requireText(input.contentId, "contentId");
  const mediaType = requireText(input.mediaType, "mediaType");
  if (!VALID_OBSERVATION_MEDIA_TYPES.has(mediaType)) throw new Error(`Unsupported Silo state observation mediaType: ${mediaType}`);

  const existing = getSiloStateObservation({ connectionId, siloServerId, profileId, contentId }, { db: database });
  const observedAt = nullableText(input.observedAt) || nowIso();
  const played = input.played !== undefined ? (input.played ? 1 : 0) : (existing?.played ? 1 : 0);
  const confirmedPlayedAt = input.confirmedPlayedAt !== undefined
    ? nullableText(input.confirmedPlayedAt)
    : (played === 1 ? (existing?.confirmedPlayedAt || observedAt) : (existing?.confirmedPlayedAt ?? null));

  const pick = (key, fn) => (input[key] !== undefined ? fn(input[key]) : (existing ? existing[key] : null));
  database.prepare(`
    INSERT INTO silo_state_observations (
      connection_id, silo_server_id, profile_id, content_id, media_type, series_id, season_number, episode_number,
      library_id, media_key, played, watched_count, unplayed_count, position_seconds, duration_seconds,
      progress_updated_at, observed_at, confirmed_played_at, last_source, last_writeback_at, last_writeback_state
    ) VALUES (
      @connectionId, @siloServerId, @profileId, @contentId, @mediaType, @seriesId, @seasonNumber, @episodeNumber,
      @libraryId, @mediaKey, @played, @watchedCount, @unplayedCount, @positionSeconds, @durationSeconds,
      @progressUpdatedAt, @observedAt, @confirmedPlayedAt, @lastSource, @lastWritebackAt, @lastWritebackState
    ) ON CONFLICT(connection_id, silo_server_id, profile_id, content_id) DO UPDATE SET
      media_type = excluded.media_type, series_id = excluded.series_id, season_number = excluded.season_number,
      episode_number = excluded.episode_number, library_id = excluded.library_id, media_key = excluded.media_key,
      played = excluded.played, watched_count = excluded.watched_count, unplayed_count = excluded.unplayed_count,
      position_seconds = excluded.position_seconds, duration_seconds = excluded.duration_seconds,
      progress_updated_at = excluded.progress_updated_at, observed_at = excluded.observed_at,
      confirmed_played_at = excluded.confirmed_played_at, last_source = excluded.last_source,
      last_writeback_at = excluded.last_writeback_at, last_writeback_state = excluded.last_writeback_state
  `).run({
    connectionId, siloServerId, profileId, contentId, mediaType,
    seriesId: pick("seriesId", nullableText), seasonNumber: pick("seasonNumber", nullableInt),
    episodeNumber: pick("episodeNumber", nullableInt), libraryId: pick("libraryId", nullableText),
    mediaKey: pick("mediaKey", nullableText), played,
    watchedCount: pick("watchedCount", nullableInt), unplayedCount: pick("unplayedCount", nullableInt),
    positionSeconds: pick("positionSeconds", nullableNumber), durationSeconds: pick("durationSeconds", nullableNumber),
    progressUpdatedAt: pick("progressUpdatedAt", nullableText), observedAt, confirmedPlayedAt,
    lastSource: pick("lastSource", nullableText), lastWritebackAt: pick("lastWritebackAt", nullableText),
    lastWritebackState: pick("lastWritebackState", nullableText),
  });
  return getSiloStateObservation({ connectionId, siloServerId, profileId, contentId }, { db: database });
}

export function listSiloStateObservations(
  { connectionId, siloServerId = null, profileId = null, mediaType = null, seriesId = null, libraryId = null, mediaKey = null, db: inputDb } = {},
  opts = {},
) {
  const database = getDb(opts.db || inputDb);
  const clauses = ["connection_id = ?"];
  const params = [cleanText(connectionId)];
  appendEqFilter(clauses, params, "silo_server_id", siloServerId);
  appendEqFilter(clauses, params, "profile_id", profileId);
  appendEqFilter(clauses, params, "media_type", mediaType);
  appendEqFilter(clauses, params, "series_id", seriesId);
  appendEqFilter(clauses, params, "library_id", libraryId);
  appendEqFilter(clauses, params, "media_key", mediaKey);
  return database.prepare(
    `SELECT * FROM silo_state_observations WHERE ${clauses.join(" AND ")} ORDER BY observed_at DESC, content_id ASC`,
  ).all(...params).map(hydrateObservation);
}

export function listSiloSeriesEpisodeObservations({ connectionId, siloServerId, profileId, seriesId, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  return database.prepare(`
    SELECT * FROM silo_state_observations
    WHERE connection_id = ? AND silo_server_id = ? AND profile_id = ? AND series_id = ? AND media_type = 'episode'
    ORDER BY COALESCE(season_number, -1) ASC, COALESCE(episode_number, -1) ASC, content_id ASC
  `).all(cleanText(connectionId), cleanText(siloServerId), cleanText(profileId), cleanText(seriesId)).map(hydrateObservation);
}

export function listSiloInProgressObservations({ connectionId, siloServerId, profileId, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  return database.prepare(`
    SELECT * FROM silo_state_observations
    WHERE connection_id = ? AND silo_server_id = ? AND profile_id = ? AND position_seconds IS NOT NULL AND position_seconds > 0
    ORDER BY COALESCE(progress_updated_at, observed_at) DESC, content_id ASC
  `).all(cleanText(connectionId), cleanText(siloServerId), cleanText(profileId)).map(hydrateObservation);
}

// Encrypted outbound writeback configs
function hydrateWritebackConfig(r, { includeSecret = false, database = null, vaultOptions = {} } = {}) {
  if (!r) return null;
  const summary = {
    connectionId: r.connection_id, mode: r.mode, webhookConnectionId: r.webhook_connection_id ?? null,
    externalUserId: r.external_user_id, hasWebhookUrl: Boolean(r.webhook_url_ciphertext),
    tokenVersion: r.token_version, provisionedAt: r.provisioned_at ?? null,
    lastVerifiedAt: r.last_verified_at ?? null, lastError: r.last_error ?? null, updatedAt: r.updated_at,
  };
  if (includeSecret) {
    summary.webhookUrl = r.webhook_url_ciphertext
      ? decryptCredential({ ciphertext: r.webhook_url_ciphertext, iv: r.webhook_url_iv, tag: r.webhook_url_tag, version: r.token_version }, { ...vaultOptions, database: database || undefined })
      : "";
  }
  return summary;
}

export function getSiloWritebackConfig(connectionId, { includeSecret = false, db: inputDb = null, vaultOptions = {} } = {}) {
  const id = cleanText(connectionId);
  if (!id) return null;
  const database = getDb(inputDb);
  const row = database.prepare("SELECT * FROM silo_writeback_configs WHERE connection_id = ?").get(id);
  return hydrateWritebackConfig(row, { includeSecret, database, vaultOptions });
}

export function saveSiloWritebackConfig(input = {}, { db: inputDb = null, vaultOptions = {} } = {}) {
  const database = getDb(inputDb || input.db);
  const connectionId = requireText(input.connectionId, "connectionId");
  const mode = requireText(input.mode, "mode");
  if (!VALID_WRITEBACK_MODES.has(mode)) throw new Error(`Unsupported Silo writeback mode: ${mode}`);
  const externalUserId = requireText(input.externalUserId, "externalUserId");
  const webhookUrl = normalizeHttpUrl(requireText(input.webhookUrl, "webhookUrl"), { label: "Silo webhook URL" });
  assertSafeOutboundUrl(webhookUrl, { label: "Silo webhook URL" });

  const encrypted = encryptCredential(webhookUrl, { ...vaultOptions, database });
  const existing = database.prepare("SELECT provisioned_at, last_verified_at FROM silo_writeback_configs WHERE connection_id = ?").get(connectionId);
  const now = nowIso();
  database.prepare(`
    INSERT INTO silo_writeback_configs (
      connection_id, mode, webhook_connection_id, external_user_id,
      webhook_url_ciphertext, webhook_url_iv, webhook_url_tag, token_version,
      provisioned_at, last_verified_at, last_error, updated_at
    ) VALUES (
      @connectionId, @mode, @webhookConnectionId, @externalUserId,
      @ciphertext, @iv, @tag, @version, @provisionedAt, @lastVerifiedAt, @lastError, @updatedAt
    ) ON CONFLICT(connection_id) DO UPDATE SET
      mode = excluded.mode, webhook_connection_id = excluded.webhook_connection_id,
      external_user_id = excluded.external_user_id, webhook_url_ciphertext = excluded.webhook_url_ciphertext,
      webhook_url_iv = excluded.webhook_url_iv, webhook_url_tag = excluded.webhook_url_tag,
      token_version = excluded.token_version, provisioned_at = excluded.provisioned_at,
      last_verified_at = excluded.last_verified_at, last_error = excluded.last_error, updated_at = excluded.updated_at
  `).run({
    connectionId, mode, webhookConnectionId: nullableText(input.webhookConnectionId), externalUserId,
    ciphertext: encrypted.ciphertext, iv: encrypted.iv, tag: encrypted.tag, version: encrypted.version,
    provisionedAt: input.provisionedAt !== undefined ? nullableText(input.provisionedAt) : (existing?.provisioned_at || now),
    lastVerifiedAt: input.lastVerifiedAt !== undefined ? nullableText(input.lastVerifiedAt) : (existing?.last_verified_at ?? null),
    lastError: input.lastError !== undefined ? nullableText(input.lastError) : null,
    updatedAt: nullableText(input.updatedAt) || now,
  });
  return getSiloWritebackConfig(connectionId, { includeSecret: false, db: database });
}

export function deleteSiloWritebackConfig(connectionId, { db: inputDb = null } = {}) {
  const id = cleanText(connectionId);
  if (!id) return false;
  return getDb(inputDb).prepare("DELETE FROM silo_writeback_configs WHERE connection_id = ?").run(id).changes > 0;
}

export function updateSiloWritebackStatus(connectionId, { lastVerifiedAt, lastError, updatedAt } = {}, { db: inputDb = null } = {}) {
  const id = cleanText(connectionId);
  if (!id) return null;
  const database = getDb(inputDb);
  const existing = database.prepare("SELECT last_verified_at, last_error FROM silo_writeback_configs WHERE connection_id = ?").get(id);
  if (!existing) return null;
  database.prepare(
    "UPDATE silo_writeback_configs SET last_verified_at = @lastVerifiedAt, last_error = @lastError, updated_at = @updatedAt WHERE connection_id = @connectionId",
  ).run({
    connectionId: id,
    lastVerifiedAt: lastVerifiedAt !== undefined ? nullableText(lastVerifiedAt) : existing.last_verified_at,
    lastError: lastError !== undefined ? nullableText(lastError) : existing.last_error,
    updatedAt: nullableText(updatedAt) || nowIso(),
  });
  return getSiloWritebackConfig(id, { includeSecret: false, db: database });
}

export function listSiloWritebackConfigSummaries({ db: inputDb = null } = {}) {
  const database = getDb(inputDb);
  return database.prepare("SELECT * FROM silo_writeback_configs ORDER BY updated_at DESC, connection_id ASC")
    .all().map((row) => hydrateWritebackConfig(row, { includeSecret: false, database }));
}

// Outbound writeback deliveries
const hydrateDelivery = (r) => (r ? {
  id: r.id, connectionId: r.connection_id, siloServerId: r.silo_server_id, profileId: r.profile_id,
  mediaKey: r.media_key, contentId: r.content_id ?? null, action: r.action, sourceTimestamp: r.source_timestamp,
  positionSeconds: r.position_seconds ?? null, durationSeconds: r.duration_seconds ?? null,
  payloadJson: r.payload_json ?? null, status: r.status, deliveryHttpStatus: r.delivery_http_status ?? null,
  readbackCheckedAt: r.readback_checked_at ?? null, readbackDetail: r.readback_detail ?? null,
  attempts: r.attempts, lastError: r.last_error ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
} : null);

export function createSiloWritebackDelivery(input = {}, opts = {}) {
  const database = getDb(opts.db || input.db);
  const connectionId = requireText(input.connectionId, "connectionId");
  const siloServerId = requireText(input.siloServerId, "siloServerId");
  const profileId = requireText(input.profileId, "profileId");
  const mediaKey = requireText(input.mediaKey, "mediaKey");
  const action = requireText(input.action, "action");
  if (!VALID_WRITEBACK_ACTIONS.has(action)) throw new Error(`Unsupported Silo writeback action: ${action}`);
  const sourceTimestamp = requireText(input.sourceTimestamp, "sourceTimestamp");
  const status = cleanText(input.status) || "pending";
  if (!VALID_DELIVERY_STATUSES.has(status)) throw new Error(`Unsupported Silo writeback delivery status: ${status}`);
  const now = nowIso();
  const payloadJson = typeof input.payloadJson === "string"
    ? input.payloadJson
    : (input.payload !== undefined && input.payload !== null ? JSON.stringify(input.payload) : null);

  const info = database.prepare(`
    INSERT INTO silo_writeback_deliveries (
      connection_id, silo_server_id, profile_id, media_key, content_id, action, source_timestamp,
      position_seconds, duration_seconds, payload_json, status, delivery_http_status,
      readback_checked_at, readback_detail, attempts, last_error, created_at, updated_at
    ) VALUES (
      @connectionId, @siloServerId, @profileId, @mediaKey, @contentId, @action, @sourceTimestamp,
      @positionSeconds, @durationSeconds, @payloadJson, @status, @deliveryHttpStatus,
      @readbackCheckedAt, @readbackDetail, @attempts, @lastError, @createdAt, @updatedAt
    )
  `).run({
    connectionId, siloServerId, profileId, mediaKey, contentId: nullableText(input.contentId), action, sourceTimestamp,
    positionSeconds: nullableNumber(input.positionSeconds), durationSeconds: nullableNumber(input.durationSeconds),
    payloadJson, status, deliveryHttpStatus: nullableInt(input.deliveryHttpStatus),
    readbackCheckedAt: nullableText(input.readbackCheckedAt), readbackDetail: nullableText(input.readbackDetail),
    attempts: Math.max(0, nullableInt(input.attempts) ?? 0), lastError: nullableText(input.lastError),
    createdAt: nullableText(input.createdAt) || now, updatedAt: nullableText(input.updatedAt) || now,
  });
  return hydrateDelivery(database.prepare("SELECT * FROM silo_writeback_deliveries WHERE id = ?").get(info.lastInsertRowid));
}

export function updateSiloWritebackDelivery(id, patch = {}, opts = {}) {
  const database = getDb(opts.db || patch.db);
  const deliveryId = Number(id);
  if (!Number.isInteger(deliveryId) || deliveryId <= 0) return null;
  const existing = database.prepare("SELECT * FROM silo_writeback_deliveries WHERE id = ?").get(deliveryId);
  if (!existing) return null;

  const status = patch.status !== undefined ? requireText(patch.status, "status") : existing.status;
  if (!VALID_DELIVERY_STATUSES.has(status)) throw new Error(`Unsupported Silo writeback delivery status: ${status}`);
  const attempts = patch.attempts !== undefined
    ? Math.max(0, nullableInt(patch.attempts) ?? existing.attempts)
    : (patch.incrementAttempts ? existing.attempts + 1 : existing.attempts);
  const payloadJson = patch.payloadJson !== undefined
    ? nullableText(patch.payloadJson)
    : (patch.payload !== undefined ? (patch.payload === null ? null : JSON.stringify(patch.payload)) : existing.payload_json);

  database.prepare(`
    UPDATE silo_writeback_deliveries SET
      content_id = @contentId, source_timestamp = @sourceTimestamp, position_seconds = @positionSeconds,
      duration_seconds = @durationSeconds, payload_json = @payloadJson, status = @status,
      delivery_http_status = @deliveryHttpStatus, readback_checked_at = @readbackCheckedAt,
      readback_detail = @readbackDetail, attempts = @attempts, last_error = @lastError, updated_at = @updatedAt
    WHERE id = @id
  `).run({
    id: deliveryId,
    contentId: patch.contentId !== undefined ? nullableText(patch.contentId) : existing.content_id,
    sourceTimestamp: patch.sourceTimestamp !== undefined ? requireText(patch.sourceTimestamp, "sourceTimestamp") : existing.source_timestamp,
    positionSeconds: patch.positionSeconds !== undefined ? nullableNumber(patch.positionSeconds) : existing.position_seconds,
    durationSeconds: patch.durationSeconds !== undefined ? nullableNumber(patch.durationSeconds) : existing.duration_seconds,
    payloadJson, status,
    deliveryHttpStatus: patch.deliveryHttpStatus !== undefined ? nullableInt(patch.deliveryHttpStatus) : existing.delivery_http_status,
    readbackCheckedAt: patch.readbackCheckedAt !== undefined ? nullableText(patch.readbackCheckedAt) : existing.readback_checked_at,
    readbackDetail: patch.readbackDetail !== undefined ? nullableText(patch.readbackDetail) : existing.readback_detail,
    attempts, lastError: patch.lastError !== undefined ? nullableText(patch.lastError) : existing.last_error,
    updatedAt: nullableText(patch.updatedAt) || nowIso(),
  });
  return hydrateDelivery(database.prepare("SELECT * FROM silo_writeback_deliveries WHERE id = ?").get(deliveryId));
}

export function findOpenUncertainSiloDelivery({ connectionId, siloServerId, profileId, mediaKey, contentId = null, action = null, db: inputDb } = {}, opts = {}) {
  const database = getDb(opts.db || inputDb);
  const clauses = ["connection_id = ?", "silo_server_id = ?", "profile_id = ?", "status IN ('pending', 'uncertain')"];
  const params = [cleanText(connectionId), cleanText(siloServerId), cleanText(profileId)];
  if (contentId) appendEqFilter(clauses, params, "content_id", contentId);
  else appendEqFilter(clauses, params, "media_key", mediaKey);
  appendEqFilter(clauses, params, "action", action);
  return hydrateDelivery(database.prepare(`SELECT * FROM silo_writeback_deliveries WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT 1`).get(...params));
}

function listDeliveriesByStatus(statuses, { connectionId = null, siloServerId = null, profileId = null, dueBeforeIso = null, limit = 100, db: inputDb } = {}, orderSql, opts = {}) {
  const database = getDb(opts.db || inputDb);
  const clauses = [`status IN (${statuses.map(() => "?").join(", ")})`];
  const params = [...statuses];
  appendEqFilter(clauses, params, "connection_id", connectionId);
  appendEqFilter(clauses, params, "silo_server_id", siloServerId);
  appendEqFilter(clauses, params, "profile_id", profileId);
  if (cleanText(dueBeforeIso)) { clauses.push("source_timestamp <= ?"); params.push(cleanText(dueBeforeIso)); }
  params.push(clampLimit(limit, 100));
  return database.prepare(`SELECT * FROM silo_writeback_deliveries WHERE ${clauses.join(" AND ")} ORDER BY ${orderSql} LIMIT ?`).all(...params).map(hydrateDelivery);
}

export function listUncertainSiloDeliveries(filter = {}, opts = {}) {
  return listDeliveriesByStatus(["pending", "uncertain"], filter, "created_at ASC, id ASC", opts);
}

export function listDeferredFutureSiloDeliveries(filter = {}, opts = {}) {
  return listDeliveriesByStatus(["deferred_future_clock"], filter, "source_timestamp ASC, id ASC", opts);
}

export function findRecentSiloWritebackDelivery(
  { connectionId, siloServerId = null, profileId = null, mediaKey = null, contentId = null, action = null, sinceIso = null, statuses = null, db: inputDb } = {},
  opts = {},
) {
  const database = getDb(opts.db || inputDb);
  const clauses = ["connection_id = ?"];
  const params = [cleanText(connectionId)];
  appendEqFilter(clauses, params, "silo_server_id", siloServerId);
  appendEqFilter(clauses, params, "profile_id", profileId);
  if (!appendOrPairFilter(clauses, params, "media_key", mediaKey, "content_id", contentId)) return null;
  appendEqFilter(clauses, params, "action", action);
  if (cleanText(sinceIso)) { clauses.push("updated_at >= ?"); params.push(cleanText(sinceIso)); }
  appendInFilter(clauses, params, "status", statuses);
  return hydrateDelivery(database.prepare(
    `SELECT * FROM silo_writeback_deliveries WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT 1`,
  ).get(...params));
}

export function deleteSiloSyncDataForConnection(connectionId, { db: inputDb = null } = {}) {
  const id = cleanText(connectionId);
  if (!id) return { checkpoints: 0, receipts: 0, observations: 0, writebackConfigs: 0, deliveries: 0 };
  const database = getDb(inputDb);
  let counts = null;
  database.transaction(() => {
    counts = {
      checkpoints: database.prepare("DELETE FROM silo_playback_checkpoints WHERE connection_id = ?").run(id).changes,
      receipts: database.prepare("DELETE FROM silo_playback_receipts WHERE connection_id = ?").run(id).changes,
      observations: database.prepare("DELETE FROM silo_state_observations WHERE connection_id = ?").run(id).changes,
      writebackConfigs: database.prepare("DELETE FROM silo_writeback_configs WHERE connection_id = ?").run(id).changes,
      deliveries: database.prepare("DELETE FROM silo_writeback_deliveries WHERE connection_id = ?").run(id).changes,
    };
  }).immediate();
  return counts;
}
