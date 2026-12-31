import { UNKNOWN_WATCH_DATE_CHOICES, normalizeUnknownWatchDate } from "../utils/unknownWatchDate.js";
import { requireAdmin } from "../utils/auth.js";
import { resolveSeerr } from "../utils/seerrAccess.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { writeAuditLog } from "../db.js";
import {
  getOnboardingState,
  saveOnboardingState,
  completeOnboarding,
  restartOnboarding,
  CURRENT_ONBOARDING_VERSION,
  trackerImportState,
} from "../utils/onboardingStore.js";
import { countTrackerItemStates, getTrackerConnection } from "../utils/trackerConnectionRepo.js";
import { countWatchHistoryRows } from "../utils/dataRepo.js";
import { loadMediaConfig, publicMediaConfig, activeSyncOperation, loadRuntimeState } from "../utils/configStore.js";
import { getConnectionConfig } from "../utils/connectionConfig.js";
import { getMediaConnectionById, listMediaConnections } from "../utils/mediaConnectionRepo.js";
import { tvdbBuiltInAvailable } from "../utils/tvdbGateway.js";
import { fanartBuiltInAvailable } from "../utils/fanartGateway.js";
import { startServerImport, cancelServerImport, startTrackerImport, cancelTrackerImport } from "../utils/onboardingImportCoordinator.js";
import { startSiloSetupImport, cancelSiloSetupImport } from "../utils/siloSetupImport.js";
import { getTrackerAdapter, trackerProviderIds } from "../utils/trackers/registry.js";
import { migrationReview } from "../utils/migrationReview.js";
import { armInitialSync } from '../utils/initialOutwardSync.js';
import { assertInitialImportsOpen, readInitialSyncHeader, patchInitialSync, setupImportsSettled } from '../utils/initialSyncStore.js';
import { listPendingManualWatchReviews } from "../utils/manualWatchReview.js";

const MEDIA_SERVERS = ["plex", "emby", "jellyfin"];
const CONNECTION_PROVIDERS = [...MEDIA_SERVERS, "silo"];

export function pendingManualWatchReviewsByConnection(connections = []) {
  // Seed every media-server connection at 0 so a cleared queue is an explicit
  // zero (Needs review can dismiss) rather than a missing key.
  const counts = {};
  for (const connection of Array.isArray(connections) ? connections : []) {
    const connectionId = String(connection?.connectionId || "").trim();
    const provider = String(connection?.provider || "").trim().toLowerCase();
    if (!connectionId || connectionId.startsWith("legacy:")) continue;
    if (!MEDIA_SERVERS.includes(provider)) continue;
    counts[connectionId] = 0;
  }
  for (const review of listPendingManualWatchReviews()) {
    const connectionId = String(review.connectionId || review.connection_id || "").trim();
    if (!connectionId) continue;
    counts[connectionId] = (counts[connectionId] || 0) + 1;
  }
  return counts;
}

function serverSummary(provider, config) {
  const section = config[provider] || {};
  const connection = section.connection || null;
  return {
    provider,
    connected: Boolean(connection),
    status: connection?.status || (section.configured ? "saved" : "not_configured"),
    serverName: connection?.serverName || "",
    baseUrl: section.baseUrl || "",
    remoteUsername: connection?.remoteUsername || "",
    tested: Boolean(connection?.lastValidatedAt),
  };
}

// The first-run tracker step lists only trackers whose sync is switched on
// (the registry); a gated tracker joins automatically once it is enabled.
function trackerSummary(provider) {
  const connection = getTrackerConnection(provider);
  return {
    provider,
    label: getTrackerAdapter(provider).label || provider,
    connected: Boolean(connection && connection.status === "connected"),
    username: connection?.username || "",
    baselineComplete: Boolean(connection?.baselineComplete),
    preferEarlierWatchedDate: connection?.preferEarlierWatchedDate !== false,
    syncDirection: connection?.syncDirection || null,
    initialSync: connection?.initialSync || null,
  };
}

