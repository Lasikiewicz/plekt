import crypto from "node:crypto";
import { bumpDataVersion, bumpUpNextVersion, db, getActiveUserDb, parseJson, toCompressedJson, toJson } from "../db.js";
import { rekeyTitleKeys } from "./rekeyTitleKeys.js";
import { copyBeforeBrowserRestore, pruneTitleKeyCopies } from "./titleKeyCopies.js";
import { patchedMedia } from "./titleKeyChanges.js";
import { mergeRestoredArtwork, mergeRestoredSeasonArtwork, mergeRestoredWatchlistRecord, mergeRestoredWatchlistRow } from "./personalKeyChanges.js";
import { rekeyMediaTitle } from "./mediaRecordIdentity.js";
import { extractTmdbExternalTvdbId, extractTmdbRuntimeMinutes, extractTmdbSeasonPosters } from "./sharedMetadataStore.js";
import { clearWatchlistRemoteProjection, getWatchlistRestoreState, listLatestWatchlistMutations, markWatchlistRestorePending } from "./personalWatchlistRepository.js";
import { activityGroupKeyFor, activityItemKeyFor } from "./syncActivityIdentity.js";
import { BACKUP_FORMAT, LEGACY_REDACTED_SECRETS_FIELD, REDACTED_SECRETS_FIELD, TYPE_FIELD, backupValueType } from "./backupNames.js";
import { scheduleShowProgressRebuild } from "./showProgressCache.js";
import { restoredDispatchJson } from "./syncHistoryTelemetry.js";
import { anidbBackupCollections } from "./anidbBackup.js";
import { rewatchBackupCollections } from "./rewatchBackup.js";
import { companionBackupCollections } from "./companion/backup.js";
import { replaceCompanionHistory } from "./companion/history.js";
import { initialSyncBackupCollection, quarantineInitialSyncSetting } from './initialSyncBackup.js';
import { managedProfileBackupCollections } from "./managedProfileHolding.js";
import { invalidateLibraryMembershipCache } from "./librarySelection.js";
import { seerrMatchBackupCollection } from "./seerrMatches.js";
import { moveSnapshotTimeToItems, TRACKER_ITEM_LAST_SEEN_SQL } from "./trackerConnectionRepo.js";

export { BACKUP_FORMAT };
export const BACKUP_VERSION = 1;
export const BACKUP_COLLECTIONS = [
  "watchHistory",
  "playstate",
  "manualWatchReviews",
  "playbackProgress",
  "activeSessions",
  "liveTrackingCache",
  "syncHistory",
  "watchAuditEvents",
  "mediaAuthDevices",
  "mediaConnections",
  "trackerConnections",
  "trackerItemState",
  "trackerObservationCursors",
  "trackerObservations",
  "trackerWriteIntents",
  "initialSyncItems",
  "leftOutTitles",
  "lostWatchCandidates",
  "droppedTitleTrackerState",
  "droppedTitleTrackerCursors",
  "settings",
  "runtimeState",
  "loopKeys",
  "mediaArtwork",
  "seasonArtwork",
  "showSeasonSource",
  "droppedTitles", "seasonOfferDismissals",
  "anidbMetadata", "anidbRequests", "anidbProvider", "anidbMatches",
  "personalWatchlist",
  "personalWatchlistMutations",
  "personalWatchlistProviderItems",
  "personalWatchlistSyncQueue",
  "personalWatchlistSyncRuns",
  "personalWatchlistActivity",
  "userServerLinks", "seerrMatches",
  // Order matters: episodes and targets reference runs.
  "rewatchRuns", "rewatchEpisodes", "rewatchTargets",
  "companionMatches", "companionDeletions",
  "managedProfileMoves", "managedProfilePlays", "managedProfileImported", "managedProfileConnections",
];
const BROWSER_EXCLUDED_COLLECTIONS = new Set(["seerrMatches", "mediaAuthDevices", "mediaConnections", "trackerConnections", "trackerObservationCursors", "trackerObservations", "trackerWriteIntents", "droppedTitleTrackerState", "droppedTitleTrackerCursors", "rewatchRuns", "rewatchEpisodes", "rewatchTargets", "managedProfileMoves", "managedProfileImported", "managedProfileConnections", "managedProfilePlays"]);
export const BROWSER_BACKUP_COLLECTIONS = BACKUP_COLLECTIONS.filter((name) => !BROWSER_EXCLUDED_COLLECTIONS.has(name));
const WATCHLIST_BACKUP_COLLECTIONS = new Set(BACKUP_COLLECTIONS.filter((name) => name.startsWith("personalWatchlist")));
const BROWSER_REDACTED_SECRETS_FIELD = REDACTED_SECRETS_FIELD;
const SECRET_SETTING_KEY_PATTERN = /(?:api[_-]?key|access[_-]?token|account[_-]?token|auth[_-]?token|client[_-]?secret|credential|pass(?:word|phrase)?|private[_-]?key|refresh[_-]?token|server[_-]?token|session[_-]?secret|webhook[_-]?secret|secret|^token$)/i;

function portableValue(value) {
  if (value == null || typeof value !== "object") return value;
  if (value instanceof Date) return { [TYPE_FIELD]: "timestamp", value: value.getTime() };
  if (Array.isArray(value)) return value.map(portableValue);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, portableValue(item)]));
}

function reviveValue(value) {
  if (value == null || typeof value !== "object") return value;
  if (backupValueType(value) === "timestamp") return Number(value.value);
  if (Array.isArray(value)) return value.map(reviveValue);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, reviveValue(item)]));
}

function redactBrowserSettings(value) {
  let redacted = false;
  const visit = (current) => {
    if (Array.isArray(current)) return current.map(visit);
    if (!current || typeof current !== "object") return current;
    const result = {};
    for (const [key, item] of Object.entries(current)) {
      if (SECRET_SETTING_KEY_PATTERN.test(key)) {
        redacted = true;
        continue;
      }
      result[key] = visit(item);
    }
    return result;
  };
  const result = visit(value);
  if (!redacted || !result || typeof result !== "object" || Array.isArray(result)) return result;
  return { ...result, [BROWSER_REDACTED_SECRETS_FIELD]: true };
}

function mergeRedactedSettings(existing, incoming) {
  const merge = (current, next) => {
    if (Array.isArray(next)) return next;
    if (!next || typeof next !== "object") return next;
    const result = current && typeof current === "object" && !Array.isArray(current) ? { ...current } : {};
    for (const [key, value] of Object.entries(next)) {
      if (key === BROWSER_REDACTED_SECRETS_FIELD || key === LEGACY_REDACTED_SECRETS_FIELD) continue;
      // Portable backups omit credentials and may target a different server;
      // never blindly authorize libraryMonitoring IDs from a portable export.
      if (key === "libraryMonitoring") continue;
      result[key] = merge(result[key], value);
    }
    return result;
  };
  return merge(existing, incoming);
}

function toMs(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "object") {
    if (backupValueType(value) === "timestamp") return toMs(value.value);
    if (typeof value._seconds === "number") return value._seconds * 1000 + Math.floor((value._nanoseconds || 0) / 1e6);
  }
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

function ids(row) {
  return {
    imdb: row.imdb_id || null,
    tmdb: row.tmdb_id || null,
    tvdb: row.tvdb_id || null,
  };
}

const withRestoredDispatch = (row) => ({ ...row, sync_dispatch_json: restoredDispatchJson(row) });

