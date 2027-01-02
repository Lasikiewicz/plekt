// Outbound timestamped webhook writeback for Silo media servers:
// auto-provisioning / manual webhook config, strict library & provider-ID guards,
// clock-skew deferral, lost-acknowledgement readback recovery, and post-204
// authoritative readback verification with echo-preventing state observations.
import { heldSend, isRestoredOnly } from "./lostWatchHolds.js";
import { createHash } from "node:crypto";
import { assertSafeOutboundUrl, fetchWithTimeout, normalizeHttpUrl } from "./outbound.js";
import { fetchSiloProfileExport, fetchSiloUserLibraries, normalizeSiloBaseUrl } from "./siloClient.js";
import {
  buildSiloWebhookPayload, clearSiloResumePosition, fetchAllSiloProgress, fetchSiloCatalogItemDetail,
  fetchSiloWebhookSyncEvents, markSiloItemWatched, postSiloTimestampedWebhook,
  provisionSiloWebhookSyncConnection, resolveSiloCatalogTarget, syncSiloProgressItem,
  unmarkSiloItemWatched,
} from "./siloSyncClient.js";
import {
  createSiloWritebackDelivery, deleteSiloWritebackConfig, findOpenUncertainSiloDelivery,
  getSiloStateObservation, getSiloWritebackConfig, listDeferredFutureSiloDeliveries,
  listUncertainSiloDeliveries, saveSiloWritebackConfig, updateSiloWritebackDelivery,
  updateSiloWritebackStatus, upsertSiloStateObservation,
} from "./siloSyncRepo.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { getPlaystateForMediaSync, mediaKeyFor } from "./dataRepo.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { canReceiveState } from "./syncRoles.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";

export const FUTURE_CLOCK_SKEW_TOLERANCE_MS = 30_000;
const UNCERTAIN_PROGRESS_TOLERANCE_SECONDS = 5;
const READBACK_PROGRESS_TOLERANCE_SECONDS = 10;
const TICKS_PER_SECOND = 10_000_000;
const WEBHOOK_PATH_PATTERN = /^\/api\/v2\/webhook-sync\/webhooks\/[^/]+$/;
const activeWrites = new Map();