function checklistItems(state, { servers, trackers, tmdbConfigured, seerrConfigured, hasBackup, webhookAckCount }) {
  const items = [];
  if (!tmdbConfigured) items.push({ id: "connect_tmdb", label: "Connect TMDB", href: "/settings/metadata" });
  for (const server of servers) {
    if (server.connected && server.provider !== "plex" && !state.acknowledgements.webhooks?.[server.provider]) {
      items.push({ id: `webhooks_${server.provider}`, label: `Set up webhooks for ${server.serverName || server.provider}`, href: "/settings/media-servers#setup-guides" });
    }
    if (server.connected && state.backgroundImports.servers?.[server.provider]?.enabled === false) {
      items.push({ id: `import_${server.provider}`, label: `Import watched status from ${server.serverName || server.provider}`, href: "/settings/sync#sync-tools-full-sync" });
    }
  }
  if (!trackers.some((tracker) => tracker.connected) && (state.acknowledgements.trackersSkipped || ["overview", "claim", "trackers"].includes(state.currentStep))) {
    items.push({ id: "connect_tracker", label: "Connect a watch tracker", href: "/settings/import" });
  }
  if (!seerrConfigured) items.push({ id: "configure_seerr", label: "Configure Seerr", href: "/settings/seerr" });
  if (!hasBackup) items.push({ id: "create_backup", label: "Create an encrypted backup", href: "/settings/backups" });
  items.push({ id: "store_credential_key", label: "Store your credential-vault key somewhere safe", href: "/settings/backups", dismissible: true });
  void webhookAckCount;
  return items;
}

function connectionSummaries(config = {}) {
  const activeById = new Map(listMediaConnections({ includeDisabled: true }).map((entry) => [entry.id, entry]));
  const connections = [];
  const coveredProviders = new Set();
  for (const [id, entry] of Object.entries(config?.connections || {})) {
    if (!entry || !CONNECTION_PROVIDERS.includes(entry.provider)) continue;
    const connectionId = String(entry.connectionId || id).trim();
    if (!connectionId) continue;
    const active = activeById.get(connectionId) || null;
    const connected = Boolean(entry.configured && !entry.disabled && entry.status !== "disabled");
    if (connected) coveredProviders.add(entry.provider);
    connections.push({
      connectionId,
      provider: entry.provider,
      serverId: String(entry.serverId || active?.serverId || ""),
      serverName: String(entry.serverName || active?.serverName || ""),
      serverOwned: typeof entry.serverOwned === "boolean" ? entry.serverOwned : (active?.serverOwned ?? null),
      connected,
      status: String(entry.status || (entry.configured ? "saved" : "not_configured")),
      baseUrl: String(entry.baseUrl || ""),
      remoteUsername: String(entry.remoteUsername || active?.remoteUsername || ""),
      tested: Boolean(active?.lastValidatedAt),
    });
  }
  for (const provider of MEDIA_SERVERS) {
    const section = config?.[provider];
    if (!section?.configured || coveredProviders.has(provider)) continue;
    if (connections.some((entry) => entry.provider === provider && entry.connected)) continue;
    connections.push({
      connectionId: `legacy:${provider}`,
      provider,
      serverId: String(section.serverId || ""),
      serverName: String(section.serverName || ""),
      serverOwned: typeof section.serverOwned === "boolean" ? section.serverOwned : null,
      connected: Boolean(!section.disabled),
      status: section.disabled ? "disabled" : "saved",
      baseUrl: String(section.baseUrl || ""),
      remoteUsername: String(section.connection?.remoteUsername || ""),
      tested: Boolean(section.connection?.lastValidatedAt),
    });
  }
  connections.sort((a, b) => (
    CONNECTION_PROVIDERS.indexOf(a.provider) - CONNECTION_PROVIDERS.indexOf(b.provider)
    || a.serverName.localeCompare(b.serverName)
    || a.connectionId.localeCompare(b.connectionId)
  ));
  return connections;
}

