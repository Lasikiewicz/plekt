import { loadLiveTrackingCache as loadLiveTrackingCacheFromDb } from "./liveTrackingCache.js";
import { fetchWithTimeout } from "./outbound.js";
import { shouldLogRepeated } from "./logVerbose.js";
import { jellyfinAuthHeaders, jellyfinCredential } from "./jellyfinAuth.js";
import { fetchPlexWithRefresh } from "./plexFetch.js";
import { resolvePlexAccountId } from "./plexClient.js";
import { isUpNextSeedDeviceId } from "./embyClient.js";
import { decodeHtmlEntities } from "./parsers.js";
import { watchedThresholdPercent } from "./tuning.js";
import { resolveSeriesIds } from "./seriesIdentity.js";
import { resolveItemLibraryMembership } from "./librarySelection.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { fetchSiloCatalogItemDetail, fetchSiloCatalogItemMembership, fetchSiloLiveSessions } from "./siloSyncClient.js";
import { createPerUserState } from "./perUserState.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { getPlexWsSessionsForConnection, markPlexConnectionNoSessionsApi, plexConnectionUsesWsSessions } from "./plexWsSessions.js";

const plexWsDisconnected = createPerUserState(() => new Set());
export function setPlexWsDisconnected(connectionId, disconnected = true) {
  const id = String(connectionId || "legacy:plex").trim();
  if (disconnected) plexWsDisconnected().add(id);
  else plexWsDisconnected().delete(id);
}

function trimTrailingSlash(value = "") {
  return String(value).trim().replace(/\/+$/, "");
}

function imagePath(path, params = {}) {
  const cleanPath = String(path || "").trim();
  if (!cleanPath) return "";

  try {
    const url = new URL(cleanPath, "https://media.local");
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
    return `${url.pathname}${url.search}`;
  } catch (error) {
    return "";
  }
}

function plexPosterUrl(attributes = {}, mediaType = "unknown") {
  const path =
    mediaType === "episode"
      ? attributes.grandparentThumb || attributes.parentThumb || attributes.thumb
      : attributes.thumb || attributes.grandparentThumb || attributes.parentThumb;

  return imagePath(path);
}

function embyLikePosterUrl(item = {}, mediaType = "unknown") {
  const imageTags = item.ImageTags || {};
  const itemId = mediaType === "episode" ? item.SeriesId || item.ParentId || item.Id : item.Id;
  const tag =
    mediaType === "episode"
      ? item.SeriesPrimaryImageTag || item.ParentPrimaryImageTag || imageTags.Primary
      : imageTags.Primary || item.PrimaryImageTag;

  if (!itemId) return "";
  return imagePath(`/Items/${encodeURIComponent(itemId)}/Images/Primary`, {
    tag,
  });
}

// Plex can leave a completed item in /status/sessions for a short time while
// the client tears down playback. It is no longer useful in the dashboard's
// Now Playing rail once only a few seconds remain.
export const NOW_PLAYING_TERMINAL_GRACE_MS = 10_000;

// A live-tracking row can survive a process restart or a long poller outage.
// Once its last provider snapshot is this old, it is historical cache data,
// not trustworthy evidence that playback just completed. Prefer missing a
// watch over manufacturing a phantom watch from a stale high-progress row.
export const LIVE_SESSION_COMPLETION_MAX_AGE_MS = 5 * 60 * 1000;

export function isStaleLiveSessionRow(row = {}, now = Date.now()) {
  const updatedAt = Number(row.updated_at || 0);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return true;
  return Number(now) - updatedAt > LIVE_SESSION_COMPLETION_MAX_AGE_MS;
}

// Playback states that still count as a live session.
//
// "paused" belongs here. A paused session is open, not finished: the media
// server still reports it, the client is still holding it, and playback is
// expected to resume. Excluding it made the session vanish from the poll
// result, which refreshLiveSessions() (scheduled.js) can only read as "the
// session ended" - so pausing for ~20s recorded a stopped play and pushed
// resume progress outbound to every configured server. Only a session the
// media server no longer reports at all is a real stop.
export const LIVE_SESSION_PLAYBACK_STATES = ["playing", "buffering", "paused"];
const LIVE_SESSION_PLAYBACK_STATE_SET = new Set(
  LIVE_SESSION_PLAYBACK_STATES.map((value) => normalizePlaybackState(value)),
);
const TERMINAL_LIVE_SESSION_STATE_SET = new Set([
  "stopped",
  "stop",
  "idle",
  "completed",
  "complete",
  "ended",
  "end",
  "finished",
  "finish",
  "terminated",
  "mediaended",
  "playbackended",
  "playbackstopped",
  "notplaying",
  "closed",
  "disconnected",
]);

export function isTerminalLiveSession(session = {}) {
  const durationMs = Number(session.durationMs ?? session.duration_ms ?? 0);
  const offsetMs = Number(session.offsetMs ?? session.offset_ms ?? 0);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return false;
  if (!Number.isFinite(offsetMs) || offsetMs < 0) return false;
  return durationMs - offsetMs <= NOW_PLAYING_TERMINAL_GRACE_MS;
}

export function normalizeStoredConfig(stored = {}) {
  return {
    plex: {
      baseUrl: trimTrailingSlash(stored.plex?.baseUrl || stored.plex?.url || ""),
      token: String(stored.plex?.token || stored.plex?.apiKey || "").trim(),
      username: String(stored.plex?.username || "").trim(),
    },
    emby: {
      baseUrl: trimTrailingSlash(stored.emby?.baseUrl || stored.emby?.url || ""),
      apiKey: String(stored.emby?.apiKey || stored.emby?.api_key || "").trim(),
      userId: String(stored.emby?.userId || "").trim(),
    },
    jellyfin: {
      baseUrl: trimTrailingSlash(stored.jellyfin?.baseUrl || stored.jellyfin?.url || ""),
      apiKey: String(stored.jellyfin?.apiKey || stored.jellyfin?.api_key || stored.jellyfin?.token || "").trim(),
      userId: String(stored.jellyfin?.userId || "").trim(),
    },
  };
}

function parseAttributes(chunk = "") {
  const attributes = {};
  const matcher = /([A-Za-z_:][A-Za-z0-9_:\-.]*)="([^"]*)"/g;
  let match;
  while ((match = matcher.exec(chunk))) {
    attributes[match[1]] = match[2];
  }
  return attributes;
}

function childAttributes(body = "", tagName = "") {
  const matcher = new RegExp(`<${tagName}\\b([^>]*)\\/?\\s*>`, "i");
  const match = body.match(matcher);
  return parseAttributes(match?.[1] || "");
}

function ticksToMilliseconds(value) {
  const ticks = Number(value || 0);
  if (!Number.isFinite(ticks) || ticks <= 0) return 0;
  return Math.round(ticks / 10000);
}

function millisecondsFrom(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

// Floored, not rounded: the poller compares this with the watched threshold,
// and rounding let 89.5% count as a completed 90%. Display code rounds itself.
function progressPercent(offsetMs, durationMs) {
  if (!durationMs || durationMs <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((offsetMs / durationMs) * 10_000) / 100));
}

function indexNumberOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function formatEpisodeTitle(title, season, episode) {
  const base = String(title || "Unknown Show").trim() || "Unknown Show";
  const seasonText = Number.isFinite(Number(season)) ? String(Number(season)).padStart(2, "0") : "??";
  const episodeText = Number.isFinite(Number(episode)) ? String(Number(episode)).padStart(2, "0") : "??";
  return `${base} - S${seasonText}E${episodeText}`;
}

// Identity of one playback session in live_tracking_cache.
//
// `sessionId` is deliberately the client, not the playback: Plex reports
// machineIdentifier, which survives a transcode or quality switch that would
// otherwise assign the still-playing item a brand new id. But the client alone
// is not enough. Season and episode used to be the only media component, so two
// movies played back to back on one client produced the *same* key: the second
// overwrote the first, reconciliation saw the id still present, and the first
// movie's completion was never processed - the watch was silently lost.
//
// `mediaId` (Plex ratingKey, Emby/Jellyfin item id) closes that. It is stable
// for a given item, so it discriminates between items without reintroducing the
// churn that using Plex's own per-session key would.
function isRealConnectionId(provider = "", connectionId = "") {
  const clean = String(connectionId || "").trim();
  return Boolean(clean && clean.toLowerCase() !== `legacy:${String(provider || "").trim().toLowerCase()}`);
}

function sessionKey(session = {}) {
  const connId = String(session.connectionId || "").trim();
  const useConnId = isRealConnectionId(session.source, connId);
  return [
    session.source,
    ...(useConnId ? [connId] : []),
    session.sessionId || session.title || "unknown",
    session.mediaId || "none",
    session.season ?? "none",
    session.episode ?? "none",
  ].join(":");
}