const collections = {
  ...anidbBackupCollections(db),
  watchHistory: {
    table: "watch_history",
    key: "id",
    rowToData: (row) => ({
      title: row.title || "",
      titleLower: row.title_lower || "",
      mediaType: row.media_type || "",
      watchedAt: row.watched_at || "",
      source: row.source || "",
      ids: ids(row),
      season: row.season,
      episode: row.episode,
      posterUrl: row.poster_url,
      logoUrl: row.logo_url,
      backdropUrl: row.backdrop_url,
      youtubeUrl: row.youtube_url,
      syncAction: row.sync_action,
      syncDispatchTelemetry: row.sync_dispatch_telemetry,
      syncDispatchJson: row.sync_dispatch_json ?? null,
      sourceConnectionId: row.source_connection_id || "",
      sourceServerId: row.source_server_id || "",
      syncMatchIgnoredAt: row.sync_match_ignored_at,
      watchProvenance: row.watch_provenance,
      mediaKey: row.media_key,
      showTitle: row.show_title,
      showTitleLower: row.show_title_lower,
      episodeTitle: row.episode_title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }),
    insert: db.prepare(`INSERT OR REPLACE INTO watch_history
      (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id,season,episode,poster_url,logo_url,backdrop_url,youtube_url,sync_action,sync_dispatch_telemetry,sync_dispatch_json,source_connection_id,source_server_id,sync_match_ignored_at,watch_provenance,media_key,show_title,show_title_lower,episode_title,created_at,updated_at)
      VALUES (@id,@title,@title_lower,@media_type,@watched_at,@source,@imdb_id,@tmdb_id,@tvdb_id,@season,@episode,@poster_url,@logo_url,@backdrop_url,@youtube_url,@sync_action,@sync_dispatch_telemetry,@sync_dispatch_json,@source_connection_id,@source_server_id,@sync_match_ignored_at,@watch_provenance,@media_key,@show_title,@show_title_lower,@episode_title,@created_at,@updated_at)`),
    dataToRow: (id, d) => withRestoredDispatch({
      id, title: d.title || "", title_lower: d.titleLower || String(d.title || "").toLowerCase(),
      media_type: d.mediaType || "", watched_at: d.watchedAt || "", source: d.source || "",
      imdb_id: d.ids?.imdb || null, tmdb_id: d.ids?.tmdb || d.tmdbId || null, tvdb_id: d.ids?.tvdb || null,
      season: d.season ?? null, episode: d.episode ?? null, poster_url: d.posterUrl || null, logo_url: d.logoUrl || null, backdrop_url: d.backdropUrl || null, youtube_url: d.youtubeUrl || null,
      sync_action: d.syncAction || "watched", sync_dispatch_telemetry: d.syncDispatchTelemetry || null,
      sync_dispatch_json: d.syncDispatchJson == null ? null : (typeof d.syncDispatchJson === "string" ? d.syncDispatchJson : JSON.stringify(d.syncDispatchJson)),
      source_connection_id: d.sourceConnectionId ? String(d.sourceConnectionId) : "",
      source_server_id: d.sourceServerId ? String(d.sourceServerId) : "",
      sync_match_ignored_at: d.syncMatchIgnoredAt || null, watch_provenance: d.watchProvenance || null,
      media_key: d.mediaKey || null, show_title: d.showTitle || null, show_title_lower: d.showTitleLower || null,
      episode_title: d.episodeTitle || null, created_at: toMs(d.createdAt), updated_at: toMs(d.updatedAt),
    }),
  },
  playstate: {
    table: "playstate", key: "media_key",
    rowToData: (r) => ({ mediaKey: r.media_key, title: r.title || "", titleLower: r.title_lower || "", mediaType: r.media_type || "", state: r.state || "watched", watchedAt: r.watched_at || "", lastSource: r.last_source || "", sources: parseJson(r.sources, []), ids: ids(r), season: r.season, episode: r.episode, posterUrl: r.poster_url, updatedAt: r.updated_at }),
    insert: db.prepare("INSERT OR REPLACE INTO playstate (media_key,title,title_lower,media_type,state,watched_at,last_source,sources,imdb_id,tmdb_id,tvdb_id,season,episode,poster_url,updated_at) VALUES (@media_key,@title,@title_lower,@media_type,@state,@watched_at,@last_source,@sources,@imdb_id,@tmdb_id,@tvdb_id,@season,@episode,@poster_url,@updated_at)"),
    dataToRow: (id, d) => ({ media_key: d.mediaKey || id, title: d.title || "", title_lower: d.titleLower || String(d.title || "").toLowerCase(), media_type: d.mediaType || "", state: d.state || "watched", watched_at: d.watchedAt || "", last_source: d.lastSource || d.source || "", sources: toJson(Array.isArray(d.sources) ? d.sources : []), imdb_id: d.ids?.imdb || null, tmdb_id: d.ids?.tmdb || null, tvdb_id: d.ids?.tvdb || null, season: d.season ?? null, episode: d.episode ?? null, poster_url: d.posterUrl || null, updated_at: toMs(d.updatedAt) }),
  },
  manualWatchReviews: rawCollection("manual_watch_reviews", "id", ["media_key", "source", "connection_id", "server_id", "source_item_id", "title", "media_type", "show_title", "episode_title", "season", "episode", "release_date", "observed_watched_at", "source_fingerprint", "media_json", "status", "decision_mode", "created_at", "updated_at", "reviewed_at", "rewatch_run_id", "rewatch_episode_key"], { connection_id: "", server_id: "" }),
  playbackProgress: {
    table: "playback_progress", key: "media_key",
    rowToData: (r) => ({ mediaKey: r.media_key, title: r.title || "", mediaType: r.media_type || "", source: r.source || "", sourceConnectionId: r.source_connection_id || "", sourceServerId: r.source_server_id || "", ids: ids(r), season: r.season, episode: r.episode, positionMs: r.position_ms, durationMs: r.duration_ms, progress: r.progress, updatedAt: r.updated_at, syncDispatchTelemetry: r.sync_dispatch_telemetry, syncDispatchJson: r.sync_dispatch_json ?? null, episodeOrder: r.episode_order ?? null }),
    insert: db.prepare("INSERT OR REPLACE INTO playback_progress (media_key,title,media_type,source,source_connection_id,source_server_id,imdb_id,tmdb_id,tvdb_id,season,episode,position_ms,duration_ms,progress,updated_at,sync_dispatch_telemetry,sync_dispatch_json,episode_order) VALUES (@media_key,@title,@media_type,@source,@source_connection_id,@source_server_id,@imdb_id,@tmdb_id,@tvdb_id,@season,@episode,@position_ms,@duration_ms,@progress,@updated_at,@sync_dispatch_telemetry,@sync_dispatch_json,@episode_order)"),
    dataToRow: (id, d) => ({ episode_order: d.episodeOrder || null, media_key: d.mediaKey || id, title: d.title || "", media_type: d.mediaType || "", source: d.source || "", source_connection_id: d.sourceConnectionId ? String(d.sourceConnectionId) : "", source_server_id: d.sourceServerId ? String(d.sourceServerId) : "", imdb_id: d.ids?.imdb || null, tmdb_id: d.ids?.tmdb || null, tvdb_id: d.ids?.tvdb || null, season: d.season ?? null, episode: d.episode ?? null, position_ms: d.positionMs ?? 0, duration_ms: d.durationMs ?? null, progress: d.progress ?? 0, updated_at: toMs(d.updatedAt) ?? Date.now(), sync_dispatch_telemetry: d.syncDispatchTelemetry || null, sync_dispatch_json: d.syncDispatchJson == null ? null : (typeof d.syncDispatchJson === "string" ? d.syncDispatchJson : JSON.stringify(d.syncDispatchJson)) }),
  },
  activeSessions: {
    table: "active_sessions", key: "id",
    rowToData: (r) => ({ title: r.title || "", mediaType: r.media_type || "", source: r.source || "", connectionId: r.connection_id || "", serverId: r.server_id || "", progress: r.progress, offsetMs: r.offset_ms, durationMs: r.duration_ms, season: r.season, episode: r.episode, posterUrl: r.poster_url, ids: parseJson(r.ids, {}), event: r.event, client: parseJson(r.client, {}), updatedAt: r.updated_at, expireAt: r.expire_at }),
    insert: db.prepare("INSERT OR REPLACE INTO active_sessions (id,title,media_type,source,connection_id,server_id,progress,offset_ms,duration_ms,season,episode,poster_url,ids,event,client,updated_at,expire_at) VALUES (@id,@title,@media_type,@source,@connection_id,@server_id,@progress,@offset_ms,@duration_ms,@season,@episode,@poster_url,@ids,@event,@client,@updated_at,@expire_at)"),
    dataToRow: (id, d) => ({ id, title: d.title || "", media_type: d.mediaType || "", source: d.source || "", connection_id: d.connectionId ? String(d.connectionId) : "", server_id: d.serverId ? String(d.serverId) : "", progress: d.progress ?? 0, offset_ms: d.offsetMs ?? 0, duration_ms: d.durationMs ?? null, season: d.season ?? null, episode: d.episode ?? null, poster_url: d.posterUrl || null, ids: toJson(d.ids || {}), event: d.event || null, client: toJson(d.client || {}), updated_at: toMs(d.updatedAt) ?? Date.now(), expire_at: toMs(d.expireAt) }),
  },
  liveTrackingCache: {
    table: "live_tracking_cache", key: "session_id",
    rowToData: (r) => ({ title: r.title || "", sourcePlatform: r.source_platform || "", connectionId: r.connection_id || "", serverId: r.server_id || "", lastProgress: r.last_progress, updatedAt: r.updated_at, completedAt: r.completed_at, payload: parseJson(r.payload, {}), expireAt: r.expire_at }),
    insert: db.prepare("INSERT OR REPLACE INTO live_tracking_cache (session_id,title,source_platform,connection_id,server_id,last_progress,updated_at,completed_at,payload,expire_at) VALUES (@session_id,@title,@source_platform,@connection_id,@server_id,@last_progress,@updated_at,@completed_at,@payload,@expire_at)"),
    dataToRow: (id, d) => ({ session_id: id, title: d.title || "", source_platform: d.sourcePlatform || "", connection_id: d.connectionId ? String(d.connectionId) : "", server_id: d.serverId ? String(d.serverId) : "", last_progress: d.lastProgress ?? 0, updated_at: toMs(d.updatedAt) ?? Date.now(), completed_at: toMs(d.completedAt), payload: toJson(d.payload || {}), expire_at: toMs(d.expireAt) }),
  },
  syncHistory: {
    table: "sync_history", key: "id", numericKey: true,
    rowToData: (r) => {
      const rawPayloadDebug = parseJson(r.raw_payload_debug, {});
      const record = {
        mediaType: r.media_type || "unknown",
        title: r.title || "",
        source: r.source || "unknown",
        action: r.action || "watched",
        targetStates: parseJson(r.target_states, []),
        rawPayloadDebug,
      };
      return {
        timestamp: r.timestamp,
        ...record,
        status: r.status || "unknown",
        details: r.details || "",
        activityGroupKey: activityGroupKeyFor(record),
        activityItemKey: activityItemKeyFor(record),
        createdAt: r.created_at,
      };
    },
    insert: db.prepare("INSERT INTO sync_history (timestamp,media_type,title,source,status,details,action,target_states,raw_payload_debug,activity_group_key,activity_item_key,created_at) VALUES (@timestamp,@media_type,@title,@source,@status,@details,@action,@target_states,@raw_payload_debug,@activity_group_key,@activity_item_key,@created_at)"),
    dataToRow: (_id, d) => {
      const record = {
        mediaType: d.mediaType || "unknown",
        title: d.title || "",
        source: d.source || "unknown",
        action: d.action || "watched",
        targetStates: Array.isArray(d.targetStates) ? d.targetStates : [],
        rawPayloadDebug: d.rawPayloadDebug || {},
      };
      return {
        timestamp: toMs(d.timestamp) ?? Date.now(),
        media_type: record.mediaType,
        title: record.title,
        source: record.source,
        status: d.status || "unknown",
        details: d.details || "",
        action: record.action,
        target_states: toJson(record.targetStates),
        raw_payload_debug: toJson(record.rawPayloadDebug),
        activity_group_key: activityGroupKeyFor(record),
        activity_item_key: activityItemKeyFor(record),
        created_at: toMs(d.createdAt) ?? Date.now(),
      };
    },
  },
  watchAuditEvents: {
    table: "watch_audit_events", key: "id", numericKey: true,
    rowToData: (r) => ({
      timestamp: r.timestamp,
      eventType: r.event_type || "unknown",
      action: r.action || "",
      watchRecordId: r.watch_record_id || "",
      mediaKey: r.media_key || "",
      mediaType: r.media_type || "",
      title: r.title || "",
      showTitle: r.show_title || "",
      source: r.source || "",
      sourceEvent: r.source_event || "",
      phase: r.phase || "",
      sourceTimestamp: r.source_timestamp || "",
      capturedAt: r.captured_at || "",
      target: r.target || "",
      status: r.status || "",
      details: r.details || "",
      device: r.device || "",
      deviceId: r.device_id || "",
      client: r.client || "",
      clientVersion: r.client_version || "",
      user: r.user_name || "",
      sessionId: r.session_id || "",
      itemId: r.item_id || "",
      ids: ids(r),
      season: r.season,
      episode: r.episode,
      payload: parseJson(r.payload, null),
      createdAt: r.created_at,
    }),
    insert: db.prepare(`INSERT OR REPLACE INTO watch_audit_events (
      id, timestamp, event_type, action, watch_record_id, media_key, media_type, title, title_lower,
      show_title, show_title_lower, source, source_event, phase, source_timestamp, captured_at, target, status, details,
      device, device_id, client, client_version, user_name, session_id, item_id,
      imdb_id, tmdb_id, tvdb_id, season, episode, payload, created_at
    ) VALUES (
      @id, @timestamp, @event_type, @action, @watch_record_id, @media_key, @media_type, @title, @title_lower,
      @show_title, @show_title_lower, @source, @source_event, @phase, @source_timestamp, @captured_at, @target, @status, @details,
      @device, @device_id, @client, @client_version, @user_name, @session_id, @item_id,
      @imdb_id, @tmdb_id, @tvdb_id, @season, @episode, @payload, @created_at
    )`),
    dataToRow: (id, d) => {
      const title = d.title || "";
      const showTitle = d.showTitle || "";
      return {
        id: Number(id), timestamp: toMs(d.timestamp) ?? Date.now(), event_type: d.eventType || "unknown", action: d.action || null,
        watch_record_id: d.watchRecordId || null, media_key: d.mediaKey || null, media_type: d.mediaType || null,
        title, title_lower: title.toLowerCase(), show_title: showTitle || null, show_title_lower: showTitle ? showTitle.toLowerCase() : null,
        source: d.source || null, source_event: d.sourceEvent || null, phase: d.phase || null, source_timestamp: d.sourceTimestamp || null, captured_at: d.capturedAt || null, target: d.target || null,
        status: d.status || "recorded", details: d.details || null, device: d.device || null, device_id: d.deviceId || null,
        client: d.client || null, client_version: d.clientVersion || null, user_name: d.user || null, session_id: d.sessionId || null,
        item_id: d.itemId || null, imdb_id: d.ids?.imdb || null, tmdb_id: d.ids?.tmdb || null, tvdb_id: d.ids?.tvdb || null,
        season: d.season ?? null, episode: d.episode ?? null, payload: d.payload == null ? null : toCompressedJson(d.payload), created_at: toMs(d.createdAt) ?? Date.now(),
      };
    },
  },
  mediaAuthDevices: simpleCollection("media_auth_devices", "id", (r) => ({ provider: r.provider, deviceIdentifier: r.device_identifier, deviceName: r.device_name, publicJwk: parseJson(r.public_jwk), privateKeyCiphertext: r.private_key_ciphertext, privateKeyIv: r.private_key_iv, privateKeyTag: r.private_key_tag, keyVersion: r.key_version, retiredAt: r.retired_at, replacementDeviceId: r.replacement_device_id, createdAt: r.created_at, updatedAt: r.updated_at }), "INSERT OR REPLACE INTO media_auth_devices (id,provider,device_identifier,device_name,public_jwk,private_key_ciphertext,private_key_iv,private_key_tag,key_version,retired_at,replacement_device_id,created_at,updated_at) VALUES (@id,@provider,@device_identifier,@device_name,@public_jwk,@private_key_ciphertext,@private_key_iv,@private_key_tag,@key_version,@retired_at,@replacement_device_id,@created_at,@updated_at)", (id, d) => ({ id, provider: d.provider, device_identifier: d.deviceIdentifier, device_name: d.deviceName, public_jwk: toJson(d.publicJwk), private_key_ciphertext: d.privateKeyCiphertext || null, private_key_iv: d.privateKeyIv || null, private_key_tag: d.privateKeyTag || null, key_version: d.keyVersion || 1, retired_at: toMs(d.retiredAt), replacement_device_id: d.replacementDeviceId || null, created_at: toMs(d.createdAt), updated_at: toMs(d.updatedAt) })),
  mediaConnections: simpleCollection("media_connections", "id", (r) => ({ provider: r.provider, baseUrl: r.base_url, serverId: r.server_id, serverName: r.server_name, serverOwned: r.server_owned == null ? null : Boolean(r.server_owned), authDeviceId: r.auth_device_id, remoteUserId: r.remote_user_id, remoteUsername: r.remote_username, authKind: r.auth_kind, credentialCiphertext: r.credential_ciphertext, credentialIv: r.credential_iv, credentialTag: r.credential_tag, tokenVersion: r.token_version, serverCredentialCiphertext: r.server_credential_ciphertext, serverCredentialIv: r.server_credential_iv, serverCredentialTag: r.server_credential_tag, serverTokenVersion: r.server_token_version, accessTokenExpiresAt: r.access_token_expires_at, lastRefreshedAt: r.last_refreshed_at, refreshFailureCount: r.refresh_failure_count, status: r.status, lastValidatedAt: r.last_validated_at, createdAt: r.created_at, updatedAt: r.updated_at }), "INSERT OR REPLACE INTO media_connections (id,provider,base_url,server_id,server_name,server_owned,auth_device_id,remote_user_id,remote_username,auth_kind,credential_ciphertext,credential_iv,credential_tag,token_version,server_credential_ciphertext,server_credential_iv,server_credential_tag,server_token_version,access_token_expires_at,last_refreshed_at,refresh_failure_count,status,last_validated_at,created_at,updated_at) VALUES (@id,@provider,@base_url,@server_id,@server_name,@server_owned,@auth_device_id,@remote_user_id,@remote_username,@auth_kind,@credential_ciphertext,@credential_iv,@credential_tag,@token_version,@server_credential_ciphertext,@server_credential_iv,@server_credential_tag,@server_token_version,@access_token_expires_at,@last_refreshed_at,@refresh_failure_count,@status,@last_validated_at,@created_at,@updated_at)", (id, d) => ({ id, provider: d.provider, base_url: d.baseUrl, server_id: d.serverId, server_name: d.serverName || null, server_owned: d.serverOwned == null ? null : (d.serverOwned ? 1 : 0), auth_device_id: d.authDeviceId, remote_user_id: d.remoteUserId, remote_username: d.remoteUsername || null, auth_kind: d.authKind, credential_ciphertext: d.credentialCiphertext, credential_iv: d.credentialIv, credential_tag: d.credentialTag, token_version: d.tokenVersion || 1, server_credential_ciphertext: d.serverCredentialCiphertext || null, server_credential_iv: d.serverCredentialIv || null, server_credential_tag: d.serverCredentialTag || null, server_token_version: d.serverTokenVersion || 1, access_token_expires_at: toMs(d.accessTokenExpiresAt), last_refreshed_at: toMs(d.lastRefreshedAt), refresh_failure_count: d.refreshFailureCount || 0, status: d.status, last_validated_at: toMs(d.lastValidatedAt), created_at: toMs(d.createdAt), updated_at: toMs(d.updatedAt) })),
  trackerConnections: rawCollection("tracker_connections", "id", ["provider","status","remote_user_id","remote_username","client_id","client_secret_ciphertext","client_secret_iv","client_secret_tag","access_token_ciphertext","access_token_iv","access_token_tag","refresh_token_ciphertext","refresh_token_iv","refresh_token_tag","token_version","access_token_expires_at","initial_sync_mode","baseline_complete","last_polled_at","last_validated_at","last_error","created_at","updated_at","prefer_earlier_watched_date","connected_at","sync_direction","writes_allowed_since","import_only_since","direction_epoch"],
    // A backup from before these two were saved: the preference on, and connected when the row was created.
    // Before import-only trackers existed, every connection was two-way.
    { prefer_earlier_watched_date: 1, connected_at: (data) => data.created_at, sync_direction: "two_way", direction_epoch: 0 }),
  trackerItemState: rawCollection("tracker_item_state", "media_key", ["provider","media_json","remote_watched_at","last_seen_at","last_outbound_state","last_outbound_at"]),
  trackerObservationCursors: rawCollection("tracker_observation_cursors", "provider", ["connection_id","account_id","cursor","activities_json","updated_at"]),
  trackerObservations: trackerLedgerCollection("tracker_observations", ["provider","connection_id","account_id","observation_key","kind","observation_json","status","reason","created_at","updated_at"]),
  trackerWriteIntents: trackerLedgerCollection("tracker_write_intents", ["provider","connection_id","account_id","logical_key","watch_record_id","media_key","media_json","action","watched_at","event_type","fingerprint","native_idempotency","remote_event_id","status","attempts","due_at","expires_at","last_error","created_at","updated_at","settled_at"]),
  initialSyncItems:initialSyncBackupCollection(),
  leftOutTitles: rawCollection("left_out_titles", "id", ["connection_id","provider","media_type","title","show_title","title_key","season","episode","imdb_id","tmdb_id","tvdb_id","item_ids","reason","detail","created_at"],
    { title: "", show_title: "", title_key: "", imdb_id: "", tmdb_id: "", tvdb_id: "", item_ids: "[]", reason: "", detail: "", created_at: 0 }),
  lostWatchCandidates: rawCollection("lost_watch_candidates", "id", ["event_id","record","removed_at","removed_with","state","restored_at","restored_record_id"],
    { event_id: 0, removed_with: "", state: "open", restored_record_id: "" }),
  droppedTitleTrackerState: droppedTitleTrackerStateCollection(),
  droppedTitleTrackerCursors: rawCollection("dropped_title_tracker_cursors", "provider", ["connection_id","account_id","activities_json","updated_at"]),
  settings: browserSettingsCollection(),
  runtimeState: {
    ...jsonCollection("runtime_state"),
    browserRowToData(row) {
      const data = parseJson(row.data, {}) || {};
      if (!data || typeof data !== "object" || Array.isArray(data)) return data;
      const sanitized = { ...data };
      delete sanitized.calendarFeedToken;
      return sanitized;
    },
  },
  ...rewatchBackupCollections(rawCollection),
  ...companionBackupCollections(rawCollection),
  ...managedProfileBackupCollections(rawCollection),
  userServerLinks: rawCollection("user_server_links", "id", ["plekt_user","provider","server_id","remote_user_id","remote_username","remote_account_id","created_key_id","created_key_label","created_at"]),
  seerrMatches: seerrMatchBackupCollection(rawCollection),
  loopKeys: simpleCollection("loop_keys", "id", (r) => ({ key: r.key || "", value: r.value || "", createdAt: r.created_at, expireAt: r.expire_at }), "INSERT OR REPLACE INTO loop_keys (id,key,value,created_at,expire_at) VALUES (@id,@key,@value,@created_at,@expire_at)", (id, d) => ({ id, key: d.key || "", value: d.value || "", created_at: toMs(d.createdAt), expire_at: toMs(d.expireAt) })),
  mediaArtwork: simpleCollection("media_artwork", "identity_key", (r) => ({ mediaType: r.media_type, title: r.title, tmdbId: r.tmdb_id, tvdbId: r.tvdb_id, imdbId: r.imdb_id, posterUrl: r.poster_url, posterSource: r.poster_source, updatedAt: r.updated_at }), "INSERT OR REPLACE INTO media_artwork (identity_key,media_type,title,tmdb_id,tvdb_id,imdb_id,poster_url,poster_source,updated_at) VALUES (@identity_key,@media_type,@title,@tmdb_id,@tvdb_id,@imdb_id,@poster_url,@poster_source,@updated_at)", (id, d) => ({ identity_key: id, media_type: d.mediaType || "tv", title: d.title || null, tmdb_id: d.tmdbId || null, tvdb_id: d.tvdbId || null, imdb_id: d.imdbId || null, poster_url: d.posterUrl || null, poster_source: d.posterSource || "manual", updated_at: toMs(d.updatedAt) ?? Date.now() })),
  seasonArtwork: seasonArtworkCollection(),
  showSeasonSource: simpleCollection("show_season_source", "show_key", (r) => ({ seasonSource: r.season_source, recordedAt: r.recorded_at, rowNumbering: r.row_numbering, overriddenAt: r.overridden_at }), "INSERT OR REPLACE INTO show_season_source (show_key,season_source,recorded_at,row_numbering,overridden_at) VALUES (@show_key,@season_source,@recorded_at,@row_numbering,@overridden_at)", (id, d) => {
    if (!["tvdb", "tmdb"].includes(d.seasonSource) || (d.rowNumbering != null && !["tvdb", "tmdb"].includes(d.rowNumbering)) || toMs(d.recordedAt) == null || (d.overriddenAt != null && toMs(d.overriddenAt) == null)) throw new Error("Invalid show season source backup document");
    return { show_key: id, season_source: d.seasonSource, recorded_at: toMs(d.recordedAt), row_numbering: d.rowNumbering ?? null, overridden_at: toMs(d.overriddenAt) };
  }),
  posterCache: simpleCollection("poster_cache", "id", (r) => ({ mediaKey: r.media_key, variant: r.variant, status: r.status, source: r.source, detail: r.detail, originalUrl: r.original_url, storagePath: r.storage_path, contentType: r.content_type, sizeBytes: r.size_bytes, url: r.url, updatedAtMs: r.updated_at_ms }), "INSERT OR REPLACE INTO poster_cache (id,media_key,variant,status,source,detail,original_url,storage_path,content_type,size_bytes,url,updated_at_ms) VALUES (@id,@media_key,@variant,@status,@source,@detail,@original_url,@storage_path,@content_type,@size_bytes,@url,@updated_at_ms)", (id, d) => ({ id, media_key: d.mediaKey || null, variant: d.variant || "poster", status: d.status || "missing", source: d.source || "unknown", detail: d.detail || null, original_url: d.originalUrl || null, storage_path: d.storagePath || null, content_type: d.contentType || null, size_bytes: d.sizeBytes ?? null, url: d.url || null, updated_at_ms: d.updatedAtMs ?? toMs(d.updatedAt) })),
  tmdbMetadataCache: simpleCollection("tmdb_metadata_cache", "id", (r) => ({ tmdbId: r.tmdb_id, mediaType: r.media_type, title: r.title, details: parseJson(r.details), schemaVersion: r.schema_version, updatedAtMs: r.updated_at_ms }), "INSERT OR REPLACE INTO tmdb_metadata_cache (id,tmdb_id,tvdb_id,media_type,title,details,runtime_minutes,season_posters,original_language,status,poster_path,cached_poster_url,backdrop_path,cached_backdrop_url,tvdb_poster_url,schema_version,updated_at_ms) VALUES (@id,@tmdb_id,@tvdb_id,@media_type,@title,@details,@runtime_minutes,@season_posters,@original_language,@status,@poster_path,@cached_poster_url,@backdrop_path,@cached_backdrop_url,@tvdb_poster_url,@schema_version,@updated_at_ms)", (id, d) => {
    const details = d.details && typeof d.details === "object" && !Array.isArray(d.details) ? d.details : {};
    return {
      id,
      tmdb_id: d.tmdbId != null ? String(d.tmdbId) : null,
      tvdb_id: extractTmdbExternalTvdbId(details),
      media_type: d.mediaType || null,
      title: d.title || null,
      details: d.details == null ? null : toCompressedJson(d.details),
      runtime_minutes: extractTmdbRuntimeMinutes(details),
      season_posters: extractTmdbSeasonPosters(details),
      original_language: typeof details.original_language === "string" && details.original_language ? details.original_language.toLowerCase() : null,
      status: details.status || null,
      poster_path: details.poster_path || null,
      cached_poster_url: details.cached_poster_url || details.cachedPosterUrl || null,
      backdrop_path: details.backdrop_path || null,
      cached_backdrop_url: details.cached_backdrop_url || details.cachedBackdropUrl || null,
      tvdb_poster_url: details.tvdb_poster_url || details.tvdbPosterUrl || null,
      schema_version: d.schemaVersion ?? null,
      updated_at_ms: d.updatedAtMs ?? toMs(d.updatedAt),
    };
  }),
  tmdbSearchCache: simpleCollection("tmdb_search_cache", "id", (r) => ({ query: r.query, mediaType: r.media_type, page: r.page, response: parseJson(r.response), missing: Boolean(r.missing), updatedAtMs: r.updated_at_ms }), "INSERT OR REPLACE INTO tmdb_search_cache (id,query,media_type,page,response,missing,updated_at_ms) VALUES (@id,@query,@media_type,@page,@response,@missing,@updated_at_ms)", (id, d) => ({ id, query: d.query || "", media_type: d.mediaType || null, page: d.page ?? 1, response: toCompressedJson(d.response), missing: d.missing ? 1 : 0, updated_at_ms: d.updatedAtMs ?? toMs(d.updatedAt) })),
  tmdbSeasonCache: simpleCollection("tmdb_season_cache", "id", (r) => ({ tmdbId: r.tmdb_id, seasonNumber: r.season_number, showStatus: r.show_status, details: parseJson(r.details), updatedAtMs: r.updated_at_ms }), "INSERT OR REPLACE INTO tmdb_season_cache (id,tmdb_id,season_number,show_status,details,updated_at_ms) VALUES (@id,@tmdb_id,@season_number,@show_status,@details,@updated_at_ms)", (id, d) => ({ id, tmdb_id: d.tmdbId != null ? String(d.tmdbId) : null, season_number: d.seasonNumber ?? null, show_status: d.showStatus || null, details: toCompressedJson(d.details), updated_at_ms: d.updatedAtMs ?? toMs(d.updatedAt) })),
  tmdbPersonCache: simpleCollection("tmdb_person_cache", "id", (r) => ({ personId: r.person_id, details: parseJson(r.details), schemaVersion: r.schema_version, updatedAtMs: r.updated_at_ms }), "INSERT OR REPLACE INTO tmdb_person_cache (id,person_id,details,schema_version,updated_at_ms) VALUES (@id,@person_id,@details,@schema_version,@updated_at_ms)", (id, d) => ({ id, person_id: d.personId != null ? String(d.personId) : null, details: toCompressedJson(d.details), schema_version: d.schemaVersion ?? null, updated_at_ms: d.updatedAtMs ?? toMs(d.updatedAt) })),
  droppedTitles: rawCollection("dropped_titles", "id", ["media_type", "aliases_json", "title", "year", "tmdb_id", "tvdb_id", "imdb_id", "snapshot_json", "dropped_at", "updated_at"]),
  seasonOfferDismissals: rawCollection("season_offer_dismissals", "id", ["tmdb_id", "season", "title", "dismissed_at"], { title: "", dismissed_at: 0 }),
  personalWatchlist: rawCollection("personal_watchlist", "media_key", ["media_type", "title", "tmdb_id", "tvdb_id", "imdb_id", "poster_url", "overview", "release_date", "created_at", "updated_at"]),
  personalWatchlistMutations: rawCollection("personal_watchlist_mutations", "id", ["media_key", "media_json", "desired_state", "origin", "reason", "canonical_revision", "event_fingerprint", "source_timestamp", "created_at", "superseded_at", "applied_at", "tombstone"]),
  personalWatchlistProviderItems: watchlistRawCollection("personal_watchlist_provider_items", ["provider", "connection_id", "remote_scope_key", "representation", "media_key", "media_json", "provider_item_id", "provider_ids_json", "remote_state", "managed_by_plembfin", "primary_target", "container_id", "container_name", "last_confirmed_present_at", "last_seen_at", "last_complete_generation", "last_outbound_state", "last_outbound_intent_id", "last_outbound_at", "sync_status", "last_error", "updated_at"]),
  personalWatchlistSyncQueue: watchlistRawCollection("personal_watchlist_sync_queue", ["provider", "connection_id", "remote_scope_key", "representation", "media_key", "media_json", "desired_state", "operation", "source_mutation_id", "intent_id", "canonical_revision", "provider_item_id", "status", "attempt_count", "next_attempt_at", "lease_owner", "lease_expires_at", "last_error", "created_at", "updated_at", "succeeded_at"]),
  personalWatchlistSyncRuns: watchlistRawCollection("personal_watchlist_sync_runs", ["provider", "connection_id", "remote_scope_key", "representation", "run_id", "generation", "mode", "status", "canonical_revision", "scanned_count", "present_count", "removed_count", "unavailable_count", "started_at", "completed_at", "cursor_json", "complete_snapshot", "snapshot_hash", "last_error", "updated_at"]),
  personalWatchlistActivity: rawCollection("personal_watchlist_activity", "id", ["provider", "connection_id", "remote_scope_key", "representation", "media_key", "media_json", "action", "origin", "reason", "status", "details", "created_at"]),
};

