// Coordinates the safe, additive background pulls onboarding offers per
// connected server and per connected tracker. Deliberately reuses already-
// tested sync code rather than any new watched-item ingestion path:
//   - Per-server pulls call forceSyncLibraryState({ mode: "pull", source })
//     (server/src/utils/libraryForceSync.js), a pull that only adds watches.
//   - Each tracker's baseline snapshot calls pollConnectedTrackers({
//     reconcile, provider }) (server/src/utils/trackerSync.js) - the same
//     first-sync path the regular poll cycle uses once a connection's
//     baselineComplete is false.
// Both are read-only pulls into Plembfin's local watch_history - neither
// pushes anything outward - so, unlike the global "force_sync" operation
// lock, running several of these at once (e.g. Plex and Jellyfin together)
// is safe. Each import still checks activeSyncOperation() first and refuses
// to start while an unrelated push/scheduled sync is actively running, since
// forceSyncLibraryState() shares the same outbound client/rate-limit state.
import { forceSyncLibraryState } from "./libraryForceSync.js";
import { getActiveDataDir } from "./userContext.js";
import { pollConnectedTrackers } from "./trackerSync.js";
import { activeSyncOperation, isAuthoritativeRestoreActive, loadRuntimeState, SYNC_OPERATION_SCHEDULED } from "./configStore.js";
import { countTrackerItemStates, getTrackerConnection } from "./trackerConnectionRepo.js";
import { compareTrackerWithPlekt, startTrackerFullSync } from './trackers/fullSync.js';
import { readTrackerFullSyncPlan } from './trackers/fullSyncPlans.js';
import { queueUnwatchedImportReview } from './manualWatchReview.js';
import { getOnboardingState, saveOnboardingState, trackerImportState } from "./onboardingStore.js";
import { assertTrackerEnabled } from "./trackers/registry.js";
import { setupImportIsPlektOnly } from "./initialSyncStore.js";
import { createPerUserState } from "./perUserState.js";
import { forgetWithUserFolder } from "./userFolders.js";

const MEDIA_SERVERS = ["plex", "emby", "jellyfin"];
const cancelTokens = new Map();
// A waiting import holds only its token, so a dropped one must also read as
// cancelled, or its timer would start the import for the next user of that name.
forgetWithUserFolder(cancelTokens, (token) => { token.cancelled = true; });

function patchServerImport(provider, patch) {
  const state = getOnboardingState();
  const servers = { ...state.backgroundImports.servers, [provider]: { ...(state.backgroundImports.servers[provider] || {}), ...patch } };
  return saveOnboardingState({ backgroundImports: { ...state.backgroundImports, servers } });
}

function patchTrackerImport(provider, patch) {
  const state = getOnboardingState();
  const trackers = { ...state.backgroundImports.trackers, [provider]: { ...trackerImportState(state, provider), ...patch } };
  return saveOnboardingState({ backgroundImports: { ...state.backgroundImports, trackers } });
}

// Media-server pulls wait while any tracker the user chose to import is still
// importing, up to one shared cap measured from when that pull first waited.
export function trackerGateDecision(state, waitStartedAt, now = Date.now()) {
  const importing = Object.entries(state.backgroundImports.trackers || {})
    .filter(([, entry]) => entry?.enabled !== false && entry?.status === "importing")
    .map(([provider]) => provider);
  return { importing, wait: importing.length > 0 && now - waitStartedAt < TRACKER_WAIT_MAX_MS };
}