function plexGuidIds(attributes = {}, body = "") {
  const guidValues = [attributes.guid, attributes.Guid, attributes.GUID]
    .filter(Boolean)
    .map((value) => String(value));

  const ids = {
    imdb: guidValues.find((value) => value.includes("imdb"))?.split(/:\/\/|\//).pop(),
    tmdb: guidValues.find((value) => value.includes("tmdb"))?.split(/:\/\/|\//).pop(),
    tvdb: guidValues.find((value) => value.includes("tvdb"))?.split(/:\/\/|\//).pop(),
  };

  // Plex's new metadata agent stores external IDs as child <Guid id="tmdb://..."/> elements
  // rather than in the parent tag's guid attribute - parse those too.
  if (body) {
    const matcher = /<Guid\s+id="([^"]+)"/gi;
    let match;
    while ((match = matcher.exec(body))) {
      const guid = match[1];
      if (!ids.imdb && guid.includes("imdb")) ids.imdb = guid.split(/:\/\/|\//).pop();
      if (!ids.tmdb && guid.includes("tmdb")) ids.tmdb = guid.split(/:\/\/|\//).pop();
      if (!ids.tvdb && guid.includes("tvdb")) ids.tvdb = guid.split(/:\/\/|\//).pop();
    }
  }

  return ids;
}

function plexTitle(attributes = {}, mediaType = "unknown") {
  if (mediaType === "episode") {
    return formatEpisodeTitle(decodeHtmlEntities(attributes.grandparentTitle || attributes.title), attributes.parentIndex, attributes.index);
  }

  if (mediaType === "track") {
    const artist = decodeHtmlEntities(attributes.grandparentTitle || attributes.originalTitle || "");
    const title = decodeHtmlEntities(attributes.title || "Unknown Track");
    return artist ? `${artist} - ${title}` : title;
  }

  return decodeHtmlEntities(attributes.title) || "Unknown Movie";
}

export function parsePlexSessions(xmlText = "", config = {}) {
  const sessions = [];
  const tagMatcher = /<(Video|Track)\b([^>]*)>([\s\S]*?)<\/\1>|<(Video|Track)\b([^>]*)\/>/gi;
  let match;

  while ((match = tagMatcher.exec(xmlText))) {
    const nodeName = String(match[1] || match[4] || "").toLowerCase();
    const attributes = parseAttributes(match[2] || match[5] || "");
    const body = match[3] || "";
    const player = childAttributes(body, "Player");
    const user = childAttributes(body, "User");
    const mediaType = String(attributes.type || nodeName || "").toLowerCase();
    const state = String(player.state || attributes.state || "").toLowerCase();

    if (!["movie", "episode", "track"].includes(mediaType)) continue;
    // Paused is a live session, not a finished one. Dropping it here used to make
    // the reconciliation in scheduled.js see the session disappear, which recorded
    // a stopped play and propagated resume progress outbound - on a pause.
    // See LIVE_SESSION_PLAYBACK_STATES.
    if (!LIVE_SESSION_PLAYBACK_STATES.includes(state)) continue;

    const offsetMs = millisecondsFrom(attributes.viewOffset);
    const durationMs = millisecondsFrom(attributes.duration);

    sessions.push({
      source: "plex",
      sessionId: player.machineIdentifier || attributes.sessionKey || attributes.ratingKey || attributes.key || "",
      // Stable per item, and the piece that keeps two movies on one client from
      // sharing a session key - see sessionKey().
      mediaId: attributes.ratingKey || attributes.key || "",
      librarySectionId: String(attributes.librarySectionID || attributes.librarySectionId || "").trim(),
      rawType: String(attributes.type || "").trim(),
      title: plexTitle(attributes, mediaType),
      mediaType,
      offsetMs,
      durationMs,
      progress: progressPercent(offsetMs, durationMs),
      playbackState: state === "paused" ? "paused" : "playing",
      paused: state === "paused",
      season: indexNumberOrNull(attributes.parentIndex),
      episode: indexNumberOrNull(attributes.index),
      episodeTitle: mediaType === "episode" ? decodeHtmlEntities(attributes.title || "") : "",
      // The show's own handle, so the stop/complete paths can resolve series ids
      // instead of reaching identity canonicalization with episode-only or no ids.
      seriesItemId: mediaType === "episode" ? String(attributes.grandparentRatingKey || "") : "",
      posterUrl: plexPosterUrl(attributes, mediaType),
      client: {
        deviceName: player.title || player.product || player.platform || "",
        userName: user.title || attributes.user || "",
        // Plex leaves <User> empty on some sessions (observed on an owner's own
        // stream: `<User />` with every attribute absent) while still reporting
        // the account on <Player userID>. Carrying it lets the session still be
        // attributed instead of failing the username check by default.
        userId: user.id || player.userID || "",
        userIdSource: user.id ? "user" : "player",
      },
      ids: plexGuidIds(attributes, body),
      raw: { attributes, player, user },
    });
  }

  return sessions;
}

function mediaTypeFrom(item = {}, session = {}) {
  const raw = String(item.Type || item.MediaType || session.MediaType || "").toLowerCase();
  if (raw === "audio") return "track";
  return raw;
}

function playStateFrom(session = {}) {
  return session.PlayState || session.PlaybackState || session.PlayerState || {};
}

function normalizePlaybackState(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function playbackStateCandidates(session = {}, playState = {}) {
  return [
    session.State,
    session.Status,
    typeof session.PlaybackState === "string" ? session.PlaybackState : "",
    typeof session.PlayerState === "string" ? session.PlayerState : "",
    playState?.State,
    playState?.Status,
    playState?.PlaybackState,
  ]
    .map(normalizePlaybackState)
    .filter(Boolean);
}

function flagIsTrue(value) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function flagIsFalse(value) {
  return value === false || value === 0 || value === "0" || String(value).toLowerCase() === "false";
}

function isSessionPaused(session = {}) {
  const playState = playStateFrom(session);
  const playStateObject = playState && typeof playState === "object" ? playState : {};
  return Boolean(
    flagIsTrue(session.IsPaused) ||
      flagIsTrue(playStateObject.IsPaused) ||
      playbackStateCandidates(session, playStateObject).includes("paused"),
  );
}

// Whether the media server is still reporting an open playback session, whether
// or not it is currently advancing. A paused session stays active on purpose -
// see LIVE_SESSION_PLAYBACK_STATES for why treating pause as a stop was wrong.
export function isSessionActive(session = {}) {
  const item = session.NowPlayingItem || session.NowPlayingItemInfo || session.Item || session.MediaItem;
  if (!item) return false;

  const playState = playStateFrom(session);
  const playStateObject = playState && typeof playState === "object" ? playState : {};
  const stateCandidates = playbackStateCandidates(session, playStateObject);
  const positionValues = [
    playStateObject.PositionTicks,
    session.PositionTicks,
    session.PlaybackPositionTicks,
  ];
  const hasPosition = positionValues.some(
    (value) => value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value)),
  );
  const playingFlags = [session.IsPlaying, session.Playing, playStateObject.IsPlaying]
    .filter((value) => value !== undefined && value !== null)
    .map(flagIsTrue);
  const hasPlaybackData = Boolean(Object.keys(playStateObject).length || hasPosition || stateCandidates.length || playingFlags.length);
  const explicitlyPaused = isSessionPaused(session);
  const explicitlyPlaying = Boolean(
    playingFlags.some(Boolean) ||
      playStateObject.PlayMethod ||
      stateCandidates.some((value) => LIVE_SESSION_PLAYBACK_STATE_SET.has(value)),
  );
  const explicitlyStopped = Boolean(
    stateCandidates.some((value) => TERMINAL_LIVE_SESSION_STATE_SET.has(value)) ||
      (!explicitlyPaused && (
        (playingFlags.length > 0 && playingFlags.every((value) => !value)) ||
        flagIsFalse(session.IsPlaying) ||
        flagIsFalse(session.Playing) ||
        flagIsFalse(playStateObject.IsPlaying)
      )),
  );

  return hasPlaybackData && !explicitlyStopped && (explicitlyPlaying || explicitlyPaused || item);
}

function normalizeSessionItem(session = {}, source = "unknown", config = {}) {
  const item = session.NowPlayingItem || session.NowPlayingItemInfo || session.Item || session.MediaItem || {};
  const playState = playStateFrom(session);
  const mediaType = mediaTypeFrom(item, session);

  if (!["movie", "episode", "track"].includes(mediaType)) return null;
  if (!isSessionActive(session)) return null;

  const offsetMs = ticksToMilliseconds(
    playState.PositionTicks ||
      session.PositionTicks ||
      session.PlaybackPositionTicks ||
      item.PositionTicks ||
      item.PlaybackPositionTicks,
  );
  const durationMs = ticksToMilliseconds(item.RunTimeTicks || item.DurationTicks || session.RunTimeTicks || session.DurationTicks);

  return {
    source,
    sessionId: session.Id || session.SessionId || item.Id || "",
    mediaId: item.Id || "",
    title:
      mediaType === "episode"
        ? formatEpisodeTitle(decodeHtmlEntities(item.SeriesName || item.ParentName || item.Name || session.SeriesName), item.ParentIndexNumber, item.IndexNumber)
        : mediaType === "track"
          ? [decodeHtmlEntities(item.Artists?.[0] || item.AlbumArtist || item.SeriesName || ""), decodeHtmlEntities(item.Name || item.Title || session.Name || "Unknown Track")].filter(Boolean).join(" - ")
        : decodeHtmlEntities(item.Name || item.Title || session.Name || "Unknown Movie"),
    mediaType,
    offsetMs,
    durationMs,
    progress: progressPercent(offsetMs, durationMs),
    playbackState: isSessionPaused(session) ? "paused" : "playing",
    paused: isSessionPaused(session),
    season: indexNumberOrNull(item.ParentIndexNumber),
    episode: indexNumberOrNull(item.IndexNumber),
    episodeTitle: mediaType === "episode" ? decodeHtmlEntities(item.Name || "") : "",
    seriesItemId: mediaType === "episode" ? String(item.SeriesId || "") : "",
    posterUrl: embyLikePosterUrl(item, mediaType),
    ids: {
      imdb: item.ProviderIds?.Imdb || item.ProviderIds?.IMDb || undefined,
      tmdb: item.ProviderIds?.Tmdb || undefined,
      tvdb: item.ProviderIds?.Tvdb || undefined,
    },
    client: {
      deviceName: session.DeviceName || session.Client || session.ApplicationVersion || "",
      userName: session.UserName || session.UserId || "",
    },
    raw: session,
  };
}

const LIVE_SESSION_BACKOFF_STEPS_MS = [30_000, 60_000, 120_000, 300_000];
const FORBIDDEN_403_COOLDOWN_MS = 5 * 60 * 1000;
const backoffByUser = createPerUserState(() => new Map());

export function resetLiveSessionBackoff() {
  backoffByUser().clear();
}

export function getLiveSessionBackoffState() {
  const map = backoffByUser();
  return Object.fromEntries([...map.entries()].map(([key, value]) => [key, { ...value }]));
}

function backoffKeyFor(provider, conn = {}) {
  const connId = String(conn.connectionId || "").trim();
  return connId ? `${provider}:${connId}` : provider;
}

function getBackoffEntry(key) {
  return backoffByUser().get(key) || null;
}

function recordConnectionSuccess(key) {
  backoffByUser().delete(key);
}

// Ends one connection's per-server backoff for the active Plekt user, when something
// else just proved the server reachable again (the plugin event feed answering after
// an outage), so the next poll reconciles it instead of waiting out up to 5 minutes.
export function clearLiveSessionBackoff(provider, connectionId) {
  recordConnectionSuccess(backoffKeyFor(provider, { connectionId }));
}

function recordConnectionFailure(key, errorMessage = "", { now = Date.now(), forbidden403 = false } = {}) {
  const map = backoffByUser();
  const prev = map.get(key);
  const consecutiveFailures = forbidden403
    ? 1
    : Math.min((prev?.consecutiveFailures || 0) + 1, LIVE_SESSION_BACKOFF_STEPS_MS.length);
  const delayMs = forbidden403
    ? FORBIDDEN_403_COOLDOWN_MS
    : LIVE_SESSION_BACKOFF_STEPS_MS[Math.min(consecutiveFailures - 1, LIVE_SESSION_BACKOFF_STEPS_MS.length - 1)];
  map.set(key, {
    consecutiveFailures,
    nextEligibleAt: (Number(now) || Date.now()) + delayMs,
    lastError: String(errorMessage || ""),
    forbidden403: Boolean(forbidden403),
  });
}

async function fetchJsonWithStatus(url, headers) {
  try {
    const response = await fetchWithTimeout(url, { headers });
    if (response.status === 403) {
      return { ok: true, forbidden: true, status: 403, json: null };
    }
    if (!response.ok) {
      throw new Error(`Request failed with ${response.status}`);
    }
    return { ok: true, forbidden: false, status: response.status, json: await response.json() };
  } catch (error) {
    let safeUrl = String(url);
    try { const parsed = new URL(safeUrl); parsed.search = ""; safeUrl = parsed.toString(); } catch { /* keep non-URL diagnostic */ }
    const message = error?.message || String(error);
    console.error("Live session fetch failed", { url: safeUrl, error: message });
    return { ok: false, forbidden: false, status: 0, json: null, error: message };
  }
}

// Each fetcher returns { sessions, ok } rather than a bare array: ok is false only when
// the request itself failed (timeout, non-2xx, network error) - not configured is a
// legitimate "nothing to report" state and stays ok:true. This lets the reconciliation
// in scheduled.js's refreshLiveSessions() tell "the server said nothing is playing" apart
// from "we couldn't ask the server this time", so a transient network blip can't get
// mistaken for every in-progress session having stopped.
// Whether a live Plex session belongs to the configured user.
//
// The name comparison alone is not sufficient: Plex can return `<User />` with
// no attributes at all, which made every such session read as "not the
// configured user" and vanish from Now Playing. `<Player userID>` still names
// the account in that case, so it is resolved against /accounts through the
// same memoized lookup the watched-history sync already uses
// (resolvePlexAccountId in plexClient.js), rather than a second mechanism.
//
// A session Plex attributes to nobody at all still does not match. Other
// accounts exist on a typical server, so accepting an unattributable session
// would risk recording someone else's play as the configured user's - see
// docs/decisions.md on preferring a missed watch over a phantom one.
function plexSessionMatchesUser(session, username, accountId) {
  if (session.client?.userIdSource === "player" && String(session.client.userId) === "1" && !session.client.userName) return false;
  const sessionUser = String(session.client?.userName || "").trim().toLowerCase();
  if (sessionUser && sessionUser === String(username).trim().toLowerCase()) return true;

  if (accountId == null) return false;
  const sessionAccountId = Number(session.client?.userId);
  return Number.isFinite(sessionAccountId) && sessionAccountId === Number(accountId);
}

function sessionLibraryEnforced(config = {}, provider = "", conn = null) {
  const section = config?.[provider];
  return Boolean(
    config?.libraryMonitoring
      || conn?.libraryMonitoringEnforced
      || Array.isArray(conn?.monitoredLibraryIds)
      || section?.libraryMonitoringEnforced
      || Array.isArray(section?.monitoredLibraryIds),
  );
}

function sessionLibrarySelection(config = {}, provider = "", conn = null) {
  const connId = String(conn?.connectionId || "").trim();
  const lookupKey = connId && config?.connections?.[connId] ? connId : provider;
  return getProviderLibrarySelection(config, lookupKey);
}

function stampSessionConnection(session = {}, provider = "", conn = null) {
  if (!conn) return session;
  const connId = String(conn.connectionId || "").trim();
  const realConnId = isRealConnectionId(provider, connId) ? connId : "";
  const serverId = String(conn.serverId || "").trim();
  const serverName = String(conn.serverName || "").trim();
  return {
    ...session,
    connectionId: connId || session.connectionId || "",
    sourceConnectionId: realConnId || session.sourceConnectionId || "",
    serverId: serverId || session.serverId || "",
    sourceServerId: serverId || session.sourceServerId || "",
    serverName: serverName || session.serverName || "",
  };
}

export function effectiveConnectionsForSessions(config = {}, provider = "") {
  const listed = listEffectiveServerConnections(config, { provider });
  if (listed.length) return listed;
  const section = config?.[provider];
  if (!section || section.disabled) return [];
  const baseUrl = trimTrailingSlash(section.baseUrl || "");
  if (!baseUrl) return [];
  if (provider === "plex") {
    if (!String(section.token || "").trim()) return [];
  } else if (provider === "jellyfin") {
    if (!jellyfinCredential(section)) return [];
  } else if (!String(section.apiKey || "").trim()) {
    return [];
  }
  const connId = String(section.connectionId || `legacy:${provider}`).trim();
  return [{
    ...section,
    baseUrl,
    connectionId: connId,
    provider,
    isPrimary: true,
    isLegacy: !isRealConnectionId(provider, connId),
  }];
}

async function filterMonitoredSessions(provider, config, sessions = [], conn = null) {
  if (!sessionLibraryEnforced(config, provider, conn)) return sessions;
  if (!sessionLibrarySelection(config, provider, conn).hasSelectedLibraries) return [];
  const connId = String(conn?.connectionId || "").trim();
  const lookupConnId = isRealConnectionId(provider, connId) ? connId : "";
  const allowed = [];
  for (const session of sessions) {
    const decision = await resolveItemLibraryMembership(provider, config, {
      itemId: session.mediaId,
      ratingKey: session.mediaId,
      Id: session.mediaId,
      librarySectionId: session.librarySectionId || session.raw?.attributes?.librarySectionID || "",
      rawType: session.rawType || session.raw?.NowPlayingItem?.Type || session.mediaType || "",
      serverId: session.serverId || session.raw?.ServerId || session.raw?.NowPlayingItem?.ServerId || "",
    }, { ...(lookupConnId ? { connectionId: lookupConnId } : {}), lane: "interactive" });
    if (decision.status === "error" || decision.status === "permissions_denied") throw new Error(decision.reason || "Library membership lookup failed");
    if (decision.allowed) allowed.push({ ...session, libraryId: decision.libraryId });
  }
  return allowed;
}

async function fetchPlexSessionsForConnection(config, plexConn, { allUsers = false, now = Date.now() } = {}) {
  const baseUrl = trimTrailingSlash(plexConn?.baseUrl || "");
  if (!baseUrl || !plexConn?.token) return { sessions: [], ok: true };
  if (!allUsers && sessionLibraryEnforced(config, "plex", plexConn) && !sessionLibrarySelection(config, "plex", plexConn).hasSelectedLibraries) {
    return { sessions: [], ok: true };
  }

  const connId = String(plexConn.connectionId || "legacy:plex").trim();
  if (!allUsers && plexConnectionUsesWsSessions(plexConn)) {
    if (plexWsDisconnected().has(connId)) return { sessions: [], ok: false, error: "Plex notification socket disconnected" };
    const wsSessions = getPlexWsSessionsForConnection(connId, { now })
      .map((s) => stampSessionConnection(s, "plex", plexConn));
    return { sessions: await filterMonitoredSessions("plex", config, wsSessions, plexConn), ok: true, wsBacked: true };
  }

  const url = new URL(`${baseUrl}/status/sessions`);

  try {
    const response = await fetchPlexWithRefresh(plexConn, url, { headers: { Accept: "application/xml, text/xml, application/json" } });
    if (response.status === 403 && !allUsers) {
      markPlexConnectionNoSessionsApi(connId);
      if (plexWsDisconnected().has(connId)) return { sessions: [], ok: false, error: "Plex notification socket disconnected" };
      const wsSessions = getPlexWsSessionsForConnection(connId, { now })
        .map((s) => stampSessionConnection(s, "plex", plexConn));
      return { sessions: await filterMonitoredSessions("plex", config, wsSessions, plexConn), ok: true, forbidden: true, wsBacked: true };
    }
    if (!response.ok) throw new Error(`Request failed with ${response.status}`);
    const text = await response.text();
    const parsed = parsePlexSessions(text, plexConn)
      .map((s) => stampSessionConnection(s, "plex", plexConn));
    if (allUsers) return { sessions: parsed, ok: true };
    const username = String(plexConn.username || plexConn.remoteUsername || "").trim();
    if (!username) return { sessions: await filterMonitoredSessions("plex", config, parsed, plexConn), ok: true };

    // Memoized for 10 minutes inside resolvePlexAccountId, so the poller's own
    // cadence does not turn this into a per-poll request to Plex.
    const accountId = await resolvePlexAccountId(plexConn, { lane: "interactive" }).catch(() => null);
    const sessions = parsed.filter((session) => plexSessionMatchesUser(session, username, accountId));

    for (const session of parsed) {
      if (sessions.includes(session)) continue;
      console.warn("Plex live session skipped: not the configured user", {
        title: session.title,
        sessionUserName: session.client?.userName || "",
        sessionUserId: session.client?.userId || "",
        configuredUsername: username,
        resolvedAccountId: accountId,
      });
    }

    return { sessions: await filterMonitoredSessions("plex", config, sessions, plexConn), ok: true };
  } catch (error) {
    const message = error?.message || String(error);
    const logKey = `plex-live-session-fetch|${String(url)}|${message}`;
    if (shouldLogRepeated(logKey)) {
      console.error("Plex live session fetch failed", { url: String(url), error: message });
    }
    return { sessions: [], ok: false, error: message };
  }
}

export async function fetchPlexSessions(config, { allUsers = false, connection = null, now = Date.now() } = {}) {
  const plexConn = connection || effectiveConnectionsForSessions(config, "plex")[0] || config?.plex;
  if (!plexConn?.baseUrl || !plexConn?.token) return { sessions: [], ok: true };
  return fetchPlexSessionsForConnection(config, plexConn, { allUsers, now });
}

// Older Plembfin Up Next rail seeds opened a short playback session on the media
// server. Keep filtering that legacy device identity during upgrades so an old
// session cannot appear as Now Playing or displace the queue.
export function isUpNextSeedSession(session = {}) {
  const raw = session.raw || {};
  return [
    raw.DeviceId,
    raw.deviceId,
    session.deviceId,
    session.client?.deviceId,
    session.client?.device_id,
    session.client?.DeviceId,
  ].some(isUpNextSeedDeviceId);
}

// Emby and Jellyfin list an episode's own ProviderIds on its session item, so a
// playing episode would otherwise carry episode ids where the show's belong
// (no artwork, wrong show link). Swap in the series ids, memoized per series.
async function withEpisodeSeriesIds(sessions, source, providerConfig) {
  return Promise.all(sessions.map(async (session) => {
    if (session.mediaType !== "episode" || !session.seriesItemId) return session;
    const seriesIds = await resolveSeriesIds(source, session.seriesItemId, providerConfig);
    return seriesIds ? { ...session, ids: { imdb: seriesIds.imdb, tmdb: seriesIds.tmdb, tvdb: seriesIds.tvdb } } : session;
  }));
}

async function fetchEmbySessionsForConnection(config, embyConn) {
  const baseUrl = trimTrailingSlash(embyConn?.baseUrl || "");
  const apiKey = String(embyConn?.apiKey || embyConn?.credential || "").trim();
  if (!baseUrl || !apiKey) return { sessions: [], ok: true };
  if (sessionLibraryEnforced(config, "emby", embyConn) && !sessionLibrarySelection(config, "emby", embyConn).hasSelectedLibraries) {
    return { sessions: [], ok: true };
  }
  const url = new URL(`${baseUrl}/Sessions`);
  url.searchParams.set("api_key", apiKey);
  const res = await fetchJsonWithStatus(url, { Accept: "application/json", "X-Emby-Token": apiKey });
  if (res.forbidden) return { sessions: [], ok: true, forbidden: true };
  if (!res.ok || !res.json) return { sessions: [], ok: false, error: res.error || "Request failed" };
  const sessions = Array.isArray(res.json) ? res.json : res.json.Items || res.json.Sessions || [];
  const userId = String(embyConn.userId || embyConn.remoteUserId || "").toLowerCase();
  const normalized = sessions
    .map((session) => normalizeSessionItem(session, "emby", embyConn))
    .filter(Boolean)
    .filter((session) => !userId || String(session.raw?.UserId || "").toLowerCase() === userId)
    .filter((session) => !isUpNextSeedSession(session))
    .map((session) => stampSessionConnection(session, "emby", embyConn));
  const monitored = await filterMonitoredSessions("emby", config, normalized, embyConn);
  return { sessions: await withEpisodeSeriesIds(monitored, "emby", embyConn), ok: true };
}

const siloSessionDetailCacheByUser = createPerUserState(() => new Map());
const SILO_DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const SILO_DETAIL_CACHE_MAX_ENTRIES = 500;

export function siloConnectionHasMonitoringKey(conn = {}) {
  if (!conn || typeof conn !== "object") return false;
  const profileKey = String(conn.apiKey || conn.credential || "").trim();
  return Boolean(String(
    conn.monitoringApiKey
      || conn.serverCredential
      || (conn.monitoringViaPrimaryKey ? profileKey : "")
      || "",
  ).trim());
}

function getCachedSiloDetail(cache, key, now = Date.now()) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now - entry.cachedAt > SILO_DETAIL_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.item;
}

function setCachedSiloDetail(cache, key, item, now = Date.now()) {
  if (cache.size >= SILO_DETAIL_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { item, cachedAt: now });
  return item;
}

function normalizeSiloLiveMediaType(raw = {}) {
  const value = String(raw?.media_type ?? raw?.mediaType ?? "").trim().toLowerCase();
  if (value === "episode" || value === "tv_episode" || value === "show_episode") return "episode";
  if (value === "movie" || value === "film") return "movie";
  if (raw?.season_number != null && raw?.episode_number != null) return "episode";
  return "";
}

function extractSiloIdsFromDetail(detail = {}, { seriesOnly = false } = {}) {
  if (!detail || typeof detail !== "object") return {};
  if (seriesOnly) {
    return {
      imdb: detail.series_imdb_id || detail.seriesImdbId || undefined,
      tmdb: detail.series_tmdb_id != null ? String(detail.series_tmdb_id) : (detail.seriesTmdbId != null ? String(detail.seriesTmdbId) : undefined),
      tvdb: detail.series_tvdb_id != null ? String(detail.series_tvdb_id) : (detail.seriesTvdbId != null ? String(detail.seriesTvdbId) : undefined),
    };
  }
  const nested = (detail.provider_ids && typeof detail.provider_ids === "object")
    ? detail.provider_ids
    : ((detail.providerIds && typeof detail.providerIds === "object") ? detail.providerIds : {});
  return {
    imdb: detail.imdb_id || detail.imdbId || nested.imdb || nested.Imdb || undefined,
    tmdb: (detail.tmdb_id ?? detail.tmdbId ?? nested.tmdb ?? nested.Tmdb) != null ? String(detail.tmdb_id ?? detail.tmdbId ?? nested.tmdb ?? nested.Tmdb) : undefined,
    tvdb: (detail.tvdb_id ?? detail.tvdbId ?? nested.tvdb ?? nested.Tvdb) != null ? String(detail.tvdb_id ?? detail.tvdbId ?? nested.tvdb ?? nested.Tvdb) : undefined,
  };
}

async function resolveSiloSessionMetadata(row = {}, siloConn = {}, { now = Date.now(), selectedLibraryIds = [] } = {}) {
  const mediaId = String(row.media_item_id || row.mediaItemId || "").trim();
  const mediaFileId = String(row.media_file_id || row.mediaFileId || "").trim();
  const baseUrl = trimTrailingSlash(siloConn?.baseUrl || "");
  const profileApiKey = String(siloConn?.apiKey || siloConn?.credential || "").trim();
  const monitoringApiKey = String(siloConn?.monitoringApiKey || siloConn?.serverCredential || (siloConn?.monitoringViaPrimaryKey ? profileApiKey : "") || "").trim();
  const catalogKey = profileApiKey || monitoringApiKey;
  const profileId = String(siloConn?.profileId || siloConn?.userId || siloConn?.remoteUserId || "").trim();
  const connId = String(siloConn?.connectionId || "legacy:silo").trim();
  if (!mediaId || !baseUrl || !catalogKey) return { detail: null, series: null, libraryId: "" };

  const cache = siloSessionDetailCacheByUser();
  const membershipKey = `m|${connId}|${profileApiKey ? profileId : ""}|${mediaId}|${mediaFileId}|${selectedLibraryIds.join(",")}`;
  let membership = getCachedSiloDetail(cache, membershipKey, now);
  if (membership === null) {
    try {
      membership = await fetchSiloCatalogItemMembership({
        baseUrl,
        apiKey: catalogKey,
        profileId: profileApiKey ? profileId : "",
        contentId: mediaId,
        mediaFileId,
        selectedLibraryIds,
        searchTitle: String(row.series_title || row.media_title || "").trim(),
        lane: "interactive",
      });
      if (membership?.item || membership?.libraryId) {
        setCachedSiloDetail(cache, membershipKey, membership, now);
      }
    } catch {
      membership = { item: null, libraryId: "", libraryIds: [] };
    }
  }

  const readCachedItem = async (contentId) => {
    const cacheKey = `d|${connId}|${profileApiKey ? profileId : ""}|${contentId}`;
    const cached = getCachedSiloDetail(cache, cacheKey, now);
    if (cached !== null) return cached;
    try {
      const res = await fetchSiloCatalogItemDetail({
        baseUrl,
        apiKey: catalogKey,
        profileId: profileApiKey ? profileId : "",
        contentId,
        lane: "interactive",
      });
      const item = res?.item || null;
      if (item) setCachedSiloDetail(cache, cacheKey, item, now);
      return item;
    } catch {
      return null;
    }
  };

  let detail = membership?.item || null;
  if (!detail) detail = await readCachedItem(mediaId);
  const seriesId = String(detail?.series_id ?? detail?.seriesId ?? "").trim();
  let series = null;
  if (seriesId) {
    const seriesMembership = await fetchSiloCatalogItemMembership({
      baseUrl,
      apiKey: catalogKey,
      profileId: profileApiKey ? profileId : "",
      contentId: seriesId,
      selectedLibraryIds,
      searchTitle: String(row.series_title || detail?.series_title || "").trim(),
      lane: "interactive",
    }).catch(() => null);
    series = seriesMembership?.item || await readCachedItem(seriesId);
  }
  const directLibId = String(row.library_id ?? row.libraryId ?? detail?.library_id ?? detail?.libraryId ?? "").trim();
  return {
    detail,
    series,
    libraryId: String(membership?.libraryId || directLibId || "").trim(),
  };
}

async function fetchSiloSessionsForConnection(config, siloConn, { now = Date.now() } = {}) {
  const baseUrl = trimTrailingSlash(siloConn?.baseUrl || "");
  const profileApiKey = String(siloConn?.apiKey || siloConn?.credential || "").trim();
  const monitoringApiKey = String(siloConn?.monitoringApiKey || siloConn?.serverCredential || (siloConn?.monitoringViaPrimaryKey ? profileApiKey : "") || "").trim();
  if (!baseUrl || (!profileApiKey && !monitoringApiKey)) return { sessions: [], ok: true };
  const selection = sessionLibrarySelection(config, "silo", siloConn);
  if (sessionLibraryEnforced(config, "silo", siloConn) && !selection.hasSelectedLibraries) {
    return { sessions: [], ok: true };
  }

  const profileId = String(siloConn?.profileId || siloConn?.userId || siloConn?.remoteUserId || "").trim();
  const accountId = String(siloConn?.accountId || "").trim();
  let res;
  try {
    res = await fetchSiloLiveSessions({
      baseUrl,
      apiKey: profileApiKey,
      monitoringApiKey,
      profileId,
      accountId,
      lane: "interactive",
    });
  } catch (error) {
    return { sessions: [], ok: false, error: error?.message || "Silo live session request failed" };
  }
  if (res.forbidden) return { sessions: [], ok: true, forbidden: true };

  const rawSessions = Array.isArray(res.items) ? res.items : [];
  const normalized = [];
  for (const row of rawSessions) {
    const mediaType = normalizeSiloLiveMediaType(row);
    if (!mediaType) continue;
    const mediaId = String(row.media_item_id || row.mediaItemId || "").trim();
    const sessionId = String(row.session_id || row.id || mediaId || "").trim();
    if (!sessionId && !mediaId) continue;

    const { detail, series, libraryId } = await resolveSiloSessionMetadata(row, siloConn, {
      now,
      selectedLibraryIds: selection?.selectedIds || [],
    });
    const librarySectionId = String(libraryId || (detail?.library_id ?? detail?.libraryId ?? row.library_id ?? "")).trim();
    const offsetSeconds = Number(row.position_seconds ?? row.positionSeconds ?? 0);
    const offsetMs = Number.isFinite(offsetSeconds) && offsetSeconds > 0 ? Math.round(offsetSeconds * 1000) : 0;
    const durationSeconds = Number(row.file_duration ?? row.duration_seconds ?? detail?.duration_seconds ?? 0);
    const durationMs = Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.round(durationSeconds * 1000) : 0;
    const paused = Boolean(row.is_paused ?? row.isPaused);
    const season = indexNumberOrNull(row.season_number ?? row.seasonNumber ?? detail?.season_number);
    const episode = indexNumberOrNull(row.episode_number ?? row.episodeNumber ?? detail?.episode_number);
    const showTitle = decodeHtmlEntities(row.series_title || detail?.series_title || series?.title || row.media_title || detail?.title || "Unknown Show");
    const episodeTitle = mediaType === "episode" ? decodeHtmlEntities(row.media_title || detail?.title || "") : "";
    const movieTitle = decodeHtmlEntities(row.media_title || detail?.title || "Unknown Movie");
    const seriesIds = extractSiloIdsFromDetail(series || {}, { seriesOnly: false });
    const flatSeriesIds = extractSiloIdsFromDetail(detail || {}, { seriesOnly: true });
    const itemIds = extractSiloIdsFromDetail(detail || {}, { seriesOnly: false });
    const ids = mediaType === "episode"
      ? {
          imdb: seriesIds.imdb || flatSeriesIds.imdb || undefined,
          tmdb: seriesIds.tmdb || flatSeriesIds.tmdb || undefined,
          tvdb: seriesIds.tvdb || flatSeriesIds.tvdb || undefined,
        }
      : itemIds;

    normalized.push(stampSessionConnection({
      source: "silo",
      sessionId,
      mediaId,
      librarySectionId,
      rawType: String(row.media_type || mediaType),
      title: mediaType === "episode" ? formatEpisodeTitle(showTitle, season, episode) : movieTitle,
      ...(mediaType === "episode" ? { showTitle } : {}),
      mediaType,
      offsetMs,
      durationMs,
      progress: progressPercent(offsetMs, durationMs),
      playbackState: paused ? "paused" : "playing",
      paused,
      season,
      episode,
      episodeTitle,
      seriesItemId: mediaType === "episode" ? String(detail?.series_id ?? detail?.seriesId ?? "") : "",
      posterUrl: String(row.poster_url || row.posterUrl || "").trim(),
      ids,
      client: {
        deviceName: String(row.client_label || row.client_name || row.device_platform || "").trim(),
        deviceId: String(row.device_id || "").trim(),
        userName: String(row.profile_name || row.username || siloConn?.profileName || "").trim(),
      },
      raw: row,
    }, "silo", siloConn));
  }

  const monitored = await filterMonitoredSessions("silo", config, normalized, siloConn);
  return { sessions: monitored, ok: true };
}

async function fetchJellyfinSessionsForConnection(config, jfConn) {
  const baseUrl = trimTrailingSlash(jfConn?.baseUrl || "");
  if (!baseUrl || !jellyfinCredential(jfConn)) return { sessions: [], ok: true };
  if (sessionLibraryEnforced(config, "jellyfin", jfConn) && !sessionLibrarySelection(config, "jellyfin", jfConn).hasSelectedLibraries) {
    return { sessions: [], ok: true };
  }
  const url = new URL(`${baseUrl}/Sessions`);
  const res = await fetchJsonWithStatus(url, jellyfinAuthHeaders(jfConn));
  if (res.forbidden) return { sessions: [], ok: true, forbidden: true };
  if (!res.ok || !res.json) return { sessions: [], ok: false, error: res.error || "Request failed" };
  const sessions = Array.isArray(res.json) ? res.json : res.json.Items || res.json.Sessions || [];
  const userId = String(jfConn.userId || jfConn.remoteUserId || "").toLowerCase();
  const normalized = sessions
    .map((session) => normalizeSessionItem(session, "jellyfin", jfConn))
    .filter(Boolean)
    .filter((session) => !userId || String(session.raw?.UserId || "").toLowerCase() === userId)
    .filter((session) => !isUpNextSeedSession(session))
    .map((session) => stampSessionConnection(session, "jellyfin", jfConn));
  const monitored = await filterMonitoredSessions("jellyfin", config, normalized, jfConn);
  return { sessions: await withEpisodeSeriesIds(monitored, "jellyfin", jfConn), ok: true };
}

async function pollConnectionWithBackoff(provider, conn, fetcher, { now, failedConnections, forbiddenConnections, skippedBackoffConnections }) {
  const bKey = backoffKeyFor(provider, conn);
  const connId = String(conn.connectionId || `legacy:${provider}`).trim();
  const entry = getBackoffEntry(bKey);
  if (entry && now < entry.nextEligibleAt) {
    if (entry.forbidden403) {
      forbiddenConnections?.add(connId);
      return { sessions: [], ok: true, forbidden: true };
    }
    skippedBackoffConnections.add(connId);
    failedConnections.add(connId);
    return { sessions: [], ok: false, skippedBackoff: true };
  }

  try {
    const result = await fetcher();
    if (result.forbidden) {
      if (provider !== "plex") {
        recordConnectionFailure(bKey, "HTTP 403", { now, forbidden403: true });
        forbiddenConnections?.add(connId);
      } else {
        recordConnectionSuccess(bKey);
      }
      return { sessions: result.sessions || [], ok: true, forbidden: true };
    }
    if (result.ok) {
      recordConnectionSuccess(bKey);
      return result;
    }
    recordConnectionFailure(bKey, result.error || "Session poll failed", { now });
    failedConnections.add(connId);
    return result;
  } catch (error) {
    const message = error?.message || String(error);
    console.error("Live session resolver failed", { source: provider, connectionId: connId, error: message });
    recordConnectionFailure(bKey, message, { now });
    failedConnections.add(connId);
    return { sessions: [], ok: false, error: message };
  }
}

// Returns { sessions, failedSources, failedConnections, skippedBackoffConnections,
// totalConfiguredConnections, allConfiguredFailed }: failedConnections names each
// connection that failed or is in per-server backoff, and failedSources names a
// provider when all configured connections of that provider failed. onlyConnections
// (a Set of connection IDs) limits the poll to those Emby/Jellyfin connections and
// skips Plex and every other connection without a request (viewer short ticks).
export async function fetchLiveSessions(config, { plexSessions, now = Date.now(), onlyConnections = null } = {}) {
  const sessions = [];
  const failedSources = new Set();
  const failedConnections = new Set();
  const forbiddenSources = new Set();
  const forbiddenConnections = new Set();
  const skippedBackoffConnections = new Set();
  let totalConfiguredConnections = 0;

  const isLegacyPlexOverride = Boolean(
    plexSessions
      && !(plexSessions instanceof Map)
      && !plexSessions.byConnection
      && typeof plexSessions === "object"
      && ("ok" in plexSessions || "sessions" in plexSessions),
  );
  const routedPlexByConn = plexSessions instanceof Map
    ? plexSessions
    : (plexSessions?.byConnection instanceof Map ? plexSessions.byConnection : null);

  const tasks = [];

  const skipConnection = (provider, conn) => Boolean(onlyConnections)
    && !onlyConnections.has(String(conn.connectionId || `legacy:${provider}`).trim());

  if (onlyConnections) {
    // Plex keeps its own cadence and WebSocket poke; a viewer short tick never polls it.
  } else if (isLegacyPlexOverride) {
    totalConfiguredConnections += 1;
    tasks.push((async () => {
      const value = await Promise.resolve(plexSessions);
      const list = Array.isArray(value?.sessions) ? value.sessions : [];
      if (!value?.ok) {
        failedSources.add("plex");
        failedConnections.add("legacy:plex");
      }
      return { provider: "plex", ok: Boolean(value?.ok), sessions: list };
    })());
  } else {
    const plexConns = effectiveConnectionsForSessions(config, "plex");
    totalConfiguredConnections += plexConns.length;
    for (const conn of plexConns) {
      const connId = String(conn.connectionId || "legacy:plex").trim();
      tasks.push((async () => {
        if (routedPlexByConn?.has(connId)) {
          const routed = routedPlexByConn.get(connId);
          if (!routed?.ok) {
            failedConnections.add(connId);
            return { provider: "plex", connectionId: connId, ok: false, sessions: [] };
          }
          const stamped = (routed.sessions || []).map((s) => stampSessionConnection(s, "plex", conn));
          const monitored = await filterMonitoredSessions("plex", config, stamped, conn);
          return { provider: "plex", connectionId: connId, ok: true, sessions: monitored };
        }
        const res = await pollConnectionWithBackoff(
          "plex",
          conn,
          () => fetchPlexSessionsForConnection(config, conn, { now }),
          { now, failedConnections, forbiddenConnections, skippedBackoffConnections },
        );
        return { provider: "plex", connectionId: connId, ...res };
      })());
    }
  }

  for (const conn of effectiveConnectionsForSessions(config, "emby")) {
    if (skipConnection("emby", conn)) continue;
    totalConfiguredConnections += 1;
    tasks.push((async () => {
      const res = await pollConnectionWithBackoff(
        "emby",
        conn,
        () => fetchEmbySessionsForConnection(config, conn),
        { now, failedConnections, forbiddenConnections, skippedBackoffConnections },
      );
      return { provider: "emby", connectionId: conn.connectionId, ...res };
    })());
  }

  for (const conn of effectiveConnectionsForSessions(config, "jellyfin")) {
    if (skipConnection("jellyfin", conn)) continue;
    totalConfiguredConnections += 1;
    tasks.push((async () => {
      const res = await pollConnectionWithBackoff(
        "jellyfin",
        conn,
        () => fetchJellyfinSessionsForConnection(config, conn),
        { now, failedConnections, forbiddenConnections, skippedBackoffConnections },
      );
      return { provider: "jellyfin", connectionId: conn.connectionId, ...res };
    })());
  }

  for (const conn of effectiveConnectionsForSessions(config, "silo")) {
    if (skipConnection("silo", conn)) continue;
    totalConfiguredConnections += 1;
    tasks.push((async () => {
      const res = await pollConnectionWithBackoff(
        "silo",
        conn,
        () => fetchSiloSessionsForConnection(config, conn, { now }),
        { now, failedConnections, forbiddenConnections, skippedBackoffConnections },
      );
      return { provider: "silo", connectionId: conn.connectionId, ...res };
    })());
  }

  const settled = await Promise.allSettled(tasks);
  const providerCounts = new Map();
  const providerFailures = new Map();
  const providerForbiddens = new Map();

  for (const outcome of settled) {
    if (outcome.status !== "fulfilled") continue;
    const value = outcome.value;
    const provider = value.provider;
    providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
    if (Array.isArray(value.sessions)) sessions.push(...value.sessions);
    if (!value.ok) {
      providerFailures.set(provider, (providerFailures.get(provider) || 0) + 1);
    }
    if (value.forbidden && provider !== "plex") {
      providerForbiddens.set(provider, (providerForbiddens.get(provider) || 0) + 1);
    }
  }

  for (const [provider, count] of providerCounts.entries()) {
    if (count > 0 && (providerFailures.get(provider) || 0) >= count) {
      failedSources.add(provider);
    }
    if (count > 0 && (providerForbiddens.get(provider) || 0) >= count) {
      forbiddenSources.add(provider);
    }
  }

  const allConfiguredFailed = totalConfiguredConnections > 0 && failedConnections.size >= totalConfiguredConnections;
  return {
    sessions,
    failedSources,
    failedConnections,
    forbiddenSources,
    forbiddenConnections,
    skippedBackoffConnections,
    totalConfiguredConnections,
    allConfiguredFailed,
  };
}

export async function loadLiveTrackingCache(db, options = {}) {
  return loadLiveTrackingCacheFromDb(db, options);
}

export function buildCacheRow(session) {
  const connId = String(session.connectionId || session.sourceConnectionId || "").trim();
  const serverId = String(session.serverId || session.sourceServerId || "").trim();
  return {
    session_id: sessionKey(session),
    title: session.title || "Unknown media",
    source_platform: session.source || "unknown",
    connectionId: isRealConnectionId(session.source, connId) ? connId : "",
    serverId,
    last_progress: Number(session.progress || 0),
    updated_at: Date.now(),
    completed_at: null,
    payload_json: JSON.stringify(session),
  };
}

export function sessionIdentity(session) {
  return sessionKey(session);
}

export function hydrateCachedSession(row = {}) {
  let payload = {};
  if (row.payload_json) {
    try {
      payload = JSON.parse(row.payload_json);
    } catch (error) {
      payload = {};
    }
  }
  const source = row.source_platform || payload.source || "unknown";
  const connectionId = String(row.connectionId || row.connection_id || payload.connectionId || payload.sourceConnectionId || "").trim();
  const serverId = String(row.serverId || row.server_id || payload.serverId || payload.sourceServerId || "").trim();
  return {
    ...payload,
    source,
    connectionId,
    sourceConnectionId: isRealConnectionId(source, connectionId) ? connectionId : String(payload.sourceConnectionId || ""),
    serverId,
    sourceServerId: serverId || String(payload.sourceServerId || ""),
    serverName: String(payload.serverName || ""),
    sessionId: row.session_id,
    title: decodeHtmlEntities(row.title || payload.title || "Unknown media"),
    progress: Number(row.last_progress || payload.progress || 0),
    offsetMs: payload.offsetMs || 0,
    durationMs: payload.durationMs || 0,
    mediaType: payload.mediaType || payload.media_type || "unknown",
    season: payload.season ?? null,
    episode: payload.episode ?? null,
    posterUrl: payload.posterUrl || payload.poster_url || "",
    // Rows cached before paused sessions were retained carry no flag; absent
    // means playing, which is what those rows always were.
    paused: payload.paused === true,
    playbackState: payload.paused === true ? "paused" : payload.playbackState || "playing",
    updatedAt: Number(row.updated_at || Date.now()),
    completedAt: row.completed_at || null,
  };
}

// Paused sessions stay live (decision 13), so one that vanishes was closed.
// Paused in the credits (at or past the watched threshold) and seen within the
// staleness window counts as finished; a paused row below the threshold never
// does (user decision, core-sync-health step 2, 29 Sept 2026).
export function canInferLiveSessionCompletion(row = {}, now = Date.now()) {
  if (isStaleLiveSessionRow(row, now)) return false;
  const session = hydrateCachedSession(row);
  const paused = session.paused || String(session.playbackState || "").toLowerCase() === "paused";
  if (!paused) return true;
  return Number(row.last_progress || 0) >= watchedThresholdPercent();
}