function simpleCollection(table, key, rowToData, sql, dataToRow) {
  return { table, key, rowToData, insert: db.prepare(sql), dataToRow };
}

function seasonArtworkCollection() {
  const collection = simpleCollection(
    "season_artwork",
    "rowid",
    (row) => ({ identityKey: row.identity_key, seasonNumber: row.season_number, posterUrl: row.poster_url, posterSource: row.poster_source, updatedAt: row.updated_at }),
    "INSERT OR REPLACE INTO season_artwork (identity_key,season_number,poster_url,poster_source,updated_at) VALUES (@identity_key,@season_number,@poster_url,@poster_source,@updated_at)",
    (_id, data) => ({ identity_key: data.identityKey, season_number: Number(data.seasonNumber), poster_url: data.posterUrl || "", poster_source: data.posterSource || "manual", updated_at: toMs(data.updatedAt) ?? Date.now() }),
  );
  collection.numericKey = true;
  collection.documentId = (row) => `${row.identity_key}:season:${row.season_number}`;
  return collection;
}

function rawCollection(table, key, columns, defaults = {}) {
  const all = [key, ...columns];
  return simpleCollection(
    table,
    key,
    (row) => Object.fromEntries(columns.map((column) => [column, row[column]])),
    `INSERT OR REPLACE INTO ${table} (${all.join(",")}) VALUES (${all.map((column) => `@${column}`).join(",")})`,
    (id, data) => ({ [key]: id, ...Object.fromEntries(columns.map((column) => {
      const fallback = typeof defaults[column] === "function" ? defaults[column](data) : defaults[column];
      return [column, data[column] ?? fallback ?? null];
    })) }),
  );
}

