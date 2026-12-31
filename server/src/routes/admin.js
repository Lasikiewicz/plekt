import { DATA_DIR } from "../paths.js";
import { isInstallAdminPrincipal, requireAdmin } from "../utils/auth.js";
import { createPerUserState } from "../utils/perUserState.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { assertSafeOutboundUrl, sameServerUrl } from "../utils/outbound.js";
import { db, parseJson, toJson, writeAuditLog } from "../db.js";
import { withInheritedLibraryMonitoring } from "../utils/linkedProviderConfig.js";
import { loadMediaConfig, mergeIncomingConfig, publicMediaConfig, saveMediaConfig, validateConfig, getSyncHistory, loadRuntimeState } from "../utils/configStore.js";
import { describeSiloFailure, missingConnectionDetail, runConnectionCheck } from "../utils/connectionChecks.js";
import { CHECKED_SECTIONS, recordConnectionCheck, storedConnectionCheck } from "../utils/connectionCheckStore.js";
import { getConnectionConfig } from "../utils/connectionConfig.js";
import { getMediaConnectionById, resolveConnectedConfigById } from "../utils/mediaConnectionRepo.js";
import { probePlexNotificationSocket } from "../utils/plexNotificationListener.js";
import { jellyfinCredential } from "../utils/jellyfinAuth.js";
import { publicSeerrAccess, resolveSeerr } from "../utils/seerrAccess.js";
import { clearSeerrProxyProblem, readSeerrProxyProblem } from "../utils/seerrMatches.js";
import { probeSiloMonitoringAccess, verifySiloMonitoringKey, verifySiloProfileKey } from "../utils/siloClient.js";
import { probeSiloWebhookAutoConfigureAccess } from "../utils/siloSyncClient.js";
import { pinUnrecordedSeasonSources, readGlobalSeasonSource } from "../utils/seasonSource.js";
import { checkUpNextMirrorEnable, commitUpNextMirrorEnable, publicUpNextMirrors } from "../utils/upNextMirror.js";
import { getCachedShows } from "../utils/dataRepo.js";
import { clearUpNextSyncDraft } from "../utils/onboardingStore.js";
import { isNonAdminTenantContext } from "../utils/userContext.js";
import {
  __resetAppLinkProviderDown,
  clearSeerrMediaStatusCache,
  fetchConfiguredAppLinks,
  mediaFromAppLinksRequest,
  plexMachineIdentifier,
  requestedAppLinkTargets,
} from "../utils/mediaAppLinks.js";

export {
  __resetAppLinkProviderDown,
  fetchConfiguredAppLinks,
  plexMachineIdentifier,
};

const USER_EDITABLE_CONFIG_SECTIONS = new Set([
  "plex", "emby", "jellyfin", "connections", "seerr", "tautulli", "watchlistSync",
  "nowPlaying", "requests", "upNextSync", "ratingSync", "upNextMirrorPreview",
]);

const METADATA_KEY_SECTIONS = ["tmdb", "omdb", "youtube"];
const mayManageSeerr = (principal) => isNonAdminTenantContext(DATA_DIR) || isInstallAdminPrincipal(principal);
const SEERR_OWNER_ONLY = { ok: false, error: "Only the original administrator can see, change or test this Seerr connection.", code: "INSTALL_ADMIN_ONLY" };
/** The settings as this person may see them. Of the shared Seerr, a user given "Make admin" sees only its state. */
function visibleConfig(principal, storedConfig, runtime) {
  const config = { ...publicMediaConfig(storedConfig), upNextMirrors: publicUpNextMirrors(storedConfig, runtime) };
  if (mayManageSeerr(principal)) return config;
  const { configured, disabled, check } = config.seerr;
  return { ...config, seerr: { configured, disabled, statusOnly: true, ...(check ? { check: { ok: check.ok } } : {}) } };
}
const adminOnly = (res) => sendJson(res, { error: "Only the administrator can change shared application settings.", code: "ADMIN_ONLY" }, 403);

