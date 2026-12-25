// Removes a media server that was saved with manual details. Those live in the settings
// section for their provider, not in media_connections, so no account is touched here.
import { db, parseJson, toJson } from "../db.js";
import { mergeEnvDefaults } from "./configStore.js";
import { invalidateLibraryMembershipCache, normalizeLibraryMonitoringProvider } from "./librarySelection.js";
import { getMediaConnection } from "./mediaConnectionRepo.js";
import { isNonAdminTenantContext } from "./userContext.js";

const SETTINGS_ID = "mediaConfig";
const DETAIL_FIELDS = ["baseUrl", "url", "token", "apiKey", "api_key", "username", "userId", "disabled"];
const hasServer = (provider, section = {}) => Boolean(section.baseUrl && (provider === "plex" ? section.token : section.apiKey));

// The chosen libraries belonged to the removed server. Keeping them could apply its library
// IDs to the next server connected, so only an account on the same server keeps them.
function remainingLibraries(stored, provider) {
  const current = normalizeLibraryMonitoringProvider(stored.libraryMonitoring?.[provider]);
  const account = getMediaConnection(provider);
  const own = account && stored.connections?.[account.id]?.libraryMonitoring;
  if (own) return own;
  if (account?.serverId && account.serverId === current.serverId) return current;
  return normalizeLibraryMonitoringProvider({ revision: current.revision + 1, updatedAt: Date.now() });
}

/** "removed", "not_found", or "environment" when environment variables would still supply the server. */
export function clearManualServer(provider) {
  if (!["plex", "emby", "jellyfin"].includes(provider)) return "not_found";
  const outcome = db.transaction(() => {
    const stored = parseJson(db.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ID)?.data, {}) || {};
    const section = { ...(stored[provider] || {}) };
    const hadDetails = DETAIL_FIELDS.some((field) => field !== "disabled" && String(section[field] || "").trim());
    for (const field of DETAIL_FIELDS) delete section[field];
    const next = { ...stored, [provider]: { ...section, authMode: "account" } };
    if (!isNonAdminTenantContext() && hasServer(provider, mergeEnvDefaults(next)[provider])) return "environment";
    if (!hadDetails) return "not_found";
    next.libraryMonitoring = { ...(stored.libraryMonitoring || {}), [provider]: remainingLibraries(stored, provider) };
    db.prepare(
      `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    ).run(SETTINGS_ID, toJson(next), Date.now());
    return "removed";
  }).immediate();
  if (outcome === "removed") invalidateLibraryMembershipCache({ provider });
  return outcome;
}