const cleanText = (v = "") => String(v ?? "").trim();
const toNonNegativeInt = (v) => (v === undefined || v === null || v === "" ? null : (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null));
const toFiniteNumber = (v) => (v === undefined || v === null || v === "" ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const makeError = (message, status = 400, code = "SILO_WRITEBACK_ERROR") => Object.assign(new Error(message), { status, code });
const nowIso = (options = {}) => new Date(Number.isFinite(Number(options?.nowMs)) ? Number(options.nowMs) : Date.now()).toISOString();

function parseTimestampMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = cleanText(value);
  if (!text) return null;
  if (/^\d{10,16}$/.test(text)) {
    const num = Number(text);
    return Number.isFinite(num) ? (text.length <= 10 ? num * 1000 : num) : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveConnectionId(connectionOrId, options = {}) {
  if (typeof connectionOrId === "string" || typeof connectionOrId === "number") return cleanText(connectionOrId);
  return cleanText(connectionOrId?.connectionId || connectionOrId?.connection_id || connectionOrId?.id || options?.connectionId || "");
}

export function defaultSiloExternalUserId(connectionId) {
  return `plekt:${cleanText(connectionId) || "silo"}`;
}

export function validateSiloWebhookUrl(rawUrl, baseUrl) {
  const text = cleanText(rawUrl);
  if (!text) throw makeError("Silo webhook URL is required", 400, "SILO_INVALID_WEBHOOK_URL");
  let normalized;
  try {
    normalized = normalizeHttpUrl(text, { label: "Silo webhook URL" });
    assertSafeOutboundUrl(normalized, { label: "Silo webhook URL" });
  } catch (err) {
    throw makeError(err?.message || "Invalid Silo webhook URL", 400, err?.code || "SILO_INVALID_WEBHOOK_URL");
  }
  const url = new URL(normalized);
  if (!WEBHOOK_PATH_PATTERN.test(url.pathname) || url.search || url.hash) {
    throw makeError("Silo webhook URL must target a /api/v2/webhook-sync/webhooks/<token> endpoint", 400, "SILO_INVALID_WEBHOOK_URL");
  }
  if (url.origin !== new URL(normalizeSiloBaseUrl(baseUrl)).origin) {
    throw makeError("Silo webhook URL must use the connected Silo server's origin", 400, "SILO_INVALID_WEBHOOK_URL");
  }
  return normalized;
}

/**
 * Silo's Copy button uses the address open in the browser, which is often not the address Plekt
 * connects to, and its API returns only a path. Only the webhook path is kept, so the secret is
 * always sent to the connected server and never to the pasted address.
 */
export function pastedSiloWebhookUrl(rawUrl, baseUrl) {
  const pasted = cleanText(rawUrl);
  let path = pasted;
  try {
    const url = new URL(pasted);
    if (!url.search && !url.hash) path = url.pathname;
  } catch { /* Not a full URL: a path, or text the validator refuses. */ }
  return validateSiloWebhookUrl(WEBHOOK_PATH_PATTERN.test(path) ? `${normalizeSiloBaseUrl(baseUrl)}${path}` : pasted, baseUrl);
}

function formatPublicStatus(connectionId, cfg) {
  return {
    configured: Boolean(cfg?.hasWebhookUrl),
    mode: cfg?.mode ?? null,
    webhookConnectionId: cfg?.webhookConnectionId ?? null,
    externalUserId: cfg?.externalUserId || defaultSiloExternalUserId(connectionId),
    provisionedAt: cfg?.provisionedAt ?? null,
    lastVerifiedAt: cfg?.lastVerifiedAt ?? null,
    lastError: cfg?.lastError ?? null,
  };
}

// --- Writeback configuration & provisioning ---------------------------------

export function getSiloWritebackPublicStatus(connectionId, options = {}) {
  const id = resolveConnectionId(connectionId, options);
  return id ? formatPublicStatus(id, getSiloWritebackConfig(id, { includeSecret: false, db: options.db })) : formatPublicStatus("", null);
}

export function clearSiloWriteback(connectionId, options = {}) {
  const id = resolveConnectionId(connectionId, options);
  return { ok: true, deleted: id ? deleteSiloWritebackConfig(id, { db: options.db }) : false };
}

export function saveManualSiloWriteback(connection, { webhookUrl, externalUserId } = {}, options = {}) {
  const connectionId = resolveConnectionId(connection, options);
  if (!connectionId) throw makeError("connectionId is required to save Silo writeback configuration", 400, "SILO_CONNECTION_ID_REQUIRED");
  const safeUrl = pastedSiloWebhookUrl(webhookUrl, connection?.baseUrl || connection?.url);
  const saved = saveSiloWritebackConfig({
    connectionId, mode: "manual", webhookConnectionId: null,
    externalUserId: cleanText(externalUserId) || defaultSiloExternalUserId(connectionId),
    webhookUrl: safeUrl, provisionedAt: nowIso(options), lastVerifiedAt: null, lastError: null,
  }, { db: options.db, vaultOptions: options.vaultOptions });
  return { ok: true, ...formatPublicStatus(connectionId, saved) };
}

export async function autoProvisionSiloWriteback(connection, options = {}) {
  const connectionId = resolveConnectionId(connection, options);
  if (!connectionId) throw makeError("connectionId is required to auto-provision Silo writeback", 400, "SILO_CONNECTION_ID_REQUIRED");
  const baseUrl = normalizeSiloBaseUrl(connection?.baseUrl || connection?.url || "");
  // Only use the profile's primary API key. Never fall back to a read-only
  // monitoringApiKey — secondary/restricted profile keys cleanly return 403 so
  // callers can offer manual webhook URL paste instead.
  const apiKey = cleanText(connection?.apiKey || connection?.credential || "");
  const profileId = cleanText(connection?.profileId || connection?.userId || connection?.remoteUserId || "");
  if (!apiKey || !profileId) {
    return { ok: false, code: "SILO_CONFIG_INCOMPLETE", status: 400, message: "Silo connection is missing an API key or profileId", fallbackToManual: true };
  }

  const existing = getSiloWritebackConfig(connectionId, { includeSecret: false, db: options.db });
  const externalUserId = cleanText(options.externalUserId) || existing?.externalUserId || defaultSiloExternalUserId(connectionId);
  let result;
  try {
    result = await provisionSiloWebhookSyncConnection({
      baseUrl, apiKey, profileId,
      serverName: cleanText(options.serverName || "Plekt"),
      externalUserId,
      externalUserName: cleanText(options.externalUserName || connection?.profileName || "Plekt"),
      existingWebhookConnectionId: existing?.webhookConnectionId || "",
      fetchImpl: options.fetchImpl || fetchWithTimeout, timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    if (error?.status === 403 || error?.code === "SILO_FORBIDDEN") {
      return { ok: false, code: "SILO_WEBHOOK_PROVISION_FORBIDDEN", status: 403, message: error?.message || "Silo API key cannot manage webhook-sync connections", fallbackToManual: true };
    }
    throw error;
  }

  if (!result?.ok) {
    if (existing) updateSiloWritebackStatus(connectionId, { lastError: "Silo webhook auto-provisioning failed" }, { db: options.db });
    return {
      ok: false, code: result?.code || "SILO_WEBHOOK_PROVISION_FAILED", status: result?.status || 502,
      message: result?.message || "Failed to auto-provision Silo webhook-sync connection",
      fallbackToManual: result?.code === "SILO_WEBHOOK_PROVISION_FORBIDDEN",
    };
  }

  const safeUrl = validateSiloWebhookUrl(result.webhookUrl, baseUrl);
  const ts = nowIso(options);
  const saved = saveSiloWritebackConfig({
    connectionId, mode: "auto", webhookConnectionId: result.webhookConnectionId,
    externalUserId: result.externalUserId || externalUserId, webhookUrl: safeUrl,
    provisionedAt: ts, lastVerifiedAt: ts, lastError: null,
  }, { db: options.db, vaultOptions: options.vaultOptions });
  return { ok: true, reused: Boolean(result.reused), ...formatPublicStatus(connectionId, saved) };
}

// --- Connection, library scope, and media normalization helpers --------------

function isConnectionConfigLike(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  return cleanText(obj.provider).toLowerCase() === "silo"
    || Boolean(obj.baseUrl || obj.apiKey || obj.credential || obj.writebackWebhookUrl || obj.profileId || Array.isArray(obj.monitoredLibraryIds) || obj.libraryMonitoring);
}

function normalizeBinaryAdapterArgs(arg1, arg2, options = {}) {
  return isConnectionConfigLike(arg1) && !isConnectionConfigLike(arg2)
    ? { media: arg2 || {}, connectionConfig: arg1 || {}, options: options || {} }
    : { media: arg1 || {}, connectionConfig: arg2 || {}, options: options || {} };
}

function normalizeProgressAdapterArgs(arg1, arg2, arg3, arg4, arg5) {
  const arg2IsNumeric = typeof arg2 === "number" || arg2 === null
    || (typeof arg2 === "string" && arg2.trim() !== "" && Number.isFinite(Number(arg2)));
  if (arg2IsNumeric) {
    return { media: arg1 || {}, positionMs: Number(arg2) || 0, durationMs: toFiniteNumber(arg3), connectionConfig: arg4 || {}, options: arg5 || {} };
  }
  const { media, connectionConfig, options } = normalizeBinaryAdapterArgs(arg1, arg2, arg3 || {});
  const positionMs = toFiniteNumber(media?.positionMs ?? media?.offsetMs ?? 0) ?? 0;
  const durationMs = toFiniteNumber(media?.durationMs) ?? (toFiniteNumber(media?.durationSeconds) ? Number(media.durationSeconds) * 1000 : null);
  return { media, positionMs, durationMs, connectionConfig, options };
}

function extractConnectionContext(connection = {}, options = {}) {
  const connectionId = resolveConnectionId(connection, options) || "silo";
  let selectedLibraryIds = [];
  if (Array.isArray(options?.selectedLibraryIds)) selectedLibraryIds = options.selectedLibraryIds.map(cleanText).filter(Boolean);
  else if (options?.config && connectionId && options.config?.connections?.[connectionId]) selectedLibraryIds = getProviderLibrarySelection(options.config, connectionId).selectedIds;
  else if (Array.isArray(connection?.monitoredLibraryIds) || connection?.libraryMonitoring) selectedLibraryIds = getProviderLibrarySelection(connection, "silo").selectedIds;
  else if (Array.isArray(connection?.selectedLibraryIds)) selectedLibraryIds = connection.selectedLibraryIds.map(cleanText).filter(Boolean);

  return {
    connectionId,
    baseUrl: cleanText(connection?.baseUrl || connection?.url || ""),
    apiKey: cleanText(connection?.apiKey || connection?.credential || ""),
    profileId: cleanText(connection?.profileId || connection?.userId || connection?.remoteUserId || options?.profileId || ""),
    siloServerId: cleanText(connection?.serverId || connection?.siloServerId || options?.siloServerId || "") || connectionId,
    selectedLibraryIds: [...new Set(selectedLibraryIds)],
    allowedLibraryIds: Array.isArray(connection?.allowedLibraryIds) ? [...new Set(connection.allowedLibraryIds.map(cleanText).filter(Boolean))] : [],
    libraryRestrictionsEnabled: Boolean(connection?.libraryRestrictionsEnabled),
  };
}

function resolveWritebackCredentials(ctx, connection = {}, options = {}) {
  const injectedUrl = cleanText(options?.webhookUrl || connection?.writebackWebhookUrl || "");
  if (injectedUrl) {
    return {
      webhookUrl: injectedUrl, persisted: false,
      externalUserId: cleanText(options?.externalUserId || connection?.writebackExternalUserId || "") || defaultSiloExternalUserId(ctx.connectionId),
      webhookConnectionId: cleanText(options?.webhookConnectionId || connection?.webhookConnectionId || "") || null,
    };
  }
  const stored = getSiloWritebackConfig(ctx.connectionId, { includeSecret: true, db: options.db, vaultOptions: options.vaultOptions });
  if (!stored || !cleanText(stored.webhookUrl)) return null;
  let webhookUrl;
  try { webhookUrl = validateSiloWebhookUrl(stored.webhookUrl, ctx.baseUrl); }
  catch { return null; }
  return {
    webhookUrl, persisted: true,
    externalUserId: stored.externalUserId || defaultSiloExternalUserId(ctx.connectionId),
    webhookConnectionId: stored.webhookConnectionId ?? null,
  };
}

const normalizeMediaType = (media = {}, target = null) => (
  cleanText(target?.mediaType ?? media?.mediaType ?? media?.media_type ?? media?.type).toLowerCase() === "episode" ? "episode" : "movie"
);

function normalizeMediaForLookup(media = {}) {
  const ids = media?.ids && typeof media.ids === "object" ? media.ids : {};
  const showIds = (media?.show_ids && typeof media.show_ids === "object" ? media.show_ids : null)
    || (media?.showIds && typeof media.showIds === "object" ? media.showIds : {}) || {};
  if (normalizeMediaType(media) === "movie") {
    return {
      ...media, mediaType: "movie",
      tmdbId: cleanText(media?.tmdbId ?? media?.tmdb_id ?? ids.tmdb ?? ""),
      imdbId: cleanText(media?.imdbId ?? media?.imdb_id ?? ids.imdb ?? ""),
      tvdbId: cleanText(media?.tvdbId ?? media?.tvdb_id ?? ids.tvdb ?? ""),
    };
  }
  const showTvdb = cleanText(media?.showTvdbId ?? media?.show_tvdb_id ?? media?.seriesTvdbId ?? media?.series_tvdb_id ?? showIds.tvdb ?? "");
  const showTmdb = cleanText(media?.showTmdbId ?? media?.show_tmdb_id ?? media?.seriesTmdbId ?? media?.series_tmdb_id ?? showIds.tmdb ?? "");
  const showImdb = cleanText(media?.showImdbId ?? media?.show_imdb_id ?? media?.seriesImdbId ?? media?.series_imdb_id ?? showIds.imdb ?? "");
  const hasExplicit = Boolean(showTvdb || showTmdb || showImdb);
  return {
    ...media, mediaType: "episode",
    season: toNonNegativeInt(media?.season ?? media?.seasonNumber ?? media?.season_number),
    episode: toNonNegativeInt(media?.episode ?? media?.episodeNumber ?? media?.episode_number),
    showTvdbId: hasExplicit ? showTvdb : cleanText(media?.tvdbId ?? media?.tvdb_id ?? ids.tvdb ?? ""),
    showTmdbId: hasExplicit ? showTmdb : cleanText(media?.tmdbId ?? media?.tmdb_id ?? ids.tmdb ?? ""),
    showImdbId: hasExplicit ? showImdb : cleanText(media?.imdbId ?? media?.imdb_id ?? ids.imdb ?? ""),
  };
}

function deriveMediaKey(media = {}, target = null) {
  const explicit = cleanText(media?.mediaKey || media?.media_key);
  if (explicit) return explicit;
  const ids = media?.ids && typeof media.ids === "object" ? media.ids : {};
  const showIds = (media?.show_ids && typeof media.show_ids === "object" ? media.show_ids : null)
    || (media?.showIds && typeof media.showIds === "object" ? media.showIds : {}) || {};
  const imdb = cleanText(media?.imdb_id || media?.imdbId || media?.imdb || ids.imdb || media?.showImdbId || media?.show_imdb_id || showIds.imdb || target?.providerIds?.imdb);
  const tmdb = cleanText(media?.tmdb_id || media?.tmdbId || media?.tmdb || ids.tmdb || media?.showTmdbId || media?.show_tmdb_id || showIds.tmdb || target?.providerIds?.tmdb);
  const tvdb = cleanText(media?.tvdb_id || media?.tvdbId || media?.tvdb || ids.tvdb || media?.showTvdbId || media?.show_tvdb_id || showIds.tvdb || target?.providerIds?.tvdb);
  return mediaKeyFor({
    media_type: normalizeMediaType(media, target),
    title: cleanText(media?.title || target?.title || ""),
    season: media?.season ?? media?.seasonNumber ?? media?.season_number ?? target?.seasonNumber ?? null,
    episode: media?.episode ?? media?.episodeNumber ?? media?.episode_number ?? target?.episodeNumber ?? null,
    ...(imdb ? { imdb_id: imdb } : {}), ...(tmdb ? { tmdb_id: tmdb } : {}), ...(tvdb ? { tvdb_id: tvdb } : {}),
  });
}

function extractSourceTimestamp(media = {}, fallbackMs = Date.now()) {
  for (const raw of [media?.sourceTimestamp, media?.source_timestamp, media?.watchedAt, media?.watched_at, media?.timestamp, media?.updatedAt, media?.updated_at]) {
    const ms = parseTimestampMs(raw);
    if (ms !== null) return { ms, iso: new Date(ms).toISOString() };
  }
  const safe = Number.isFinite(Number(fallbackMs)) ? Number(fallbackMs) : Date.now();
  return { ms: safe, iso: new Date(safe).toISOString() };
}

function pickFirstText(objects, keys) {
  for (const obj of objects) {
    if (!obj || typeof obj !== "object") continue;
    for (const key of keys) {
      const val = cleanText(obj[key]);
      if (val) return val;
    }
  }
  return null;
}

// --- Authoritative Silo state readback --------------------------------------

function extractPositionSecondsFromObj(obj = {}) {
  if (!obj || typeof obj !== "object") return null;
  const direct = toFiniteNumber(obj.position_seconds ?? obj.positionSeconds ?? obj.playback_position_seconds ?? obj.playbackPositionSeconds ?? obj.progress_seconds ?? obj.progressSeconds);
  if (direct !== null) return Math.max(0, direct);
  const ticks = toFiniteNumber(obj.playback_position_ticks ?? obj.playbackPositionTicks ?? obj.position_ticks ?? obj.positionTicks);
  return ticks !== null ? Math.max(0, ticks / TICKS_PER_SECOND) : null;
}

function extractDurationSecondsFromObj(obj = {}) {
  if (!obj || typeof obj !== "object") return null;
  const direct = toFiniteNumber(obj.duration_seconds ?? obj.durationSeconds);
  if (direct !== null && direct > 0) return direct;
  const ticks = toFiniteNumber(obj.runtime_ticks ?? obj.runtimeTicks);
  if (ticks !== null && ticks > 0) return ticks / TICKS_PER_SECOND;
  const mins = toFiniteNumber(obj.runtime_minutes ?? obj.runtimeMinutes ?? obj.runtime);
  return mins !== null && mins > 0 ? mins * 60 : null;
}

function matchWebhookEventForDelivery(events = [], { contentId, sourceTimestampIso = "" } = {}) {
  if (!Array.isArray(events) || !events.length) return null;
  const targetMs = parseTimestampMs(sourceTimestampIso);
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const attrs = event.attrs && typeof event.attrs === "object" ? event.attrs : {};
    const evContentId = cleanText(event.content_id ?? event.contentId ?? event.matched_content_id ?? event.item_id ?? event.itemId ?? attrs.matched_media_item_id ?? attrs.external_item_id);
    // Silo's event log keeps the delivered source time only in the body excerpt.
    const excerptTs = /"timestamp"\s*:\s*"([^"]+)"/.exec(String(event.body_excerpt || ""))?.[1];
    const evTs = parseTimestampMs(event.event_timestamp ?? event.eventTimestamp ?? event.timestamp ?? event.source_timestamp ?? excerptTs);
    if (evContentId && evContentId === contentId && evTs !== null && targetMs !== null && Math.floor(evTs / 1000) === Math.floor(targetMs / 1000)) {
      return {
        outcome: cleanText(event.outcome ?? event.status ?? event.result ?? "").toLowerCase() || null,
        detail: cleanText(event.reason ?? event.detail ?? event.message ?? event.error_message ?? event.summary ?? "") || null,
      };
    }
  }
  return null;
}

export async function readSiloAuthoritativeItemState({
  baseUrl, apiKey, profileId, contentId, libraryId = "", includeProgress = false,
  includeProgressWhenResumable = false,
  webhookConnectionId = null, includeWebhookEvents = false, sourceTimestampIso = "", verifyWatchOccurrence = false,
  fetchImpl = fetchWithTimeout, timeoutMs,
} = {}) {
  const detailRes = await fetchSiloCatalogItemDetail({ baseUrl, apiKey, profileId, contentId, fetchImpl, timeoutMs });
  if (detailRes.notFound || !detailRes.item) {
    return {
      notFound: true, contentId: cleanText(contentId), played: false, isInProgress: false,
      positionSeconds: 0, durationSeconds: 0, lastPlayedAt: null, lastPlayedAtMs: null,
      progressUpdatedAt: null, progressUpdatedAtMs: null, removedBefore: null, removedBeforeMs: null,
      stateUpdatedAt: null, stateUpdatedAtMs: null, serverDateMs: detailRes.serverDateMs ?? null,
      webhookEventOutcome: null, webhookEventDetail: null, rawItem: null,
    };
  }

  const item = detailRes.item;
  const userState = (item?.user_state && typeof item.user_state === "object") ? item.user_state
    : ((item?.userState && typeof item.userState === "object") ? item.userState : {});
  const userData = (item?.user_data && typeof item.user_data === "object") ? item.user_data
    : ((item?.userData && typeof item.userData === "object") ? item.userData : {});

  const playedFlag = userState.played ?? userData.played ?? userState.is_played ?? userData.is_played ?? userState.watched ?? userData.watched ?? item.played ?? item.is_played ?? item.watched;
  const played = playedFlag === true;
  let positionSeconds = extractPositionSecondsFromObj(userData) ?? extractPositionSecondsFromObj(userState) ?? extractPositionSecondsFromObj(item) ?? 0;
  let durationSeconds = extractDurationSecondsFromObj(userData) ?? extractDurationSecondsFromObj(userState) ?? extractDurationSecondsFromObj(item) ?? 0;
  let progressUpdatedAt = pickFirstText([userData, userState, item], ["progress_updated_at", "progressUpdatedAt"]);
  let isInProgress = positionSeconds > 0 && !played;
  let serverDateMs = detailRes.serverDateMs ?? null;

  if (includeProgress || (includeProgressWhenResumable && positionSeconds > 0 && !progressUpdatedAt)) {
    try {
      const progressRes = await fetchAllSiloProgress({
        baseUrl, apiKey, profileId, status: "in_progress", libraryId: cleanText(libraryId), limit: 200, fetchImpl, timeoutMs,
      });
      serverDateMs = progressRes.serverDateMs ?? serverDateMs;
      const match = (progressRes.items || []).find((e) => cleanText(e?.media_item_id ?? e?.content_id ?? e?.contentId ?? e?.item_id ?? e?.itemId ?? e?.id) === cleanText(contentId));
      if (match) {
        const listPos = extractPositionSecondsFromObj(match);
        const listDur = extractDurationSecondsFromObj(match);
        if (listPos !== null) positionSeconds = listPos;
        if (listDur !== null) durationSeconds = listDur;
        progressUpdatedAt = pickFirstText([match], ["progress_updated_at", "progressUpdatedAt", "updated_at", "updatedAt"]) || progressUpdatedAt;
        isInProgress = positionSeconds > 0;
      } else if (progressRes.truncated && [userData, userState, item].every((entry) => extractPositionSecondsFromObj(entry) === null)) {
        throw new Error("Silo progress readback did not reach the last page");
      } else if (extractPositionSecondsFromObj(userData) === null && extractPositionSecondsFromObj(userState) === null && extractPositionSecondsFromObj(item) === null) {
        positionSeconds = 0;
        isInProgress = false;
      }
    } catch (error) {
      if ([userData, userState, item].every((entry) => extractPositionSecondsFromObj(entry) === null)) throw error;
    }
  }

  let webhookEventOutcome = null;
  let webhookEventDetail = null;
  if (includeWebhookEvents && cleanText(webhookConnectionId)) {
    const eventsRes = await fetchSiloWebhookSyncEvents({ baseUrl, apiKey, profileId, webhookConnectionId, limit: 20, fetchImpl, timeoutMs }).catch(() => null);
    const matched = eventsRes?.ok ? matchWebhookEventForDelivery(eventsRes.events, { contentId, sourceTimestampIso }) : null;
    if (matched) { webhookEventOutcome = matched.outcome; webhookEventDetail = matched.detail; }
  }

  let lastPlayedAt = pickFirstText([userState, userData, item], ["last_played_at", "lastPlayedAt", "watched_at", "watchedAt", "played_at"]);
  let verifiedOccurrence = false;
  if (played && verifyWatchOccurrence && !lastPlayedAt) {
    const { history } = await fetchSiloProfileExport(baseUrl, apiKey, { profileId, fetchImpl, timeoutMs, retryBusy: true });
    const sourceSecond = Math.floor(parseTimestampMs(sourceTimestampIso) / 1000);
    for (const row of history) {
      if (row.item !== cleanText(contentId) || !row.completed) continue;
      const rowMs = parseTimestampMs(row.watched_at);
      if (rowMs === null) continue;
      if (row.source === "import" && Math.floor(rowMs / 1000) === sourceSecond) verifiedOccurrence = true;
      if (!lastPlayedAt || rowMs > parseTimestampMs(lastPlayedAt)) lastPlayedAt = row.watched_at;
    }
  }
  const removedBefore = pickFirstText([userState, userData, item], ["removed_before", "removedBefore", "unwatched_at"]);
  const stateUpdatedAt = pickFirstText([userState, userData, item], ["updated_at", "updatedAt", "state_updated_at", "stateUpdatedAt", "user_state_updated_at"]);

  return {
    notFound: false, contentId: cleanText(contentId), played, playedKnown: typeof playedFlag === "boolean", isInProgress, positionSeconds, durationSeconds,
    lastPlayedAt, lastPlayedAtMs: parseTimestampMs(lastPlayedAt), verifiedOccurrence,
    progressUpdatedAt, progressUpdatedAtMs: parseTimestampMs(progressUpdatedAt),
    removedBefore, removedBeforeMs: parseTimestampMs(removedBefore),
    stateUpdatedAt, stateUpdatedAtMs: parseTimestampMs(stateUpdatedAt),
    serverDateMs, webhookEventOutcome, webhookEventDetail, rawItem: item,
  };
}

function evaluateReadbackAgainstAction(readback, {
  action, sourceTimestampMs, targetPositionSeconds = 0,
  progressToleranceSeconds = READBACK_PROGRESS_TOLERANCE_SECONDS, existingObservation = null, manualFlagOnly = false,
} = {}) {
  if (readback.notFound) return { verdict: "skipped_unmatched", detail: "silo_item_not_found_on_readback" };
  const newerEq = (ms) => ms !== null && sourceTimestampMs !== null && ms >= sourceTimestampMs;
  const newerGt = (ms) => ms !== null && sourceTimestampMs !== null && ms > sourceTimestampMs;
  const eventNewer = /older|newer|stale|watermark|removed_before|superseded|skipped_newer|skipped_older/i.test(
    `${readback?.webhookEventOutcome || ""} ${readback?.webhookEventDetail || ""}`,
  );

  if (action === "watched") {
    const samePlaySecond = readback.lastPlayedAtMs !== null && sourceTimestampMs !== null
      && Math.floor(readback.lastPlayedAtMs / 1000) === Math.floor(sourceTimestampMs / 1000);
    const dateApplied = readback.verifiedOccurrence === true || samePlaySecond;
    if (readback.played && (dateApplied || (manualFlagOnly && !eventNewer))) {
      return { verdict: "confirmed", detail: "readback_played_true", dateApplied };
    }
    const obsUnwatchedNewer = Boolean(
      existingObservation && !existingObservation.played
      && ["local_unwatch", "reconcile_unwatch"].includes(cleanText(existingObservation.lastSource))
      && newerEq(parseTimestampMs(existingObservation.observedAt)),
    );
    // Silo logged the delivery as applied to this item yet keeps it unwatched:
    // a newer native unwatch's cutoff dropped the older play.
    if (!readback.played && readback.playedKnown && readback.webhookEventOutcome === "applied") {
      return { verdict: "skipped_newer", detail: "silo_kept_newer_unwatch" };
    }
    if (newerGt(readback.lastPlayedAtMs) || newerEq(readback.removedBeforeMs) || newerEq(readback.progressUpdatedAtMs) || newerEq(readback.stateUpdatedAtMs) || eventNewer || obsUnwatchedNewer) {
      return { verdict: "skipped_newer", detail: readback.webhookEventDetail || "silo_newer_local_state" };
    }
    return { verdict: "skipped_unmatched", detail: "readback_played_false_unapplied" };
  }

  if (action === "unwatched") {
    if (!readback.played && readback.playedKnown && readback.positionSeconds === 0) return { verdict: "confirmed", detail: "readback_played_false" };
    if (newerEq(readback.lastPlayedAtMs) || newerEq(readback.progressUpdatedAtMs) || newerEq(readback.stateUpdatedAtMs) || eventNewer) {
      return { verdict: "skipped_newer", detail: readback.webhookEventDetail || "silo_newer_local_play" };
    }
    if (!readback.played && readback.playedKnown && readback.positionSeconds > 0) {
      return { verdict: "skipped_unmatched", detail: "readback_progress_retained" };
    }
    return { verdict: "skipped_unmatched", detail: "readback_played_true_unapplied" };
  }

  if (!(Number(targetPositionSeconds) > 0)) {
    if (readback.positionSeconds === 0) return { verdict: "confirmed", detail: "readback_progress_cleared" };
    if (newerGt(readback.progressUpdatedAtMs) || newerGt(readback.stateUpdatedAtMs) || eventNewer) {
      return { verdict: "skipped_newer", detail: readback.webhookEventDetail || "silo_newer_local_progress" };
    }
    return { verdict: "skipped_unmatched", detail: "readback_progress_not_cleared" };
  }
  if (!readback.played && readback.positionSeconds > 0 && !newerGt(readback.progressUpdatedAtMs) && Math.abs(readback.positionSeconds - targetPositionSeconds) <= progressToleranceSeconds) {
    return { verdict: "confirmed", detail: `readback_progress_matched_${Math.round(readback.positionSeconds)}s` };
  }
  if (readback.played || newerGt(readback.progressUpdatedAtMs) || newerGt(readback.stateUpdatedAtMs) || newerEq(readback.removedBeforeMs) || eventNewer) {
    return { verdict: "skipped_newer", detail: readback.webhookEventDetail || (readback.played ? "silo_already_played" : "silo_newer_local_progress") };
  }
  return { verdict: "skipped_unmatched", detail: `readback_progress_mismatch_${Math.round(readback.positionSeconds)}s` };
}

function recordWritebackObservation({ ctx, target, mediaKey, action, verdict, readback, sourceTimestampIso, targetPositionSeconds = 0, durationSeconds = 0, ts, db }) {
  if (!ctx?.connectionId || !cleanText(target?.contentId)) return;
  const base = {
    connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId,
    contentId: target.contentId, mediaType: target.mediaType === "episode" ? "episode" : "movie",
    seriesId: target.seriesId ?? undefined, seasonNumber: target.seasonNumber ?? undefined,
    episodeNumber: target.episodeNumber ?? undefined, libraryId: target.libraryId ?? undefined,
    mediaKey, observedAt: ts, lastWritebackAt: ts,
    durationSeconds: readback.durationSeconds || durationSeconds || undefined,
  };
  if (verdict === "skipped_newer") {
    // The inbound reconciler still needs to see this provider-side change.
    return;
  }
  if (action === "watched") {
    upsertSiloStateObservation({ ...base, played: 1, positionSeconds: 0, confirmedPlayedAt: readback.lastPlayedAt || sourceTimestampIso || ts, lastSource: "writeback", lastWritebackState: "watched" }, { db });
  } else if (action === "unwatched") {
    upsertSiloStateObservation({ ...base, played: 0, positionSeconds: 0, lastSource: "writeback", lastWritebackState: "unwatched" }, { db });
  } else {
    const pos = targetPositionSeconds <= 0 ? 0 : (readback.positionSeconds ?? targetPositionSeconds);
    upsertSiloStateObservation({ ...base, played: readback.played ? 1 : 0, positionSeconds: pos, progressUpdatedAt: readback.progressUpdatedAt || sourceTimestampIso || ts, lastSource: "writeback", lastWritebackState: "progress" }, { db });
  }
}

// --- Core writeback execution + uncertain recovery ---------------------------

function parsePersistedDelivery(delivery) {
  if (!delivery?.payloadJson) return null;
  try {
    const stored = JSON.parse(delivery.payloadJson);
    return stored?.payload ? stored : { payload: stored };
  } catch { return null; }
}

function webhookBinding(creds) {
  return createHash("sha256").update(JSON.stringify([creds.webhookUrl, creds.externalUserId])).digest("hex");
}

async function withSiloItemWrite(ctx, contentId, work) {
  const key = JSON.stringify([ctx.connectionId, ctx.siloServerId, ctx.profileId, contentId]);
  const previous = activeWrites.get(key);
  const current = (previous || Promise.resolve()).catch(() => {}).then(work);
  activeWrites.set(key, current);
  try { return await current; }
  finally { if (activeWrites.get(key) === current) activeWrites.delete(key); }
}

function newerLocalState(media, action, sourceTimestampMs, options) {
  if (!media) return false;
  const local = (options.readLocalState || getPlaystateForMediaSync)(media);
  const localAt = parseTimestampMs(local?.watched_at);
  return localAt !== null && localAt > sourceTimestampMs && (action === "progress" || local.state !== action);
}

async function resolveOpenUncertainDelivery({ openUncertain, ctx, creds, target, mediaKey, incoming, options }) {
  const checkContentId = cleanText(openUncertain.contentId || target.contentId);
  const readback = await readSiloAuthoritativeItemState({
    baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: checkContentId,
    libraryId: target.libraryId, includeProgress: openUncertain.action !== "watched",
    webhookConnectionId: creds.webhookConnectionId, includeWebhookEvents: Boolean(creds.webhookConnectionId),
    sourceTimestampIso: openUncertain.sourceTimestamp,
    verifyWatchOccurrence: openUncertain.action === "watched" && parsePersistedDelivery(openUncertain)?.payload?.notification_type !== "UserDataSaved",
    fetchImpl: options.fetchImpl || fetchWithTimeout, timeoutMs: options.timeoutMs,
  });
  const existingObservation = getSiloStateObservation(
    { connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, contentId: checkContentId },
    { db: options.db },
  );
  const evalRes = evaluateReadbackAgainstAction(readback, {
    action: openUncertain.action, sourceTimestampMs: parseTimestampMs(openUncertain.sourceTimestamp),
    targetPositionSeconds: toFiniteNumber(openUncertain.positionSeconds) ?? 0,
    progressToleranceSeconds: UNCERTAIN_PROGRESS_TOLERANCE_SECONDS, existingObservation,
    manualFlagOnly: parsePersistedDelivery(openUncertain)?.payload?.notification_type === "UserDataSaved" && openUncertain.action === "watched",
  });
  const ts = nowIso(options);
  if (readback.notFound) {
    updateSiloWritebackDelivery(openUncertain.id, { status: "skipped_unmatched", readbackCheckedAt: ts, readbackDetail: evalRes.detail }, { db: options.db });
    return {
      shortCircuit: true,
      result: { platform: "silo", status: "not_found", reason: "silo_readback_not_found", itemId: checkContentId, deliveryId: openUncertain.id },
    };
  }
  const existingMs = parseTimestampMs(openUncertain.sourceTimestamp) ?? -1;
  const incomingIsNewer = Boolean(incoming && incoming.sourceTs.ms > existingMs);
  const sameAction = incoming?.action === openUncertain.action
    && (incoming.action !== "progress" || incoming.targetPositionSeconds === openUncertain.positionSeconds);

  if (evalRes.verdict === "confirmed") {
    updateSiloWritebackDelivery(openUncertain.id, { status: "confirmed", readbackCheckedAt: ts, readbackDetail: evalRes.detail, lastError: null }, { db: options.db });
    recordWritebackObservation({
      ctx, target: { ...target, contentId: checkContentId }, mediaKey, action: openUncertain.action, verdict: "confirmed",
      readback, sourceTimestampIso: openUncertain.sourceTimestamp,
      targetPositionSeconds: toFiniteNumber(openUncertain.positionSeconds) ?? 0,
      durationSeconds: toFiniteNumber(openUncertain.durationSeconds) ?? target.durationSeconds ?? 0, ts, db: options.db,
    });
    if (creds.persisted) updateSiloWritebackStatus(ctx.connectionId, { lastVerifiedAt: ts, lastError: null }, { db: options.db });
    if (!incoming || (sameAction && !incomingIsNewer)) {
      return {
        shortCircuit: true,
        result: {
          platform: "silo", status: "ok", verifiedByReadback: true, skippedDuplicateSend: true,
          ...(openUncertain.action === "watched" ? { dateApplied: evalRes.dateApplied === true } : {}),
          itemId: checkContentId, deliveryId: openUncertain.id, readback: "confirmed",
          ...(openUncertain.action === "progress" ? { positionMs: Math.round((toFiniteNumber(openUncertain.positionSeconds) ?? 0) * 1000) } : {}),
        },
      };
    }
    return { shortCircuit: false, retryDelivery: null, readback };
  }

  if (evalRes.verdict === "skipped_newer") {
    updateSiloWritebackDelivery(openUncertain.id, { status: "skipped_newer", readbackCheckedAt: ts, readbackDetail: evalRes.detail, lastError: null }, { db: options.db });
    recordWritebackObservation({ ctx, target: { ...target, contentId: checkContentId }, mediaKey, action: openUncertain.action, verdict: "skipped_newer", readback, sourceTimestampIso: openUncertain.sourceTimestamp, ts, db: options.db });
    const siloNewestMs = Math.max(readback.lastPlayedAtMs ?? -1, readback.progressUpdatedAtMs ?? -1, readback.removedBeforeMs ?? -1, readback.stateUpdatedAtMs ?? -1);
    if (!incoming || !incomingIsNewer || (siloNewestMs > 0 && incoming.sourceTs.ms <= siloNewestMs)) {
      return {
        shortCircuit: true,
        result: { platform: "silo", status: "skipped", reason: "silo_newer_local_state", verifiedByReadback: true, skippedDuplicateSend: true, itemId: checkContentId, deliveryId: openUncertain.id, readback: "skipped_newer" },
      };
    }
    return { shortCircuit: false, retryDelivery: null, readback };
  }

  // Readback proved the uncertain write was NOT applied and Silo is NOT newer.
  if (!incoming || (sameAction && incoming.sourceTs.ms === existingMs)) return { shortCircuit: false, retryDelivery: openUncertain, readback };
  if (!incomingIsNewer) {
    return { shortCircuit: true, result: { platform: "silo", status: "skipped", reason: "silo_newer_pending_write", detail: "Newer Silo writeback is pending", itemId: checkContentId } };
  }
  updateSiloWritebackDelivery(openUncertain.id, { status: "skipped_newer", readbackCheckedAt: ts, readbackDetail: evalRes.detail }, { db: options.db });
  return { shortCircuit: false, retryDelivery: null, readback };
}

async function sendAndVerifyDelivery({
  ctx, creds, target, mediaKey, action, sourceTimestampIso, sourceTimestampMs,
  targetPositionSeconds = 0, durationSeconds = 0, payload, existingDelivery = null, options = {}, media,
}) {
  const fetcher = options.fetchImpl || fetchWithTimeout;
  const before = await readSiloAuthoritativeItemState({
    baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId,
    libraryId: target.libraryId, includeProgressWhenResumable: true, fetchImpl: fetcher, timeoutMs: options.timeoutMs,
  }).catch(() => null);
  const observed = getSiloStateObservation({ connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, contentId: target.contentId }, { db: options.db });
  const observedUnwatchMs = observed && !observed.played && ["local_unwatch", "reconcile_unwatch"].includes(observed.lastSource)
    ? parseTimestampMs(observed.observedAt) : null;
  const state = before?.rawItem?.user_state || before?.rawItem?.userState || before?.rawItem?.user_data || before?.rawItem?.userData;
  const stateMs = parseTimestampMs(pickFirstText([state], ["updated_at", "updatedAt", "state_updated_at", "stateUpdatedAt"]));
  const newer = sourceTimestampMs !== null && [
    before?.lastPlayedAtMs, before?.progressUpdatedAtMs, before?.removedBeforeMs, stateMs, observedUnwatchMs,
  ].some((timestamp) => Number.isFinite(timestamp) && timestamp > sourceTimestampMs);
  if (newer) {
    const detail = "Silo has newer state before webhook delivery";
    if (existingDelivery) updateSiloWritebackDelivery(existingDelivery.id, {
      status: "skipped_newer", readbackCheckedAt: nowIso(options), readbackDetail: detail, lastError: null,
    }, { db: options.db });
    return { platform: "silo", status: "skipped", reason: "silo_newer_local_state", detail, itemId: target.contentId, readback: "skipped_newer" };
  }
  if (newerLocalState(media, action, sourceTimestampMs, options)) {
    return { platform: "silo", status: "skipped", reason: "plekt_newer_local_state", detail: "A newer Plekt state superseded this Silo writeback" };
  }
  if (creds.persisted && getSiloWritebackConfig(ctx.connectionId, { includeSecret: true, db: options.db, vaultOptions: options.vaultOptions })?.webhookUrl !== creds.webhookUrl) {
    return { platform: "silo", status: "skipped", reason: "silo_writeback_changed", detail: "Silo webhook changed during this writeback" };
  }
  const payloadJson = JSON.stringify({ payload, libraryId: target.libraryId, binding: webhookBinding(creds), media });
  const deliveryFields = {
    contentId: target.contentId, sourceTimestamp: sourceTimestampIso,
    positionSeconds: action === "progress" ? targetPositionSeconds : null,
    durationSeconds: durationSeconds || null, payloadJson, status: "pending", lastError: null,
  };
  // Persist a durable pending delivery record BEFORE sending HTTP POST.
  const delivery = existingDelivery
    ? updateSiloWritebackDelivery(existingDelivery.id, deliveryFields, { db: options.db })
    : createSiloWritebackDelivery({ ...deliveryFields, connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, mediaKey, action, attempts: 0 }, { db: options.db });

  const markUncertain = (reason, errMsg, httpStatus = null) => {
    updateSiloWritebackDelivery(delivery.id, { status: "uncertain", ...(httpStatus !== null ? { deliveryHttpStatus: httpStatus } : {}), incrementAttempts: true, lastError: errMsg }, { db: options.db });
    return { platform: "silo", status: "error", uncertain: true, retryable: true, reason, error: errMsg, deliveryId: delivery.id, itemId: target.contentId };
  };

  let postRes;
  try {
    postRes = await postSiloTimestampedWebhook({ webhookUrl: creds.webhookUrl, payload, fetchImpl: fetcher, timeoutMs: options.timeoutMs });
  } catch (error) {
    return markUncertain("lost_acknowledgement", error?.message || "Silo webhook delivery failed unexpectedly");
  }
  if (postRes.uncertain) return markUncertain("lost_acknowledgement", postRes.error || "Lost acknowledgement from Silo webhook", postRes.status || null);
  if (!postRes.ok) {
    const errMsg = `Silo webhook rejected the request (HTTP ${postRes.status || "unknown"})`;
    updateSiloWritebackDelivery(delivery.id, { status: "failed", deliveryHttpStatus: postRes.status || null, incrementAttempts: true, lastError: errMsg }, { db: options.db });
    if (creds.persisted) updateSiloWritebackStatus(ctx.connectionId, { lastError: errMsg }, { db: options.db });
    return { platform: "silo", status: "error", uncertain: false, retryable: false, reason: postRes.problemType || "webhook_rejected", error: errMsg, httpStatus: postRes.status || null, deliveryId: delivery.id, itemId: target.contentId };
  }

  // HTTP 204/2xx: ALWAYS run canonical post-204 readback via profile key.
  const httpStatus = postRes.status || 204;
  let readback;
  try {
    readback = await readSiloAuthoritativeItemState({
      baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId,
      libraryId: target.libraryId, includeProgress: action !== "watched",
      webhookConnectionId: creds.webhookConnectionId, includeWebhookEvents: Boolean(creds.webhookConnectionId),
      sourceTimestampIso, verifyWatchOccurrence: action === "watched" && payload.notification_type !== "UserDataSaved",
      fetchImpl: fetcher, timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    return markUncertain("readback_failed", error?.message || "Failed to read back Silo state after webhook 204", httpStatus);
  }

  const existingObservation = getSiloStateObservation({ connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, contentId: target.contentId }, { db: options.db });
  const tolerance = Number.isFinite(Number(options.readbackToleranceSeconds)) ? Math.max(0, Number(options.readbackToleranceSeconds)) : READBACK_PROGRESS_TOLERANCE_SECONDS;
  let evalRes = evaluateReadbackAgainstAction(readback, { action, sourceTimestampMs, targetPositionSeconds, progressToleranceSeconds: tolerance, existingObservation, manualFlagOnly: payload.notification_type === "UserDataSaved" && action === "watched" });
  if (action === "watched" && evalRes.verdict === "skipped_unmatched" && before?.played === true && readback.playedKnown && !readback.played) {
    // Watched before the send and unwatched after it: a native unwatch landed in flight.
    evalRes = { verdict: "skipped_newer", detail: "silo_unwatched_during_delivery" };
  }
  let nativeFallbackDetail = "";
  let usedNativeFallback = false;
  if (evalRes.verdict === "skipped_unmatched" && !readback.notFound) {
    const fallback = await attemptNativeSiloWriteback({
      ctx, target, action, readback, sourceTimestampIso, sourceTimestampMs,
      targetPositionSeconds, durationSeconds, existingObservation, tolerance,
      fetchImpl: fetcher, options,
    });
    if (fallback.attempted) {
      usedNativeFallback = fallback.applied;
      nativeFallbackDetail = fallback.detail || "";
      readback = fallback.readback || readback;
      evalRes = fallback.evalRes || evalRes;
    }
  }
  const ts = nowIso(options);
  updateSiloWritebackDelivery(delivery.id, { status: evalRes.verdict, deliveryHttpStatus: httpStatus, readbackCheckedAt: ts, readbackDetail: evalRes.detail, incrementAttempts: true, lastError: null }, { db: options.db });

  if (evalRes.verdict === "confirmed" || evalRes.verdict === "skipped_newer") {
    recordWritebackObservation({ ctx, target, mediaKey, action, verdict: evalRes.verdict, readback, sourceTimestampIso, targetPositionSeconds, durationSeconds, ts, db: options.db });
    if (creds.persisted) updateSiloWritebackStatus(ctx.connectionId, { lastVerifiedAt: ts, lastError: null }, { db: options.db });
    if (evalRes.verdict === "confirmed") {
      return {
        platform: "silo", status: "ok", itemId: target.contentId, deliveryId: delivery.id, readback: "confirmed", httpStatus,
        ...(action === "watched" ? { dateApplied: evalRes.dateApplied === true } : {}),
        ...(usedNativeFallback ? { via: "rest_api" } : {}),
        ...(action === "progress" ? { positionMs: Math.round(Math.max(0, targetPositionSeconds) * 1000) } : {}),
      };
    }
    return { platform: "silo", status: "skipped", reason: "silo_newer_local_state", detail: "Silo preserved newer local state on readback", itemId: target.contentId, deliveryId: delivery.id, readback: "skipped_newer", httpStatus };
  }
  return {
    platform: "silo", status: "not_found", reason: readback.notFound ? "silo_readback_not_found" : "silo_readback_unapplied",
    detail: nativeFallbackDetail || "Silo returned 204 but canonical readback did not reflect the change", itemId: target.contentId, deliveryId: delivery.id, readback: "skipped_unmatched", httpStatus,
  };
}

async function attemptNativeSiloWriteback({
  ctx, target, action, readback, sourceTimestampIso, sourceTimestampMs,
  targetPositionSeconds = 0, durationSeconds = 0, existingObservation = null,
  tolerance = READBACK_PROGRESS_TOLERANCE_SECONDS, fetchImpl, options = {},
}) {
  const lane = options.lane || "sync";
  const timeoutMs = options.timeoutMs;
  const contentId = target.contentId;
  let nativeRes = null;

  if (action === "watched" && (!readback.played || readback.positionSeconds > 0)) {
    nativeRes = await markSiloItemWatched({
      baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId, fetchImpl, timeoutMs, lane,
    }).catch((error) => ({ ok: false, applied: false, forbidden: Number(error?.status || 0) === 403, error: error?.message || "Native watched writeback failed" }));
  } else if (action === "unwatched") {
    if (readback.played) {
      nativeRes = await unmarkSiloItemWatched({
        baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId, fetchImpl, timeoutMs, lane,
      }).catch((error) => ({ ok: false, applied: false, forbidden: Number(error?.status || 0) === 403, error: error?.message || "Native unwatched writeback failed" }));
    } else if (readback.playedKnown && readback.positionSeconds > 0) {
      // Silo UserDataSaved(TogglePlayed, played: false) resets played state but keeps
      // any in-progress position; clear the resume position explicitly when permitted.
      const clearRes = await clearSiloResumePosition({
        baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId,
        fetchImpl, timeoutMs, lane: options.lane || "interactive",
      }).catch((error) => ({ ok: false, cleared: false, forbidden: Number(error?.status || 0) === 403, error: error?.message || "Failed to clear Silo resume position" }));
      nativeRes = { ...clearRes, applied: Boolean(clearRes?.cleared) };
    }
  } else if (action === "progress" && targetPositionSeconds > 0) {
    nativeRes = await syncSiloProgressItem({
      baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId,
      positionSeconds: targetPositionSeconds, durationSeconds, updatedAt: sourceTimestampIso,
      forceOverwrite: true, fetchImpl, timeoutMs, lane,
    }).catch((error) => ({ ok: false, applied: false, forbidden: Number(error?.status || 0) === 403, error: error?.message || "Native progress sync failed" }));
  }

  if (!nativeRes) return { attempted: false, applied: false };
  if (!nativeRes.applied) {
    return {
      attempted: true,
      applied: false,
      detail: nativeRes.forbidden
        ? "Silo returned 204 and direct Silo API fallback returned 403 Forbidden (check External User ID mapping or API key permissions)"
        : (nativeRes.error || ""),
    };
  }

  const nextReadback = await readSiloAuthoritativeItemState({
    baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId,
    libraryId: target.libraryId, includeProgress: action !== "watched",
    webhookConnectionId: null, includeWebhookEvents: false,
    sourceTimestampIso, verifyWatchOccurrence: false,
    fetchImpl, timeoutMs,
  }).catch(() => readback);
  let nextEvalRes = evaluateReadbackAgainstAction(nextReadback, {
    action, sourceTimestampMs, targetPositionSeconds, progressToleranceSeconds: tolerance,
    existingObservation, manualFlagOnly: action === "watched",
  });
  if (
    action === "progress"
    && nextEvalRes.verdict !== "confirmed"
    && !nextReadback.notFound
    && !nextReadback.played
    && nextReadback.positionSeconds > 0
    && Math.abs(nextReadback.positionSeconds - targetPositionSeconds) <= tolerance
  ) {
    nextEvalRes = { verdict: "confirmed", detail: `readback_progress_matched_${Math.round(nextReadback.positionSeconds)}s` };
  }
  return { attempted: true, applied: nextEvalRes.verdict === "confirmed", readback: nextReadback, evalRes: nextEvalRes };
}

async function executeSiloWriteback({ action, media = {}, positionMs = 0, durationMs = null, connectionConfig = {}, options = {} }) {
  const ctx = extractConnectionContext(connectionConfig, options);
  if (options.config && !canReceiveState(options.config, options.config.connections?.[ctx.connectionId] ? ctx.connectionId : "silo", action)) {
    return { platform: "silo", status: "skipped", reason: "silo_role_disallows_writeback", detail: "Silo connection cannot receive this state" };
  }
  const creds = resolveWritebackCredentials(ctx, connectionConfig, options);
  if (!creds) return { platform: "silo", status: "skipped", reason: "silo_writeback_not_configured", detail: "Silo writeback webhook is not configured for this connection" };
  if (!ctx.baseUrl || !ctx.apiKey || !ctx.profileId) return { platform: "silo", status: "error", uncertain: false, retryable: false, reason: "silo_config_incomplete", error: "Missing Silo baseUrl, apiKey, or profileId" };
  if (!ctx.selectedLibraryIds.length || (ctx.libraryRestrictionsEnabled && !ctx.allowedLibraryIds.length)) {
    return { platform: "silo", status: "not_found", reason: "not_in_selected_libraries", detail: "No matching monitored Silo libraries are accessible for this profile" };
  }

  const baseFetcher = options.fetchImpl || fetchWithTimeout;
  let capturedServerDateMs = null;
  const dateTrackingFetch = async (...args) => {
    const res = await baseFetcher(...args);
    const parsedDate = Date.parse(res?.headers?.get?.("date") || "");
    if (Number.isFinite(parsedDate)) capturedServerDateMs = parsedDate;
    return res;
  };

  const resolver = typeof options.resolveTarget === "function" ? options.resolveTarget : resolveSiloCatalogTarget;
  let refused = "";
  const target = await resolver({
    baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId,
    allowedLibraryIds: ctx.allowedLibraryIds, selectedLibraryIds: ctx.selectedLibraryIds,
    media: normalizeMediaForLookup(media), fetchImpl: dateTrackingFetch,
    timeoutMs: options.timeoutMs, catalogCache: options.catalogCache || null, fetchDetail: true,
    onRefused: (reason) => { refused = reason; },
  });
  if (!target || !cleanText(target.contentId)) {
    if (refused) return { platform: "silo", status: "not_found", reason: "unclear_target", detail: refused };
    return { platform: "silo", status: "not_found", reason: "not_in_selected_libraries", detail: "No matching item found in selected and allowed Silo libraries" };
  }
  if (!ctx.selectedLibraryIds.includes(target.libraryId) || (ctx.allowedLibraryIds.length && !ctx.allowedLibraryIds.includes(target.libraryId))) {
    return { platform: "silo", status: "not_found", reason: "not_in_selected_libraries" };
  }

  // Silo's webhook matcher ignores SeriesProviderIds for episodes; when an episode lacks
  // episode-level provider IDs, route directly through authenticated Silo REST writeback.
  const ids = target.providerIds || {};
  const missingWebhookProviderIds = target.mediaType === "episode"
    && (!target.hasWebhookProviderIds || !(ids.tvdb || ids.tmdb || ids.imdb));

  const mediaKey = deriveMediaKey(media, target);
  const effectiveNowMs = toFiniteNumber(target.serverDateMs) ?? capturedServerDateMs ?? toFiniteNumber(options.nowMs) ?? Date.now();
  const sourceTs = extractSourceTimestamp(media, effectiveNowMs);
  const targetPositionSeconds = action === "progress" ? Math.max(0, (Number(positionMs) || 0) / 1000) : 0;
  const effectiveDurationSeconds = (toFiniteNumber(durationMs) && Number(durationMs) > 0)
    ? Number(durationMs) / 1000 : (toFiniteNumber(target.durationSeconds) && Number(target.durationSeconds) > 0 ? Number(target.durationSeconds) : 0);
  const toleranceMs = Number.isFinite(Number(options.maxFutureSkewMs)) ? Math.max(0, Number(options.maxFutureSkewMs)) : FUTURE_CLOCK_SKEW_TOLERANCE_MS;

  const buildPayloadFor = (tsIso) => buildSiloWebhookPayload({
    action, media, siloTarget: target, externalUserId: creds.externalUserId,
    externalUserName: cleanText(options.externalUserName || connectionConfig?.profileName || "Plekt"),
    sourceTimestamp: tsIso, positionSeconds: targetPositionSeconds, durationSeconds: effectiveDurationSeconds,
    manualFlagOnly: Boolean(options.manualFlagOnly ?? media?.playedFlagOnly), mode: options.mode || "",
  });

  const canonicalMedia = { title: media.title, type: normalizeMediaType(media, target), season: media.season, episode: media.episode, ids: media.ids };
  return withSiloItemWrite(ctx, target.contentId, async () => {
    if (creds.persisted && getSiloWritebackConfig(ctx.connectionId, { includeSecret: true, db: options.db, vaultOptions: options.vaultOptions })?.webhookUrl !== creds.webhookUrl) {
      return { platform: "silo", status: "skipped", reason: "silo_writeback_changed", detail: "Silo webhook changed during this writeback" };
    }
    if (newerLocalState(canonicalMedia, action, sourceTs.ms, options)) {
      return { platform: "silo", status: "skipped", reason: "plekt_newer_local_state", detail: "A newer Plekt state superseded this Silo writeback" };
    }
  // Clock-skew / future-dated event guard: never send future timestamps to Silo.
  if (sourceTs.ms > effectiveNowMs + toleranceMs) {
    const delivery = createSiloWritebackDelivery({
      connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId,
      mediaKey, contentId: target.contentId, action, sourceTimestamp: sourceTs.iso,
      positionSeconds: action === "progress" ? targetPositionSeconds : null,
      durationSeconds: effectiveDurationSeconds || null,
      payloadJson: JSON.stringify({ payload: buildPayloadFor(sourceTs.iso), libraryId: target.libraryId, binding: webhookBinding(creds), media: canonicalMedia }),
      status: "deferred_future_clock", attempts: 0, lastError: null,
    }, { db: options.db });
    return {
      platform: "silo", status: "deferred", deferred: true, reason: "future_source_timestamp",
      detail: `Deferred Silo writeback because source timestamp (${sourceTs.iso}) is ahead of Silo clock`,
      deliveryId: delivery.id, itemId: target.contentId,
    };
  }

  // Lost-acknowledgement / uncertain recovery BEFORE any new HTTP POST.
  let retryDelivery = null;
  const openUncertain = findOpenUncertainSiloDelivery({ connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, contentId: target.contentId }, { db: options.db });
  if (openUncertain) {
    const prior = parsePersistedDelivery(openUncertain);
    if (prior?.binding && prior.binding !== webhookBinding(creds)) {
      updateSiloWritebackDelivery(openUncertain.id, { status: "failed", lastError: "Silo webhook binding changed" }, { db: options.db });
    } else {
      const recovery = await resolveOpenUncertainDelivery({ openUncertain, ctx, creds, target, mediaKey, incoming: { action, sourceTs, targetPositionSeconds }, options });
      if (recovery.shortCircuit) return recovery.result;
      retryDelivery = prior?.binding ? recovery.retryDelivery : null;
      if (!retryDelivery && recovery.retryDelivery) updateSiloWritebackDelivery(openUncertain.id, { status: "failed", lastError: "Missing Silo webhook binding for retry" }, { db: options.db });
    }
  }

  const effectiveSourceIso = retryDelivery ? retryDelivery.sourceTimestamp : sourceTs.iso;
  if (action === "progress" && targetPositionSeconds <= 0) {
    const clearRes = await clearSiloResumePosition({
      baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId,
      fetchImpl: dateTrackingFetch, timeoutMs: options.timeoutMs, lane: options.lane || "interactive",
    }).catch(() => ({ ok: false, cleared: false, forbidden: true }));
    if (clearRes?.cleared) {
      const readback = await readSiloAuthoritativeItemState({
        baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId,
        libraryId: target.libraryId, includeProgress: true,
        webhookConnectionId: creds.webhookConnectionId, includeWebhookEvents: false,
        sourceTimestampIso: effectiveSourceIso, verifyWatchOccurrence: false,
        fetchImpl: dateTrackingFetch, timeoutMs: options.timeoutMs,
      }).catch(() => ({ notFound: false, played: false, playedKnown: true, positionSeconds: 0 }));
      const evalRes = evaluateReadbackAgainstAction(readback, {
        action: "progress", sourceTimestampMs: sourceTs.ms, targetPositionSeconds: 0,
        progressToleranceSeconds: READBACK_PROGRESS_TOLERANCE_SECONDS,
      });
      const ts = nowIso(options);
      if (evalRes.verdict === "confirmed" || evalRes.verdict === "skipped_newer") {
        recordWritebackObservation({ ctx, target, mediaKey, action: "progress", verdict: evalRes.verdict, readback, sourceTimestampIso: effectiveSourceIso, targetPositionSeconds: 0, durationSeconds: effectiveDurationSeconds, ts, db: options.db });
        if (creds.persisted) updateSiloWritebackStatus(ctx.connectionId, { lastVerifiedAt: ts, lastError: null }, { db: options.db });
        if (evalRes.verdict === "confirmed") {
          return { platform: "silo", status: "ok", itemId: target.contentId, positionMs: 0, readback: "confirmed", httpStatus: clearRes.status || 204 };
        }
        return { platform: "silo", status: "skipped", reason: "silo_newer_local_state", detail: "Silo preserved newer local state on readback", itemId: target.contentId, readback: "skipped_newer" };
      }
      return { platform: "silo", status: "not_found", reason: "silo_readback_unapplied", detail: "Silo resume position was not cleared on readback", itemId: target.contentId, readback: "skipped_unmatched" };
    }
  }
  if (missingWebhookProviderIds) {
    let readback = await readSiloAuthoritativeItemState({
      baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId,
      libraryId: target.libraryId, includeProgress: action !== "watched",
      webhookConnectionId: null, includeWebhookEvents: false,
      sourceTimestampIso: effectiveSourceIso, verifyWatchOccurrence: false,
      fetchImpl: dateTrackingFetch, timeoutMs: options.timeoutMs,
    });
    const existingObservation = getSiloStateObservation({ connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, contentId: target.contentId }, { db: options.db });
    const tolerance = Number.isFinite(Number(options.readbackToleranceSeconds)) ? Math.max(0, Number(options.readbackToleranceSeconds)) : READBACK_PROGRESS_TOLERANCE_SECONDS;
    let evalRes = evaluateReadbackAgainstAction(readback, {
      action, sourceTimestampMs: sourceTs.ms, targetPositionSeconds,
      progressToleranceSeconds: tolerance, existingObservation, manualFlagOnly: action === "watched",
    });
    if (evalRes.verdict === "skipped_unmatched" && !readback.notFound) {
      const fallback = await attemptNativeSiloWriteback({
        ctx, target, action, readback, sourceTimestampIso: effectiveSourceIso,
        sourceTimestampMs: sourceTs.ms, targetPositionSeconds, durationSeconds: effectiveDurationSeconds,
        existingObservation, tolerance, fetchImpl: dateTrackingFetch, options,
      });
      if (fallback.readback) readback = fallback.readback;
      if (fallback.evalRes) evalRes = fallback.evalRes;
    }
    const ts = nowIso(options);
    if (evalRes.verdict === "confirmed" || evalRes.verdict === "skipped_newer") {
      recordWritebackObservation({ ctx, target, mediaKey, action, verdict: evalRes.verdict, readback, sourceTimestampIso: effectiveSourceIso, targetPositionSeconds, durationSeconds: effectiveDurationSeconds, ts, db: options.db });
      if (creds.persisted) updateSiloWritebackStatus(ctx.connectionId, { lastVerifiedAt: ts, lastError: null }, { db: options.db });
      if (evalRes.verdict === "confirmed") {
        return {
          platform: "silo", status: "ok", via: "rest_api", itemId: target.contentId, readback: "confirmed",
          ...(action === "watched" ? { dateApplied: evalRes.dateApplied === true } : {}),
          ...(action === "progress" ? { positionMs: Math.round(Math.max(0, targetPositionSeconds) * 1000) } : {}),
        };
      }
      return { platform: "silo", status: "skipped", reason: "silo_newer_local_state", detail: "Silo preserved newer local state on readback", itemId: target.contentId, readback: "skipped_newer" };
    }
    return { platform: "silo", status: "not_found", reason: "silo_episode_missing_provider_ids", detail: "Silo episode has no episode-level provider IDs required for webhook writeback", itemId: target.contentId };
  }
  const payload = parsePersistedDelivery(retryDelivery)?.payload || buildPayloadFor(effectiveSourceIso);
  return sendAndVerifyDelivery({
    ctx, creds, target, mediaKey, action,
    sourceTimestampIso: effectiveSourceIso, sourceTimestampMs: parseTimestampMs(effectiveSourceIso) ?? sourceTs.ms,
    targetPositionSeconds, durationSeconds: effectiveDurationSeconds, payload, existingDelivery: retryDelivery, options, media: canonicalMedia,
  });
  });
}

// --- Public adapter functions matching syncOrchestrator.js -------------------

export async function markSiloPlayed(arg1, arg2, options = {}) {
  const { media, connectionConfig, options: opts } = normalizeBinaryAdapterArgs(arg1, arg2, options);
  if (isRestoredOnly(media)) return heldSend("silo");
  return executeSiloWriteback({ action: "watched", media, connectionConfig, options: opts });
}

export async function markSiloUnplayed(arg1, arg2, options = {}) {
  const { media, connectionConfig, options: opts } = normalizeBinaryAdapterArgs(arg1, arg2, options);
  return executeSiloWriteback({ action: "unwatched", media, connectionConfig, options: opts });
}

export async function setSiloProgress(arg1, arg2, arg3, arg4, arg5) {
  const { media, positionMs, durationMs, connectionConfig, options } = normalizeProgressAdapterArgs(arg1, arg2, arg3, arg4, arg5);
  return executeSiloWriteback({ action: "progress", media, positionMs, durationMs, connectionConfig, options });
}

export async function clearSiloProgressForConnection(media = {}, connectionConfig = {}, options = {}) {
  const ctx = extractConnectionContext(connectionConfig, options);
  if (options.config) {
    const roleKey = options.config.connections?.[ctx.connectionId] ? ctx.connectionId : "silo";
    if (!canReceiveState(options.config, roleKey, "progress") && !canReceiveState(options.config, roleKey, "unwatched")) {
      return { platform: "silo", status: "skipped", reason: "silo_role_disallows_writeback" };
    }
  }
  if (!ctx.baseUrl || !ctx.apiKey || !ctx.profileId) return { platform: "silo", status: "skipped", reason: "silo_config_incomplete" };
  if (!ctx.selectedLibraryIds.length || (ctx.libraryRestrictionsEnabled && !ctx.allowedLibraryIds.length)) {
    return { platform: "silo", status: "not_found", reason: "not_in_selected_libraries" };
  }
  const baseFetcher = options.fetchImpl || fetchWithTimeout;
  const resolver = typeof options.resolveTarget === "function" ? options.resolveTarget : resolveSiloCatalogTarget;
  let refused = "";
  const target = await resolver({
    baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId,
    allowedLibraryIds: ctx.allowedLibraryIds, selectedLibraryIds: ctx.selectedLibraryIds,
    media: normalizeMediaForLookup(media), fetchImpl: baseFetcher, timeoutMs: options.timeoutMs, fetchDetail: false,
    onRefused: (reason) => { refused = reason; },
  });
  if (!target || !cleanText(target.contentId)) {
    return { platform: "silo", status: "not_found", reason: refused ? "unclear_target" : "not_in_selected_libraries", ...(refused ? { detail: refused } : {}) };
  }
  const clearRes = await clearSiloResumePosition({
    baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId,
    fetchImpl: baseFetcher, timeoutMs: options.timeoutMs, lane: options.lane || "interactive",
  });
  if (clearRes.cleared) {
    const mediaKey = deriveMediaKey(media, target);
    const ts = nowIso(options);
    upsertSiloStateObservation({
      connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId,
      contentId: target.contentId, mediaType: target.mediaType || "movie", seriesId: target.seriesId || null,
      seasonNumber: target.seasonNumber ?? null, episodeNumber: target.episodeNumber ?? null,
      libraryId: target.libraryId || null, mediaKey, played: 0, positionSeconds: 0,
      progressUpdatedAt: null, observedAt: ts, lastSource: "writeback", lastWritebackState: "progress",
    }, { db: options.db });
    return { platform: "silo", status: "ok", itemId: target.contentId, positionMs: 0, cleared: true };
  }
  if (clearRes.forbidden) {
    return setSiloProgress(media, 0, null, connectionConfig, options);
  }
  return { platform: "silo", status: "error", itemId: target.contentId, detail: clearRes.error || "Failed to clear Silo progress" };
}

// --- Deferred & uncertain delivery reconciliation helper ---------------------

function resolveSiloConnectionsFromConfig(config) {
  if (!config) return [];
  if (Array.isArray(config)) return config.filter((e) => e && typeof e === "object");
  if (typeof config !== "object") return [];
  if ((config.baseUrl || config.apiKey || config.credential) && !config.connections) return [config];
  const effective = listEffectiveServerConnections(config, { includeDisabled: false }).filter((c) => c.provider === "silo");
  if (effective.length) return effective;
  if (config.connections && typeof config.connections === "object") {
    return Object.entries(config.connections)
      .filter(([, e]) => e && typeof e === "object" && !e.disabled && cleanText(e.provider).toLowerCase() === "silo")
      .map(([id, e]) => ({ ...e, connectionId: cleanText(e.connectionId || e.id || id) }));
  }
  return [];
}

function targetFromPersistedDelivery(delivery, { payload, libraryId } = {}) {
  const item = payload?.item || {};
  return {
    contentId: cleanText(delivery.contentId || item.id),
    mediaType: cleanText(item.type).toLowerCase() === "episode" ? "episode" : "movie",
    libraryId: cleanText(libraryId), seriesId: null,
    seasonNumber: toNonNegativeInt(item.season_number), episodeNumber: toNonNegativeInt(item.episode_number),
    durationSeconds: toFiniteNumber(delivery.durationSeconds) ?? 0,
    providerIds: item.provider_ids || {},
    hasWebhookProviderIds: Boolean(item.provider_ids && Object.keys(item.provider_ids).length),
  };
}

export async function flushDeferredSiloWritebacks(config, options = {}) {
  const connections = resolveSiloConnectionsFromConfig(config);
  const limit = Math.max(1, Math.min(200, Math.trunc(Number(options.limit) || 50)));
  const toleranceMs = Number.isFinite(Number(options.maxFutureSkewMs)) ? Math.max(0, Number(options.maxFutureSkewMs)) : FUTURE_CLOCK_SKEW_TOLERANCE_MS;
  const fallbackNowMs = toFiniteNumber(options.nowMs) ?? Date.now();
  const summary = {
    connectionsProcessed: 0, uncertainChecked: 0, uncertainConfirmed: 0, uncertainRetried: 0,
    uncertainSkippedNewer: 0, uncertainRemaining: 0, deferredChecked: 0, deferredReplayed: 0,
    deferredConfirmed: 0, deferredStillFuture: 0, failed: 0, results: [],
  };

  for (const conn of connections) {
    const ctx = extractConnectionContext(conn, { ...options, config });
    const creds = resolveWritebackCredentials(ctx, conn, options);
    if (!creds || !ctx.baseUrl || !ctx.apiKey || !ctx.profileId) continue;
    summary.connectionsProcessed += 1;
    const scope = { connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, limit };
    const pushRes = (deliveryId, kind, status, outcome, extra = {}) => summary.results.push({ connectionId: ctx.connectionId, deliveryId, kind, status, outcome, ...extra });
    const failRow = (delivery, kind, lastError, outcome = "failed") => {
      updateSiloWritebackDelivery(delivery.id, { status: "failed", lastError }, { db: options.db });
      summary.failed += 1;
      pushRes(delivery.id, kind, "error", outcome);
    };
    const replayRow = (delivery, target, stored, tsMs) => sendAndVerifyDelivery({
      ctx, creds, target, mediaKey: delivery.mediaKey, action: delivery.action,
      sourceTimestampIso: delivery.sourceTimestamp, sourceTimestampMs: tsMs,
      targetPositionSeconds: toFiniteNumber(delivery.positionSeconds) ?? 0,
      durationSeconds: toFiniteNumber(delivery.durationSeconds) ?? 0, payload: stored.payload,
      media: stored.media, existingDelivery: delivery, options,
    });
    const pending = listUncertainSiloDeliveries(scope, { db: options.db });
    const deferred = listDeferredFutureSiloDeliveries(scope, { db: options.db });
    if (!pending.length && !deferred.length) continue;
    let accessible;
    try {
      const libraries = await fetchSiloUserLibraries(ctx.baseUrl, ctx.apiKey, {
        profileId: ctx.profileId, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
      });
      accessible = new Set(libraries.map((library) => library.id));
    } catch {
      continue;
    }
    const stillEligible = (delivery, stored, target, kind) => {
      const role = config.connections?.[ctx.connectionId] ? ctx.connectionId : "silo";
      const currentBinding = creds.persisted
        ? getSiloWritebackConfig(ctx.connectionId, { includeSecret: true, db: options.db, vaultOptions: options.vaultOptions })
        : creds;
      const eligible = stored?.payload && stored.binding === webhookBinding(creds)
        && currentBinding && stored.binding === webhookBinding(currentBinding)
        && ctx.selectedLibraryIds.includes(target.libraryId) && accessible.has(target.libraryId)
        && (!ctx.libraryRestrictionsEnabled || ctx.allowedLibraryIds.includes(target.libraryId))
        && canReceiveState(config, role, delivery.action)
        && (delivery.action === "progress" || watchedPlayedSyncEnabled())
        && !newerLocalState(stored.media, delivery.action, parseTimestampMs(delivery.sourceTimestamp), options);
      if (!eligible) failRow(delivery, kind, "Silo delivery was superseded or its connection, role or library scope changed", "scope_changed");
      return eligible;
    };

    // 1. Reconcile open uncertain deliveries (re-read Silo FIRST).
    for (const delivery of pending) {
      summary.uncertainChecked += 1;
      const stored = parsePersistedDelivery(delivery);
      const target = targetFromPersistedDelivery(delivery, stored || {});
      if (!target.contentId) { failRow(delivery, "uncertain", "Missing contentId on uncertain delivery"); continue; }
      await withSiloItemWrite(ctx, target.contentId, async () => {
        const current = findOpenUncertainSiloDelivery({ ...scope, contentId: target.contentId }, { db: options.db });
        if (current?.id !== delivery.id || !stillEligible(delivery, stored, target, "uncertain")) return;
        let recovery;
        try {
          recovery = await resolveOpenUncertainDelivery({ openUncertain: delivery, ctx, creds, target, mediaKey: delivery.mediaKey, incoming: null, options });
        } catch (error) {
          summary.uncertainRemaining += 1;
          pushRes(delivery.id, "uncertain", "error", "readback_error", { error: error?.message || String(error) });
          return;
        }
        if (recovery.shortCircuit) {
          if (recovery.result.status === "ok") summary.uncertainConfirmed += 1;
          else if (recovery.result.reason === "silo_newer_local_state") summary.uncertainSkippedNewer += 1;
          pushRes(delivery.id, "uncertain", recovery.result.status, recovery.result.readback || recovery.result.reason);
          return;
        }
        if (!stillEligible(delivery, stored, target, "uncertain")) return;
        summary.uncertainRetried += 1;
        const res = await replayRow(delivery, target, stored, parseTimestampMs(delivery.sourceTimestamp));
        if (res.status === "ok") summary.uncertainConfirmed += 1;
        else if (res.reason === "silo_newer_local_state") summary.uncertainSkippedNewer += 1;
        else if (res.uncertain) summary.uncertainRemaining += 1;
        else if (res.status === "error") summary.failed += 1;
        pushRes(delivery.id, "uncertain", res.status, res.readback || res.reason);
      });
    }

    // 2. Replay deferred_future_clock deliveries whose sourceTimestamp is now due.
    for (const delivery of deferred) {
      summary.deferredChecked += 1;
      const tsMs = parseTimestampMs(delivery.sourceTimestamp);
      const stored = parsePersistedDelivery(delivery);
      const target = targetFromPersistedDelivery(delivery, stored || {});
      if (tsMs === null || !target.contentId || !stored?.payload) { failRow(delivery, "deferred_future_clock", "Invalid sourceTimestamp, contentId, or payloadJson on deferred delivery"); continue; }
      if (!stillEligible(delivery, stored, target, "deferred_future_clock")) continue;
      if (tsMs > fallbackNowMs + toleranceMs) { summary.deferredStillFuture += 1; continue; }

      let serverNowMs = fallbackNowMs;
      try {
        const probe = await fetchSiloCatalogItemDetail({ baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, profileId: ctx.profileId, contentId: target.contentId, fetchImpl: options.fetchImpl || fetchWithTimeout, timeoutMs: options.timeoutMs });
        if (probe.notFound) { failRow(delivery, "deferred_future_clock", "Silo item is no longer accessible"); continue; }
        if (probe?.serverDateMs) serverNowMs = probe.serverDateMs;
      } catch { summary.deferredStillFuture += 1; continue; }
      if (tsMs > serverNowMs + toleranceMs) { summary.deferredStillFuture += 1; continue; }
      if (findOpenUncertainSiloDelivery({ connectionId: ctx.connectionId, siloServerId: ctx.siloServerId, profileId: ctx.profileId, mediaKey: delivery.mediaKey }, { db: options.db })) {
        summary.uncertainRemaining += 1;
        continue;
      }

      summary.deferredReplayed += 1;
      const res = await withSiloItemWrite(ctx, target.contentId, async () => {
        if (!stillEligible(delivery, stored, target, "deferred_future_clock")) return null;
        return replayRow(delivery, target, stored, tsMs);
      });
      if (!res) continue;
      if (res.status === "ok") summary.deferredConfirmed += 1;
      else if (res.uncertain) summary.uncertainRemaining += 1;
      else if (res.status === "error") summary.failed += 1;
      pushRes(delivery.id, "deferred_future_clock", res.status, res.readback || res.reason);
    }
  }
  return summary;
}
