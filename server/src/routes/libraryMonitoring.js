import { isSameOrigin, requireAdmin } from "../utils/auth.js";
import { isDemoMode } from "../utils/demoMode.js";
import { writeAuditLog } from "../db.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { readJson } from "../utils/requestBody.js";
import { describeNetworkFailure } from "../utils/connectionChecks.js";
import { loadMediaConfig, saveConnectionLibraryMonitoring, saveProviderLibraryMonitoring } from "../utils/configStore.js";
import { getConnectionConfig, listEffectiveServerConnections } from "../utils/connectionConfig.js";
import {
  LIBRARY_MONITORING_PROVIDERS,
  PROVIDER_LABELS,
  discoverProviderLibraries,
  getProviderLibrarySelection,
  publicLibraryMonitoringConfig,
  validateLibrarySelectionSave,
} from "../utils/librarySelection.js";

function targetFromPath(path = "") {
  const match = String(path || "").match(/^library-monitoring\/([^/]+?)(?:\/(libraries))?$/i);
  if (!match) return { target: "", action: "" };
  let decoded = match[1];
  try { decoded = decodeURIComponent(match[1]); } catch { /* keep raw */ }
  return { target: decoded.trim(), action: (match[2] || "").toLowerCase() };
}

function resolveMonitoringTarget(config, rawTarget) {
  const target = String(rawTarget || "").trim();
  if (!target) return null;

  const lower = target.toLowerCase();
  const publicAll = publicLibraryMonitoringConfig(config);

  if (LIBRARY_MONITORING_PROVIDERS.includes(lower)) {
    const provider = lower;
    const conn = getConnectionConfig(config, provider);
    const connectionId = String(conn?.connectionId || config?.[provider]?.connectionId || "");
    const providerConfig = config?.[provider]?.baseUrl ? config[provider] : (conn || config?.[provider] || {});
    const selection = getProviderLibrarySelection(config, provider);
    const publicSelection = publicAll.providers[provider];
    return {
      isLegacyProviderTarget: true,
      provider,
      connectionId,
      conn,
      providerConfig,
      selection,
      publicSelection,
    };
  }

  const conn = getConnectionConfig(config, target)
    || listEffectiveServerConnections(config, { includeDisabled: true }).find((entry) => entry.connectionId === target)
    || null;
  if (!conn || !LIBRARY_MONITORING_PROVIDERS.includes(conn.provider)) return null;

  const provider = conn.provider;
  const connectionId = String(conn.connectionId || target);
  const hasStoredConn = Boolean(config?.connections?.[connectionId]);
  const selection = hasStoredConn
    ? getProviderLibrarySelection(config, connectionId)
    : getProviderLibrarySelection(config, provider);
  const publicSelection = publicAll.connections?.[connectionId] || publicAll.providers[provider];

  return {
    isLegacyProviderTarget: false,
    provider,
    connectionId,
    conn,
    providerConfig: conn,
    selection,
    publicSelection,
  };
}