// The routine per-minute scheduled sync tick shares outbound client/rate-
// limit state with forceSyncLibraryState (see the module comment), so a pull
// intentionally refuses to start while one is actively running - unlike the
// Trakt reconcile above, that guard cannot simply be exempted here. A tick is
// budgeted at 45s and recurs every ~60s, so it clears on its own quickly.
const SCHEDULED_LOCK_RETRY_DELAY_MS = 5_000;
const SCHEDULED_LOCK_MAX_WAIT_MS = 120_000;
// Trackers connect (and their reconcile passes run) before the media servers
// specifically so their watch dates can take priority once the servers pull -
// see loadTraktWatchedDateIndex in mediaForceSync.js. A reconcile can
// legitimately run for many minutes on a large account, far longer than the
// scheduled-sync wait above covers, so it gets its own much longer cap. All
// connected trackers import in parallel and share this one cap (docs/
// decisions.md): per-tracker caps would leave a three-tracker first run
// showing "Importing" for 90 minutes.
const TRACKER_WAIT_RETRY_DELAY_MS = 5_000;
const TRACKER_WAIT_MAX_MS = 30 * 60_000;
const RESTORE_RETRY_DELAY_MS = 5_000;

// This wait is deliberately server-side, not something the caller polls for
// and re-triggers itself: onboarding previously queued this from the browser
// tab's own JS timer, which silently evaporated on any page reload or
// navigation, leaving the UI showing "Importing" with nothing actually
// running behind it. Retrying via a real server-side timer survives that.
export async function startServerImport(provider, { connectionId = "", lockWaitStartedAt = Date.now(), trackerWaitStartedAt = Date.now() } = {}) {
  if (!MEDIA_SERVERS.includes(provider)) throw new Error("Unsupported provider");
  if (getOnboardingState().runState === "completed") return { started: false, code: "ONBOARDING_COMPLETE" };
  const key = connectionId || provider;
  const tokenKey = JSON.stringify([getActiveDataDir(), key]);
  const active = cancelTokens.get(tokenKey);
  if (active?.running) return { started: true };
  const waitToken = active || { cancelled: false };
  cancelTokens.set(tokenKey, waitToken);
  if (waitToken.cancelled) return { started: false, code: "CANCELLED" };

  if (isAuthoritativeRestoreActive()) {
    patchServerImport(key, { enabled: true, status: "importing", error: null });
    setTimeout(() => {
      if (waitToken.cancelled) return;
      startServerImport(provider, { connectionId, lockWaitStartedAt, trackerWaitStartedAt }).catch(() => {});
    }, RESTORE_RETRY_DELAY_MS);
    return { started: false, code: "RESTORE_ACTIVE_RETRYING" };
  }

  const trackerGate = trackerGateDecision(getOnboardingState(), trackerWaitStartedAt);
  if (trackerGate.importing.length) {
    if (trackerGate.wait) {
      patchServerImport(key, { enabled: true, status: "importing", error: null });
      setTimeout(() => {
        if (waitToken.cancelled) return;
        startServerImport(provider, { connectionId, lockWaitStartedAt, trackerWaitStartedAt }).catch(() => {});
      }, TRACKER_WAIT_RETRY_DELAY_MS);
      return { started: false, code: "TRACKER_IMPORTING_RETRYING" };
    }
    // After 30 minutes in total, however many trackers are still importing,
    // stop waiting and proceed anyway - each tracker's own poll cycle
    // continues its reconcile regardless, and this server's watched dates are
    // still better than none.
  }

  const runtime = await loadRuntimeState();
  if (waitToken.cancelled) return { started: false, code: "CANCELLED" };
  if (waitToken.running) return { started: true };
  if (activeSyncOperation(runtime)) {
    // During setup, never turn a temporary lock into Failed: keep showing
    // Importing and retry until the other work clears (or the user skips).
    const duringSetup = getOnboardingState().runState === "in_progress";
    if (duringSetup || Date.now() - lockWaitStartedAt < SCHEDULED_LOCK_MAX_WAIT_MS) {
      patchServerImport(key, { enabled: true, status: "importing", error: null });
      setTimeout(() => {
        if (waitToken.cancelled) return;
        startServerImport(provider, {
          connectionId,
          lockWaitStartedAt: duringSetup ? Date.now() : lockWaitStartedAt,
          trackerWaitStartedAt,
        }).catch(() => {});
      }, SCHEDULED_LOCK_RETRY_DELAY_MS);
      return { started: false, code: "SYNC_LOCKED_RETRYING" };
    }
    cancelTokens.delete(tokenKey);
    patchServerImport(key, { enabled: true, status: "failed", error: "A sync operation is already running. Retry once it finishes." });
    return { started: false, code: "SYNC_LOCKED" };
  }

  const token = waitToken;
  token.running = true;
  patchServerImport(key, { provider, connectionId, enabled: true, status: "importing", startedAt: Date.now(), completedAt: null, itemCount: null, counts: null, error: null });

  // `itemCount` is titles checked so far; `counts` is the scanned/imported/
  // skipped breakdown from the pull itself (never derived from log lines).
  let latest = null;
  const progressPatch = () => latest ? { itemCount: latest.processed, counts: latest, imported: latest.imported } : {};
  forceSyncLibraryState(
    { mode: "pull", source: provider, connectionId },
    {
      onProgress: (counts) => {
        if (cancelTokens.get(tokenKey) !== token) return;
        latest = counts;
        patchServerImport(key, progressPatch());
      },
      isCancelled: () => token.cancelled,
    },
  )
    .then((result) => {
      if (cancelTokens.get(tokenKey) !== token) return;
      if (token.cancelled) {
        patchServerImport(key, { status: "cancelled", completedAt: Date.now(), ...progressPatch() });
        return;
      }
      if (result?.cancelled === true || isAuthoritativeRestoreActive()) {
        token.running = false;
        patchServerImport(key, { enabled: true, status: "importing", completedAt: null, error: null });
        setTimeout(() => {
          if (token.cancelled) return;
          startServerImport(provider, { connectionId, lockWaitStartedAt, trackerWaitStartedAt }).catch(() => {});
        }, RESTORE_RETRY_DELAY_MS);
        return;
      }
      if (result?.scanErrors?.length || result?.errors) throw new Error("Some watched items could not be read or imported. Check libraries and retry.");
      patchServerImport(key, { status: "complete", completedAt: Date.now(), ...progressPatch() });
    })
    .catch((error) => {
      if (cancelTokens.get(tokenKey) !== token) return;
      patchServerImport(key, { status: "failed", completedAt: Date.now(), error: error.message || String(error) });
    })
    .finally(() => {
      if (token.running && cancelTokens.get(tokenKey) === token) cancelTokens.delete(tokenKey);
    });

  return { started: true };
}

