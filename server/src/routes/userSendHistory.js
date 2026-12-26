// "Send history to their servers" on a user's card (Settings > Users): the install
// administrator adds a user's missing watches to that user's own connected servers.
// Add only: the mode is fixed here and never read from the request.
//
// Reached through handleUserSetup (routes/userSetup.js), which has already refused
// everyone but the install administrator and cross-site calls, and passes `name`
// and the `context` that opens that user's data.
//
// GET  users/:name/send-history        -> { servers: [{ connectionId, provider, label, libraries, reason }], activity }
//      users/:name/send-history?id=    -> one transfer
// POST { action: "preview", connectionId } -> { revision, label, libraries, missing, already, held }
// POST { action: "start", servers: [{ connectionId, revision }] } -> 202 { operationId }
// POST { action: "cancel", id }
//
// handleAddMissingWatches serves the same requests at /api/add-missing-watches for the
// signed-in user's own servers (Settings > Sync > Send watched to servers).
import { isAuthoritativeRestoreActive, loadMediaConfig } from "../utils/configStore.js";
import { listEffectiveServerConnections } from "../utils/connectionConfig.js";
import { requireAdmin } from "../utils/auth.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import {
  appendMediaForceSyncActivity, createMediaForceSyncActivity, finishMediaForceSyncActivity,
  getActiveMediaForceSyncActivity, getMediaForceSyncActivity,
  isMediaForceSyncCancellationRequested, requestMediaForceSyncCancellation,
} from "../utils/mediaForceSyncActivity.js";
import { previewBackfill } from "../utils/migrationBackfill.js";
import { reviewServer } from "../utils/migrationReview.js";
import { readJson } from "../utils/requestBody.js";
import { executeServerInitialSync } from "../utils/serverInitialSync.js";
import { runWithUserContext } from "../utils/userContext.js";

// Not "initial_sync": the signed-in user would get a banner for a transfer they did not start.
const USER_CARD = { type: "send_history", allowLinked: true };
// A server reached through the administrator's account is only written to from the user's card.
const OWN_SERVERS = { type: "add_missing_watches", allowLinked: false };
const NO_STORE = { "Cache-Control": "no-store" };
const clean = (value) => String(value ?? "").trim();
const defaultDeps = { previewBackfill, executeServerInitialSync };
let deps = defaultDeps;

export function __setSendHistoryDepsForTest(overrides = null) {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}

function fail(message, status, code) {
  return Object.assign(new Error(message), { status, code, expose: true });
}

function serversOf(config, { allowLinked }) {
  return listEffectiveServerConnections(config).map((conn) => {
    const { connectionId, provider, label, libraries, reason } = reviewServer(config, conn, { allowLinked });
    return { connectionId, provider, label, libraries, reason };
  });
}

function activityById(id, { type }) {
  const activity = getMediaForceSyncActivity(id);
  if (activity?.meta?.type !== type) throw fail("That transfer was not found.", 404, "TRANSFER_NOT_FOUND");
  return activity;
}

async function sendToServers(operationId, servers, { allowLinked }) {
  const isCancelled = () => isMediaForceSyncCancellationRequested(operationId);
  const log = (text, level = "info") => {
    appendMediaForceSyncActivity(operationId, text, level);
    console.log(`[Send History ${operationId}] ${text}`);
  };
  for (const server of servers) {
    if (isCancelled()) break;
    server.status = "running";
    log(`Sending to ${server.label}...`);
    try {
      const result = await deps.executeServerInitialSync(
        { connectionId: server.connectionId, revision: server.revision, mode: "add_missing", confirmed: true },
        {
          config: await loadMediaConfig(),
          operationOwnerId: `${operationId}:${server.connectionId}`,
          allowLinked,
          isCancelled,
          logger: log,
          onProgress: ({ done, total, confirmed }) => Object.assign(server, { done, total, confirmed }),
        },
      );
      Object.assign(server, { status: "completed", confirmed: result.confirmed, already: result.already, held: result.held, keptPositions: result.keptPositions || 0 });
    } catch (error) {
      const cancelled = isCancelled();
      Object.assign(server, { status: cancelled ? "cancelled" : "error", error: cancelled ? "" : clean(error?.message) || "The transfer failed." });
      if (!cancelled) log(`${server.label}: ${server.error}`, "error");
    }
  }
  for (const server of servers) if (server.status === "waiting") server.status = "cancelled";
  finishMediaForceSyncActivity(operationId, { cancelled: isCancelled() });
}

