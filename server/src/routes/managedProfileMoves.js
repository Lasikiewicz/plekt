// Install administrator only: read a Plex managed user's plays into a Plekt user's holding area, sign in the new account,
// then import the plays and send them to it.
import { writeAuditLog } from "../db.js";
import { isInstallAdminPrincipal, isSameOrigin, requireInstallAdmin } from "../utils/auth.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { heldPlays, listHeldMoves } from "../utils/managedProfileHolding.js";
import { publicMoveAccount } from "../utils/managedProfileAccount.js";
import { cancelManagedMove, checkManagedSignIn, confirmManagedSignIn, continueManagedMove, finishManagedMove, forgetManagedSignIn, managedMoveResults, managedMoveRun, previewManagedMove,
  previewManagedSend, startManagedMove, startManagedSignIn } from "../utils/managedProfileMove.js";
import { startManagedProfileRead } from "../utils/managedProfileRead.js";
import { ManagedProfileError, listManagedProfiles, listOwnedPlexServers, ownedPlexConnection } from "../utils/managedProfileSource.js";
import { readJson } from "../utils/requestBody.js";
import { listUserAccounts, resolveUserAccount } from "../utils/tenancy.js";
import { runAsAdmin, runWithUserContext } from "../utils/userContext.js";

const NO_STORE = { "Cache-Control": "no-store" };
const RECENT_PLAYS = 10;
const RESULT_PAGE = 500;

const audit = (event, detail) => runAsAdmin(() => writeAuditLog(event, { detail }));

async function moveAction(action, { userName, moveId, revision = "", answers, servers, accountId, libraryIds, originUrl }, deps) {
  const options = { userName, moveId, revision: String(revision), answers };
  if (action === "sign-in") return startManagedSignIn(options, { originUrl, ...deps });
  if (action === "sign-in/check") return checkManagedSignIn(options, deps);
  if (action === "sign-in/confirm") {
    const account = await confirmManagedSignIn({ ...options, accountId, libraryIds }, deps);
    audit("managed-profile.sign-in", { moveId });
    return account;
  }
  if (action === "sign-in/forget") return forgetManagedSignIn(options);
  if (action === "send-preview") return previewManagedSend(options, deps);
  if (action === "preview") return previewManagedMove(options);
  if (action === "finish" || action === "cancel") {
    const run = await (action === "finish" ? finishManagedMove(options) : cancelManagedMove(options));
    audit(`managed-profile.${action}`, { moveId });
    return { ok: true, run };
  }
  const { done } = await (action === "start" ? startManagedMove({ ...options, servers }, deps) : continueManagedMove(options, deps));
  // A move that sent everything ends here, so syncing resumes even if nobody is looking.
  done.then(async (result) => {
    if (result.ok && result.sent) await finishManagedMove(options);
    return result;
  }).then((result) => audit("managed-profile.import", { moveId, ok: result.ok, code: result.code || "", result: result.result || null, sent: result.sent || null }))
    .catch((error) => console.error("[managed-profile] Finishing the move failed:", error?.message || error));
  return { ok: true, moveId };
}

function heldFor(name) {
  const user = resolveUserAccount(name);
  if (!user) throw new ManagedProfileError("NO_SUCH_USER", "No such user.", 404);
  if (user.disabled || user.stopped) throw new ManagedProfileError("USER_STOPPED", "This Plekt user is stopped or disabled. Start it first.");
  return runWithUserContext(user, () => listHeldMoves().map((move) => ({ ...move, account: publicMoveAccount(move.id), run: managedMoveRun(move.id), recent: heldPlays(move.id, { newestFirst: true, limit: RECENT_PLAYS }) })));
}

// Every user's moves, newest first, so the screen can find one that was left part way.
function heldForAll() {
  return listUserAccounts().flatMap(({ name }) => {
    try { return heldFor(name).map((move) => ({ ...move, user: name })); } catch { return []; }
  }).sort((a, b) => Math.max(b.updatedAt, b.run?.startedAt || 0) - Math.max(a.updatedAt, a.run?.startedAt || 0));
}

export async function handleManagedProfileMoves(req, res, action, deps = {}) {
  const method = ["profiles", "status", "results"].includes(action) ? "GET" : "POST";
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== method) return methodNotAllowed(res);
  const principal = await requireInstallAdmin(req, res);
  if (!principal) return;
  if (!isInstallAdminPrincipal(principal)) return sendJson(res, { error: "Only the install administrator can do this.", code: "ADMIN_ONLY" }, 403);
  try {
    if (action === "profiles") {
      const result = await runAsAdmin(async () => {
        const servers = await listOwnedPlexServers(deps);
        const connectionId = String(req.query?.connectionId || "");
        return { servers, profiles: connectionId ? await listManagedProfiles(await ownedPlexConnection(connectionId, deps), deps) : [] };
      });
      return sendJson(res, result, 200, NO_STORE);
    }
    if (action === "status") return sendJson(res, { moves: req.query?.user ? heldFor(req.query.user) : heldForAll() }, 200, NO_STORE);
    if (action === "results") {
      const { user, moveId, offset } = req.query || {};
      return sendJson(res, await managedMoveResults({ userName: user, moveId: String(moveId || ""), limit: RESULT_PAGE, offset: Math.max(0, Math.trunc(Number(offset)) || 0) }), 200, NO_STORE);
    }
    if (!isSameOrigin(req)) return sendJson(res, { error: "Cross-site request rejected", code: "ORIGIN_REJECTED" }, 403);
    const body = await readJson(req);
    if (action !== "read") return sendJson(res, await moveAction(action, { ...body, userName: body?.user, moveId: String(body?.moveId || ""), originUrl: action === "sign-in" ? (await loadMediaConfig({ resolveConnections: false })).publicBaseUrl : "" }, deps), action === "start" || action === "continue" ? 202 : 200, NO_STORE);
    const { moveId, done } = await startManagedProfileRead({ userName: body?.user, connectionId: String(body?.connectionId || ""), accountId: body?.accountId }, deps);
    done.then((result) => runAsAdmin(() => writeAuditLog("managed-profile.read", { detail: { moveId, ok: result.ok, code: result.code || "", counts: result.counts || null } })))
      .catch((error) => console.error("[managed-profile] Audit entry failed:", error?.message || error));
    return sendJson(res, { ok: true, moveId }, 202, NO_STORE);
  } catch (error) {
    if (error instanceof ManagedProfileError) return sendJson(res, { error: error.message, code: error.code }, error.status, NO_STORE);
    throw error;
  }
}