export function cancelServerImport(provider, connectionId = "") {
  const key = connectionId || provider;
  const tokenKey = JSON.stringify([getActiveDataDir(), key]);
  const token = cancelTokens.get(tokenKey);
  if (token) token.cancelled = true;
  cancelTokens.delete(tokenKey);
  patchServerImport(key, { enabled: false, status: "cancelled", completedAt: Date.now() });
  return { cancelled: true };
}

// A connection's very first poll only establishes a baseline reference point
// - the reconcile pass inside pollTrackerPass (trackerSync.js) is gated
// behind the connection's baselineComplete flag already being true *before*
// that call starts, so the very first call always imports nothing no matter
// what options it's given, then flips the flag true at the end. A real watch-
// history backfill needs at least one more pass after that, now genuinely
// walking the full snapshot against local state. Loop until a pass applies
// zero further watched transitions so "complete" means the backlog is
// actually caught up, not just that the fast baseline handshake finished -
// a large account's snapshot can need several passes. The loop, its pass
// counter and its item count are per provider: one tracker settling must not
// end another's import, and a settled tracker must not keep re-polling.
const MAX_TRACKER_RECONCILE_PASSES = 25;
export async function reconcileTrackerUntilSettled(provider, {
  poll = pollConnectedTrackers,
  count = countTrackerItemStates,
  report = (itemCount) => patchTrackerImport(provider, { itemCount }),
} = {}) {
  let passes = 0;
  for (let pass = 0; pass < MAX_TRACKER_RECONCILE_PASSES; pass++) {
    if (isAuthoritativeRestoreActive()) {
      throw Object.assign(new Error("An authoritative watch-history restore is active; the tracker import is paused."), { code: "RESTORE_ACTIVE" });
    }
    const result = await poll({ reconcile: true, provider });
    passes += 1;
    // See the identical note where this is called - report what's actually
    // on file, not an in-memory accumulator a restart could lose.
    report(count(provider));
    if (pass > 0 && !result?.watched) break;
  }
  return { passes };
}

