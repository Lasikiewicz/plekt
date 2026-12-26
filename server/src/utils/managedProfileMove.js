// Runs one move of a Plex managed user: pause and connect the new account, last read, backup, import, send, then finish or cancel.
// The pause stays on until the administrator finishes or cancels, whatever goes wrong in between.
import crypto from "node:crypto";
import { db } from "../db.js";
import { invalidateHistoryDerivedCaches } from "./dataRepo.js";
import { hasActiveBackgroundJob } from "./backgroundJobs.js";
import { isConnectionHistoricalWatchedEnabled } from "./connectionConfig.js";
import { SYNC_OPERATION_SCHEDULED, claimSyncOperation, isAuthoritativeRestoreActive, loadMediaConfig, releaseSyncOperation } from "./configStore.js";
import { initialSyncHoldsScheduledSync } from "./initialSyncStore.js";
import { checkMoveSignIn, confirmMoveSignIn, connectMoveAccount, forgetMoveSignIn, moveAccount, moveSignInToken, publicMoveAccount, setMovePositions, setMoveServers, startMoveSignIn, verifyMoveAccount } from "./managedProfileAccount.js";
import { heldMoveForImport } from "./managedProfileHolding.js";
import { managedPlayMedia, planManagedImport, writeManagedImport } from "./managedProfileImport.js";
import { otherMoveServers, previewOtherServers, sendToOtherServer } from "./managedProfileOtherServers.js";
import { beginManagedMovePause, endManagedMovePause, managedMovePause } from "./managedProfilePause.js";
import { startManagedProfileRead } from "./managedProfileRead.js";
import { HISTORICAL_OFF_MESSAGE, moveSendCounts, movedTitles, previewAccountSend, readOldPositions, sendToNewAccount, titlesOf, unmovedTitles } from "./managedProfileSend.js";
import { ManagedProfileError, listOwnedPlexServers } from "./managedProfileSource.js";
import { inMoveUser as inUser, moveUserId as userIdFor } from "./managedProfileUser.js";
import { getMediaConnectionById } from "./mediaConnectionRepo.js";
import { findUserByAccountId } from "./tenancy.js";
import { runAsAdmin } from "./userContext.js";
import { plexHistoricalSyncAllowed } from "./watchSyncPolicy.js";
import { createWatchHistoryBackup, verifyWatchBackup } from "./watchHistoryBackups.js";

const OPERATION = { kind: "managed-user move", activeField: "managedMoveStarting" };
const LISTED = 200;
// Imports run only in the process that serves the UI. A run saved as importing that is not here was cut off.
const active = new Map();

const runOf = (moveId) => db.prepare("SELECT * FROM managed_profile_runs WHERE move_id=?").get(moveId);
const setRun = (moveId, values) => {
  const names = Object.keys(values);
  db.prepare(`UPDATE managed_profile_runs SET ${names.map((name) => `${name}=@${name}`).join(",")},updated_at=@now WHERE move_id=@moveId`).run({ ...values, now: Date.now(), moveId });
};

function heldMoveOrFail(moveId) {
  const move = heldMoveForImport(moveId);
  if (!move) throw new ManagedProfileError("NO_COMPLETE_READ", "Read the managed profile first.");
  return move;
}

const cleanAnswers = (answers) => Object.fromEntries(Object.entries(answers && typeof answers === "object" ? answers : {})
  .filter(([, value]) => value && ["same", "separate", "use"].includes(value.answer) && value.recordId)
  .map(([key, value]) => [key, { recordId: String(value.recordId), answer: value.answer }]));

const listed = (plays) => plays.slice(0, LISTED).map((play) => ({ historyKey: play.history_key, title: play.title, showTitle: play.show_title || "", type: play.media_type,
  season: play.season, episode: play.episode, watchedAt: new Date(play.viewed_at).toISOString() }));

