import { mediaKeyFor } from "../utils/dataRepo.js";
import { hydrateCachedSession, isStaleLiveSessionRow, isTerminalLiveSession, isUpNextSeedSession } from "../utils/liveSessions.js";
import { markActiveRewatchSessions } from "../utils/recentWatchedRewatch.js";

function sameTitle(a, b) {
  return a.source === b.source &&
    a.title.toLowerCase().trim() === b.title.toLowerCase().trim() &&
    (a.season == null ? null : Number(a.season)) === (b.season == null ? null : Number(b.season)) &&
    (a.episode == null ? null : Number(a.episode)) === (b.episode == null ? null : Number(b.episode));
}

function comparable(value) {
  return String(value || "").trim().toLowerCase();
}

function matchQuality(session, transition) {
  const raw = session.raw || {};
  const playerIds = [
    [transition.sessionId, raw.Id || raw.SessionId],
    [transition.deviceId, raw.DeviceId || session.client?.deviceId],
  ];
  const knownPair = ([eventValue, pollValue]) => eventValue && pollValue;
  const conflicts = ([eventValue, pollValue]) =>
    knownPair([eventValue, pollValue]) && comparable(eventValue) !== comparable(pollValue);
  if (playerIds.some(conflicts) || conflicts([transition.itemId, session.mediaId])) return -1;
  if (playerIds.some(knownPair)) return 2;

  const deviceNames = [transition.deviceName, session.client?.deviceName];
  if (conflicts(deviceNames) || conflicts([transition.userName, session.client?.userName])) return -1;
  // A username or item ID can rule out a match, but cannot tell which of that
  // user's devices is playing the same item.
  return knownPair(deviceNames) ? 1 : 0;
}

function matchingPausedSession(candidates, transition) {
  const ranked = candidates
    .map((session) => ({ session, score: matchQuality(session, transition) }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score);
  if (!ranked.length || ranked[0].score === ranked[1]?.score) return null;
  return ranked[0].session;
}

function withMediaKey(session) {
  const mediaKey = session.media_key || session.mediaKey || mediaKeyFor(session);
  return { ...session, media_key: mediaKey, mediaKey };
}

function applyPauseState(session, transition) {
  session.paused = transition.paused;
  session.playbackState = transition.paused ? "paused" : "playing";
}

export function mergeNowPlayingSessions(cacheRows, activeRows, { now = Date.now() } = {}) {
  const sessions = cacheRows
    .filter((row) => !isStaleLiveSessionRow(row, now))
    .map(hydrateCachedSession)
    .filter((session) => !isUpNextSeedSession(session))
    .filter((session) => !session.completedAt && !isTerminalLiveSession(session))
    .map(withMediaKey);

  const merged = [...sessions];
  for (const active of activeRows) {
    if (isTerminalLiveSession(active)) continue;
    const duplicates = merged.filter((session) => sameTitle(session, active));
    const transition = active.embyPauseTransition;
    if (transition) {
      const onSameConnection = duplicates.filter((session) => session.connectionId === active.connectionId);
      const match = active.connectionId && matchingPausedSession(onSameConnection, transition);
      if (match && transition.observedAt >= match.updatedAt) applyPauseState(match, transition);
      // Keep the ordinary deduplication for ambiguous sessions. A pause on a
      // different, identified connection can safely remain its own card.
      if (onSameConnection.length || duplicates.some((session) =>
        transition.fromStart || !session.connectionId || !active.connectionId)) continue;
    } else if (duplicates.length) {
      continue;
    }

    const session = {
      sessionId: active.key,
      source: active.source,
      title: active.title,
      mediaType: active.mediaType,
      progress: active.progress,
      offsetMs: active.offsetMs || 0,
      durationMs: active.durationMs || 0,
      season: active.season,
      episode: active.episode,
      posterUrl: active.posterUrl,
      ids: active.ids,
      client: active.client,
      updatedAt: active.updatedAt,
      completedAt: null,
    };
    if (transition && !transition.fromStart) {
      session.connectionId = active.connectionId;
      session.serverId = active.serverId;
      applyPauseState(session, transition);
    }
    merged.push(withMediaKey(session));
  }
  // A session of a show with an active rewatch run carries rewatch_active for the Now Playing card banner.
  return markActiveRewatchSessions(merged.sort((a, b) => b.updatedAt - a.updatedAt));
}
