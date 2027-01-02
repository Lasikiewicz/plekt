import { db, bumpUpNextVersion } from "../db.js";
import { isProvenProgress, storedOrderIdentity } from "./episodeOrder.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { decodeStoredWatchTitle as decodeBasicHtmlEntities } from "./watchDerivedFields.js";
import {
  cleanString,
  emptyToNull,
  numberOrNull,
  normalizeMediaType,
  canonicalShowTitleKey,
  namesDifferToChange,
  showTitleFrom,
  playbackProgressKey,
  sameEpisodeCoordinates,
  newestByUpdatedAt,
  identityRows,
  progressProfileForIds,
  disagreesWithSoleProfile,
} from "./mediaRecordIdentity.js";

const upsertProgressStmt = db.prepare(
  `INSERT INTO playback_progress (media_key, title, media_type, source, imdb_id, tmdb_id, tvdb_id, season, episode, position_ms, duration_ms, progress, updated_at, sync_dispatch_telemetry, sync_dispatch_json, source_connection_id, source_server_id, episode_order)
   VALUES (@media_key, @title, @media_type, @source, @imdb_id, @tmdb_id, @tvdb_id, @season, @episode, @position_ms, @duration_ms, @progress, @updated_at, @sync_dispatch_telemetry, @sync_dispatch_json, @source_connection_id, @source_server_id, @episode_order)
   ON CONFLICT(media_key) DO UPDATE SET title=excluded.title, media_type=excluded.media_type, source=excluded.source,
     imdb_id=excluded.imdb_id, tmdb_id=excluded.tmdb_id, tvdb_id=excluded.tvdb_id, season=excluded.season, episode=excluded.episode,
     position_ms=excluded.position_ms, duration_ms=excluded.duration_ms, progress=excluded.progress, updated_at=excluded.updated_at,
     sync_dispatch_telemetry=excluded.sync_dispatch_telemetry, sync_dispatch_json=excluded.sync_dispatch_json,
     source_connection_id=excluded.source_connection_id, source_server_id=excluded.source_server_id, episode_order=excluded.episode_order`,
);
const updateProgressTelemetryStmt = db.prepare(
  "UPDATE playback_progress SET sync_dispatch_telemetry = ?, sync_dispatch_json = ? WHERE media_key = ?",
);
const deleteProgressStmt = db.prepare("DELETE FROM playback_progress WHERE media_key = ?");
const selectProgressStmt = db.prepare("SELECT * FROM playback_progress WHERE media_key = ?");
const selectProgressByTitleStmt = db.prepare("SELECT * FROM playback_progress WHERE media_type = ? AND LOWER(title) = ?");
const selectProgressByImdbStmt = db.prepare("SELECT * FROM playback_progress WHERE media_type = ? AND imdb_id = ?");
const selectProgressByTmdbStmt = db.prepare("SELECT * FROM playback_progress WHERE media_type = ? AND tmdb_id = ?");
const selectProgressByTvdbStmt = db.prepare("SELECT * FROM playback_progress WHERE media_type = ? AND tvdb_id = ?");
const selectProgressByEpisodeCoordinatesStmt = db.prepare(
  "SELECT * FROM playback_progress WHERE media_type = 'episode' AND season = ? AND episode = ?",
);
const selectProgressReplayStmt = db.prepare("SELECT * FROM playback_progress ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC LIMIT ? OFFSET ?");
const selectProgressSnapshotStmt = db.prepare(
  "SELECT * FROM playback_progress WHERE COALESCE(updated_at, 0) <= ? ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC LIMIT ? OFFSET ?",
);
const countProgressStmt = db.prepare("SELECT COUNT(*) AS c FROM playback_progress");
const countProgressSnapshotStmt = db.prepare(
  "SELECT COUNT(*) AS c FROM playback_progress WHERE COALESCE(updated_at, 0) <= ?",
);

