// The servers "Get watched from servers" reads (Settings > Sync, POST /api/cron-sync), and
// what each one returned.
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { reviewServer } from "./migrationReview.js";
import { connectionLibraryEnforced } from "./recentWatchImport.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { canSendState } from "./syncRoles.js";
import { redactUpNextProviderError } from "./upNextRepository.js";

// `reason` is set when the check would not read the server at all. A role that does not send
// watches is only a note: the server is still read and its plays are kept in Plekt.
export function listSyncSources(config = {}) {
  return listEffectiveServerConnections(config).map((conn) => {
    const { connectionId, provider } = conn;
    const key = config.connections?.[connectionId] ? connectionId : provider;
    const needsLibraries = provider === "silo" || connectionLibraryEnforced(config, conn);
    const reason = !watchedPlayedSyncEnabled() ? "Enable watched sync."
      : needsLibraries && !getProviderLibrarySelection(config, key).hasSelectedLibraries ? "Select monitored libraries."
      : "";
    const note = reason || canSendState(config, key, "watched") ? "" : "Its role keeps plays in Plekt only.";
    return { connectionId, provider, label: reviewServer(config, conn, { allowLinked: true }).label, reason, note };
  });
}

export function parseExcludedSources(value, sources = []) {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
    return { error: "excludedConnectionIds must be a list of server ids." };
  }
  const excludedConnectionIds = [...new Set(value)];
  // An id that no longer matches would silently read a server the person switched off.
  if (excludedConnectionIds.some((id) => !sources.some((source) => source.connectionId === id))) {
    return { error: "Your servers have changed. Refresh the page and try again." };
  }
  if (excludedConnectionIds.length && sources.every((source) => source.reason || excludedConnectionIds.includes(source.connectionId))) {
    return { error: "Switch on at least one server to check." };
  }
  return { excludedConnectionIds };
}

export function createSourceReport(connections = []) {
  const rows = new Map(connections.map(({ connectionId }) => [connectionId, { connectionId, found: 0, resumed: 0, error: "" }]));
  const add = (field) => (connectionId, count) => {
    const row = rows.get(connectionId);
    if (row) row[field] += Number(count || 0);
  };
  return {
    found: add("found"),
    resumed: add("resumed"),
    // The first failure names the cause; later ones usually repeat it.
    error(connectionId, error) {
      const row = rows.get(connectionId);
      if (row && !row.error) row.error = redactUpNextProviderError(error) || "Unknown error";
    },
    list: () => [...rows.values()],
  };
}
