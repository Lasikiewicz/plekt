import { requireAdmin } from "../utils/auth.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { listActiveSessions } from "../utils/activeSessions.js";
import { loadLiveTrackingCache } from "../utils/liveSessions.js";
import { mergeNowPlayingSessions } from "./nowPlayingSessions.js";
import { isAuthoritativeRestoreActive, loadMediaConfig, loadRuntimeState } from "../utils/configStore.js";
import { enqueueBackgroundJob, getBackgroundJob, getBackgroundJobLogs, workerAvailable } from "../utils/backgroundJobs.js";
import { readJson } from "../utils/requestBody.js";
import { listSyncSources, parseExcludedSources } from "../utils/syncSources.js";
import { pokeLiveSessionPoller } from "../scheduler.js";
import { noteNowPlayingViewer } from "../utils/liveSessionViewers.js";

// The first request after a page opens (or a hidden tab returns) pokes the poller for a
// fresh poll; while requests keep coming, the poller also checks this user's Emby/Jellyfin
// servers without plugin or webhook events every 30 seconds (liveSessionViewers.js). The
// response still serves current cache data right away, so this never adds latency.
export async function handleNowPlaying(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  if (noteNowPlayingViewer()) pokeLiveSessionPoller();

  const [cacheRows, activeRows, runtime] = await Promise.all([
    loadLiveTrackingCache({ includeCompleted: false }).catch(() => []),
    listActiveSessions({ includePauseTransitions: true }).catch(() => []),
    loadRuntimeState(),
  ]);

  const sessions = mergeNowPlayingSessions(cacheRows, activeRows);
  return sendJson(res, sessions, 200, runtime.nowPlayingRefresh ? { "X-Now-Playing-Refresh": String(runtime.nowPlayingRefresh) } : {});
}

export async function handleActiveSessions(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return sendJson(res, { sessions: await listActiveSessions() });
}

// Settings > Sync > Get watched from servers.
// GET  cron-sync/servers -> { servers: [{ connectionId, provider, label, reason, note }] }
// POST cron-sync { excludedConnectionIds: [] } -> text log, then "RESULT: {json}". Servers listed there
//      are not read in this run; they still receive what the others report.
export async function handleCronSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  if (isAuthoritativeRestoreActive()) {
    return sendJson(res, { ok: false, code: "RESTORE_ACTIVE", error: "An authoritative watch-history restore is active; scheduled sync is paused until it completes." }, 409);
  }

  const requested = (await readJson(req))?.excludedConnectionIds;
  let excludedConnectionIds = [];
  if (requested !== undefined) {
    const parsed = parseExcludedSources(requested, listSyncSources(await loadMediaConfig()));
    if (parsed.error) return sendJson(res, { error: parsed.error }, 400);
    excludedConnectionIds = parsed.excludedConnectionIds;
  }

  if (!workerAvailable()) return sendJson(res, { error: "No background worker is available." }, 503);
  const job = enqueueBackgroundJob("cron_sync", { forceCatchup: true, excludedConnectionIds });

  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  // no-transform keeps response compression off, which held every line back until the end.
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.write("Cron Sync queued...\n");

  let closed = false;
  res.on("close", () => { closed = true; });
  let seen = 0;
  while (!closed) {
    const logs = getBackgroundJobLogs(job.id);
    for (const entry of logs.slice(seen)) res.write(`${entry.message}\n`);
    seen = logs.length;
    const current = getBackgroundJob(job.id);
    if (["succeeded", "failed", "cancelled"].includes(current?.status)) {
      if (!logs.some((entry) => entry.message.startsWith("RESULT:"))) {
        res.write(`RESULT: ${JSON.stringify(current.result || { success: false, error: current.error || current.status })}\n`);
      }
      res.end();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return;
}

export async function handleCronSyncServers(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return sendJson(res, { servers: listSyncSources(await loadMediaConfig()) }, 200, { "Cache-Control": "no-store" });
}

export async function handleCronSyncStatus(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const runtime = await loadRuntimeState();
  return sendJson(res, {
    lastCron: runtime.lastCronExecution || null,
    lastResult: runtime.lastCronResult || null,
  }, 200, { "Cache-Control": "no-store" });
}