export function previewManagedMove({ userName, moveId, answers = {} }) {
  return inUser(userIdFor(userName), async () => {
    const plan = await planManagedImport(heldMoveOrFail(moveId), cleanAnswers(answers));
    return { moveId, revision: plan.revision, counts: plan.counts, questions: plan.questions, unidentified: plan.unidentified.slice(0, LISTED),
      dateReview: listed(plan.dateReview), otherOrder: listed(plan.otherOrder) };
  });
}

const accountStep = (work) => ({ userName, moveId, ...options }, deps = {}) => inUser(userIdFor(userName), () => work(heldMoveOrFail(moveId), options, deps));
export const startManagedSignIn = accountStep((move, _options, deps) => {
  if (managedMovePause()?.state === "on") throw new ManagedProfileError("ALREADY_PAUSED", "A move is already open for this user. Continue or cancel it.");
  return startMoveSignIn(move, deps);
});
export const checkManagedSignIn = accountStep((move, _options, deps) => checkMoveSignIn(move, deps));
export const confirmManagedSignIn = accountStep((move, options, deps) => confirmMoveSignIn(move, options, deps));
export const forgetManagedSignIn = accountStep((move) => ({ forgotten: forgetMoveSignIn(move.id) }));

// Before the connection exists only this user's own general setting can answer.
const historicalAllowed = (config, connectionId) => (connectionId ? plexHistoricalSyncAllowed({ config, connectionId }) : isConnectionHistoricalWatchedEnabled(config));
const mayConnect = (account) => ["confirmed", "connected"].includes(account?.status);
const notConnected = () => new ManagedProfileError("NOT_CONNECTED", "Connect the new Plex account first.");

// Titles Plekt itself leaves out, once for each reason. The send adds its own.
function leftOutTitles(plan) {
  const found = new Map();
  const add = (play, reason) => { const { title } = managedPlayMedia(play); found.set(`${reason}|${title}`, { title, reason }); };
  for (const play of plan.unidentified) add({ title: play.title, show_title: play.showTitle, media_type: play.type, season: play.season, episode: play.episode }, play.reason);
  for (const play of plan.otherOrder) add(play, "other_order");
  for (const play of plan.reviewed) add(play, "date_review");
  for (const play of plan.dateReview) add(play, "date");
  return [...found.values()].sort((a, b) => a.title.localeCompare(b.title));
}

// What the send would do: titles for the new account, places that will not carry over, and what each other server lacks.
export const previewManagedSend = accountStep(async (move, { answers = {} }, deps) => {
  const account = moveAccount(move.id);
  // A move that already ran is shown again through its saved connection.
  const connection = account?.status === "connected" ? getMediaConnectionById(account.connectionId) : null;
  if (account?.status !== "confirmed" && !connection) throw notConnected();
  const plan = await planManagedImport(move, cleanAnswers(answers));
  const titles = titlesOf([...plan.done, ...plan.same.map(({ play }) => play), ...plan.add]);
  if (!connection) await verifyMoveAccount(move, deps);
  const positions = await readOldPositions(move, deps);
  return { moveId: move.id, revision: plan.revision, leftOut: leftOutTitles(plan), account: publicMoveAccount(move.id), historicalSending: historicalAllowed(await loadMediaConfig(), account.connectionId),
    ...await previewAccountSend({ titles, positions, account, connection, serverToken: connection ? "" : moveSignInToken(move.id) }, deps), servers: await previewOtherServers(titles, account.connectionId, deps) };
});

export const managedMoveResults = accountStep(async (move, { limit, offset }) => {
  const connectionId = moveAccount(move.id)?.connectionId || "";
  const servers = Object.fromEntries(otherMoveServers(await loadMediaConfig(), connectionId).map((entry) => [entry.connectionId, entry.serverName || entry.provider]));
  const leftOut = offset ? [] : leftOutTitles(await planManagedImport(move, JSON.parse(runOf(move.id)?.answers_json || "{}")));
  return { connectionId, servers, counts: moveSendCounts(move.id), leftOut, notMoved: unmovedTitles(move.id, { limit, offset }) };
});