// Once the compare is done, the apply loop reports done of total. A run a
// restart interrupted can still read "running"; it is not this import's
// progress (its old start time made the estimate say hours).
export function trackerImportProgress(importState, fullSync) {
  if (fullSync?.status !== "running" || fullSync.phase !== "import" || !(Number(fullSync.total) > 0)) return null;
  if (importState?.startedAt && !(Number(fullSync.startedAt) >= Number(importState.startedAt))) return null;
  return { done: Number(fullSync.done) || 0, total: Number(fullSync.total), startedAt: Number(fullSync.startedAt) || null };
}

export async function handleSetupStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;

  const state = getOnboardingState();
  const fullConfig = await loadMediaConfig({ resolveConnections: false });
  const config = publicMediaConfig(fullConfig);
  const servers = MEDIA_SERVERS.map((provider) => serverSummary(provider, config));
  const connections = connectionSummaries(config);
  const trackers = trackerProviderIds().map(trackerSummary);
  const watchHistoryCount = await countWatchHistoryRows();
  const runtime = await loadRuntimeState();

  const items = checklistItems(state, {
    servers,
    connections,
    trackers,
    tmdbConfigured: Boolean(config.tmdb?.configured),
    // The administrator's Seerr is enough: a user with it has nothing to set up.
    seerrConfigured: (await resolveSeerr(principal)).mode !== "none",
    hasBackup: false,
  });

  // A tracker import's itemCount is otherwise only as fresh as its last
  // in-process update - which for Trakt's reconcile pass can be long between
  // writes (see onboardingImportCoordinator.js). Report what's actually on file
  // for anything still "importing", so the UI shows real, moving progress.
  // Media-server pulls report their own per-title counts as they go.
  const backgroundImports = {
    ...state.backgroundImports,
    trackers: Object.fromEntries(trackers.map(({ provider }) => {
      const importState = trackerImportState(state, provider);
      if (importState.status !== "importing") return [provider, importState];
      const progress = trackerImportProgress(importState, getTrackerConnection(provider)?.fullSync);
      return [provider, { ...importState, itemCount: countTrackerItemStates(provider), progress }];
    })),
  };

  // Account connections keep their credentials in the vault, so the review needs
  // the resolved config: the same one Continue checks its revision against.
  const reviewing = state.initialSyncEligible && state.runState === "in_progress";
  return sendJson(res, {
    migrationReview: reviewing ? migrationReview(await loadMediaConfig()) : null,
    onboarding: {
      initialSyncEligible: state.initialSyncEligible && state.runState === "in_progress",
      version: state.version,
      currentOnboardingVersion: CURRENT_ONBOARDING_VERSION,
      runState: state.runState,
      currentStep: state.currentStep,
      accountClaimed: state.accountClaimed,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      acknowledgements: state.acknowledgements,
      backgroundImports,
      pendingManualWatchReviewsByConnection: pendingManualWatchReviewsByConnection(connections),
      pushSync: state.pushSync,
      checklistDismissedAt: state.checklistDismissedAt,
      ctaDismissedAt: state.ctaDismissedAt,
    },
    servers,
    connections,
    trackers,
    metadata: {
      tmdbConfigured: Boolean(config.tmdb?.configured),
      builtInAvailable: { tvdb: tvdbBuiltInAvailable(), fanart: fanartBuiltInAvailable() },
    },
    seerr: {
      configured: Boolean(config.seerr?.configured),
    },
    options: {
      watchImportMode: config.tuning?.watchImportMode || null,
      plexHistoricalWatchedSync: config.tuning?.plexHistoricalWatchedSync?.value !== false,
      fastLocalPacing: config.pacing?.profile === "fast",
      upNextSync: config.upNextSync?.enabled !== false,
      // Picked in setup, not in force until Continue on Import & sync: saving it asks for an Up Next push at once.
      upNextSyncDraft: typeof state.acknowledgements?.upNextSyncDraft === "boolean" ? state.acknowledgements.upNextSyncDraft : null,
      unknownWatchDate: normalizeUnknownWatchDate(state.acknowledgements?.unknownWatchDate),
    },
    watchHistoryCount,
    pushSyncAvailable: watchHistoryCount > 0 && (servers.some((s) => s.tested) || connections.some((c) => c.tested)),
    syncLocked: Boolean(activeSyncOperation(runtime)),
    checklist: state.checklistDismissedAt ? [] : items,
  });
}