function trackerLedgerCollection(table, columns) {
  const collection = rawCollection(table, "id", columns);
  const toRow = collection.dataToRow;
  collection.dataToRow = (id, data) => {
    const row = toRow(id, data);
    // The remote service did not roll back with the backup. Preserve all
    // unknown-provider data, but never replay restored unfinished known work.
    if (["trakt", "simkl"].includes(row.provider) && ["pending", "retry", "sending", "uncertain"].includes(row.status)) {
      row.status = "review";
      row[table === "tracker_observations" ? "reason" : "last_error"] = "Restored unfinished tracker work needs review before any change";
    }
    return row;
  };
  return collection;
}

function droppedTitleTrackerStateCollection() {
  const collection = rawCollection("dropped_title_tracker_state", "id", ["provider","connection_id","account_id","identity_key","media_json","desired_dropped","action_at","source","remote_changed_at","remote_present","previous_status","write_status","last_error","updated_at"]);
  const toRow = collection.dataToRow;
  collection.dataToRow = (id, data) => {
    const row = toRow(id, data);
    if (["pending", "retry", "sending", "uncertain"].includes(row.write_status)) {
      row.write_status = "review";
      row.last_error = "Restored dropped-title tracker work needs review before any change";
    }
    return row;
  };
  return collection;
}