export function managedMoveRun(moveId) {
  const row = runOf(moveId);
  if (!row) return null;
  const pause = managedMovePause();
  const running = active.has(moveId);
  return {
    status: ["importing", "sending"].includes(row.status) && !running ? "interrupted" : row.status, running, error: row.error, backupName: row.backup_name,
    startedAt: row.started_at, finishedAt: row.finished_at, paused: pause?.moveId === moveId && pause.state === "on", progress: active.get(moveId)?.progress || null, sends: moveSendCounts(moveId),
    counts: Object.fromEntries(db.prepare(`SELECT outcome, COUNT(*) AS n FROM managed_profile_imported i JOIN managed_profile_moves m
      ON m.server_id=i.server_id AND m.account_id=i.account_id WHERE m.id=? GROUP BY outcome`).all(moveId).map((entry) => [entry.outcome, entry.n])),
  };
}

function refuseBusyUser() {
  if (isAuthoritativeRestoreActive()) throw new ManagedProfileError("BUSY", "A watch-history restore is running for this user. Wait for it to finish.");
  if (initialSyncHoldsScheduledSync()) throw new ManagedProfileError("FIRST_SYNC_UNFINISHED", "This user's first sync is not finished. Finish it on the Initial sync page first.");
  if (hasActiveBackgroundJob()) throw new ManagedProfileError("BUSY", "A background job is running or queued for this user. Wait for it to finish.");
}

// The sync lock is taken first, so a scheduled sync that is already running ends before the pause starts.
async function pauseAfterRunningSync(moveId, { connectionIds, importOnly }, { wait, stopped }) {
  const ownerId = crypto.randomUUID();
  for (;;) {
    if (stopped()) return false;
    const claim = await claimSyncOperation({ ...OPERATION, ownerId });
    if (claim.ok) break;
    if (claim.active?.kind !== SYNC_OPERATION_SCHEDULED) throw new ManagedProfileError("BUSY", "Another sync is running for this user. Wait for it to finish.");
    await wait(500);
  }
  try {
    refuseBusyUser();
    // The connection and the pause are saved as one step, so nothing ever syncs with the new account in between.
    db.transaction(() => beginManagedMovePause(moveId, importOnly ? connectionIds : [connectMoveAccount(moveId)])).immediate();
  } finally {
    await releaseSyncOperation({ kind: OPERATION.kind, ownerId, values: { [OPERATION.activeField]: false } });
  }
  return true;
}

export function startManagedMove({ userName, moveId, revision, answers = {}, servers = [], connectionIds = [], importOnly = false }, deps = {}) {
  const userId = userIdFor(userName);
  return inUser(userId, async () => {
    if (active.size) throw new ManagedProfileError("MOVE_RUNNING", "A move is already running.");
    const token = begin(moveId);
    try {
      const pause = managedMovePause();
      if (pause?.state === "on") throw new ManagedProfileError("ALREADY_PAUSED", "A move is already open for this user. Continue or cancel it.");
      refuseBusyUser();
      if (!importOnly) await checkBeforeSending(moveId, servers);
      const given = cleanAnswers(answers);
      const plan = await planManagedImport(heldMoveOrFail(moveId), given);
      if (!revision || plan.revision !== revision) throw new ManagedProfileError("PREVIEW_CHANGED", "The preview changed. Check it again.");
      if (plan.questions.length) throw new ManagedProfileError("ANSWERS_NEEDED", "Answer every question in the preview first.");
      const now = Date.now();
      db.prepare(`INSERT INTO managed_profile_runs(move_id,status,revision,answers_json,started_at,updated_at) VALUES(?,'importing',?,?,?,?)
        ON CONFLICT(move_id) DO UPDATE SET status='importing',revision=excluded.revision,answers_json=excluded.answers_json,backup_name='',error='',
          started_at=excluded.started_at,updated_at=excluded.updated_at,finished_at=NULL`).run(moveId, revision, JSON.stringify(given), now, now);
    } catch (error) {
      active.delete(moveId);
      throw error;
    }
    return { moveId, done: launch({ userId, moveId, token, connectionIds, importOnly, deps }) };
  });
}