/** Runs the check and remembers the result for exactly these details. */
async function checkAndRecord(section, details) {
  const result = await runConnectionCheck(section, details);
  recordConnectionCheck(section, details, result);
  // Testing the administrator's Seerr is how requests for matched users start again after a proxy problem.
  if (section === "seerr" && result.ok && !isNonAdminTenantContext(DATA_DIR)) clearSeerrProxyProblem(details.baseUrl, { evenStopped: true });
  return result;
}

// Checks the connection details in a save before they are stored. Returns null when the save
// may go ahead, else { body, status } to answer with. "save_anyway" skips only the live check:
// missing fields are still refused, and the failed result is kept so the page can show it.
async function checkBeforeSave(config, merged, stored, mode) {
  for (const section of CHECKED_SECTIONS) {
    if (!config[section] || merged[section].disabled) continue;
    if (["plex", "emby", "jellyfin"].includes(section) && merged[section].authMode !== "manual") continue;
    // A blank Seerr address is how a saved Seerr is removed.
    if (section === "seerr" && !merged.seerr.baseUrl && stored.seerr.baseUrl) continue;
    const missing = missingConnectionDetail(section, merged[section]);
    if (missing) return { body: { error: missing, code: "missing" }, status: 400 };
    const known = mode === "save_anyway" ? storedConnectionCheck(section, merged[section]) : null;
    const result = known?.ok === false ? known : await checkAndRecord(section, merged[section]);
    if (!result.ok && mode !== "save_anyway") {
      return { body: { ok: false, saved: false, code: "CONNECTION_CHECK_FAILED", check: { section, code: result.code, error: result.error } }, status: 200 };
    }
  }
  return null;
}

const APPEARANCE_SETTINGS_ID = "appearanceConfig";
const APPEARANCE_DEFAULTS = {
  showLogoArt: true,
  showCast: true,
  showTrailers: true,
  showReviews: true,
  showImages: true,
  showRelated: true,
  hideLinks: false,
  textScale: 100,
};

function syncConnectionNamesToRepo(connections = {}) {
  if (!connections || typeof connections !== "object" || Array.isArray(connections)) return;
  const now = Date.now();
  for (const [rawId, entry] of Object.entries(connections)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (entry.serverName === undefined) continue;
    const connId = String(entry.connectionId || rawId || "").trim();
    if (!connId || connId.startsWith("linked:") || connId.startsWith("legacy:")) continue;
    const nextName = String(entry.serverName || "").trim().slice(0, 200);
    if (!nextName) continue;
    const existing = getMediaConnectionById(connId);
    if (!existing || existing.serverName === nextName) continue;
    db.prepare("UPDATE media_connections SET server_name = ?, updated_at = ? WHERE id = ?").run(nextName, now, connId);
  }
}

