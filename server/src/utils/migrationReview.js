import { createHash } from "node:crypto";
import { getMediaConnectionById } from "./mediaConnectionRepo.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { getProviderLibrarySelection } from "./librarySelection.js";
import { storedConnectionCheck } from "./connectionCheckStore.js";
import { canReceiveState, describeSyncRole } from "./syncRoles.js";
import { watchTargetPolicy, TARGET_DECISIONS } from "./watchSyncPolicy.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { listTrackerConnections } from "./trackerConnectionRepo.js";
import { trackerProviderIds } from "./trackers/registry.js";
import { getSiloWritebackConfig } from "./siloSyncRepo.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const names = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo", trakt: "Trakt", simkl: "Simkl" };

function pastedWebhookUrl(connectionId) {
  try { return getSiloWritebackConfig(connectionId, { includeSecret: true })?.webhookUrl || ""; } catch { return ""; }
}

// allowLinked: also accept a server reached through the administrator's account. It has no
// media_connections row of its own, so nothing records a validation date for it.
export function reviewServer(config, conn, { allowLinked = false } = {}) {
  const { provider, connectionId } = conn;
  const key = config.connections?.[connectionId] ? connectionId : provider;
  const selection = getProviderLibrarySelection(config, key);
  const account = conn.isLegacy ? null : getMediaConnectionById(connectionId);
  const linked = allowLinked && conn.linkedViaAdmin === true && conn.status === "connected";
  const reason = !watchedPlayedSyncEnabled() ? "Enable watched sync."
    : conn.disabled || conn.forceSyncEnabled === false ? "Enable this server for sync."
    : !canReceiveState(config, key, "watched") ? "This role does not receive watches."
    : provider === "silo" && !conn.writebackConfigured ? "Configure Silo outbound writeback."
    : !conn.isLegacy && !linked && (!account?.lastValidatedAt || account.status !== "connected") ? "Test or reconnect this account."
    // Details saved with "Save anyway". Manual details never checked, from before checks existed, still work.
    : conn.isLegacy && storedConnectionCheck(provider, conn)?.ok === false ? "Its last connection check failed. Fix its details or test it again."
    : !selection.selectedIds.length ? "Select monitored libraries."
    : watchTargetPolicy({ target: provider, config, connectionId: key, intent: "historical", state: "watched" }).decision !== TARGET_DECISIONS.SEND
      ? "Historical writes are disabled for this server." : "";
  const libraries = selection.selectedIds.map(id => selection.selectedLibraries?.find(lib => String(lib.id) === String(id))?.name || String(id));
  const label = [...new Set([names[provider], conn.serverName, conn.remoteUsername || conn.profileName || conn.profileId].filter(Boolean))].join(" · ");
  const identity = [provider, connectionId, conn.serverId, conn.baseUrl, conn.profileId, conn.remoteUserId, conn.userId,
    account?.remoteUserId, conn.writebackWebhookConnectionId, conn.writebackExternalUserId, selection.selectedIds, conn.sync, reason];
  // Manual Plex credentials can switch profiles on the same server without
  // supplying a user ID. Bind approval to the token only inside the digest.
  if (provider === "plex" && conn.isLegacy) identity.push(conn.token);
  // A pasted Silo webhook has no connection id of its own, so the URL itself is what was approved.
  if (provider === "silo" && conn.writebackConfigured && !conn.writebackWebhookConnectionId) identity.push(pastedWebhookUrl(connectionId));
  const revision = digest(identity);
  return { key: "server:" + connectionId, connectionId, provider, kind: "server", label, revision, reason, libraries, role: describeSyncRole(conn.sync) };
}

export function migrationReview(config, trackers = listTrackerConnections()) {
  const targets = listEffectiveServerConnections(config, { includeDisabled: false })
    .filter(conn => names[conn.provider]).map(conn => reviewServer(config, conn));
  for (const conn of trackers) {
    if (!trackerProviderIds().includes(conn.provider) || conn.status !== "connected") continue;
    targets.push({ key: "tracker:" + conn.provider, provider: conn.provider, kind: "tracker", connectionId: conn.id,
      accountId: conn.remoteUserId, label: [names[conn.provider], conn.remoteUsername].filter(Boolean).join(" · "),
      reason: watchedPlayedSyncEnabled() ? "" : "Enable watched sync." });
  }
  return { targets, revision: digest(targets) };
}

export function confirmedTargets(review, revision, excluded = []) {
  if (review.revision !== revision || !Array.isArray(excluded)) throw new Error("Connections changed. Review your destinations again.");
  const selected = review.targets.filter(t => !excluded.includes(t.key));
  if (selected.some(t => t.reason)) throw new Error("Fix or exclude blocked destinations before continuing.");
  return selected.map(t => ({ ...t, status: "waiting", items: [] }));
}