function watchlistRawCollection(table, columns) {
  const collection = rawCollection(table, "rowid", columns);
  collection.numericKey = true;
  const dataToRow = collection.dataToRow;
  collection.dataToRow = (id, data) => {
    const rowid = Number(id);
    if (!Number.isSafeInteger(rowid) || rowid < 1) {
      throw new Error(`A ${table} backup document has an invalid rowid`);
    }
    return dataToRow(rowid, data);
  };
  return collection;
}

function jsonCollection(table) {
  return {
    table, key: "id",
    rowToData: (row) => parseJson(row.data, {}),
    insert: db.prepare(`INSERT OR REPLACE INTO ${table} (id,data,updated_at) VALUES (@id,@data,@updated_at)`),
    dataToRow: (id, data) => ({ id, data: toJson(data), updated_at: Date.now() }),
  };
}

function browserSettingsCollection() {
  const collection = jsonCollection("settings");
  const toRow=collection.dataToRow;
  collection.dataToRow=(id,data)=>toRow(id,quarantineInitialSyncSetting(id,data));
  collection.browserRowToData = (row) => redactBrowserSettings(parseJson(row.data, {}));
  return collection;
}

export function backupManifest(origin = "") {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    portable: true,
    exportedAt: new Date().toISOString(),
    source: { app: "plekt", storage: "sqlite", origin },
    collections: BROWSER_BACKUP_COLLECTIONS,
    notes: [
      "Browser portable exports omit credential-bearing collections and redact secret-bearing settings. Encrypted full backups retain the encrypted media and tracker connections, but a restore never brings them back: media and tracker connections stay as they are set up on the machine you restore to, so reconnect any that are missing there.",
      "Saved show and season poster choices are included as database records. Artwork binaries, poster cache rows, and TMDB metadata cache rows are not included; copy data/media separately to preserve cached images.",
    ],
  };
}

