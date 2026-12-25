// Tracker sign-ins that wait for the person to enter a code, shared by Trakt and Simkl.
import { writeAuditLog } from "../db.js";
import { sessionFingerprint } from "../utils/auth.js";
import { methodNotAllowed, sendJson } from "../utils/http.js";
import { cancelTrackerAuthFlows, getTrackerAuthFlow, getTrackerConnection, pendingTrackerAuthFlow } from "../utils/trackerConnectionRepo.js";

/** Answers a status check for a sign-in that is already finished, cancelled or expired. */
export function settledSignIn(res, { id, provider }) {
  const { status } = getTrackerAuthFlow(id);
  if (status === "completed") return sendJson(res, { status, connection: getTrackerConnection(provider) });
  return sendJson(res, { status }, status === "denied" ? 403 : 410);
}

/**
 * GET tracker-auth/<provider>/pending gives this browser session its waiting code back after a refresh.
 * POST tracker-auth/<provider>/<id>/cancel ends it. Returns false for any other path.
 * The caller enforces administrator browser sessions and same-origin requests.
 */
export async function handleWaitingSignIn(req, res, path, provider) {
  const owner = sessionFingerprint(req);
  const [, , id, action] = path.split("/");
  if (id === "pending" && !action) {
    if (req.method !== "GET") return methodNotAllowed(res), true;
    const flow = pendingTrackerAuthFlow(provider, owner);
    sendJson(res, { flow: flow && { flowId: flow.id, userCode: flow.userCode, verificationUrl: flow.verificationUrl, intervalSeconds: flow.intervalSeconds, expiresAt: flow.expiresAt } });
    return true;
  }
  if (action !== "cancel") return false;
  if (req.method !== "POST") return methodNotAllowed(res), true;
  const flow = getTrackerAuthFlow(id);
  if (!flow || flow.provider !== provider || !owner || flow.ownerSession !== owner) {
    sendJson(res, { error: "Authentication flow not found" }, 404);
    return true;
  }
  if (cancelTrackerAuthFlows(provider, owner)) writeAuditLog(`tracker-auth.${provider}.cancelled`, { ip: req.ip || req.socket?.remoteAddress, detail: { flowId: id } });
  // "completed" when the tracker approved it first.
  sendJson(res, { status: getTrackerAuthFlow(id).status });
  return true;
}
