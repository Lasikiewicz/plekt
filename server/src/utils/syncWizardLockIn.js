import { db, getDataVersion, refreshDataVersion } from "../db.js";
import {
  adoptPreviewRevision, getPreview, getWizardActionRow, getWizardRun, listActionsByStatus, listPreviews, markActionInFlight,
  setActionStatus, updateWizardActionPayload, wizardError,
} from "./syncWizardStore.js";
import { approvedIdsOf, comparePickToPlekt, createMatchHandlers, normalizePickedIdentity, plektMovieRows } from "./syncWizardMatchPlex.js";
import { createMergeHandlers, MERGE_ACTION_KIND } from "./syncWizardIdentityMerge.js";

// Lock-in (design decision, 14 December 2026): picking a Fix match, or confirming a merge of two IDs for one title, writes
// Plekt's copy at once. There is no batch "Apply approved" step for these two kinds. The action ends "succeeded" with the
// approved IDs in its outcome; Push out reads that outcome and writes the IDs to Plex (`push_ids`). Nothing here writes to
// a media server or a tracker. A failed Plekt write leaves the action pending and the error goes back to the user.

export { LOCK_IN_KINDS } from "./syncWizardStore.js";

const matchHandlers = createMatchHandlers({ connectionOf: async () => null });
const mergeHandlers = createMergeHandlers();
const readRevision = () => { refreshDataVersion(); return getDataVersion(); };

function currentPreviewOf(runId, previewId) {
  const run = getWizardRun(runId);
  const preview = getPreview(previewId);
  if (!run?.active || !preview || preview.runId !== runId || preview.status !== "current" || preview.stage !== run.stage) {
    throw wizardError("That preview is no longer current; run the preview again.", "PREVIEW_STALE");
  }
  return preview;
}

function rowOf(runId, previewId, actionId, kind) {
  const row = getWizardActionRow(actionId);
  if (!row || row.run_id !== runId || row.preview_id !== previewId || row.kind !== kind) throw wizardError("That item is not in this preview. Build the preview again.", "ACTION_NOT_FOUND", 404);
  return row;
}

const asAction = (row, payload = row.payload) => ({ id: row.id, kind: row.kind, connectionId: row.connection_id, key: row.idempotency_key, payload });

// Claims the action, runs the Plekt write, and leaves it pending again when the write or its readback fails.
async function claimWriteAndVerify(row, action, handlers) {
  if (!markActionInFlight(row.id)) throw wizardError("That item is already being written.", "NOT_PENDING", 409);
  let applied;
  let readback;
  try {
    applied = await handlers.apply(action);
    readback = await handlers.readback(action);
  } catch (error) {
    setActionStatus(row.id, "pending", { outcome: null });
    throw wizardError(`Plekt could not be updated: ${error?.message || error}`, "LOCK_IN_FAILED", 502);
  }
  if (readback?.applied !== true) {
    setActionStatus(row.id, "pending", { outcome: null });
    throw wizardError("Plekt did not hold the change after writing it, so nothing was locked in.", "LOCK_IN_FAILED", 502);
  }
  return { ...(applied?.outcome || {}), ...(readback.outcome || {}) };
}

/**
 * Fix match, "Fix to this". When Plekt holds a watched copy of the title, the picked identity is recorded in that copy at
 * once (the media page's Fix Match write, only the IDs a row lacks). When Plekt holds no watched copy (the title is
 * unwatched in Plekt, so there is nothing of Plekt's to change), Plekt is not written at all: the pick is the fix, and
 * Push out gives the media server the approved IDs (`plexOnly` in the outcome). Either way the action is marked done,
 * and repeating the same pick answers the same way without writing again.
 */