function documentIdOf(config, row) {
  return String(config.documentId ? config.documentId(row) : row[config.key]);
}

// Each tracker item is saved with the time it was really last seen, so a backup means the same in every version.
function backupColumns(name) {
  if (name === "trackerItemState") return `*, ${TRACKER_ITEM_LAST_SEEN_SQL} AS last_seen_at`;
  return collections[name].numericKey ? `${collections[name].key}, *` : "*";
}

// Filter before LIMIT so a keyless legacy row cannot consume an export page.
function backupRowFilter(name, cursorFilter = "") {
  const keyFilter = name === "trackerItemState" ? "media_key <> ''" : collections[name].rowFilter || "";
  const where = [keyFilter, cursorFilter].filter(Boolean).join(" AND ");
  return where ? ` WHERE ${where}` : "";
}

export function getFullBackup(origin = "") {
  const backup = backupManifest(origin);
  backup.portable = false;
  backup.collections = {};
  for (const name of BACKUP_COLLECTIONS) {
    const config = collections[name];
    if (!config) continue;
    const select = backupColumns(name);
    const rows = db.prepare(`SELECT ${select} FROM ${config.table}${backupRowFilter(name)} ORDER BY ${config.key}`).all();
    backup.collections[name] = rows.map((row) => ({
      id: documentIdOf(config, row),
      data: portableValue(config.rowToData(row)),
    }));
  }
  return backup;
}