// Goes on with what is left. Plays already saved are skipped and the first backup is kept.
export function continueManagedMove({ userName, moveId, revision = "", answers = null }, deps = {}) {
  const userId = userIdFor(userName);
  return inUser(userId, async () => {
    if (active.size) throw new ManagedProfileError("MOVE_RUNNING", "A move is already running.");
    const run = runOf(moveId);
    if (!run || !["importing", "sending", "stopped", "sent"].includes(run.status)) throw new ManagedProfileError("NOTHING_TO_CONTINUE", "There is no unfinished move to continue.");
    const token = begin(moveId);
    try {
      if (answers || revision) {
        const given = cleanAnswers(answers || JSON.parse(run.answers_json));
        const plan = await planManagedImport(heldMoveOrFail(moveId), given);
        if (plan.revision !== revision) throw new ManagedProfileError("PREVIEW_CHANGED", "The preview changed. Check it again.");
        if (plan.questions.length) throw new ManagedProfileError("ANSWERS_NEEDED", "Answer every question in the preview first.");
        setRun(moveId, { revision, answers_json: JSON.stringify(given) });
      }
      setRun(moveId, { status: "importing", error: "" });
    } catch (error) {
      active.delete(moveId);
      throw error;
    }
    return { moveId, done: launch({ userId, moveId, token, connectionIds: [], importOnly: !moveAccount(moveId), deps }) };
  });
}

async function checkBeforeSending(moveId, servers) {
  const account = moveAccount(moveId);
  if (!mayConnect(account)) throw notConnected();
  const config = await loadMediaConfig();
  if (!historicalAllowed(config, account.connectionId)) throw new ManagedProfileError("HISTORICAL_OFF", HISTORICAL_OFF_MESSAGE);
  const known = otherMoveServers(config, account.connectionId).map((entry) => entry.connectionId);
  const chosen = [...new Set((Array.isArray(servers) ? servers : []).map(String))];
  if (chosen.some((id) => !known.includes(id))) throw new ManagedProfileError("SERVER_MISSING", "A chosen media server is not connected for this user.", 400);
  setMoveServers(moveId, chosen);
}

function begin(moveId) {
  const token = { stop: false, progress: null, done: null };
  active.set(moveId, token);
  return token;
}

function launch(job) {
  job.token.done = runMove(job).finally(() => active.delete(job.moveId));
  return job.token.done;
}

async function lastRead({ userId, move }, deps) {
  const server = (await runAsAdmin(() => listOwnedPlexServers(deps))).find((entry) => entry.serverId === move.serverId);
  if (!server) throw new ManagedProfileError("SERVER_MISSING", "The old profile's Plex server is no longer connected by its owner.");
  const read = await startManagedProfileRead({ userName: findUserByAccountId(userId)?.name, connectionId: server.connectionId, accountId: move.accountId }, deps);
  const result = await read.done;
  if (!result.ok) throw new ManagedProfileError(result.code, result.error);
}