export async function lockInMatchPick(runId, previewId, actionId, pick) {
  const row = rowOf(runId, previewId, actionId, "match_server");
  if (row.payload.fix !== "wrong_ids") throw wizardError("Only a pending match fix can take a pick.", "NOT_PENDING", 409);
  const identity = normalizePickedIdentity(pick);
  if (!identity) throw wizardError("That result has no TMDB, TVDB or IMDb ID to use.", "IDENTITY_NOT_USABLE", 400);
  if (row.status === "succeeded") {
    const done = listActionsByStatus(row.preview_id, "succeeded").find((action) => action.id === row.id);
    if (done?.outcome?.approvedIds && JSON.stringify(done.payload.pickedIdentity) === JSON.stringify(identity)) return { picked: identity, lockedIn: true, repeated: true, approvedIds: done.outcome.approvedIds };
    throw wizardError("This match fix is already locked in.", "NOT_PENDING", 409);
  }
  if (row.status !== "pending") throw wizardError("Only a pending match fix can take a pick.", "NOT_PENDING", 409);
  currentPreviewOf(runId, previewId);
  const relation = comparePickToPlekt(identity, row.payload.plektIds);
  if (relation === "differs") throw wizardError("That result is a different film from the one Plekt's copies agree on. Pick the right film, or send it to Manual Review.", "PICK_DIFFERS", 409);
  if (relation === "unknown") throw wizardError("That result shares no IMDb or TMDB ID with Plekt's copies, so it cannot be compared. Pick another result, or send it to Manual Review.", "PICK_UNCOMPARABLE", 409);
  const payload = { ...row.payload, pickedIdentity: identity };
  if (plektMovieRows(row.payload.plektIds).length === 0) {
    const approvedIds = approvedIdsOf(row.payload.plektIds, identity);
    updateWizardActionPayload(row.id, payload);
    setActionStatus(row.id, "succeeded", { outcome: { verifiedIdentity: identity, approvedIds, plektRowsUpdated: [], plexWrite: false, plexOnly: true, lockedIn: true,
      note: "Plekt holds no watched copy, so Plekt is unchanged. Push out gives the media server the approved IDs." } });
    adoptPreviewRevision(previewId, readRevision());
    return { picked: identity, lockedIn: true, plexOnly: true, approvedIds };
  }
  const outcome = await claimWriteAndVerify(row, asAction(row, payload), matchHandlers);
  updateWizardActionPayload(row.id, payload);
  setActionStatus(row.id, "succeeded", { outcome: { ...outcome, lockedIn: true } });
  adoptPreviewRevision(previewId, readRevision());
  return { picked: identity, lockedIn: true, approvedIds: outcome.approvedIds };
}

/**
 * Identity merge, "Confirm merge": moves the dropped identity's history rows onto the kept identity's IDs at once (the Edit
 * IDs write) and marks each action done. An action whose check says there is nothing left to merge is skipped. A failed
 * write leaves that action pending; the first error is returned after the other actions were tried.
 */
export async function lockInMerges(runId, previewId, actionIds = []) {
  currentPreviewOf(runId, previewId);
  const result = { locked: 0, skipped: 0 };
  let firstError = null;
  for (const id of [...new Set(actionIds.map(Number).filter(Number.isInteger))]) {
    const row = rowOf(runId, previewId, id, MERGE_ACTION_KIND);
    if (row.status === "succeeded") { result.locked += 1; continue; }
    if (row.status !== "pending") continue;
    const action = asAction(row);
    try {
      const check = await mergeHandlers.recheck(action);
      if (check?.skip) { setActionStatus(row.id, "skipped", { error: String(check.reason || "skipped") }); result.skipped += 1; continue; }
      const outcome = await claimWriteAndVerify(row, action, mergeHandlers);
      setActionStatus(row.id, "succeeded", { outcome: { ...outcome, lockedIn: true } });
      result.locked += 1;
    } catch (error) { firstError ||= error; }
  }
  adoptPreviewRevision(previewId, readRevision());
  if (firstError) throw wizardError(`${firstError.message}${result.locked ? ` (${result.locked} merged before it)` : ""}`, firstError.code || "LOCK_IN_FAILED", firstError.status || 502);
  return result;
}

// Plekt's own copy of the movie still carries every approved ID.
function plektHolds(ids = {}) {
  const names = ["imdb", "tmdb", "tvdb"].filter((name) => ids[name]);
  if (!names.length) return false;
  const rows = db.prepare(`SELECT imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type = 'movie' AND (${names.map((name) => `lower(${name}_id) = ?`).join(" OR ")})`).all(...names.map((name) => String(ids[name]).toLowerCase()));
  return rows.some((row) => names.every((name) => String(row[`${name}_id`] || "").toLowerCase() === String(ids[name]).toLowerCase()));
}

/**
 * The Pull in action keys (`match:<connectionId>:<itemId>`) of Fix matches this run already locked in while Plekt still holds
 * the approved IDs. Plex is still wrong until Push out runs, so a rebuild must not list these titles as a wrong film again;
 * Push out plans their `push_ids` from the same outcomes (syncWizardPushOut.approvedIdFixes).
 */
export function lockedMatchKeys(runId) {
  const keys = new Set();
  if (!runId) return keys;
  for (const preview of listPreviews(runId).filter((entry) => entry.stage === "pull_in")) {
    for (const action of listActionsByStatus(preview.id, "succeeded")) {
      const ids = action.outcome?.approvedIds;
      if (action.kind !== "match_server" || action.payload?.fix !== "wrong_ids" || !ids || !Object.keys(ids).length) continue;
      if (!action.outcome.plexOnly && !plektHolds(ids)) continue;
      keys.add(`match:${action.payload.connectionId}:${action.payload.itemId}`);
    }
  }
  return keys;
}