// The same document as JSON.stringify(getFullBackup()), produced in pieces so a
// large library never holds the whole backup in memory at once. Rows are read
// with a synchronous iterator, so callers must consume it without awaiting.
export function* fullBackupJsonChunks(origin = "") {
  const placeholder = "__plembfinCollectionsPlaceholder__";
  const manifest = backupManifest(origin);
  manifest.portable = false;
  manifest.collections = placeholder;
  const [head, tail] = JSON.stringify(manifest).split(JSON.stringify(placeholder));
  yield `${head}{`;
  let firstCollection = true;
  for (const name of BACKUP_COLLECTIONS) {
    const config = collections[name];
    if (!config) continue;
    yield `${firstCollection ? "" : ","}${JSON.stringify(name)}:[`;
    firstCollection = false;
    const select = backupColumns(name);
    let firstRow = true;
    for (const row of db.prepare(`SELECT ${select} FROM ${config.table}${backupRowFilter(name)} ORDER BY ${config.key}`).iterate()) {
      const document = { id: documentIdOf(config, row), data: portableValue(config.rowToData(row)) };
      yield `${firstRow ? "" : ","}${JSON.stringify(document)}`;
      firstRow = false;
    }
    yield "]";
  }
  yield `}${tail}`;
}

export function exportCollectionPage(name, { cursor = "", limit = 250, browserSafe = true } = {}) {
  const config = collections[name];
  if (!config) throw new Error(`Unknown backup collection: ${name}`);
  if (browserSafe && !BROWSER_BACKUP_COLLECTIONS.includes(name)) {
    throw new Error(`Collection is not available in browser portable exports: ${name}`);
  }
  const pageLimit = Math.max(1, Math.min(Number(limit) || 250, 500));
  const comparator = config.numericKey ? Number(cursor) || 0 : String(cursor || "");
  const select = backupColumns(name);
  const where = backupRowFilter(name, cursor ? `${config.key} > ?` : "");
  const rows = db.prepare(`SELECT ${select} FROM ${config.table}${where} ORDER BY ${config.key} LIMIT ?`)
    .all(...(cursor ? [comparator, pageLimit] : [pageLimit]));
  const rowToData = browserSafe ? (config.browserRowToData || config.rowToData) : config.rowToData;
  const documents = rows.map((row) => ({ id: documentIdOf(config, row), data: portableValue(rowToData(row)) }));
  return {
    collection: name,
    documents,
    nextCursor: rows.length === pageLimit ? String(rows.at(-1)[config.key]) : "",
    hasMore: rows.length === pageLimit,
  };
}

function restoreWatchlistMedia(row) {
  return {
    media_key: row.media_key,
    media_type: row.media_type,
    title: row.title || "Untitled",
    tmdb_id: row.tmdb_id || "",
    tvdb_id: row.tvdb_id || "",
    imdb_id: row.imdb_id || "",
    poster_url: row.poster_url || "",
    overview: row.overview || "",
    release_date: row.release_date || "",
  };
}

// A restore must leave a durable local desired state while invalidating every
// remote observation and outbound result from the source instance. The next
// explicit Publish restored watchlist action is the only operation allowed to
// establish new provider state.
export function createWatchlistRestoreRevision() {
  const now = Date.now();
  const restoreState = getWatchlistRestoreState();
  const restoreId = restoreState.restoreId || crypto.randomUUID();
  const canonicalRows = db.prepare("SELECT * FROM personal_watchlist ORDER BY media_key").all();
  // Only removals that count are repeated: see countedMutationsSql.
  const latestRows = listLatestWatchlistMutations();
  const desired = new Map(canonicalRows.map((row) => [row.media_key, { state: "present", media: restoreWatchlistMedia(row) }]));
  for (const row of latestRows) {
    if (desired.has(row.media_key)) continue;
    if (row.desired_state !== "absent") continue;
    desired.set(row.media_key, { state: "absent", media: row.media });
  }

  const insert = db.prepare(`
    INSERT INTO personal_watchlist_mutations
      (id, media_key, media_json, desired_state, origin, reason, canonical_revision,
       event_fingerprint, source_timestamp, created_at, superseded_at, applied_at, tombstone)
    VALUES (?, ?, ?, ?, 'restore', 'restore', ?, ?, NULL, ?, NULL, ?, ?)
  `);
  const supersede = db.prepare("UPDATE personal_watchlist_mutations SET superseded_at = ? WHERE media_key = ? AND superseded_at IS NULL");
  const meta = db.prepare("SELECT revision FROM personal_watchlist_meta WHERE id = 1");
  const updateMeta = db.prepare("UPDATE personal_watchlist_meta SET revision = ?, updated_at = ? WHERE id = 1");
  // Restored records keep the backup's own numbers, which can be higher than this
  // install's counter. Start above both, so none of them stays newest.
  const restored = db.prepare("SELECT MAX(canonical_revision) FROM personal_watchlist_mutations").pluck().get();
  let revision = Math.max(Number(meta.get()?.revision || 0), Number(restored) || 0);
  let lastRevision = revision;
  db.transaction(() => {
    for (const [mediaKey, entry] of desired) {
      revision += 1;
      supersede.run(now, mediaKey);
      insert.run(crypto.randomUUID(), mediaKey, toJson(entry.media), entry.state, revision, `restore:${restoreId}:${mediaKey}:${revision}`, now, now, entry.state === "absent" ? 1 : 0);
      lastRevision = revision;
    }
    updateMeta.run(revision, now);
  })();
  clearWatchlistRemoteProjection();
  const pending = markWatchlistRestorePending({ restoreId, timestamp: now });
  return { ...pending, revision: lastRevision, restoredItems: desired.size };
}