function playbackProgressFromRow(row) {
  const positionMs = Number(row.position_ms || 0);
  const durationMs = row.duration_ms == null ? null : Number(row.duration_ms);
  return {
    id: row.media_key,
    media_key: row.media_key,
    title: decodeBasicHtmlEntities(row.title || ""),
    media_type: row.media_type || "",
    source: row.source || "",
    imdb_id: row.imdb_id || null,
    tmdb_id: row.tmdb_id || null,
    tvdb_id: row.tvdb_id || null,
    season: row.season ?? null,
    episode: row.episode ?? null,
    position_ms: positionMs,
    duration_ms: durationMs,
    progress: playbackProgressPercent(positionMs, durationMs, row.progress),
    updated_at: Number(row.updated_at || 0),
    sync_dispatch_telemetry: row.sync_dispatch_telemetry || null,
    sync_dispatch_json: row.sync_dispatch_json || null,
    source_connection_id: row.source_connection_id || "",
    source_server_id: row.source_server_id || "",
    ...storedOrderFields(row),
  };
}

/**
 * The proof that a stored position has aired numbers, in the form the dispatch reads it. Empty for an aired-order show,
 * and for a position saved with a server's own numbers.
 */
export function storedOrderFields(row = {}) {
  const identity = row?.episode_order ? storedOrderIdentity(row) : null;
  return identity ? { episode_order: identity, watch_provenance: { episode_order: identity } } : {};
}

