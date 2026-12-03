import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { dismissPluginUpdate, notePluginWebhook, pluginUpdateStatus, recheckInstalledPlugin } from "../utils/pluginUpdates.js";
import { extractRequestedConnectionId } from "../utils/webhookConnectionScope.js";

// GET plugin-updates[?refresh=1]: outdated Plekt Emby/Jellyfin plugins for this account;
// refresh re-checks GitHub early (at most once a minute), used when Settings > Webhooks opens.
// POST plugin-updates/dismiss { provider, version }: hide that version's notice.
// POST plugin-updates/recheck { provider }: read the installed version from the server.
export async function handlePluginUpdates(req, res, path) {
  if (!(await requireAdmin(req, res))) return;
  if (path === "plugin-updates") {
    if (req.method !== "GET") return methodNotAllowed(res);
    return sendJson(res, await pluginUpdateStatus({ refresh: String(req.query?.refresh || "") === "1" }));
  }
  if (req.method !== "POST") return methodNotAllowed(res);
  const body = await readJson(req).catch(() => ({}));
  if (path === "plugin-updates/recheck") {
    const result = await recheckInstalledPlugin(String(body?.provider || ""));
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