export async function handleAppearance(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!(await requireAdmin(req, res))) return;

  if (req.method === "GET") {
    const row = db.prepare("SELECT data FROM settings WHERE id = ?").get(APPEARANCE_SETTINGS_ID);
    const stored = parseJson(row?.data, {}) || {};
    return sendJson(res, { appearance: { ...APPEARANCE_DEFAULTS, ...stored } });
  }

  if (req.method === "POST") {
    const body = await readJson(req);
    const merged = { ...APPEARANCE_DEFAULTS };
    for (const key of Object.keys(APPEARANCE_DEFAULTS)) {
      if (typeof APPEARANCE_DEFAULTS[key] === "boolean" && typeof body[key] === "boolean") merged[key] = body[key];
    }
    if (Number.isFinite(Number(body.textScale))) merged.textScale = Math.min(130, Math.max(100, Number(body.textScale)));
    db.prepare(
      `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ).run(APPEARANCE_SETTINGS_ID, toJson(merged), Date.now());
    return sendJson(res, { ok: true, appearance: merged });
  }

  return methodNotAllowed(res);
}

export async function handleConfig(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;

  if (req.method === "GET") {
    const runtime = await loadRuntimeState();
    // A linked user's inherited library choice is shown as enforced.
    const storedConfig = await withInheritedLibraryMonitoring(await loadMediaConfig({ resolveConnections: false }), loadMediaConfig);
    const access = await resolveSeerr(principal);
    const config = visibleConfig(principal, storedConfig, runtime);
    // Only the owner of the shared Seerr can do something about the proxy in front of it.
    if (access.mode === "own" && !isNonAdminTenantContext(DATA_DIR)) config.seerr.proxyProblem = readSeerrProxyProblem(access.seerr.baseUrl);
    return sendJson(res, {
      config,
      seerr: publicSeerrAccess(access),
      history: await getSyncHistory(),
      lastCron: runtime.lastCronExecution || null,
      lastWebhook: runtime.lastWebhookReceived || null,
    });
  }

  if (req.method === "POST") {
    const { connectionCheck, ...config } = await readJson(req);
    if (principal.role !== "admin") {
      const requestedSections = Object.keys(config || {});
      if (requestedSections.some((section) => !USER_EDITABLE_CONFIG_SECTIONS.has(section))) {
        return adminOnly(res);
      }
    }
    if (config.seerr !== undefined && !mayManageSeerr(principal)) return sendJson(res, SEERR_OWNER_ONLY, 403);
    // Validate the merged result (stored + incoming) so a save that leaves a key
    // field blank — because the browser never receives stored secrets — still
    // satisfies required-credential checks. Only sections present in the request
    // are validated, matching the previous per-section semantics.
    const merged = await mergeIncomingConfig(config);
    const toValidate = {};
    for (const section of ["plex", "emby", "jellyfin", "connections", "seerr", "tautulli", "tuning", "pacing", "ratingSync", "watchlistSync", "upNextSync", "nowPlaying"]) {
      if (config[section]) toValidate[section] = merged[section];
    }
    const errors = validateConfig(toValidate);
    if (errors.length) return sendJson(res, { error: "Invalid configuration", details: errors }, 400);
    const mirrorApproval = await checkUpNextMirrorEnable(config);
    if (!mirrorApproval.ok) return sendJson(res, { error: "Mirror needs an accepted preview for this server. A preview is valid for 5 minutes, so save again to see a new one.", code: "MIRROR_PREVIEW_REQUIRED" }, 409);
    if (["required", "save_anyway"].includes(connectionCheck)) {
      const stopped = await checkBeforeSave(config, merged, await loadMediaConfig({ resolveConnections: false }), connectionCheck);
      if (stopped) return sendJson(res, stopped.body, stopped.status);
    }
    const previousSeasonSource = readGlobalSeasonSource();
    await saveMediaConfig(config);
    syncConnectionNamesToRepo(config.connections);
    await commitUpNextMirrorEnable(mirrorApproval.enabling, mirrorApproval.current, mirrorApproval.disabling);
    // Connecting or re-pointing a media server changes what can be found, so a
    // remembered "not in any library" answer must not outlive the change.
    clearEmptyAppLinksCache();
    clearSeerrMediaStatusCache();
    // A saved choice replaces the one setup was holding until Import & sync.
    if (config.upNextSync?.enabled !== undefined) clearUpNextSyncDraft();
    if (readGlobalSeasonSource() !== previousSeasonSource) {
      // Shows already on screen keep their season structure. Only shows read after this change follow the new default.
      pinUnrecordedSeasonSources((await getCachedShows()).map((show) => show.tvdb_id));
    }
    writeAuditLog("settings.saved", { ip: req.ip || req.socket?.remoteAddress });
    const storedConfig = await withInheritedLibraryMonitoring(await loadMediaConfig({ resolveConnections: false }), loadMediaConfig);
    return sendJson(res, { ok: true, config: visibleConfig(principal, storedConfig, await loadRuntimeState()) });
  }

  return methodNotAllowed(res);
}

// Only an empty app-link result is cached, and only briefly. A positive result
// stays uncached because library paths or item IDs can change.
const EMPTY_APP_LINKS_TTL_MS = 60_000;
const emptyAppLinksCaches = createPerUserState(() => new Map(), { maxEntries: 8 });

function appLinksLookupKey(media = {}, targets = "") {
  const ids = media.ids || {};
  return JSON.stringify([
    String(media.type || ""),
    String(ids.imdb || ""),
    String(ids.tmdb || ""),
    String(ids.tvdb || ""),
    String(media.title || "").trim().toLowerCase(),
    media.season ?? "",
    media.episode ?? "",
    String(targets || "").trim(),
  ]);
}

export function clearEmptyAppLinksCache() {
  emptyAppLinksCaches().clear();
}

export async function handleMediaAppLinks(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const media = await mediaFromAppLinksRequest(req);
  if (!media.title && !media.ids?.imdb && !media.ids?.tmdb && !media.ids?.tvdb) {
    return sendJson(res, { ok: false, error: "A title or external ID is required." }, 400);
  }

  const lookupKey = appLinksLookupKey(media, req.query.targets);
  const cachedEmptyAt = emptyAppLinksCaches().get(lookupKey);
  if (cachedEmptyAt !== undefined) {
    if (Date.now() - cachedEmptyAt < EMPTY_APP_LINKS_TTL_MS) {
      return sendJson(res, { ok: true, links: [] }, 200, { "Cache-Control": "no-store" });
    }
    emptyAppLinksCaches().delete(lookupKey);
  }

  const config = await loadMediaConfig();
  const { links, partial } = await fetchConfiguredAppLinks(config, media, requestedAppLinkTargets(req.query.targets));
  if (partial) {
    // A skipped or failed server may hold this title, so the empty answer is
    // not final; the client also refreshes a partial answer sooner.
    return sendJson(res, { ok: true, links, partial: true }, 200, { "Cache-Control": "no-store" });
  }
  if (!links.length) {
    // Bound the map so a long browsing session cannot grow it without limit.
    if (emptyAppLinksCaches().size >= 500) {
      const oldest = emptyAppLinksCaches().keys().next().value;
      if (oldest !== undefined) emptyAppLinksCaches().delete(oldest);
    }
    emptyAppLinksCaches().set(lookupKey, Date.now());
  }
  return sendJson(res, { ok: true, links }, 200, { "Cache-Control": "no-store" });
}

function credentialForTarget(type, source = {}) {
  if (type === "plex") return String(source?.token || source?.serverCredential || source?.credential || "");
  if (type === "jellyfin") return jellyfinCredential(source);
  return String(source?.apiKey || source?.credential || "");
}

export async function handleTestConnection(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;
  const body = await readJson(req);
  const started = Date.now();
  const connectionId = String(body.connectionId || "").trim();
  let type = String(body.type || body.provider || "").toLowerCase();
  let baseUrl = String(body.url || body.baseUrl || "").replace(/\/+$/, "");
  let token = String(body.token || body.apiKey || "");
  let monitoringApiKey = String(body.monitoringApiKey || "").trim();
  let savedSource = null;
  const serviceCheck = !connectionId && CHECKED_SECTIONS.includes(type) && !["plex", "emby", "jellyfin"].includes(type);
  if (serviceCheck && METADATA_KEY_SECTIONS.includes(type) && principal.role !== "admin") return adminOnly(res);
  if (type === "seerr" && !mayManageSeerr(principal)) return sendJson(res, SEERR_OWNER_ONLY, 403);

  // The browser never receives stored secrets, so the settings form may submit a
  // blank token for an already-configured server — fall back to the saved credential.
  // The saved token only ever goes to the saved server: a blank token with any
  // other URL is refused, so a caller cannot have it sent to an address of their
  // choosing (app audit, 5 November 2026).
  if (connectionId || ((!token || !baseUrl) && (serviceCheck || ["plex", "emby", "jellyfin", "silo"].includes(type)))) {
    let config;
    try {
      config = await loadMediaConfig();
    } catch (error) {
      return sendJson(res, { ok: false, error: `${type === "plex" ? "Plex account" : (type || "Media")} credential unavailable: ${error.message || error}` }, 502);
    }
    if (connectionId) {
      savedSource = getConnectionConfig(config, connectionId) || resolveConnectedConfigById(connectionId);
      if (!savedSource && (!type || !baseUrl || !token)) {
        return sendJson(res, { ok: false, error: "Media connection not found" }, 404);
      }
      if (savedSource && !type) type = String(savedSource.provider || "").toLowerCase();
    } else {
      savedSource = type === "silo" ? getConnectionConfig(config, "silo") : (config?.[type] || null);
    }
    if (savedSource) {
      const savedBaseUrl = String(savedSource.baseUrl || "").replace(/\/+$/, "");
      // A service with no saved key has nothing to protect; it is asked for its key below.
      const protectsKey = !serviceCheck || credentialForTarget(type, savedSource);
      if (!body.token && !body.apiKey && baseUrl && protectsKey && !sameServerUrl(baseUrl, savedBaseUrl)) {
        return sendJson(res, {
          ok: false,
          error: "Enter the token to test a server URL that differs from the saved one.",
          code: "TOKEN_REQUIRED_FOR_NEW_URL",
        }, 400);
      }
      token = token || credentialForTarget(type, savedSource);
      if (type === "silo" && !monitoringApiKey && body.clearMonitoringKey !== true && (!baseUrl || sameServerUrl(baseUrl, savedBaseUrl))) {
        monitoringApiKey = String(savedSource.serverCredential || (!savedSource.monitoringViaPrimaryKey ? savedSource.monitoringApiKey : "") || "").trim();
      }
      baseUrl = baseUrl || savedBaseUrl;
    }
  }
  if (type !== "silo" && CHECKED_SECTIONS.includes(type)) {
    // A typed key belongs to whoever the form names. The saved user goes only with the saved key.
    const userId = String(body.userId || (body.token || body.apiKey ? "" : savedSource?.userId || savedSource?.remoteUserId) || "").trim();
    const details = { baseUrl, key: token, userId };
    const missing = missingConnectionDetail(type, details);
    if (missing) return sendJson(res, { ok: false, error: missing, code: "missing" }, 400);
    // Only manual details keep a result; an account connection has its own status.
    const result = connectionId ? await runConnectionCheck(type, details) : await checkAndRecord(type, details);
    return sendJson(res, { ...result, elapsedMs: Date.now() - started, ...(connectionId ? { connectionId } : {}) });
  }
  if (!type || !baseUrl || !token) return sendJson(res, { ok: false, error: "type, url, and token are required" }, 400);

  try {
    const parsedBase = new URL(baseUrl);
    if (!["http:", "https:"].includes(parsedBase.protocol)) {
      return sendJson(res, { ok: false, error: "Only http and https URLs are allowed" }, 400);
    }
    assertSafeOutboundUrl(baseUrl, { label: "Server URL" });
  } catch (error) {
    return sendJson(res, { ok: false, error: error.message || "Invalid URL" }, 400);
  }

  if (type === "silo") {
    const profileId = String(body.profileId || savedSource?.profileId || savedSource?.userId || savedSource?.remoteUserId || "").trim();
    try {
      const verified = await verifySiloProfileKey(baseUrl, token, { lane: "interactive", profileId });
      let monitoringOk = null;
      let monitoringViaPrimaryKey = false;
      const hasSeparateMonitoringKey = Boolean(monitoringApiKey);
      const [writebackProbe] = await Promise.all([
        probeSiloWebhookAutoConfigureAccess({
          baseUrl,
          apiKey: token,
          profileId: verified.profileId,
        }).catch(() => ({
          available: false,
          canAutoConfigure: false,
          reason: "error",
        })),
        monitoringApiKey
          ? verifySiloMonitoringKey(
              baseUrl,
              monitoringApiKey,
              { expectedServerId: verified.serverId, accountId: verified.accountId, profileId: verified.profileId },
              { lane: "interactive" },
            ).then(() => { monitoringOk = true; })
          : probeSiloMonitoringAccess(
              baseUrl,
              token,
              { expectedServerId: verified.serverId, accountId: verified.accountId, profileId: verified.profileId },
              { lane: "interactive" },
            ).then((detected) => {
              if (detected) {
                monitoringOk = true;
                monitoringViaPrimaryKey = true;
              }
            }),
      ]);
      const hasMonitoringKey = Boolean(hasSeparateMonitoringKey || monitoringViaPrimaryKey);
      return sendJson(res, {
        ok: true,
        detail: monitoringViaPrimaryKey ? "Silo profile verified (monitoring included)" : "Silo profile verified",
        serverName: verified.serverName,
        serverId: verified.serverId,
        serverVersion: verified.serverVersion,
        profileName: verified.profileName,
        profileId: verified.profileId,
        hasMonitoringKey,
        hasSeparateMonitoringKey,
        monitoringViaPrimaryKey,
        monitoringOk,
        writebackAutoAvailable: Boolean(writebackProbe?.canAutoConfigure),
        writebackCheckReason: writebackProbe?.reason || "unknown",
        libraries: Array.isArray(verified.libraries) ? verified.libraries : [],
        elapsedMs: Date.now() - started,
        ...(connectionId ? { connectionId } : {}),
      });
    } catch (error) {
      if (error?.code === "SILO_PROFILE_REQUIRED") {
        return sendJson(res, {
          ok: true,
          needsProfileSelection: true,
          profiles: Array.isArray(error.profiles) ? error.profiles : [],
          detail: "API key verified — select a Silo profile below",
          elapsedMs: Date.now() - started,
          ...(connectionId ? { connectionId } : {}),
        });
      }
      const failure = describeSiloFailure(error, baseUrl);
      return sendJson(res, {
        ok: false,
        error: failure.error,
        code: failure.code,
        elapsedMs: Date.now() - started,
      }, [400, 401, 403, 409].includes(failure.status) ? failure.status : 200);
    }
  }
  return sendJson(res, { ok: false, error: "Unsupported connection type" }, 400);
}

// Probes the Plex realtime notification WebSocket — the channel that powers event-driven
// unwatch detection. Accepts URL/token or connectionId in the body, falling back to the
// saved Plex config.
export async function handleTestPlexNotifications(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req).catch(() => ({}));
  const connectionId = String(body.connectionId || "").trim();
  let baseUrl = String(body.url || body.baseUrl || "").replace(/\/+$/, "");
  let token = String(body.token || body.apiKey || "");
  let clientIdentifier = "";

  if (connectionId || !baseUrl || !token) {
    const config = await loadMediaConfig().catch(() => null);
    let savedPlex = config?.plex || null;
    if (connectionId) {
      savedPlex = getConnectionConfig(config, connectionId) || resolveConnectedConfigById(connectionId);
      if (!savedPlex) return sendJson(res, { ok: false, error: "Plex connection not found" }, 404);
      if (savedPlex.provider && savedPlex.provider !== "plex") {
        return sendJson(res, { ok: false, error: "Connection is not a Plex server" }, 400);
      }
    }
    const savedBaseUrl = String(savedPlex?.baseUrl || "").replace(/\/+$/, "");
    // The saved token only ever goes to the saved server (same rule as handleTestConnection).
    if (!token && baseUrl && !sameServerUrl(baseUrl, savedBaseUrl)) {
      return sendJson(res, {
        ok: false,
        error: "Enter the token to test a server URL that differs from the saved one.",
        code: "TOKEN_REQUIRED_FOR_NEW_URL",
      }, 400);
    }
    baseUrl = baseUrl || savedBaseUrl;
    token = token || credentialForTarget("plex", savedPlex);
    clientIdentifier = String(savedPlex?.clientIdentifier || config?.plex?.clientIdentifier || "");
  }

  if (!baseUrl || !token) {
    return sendJson(res, { ok: false, error: "Plex URL and token are required" }, 400);
  }
  try {
    assertSafeOutboundUrl(baseUrl, { label: "Plex URL" });
  } catch (error) {
    return sendJson(res, { ok: false, error: error.message || "Invalid URL" }, 400);
  }

  const result = await probePlexNotificationSocket({ baseUrl, token, clientIdentifier });
  // A socket error can quote the address it tried, which carries the token.
  const leaks = [token, encodeURIComponent(token)].some((value) => String(result.error || "").includes(value));
  return sendJson(res, { ...result, ...(leaks ? { error: "The WebSocket connection failed." } : {}), ...(connectionId ? { connectionId } : {}) });
}