export async function handleSetupStep(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req).catch(() => ({}));
  if(body.startInitialSync===true) {
    const state=getOnboardingState();
    // A user's own data (Settings > Users) is never claimed, so its runState stays
    // "not_started" through the wizard. Continue must still advance there;
    // armInitialSync() arms nothing for a run that is not eligible.
    if(state.currentStep!=='imports'||state.runState==='completed')return sendJson(res,{error:'Initial sync starts from Import & sync during setup',code:'INITIAL_SYNC_NOT_AVAILABLE'},409);
    // Nothing goes out until every chosen import is in Plekt.
    if(state.initialSyncEligible&&!setupImportsSettled(state))return sendJson(res,{error:'Finish, retry or skip every import before continuing.',code:'IMPORTS_NOT_SETTLED'},409);
    try { await armInitialSync({ revision: body.revision, excluded: body.excluded, requireReview: true }); }
    catch (error) { return sendJson(res, { error: error.message }, 409); }
  }
  const patch = {};
  if (body.migration && typeof body.migration === "object") {
    const { goal, imports, excluded } = body.migration;
    const migration = {
      goal: ["migrate", "together", "merge", "fresh"].includes(goal) ? goal : "",
      imports: Object.fromEntries(Object.entries(imports || {}).filter(([, value]) => typeof value === "boolean")),
      excluded: Array.isArray(excluded) ? excluded.filter(key => typeof key === "string") : [],
    };
    const acknowledgements = getOnboardingState().acknowledgements;
    const previous = new Set(acknowledgements.migration?.excluded || []);
    const job = readInitialSyncHeader();
    const changed = previous.size !== migration.excluded.length || migration.excluded.some(key => !previous.has(key));
    if (changed && ["planning", "running", "waiting_quota"].includes(job?.status)) {
      return sendJson(res, { error: "Initial sync has started. Check its progress in Sync tools." }, 409);
    }
    if (job?.status === "waiting" && changed) {
      patchInitialSync(job.id, { status: "interrupted", completedAt: Date.now(), error: "Destinations changed. Review them and press Continue to recheck missing watches." });
    }
    patch.acknowledgements = { ...acknowledgements, migration };
  }
  if (body.currentStep) patch.currentStep = String(body.currentStep).slice(0, 64);
  if (body.webhookAck && typeof body.webhookAck === "object") {
    const state = getOnboardingState();
    const provider = String(body.webhookAck.provider || "").trim();
    const method = String(body.webhookAck.method || "").trim();
    if (provider) {
      const acknowledgement = { acknowledgedAt: Date.now() };
      if (method === "plugin" || method === "webhook") acknowledgement.method = method;
      patch.acknowledgements = {
        ...state.acknowledgements,
        webhooks: { ...state.acknowledgements.webhooks, [provider]: acknowledgement },
      };
    }
  }
  if (body.trackersSkipped !== undefined) {
    const state = getOnboardingState();
    patch.acknowledgements = { ...(patch.acknowledgements || state.acknowledgements), trackersSkipped: Boolean(body.trackersSkipped) };
  }
  if (body.unknownWatchDate !== undefined) {
    if (!UNKNOWN_WATCH_DATE_CHOICES.includes(body.unknownWatchDate)) return sendJson(res, { error: "Choose how to date watches with no known date." }, 400);
    const state = getOnboardingState();
    patch.acknowledgements = { ...(patch.acknowledgements || state.acknowledgements), unknownWatchDate: body.unknownWatchDate };
  }
  // Options and Import & sync have defaults, so setup marks them done only once Continue was pressed.
  if (["options", "imports"].includes(body.stepConfirmed)) {
    const acknowledgements = patch.acknowledgements || getOnboardingState().acknowledgements;
    patch.acknowledgements = { ...acknowledgements, confirmedSteps: [...new Set([...(acknowledgements.confirmedSteps || []), body.stepConfirmed])] };
  }
  if (typeof body.upNextSyncDraft === "boolean" || body.upNextSyncDraft === null) {
    patch.acknowledgements = { ...(patch.acknowledgements || getOnboardingState().acknowledgements), upNextSyncDraft: body.upNextSyncDraft };
  }
  if (body.manualWatchReviewDeferred && typeof body.manualWatchReviewDeferred === "object") {
    const state = getOnboardingState();
    const connectionId = String(body.manualWatchReviewDeferred.connectionId || "").trim();
    if (connectionId) {
      const previous = state.acknowledgements.manualWatchReviewDeferred || {};
      const nextDeferred = { ...previous };
      if (body.manualWatchReviewDeferred.deferred === false) delete nextDeferred[connectionId];
      else nextDeferred[connectionId] = true;
      patch.acknowledgements = {
        ...(patch.acknowledgements || state.acknowledgements),
        manualWatchReviewDeferred: nextDeferred,
      };
    }
  }
  const next = saveOnboardingState(patch);
  return sendJson(res, { ok: true, onboarding: next });
}

