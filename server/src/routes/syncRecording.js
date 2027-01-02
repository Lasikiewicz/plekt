import { appendSyncHistory } from "../utils/configStore.js";
import { provenanceTelemetryLines } from "../utils/watchProvenance.js";
import { recordWatchAuditEvents } from "../utils/watchAudit.js";
import { mediaKeyFor } from "../utils/dataRepo.js";
import { telemetryByConnection } from "../utils/syncHistoryTelemetry.js";

export function formatDispatchTelemetry(summary, media, action = "watched") {
  const actionLabel = action === "unwatched" || action === "unplayed" ? "Marked Unwatched" : "Marked Watched";
  const lines = [
    `Origin: ${media.source || "unknown"}`,
    `Action: ${actionLabel}`,
    `Media: ${media.title || "unknown"}`,
    `Loop-check: ${summary.skipped ? "Skipped propagation" : "Passed"}`,
    `Dispatch status: ${summary.deferred && /authoritative watch-history restore/i.test(summary.details || "") ? "pending" : summary.status || "unknown"}`,
    `Details: ${summary.details || "No details"}`,
    ...provenanceTelemetryLines(media.watchProvenance || media.watch_provenance),
  ];
  for (const state of summary.targetStates || []) {
    const label = state.serverName || state.connectionId;
    lines.push(`${platformLabel(state.target)}${label ? ` [${label}]` : ""} status: ${state.status}${state.detail ? ` - ${state.detail}` : ""}`);
  }
  return lines.join("\n");
}

/** The same telemetry with each line's connection id kept (telemetryByConnection says why). */
export function dispatchTelemetryByConnection(summary, media, action = "watched") {
  const targets = (summary.targetStates || []).map((state) => ({ ...state, unprefixed: true }));
  return telemetryByConnection(formatDispatchTelemetry(summary, media, action), targets);
}

export async function recordSyncHistory(media = {}, summary = {}, action = "watched") {
  const timestamp = Date.now();
  const targetStates = Array.isArray(summary.targetStates) ? summary.targetStates : [];
  const auditBase = {
    timestamp,
    eventType: "sync_dispatch",
    action,
    mediaKey: mediaKeyFor(media),
    mediaType: media.type || media.mediaType || "unknown",
    title: media.title || "Unknown media",
    showTitle: media.showTitle || media.show_title,
    source: media.source || "unknown",
    sourceEvent: media.event,
    phase: media.phase,
    watchProvenance: media.watchProvenance || media.watch_provenance,
    ids: media.ids || {},
    season: media.season,
    episode: media.episode,
    itemId: media.itemId,
    sessionId: media.sessionId || media.session_id,
    user: media.user,
    device: media.device || media.deviceName || media.client?.deviceName,
    deviceId: media.deviceId || media.device_id || media.client?.deviceId,
    client: media.clientName || media.client?.client || media.client?.product || media.client?.platform,
    clientVersion: media.clientVersion || media.client?.version,
    status: summary.status || "unknown",
    details: summary.details || "",
  };
  recordWatchAuditEvents([
    {
      ...auditBase,
      details: `Outbound ${action} dispatch ${summary.status || "unknown"}: ${summary.details || "No details"}`,
      payload: {
        targetStates,
        loopSkipped: Boolean(summary.skipped),
        rawPayloadDebug: media.rawPayloadDebug || null,
      },
    },
    ...targetStates.map((targetState) => ({
      ...auditBase,
      eventType: "sync_target",
      target: targetState.target,
      status: targetState.status,
      details: targetState.detail || `Target ${targetState.target || "unknown"} reported ${targetState.status}.`,
      itemId: targetState.itemId || targetState.item_id || auditBase.itemId,
      payload: targetState,
    })),
  ]);
  await appendSyncHistory({
    mediaType: media.type || media.mediaType || "unknown",
    title: media.title || "Unknown media",
    source: media.source || "unknown",
    status: summary.status || "unknown",
    details: summary.details || "",
    action,
    targetStates,
    rawPayloadDebug: {
      event: media.event || "",
      phase: media.phase || "",
      ids: media.ids || {},
      showTitle: media.showTitle || media.show_title || "",
      season: media.season ?? null,
      episode: media.episode ?? null,
      progress: media.progress ?? null,
      offsetMs: media.offsetMs ?? media.positionMs ?? null,
      provenance: media.watchProvenance || media.watch_provenance || null,
      watchRecordId: media.watchRecordId || media.watch_record_id || media.recordId || media.record_id || null,
      mediaKey: mediaKeyFor(media),
      // Keep whatever the parser worked out about an unrecognised request. For a
      // rejected webhook this is the only record of which server sent it and in
      // what format, and without it the entry is an unattributable dead end.
      ...(media.isValid ? {} : media.rawPayloadDebug || {}),
    },
  }).catch((error) => console.error("Failed to append sync history", error));
}

function platformLabel(value) {
  const text = String(value || "unknown");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function mediaFromWatchRecord(record) {
  return {
    watchRecordId: record.id || record.watchRecordId || record.watch_record_id || undefined,
    title: record.title,
    type: record.media_type,
    source: record.source || "manual",
    ids: {
      imdb: record.imdb_id || undefined,
      tmdb: record.tmdb_id || undefined,
      tvdb: record.tvdb_id || undefined,
    },
    season: record.season == null ? undefined : Number(record.season),
    episode: record.episode == null ? undefined : Number(record.episode),
    posterUrl: record.poster_url || undefined,
    watchProvenance: record.watch_provenance || null,
    providerItems: record.provider_items || record.providerItems || {},
    providerItemId: record.provider_item_id || record.providerItemId || undefined,
    isValid: Boolean(record.title && ["movie", "episode"].includes(record.media_type)),
  };
}

export { mediaFromWatchRecord, platformLabel };