function importWatchlistCollectionBatch(name, documents, { reset = false, fullRestore = null } = {}) {
  const config = collections[name];
  if (!config) throw new Error(`Unknown backup collection: ${name}`);
  if (!Array.isArray(documents)) throw new Error("Backup documents must be an array");
  if (documents.length > 250) throw new Error("Backup import batches are limited to 250 documents");

  const run = db.transaction(() => {
    if (name === "personalWatchlist" && reset) {
      for (const table of ["personal_watchlist", "personal_watchlist_mutations", "personal_watchlist_provider_items", "personal_watchlist_sync_queue", "personal_watchlist_sync_runs", "personal_watchlist_activity"]) {
        db.prepare(`DELETE FROM ${table}`).run();
      }
      db.prepare("UPDATE personal_watchlist_meta SET revision = 0, updated_at = ? WHERE id = 1").run(Date.now());
    } else if (reset) {
      if (name === "personalWatchlistMutations") db.prepare("DELETE FROM personal_watchlist_mutations").run();
      if (name === "personalWatchlistProviderItems") db.prepare("DELETE FROM personal_watchlist_provider_items").run();
      if (name === "personalWatchlistSyncQueue") db.prepare("DELETE FROM personal_watchlist_sync_queue").run();
      if (name === "personalWatchlistSyncRuns") db.prepare("DELETE FROM personal_watchlist_sync_runs").run();
      if (name === "personalWatchlistActivity") db.prepare("DELETE FROM personal_watchlist_activity").run();
    }
    for (const document of documents) {
      const id = String(document?.id || "").trim();
      if (!id) throw new Error(`A ${name} document is missing its id`);
      const data = reviveValue(document.data || {});
      let row = config.dataToRow(id, data);
      row = name === "personalWatchlist" ? mergeRestoredWatchlistRow(db, row) : mergeRestoredWatchlistRecord(db, row);
      if (row) config.insert.run(row);
    }

    if (name === "personalWatchlistProviderItems") {
      db.prepare(`
        UPDATE personal_watchlist_provider_items
        SET remote_state = 'unknown', sync_status = 'unknown',
            last_confirmed_present_at = NULL, last_seen_at = NULL,
            last_complete_generation = NULL, last_outbound_state = NULL,
            last_outbound_intent_id = NULL, last_outbound_at = NULL,
            last_error = NULL, updated_at = ?
      `).run(Date.now());
    }
    if (name === "personalWatchlistSyncQueue") {
      db.prepare(`
        UPDATE personal_watchlist_sync_queue
        SET status = 'pending', attempt_count = 0, next_attempt_at = 0,
            lease_owner = NULL, lease_expires_at = NULL,
            last_error = 'Restore requires explicit watchlist publish.',
            succeeded_at = NULL, updated_at = ?
      `).run(Date.now());
    }
    if (name === "personalWatchlistSyncRuns") {
      db.prepare(`
        UPDATE personal_watchlist_sync_runs
        SET status = 'idle', started_at = NULL, completed_at = NULL,
            cursor_json = NULL, complete_snapshot = 0,
            last_error = 'Restore requires explicit watchlist publish.', updated_at = ?
      `).run(Date.now());
    }
    // Older backups bring older keys. Move them before the restore revision reads
    // them. A full restore moves everything once, at its end.
    if (!fullRestore) rekeyTitleKeys(getActiveUserDb(), { table: config.table, covered: true });
  });
  run();
  let restore = null;
  if (["personalWatchlist", "personalWatchlistMutations"].includes(name)) restore = createWatchlistRestoreRevision();
  else if (WATCHLIST_BACKUP_COLLECTIONS.has(name)) restore = markWatchlistRestorePending();
  bumpDataVersion();
  return { collection: name, imported: documents.length, reset: Boolean(reset), restore };
}

// Keyed by title too, but moved as whole tables rather than by the inserted rows.
const personalTitleCollections = new Set(["mediaArtwork", "seasonArtwork", "droppedTitles"]);
const titleCollections = new Set(["watchHistory","playstate","playbackProgress","companionDeletions","manualWatchReviews","leftOutTitles","rewatchRuns","rewatchEpisodes"]);

// A personal restore merges artwork into what is here. Other rows pass through unchanged.
function mergeRestoredTitleRow(name, row) {
  switch (name) {
    case "mediaArtwork": return mergeRestoredArtwork(db, row);
    case "seasonArtwork": return mergeRestoredSeasonArtwork(db, row);
    default: return row;
  }
}

export function importCollectionBatch(name, documents, options = {}) {
  // A full restore has its own snapshot. A browser restore gets one copy, before its first batch.
  const browser = !options.fullRestore && collections[name] && Array.isArray(documents) && documents.length <= 250;
  const copy = browser ? copyBeforeBrowserRestore(getActiveUserDb()) : null;
  const result = writeCollectionBatch(name, documents, options);
  pruneTitleKeyCopies(copy);
  return result;
}

function writeCollectionBatch(name, documents, { reset = false, portable = false, seerrMatches = false, fullRestore = null } = {}) {
  // Who may request as whom on Seerr. Only a full restore by the install administrator may write it.
  if (name === "seerrMatches" && !seerrMatches) throw new Error("Seerr matches can only be restored from a full backup");
  if (WATCHLIST_BACKUP_COLLECTIONS.has(name)) return importWatchlistCollectionBatch(name, documents, { reset, fullRestore });
  const config = collections[name];
  if (!config) throw new Error(`Unknown backup collection: ${name}`);
  if (!Array.isArray(documents)) throw new Error("Backup documents must be an array");
  if (documents.length > 250) throw new Error("Backup import batches are limited to 250 documents");

  const run = db.transaction(() => {
    // Restored rows were last seen when the backup says, not at this install's last check (decision 80).
    if (name === "trackerItemState" || name === "trackerConnections") moveSnapshotTimeToItems();
    if (reset && !config.preserveOnRestore && !(portable && name === "settings")) db.prepare(`DELETE FROM ${config.table}`).run();
    // The first batch that replaces watch history also ends the old Companion history id, in the same commit.
    if (reset && name === "watchHistory") replaceCompanionHistory();
    const rowids = [];
    const heldOnBinding = name === "manualWatchReviews" && !fullRestore
      ? db.prepare("SELECT updated_at FROM manual_watch_reviews WHERE rewatch_run_id=? AND rewatch_episode_key=? AND connection_id=? AND id<>?").pluck()
      : null;
    const stateAtKey = ["playstate", "playbackProgress", "manualWatchReviews"].includes(name)
      ? db.prepare(`SELECT updated_at FROM ${config.table} WHERE media_key=?`) : null;
    for (const document of documents) {
      const id = String(document?.id || "").trim();
      // Older versions exported a keyless tracker cache row; drop it, as the
      // server restore does. Any other missing id still stops the import.
      if (name === "trackerItemState" && document?.id === "" && document.data && typeof document.data === "object") continue;
      if (!id) throw new Error(`A ${name} document is missing its id`);
      const data = reviveValue(document.data || {});
      const importData = name === "settings" && portable
        ? mergeRedactedSettings(parseJson(db.prepare("SELECT data FROM settings WHERE id = ?").get(id)?.data, {}), data)
        : data;
      let row = config.dataToRow(id, importData);
      if (!fullRestore) row = mergeRestoredTitleRow(name, row);
      if (!row) continue;
      // An unrelated ASCII title may still own the old key (A! and A界).
      // Compare timestamps at the new key before INSERT OR REPLACE can
      // remove the existing title. Other collisions go through the undo log.
      if (stateAtKey && row.media_key?.includes(":title:")) {
        const destination = rekeyMediaTitle(row.media_key, row.title);
        if (destination !== row.media_key && stateAtKey.get(row.media_key)) {
          if (stateAtKey.get(destination)?.updated_at >= row.updated_at) continue;
          if (row.media_json) Object.assign(row, patchedMedia(row, destination));
          row.media_key = destination;
        }
      }
      // The rewatch binding is unique too: a merge keeps the newer review.
      if (heldOnBinding && row.rewatch_run_id && heldOnBinding.get(row.rewatch_run_id, row.rewatch_episode_key, row.connection_id, row.id) >= row.updated_at) continue;
      if (name === "rewatchTargets" && fullRestore) {
        row.episode_key = fullRestore.get(JSON.stringify([row.run_id,row.episode_key])) || row.episode_key;
      }
      const result = config.insert.run(row);
      if (titleCollections.has(name)) rowids.push(result.lastInsertRowid);
    }
    // Browser imports commit one batch at a time. No committed batch may
    // expose an old title key. Both kinds of restore already took their copy.
    if (rowids.length) rekeyTitleKeys(getActiveUserDb(), {table:config.table,rowids,covered:true,fullRestore});
    if (!fullRestore && personalTitleCollections.has(name)) rekeyTitleKeys(getActiveUserDb(), { table: config.table, covered: true });
  });
  run.immediate();

  if (["settings", "tvdbMetadataCache"].includes(name)) db.prepare("DELETE FROM tvdb_metadata_cache WHERE id LIKE 'order_catalogue_v%'").run();
  if (name === "settings") invalidateLibraryMembershipCache();
  if (["watchHistory", "playstate", "playbackProgress", "mediaArtwork", "seasonArtwork", "showSeasonSource", "settings"].includes(name)) bumpDataVersion();
  if (name === "droppedTitles") bumpUpNextVersion();
  // The show progress cache is derived from watch history and is otherwise only
  // reconciled at process start; without this, restored shows report no total
  // episodes and deleted shows stay cached.
  if (name === "watchHistory") scheduleShowProgressRebuild("backup restore");
  return { collection: name, imported: documents.length, reset: Boolean(reset) };
}
