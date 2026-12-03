import { trackerProviderIds } from "./registry.js";
import { createDispatchTelemetry, serializeDispatchTelemetry } from "../syncHistoryTelemetry.js";

export function settledDestinationLines(detail) {
  return ["plex", "emby", "jellyfin", ...trackerProviderIds()].map((provider) =>
    `Target ${provider} status: skipped - ${detail}`);
}

export function settledDispatchTelemetry(source, detail, {
  targetDetail = "Historical import; not re-propagated",
  ingestPath = "historical_import",
  originConnectionId = "",
  originServerId = "",
  action = "",
} = {}) {
  const structured = createDispatchTelemetry({
    origin: source,
    originConnectionId,
    originServerId,
    action,
    loopCheck: "Skipped propagation",
    status: "skipped",
    details: detail,
    ingestPath,
    settled: true,
    targets: ["plex", "emby", "jellyfin", ...trackerProviderIds()].map((provider) => ({
      target: provider,
      connectionId: "",
      serverId: "",
      serverName: "",
      kind: "watched",
      status: "skipped",
      detail: targetDetail,
    })),
  });
  return { structured, ...serializeDispatchTelemetry(structured) };
}

// Historical observations are settled facts, never implicit destination work.
export function settledTrackerHistoryTelemetry(source, detail) {
  return settledDispatchTelemetry(source, detail).text;
}
