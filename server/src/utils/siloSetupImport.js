// Setup auto-import for Silo profiles: same arrival trigger as Plex/Emby/Jellyfin,
// but Silo's export can flag ambiguous rows. Clean history commits on its own;
// ambiguous rows leave a preview_required barrier until the user reviews or skips.
import { randomUUID } from "node:crypto";
import { getActiveDataDir } from "./userContext.js";
import { getOnboardingState, saveOnboardingState } from "./onboardingStore.js";
import { trackerGateDecision } from "./onboardingImportCoordinator.js";
import { assertInitialImportsOpen } from "./initialSyncStore.js";
import {
  beginSiloSetupPreview,
  commitSiloSetupPreview,
  cancelSiloPreviewJob,
} from "../routes/siloHistory.js";
import { forgetWithUserFolder } from "./userFolders.js";

const TRACKER_WAIT_RETRY_DELAY_MS = 5_000;
const activeByKey = new Map();
forgetWithUserFolder(activeByKey);

function tokenKey(connectionId) {
  return JSON.stringify([getActiveDataDir(), "silo", connectionId]);
}

function latestSiloEntry(state, connectionId) {
  const entries = Object.entries(state.backgroundImports?.oneTime || {})
    .filter(([, entry]) => entry?.source === "silo" && entry?.connectionId === connectionId);
  return entries.length ? entries[entries.length - 1] : null;
}

function patchSiloEntry(connectionId, patch, { create = false } = {}) {
  const state = getOnboardingState();
  const oneTime = { ...(state.backgroundImports.oneTime || {}) };
  const existing = latestSiloEntry(state, connectionId);
  let token = existing?.[0];
  if (!token) {
    if (!create) return null;
    token = randomUUID();
    oneTime[token] = { source: "silo", connectionId, enabled: true };
  }
  oneTime[token] = { ...oneTime[token], source: "silo", connectionId, ...patch };
  saveOnboardingState({ backgroundImports: { ...state.backgroundImports, oneTime } });
  return token;
}

function markSiloEntry(connectionId, patch) {
  return patchSiloEntry(connectionId, patch, { create: true });
}