export function pauseTrackerImportForRestore(provider) {
  // An in-flight pass can encounter the restore after the user opted out.
  // Preserve that newer choice instead of re-enabling its onboarding gate.
  const entry = trackerImportState(getOnboardingState(), provider);
  if (entry.enabled === false) return false;
  patchTrackerImport(provider, { enabled: true, status: "preview_required", error: 'Restore interrupted the import; review a fresh preview before continuing' });
  return true;
}

// Compare + backup + first snapshot for a large Trakt/Simkl account can take
// minutes. Wizard Continue used to await that on the HTTP request, so the
// button looked dead. Mirror media-server pulls: mark importing and finish
// the heavy work in the background so the step can advance immediately.
const trackerImportRunsForUser = createPerUserState(() => new Map());
// Setup auto-imports replan when live activity (or a parallel tracker write)
// changes history between compare and apply. A few tries used to leave Failed
// on large accounts; keep going until the import lands or the user skips.
const TRACKER_IMPORT_PLAN_ATTEMPTS = 40;
const TRACKER_IMPORT_PLAN_RETRY_MS = 1_500;
// One setup tracker apply at a time so Trakt and Simkl do not invalidate each
// other's plans by writing into Plekt in parallel.
let setupTrackerImportChain = Promise.resolve();
function enqueueSetupTrackerImport(work) {
  const run = setupTrackerImportChain.then(work, work);
  setupTrackerImportChain = run.catch(() => {});
  return run;
}

// Setup's Import & sync step only pulls history into Plekt; the first
// transfer sends it out in bulk after Continue. Until that transfer starts
// (no job yet, or one still waiting / interrupted before it sent anything) a
// setup tracker import saves to Plekt only, with settled dispatch telemetry.
// Once the transfer has started, a later import (Back to Import & sync, or
// Retry after setup) keeps the normal live per-item sends: nothing rechecks
// destinations after an import.
export { setupImportIsPlektOnly };

// Setup and Settings share the Netflix and Tautulli endpoints, so setup says so in the request
// (`setup: true`). Returns telemetry that keeps the rows out of the dispatch queue until the first
// transfer reads them, or null when they are to be sent as usual: a Settings import, or a setup
// that has no first transfer.
export function setupImportTelemetry(body, source) {
  if (body?.setup !== true || !setupImportIsPlektOnly()) return null;
  return [
    `Origin: ${source}`,
    "Loop-check: Skipped",
    "Dispatch status: settled",
    "Details: Imported during setup; the first transfer sends it to the destinations chosen there",
    "Ingest path: historical_import",
    "Source event: history_import",
  ].join("\n");
}

function finishTrackerImportRun(provider, run) {
  run.promise
    .then(() => {
      // Report the count actually on file rather than the in-memory total
      // accumulated across this run's passes - a dev-server restart (or any
      // process restart) mid-import abandons that in-flight promise before
      // it ever reaches here, and whatever value a *previous*, unrelated
      // completion left behind would otherwise stand uncorrected forever.
      const state = getTrackerConnection(provider)?.fullSync;
      // "partial" only means some live sends did not land (usually titles that
      // are not in a server's libraries). The import into Plekt still finished.
      const failed = state?.status === "failed";
      patchTrackerImport(provider, {
        status: failed ? "failed" : "complete",
        completedAt: Date.now(),
        itemCount: state?.imported || 0,
        error: failed ? state?.error || null : null,
        backup: state?.backup || null,
      });
    })
    .catch((error) => {
      if (error?.code === "RESTORE_ACTIVE" || isAuthoritativeRestoreActive()) {
        pauseTrackerImportForRestore(provider);
        return;
      }
      patchTrackerImport(provider, { status: "failed", completedAt: Date.now(), error: error.message || String(error) });
    });
}