export async function handleSetupImport(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  const principal = await requireAdmin(req, res);
  if (!principal) return;

  const body = await readJson(req).catch(() => ({}));
  const target = String(body.target || "").trim();
  const action = String(body.action || "").trim();
  if (!["start", "cancel"].includes(action)) return sendJson(res, { error: "action must be start or cancel", code: "VALIDATION_FAILED" }, 400);
  if(action==='start') {
    try {assertInitialImportsOpen();}
    catch(error) {return sendJson(res,{error:error.message,code:error.code},error.status);}
  }
  if (target === "silo") {
    const requestedConnId = String(body.connectionId || body.connection_id || "").trim();
    if (action === "cancel") {
      const result = cancelSiloSetupImport(requestedConnId);
      writeAuditLog("onboarding.import.silo.cancel", { ip: req.ip || req.socket?.remoteAddress, ...(requestedConnId ? { detail: { connectionId: requestedConnId } } : {}) });
      return sendJson(res, { ok: true, ...result });
    }
    if (!requestedConnId) return sendJson(res, { error: "Silo connectionId is required", code: "SILO_CONNECTION_REQUIRED" }, 400);
    try {
      const result = await startSiloSetupImport(requestedConnId);
      writeAuditLog("onboarding.import.silo.start", { ip: req.ip || req.socket?.remoteAddress, detail: { connectionId: requestedConnId } });
      return sendJson(res, { ok: true, connectionId: requestedConnId, provider: "silo", ...result });
    } catch (error) {
      return sendJson(res, { error: error.message, code: error.code || "SILO_IMPORT_FAILED" }, error.status || 409);
    }
  }
  if(['netflix','tautulli'].includes(target)&&action==='cancel') {
    const state=getOnboardingState(),oneTime=state.backgroundImports.oneTime||{};
    saveOnboardingState({backgroundImports:{...state.backgroundImports,oneTime:Object.fromEntries(
      Object.entries(oneTime).map(([key,entry])=>[key,entry.source===target&&entry.status==='failed'?{...entry,enabled:false,status:'cancelled'}:entry]))}});
    return sendJson(res,{ok:true,cancelled:true});
  }

  if (trackerProviderIds().includes(target)) {
    let result;
    try {result=action==='start'?await startTrackerImport(target,{planId:body.planId,selectedIds:body.selectedIds,reimport:body.reimport===true}):cancelTrackerImport(target);}
    catch(error) {return sendJson(res,{error:error.message,code:error.code||'TRACKER_IMPORT_FAILED'},error.status||409);}
    writeAuditLog(`onboarding.import.${target}.${action}`, { ip: req.ip || req.socket?.remoteAddress });
    if (result?.code === "SYNC_LOCKED") return sendJson(res, { error: "A sync operation is already running.", code: "SYNC_LOCKED", retryable: true }, 409);
    if(result?.code==='RESTORE_ACTIVE')return sendJson(res,{error:'A restore is active. Review the import after it finishes',code:result.code},409);
    if(result?.code==='ONBOARDING_COMPLETE'&&body.reimport===true)return sendJson(res,{error:'Setup is finished. Import from Settings instead.',code:result.code},409);
    return sendJson(res, { ok: true, ...result });
  }
  if (MEDIA_SERVERS.includes(target)) {
    const requestedConnId = String(body.connectionId || body.connection_id || "").trim();
    if (requestedConnId) {
      const conn = getMediaConnectionById(requestedConnId) || getConnectionConfig(await loadMediaConfig({ resolveConnections: false }), requestedConnId);
      if (!conn || conn.provider !== target) return sendJson(res, { error: "Media connection not found", code: "CONNECTION_NOT_FOUND" }, 404);
    }
    const result = action === "start" ? await startServerImport(target, { connectionId: requestedConnId }) : cancelServerImport(target, requestedConnId);
    writeAuditLog(`onboarding.import.${target}.${action}`, { ip: req.ip || req.socket?.remoteAddress, ...(requestedConnId ? { detail: { connectionId: requestedConnId } } : {}) });
    if (result?.code === "SYNC_LOCKED") return sendJson(res, { error: "A sync operation is already running.", code: "SYNC_LOCKED", retryable: true }, 409);
    return sendJson(res, { ok: true, ...(requestedConnId ? { connectionId: requestedConnId, provider: target } : {}), ...result });
  }
  const connIdCandidate = String(body.connectionId || body.connection_id || target).trim();
  if (connIdCandidate) {
    const conn = getMediaConnectionById(connIdCandidate) || getConnectionConfig(await loadMediaConfig({ resolveConnections: false }), connIdCandidate);
    if (conn && MEDIA_SERVERS.includes(conn.provider)) {
      const result = action === "start" ? await startServerImport(conn.provider, { connectionId: connIdCandidate }) : cancelServerImport(conn.provider, connIdCandidate);
      writeAuditLog(`onboarding.import.${conn.provider}.${action}`, { ip: req.ip || req.socket?.remoteAddress, detail: { connectionId: connIdCandidate } });
      if (result?.code === "SYNC_LOCKED") return sendJson(res, { error: "A sync operation is already running.", code: "SYNC_LOCKED", retryable: true }, 409);
      return sendJson(res, { ok: true, connectionId: connIdCandidate, provider: conn.provider, ...result });
    }
    if (body.connectionId || body.connection_id) {
      return sendJson(res, { error: "Media connection not found", code: "CONNECTION_NOT_FOUND" }, 404);
    }
  }
  return sendJson(res, { error: "target must be a media server or a tracker that can sync", code: "VALIDATION_FAILED", targets: [...MEDIA_SERVERS, ...trackerProviderIds()] }, 400);
}