export async function startSiloSetupImport(connectionId, {
  trackerWaitStartedAt = Date.now(),
  resumeToken = null,
} = {}) {
  const connId = String(connectionId || "").trim();
  if (!connId) {
    const error = new Error("Silo connectionId is required");
    error.status = 400;
    error.code = "SILO_CONNECTION_REQUIRED";
    throw error;
  }
  if (getOnboardingState().runState === "completed") {
    return { started: false, code: "ONBOARDING_COMPLETE" };
  }
  assertInitialImportsOpen();

  const key = tokenKey(connId);
  const existing = activeByKey.get(key);
  if (existing?.running) return { started: true, connectionId: connId };
  // The wait for a tracker lives in memory only: the stored status stays
  // "importing", so its own timer has to identify itself to get past the check
  // below, and a second request joins the wait instead of starting another.
  if (existing?.waiting && existing !== resumeToken) {
    return { started: false, code: "TRACKER_IMPORTING_RETRYING", connectionId: connId };
  }
  const resuming = Boolean(resumeToken) && existing === resumeToken;

  const latest = latestSiloEntry(getOnboardingState(), connId)?.[1];
  if (!resuming && latest && latest.enabled !== false && ["importing", "complete", "preview_required"].includes(latest.status)) {
    return { started: latest.status === "importing", connectionId: connId, status: latest.status };
  }

  const waitToken = existing || { cancelled: false };
  activeByKey.set(key, waitToken);
  if (waitToken.cancelled) return { started: false, code: "CANCELLED" };

  const trackerGate = trackerGateDecision(getOnboardingState(), trackerWaitStartedAt);
  if (trackerGate.importing.length) {
    if (trackerGate.wait) {
      markSiloEntry(connId, { enabled: true, status: "importing", error: null, jobId: null });
      waitToken.waiting = true;
      setTimeout(() => {
        if (waitToken.cancelled || activeByKey.get(key) !== waitToken) return;
        startSiloSetupImport(connId, { trackerWaitStartedAt, resumeToken: waitToken }).catch((error) => {
          activeByKey.delete(key);
          markSiloEntry(connId, { status: "failed", completedAt: Date.now(), error: error?.message || String(error) });
        });
      }, TRACKER_WAIT_RETRY_DELAY_MS);
      return { started: false, code: "TRACKER_IMPORTING_RETRYING", connectionId: connId };
    }
  }

  waitToken.waiting = false;
  waitToken.running = true;
  markSiloEntry(connId, {
    enabled: true,
    status: "importing",
    startedAt: Date.now(),
    completedAt: null,
    itemCount: null,
    error: null,
    jobId: null,
    reviewCount: null,
  });

  (async () => {
    const writeProgress = (progress) => {
      if (waitToken.cancelled || activeByKey.get(key) !== waitToken) return;
      markSiloEntry(connId, {
        status: "importing",
        error: null,
        progress: {
          phase: progress.phase || "",
          message: progress.message || "",
          done: Number(progress.done) || 0,
          total: Number(progress.total) || 0,
          percent: Number(progress.percent) || 0,
          startedAt: Number(progress.startedAt) || Date.now(),
        },
      });
    };
    try {
      if (waitToken.cancelled) return;
      const preview = await beginSiloSetupPreview(connId, { onProgress: writeProgress });
      if (waitToken.cancelled || activeByKey.get(key) !== waitToken) {
        cancelSiloPreviewJob(preview.jobId);
        return;
      }
      const reviewCount = Array.isArray(preview.reviewItems) ? preview.reviewItems.length : 0;
      if (reviewCount > 0) {
        markSiloEntry(connId, {
          status: "preview_required",
          jobId: preview.jobId,
          reviewCount,
          error: null,
          progress: null,
        });
        return;
      }
      const result = await commitSiloSetupPreview(preview.jobId, {
        reviewDecisions: {},
        backup: true,
        forwardToTargets: false,
        onProgress: writeProgress,
      });
      if (waitToken.cancelled || activeByKey.get(key) !== waitToken) return;
      const itemCount = Number.isFinite(Number(result?.inserted)) ? Number(result.inserted) : null;
      markSiloEntry(connId, {
        status: "complete",
        completedAt: Date.now(),
        ...(itemCount == null ? {} : { itemCount }),
        jobId: null,
        reviewCount: 0,
        error: null,
        progress: null,
      });
    } catch (error) {
      if (waitToken.cancelled || activeByKey.get(key) !== waitToken) return;
      markSiloEntry(connId, {
        status: "failed",
        completedAt: Date.now(),
        error: error?.message || String(error),
        code: error?.code || null,
        jobId: null,
        progress: null,
      });
    } finally {
      if (activeByKey.get(key) === waitToken) {
        waitToken.running = false;
        activeByKey.delete(key);
      }
    }
  })();

  return { started: true, connectionId: connId };
}

export function cancelSiloSetupImport(connectionId = "") {
  const state = getOnboardingState();
  const oneTime = { ...(state.backgroundImports.oneTime || {}) };
  let cancelledJobId = "";
  for (const [token, entry] of Object.entries(oneTime)) {
    if (entry?.source !== "silo") continue;
    if (connectionId && entry.connectionId !== connectionId) continue;
    if (!["importing", "failed", "preview_required"].includes(entry.status)) continue;
    if (entry.jobId) cancelledJobId = entry.jobId;
    oneTime[token] = {
      ...entry,
      enabled: false,
      status: "cancelled",
      completedAt: Date.now(),
    };
  }
  saveOnboardingState({ backgroundImports: { ...state.backgroundImports, oneTime } });
  if (connectionId) {
    const key = tokenKey(connectionId);
    const active = activeByKey.get(key);
    if (active) active.cancelled = true;
    activeByKey.delete(key);
  } else {
    for (const [key, active] of activeByKey.entries()) {
      if (key.includes('"silo"')) {
        active.cancelled = true;
        activeByKey.delete(key);
      }
    }
  }
  if (cancelledJobId) cancelSiloPreviewJob(cancelledJobId);
  return { cancelled: true };
}

export function clearSiloSetupImportsForTest() {
  activeByKey.clear();
}