async function runMove({ userId, moveId, token, connectionIds, importOnly, deps }) {
  const { wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), read = lastRead, backup = null, batchSize, onBatch = () => {} } = deps;
  const step = (work) => {
    if (token.stop) throw new ManagedProfileError("STOPPED", "The move was stopped.");
    return inUser(userId, work);
  };
  const open = () => !token.stop && managedMovePause()?.moveId === moveId && managedMovePause().state === "on";
  try {
    if (!importOnly && step(() => moveAccount(moveId)?.status !== "connected")) await step(() => verifyMoveAccount(heldMoveOrFail(moveId), deps));
    if (step(() => managedMovePause()?.state !== "on") && !(await step(() => pauseAfterRunningSync(moveId, { connectionIds, importOnly }, { wait, stopped: () => token.stop })))) {
      throw new ManagedProfileError("STOPPED", "The move was stopped.");
    }
    if (!step(() => runOf(moveId).backup_name)) {
      // Plays logged since the preview: new ones that only add go ahead, anything that changes a match is shown again.
      await read({ userId, move: step(() => heldMoveOrFail(moveId)) }, deps);
      const plan = await step(() => planManagedImport(heldMoveOrFail(moveId), JSON.parse(runOf(moveId).answers_json)));
      if (plan.questions.length || plan.revision !== step(() => runOf(moveId).revision)) {
        throw new ManagedProfileError("PREVIEW_CHANGED", "New plays changed the preview. Check it again, then continue.");
      }
      const name = await step(() => (backup || (async () => {
        const snapshot = await createWatchHistoryBackup({ reason: "pre_managed_profile_import", mirrorRemote: false });
        verifyWatchBackup(snapshot.name);
        return snapshot.name;
      }))());
      if (!name) throw new ManagedProfileError("BACKUP_FAILED", "The backup failed, so nothing was imported.");
      step(() => setRun(moveId, { backup_name: name }));
    }
    const result = await step(async () => {
      const move = heldMoveOrFail(moveId);
      const plan = await planManagedImport(move, JSON.parse(runOf(moveId).answers_json));
      return writeManagedImport(move, plan, {
        ...(batchSize ? { batchSize } : {}),
        // Read inside each batch's transaction: a cancel, restore, wipe or removal must win.
        mayContinue: () => open() && runOf(moveId)?.status === "importing",
        onBatch: async (progress) => { token.progress = progress; await onBatch(progress); },
      });
    });
    if (result.stopped) throw new ManagedProfileError("STOPPED", "The move was stopped.");
    if (importOnly) {
      step(() => setRun(moveId, { status: "imported" }));
      return { ok: true, result };
    }
    step(() => setRun(moveId, { status: "sending" }));
    const sent = await step(() => sendAll(moveId, { mayContinue: () => open() && runOf(moveId)?.status === "sending", progress: (progress) => { token.progress = progress; } }, deps));
    step(() => setRun(moveId, { status: "sent" }));
    return { ok: true, result, sent };
  } catch (error) {
    const known = error instanceof ManagedProfileError;
    if (!known) console.error("[managed-profile] Import failed:", error?.message || error);
    const message = known ? error.message : "The move stopped. Nothing already saved was lost; continue or cancel it.";
    try { inUser(userId, () => { if (["importing", "sending"].includes(runOf(moveId)?.status)) setRun(moveId, { status: "stopped", error: message }); }); } catch { /* the user was removed or stopped */ }
    return { ok: false, code: known ? error.code : "IMPORT_FAILED", error: message };
  }
}

async function sendAll(moveId, control, deps) {
  const move = heldMoveOrFail(moveId);
  const { connectionId, servers } = moveAccount(moveId);
  const sent = await sendToNewAccount({ move, connectionId, ...control }, deps);
  setMovePositions(moveId, sent.positions);
  const titles = movedTitles(move);
  for (const id of servers) await sendToOtherServer({ move, connectionId: id, titles, ...control }, deps);
  await invalidateHistoryDerivedCaches("managedProfileSend", { skipUpNextAutoSync: true }).catch(() => null);
  return { ...sent, servers: servers.length };
}

async function endMove({ userName, moveId }, status) {
  const userId = userIdFor(userName);
  const token = active.get(moveId);
  if (token) token.stop = true;
  await token?.done;
  return inUser(userId, () => {
    const run = runOf(moveId);
    if (!run) throw new ManagedProfileError("NO_SUCH_MOVE", "There is no move to end.", 404);
    if (["finished", "cancelled"].includes(run.status)) return managedMoveRun(moveId);
    if (status === "finished" && !["imported", "sent"].includes(run.status)) throw new ManagedProfileError("NOT_IMPORTED", "The move is not finished. Continue or cancel the move.");
    const now = Date.now();
    db.transaction(() => {
      setRun(moveId, { status, error: "", finished_at: now });
      if (managedMovePause()?.moveId === moveId) endManagedMovePause(now);
    }).immediate();
    return managedMoveRun(moveId);
  });
}

export const finishManagedMove = (options) => endMove(options, "finished");
// Keeps what was imported and resumes syncing.
export const cancelManagedMove = (options) => endMove(options, "cancelled");