export async function handleLibraryMonitoring(req, res, path = "library-monitoring") {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireAdmin(req, res))) return;

  if (path === "library-monitoring") {
    if (req.method !== "GET") return methodNotAllowed(res);
    const config = await loadMediaConfig();
    return sendJson(res, publicLibraryMonitoringConfig(config), 200, { "Cache-Control": "no-store" });
  }

  const { target, action } = targetFromPath(path);
  if (!target) {
    return sendJson(res, { error: "Unsupported media provider" }, 404);
  }

  if (action === "libraries") {
    if (req.method !== "GET") return methodNotAllowed(res);
    const config = await loadMediaConfig();
    const resolved = resolveMonitoringTarget(config, target);
    if (!resolved) {
      return sendJson(res, { error: "Unsupported media provider or connection" }, 404);
    }
    const { provider, connectionId, conn, providerConfig, selection, publicSelection } = resolved;
    const baseMeta = {
      connectionId,
      provider,
      serverId: String(conn?.serverId || selection.connectionServerId || selection.serverId || ""),
      serverName: String(conn?.serverName || selection.serverName || ""),
      serverOwned: conn?.serverOwned ?? null,
      linkedViaAdmin: Boolean(conn?.linkedViaAdmin),
    };
    if (!selection.connected) {
      return sendJson(res, {
        ...baseMeta,
        connected: false,
        libraries: [],
        unavailableLibraries: [],
        selection: publicSelection,
        error: `${PROVIDER_LABELS[provider]} is not configured or is disabled.`,
      }, 200, { "Cache-Control": "no-store" });
    }
    try {
      const discovered = await discoverProviderLibraries(provider, providerConfig, { lane: "interactive" });
      const liveIds = new Set(discovered.libraries.map((lib) => lib.id));
      const serverMismatch = Boolean(selection.serverId && discovered.serverId && selection.serverId !== discovered.serverId);
      const unavailableLibraries = serverMismatch
        ? []
        : selection.selectedLibraries
          .filter((entry) => !liveIds.has(entry.id))
          .map((entry) => ({ ...entry, unavailable: true }));

      return sendJson(res, {
        ...baseMeta,
        connected: true,
        serverId: discovered.serverId,
        serverName: conn?.serverName || discovered.serverName,
        serverMismatch,
        libraries: discovered.libraries,
        unavailableLibraries,
        selection: publicSelection,
      }, 200, { "Cache-Control": "no-store" });
    } catch (error) {
      // Discovery failure must never erase saved selections or select all.
      // Not a 5xx: those answers are reduced to "Internal server error", which tells the person nothing.
      const label = PROVIDER_LABELS[provider];
      const refused = [401, 403].includes(Number(error?.status)) || /\b(401|403)\b/.test(String(error?.message || ""));
      const why = refused
        ? `${label} refused the saved sign-in. Reconnect it, or check the key.`
        : describeNetworkFailure(error, label, providerConfig?.baseUrl)?.error || `${label} did not return a library list. Check that the server is running.`;
      return sendJson(res, {
        error: `Could not load ${label} libraries. ${why}`,
        ...baseMeta,
        connected: true,
        libraries: [],
        unavailableLibraries: [],
        selection: publicSelection,
      }, 424, { "Cache-Control": "no-store" });
    }
  }

  if (req.method !== "PUT" && req.method !== "POST") return methodNotAllowed(res);
  if (!isSameOrigin(req)) return sendJson(res, { error: "Cross-origin requests are not allowed" }, 403);
  if (isDemoMode()) return sendJson(res, { error: "Public demo is read-only" }, 403);

  let body;
  try {
    body = await readJson(req);
  } catch {
    return sendJson(res, { error: "Invalid JSON body" }, 400);
  }

  const config = await loadMediaConfig();
  const resolved = resolveMonitoringTarget(config, target);
  if (!resolved) {
    return sendJson(res, { error: "Unsupported media provider or connection" }, 404);
  }
  const { isLegacyProviderTarget, provider, connectionId, conn, providerConfig, selection: current } = resolved;

  if (!current.connected) {
    return sendJson(res, { error: `${PROVIDER_LABELS[provider]} is not configured or is disabled.` }, 400);
  }

  // A linked user may be using the administrator's choice (inheritedFromAdmin);
  // the save is still checked against and written over their own stored one.
  const ownRevision = current.ownRevision;
  if (body?.expectedRevision !== undefined && body?.expectedRevision !== null) {
    const expectedRev = Number(body.expectedRevision);
    if (Number.isFinite(expectedRev) && expectedRev !== ownRevision) {
      return sendJson(res, {
        error: "Library monitoring settings changed in another session. Refresh and try again.",
        code: "LIBRARY_SELECTION_CONFLICT",
        currentRevision: ownRevision,
      }, 409);
    }
  }

  try {
    const currentMonitoring = current.inheritedFromAdmin
      ? { revision: ownRevision }
      : (isLegacyProviderTarget
        ? config.libraryMonitoring?.[provider]
        : (conn?.libraryMonitoring || (conn?.isPrimary ? config.libraryMonitoring?.[provider] : {})));
    const { selection } = await validateLibrarySelectionSave({
      provider,
      providerConfig,
      requestedIds: Array.isArray(body?.selectedIds) ? body.selectedIds : null,
      currentMonitoring,
      expectedServerId: body?.serverId || "",
    });
    const saved = isLegacyProviderTarget
      ? saveProviderLibraryMonitoring(provider, selection, { expectedRevision: ownRevision })
      : saveConnectionLibraryMonitoring(connectionId, selection, { expectedRevision: ownRevision, provider });
    writeAuditLog("library-monitoring.updated", {
      ip: req.ip || req.socket?.remoteAddress,
      detail: {
        connectionId,
        provider,
        serverId: saved.serverId,
        revision: saved.revision,
        selectedCount: saved.selectedIds.length,
      },
    });
    const updatedConfig = await loadMediaConfig();
    return sendJson(res, {
      ok: true,
      connectionId,
      provider,
      serverId: saved.serverId || String(conn?.serverId || ""),
      serverName: conn?.serverName || saved.serverName || "",
      serverOwned: conn?.serverOwned ?? null,
      linkedViaAdmin: Boolean(conn?.linkedViaAdmin),
      saved,
      libraryMonitoring: publicLibraryMonitoringConfig(updatedConfig),
    }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    const status = Number(error?.status) || 502;
    return sendJson(res, {
      error: error.message || `Could not save ${PROVIDER_LABELS[provider]} libraries`,
      ...(error?.code ? { code: error.code } : {}),
      ...(error?.invalidIds ? { invalidIds: error.invalidIds } : {}),
      ...(error?.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {}),
    }, status, { "Cache-Control": "no-store" });
  }
}