async function start(title, body, scope, audit) {
  const requested = Array.isArray(body.servers) ? body.servers : [];
  const revisions = new Map(requested.map((entry) => [clean(entry?.connectionId), clean(entry?.revision)]).filter(([id, revision]) => id && revision));
  if (!revisions.size) throw fail("Check the servers first.", 400, "NOTHING_TO_SEND");
  const known = new Map(serversOf(await loadMediaConfig(), scope).map((entry) => [entry.connectionId, entry]));
  const servers = [...revisions].map(([connectionId, revision]) => {
    const server = known.get(connectionId);
    if (!server) throw fail("That server is no longer connected.", 404, "SERVER_NOT_FOUND");
    return { connectionId, provider: server.provider, label: server.label, revision, status: "waiting" };
  });
  // No await between this check and creating the activity.
  if (getActiveMediaForceSyncActivity(scope.type)) throw fail("A transfer is already running.", 409, "TRANSFER_RUNNING");
  // The activity keeps this array, so status polls show each server's progress as it changes.
  const operationId = createMediaForceSyncActivity({ title, type: scope.type, mode: "add_missing", servers });
  audit?.("users.send-history.started", { name: title, servers: servers.map((entry) => entry.label) });
  void sendToServers(operationId, servers, scope).catch((error) => {
    console.error("Send history failed", error);
    finishMediaForceSyncActivity(operationId, null, "The transfer failed.");
  });
  return operationId;
}

async function handleRequest(req, res, { title, scope, audit = null }) {
  if (req.method === "GET") {
    const id = clean(req.query?.id);
    if (id) return sendJson(res, activityById(id, scope), 200, NO_STORE);
    return sendJson(res, { servers: serversOf(await loadMediaConfig(), scope), activity: getActiveMediaForceSyncActivity(scope.type) }, 200, NO_STORE);
  }
  const body = await readJson(req);
  if (body?.action === "cancel") {
    activityById(clean(body.id), scope);
    return sendJson(res, { ok: true, ...requestMediaForceSyncCancellation(clean(body.id)) }, 200, NO_STORE);
  }
  if (!["preview", "start"].includes(body?.action)) throw fail("Choose preview, start or cancel.", 400, "INVALID_ACTION");
  if (isAuthoritativeRestoreActive()) throw fail("A watch-history restore is running. Try again when it has finished.", 409, "RESTORE_ACTIVE");
  if (body.action === "start") return sendJson(res, { ok: true, operationId: await start(title, body, scope, audit) }, 202, NO_STORE);
  const connectionId = clean(body.connectionId);
  if (!connectionId) throw fail("Choose a server.", 400, "CONNECTION_ID_REQUIRED");
  let preview;
  try {
    preview = await deps.previewBackfill(await loadMediaConfig(), connectionId, () => Boolean(res.destroyed), { allowLinked: scope.allowLinked });
  } catch (error) {
    if (res.destroyed) return undefined;
    throw fail(clean(error?.message) || "This server could not be checked.", 400, "CHECK_FAILED");
  }
  return sendJson(res, preview, 200, NO_STORE);
}

export async function handleUserSendHistory(req, res, { name, context, active, audit }) {
  if (!["GET", "POST"].includes(req.method)) return methodNotAllowed(res);
  if (!active) throw fail("Start this user and enable sign-in first.", 409, "USER_NOT_RUNNING");
  return runWithUserContext(context, () => handleRequest(req, res, { title: name, scope: USER_CARD, audit }));
}

export async function handleAddMissingWatches(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (!["GET", "POST"].includes(req.method)) return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return undefined;
  try {
    return await handleRequest(req, res, { title: "Send watched to servers", scope: OWN_SERVERS });
  } catch (error) {
    if (!error?.expose || !error.status) throw error;
    return sendJson(res, { error: error.message, code: error.code }, error.status, NO_STORE);
  }
}