export function playbackProgressPercent(positionMs = 0, durationMs = 0, fallback = 0) {
  const position = Number(positionMs);
  const duration = Number(durationMs);
  if (Number.isFinite(position) && position >= 0 && Number.isFinite(duration) && duration > 0) {
    return Math.max(0, Math.min(100, (position / duration) * 100));
  }
  const value = Number(fallback);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

export function progressShowTitle(record = {}) {
  return cleanString(record.show_title || record.showTitle || showTitleFrom(record.title || ""));
}

function progressShowKey(record = {}) {
  return canonicalShowTitleKey(progressShowTitle(record));
}

export function progressProviderIds(record = {}) {
  return {
    imdb: cleanString(record.imdb_id),
    tmdb: cleanString(record.tmdb_id),
    tvdb: cleanString(record.tvdb_id),
  };
}

// A title profile has no id for a provider its history never carried (Scot
// Squad history holds only a TVDB id). When a progress row already shares an id
// with the profile, keep the row's own id in those empty slots: blanking them
// keyed the row apart from the show's other rows, so a Jellyfin play became a
// second, id-less resume card. A row sharing nothing (an episode IMDb id leaked
// into the series slot) still takes only the profile's ids.
export function profileIdsFilledFromRecord(profileIds = {}, recordIds = {}) {
  const sharesProfileId = ["imdb", "tmdb", "tvdb"].some((provider) => (
    recordIds[provider] && profileIds[provider] && recordIds[provider].toLowerCase() === profileIds[provider].toLowerCase()
  ));
  if (!sharesProfileId) return profileIds;
  return {
    imdb: profileIds.imdb || recordIds.imdb || "",
    tmdb: profileIds.tmdb || recordIds.tmdb || "",
    tvdb: profileIds.tvdb || recordIds.tvdb || "",
  };
}

export async function listPlaybackProgressRowsForReplay({ limit = 25, offset = 0, snapshotAt = undefined } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const safeSnapshotAt = Number(snapshotAt);
  const rows = Number.isFinite(safeSnapshotAt) && safeSnapshotAt > 0
    ? selectProgressSnapshotStmt.all(safeSnapshotAt, safeLimit, safeOffset)
    : selectProgressReplayStmt.all(safeLimit, safeOffset);
  return rows.map(playbackProgressFromRow);
}

export async function countPlaybackProgressRows({ snapshotAt = undefined } = {}) {
  const safeSnapshotAt = Number(snapshotAt);
  const row = Number.isFinite(safeSnapshotAt) && safeSnapshotAt > 0
    ? countProgressSnapshotStmt.get(safeSnapshotAt)
    : countProgressStmt.get();
  return row.c || 0;
}

// History repairs already own their transaction, invalidation and audit.
export function deleteProgressByKey(key) {
  deleteProgressStmt.run(key);
}

// Keep restore, telemetry, history profiles and metadata side effects with
// their existing owners. Statements use the current user's database per call.
export function createPlaybackProgressRepository({
  assertRestoreWriteAllowed,
  resolveTelemetryFields,
  seriesIdentityProfilesForShowTitle,
  prefetchTmdbMetadataBackground,
}) {
  function normalizePlaybackProgressRecord(record = {}, fallbackSource = "webhook") {
    const title = cleanString(record.title || record.name || "");
    const mediaType = normalizeMediaType(record.media_type || record.mediaType || record.type);
    const source = cleanString(record.source || fallbackSource) || fallbackSource;
    const positionMs = Math.max(0, Math.round(Number(record.position_ms ?? record.positionMs ?? record.offsetMs ?? 0)));
    const durationMsValue = Number(record.duration_ms ?? record.durationMs ?? 0);
    const durationMs = Number.isFinite(durationMsValue) && durationMsValue > 0 ? Math.round(durationMsValue) : null;
    const progressValue = playbackProgressPercent(positionMs, durationMs, record.progress);
    const sourceConnectionId = cleanString(record.source_connection_id ?? record.sourceConnectionId ?? record.connection_id ?? record.connectionId);
    const sourceServerId = cleanString(record.source_server_id ?? record.sourceServerId ?? record.server_id ?? record.serverId);
    const resolvedTelemetry = resolveTelemetryFields(
      record.sync_dispatch_telemetry ?? record.syncDispatchTelemetry,
      record.sync_dispatch_json ?? record.syncDispatchJson ?? null,
      { source, source_connection_id: sourceConnectionId, source_server_id: sourceServerId },
    );
    const normalized = {
      title,
      media_type: mediaType,
      source,
      imdb_id: emptyToNull(record.imdb_id || record.imdbId || record.imdb || record.ids?.imdb),
      tmdb_id: emptyToNull(record.tmdb_id || record.tmdbId || record.tmdb || record.ids?.tmdb),
      tvdb_id: emptyToNull(record.tvdb_id || record.tvdbId || record.tvdb || record.ids?.tvdb),
      season: numberOrNull(record.season),
      episode: numberOrNull(record.episode),
      position_ms: positionMs,
      duration_ms: durationMs,
      progress: progressValue,
      updated_at: Number(record.updated_at || record.updatedAt || Date.now()),
      sync_dispatch_telemetry: resolvedTelemetry.text,
      sync_dispatch_json: resolvedTelemetry.json,
      source_connection_id: sourceConnectionId,
      source_server_id: sourceServerId,
      episode_order: mediaType === "episode" ? storedOrderIdentity(record) : null,
    };
    return { ...normalized, media_key: record.media_key || record.mediaKey || playbackProgressKey(normalized) };
  }

  function progressEpisodeIdentityCompatible(left = {}, right = {}) {
    if (normalizeMediaType(left.media_type || left.mediaType) !== "episode"
      || normalizeMediaType(right.media_type || right.mediaType) !== "episode") return false;
    if (!sameEpisodeCoordinates(left, right)) return false;
    const leftShow = progressShowKey(left);
    const rightShow = progressShowKey(right);
    if (!leftShow || leftShow !== rightShow || namesDifferToChange(left,right,true)) return false;

    // Prefer the identity profiles proven by watch history. This keeps same-title
    // reboots separate while still allowing a provider's episode-level id to
    // join the series-level row for the same episode.
    const profiles = seriesIdentityProfilesForShowTitle(leftShow);
    const leftProfile = progressProfileForIds(progressProviderIds(left), profiles);
    const rightProfile = progressProfileForIds(progressProviderIds(right), profiles);
    if (leftProfile && rightProfile) return leftProfile === rightProfile;
    if (leftProfile || rightProfile) {
      // With multiple proven profiles for the same title, an episode-level id
      // cannot tell us which reboot it belongs to. Keep it separate until the
      // provider supplies a series identity; source equality is not enough.
      if (profiles.length !== 1) return false;
      return cleanString(left.source).toLowerCase() === cleanString(right.source).toLowerCase();
    }

    const leftIds = progressProviderIds(left);
    const rightIds = progressProviderIds(right);
    const sharedId = ["imdb", "tmdb", "tvdb"].some((provider) => (
      leftIds[provider] && rightIds[provider] && leftIds[provider].toLowerCase() === rightIds[provider].toLowerCase()
    ));
    if (sharedId || !Object.values(leftIds).some(Boolean) || !Object.values(rightIds).some(Boolean)) return true;
    // Without a proven series profile, only collapse conflicting identities when
    // they came from the same configured media server. A same-title episode from
    // a different server may be a reboot/rematch and must not be guessed.
    return cleanString(left.source).toLowerCase() === cleanString(right.source).toLowerCase();
  }

  function canonicalizePlaybackProgressRecord(record = {}) {
    if (normalizeMediaType(record.media_type || record.mediaType || record.type) !== "episode") return record;
    const showKey = progressShowKey(record);
    const profiles = seriesIdentityProfilesForShowTitle(showKey);
    const recordIds = progressProviderIds(record);
    let profile = profiles.length === 1
      ? profiles[0]
      : progressProfileForIds(recordIds, profiles);
    // The single-known-profile default exists so an id-less event still joins
    // the one show Plekt has proven for this title. It must not override an
    // id a provider's own series lookup already resolved for this specific
    // event when the two actively disagree - otherwise one provider's
    // mismatched library match (verified live: a Jellyfin "Scrubs" mismatched
    // to "Scrubs (2026)") silently overwrites a different provider's correct
    // resolution for the same title. See docs/decisions.md entry 34.
    // An IMDb-only record is not treated as a series resolution: providers leak
    // the episode's own IMDb id into that slot when their series lookup misses
    // (Emby Ted Lasso S04E06), so only a disagreeing TMDB/TVDB id, which comes
    // from a series-level lookup, outranks the proven profile.
    if (profile && profiles.length === 1 && disagreesWithSoleProfile(recordIds, profile)) profile = null;
    if (!profile) return record;
    const filled = profileIdsFilledFromRecord(profile.ids, recordIds);
    const ids = { imdb_id: filled.imdb || null, tmdb_id: filled.tmdb || null, tvdb_id: filled.tvdb || null };
    return {
      ...record,
      ...ids,
      media_key: playbackProgressKey({ ...record, ...ids }),
    };
  }

  function mediaToPlaybackProgressRecord(media, source = media?.source || "webhook") {
    return normalizePlaybackProgressRecord(
      {
        title: media?.title,
        media_type: media?.type || media?.mediaType,
        source,
        imdb_id: media?.ids?.imdb,
        tmdb_id: media?.ids?.tmdb,
        tvdb_id: media?.ids?.tvdb,
        season: media?.season,
        episode: media?.episode,
        position_ms: media?.positionMs ?? media?.offsetMs,
        duration_ms: media?.durationMs,
        progress: media?.progress,
        updated_at: media?.updatedAt,
        sync_dispatch_telemetry: media?.syncDispatchTelemetry ?? media?.sync_dispatch_telemetry,
        sync_dispatch_json: media?.syncDispatchJson ?? media?.sync_dispatch_json,
        source_connection_id: media?.sourceConnectionId ?? media?.source_connection_id ?? media?.connectionId ?? media?.connection_id,
        source_server_id: media?.sourceServerId ?? media?.source_server_id ?? media?.serverId ?? media?.server_id,
        episode_order: storedOrderIdentity(media),
      },
      source,
    );
  }

  async function upsertPlaybackProgress(record) {
    const normalized = canonicalizePlaybackProgressRecord(normalizePlaybackProgressRecord(record, record.source));
    if (!normalized.title) throw new Error("title is required");
    if (!["movie", "episode"].includes(normalized.media_type)) throw new Error("media_type must be movie or episode");
    if (!normalized.position_ms) throw new Error("position_ms is required");
    assertRestoreWriteAllowed(normalized.source);

    const identityMatches = progressRowsForIdentity(normalized);
    const identityMatch = identityMatches[0];
    const mediaKey = normalized.media_type === "episode" && normalized.media_key
      ? normalized.media_key
      : identityMatch?.media_key || normalized.media_key;
    const storedIds = {
      imdb: normalized.imdb_id || identityMatch?.imdb_id || null,
      tmdb: normalized.tmdb_id || identityMatch?.tmdb_id || null,
      tvdb: normalized.tvdb_id || identityMatch?.tvdb_id || null,
    };
    upsertProgressStmt.run({
      media_key: mediaKey,
      title: normalized.title,
      media_type: normalized.media_type,
      source: normalized.source,
      imdb_id: storedIds.imdb,
      tmdb_id: storedIds.tmdb,
      tvdb_id: storedIds.tvdb,
      season: normalized.season,
      episode: normalized.episode,
      position_ms: normalized.position_ms,
      duration_ms: normalized.duration_ms,
      progress: normalized.progress,
      updated_at: normalized.updated_at,
      sync_dispatch_telemetry: normalized.sync_dispatch_telemetry,
      sync_dispatch_json: normalized.sync_dispatch_json,
      source_connection_id: normalized.source_connection_id,
      source_server_id: normalized.source_server_id,
      episode_order: normalized.episode_order ? JSON.stringify(normalized.episode_order) : null,
    });
    // A provider can arrive with a different leaf id before its series lookup
    // completes. Once this write has a canonical key, remove any aliases that
    // describe the same episode so the dashboard can never render both rows.
    for (const alias of identityMatches) {
      if (alias.media_key && alias.media_key !== mediaKey) deleteProgressStmt.run(alias.media_key);
    }
    // The Up Next projection reads playback_progress, but a progress write does
    // not advance the history version. Without this bump the cached rail keeps
    // serving the old snapshot and no live event tells the dashboard to reload.
    const positionUnchanged = identityMatches.length === 1
      && identityMatch.media_key === mediaKey
      && Number(identityMatch.position_ms || 0) === Number(normalized.position_ms || 0);
    if (!positionUnchanged) bumpUpNextVersion();
    recordWatchAuditEvent({
      eventType: "resume_progress_stored",
      timestamp: normalized.updated_at || Date.now(),
      action: "progress",
      mediaKey,
      mediaType: normalized.media_type,
      title: normalized.title,
      source: normalized.source,
      ids: storedIds,
      season: normalized.season,
      episode: normalized.episode,
      details: "Resume progress stored in Plekt.",
      payload: {
        positionMs: normalized.position_ms,
        durationMs: normalized.duration_ms,
        progress: normalized.progress,
      },
    });
    if (normalized.tmdb_id || normalized.title) {
      prefetchTmdbMetadataBackground(normalized.media_type, normalized.tmdb_id, normalized.title).catch(() => null);
    }
    return { ...normalized, ...storedIds, media_key: mediaKey };
  }

  function progressRowsForIdentity(record = {}) {
    const rows = identityRows(record, {
      imdb: selectProgressByImdbStmt,
      tmdb: selectProgressByTmdbStmt,
      tvdb: selectProgressByTvdbStmt,
    });
    if (normalizeMediaType(record.media_type || record.mediaType || record.type) === "episode"
      && Number.isFinite(Number(record.season))
      && Number.isFinite(Number(record.episode))) {
      selectProgressByEpisodeCoordinatesStmt
        .all(record.season, record.episode)
        .filter((row) => progressEpisodeIdentityCompatible(record, row))
        .forEach((row) => {
          if (!rows.some((existing) => existing.media_key === row.media_key)) rows.push(row);
        });
    }
    return rows.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
  }

  // A proven episode is only the position with the same proof. A row of an alternate-order show without proof can hold a
  // server's own numbers, which are another episode here, so it says nothing about this one.
  function sameProvenEpisode(record) {
    const airedId = Number(record.episode_order?.airedId || 0);
    return (row) => (airedId ? Number(storedOrderIdentity(row)?.airedId) === airedId : isProvenProgress(row));
  }

  async function updatePlaybackProgressTelemetry(mediaOrRecord, telemetry) {
    const normalized = normalizePlaybackProgressRecord(mediaOrRecord, mediaOrRecord?.source);
    const existingRow = progressRowsForIdentity(normalized)[0];
    const mediaKey = existingRow?.media_key || normalized.media_key;
    const resolved = resolveTelemetryFields(telemetry, null, existingRow || normalized);
    // `updated_at` is the source playback-progress timestamp. Replay ordering,
    // authority comparisons, backups, and Emby's LastPlayedDate all depend on
    // it remaining stable until the position itself changes. Dispatch telemetry
    // is metadata only and must not make old resume state look newly played.
    updateProgressTelemetryStmt.run(resolved.text ?? "", resolved.json, mediaKey);
  }

  async function getPlaybackProgressForMedia(mediaOrRecord) {
    const normalized = normalizePlaybackProgressRecord(mediaOrRecord, mediaOrRecord?.source);
    const exact = selectProgressStmt.get(normalized.media_key);
    const related = selectProgressByTitleStmt
      .all(normalized.media_type, normalized.title.toLowerCase())
      .filter((row) => sameEpisodeCoordinates(normalized, row));
    const row = newestByUpdatedAt([exact, ...progressRowsForIdentity(normalized), ...related].filter(Boolean).filter(sameProvenEpisode(normalized)));
    return row ? playbackProgressFromRow(row) : null;
  }

  function deletePlaybackProgressSync(mediaOrRecord, { allowDuringRestore = false } = {}) {
    const normalized = normalizePlaybackProgressRecord(mediaOrRecord, mediaOrRecord?.source);
    assertRestoreWriteAllowed(normalized.source, { allowDuringRestore });
    if (!normalized.media_key) return false;
    const compatibleIds = (row) => ["imdb_id", "tmdb_id", "tvdb_id"].every((key) => !normalized[key] || !row[key] || String(normalized[key]).toLowerCase() === String(row[key]).toLowerCase());
    const related = normalized.title
      ? selectProgressByTitleStmt
          .all(normalized.media_type, normalized.title.toLowerCase())
          .filter((row) => sameEpisodeCoordinates(normalized, row))
          .filter(compatibleIds)
      : [];
    const keys = new Set([
      normalized.media_key,
      ...progressRowsForIdentity(normalized).filter(compatibleIds).map((row) => row.media_key).filter(Boolean),
      ...related.map((row) => row.media_key).filter(Boolean),
    ]);
    let removed = 0;
    // The position of another episode at these numbers stays.
    const proven = normalized.episode_order ? sameProvenEpisode(normalized) : () => true;
    for (const key of keys) {
      const row = selectProgressStmt.get(key);
      if (!row || !proven(row)) continue;
      const deleted = Number(deleteProgressStmt.run(key).changes || 0);
      removed += deleted;
      if (!deleted) continue;
      recordWatchAuditEvent({
        eventType: "resume_progress_cleared",
        timestamp: Date.now(),
        action: "progress",
        mediaKey: key,
        mediaType: normalized.media_type,
        title: normalized.title,
        source: normalized.source,
        ids: { imdb: normalized.imdb_id, tmdb: normalized.tmdb_id, tvdb: normalized.tvdb_id },
        season: normalized.season,
        episode: normalized.episode,
        details: "Resume progress cleared from Plekt.",
      });
    }
    // Same contract as upsertPlaybackProgress: a cleared resume must leave the rail.
    if (removed) bumpUpNextVersion();
    return removed > 0;
  }

  async function deletePlaybackProgress(mediaOrRecord, options = {}) {
    return deletePlaybackProgressSync(mediaOrRecord, options);
  }

  return {
    normalizePlaybackProgressRecord,
    mediaToPlaybackProgressRecord,
    upsertPlaybackProgress,
    updatePlaybackProgressTelemetry,
    getPlaybackProgressForMedia,
    deletePlaybackProgressSync,
    deletePlaybackProgress,
  };
}