// No media server is actually required to finish setup - manually marking
// titles watched from their movie/show page (POST /api/manual-watch),
// reached via search, works without one, so onboarding can't hard-require a
// connected server here. The Review step still nudges toward connecting
// one, since automatic sync is what most of the app's other features depend
// on, but it can't block completion.
export async function handleSetupComplete(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const next = completeOnboarding();
  writeAuditLog("onboarding.completed", { ip: req.ip || req.socket?.remoteAddress });
  return sendJson(res, { ok: true, onboarding: next });
}


export async function handleSetupRestart(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const next = restartOnboarding();
  writeAuditLog("onboarding.restarted", { ip: req.ip || req.socket?.remoteAddress });
  return sendJson(res, { ok: true, onboarding: next });
}

export async function handleSetupChecklistDismiss(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const next = saveOnboardingState({ checklistDismissedAt: Date.now() });
  return sendJson(res, { ok: true, onboarding: next });
}

// Permanently dismisses the sidebar "Complete onboarding" entry point. Unlike
// the checklist dismiss above (which only hides the dashboard task card),
// this is the sidebar-wide reminder shown while setup isn't finished -
// restartOnboarding() clears this flag if onboarding is ever restarted.
export async function handleSetupCtaDismiss(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const next = saveOnboardingState({ ctaDismissedAt: Date.now() });
  return sendJson(res, { ok: true, onboarding: next });
}