// Every watch the comparison offers for import, except titles unwatched in Plekt: nobody picks from this list, so
// those go to Manual Watch review, as they do for a media server.
function automaticImportIds(provider, planId) {
  return readTrackerFullSyncPlan(provider, planId).items
    .filter((row) => row.selectable && row.side === "plekt"
      && !queueUnwatchedImportReview({ ...row.media, type: row.type, source: provider, watched_at: row.watchedAt || row.media?.watched_at || "" }))
    .map((row) => row.id);
}

async function runTrackerImportJob(provider, { planId, selectedIds } = {}) {
  try {
    if (trackerImportState(getOnboardingState(), provider).enabled === false) return;
    if (!getTrackerConnection(provider)?.baselineComplete) {
      await pollConnectedTrackers({ provider, reconcile: false, trigger: "user" });
    }
    if (trackerImportState(getOnboardingState(), provider).enabled === false) return;
    // Setup picks every eligible watch itself, so when live activity changes
    // history between compare and apply (FULL_SYNC_PLAN_STALE) it builds a
    // fresh plan and tries again. The freshness guard itself is unchanged.
    const plektOnly = setupImportIsPlektOnly();
    for (let attempt = 1; ; attempt += 1) {
      let ids = selectedIds;
      let plan = planId;
      if (!plan) {
        // Setup's explicit "Import watch history" choice authorizes the initial
        // import. Keep the comparison plan and all freshness/backup guards, while
        // selecting every eligible missing watch automatically for this first run.
        const fullSync = await compareTrackerWithPlekt(provider);
        plan = fullSync.preview.id;
        ids = automaticImportIds(provider, plan);
        if (!ids.length) {
          patchTrackerImport(provider, { enabled: true, status: "complete", itemCount: 0, completedAt: Date.now(), error: null });
          return;
        }
      }
      if (trackerImportState(getOnboardingState(), provider).enabled === false) return;
      try {
        const run = await startTrackerFullSync(provider, "import", {
          planId: plan,
          selectedIds: ids,
          isCancelled: () => trackerImportState(getOnboardingState(), provider).enabled === false,
          plektOnly,
        });
        finishTrackerImportRun(provider, run);
        return;
      } catch (error) {
        if (planId || error?.code !== "FULL_SYNC_PLAN_STALE" || attempt >= TRACKER_IMPORT_PLAN_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, TRACKER_IMPORT_PLAN_RETRY_MS));
      }
    }
  } catch (error) {
    if (error?.code === "RESTORE_ACTIVE" || isAuthoritativeRestoreActive()) {
      pauseTrackerImportForRestore(provider);
      return;
    }
    patchTrackerImport(provider, { status: "failed", completedAt: Date.now(), error: error.message || String(error) });
  } finally {
    trackerImportRunsForUser().delete(provider);
  }
}

