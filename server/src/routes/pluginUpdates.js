import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { dismissPluginUpdate, notePluginWebhook, pluginUpdateStatus, recheckInstalledPlugin } from "../utils/pluginUpdates.js";
import { extractRequestedConnectionId } from "../utils/webhookConnectionScope.js";
import { pluginEventFeedStatus, recheckPluginEventFeed } from "../utils/pluginEventFeed.js";
import { listMediaConnections } from "../utils/mediaConnectionRepo.js";
import { ADMIN_ROLE } from "../utils/tenancy.js";

// An added (non-admin) Plekt user's session runs in that user's own context, so the
// status above is already theirs. Decision 13 (plan/active/shared-server-live-events):
// such a user sees status for their own connections only, so the answer is also
// narrowed to the connection ids they own (their media connections and legacy
// single-server entries). Admin-linked connections and the provider-wide
// `installed` field (an admin API detail) are left out.
export function scopePluginStatusForUser(status = {}, ownConnectionIds = []) {
  const own = new Set(ownConnectionIds.map((id) => String(id || "").trim()).filter(Boolean));
  const mine = (id) => own.has(String(id || "")) || String(id || "").startsWith("legacy:");
  const pick = (map) => Object.fromEntries(Object.entries(map && typeof map === "object" ? map : {}).filter(([id]) => mine(id)));
  return {
    updates: (Array.isArray(status.updates) ? status.updates : []).filter((item) => item?.connectionId && own.has(String(item.connectionId))),
    serverPlugins: pick(status.serverPlugins),
    eventFeeds: pick(status.eventFeeds),
  };
}

// GET plugin-updates[?refresh=1]: outdated Plekt Emby/Jellyfin plugins for this account;
// refresh re-checks GitHub early (at most once a minute), used when Media Servers opens.
// eventFeeds: per connection plugin event feed state (utils/pluginEventFeed.js).
// POST plugin-updates/dismiss { provider, version }: hide that version's notice.
// POST plugin-updates/recheck { provider, connectionId? }: read the installed version from
// that one server (Media Servers card Recheck), or from every server of the provider.
// Both refresh=1 and recheck also wake this user's waiting plugin event feed loops.
export async function handlePluginUpdates(req, res, path) {
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  if (path === "plugin-updates") {
    if (req.method !== "GET") return methodNotAllowed(res);
    const refresh = String(req.query?.refresh || "") === "1";
    // Media Servers opening also asks waiting plugin event feeds to check again now.
    if (refresh) recheckPluginEventFeed();
    const eventFeeds = await pluginEventFeedStatus();
    const status = await pluginUpdateStatus({ refresh, eventFeeds });
    const full = { ...status, eventFeeds };
    if (principal.role === ADMIN_ROLE) return sendJson(res, full);
    const ownIds = listMediaConnections({ includeDisabled: true }).map((conn) => conn.id || conn.connectionId);
    return sendJson(res, scopePluginStatusForUser(full, ownIds));
  }
  if (req.method !== "POST") return methodNotAllowed(res);
  const body = await readJson(req).catch(() => ({}));
  if (path === "plugin-updates/recheck") {
    const connectionId = String(body?.connectionId || "").trim();
    recheckPluginEventFeed({ connectionId });
    const result = await recheckInstalledPlugin(String(body?.provider || ""), connectionId ? { connectionId } : {});
    return sendJson(res, result, result.error ? 400 : 200);
  }
  if (path !== "plugin-updates/dismiss") return sendJson(res, { error: "Not found" }, 404);
  const ok = await dismissPluginUpdate(String(body?.provider || ""), body?.version);
  return sendJson(res, ok ? { ok: true } : { error: "Unknown plugin or version" }, ok ? 200 : 400);
}

// After an accepted webhook, record the reporting plugin's version. The body is
// already buffered, so re-reading it is cheap; non-JSON bodies are ignored.
export function notePluginWebhookRequest(req) {
  const connectionId = extractRequestedConnectionId(req);
  readJson(req).then((json) => notePluginWebhook(json, connectionId ? { connectionId } : {})).catch(() => null);
}