export async function startTrackerImport(provider, {planId,selectedIds,reimport=false,resumeLockWait=false}={}) {
  // Only trackers whose sync is switched on can import; a gated tracker
  // throws here and is rejected as unsupported.
  assertTrackerEnabled(provider);
  // Import again / Retry on an interrupted or failed row still works after
  // setup is finished: the row shows the problem, so its button must fix it.
  const again = reimport === true && ["cancelled", "failed"].includes(trackerImportState(getOnboardingState(), provider)?.status);
  if (getOnboardingState().runState === "completed" && !again) return { started: false, code: "ONBOARDING_COMPLETE" };
  if (isAuthoritativeRestoreActive()) {
    return { started: false, code: "RESTORE_ACTIVE" };
  }
  const runtime = await loadRuntimeState();
  const activeOperation = activeSyncOperation(runtime);
  // Unlike the per-server pulls above, pollConnectedTrackers only talks to
  // the tracker's own API - it shares no outbound client/rate-limit state
  // with Plex/Emby/Jellyfin (or with other trackers), and already coalesces
  // concurrent calls per provider itself (trackers/polling.js). So the
  // routine per-minute scheduled sync tick - which reliably recurs every 60s
  // and can otherwise permanently starve this of a clear window - isn't
  // treated as a conflict; only a genuinely unrelated operation (force sync,
  // rebuild, restore) still blocks.
  const duringSetup = getOnboardingState().runState === "in_progress";
  if (activeOperation && activeOperation.kind !== SYNC_OPERATION_SCHEDULED) {
    if (duringSetup) {
      patchTrackerImport(provider, { enabled: true, status: "importing", error: null });
      setTimeout(() => {
        if (trackerImportState(getOnboardingState(), provider).enabled === false) return;
        startTrackerImport(provider, { planId, selectedIds, reimport, resumeLockWait: true }).catch(() => {});
      }, SCHEDULED_LOCK_RETRY_DELAY_MS);
      return { started: false, code: "SYNC_LOCKED_RETRYING" };
    }
    patchTrackerImport(provider, { enabled: true, status: "failed", error: "A sync operation is already running. Retry once it finishes." });
    return { started: false, code: "SYNC_LOCKED" };
  }
  const existing = trackerImportState(getOnboardingState(), provider);
  const trackerImportRuns = trackerImportRunsForUser();
  if (trackerImportRuns.has(provider)) return { started: true };
  // Coalesce duplicate HTTP starts while a run is marked importing. A setup
  // lock-wait timer resumes with resumeLockWait so it is not treated as one.
  if (existing?.enabled !== false && existing?.status === "importing" && !again && !resumeLockWait) {
    return { started: true };
  }
  patchTrackerImport(provider, { enabled: true, status: "importing", startedAt: Date.now(), completedAt: null, itemCount: null, error: null });
  // Defer the compare/backup so this HTTP response can flush before the
  // event loop spends seconds on Trakt/Simkl history. Wizard Continue awaits
  // this route and otherwise looks frozen. Setup runs one tracker import at
  // a time so parallel applies do not keep invalidating each other's plans.
  const startJob = () => runTrackerImportJob(provider, { planId, selectedIds });
  const job = duringSetup ? enqueueSetupTrackerImport(startJob) : Promise.resolve().then(startJob);
  trackerImportRuns.set(provider, job);
  return { started: true };
}

// A server restart kills an in-flight tracker import. While setup is still
// open, start it again on its own: the user chose it on the Trackers step and
// setup has no other way back to it once the first transfer has started.
export async function resumeInterruptedTrackerImports(providers = [], { start = startTrackerImport } = {}) {
  const resumed = [];
  if (getOnboardingState().runState !== "in_progress") return resumed;
  for (const provider of providers) {
    const entry = trackerImportState(getOnboardingState(), provider);
    if (entry?.enabled === false || entry?.status !== "cancelled") continue;
    try {
      const result = await start(provider);
      if (result?.started) resumed.push(provider);
    } catch (error) {
      console.warn("Could not restart an interrupted tracker import", provider, error?.message || error);
    }
  }
  return resumed;
}

export function cancelTrackerImport(provider) {
  assertTrackerEnabled(provider);
  // The baseline snapshot has no mid-flight cancel hook; unchecking the box
  // just stops onboarding from waiting on/reporting it. The tracker's regular
  // poll cycle still owns baselineComplete and continues in the background.
  patchTrackerImport(provider, { enabled: false });
  return { cancelled: true };
}
