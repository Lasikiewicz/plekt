import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { db, parseJson, toJson } from "../db.js";
import { identityLabel } from "./syncWizardUnresolved.js";

// Tenant-scoped persistence for the Full Sync wizard. `db` resolves to the
// calling tenant's own database, so every query here is tenant isolated and the
// partial unique index allows exactly one active run per tenant.
export const WIZARD_STAGES = Object.freeze(["scope", "scan", "pull_in", "review", "push_out", "trackers", "summary"]);
// Tracker sync (Trakt and Simkl) is switched off for now: the Trackers stage is skipped, scope never
// selects a tracker, and the stage cannot be started. Flip to true to restore it.
export const WIZARD_TRACKERS_ENABLED = false;
export const WIZARD_TERMINAL_STAGES = Object.freeze(["cancelled", "discarded", "completed"]);
export const ACTION_STATUSES = Object.freeze(["pending", "in_flight", "succeeded", "failed", "skipped"]);
// Action kinds the stage job applies itself, with no approval (pull in's Manual Review queueing). They
// are never approvable, never counted with the stage's writes and never listed as items; the approved
// apply leaves them alone.
export const AUTO_ACTION_KINDS = Object.freeze(["queue_review"]);
const AUTO_KINDS_SQL = AUTO_ACTION_KINDS.map((kind) => `'${kind}'`).join(",");
// Decided one row at a time (a pick or a confirm writes Plekt at once, syncWizardLockIn.js); the batch apply never runs them.
export const LOCK_IN_KINDS = Object.freeze(["match_server", "merge_identity"]);
const LOCK_IN_KINDS_SQL = LOCK_IN_KINDS.map((kind) => `'${kind}'`).join(",");

export function nextWizardStage(stage) {
  const index = WIZARD_STAGES.indexOf(stage);
  if (index < 0 || index >= WIZARD_STAGES.length - 1) return "";
  const next = WIZARD_STAGES[index + 1];
  return next === "trackers" && !WIZARD_TRACKERS_ENABLED ? nextWizardStage(next) : next;
}

export function wizardStageEnabled(stage) {
  return stage !== "trackers" || WIZARD_TRACKERS_ENABLED;
}

export function wizardError(message, code, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

const now = () => Date.now();

// ---- worker fencing ----
// A worker that executes a stage runs inside withWizardLease(). Each stage start bumps
// the run's lease_epoch; every worker-side write re-checks that epoch in the same
// transaction as the write, so a worker that lost its claim (reclaimed after a stale
// heartbeat, or still alive after a restart) stops without writing anything more.
const leaseContext = new AsyncLocalStorage();

export function acquireWizardLease(runId, owner = "") {
  return db.transaction(() => {
    const changed = db.prepare("UPDATE sync_wizard_runs SET lease_epoch = lease_epoch + 1, lease_owner = ?, updated_at = ? WHERE id = ? AND active = 1")
      .run(String(owner), now(), runId).changes === 1;
    return changed ? Number(db.prepare("SELECT lease_epoch FROM sync_wizard_runs WHERE id = ?").get(runId).lease_epoch) : 0;
  }).immediate();
}

export function withWizardLease(runId, epoch, fn) {
  return leaseContext.run({ runId, epoch }, fn);
}

export function wizardLeaseHeld() {
  const lease = leaseContext.getStore();
  if (!lease) return true;
  return Number(db.prepare("SELECT lease_epoch FROM sync_wizard_runs WHERE id = ?").get(lease.runId)?.lease_epoch) === lease.epoch;
}

export function assertWizardLease() {
  if (!wizardLeaseHeld()) throw wizardError("This worker no longer holds the wizard run.", "LEASE_LOST");
}

// Runs a worker write atomically with its lease check.
function fenced(fn) {
  if (!leaseContext.getStore()) return fn();
  return db.transaction(() => { assertWizardLease(); return fn(); }).immediate();
}
// The same fence for a synchronous write a stage handler makes outside these tables (a Manual Review row).
export const fencedWizardWrite = (fn) => fenced(fn);
// Columns that store "no value" as the JSON text null (never SQL NULL).
const jsonOrNull = (value) => toJson(value) ?? "null";

function shapeRun(row) {
  if (!row) return null;
  return {
    id: row.id, stage: row.stage, stageStatus: row.stage_status, active: row.active === 1,
    scope: parseJson(row.scope_json, {}), snapshot: parseJson(row.snapshot_json, null),
    plektRevision: Number(row.plekt_revision || 0), summary: parseJson(row.summary_json, null),
    error: row.error || "", createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at ?? null,
  };
}

function shapeUnit(row) {
  return {
    runId: row.run_id, connectionId: row.connection_id, libraryId: row.library_id, provider: row.provider,
    status: row.status, cursor: parseJson(row.cursor_json, {}), itemCount: row.item_count, attempts: row.attempts,
    fingerprint: row.fingerprint, error: row.error || "", updatedAt: row.updated_at,
    ...(row.inventory_json ? { inventory: parseJson(row.inventory_json, null) } : {}),
  };
}

function shapePreview(row) {
  if (!row) return null;
  return {
    id: row.id, runId: row.run_id, stage: row.stage, status: row.status, plektRevision: Number(row.plekt_revision || 0),
    fingerprints: parseJson(row.fingerprints_json, []), summary: parseJson(row.summary_json, {}),
    approvedAt: row.approved_at ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function shapeAction(row) {
  return {
    held: row.held === 1,
    id: row.id, runId: row.run_id, previewId: row.preview_id, stage: row.stage, connectionId: row.connection_id,
    kind: row.kind, idempotencyKey: row.idempotency_key, status: row.status, attempts: row.attempts,
    payload: parseJson(row.payload_json, {}), outcome: parseJson(row.outcome_json, null), error: row.error || "",
    updatedAt: row.updated_at,
  };
}

export function normalizeWizardScope(scope = {}) {
  const servers = Array.isArray(scope?.servers) ? scope.servers : [];
  if (!servers.length) throw wizardError("Select at least one server and its libraries.", "INVALID_SCOPE", 400);
  const seen = new Set();
  const normalized = servers.map((server) => {
    const connectionId = String(server?.connectionId || "").trim();
    const libraryIds = [...new Set((Array.isArray(server?.libraryIds) ? server.libraryIds : []).map((id) => String(id ?? "").trim()).filter(Boolean))];
    if (!connectionId || seen.has(connectionId)) throw wizardError("Each server must appear once with a connection id.", "INVALID_SCOPE", 400);
    if (!libraryIds.length) throw wizardError("Each selected server needs at least one explicit library.", "INVALID_SCOPE", 400);
    seen.add(connectionId);
    return { connectionId, libraryIds };
  });
  const trackers = { trakt: WIZARD_TRACKERS_ENABLED && scope?.trackers?.trakt === true, simkl: WIZARD_TRACKERS_ENABLED && scope?.trackers?.simkl === true };
  return { servers: normalized, trackers };
}

export function createWizardRun({ scope, plektRevision = 0, snapshot = null, provider = () => "" } = {}) {
  const normalized = normalizeWizardScope(scope);
  const id = crypto.randomUUID();
  const at = now();
  try {
    db.transaction(() => {
      if (db.prepare("SELECT 1 FROM sync_wizard_runs WHERE active = 1").get()) throw wizardError("A Full Sync wizard run is already active.", "RUN_ACTIVE");
      db.prepare(`INSERT INTO sync_wizard_runs (id, stage, stage_status, active, scope_json, snapshot_json, plekt_revision, created_at, updated_at)
        VALUES (?, 'scope', 'done', 1, ?, ?, ?, ?, ?)`).run(id, toJson(normalized), jsonOrNull(snapshot), Number(plektRevision) || 0, at, at);
      const insertUnit = db.prepare(`INSERT INTO sync_wizard_scan_units (run_id, connection_id, library_id, provider, updated_at) VALUES (?, ?, ?, ?, ?)`);
      for (const server of normalized.servers) {
        for (const libraryId of server.libraryIds) insertUnit.run(id, server.connectionId, libraryId, String(provider(server.connectionId) || ""), at);
      }
    }).immediate();
  } catch (error) {
    if (String(error?.code || "").startsWith("SQLITE_CONSTRAINT") && /sync_wizard_runs\.active/.test(String(error?.message))) throw wizardError("A Full Sync wizard run is already active.", "RUN_ACTIVE");
    throw error;
  }
  return getWizardRun(id);
}

export function getWizardRun(id) {
  return shapeRun(db.prepare("SELECT * FROM sync_wizard_runs WHERE id = ?").get(String(id || "")));
}

export function getActiveWizardRun() {
  return shapeRun(db.prepare("SELECT * FROM sync_wizard_runs WHERE active = 1").get());
}

export function getLatestCompletedWizardRun() {
  return shapeRun(db.prepare("SELECT * FROM sync_wizard_runs WHERE stage = 'completed' ORDER BY finished_at DESC, created_at DESC LIMIT 1").get());
}

export function listWizardRuns(limit = 10) {
  return db.prepare("SELECT * FROM sync_wizard_runs ORDER BY created_at DESC LIMIT ?").all(Math.min(Math.max(Number(limit) || 10, 1), 50)).map(shapeRun);
}

// Compare-and-set: only transitions an active run, optionally from an expected stage.
function setWizardStageUnfenced(id, stage, stageStatus, { expectStage = "", error = "", plektRevision = null, snapshot, summary } = {}) {
  const sets = ["stage = @stage", "stage_status = @stageStatus", "updated_at = @at", "error = @error"];
  const args = { id, stage, stageStatus, at: now(), error: String(error || "").slice(0, 500), expectStage };
  if (plektRevision != null) { sets.push("plekt_revision = @plektRevision"); args.plektRevision = Number(plektRevision); }
  if (snapshot !== undefined) { sets.push("snapshot_json = @snapshot"); args.snapshot = jsonOrNull(snapshot); }
  if (summary !== undefined) { sets.push("summary_json = @summary"); args.summary = jsonOrNull(summary); }
  if (WIZARD_TERMINAL_STAGES.includes(stage)) { sets.push("active = 0", "finished_at = @at"); }
  return db.prepare(`UPDATE sync_wizard_runs SET ${sets.join(", ")} WHERE id = @id AND active = 1 AND (@expectStage = '' OR stage = @expectStage)`).run(args).changes === 1;
}

function setWizardStageStatusUnfenced(id, stageStatus, error = "") {
  return db.prepare("UPDATE sync_wizard_runs SET stage_status = ?, error = ?, updated_at = ? WHERE id = ? AND active = 1")
    .run(stageStatus, String(error || "").slice(0, 500), now(), id).changes === 1;
}

// False once the run ended or this worker lost its lease.
export function isWizardRunActive(id) {
  return db.prepare("SELECT 1 FROM sync_wizard_runs WHERE id = ? AND active = 1").get(id) != null && wizardLeaseHeld();
}

export function cancelWizardRun(id) {
  return setWizardStageUnfenced(id, "cancelled", "cancelled");
}

// Discard removes the run's scan data, previews and outcomes. In-flight writes
// are unaccounted after this, so it is refused until they are reconciled
// (resume the stage) or the caller explicitly forces it.
export function discardWizardRun(id, { force = false } = {}) {
  return db.transaction(() => {
    const run = getWizardRun(id);
    if (!run) return null;
    if (run.stage === "discarded") return run;
    const inFlight = db.prepare("SELECT COUNT(*) AS n FROM sync_wizard_actions WHERE run_id = ? AND status = 'in_flight'").get(id).n;
    if (inFlight && !force) throw wizardError("Writes are still in flight; resume the stage to reconcile them or force the discard.", "ACTIONS_IN_FLIGHT");
    db.prepare("DELETE FROM sync_wizard_actions WHERE run_id = ?").run(id);
    db.prepare("DELETE FROM sync_wizard_previews WHERE run_id = ?").run(id);
    db.prepare("DELETE FROM sync_wizard_scan_units WHERE run_id = ?").run(id);
    db.prepare(`UPDATE sync_wizard_runs SET stage='discarded', stage_status='discarded', active=0, snapshot_json='null',
      finished_at=COALESCE(finished_at, ?), updated_at=? WHERE id = ?`).run(now(), now(), id);
    return getWizardRun(id);
  }).immediate();
}

// ---- scan units ----
export function getScanUnits(runId, { withInventory = false } = {}) {
  const columns = "run_id, connection_id, library_id, provider, status, cursor_json, item_count, attempts, fingerprint, error, updated_at";
  return db.prepare(`SELECT ${columns}${withInventory ? ", inventory_json" : ""} FROM sync_wizard_scan_units WHERE run_id = ? ORDER BY connection_id, library_id`)
    .all(runId).map(shapeUnit);
}

function beginScanUnitUnfenced(runId, connectionId, libraryId, fingerprint = "") {
  return db.prepare(`UPDATE sync_wizard_scan_units SET status='running', attempts=CASE WHEN status='running' THEN attempts ELSE attempts+1 END, fingerprint=?, error='', updated_at=?
    WHERE run_id=? AND connection_id=? AND library_id=? AND status IN ('pending','running','failed')`)
    .run(String(fingerprint || ""), now(), runId, connectionId, libraryId).changes === 1;
}

// Persisted after every page so progress is visible and a restart knows where
// the interrupted scan had reached. Partial data is never stored as inventory.
function checkpointScanUnitUnfenced(runId, connectionId, libraryId, cursor, itemCount = 0) {
  db.prepare(`UPDATE sync_wizard_scan_units SET cursor_json=?, item_count=?, updated_at=?
    WHERE run_id=? AND connection_id=? AND library_id=? AND status='running'`)
    .run(toJson(cursor), Number(itemCount) || 0, now(), runId, connectionId, libraryId);
}

// ---- persisted raw pages of an in-progress scan unit (page-level resume) ----
export const RESUME_PAGE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function recordScanPageUnfenced(runId, connectionId, libraryId, pageKey, raw) {
  db.prepare(`INSERT OR REPLACE INTO sync_wizard_scan_pages (run_id, connection_id, library_id, page_key, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(runId, connectionId, libraryId, pageKey, toJson(raw), now());
}

export function clearScanPages(runId, connectionId, libraryId) {
  db.prepare("DELETE FROM sync_wizard_scan_pages WHERE run_id=? AND connection_id=? AND library_id=?").run(runId, connectionId, libraryId);
}

// Returns Map(pageKey -> JSON text). Pages older than the age limit are dropped:
// a server that changed meanwhile is rescanned from page one rather than trusted.
export function loadScanPages(runId, connectionId, libraryId, { maxAgeMs = RESUME_PAGE_MAX_AGE_MS } = {}) {
  db.prepare("DELETE FROM sync_wizard_scan_pages WHERE run_id=? AND connection_id=? AND library_id=? AND created_at < ?")
    .run(runId, connectionId, libraryId, now() - maxAgeMs);
  return new Map(db.prepare("SELECT page_key, payload_json FROM sync_wizard_scan_pages WHERE run_id=? AND connection_id=? AND library_id=?")
    .all(runId, connectionId, libraryId).map((row) => [row.page_key, row.payload_json]));
}

function completeScanUnitUnfenced(runId, connectionId, libraryId, inventory) {
  clearScanPages(runId, connectionId, libraryId);
  const count = Array.isArray(inventory?.records) ? inventory.records.length : 0;
  db.prepare(`UPDATE sync_wizard_scan_units SET status='complete', inventory_json=?, item_count=?, error='', updated_at=?
    WHERE run_id=? AND connection_id=? AND library_id=?`).run(toJson(inventory), count, now(), runId, connectionId, libraryId);
}

function failScanUnitUnfenced(runId, connectionId, libraryId, error, { exclude = false } = {}) {
  clearScanPages(runId, connectionId, libraryId);
  db.prepare(`UPDATE sync_wizard_scan_units SET status=?, inventory_json=NULL, error=?, updated_at=?
    WHERE run_id=? AND connection_id=? AND library_id=?`)
    .run(exclude ? "excluded" : "failed", String(error || "").slice(0, 500), now(), runId, connectionId, libraryId);
}

// Forces a rescan of exactly these units (drift). Their stored inventory is dropped.
function resetScanUnitsUnfenced(runId, units) {
  const stmt = db.prepare(`UPDATE sync_wizard_scan_units SET status='pending', inventory_json=NULL, cursor_json='{}', item_count=0,
    attempts=0, error='', updated_at=? WHERE run_id=? AND connection_id=? AND library_id=?`);
  db.transaction(() => {
    for (const unit of units) { stmt.run(now(), runId, unit.connectionId, unit.libraryId); clearScanPages(runId, unit.connectionId, unit.libraryId); }
  }).immediate();
}

// ---- previews and actions ----
function createPreviewUnfenced(runId, stage, { plektRevision, fingerprints = [], summary = {}, actions = [] }) {
  const id = crypto.randomUUID();
  const at = now();
  db.transaction(() => {
    db.prepare(`UPDATE sync_wizard_previews SET status='superseded', updated_at=? WHERE run_id=? AND stage=? AND status='current'`).run(at, runId, stage);
    db.prepare(`UPDATE sync_wizard_actions SET status='skipped', error='preview_superseded', updated_at=?
      WHERE run_id=? AND stage=? AND status='pending' AND preview_id IN (SELECT id FROM sync_wizard_previews WHERE status='superseded')`).run(at, runId, stage);
    db.prepare(`INSERT INTO sync_wizard_previews (id, run_id, stage, status, plekt_revision, fingerprints_json, summary_json, created_at, updated_at)
      VALUES (?, ?, ?, 'current', ?, ?, ?, ?, ?)`).run(id, runId, stage, Number(plektRevision) || 0, toJson(fingerprints), toJson(summary), at, at);
    const insert = db.prepare(`INSERT INTO sync_wizard_actions (run_id, preview_id, stage, connection_id, kind, idempotency_key, payload_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const action of actions) {
      const key = String(action.key || "");
      if (!key) throw new Error("Every wizard action needs an idempotency key");
      insert.run(runId, id, stage, String(action.connectionId || ""), String(action.kind || ""), key, toJson(action.payload || {}), at);
    }
  }).immediate();
  return getPreview(id);
}

export function getPreview(id) {
  return shapePreview(db.prepare("SELECT * FROM sync_wizard_previews WHERE id = ?").get(String(id || "")));
}

export function getCurrentPreview(runId, stage) {
  return shapePreview(db.prepare("SELECT * FROM sync_wizard_previews WHERE run_id=? AND stage=? AND status='current' ORDER BY created_at DESC LIMIT 1").get(runId, stage));
}

export function listPreviews(runId) {
  return db.prepare("SELECT * FROM sync_wizard_previews WHERE run_id = ? ORDER BY created_at").all(runId).map(shapePreview);
}

// A stale preview can never be applied: its unstarted actions are skipped.
// In-flight actions are left for readback reconciliation.
function markPreviewStaleUnfenced(id) {
  return db.transaction(() => {
    const changed = db.prepare("UPDATE sync_wizard_previews SET status='stale', approved_at=NULL, updated_at=? WHERE id=? AND status='current'").run(now(), id).changes === 1;
    if (changed) db.prepare("UPDATE sync_wizard_actions SET status='skipped', error='preview_stale', updated_at=? WHERE preview_id=? AND status='pending'").run(now(), id);
    return changed;
  }).immediate();
}

// A title left out of that server on the Initial sync page (syncWizardPushOut.js marks it). Only a pick of that very
// action releases it: approving everything, a server or a retry never does.
const NOT_LEFT_OUT_SQL = "json_extract(payload_json,'$.leftOutTitle') IS NULL";

// Approves the whole preview: every pending action is released for apply, except titles left out of their server.
export function approvePreview(id) {
  return db.transaction(() => {
    const first = db.prepare("SELECT 1 FROM sync_wizard_previews WHERE id=? AND approved_at IS NULL").get(id);
    const changed = db.prepare("UPDATE sync_wizard_previews SET approved_at=COALESCE(approved_at, ?), updated_at=? WHERE id=? AND status='current'").run(now(), now(), id).changes === 1;
    if (changed && first) db.prepare(`UPDATE sync_wizard_actions SET held=1 WHERE preview_id=? AND status='pending' AND NOT (${NOT_LEFT_OUT_SQL})`).run(id);
    if (changed) db.prepare(`UPDATE sync_wizard_actions SET held=0 WHERE preview_id=? AND held=1 AND ${NOT_LEFT_OUT_SQL}`).run(id);
    return changed;
  }).immediate();
}

/**
 * Partial approval: releases only the pending actions named by id and/or on the named servers.
 * Every other pending action is held (unapproved) and stays so until a later approval; the preview
 * is not voided. Returns the number of actions released (throws NOTHING_SELECTED when none match), or
 * null when the preview is not current.
 */
export function approvePreviewSelection(id, { actionIds = [], connectionIds = [] } = {}) {
  return db.transaction(() => {
    const preview = db.prepare("SELECT approved_at FROM sync_wizard_previews WHERE id=? AND status='current'").get(id);
    if (!preview) return null;
    if (preview.approved_at == null) db.prepare("UPDATE sync_wizard_actions SET held=1 WHERE preview_id=? AND status='pending'").run(id);
    const ids = (actionIds || []).map(Number).filter(Number.isInteger);
    const servers = (connectionIds || []).map(String).filter(Boolean);
    let released = 0;
    if (ids.length) released += db.prepare(`UPDATE sync_wizard_actions SET held=0 WHERE preview_id=? AND status='pending' AND held=1 AND id IN (${ids.map(() => "?").join(",")})`).run(id, ...ids).changes;
    if (servers.length) released += db.prepare(`UPDATE sync_wizard_actions SET held=0 WHERE preview_id=? AND status='pending' AND held=1 AND ${NOT_LEFT_OUT_SQL} AND connection_id IN (${servers.map(() => "?").join(",")})`).run(id, ...servers).changes;
    // Nothing matched: roll the whole approval back (no action ends up held, the preview stays unapproved).
    if (!released) throw wizardError("None of the chosen actions are pending in this preview.", "NOTHING_SELECTED", 400);
    db.prepare("UPDATE sync_wizard_previews SET approved_at=COALESCE(approved_at, ?), updated_at=? WHERE id=?").run(now(), now(), id);
    return released;
  }).immediate();
}

export const WRITE_DECISIONS = Object.freeze(["approved", "held", "rejected"]);
// A rejected write is a skipped action with this error: never written, never a "not approved" leftover, and reversible
// (it goes back to a held pending action) while its preview is current.
export const REJECTED_ERROR = "rejected";

/**
 * Review's decision on push-out writes: `approved` releases them, `held` puts them back to unapproved (pending, not
 * applied), `rejected` takes them out (skipped "rejected", reversible). Targets are the pending or rejected actions of the
 * current preview matching any of `actionIds`, `connectionIds` or `idempotencyKeys`. Returns the number changed; throws
 * NOTHING_SELECTED when none match, null when the preview is not current.
 */
export function decidePreviewActions(id, decision, { actionIds = [], connectionIds = [], idempotencyKeys = [], all = false } = {}) {
  if (!WRITE_DECISIONS.includes(decision)) throw wizardError("Decision must be approved, held or rejected.", "INVALID_DECISION", 400);
  return db.transaction(() => {
    const preview = db.prepare("SELECT approved_at FROM sync_wizard_previews WHERE id=? AND status='current'").get(id);
    if (!preview) return null;
    const ids = (actionIds || []).map(Number).filter(Number.isInteger);
    const servers = (connectionIds || []).map(String).filter(Boolean);
    const keys = (idempotencyKeys || []).map(String).filter(Boolean);
    const marks = (list) => list.map(() => "?").join(",");
    const bulk = decision === "approved" ? ` AND ${NOT_LEFT_OUT_SQL}` : "";
    const picks = [];
    const args = [];
    if (ids.length) { picks.push(`id IN (${marks(ids)})`); args.push(...ids); }
    if (servers.length) { picks.push(`(connection_id IN (${marks(servers)})${bulk})`); args.push(...servers); }
    if (keys.length) { picks.push(`(idempotency_key IN (${marks(keys)})${bulk})`); args.push(...keys); }
    const targets = all
      ? db.prepare(`SELECT id, status FROM sync_wizard_actions WHERE preview_id=? AND (status='pending' OR (status='skipped' AND error=?)) AND kind NOT IN (${AUTO_KINDS_SQL}) AND kind NOT IN (${LOCK_IN_KINDS_SQL})${bulk}`).all(id, REJECTED_ERROR)
      : picks.length
        ? db.prepare(`SELECT id, status FROM sync_wizard_actions WHERE preview_id=? AND (status='pending' OR (status='skipped' AND error=?)) AND kind NOT IN (${AUTO_KINDS_SQL}) AND kind NOT IN (${LOCK_IN_KINDS_SQL}) AND (${picks.join(" OR ")})`).all(id, REJECTED_ERROR, ...args)
        : [];
    if (!targets.length) throw wizardError("None of the chosen actions can be decided in this preview.", "NOTHING_SELECTED", 400);
    const targetIds = targets.map((row) => row.id);
    const inTargets = `id IN (${marks(targetIds)})`;
    const at = now();
    // Whatever the decision, a rejected write first comes back as a held pending action.
    db.prepare(`UPDATE sync_wizard_actions SET status='pending', error='', held=1, updated_at=? WHERE ${inTargets} AND status='skipped'`).run(at, ...targetIds);
    if (decision === "held") db.prepare(`UPDATE sync_wizard_actions SET held=1, updated_at=? WHERE ${inTargets} AND status='pending'`).run(at, ...targetIds);
    else if (decision === "rejected") db.prepare(`UPDATE sync_wizard_actions SET status='skipped', error=?, held=0, updated_at=? WHERE ${inTargets} AND status='pending'`).run(REJECTED_ERROR, at, ...targetIds);
    else {
      // Same rule as a partial approval: the first approval holds everything not chosen.
      if (preview.approved_at == null) db.prepare(`UPDATE sync_wizard_actions SET held=1 WHERE preview_id=? AND status='pending' AND NOT (${inTargets})`).run(id, ...targetIds);
      db.prepare(`UPDATE sync_wizard_actions SET held=0, updated_at=? WHERE ${inTargets} AND status='pending'`).run(at, ...targetIds);
      db.prepare("UPDATE sync_wizard_previews SET approved_at=COALESCE(approved_at, ?), updated_at=? WHERE id=?").run(at, at, id);
    }
    return targetIds.length;
  }).immediate();
}

// Idempotency keys of a preview's rejected writes (what a rebuilt preview keeps rejected).
export function listRejectedKeys(previewId) {
  return db.prepare("SELECT idempotency_key FROM sync_wizard_actions WHERE preview_id=? AND status='skipped' AND error=?").all(previewId, REJECTED_ERROR).map((row) => row.idempotency_key);
}

// Rejects the pending actions of a fresh preview whose idempotency key the user rejected on the previous one.
export function rejectPendingByKeys(previewId, keys) {
  const list = [...keys];
  if (!list.length) return 0;
  return db.prepare(`UPDATE sync_wizard_actions SET status='skipped', error=?, held=0, updated_at=? WHERE preview_id=? AND status='pending' AND kind NOT IN (${AUTO_KINDS_SQL}) AND kind NOT IN (${LOCK_IN_KINDS_SQL}) AND idempotency_key IN (${list.map(() => "?").join(",")})`)
    .run(REJECTED_ERROR, now(), previewId, ...list).changes;
}

// Replaces the stored fingerprint of one library (the wizard adjusts it for its own writes).
function adjustPreviewFingerprintUnfenced(id, connectionId, libraryId, delta) {
  const row = db.prepare("SELECT fingerprints_json FROM sync_wizard_previews WHERE id=? AND status='current'").get(id);
  if (!row) return;
  const entries = parseJson(row.fingerprints_json, []);
  for (const entry of entries) {
    const match = /^watched:(-?\d+)$/.exec(String(entry.fingerprint || ""));
    if (entry.connectionId === connectionId && String(entry.libraryId) === String(libraryId) && match) entry.fingerprint = `watched:${Number(match[1]) + delta}`;
  }
  db.prepare("UPDATE sync_wizard_previews SET fingerprints_json=?, updated_at=? WHERE id=?").run(toJson(entries), now(), id);
}

// Re-baselines every library fingerprint of a current preview (push out: the per-item recheck, not the
// library count, decides whether an item is still safe to write).
function setPreviewFingerprintsUnfenced(id, fingerprints) {
  db.prepare("UPDATE sync_wizard_previews SET fingerprints_json=?, updated_at=? WHERE id=? AND status='current'").run(toJson(fingerprints), now(), id);
}

function adoptPreviewRevisionUnfenced(id, plektRevision) {
  db.prepare("UPDATE sync_wizard_previews SET plekt_revision=?, updated_at=? WHERE id=? AND status='current'").run(Number(plektRevision), now(), id);
}

// One stored action row (with its payload parsed), for the Pull in candidate pick and Manual Review Reject.
export function getWizardActionRow(id) {
  const row = db.prepare("SELECT id, run_id, preview_id, connection_id, kind, idempotency_key, status, payload_json FROM sync_wizard_actions WHERE id=?").get(Number(id));
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload_json || "{}") };
}
// Writes the payload of a pending action (the candidate the user picked) before it is approved.
export function updateWizardActionPayload(id, payload) {
  db.prepare("UPDATE sync_wizard_actions SET payload_json=?, updated_at=? WHERE id=?").run(toJson(payload), now(), Number(id));
}
// Takes a pending action out of the preview without writing it (it went to Manual Review instead).
export function skipWizardAction(id, error) {
  db.prepare("UPDATE sync_wizard_actions SET status='skipped', error=?, held=0, updated_at=? WHERE id=? AND status='pending'").run(String(error || "").slice(0, 500), now(), Number(id));
}

// `auto: true` picks the stage's own automatic actions (AUTO_ACTION_KINDS, approval not needed); otherwise
// only approved (released) actions of every other kind.
export function nextPendingActions(previewId, limit, { auto = false } = {}) {
  // Lock-in kinds (a Fix match, a merge) are written when the user picks or confirms, never by the batch apply.
  const filter = auto ? `kind IN (${AUTO_KINDS_SQL})` : `held=0 AND kind NOT IN (${AUTO_KINDS_SQL}) AND kind NOT IN (${LOCK_IN_KINDS_SQL})`;
  return db.prepare(`SELECT * FROM sync_wizard_actions WHERE preview_id=? AND status='pending' AND ${filter} ORDER BY id LIMIT ?`).all(previewId, limit).map(shapeAction);
}

export function listActionsByStatus(previewId, status, { released = false, auto = null } = {}) {
  const kinds = auto === true ? ` AND kind IN (${AUTO_KINDS_SQL})` : auto === false ? ` AND kind NOT IN (${AUTO_KINDS_SQL})` : "";
  return db.prepare(`SELECT * FROM sync_wizard_actions WHERE preview_id=? AND status=?${released ? " AND held=0" : ""}${kinds} ORDER BY id`).all(previewId, status).map(shapeAction);
}

// Atomic claim: only a pending action can become in flight, once per attempt.
function markActionInFlightUnfenced(id) {
  return db.prepare("UPDATE sync_wizard_actions SET status='in_flight', attempts=attempts+1, updated_at=? WHERE id=? AND status='pending'").run(now(), id).changes === 1;
}

function setActionStatusUnfenced(id, status, { outcome = null, error = "" } = {}) {
  if (!ACTION_STATUSES.includes(status)) throw new Error(`Invalid action status: ${status}`);
  db.prepare("UPDATE sync_wizard_actions SET status=?, outcome_json=?, error=?, updated_at=? WHERE id=?")
    .run(status, jsonOrNull(outcome), String(error || "").slice(0, 500), now(), id);
}

// Connections the wizard has already written to for this preview: their stored
// inventory no longer describes the server, so a replan must rescan them.
export function connectionsWithWrites(previewId) {
  return db.prepare(`SELECT DISTINCT connection_id FROM sync_wizard_actions WHERE preview_id=? AND status IN ('succeeded','failed') AND connection_id<>'' AND kind NOT IN (${AUTO_KINDS_SQL})`)
    .all(previewId).map((row) => row.connection_id);
}

export function actionCounts(runId, stage = "") {
  // Pending actions of a partially approved preview that are not yet approved count as "held".
  const rows = db.prepare(`SELECT stage, CASE WHEN status='pending' AND kind IN (${LOCK_IN_KINDS_SQL}) THEN 'decision' WHEN status='pending' AND held=1 THEN 'held' ELSE status END AS status, COUNT(*) AS n FROM sync_wizard_actions
    WHERE run_id = ? AND (? = '' OR stage = ?) AND kind NOT IN (${AUTO_KINDS_SQL})
    GROUP BY stage, 2`).all(runId, stage, stage);
  const counts = {};
  for (const row of rows) (counts[row.stage] ||= {})[row.status] = row.n;
  return counts;
}

// Finishing a stage with unapproved work: every action still pending (held or released but not run) is left
// unsent and recorded as skipped "not_applied", and the stage's current preview is retired. Refused while any
// action of the run is in flight.
export function finishStageUnapplied(runId, stage) {
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM sync_wizard_actions WHERE run_id=? AND status='in_flight'").get(runId)) throw wizardError("A batch is still running; wait for it or cancel it first.", "ACTIONS_IN_FLIGHT");
    const result = db.prepare(`UPDATE sync_wizard_actions SET status='skipped', error='not_applied', held=0, updated_at=? WHERE run_id=? AND stage=? AND status='pending' AND kind NOT IN (${AUTO_KINDS_SQL})`).run(now(), runId, stage);
    // An automatic action left pending (its job was interrupted) was never a choice of the user: not "not approved".
    db.prepare(`UPDATE sync_wizard_actions SET status='skipped', error='stage_finished', updated_at=? WHERE run_id=? AND stage=? AND status='pending' AND kind IN (${AUTO_KINDS_SQL})`).run(now(), runId, stage);
    db.prepare("UPDATE sync_wizard_previews SET status='stale', updated_at=? WHERE run_id=? AND stage=? AND status='current'").run(now(), runId, stage);
    return result.changes;
  }).immediate();
}

// An unsent write that a later preview of the same stage planned again is judged by that newer action (sent, failed or
// left unsent once more), so approving it afterwards clears "not approved". Actions a retry dropped do not count.
const NOT_REPLANNED = (alias) => `NOT EXISTS (SELECT 1 FROM sync_wizard_actions n WHERE n.run_id=${alias}.run_id AND n.stage=${alias}.stage AND n.idempotency_key=${alias}.idempotency_key AND n.id>${alias}.id AND n.error<>'not_in_retry')`;

// Per stage, how many actions were left unsent when the stage was finished. Automatic (queue_review) actions
// are never "not approved": runs from before they were auto-queued report them in legacyReviewNotAppliedCounts.
export function notAppliedCounts(runId) {
  const counts = {};
  for (const row of db.prepare(`SELECT stage, COUNT(*) AS n FROM sync_wizard_actions a WHERE run_id=? AND status='skipped' AND error='not_applied' AND kind NOT IN (${AUTO_KINDS_SQL}) AND ${NOT_REPLANNED("a")} GROUP BY stage`).all(runId)) counts[row.stage] = row.n;
  return counts;
}

export function legacyReviewNotAppliedCounts(runId) {
  const counts = {};
  for (const row of db.prepare(`SELECT stage, COUNT(*) AS n FROM sync_wizard_actions WHERE run_id=? AND status='skipped' AND error='not_applied' AND kind IN (${AUTO_KINDS_SQL}) GROUP BY stage`).all(runId)) counts[row.stage] = row.n;
  return counts;
}

// Pull in's automatic Manual Review queueing for the whole run (every pull-in preview): `sent` reviews this
// run created, `alreadyPending` items that already had a pending review, and the review ids.
const reviewIsPending = (reviewId) => db.prepare("SELECT status FROM manual_watch_reviews WHERE id = ?").get(String(reviewId))?.status === "pending";

export function reviewQueueSummary(runId) {
  const result = { sent: 0, alreadyPending: 0, skipped: 0, failed: 0, pending: 0, reviewIds: [] };
  const rows = db.prepare(`SELECT status, error, outcome_json FROM sync_wizard_actions WHERE run_id=? AND kind IN (${AUTO_KINDS_SQL}) ORDER BY id`).all(runId);
  for (const row of rows) {
    const outcome = parseJson(row.outcome_json, null) || {};
    // A review already decided (approved, dismissed or rejected) is not waiting for anyone: it is not "new to decide".
    if (row.status === "succeeded" && outcome.reviewId && !reviewIsPending(outcome.reviewId)) continue;
    if (row.status === "succeeded") {
      if (outcome.queued === false) result.alreadyPending += 1; else result.sent += 1;
      if (outcome.reviewId && !result.reviewIds.includes(outcome.reviewId)) result.reviewIds.push(outcome.reviewId);
    } else if (row.status === "skipped") { if (row.error === "review_already_pending") result.alreadyPending += 1; else if (!["preview_superseded", "preview_stale"].includes(row.error)) result.skipped += 1; }
    else if (row.status === "failed") result.failed += 1;
    else result.pending += 1;
  }
  return result;
}

// ---- read-only paged item list for the Settings UI ----
// Status filters: an ACTION_STATUSES value, "held" (pending, not approved), "not_applied" (left unsent by
// Finish stage), "unresolved" or "couldnt_match". Unresolved items are never actions: each stage preview stores
// them in its summary, so they are paged from the chosen preview's summary instead of the actions table.
// "couldnt_match" pages the preview's per-title list (one entry per title, with the servers it affects).
// Automatic actions (AUTO_ACTION_KINDS) are never listed or counted here.
// "not_on_server" pages the push-out preview's stored title list (summary.notOnServer), one entry per server and
// title. "tracker_writes" pages a tracker preview's plays (its actions, uncapped) with their ids. Both are
// read-only lists: no count or write decision reads them.
export const ACTION_LIST_FILTERS = Object.freeze([...ACTION_STATUSES, "held", "rejected", "not_applied", "unresolved", "couldnt_match", "not_on_server", "tracker_writes"]);
const ACTION_LIST_MAX = 200;

// The film a pick names, for the row: its title and year when Plekt's search gave them.
function pickLabel(picked) {
  if (!picked || typeof picked !== "object") return "";
  const name = String(picked.title || picked.name || "").trim();
  const year = picked.year ? ` (${picked.year})` : "";
  return name ? `${name}${year}` : "";
}

const WRITE_KINDS = Object.freeze({ push_watched: "watched_mark", push_ids: "id_write", retry_reject: "unwatch" });
function decisionOf(row) {
  if (row.status === "pending") return row.held === 1 || row.preview_approved_at == null ? "held" : "approved";
  if (row.status === "skipped" && row.error === REJECTED_ERROR) return "rejected";
  if (row.status === "succeeded") return "applied";
  return row.status;
}

function actionItem(row) {
  const payload = parseJson(row.payload_json, {});
  const outcome = parseJson(row.outcome_json, null);
  const media = payload.media || payload.item || {};
  return {
    id: row.id, previewId: row.preview_id, connectionId: row.connection_id, kind: row.kind,
    provider: String(payload.provider || payload.wizard?.provider || ""),
    title: String(payload.item?.label || media.title || payload.title || (payload.reviewId ? `Review ${payload.reviewId}` : "")),
    season: media.season ?? payload.season ?? null, episode: media.episode ?? payload.episode ?? null,
    // A pending action is approved once its preview is approved and the action is not held back.
    // Left unsent by Finish stage: stored as skipped "not_applied", listed as its own status.
    ...(identityLabel(payload.item?.ids) ? { ids: identityLabel(payload.item.ids) } : {}),
    status: row.status === "pending" && row.held === 1 ? "held" : row.status === "skipped" && row.error === "not_applied" ? "not_applied" : row.status === "skipped" && row.error === REJECTED_ERROR ? "rejected" : row.status,
    // Review's view of a write: approved, held, rejected, applied (landed), failed; anything else keeps its status.
    // writeKind groups the push-out kinds for counting: watched_mark, id_write, unwatch.
    decision: decisionOf(row), writeKind: WRITE_KINDS[row.kind] || row.kind, idempotencyKey: row.idempotency_key, approved: row.status === "pending" ? row.held !== 1 && row.preview_approved_at != null : null,
    watchedAt: payload.watchedAt || payload.item?.watchedAt || null, attempts: row.attempts,
    error: row.error || "", detail: String(outcome?.dateNote || ""),
    // Plain preview lines (candidate check, identity merge) stored with the action when it was planned.
    ...(payload.leftOutTitle ? { leftOutTitle: String(payload.leftOutTitle) } : {}),
    ...(Array.isArray(payload.explain) ? { explain: payload.explain.slice(0, 6).map(String) } : {}),
    // The title's link key: a match fix and its "Is this watched?" review with the same key share one card.
    ...(payload.fix === "wrong_ids" && payload.link ? { link: String(payload.link) } : {}),
    // A match fix opens the Fix match popup, which searches Plekt's own sources (no server candidates are listed). The
    // title and year seed the search.
    // A Fix match or a merge is decided one row at a time (picked or confirmed), never approved in a batch.
    ...(LOCK_IN_KINDS.includes(row.kind) ? { lockIn: true } : {}),
    // Once a pick is locked in, the row says so and names the film the user chose.
    ...(outcome?.lockedIn ? { lockedIn: true, matchedTo: pickLabel(payload.pickedIdentity) } : {}),
    ...(payload.fix === "wrong_ids" ? { fixable: true, searchTitle: String(media.title || ""), ...(payload.year ? { year: payload.year } : {}) } : {}),
  };
}

/**
 * Paged items of one stage of a run. `previewId` defaults to the stage's current preview, else its latest;
 * "all" lists every preview of the stage (Summary totals). Returns { total, items, previewId, stored? }.
 */
export function listWizardActionItems(runId, { stage, status = "", connectionId = "", previewId = "", reason = "", cause = "", offset = 0, limit = 50 } = {}) {
  if (!WIZARD_STAGES.includes(stage) || stage === "scope") throw wizardError("Unknown wizard stage.", "INVALID_STAGE", 400);
  if (status && !ACTION_LIST_FILTERS.includes(status)) throw wizardError("Unknown item status.", "INVALID_STATUS", 400);
  const start = Math.max(Number.parseInt(offset, 10) || 0, 0);
  const size = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), ACTION_LIST_MAX);
  let preview = null;
  // Review's Couldn't match and mismatch lists live on run.summary.reviewPlan, even once a review-decision preview exists.
  if (stage === "review" && ["unresolved", "couldnt_match", "not_on_server"].includes(status)) preview = { id: "", summary: getWizardRun(runId)?.summary?.reviewPlan || null };
  else if (previewId && previewId !== "all") {
    preview = getPreview(previewId);
    if (!preview || preview.runId !== runId || preview.stage !== stage) throw wizardError("That preview does not belong to this run and stage.", "PREVIEW_NOT_FOUND", 404);
  } else if (previewId !== "all" || ["unresolved", "couldnt_match", "not_on_server"].includes(status)) {
    preview = getCurrentPreview(runId, stage)
      || shapePreview(db.prepare("SELECT * FROM sync_wizard_previews WHERE run_id=? AND stage=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(runId, stage));
  }
  if (status === "unresolved") {
    // Stored sample: actionable items only (syncWizardUnresolved.js). reasons = stored counts per reason for the
    // server filter; unresolvedByReason = the complete counts of the whole preview, including items never stored.
    const forServer = (Array.isArray(preview?.summary?.unresolved) ? preview.summary.unresolved : [])
      .filter((entry) => !connectionId || entry.connectionId === connectionId || entry.provider === connectionId);
    const reasons = {};
    for (const entry of forServer) reasons[entry.reason] = (reasons[entry.reason] || 0) + 1;
    const byReason = reason ? forServer.filter((entry) => entry.reason === reason) : forServer;
    // Tracker ID mismatches carry their cause ("contradicts" or "tracker_review"); the older ones were all contradictions.
    const list = cause ? byReason.filter((entry) => (entry.cause || (entry.reason === "tracker_ambiguous" ? "contradicts" : "")) === cause) : byReason;
    return {
      total: list.length, stored: forServer.length, reasons, unresolvedByReason: preview?.summary?.unresolvedByReason || {},
      unresolvedCount: Number(preview?.summary?.unresolvedCount) || 0, previewId: preview?.id || "",
      items: list.slice(start, start + size).map((entry) => ({
        connectionId: entry.connectionId || "", provider: entry.provider || "", title: entry.title || "", season: entry.season ?? null,
        episode: entry.episode ?? null, status: "unresolved", reason: entry.reason || "", detail: entry.detail || "", ids: entry.ids || "",
        ...(entry.cause ? { cause: entry.cause, conflicts: Array.isArray(entry.conflicts) ? entry.conflicts : [] } : {}),
      })),
    };
  }
  if (status === "not_on_server") {
    const forServer = (Array.isArray(preview?.summary?.notOnServer) ? preview.summary.notOnServer : []).filter((entry) => !connectionId || entry.connectionId === connectionId);
    // `count` is the complete number (the summary counts); `total` is what is stored for listing.
    const server = (preview?.summary?.servers || []).find((entry) => entry.connectionId === connectionId);
    const count = connectionId ? Number(server?.unresolved?.missing_item) || 0 : Number(preview?.summary?.unresolvedByReason?.missing_item) || 0;
    return {
      total: forServer.length, count, previewId: preview?.id || "",
      items: forServer.slice(start, start + size).map((entry) => ({ connectionId: entry.connectionId, provider: "", title: entry.title || "", season: entry.season ?? null, episode: entry.episode ?? null, status: "not_on_server", reason: "missing_item" })),
    };
  }
  if (status === "couldnt_match") {
    const titles = (Array.isArray(preview?.summary?.unresolvedTitles) ? preview.summary.unresolvedTitles : [])
      .filter((entry) => !connectionId || (entry.servers || []).includes(connectionId))
      .filter((entry) => !reason || (entry.causes || []).includes(reason));
    return {
      total: titles.length, titleCount: Number(preview?.summary?.unresolvedTitleCount) || 0, previewId: preview?.id || "",
      items: titles.slice(start, start + size).map((entry) => ({ ...entry, status: "couldnt_match" })),
    };
  }
  if (previewId !== "all" && !preview) return { total: 0, items: [], counts: {}, servers: [], previewId: "" };
  const scope = ["a.run_id = @runId", "a.stage = @stage", `a.kind NOT IN (${AUTO_KINDS_SQL})`];
  const args = { runId, stage };
  if (preview) { scope.push("a.preview_id = @previewId"); args.previewId = preview.id; }
  const where = [...scope];
  if (connectionId) { where.push("a.connection_id = @connectionId"); args.connectionId = connectionId; }
  if (status === "held") where.push("a.status = 'pending' AND a.held = 1");
  else if (status === "rejected") where.push(`a.status = 'skipped' AND a.error = '${REJECTED_ERROR}'`);
  else if (status === "not_applied") where.push(`a.status = 'skipped' AND a.error = 'not_applied'${preview ? "" : ` AND ${NOT_REPLANNED("a")}`}`);
  else if (status === "tracker_writes") where.push("a.kind = 'push_tracker_watched'");
  else if (status) { where.push("a.status = @status"); args.status = status; }
  const clause = where.join(" AND ");
  const total = db.prepare(`SELECT COUNT(*) AS n FROM sync_wizard_actions a WHERE ${clause}`).get(args).n;
  const rows = db.prepare(`SELECT a.*, p.approved_at AS preview_approved_at FROM sync_wizard_actions a LEFT JOIN sync_wizard_previews p ON p.id = a.preview_id
    WHERE ${clause} ORDER BY a.id LIMIT @limit OFFSET @offset`).all({ ...args, limit: size, offset: start });
  // Per-status counts for the whole listed preview(s), overall and per server ("held" split out of pending).
  const scopeArgs = { runId, stage, ...(preview ? { previewId: preview.id } : {}) };
  const counts = {};
  const servers = new Map();
  for (const row of db.prepare(`SELECT a.connection_id AS connectionId, CASE WHEN a.status='pending' AND a.kind IN (${LOCK_IN_KINDS_SQL}) THEN 'decision' WHEN a.status='pending' AND a.held=1 THEN 'held' WHEN a.status='skipped' AND a.error='not_applied' THEN 'not_applied' WHEN a.status='skipped' AND a.error='${REJECTED_ERROR}' THEN 'rejected' ELSE a.status END AS status,
    COUNT(*) AS n FROM sync_wizard_actions a WHERE ${scope.join(" AND ")} GROUP BY 1, 2 ORDER BY 1`).all(scopeArgs)) {
    counts[row.status] = (counts[row.status] || 0) + row.n;
    const server = servers.get(row.connectionId) || servers.set(row.connectionId, { connectionId: row.connectionId, counts: {} }).get(row.connectionId);
    server.counts[row.status] = row.n;
  }
  return { total, items: rows.map(actionItem), counts, servers: [...servers.values()], previewId: preview?.id || "all", previewStatus: preview?.status || "", previewApproved: preview ? preview.approvedAt != null : null };
}

/**
 * Locked-in match fixes and merges across all Pull in previews of one run so "Decided in this run" retains them after rebuilds.
 */
export function listLockedDecisions(runId) {
  if (!runId) return [];
  return db.prepare(`SELECT a.*, p.approved_at AS preview_approved_at FROM sync_wizard_actions a LEFT JOIN sync_wizard_previews p ON p.id = a.preview_id
    WHERE a.run_id = ? AND a.stage = 'pull_in' AND a.status = 'succeeded' AND a.kind IN (${LOCK_IN_KINDS_SQL})
    ORDER BY a.id`).all(runId).map(actionItem).filter((item) => item.lockedIn);
}

// Fenced worker writes: each re-checks the lease epoch in the same transaction.
export const setWizardStage = (...args) => fenced(() => setWizardStageUnfenced(...args));
export const setWizardStageStatus = (...args) => fenced(() => setWizardStageStatusUnfenced(...args));
export const beginScanUnit = (...args) => fenced(() => beginScanUnitUnfenced(...args));
export const checkpointScanUnit = (...args) => fenced(() => checkpointScanUnitUnfenced(...args));
export const recordScanPage = (...args) => fenced(() => recordScanPageUnfenced(...args));
export const completeScanUnit = (...args) => fenced(() => completeScanUnitUnfenced(...args));
export const failScanUnit = (...args) => fenced(() => failScanUnitUnfenced(...args));
export const resetScanUnits = (...args) => fenced(() => resetScanUnitsUnfenced(...args));
export const createPreview = (...args) => fenced(() => createPreviewUnfenced(...args));
export const markPreviewStale = (...args) => fenced(() => markPreviewStaleUnfenced(...args));
export const adjustPreviewFingerprint = (...args) => fenced(() => adjustPreviewFingerprintUnfenced(...args));
export const setPreviewFingerprints = (...args) => fenced(() => setPreviewFingerprintsUnfenced(...args));
export const adoptPreviewRevision = (...args) => fenced(() => adoptPreviewRevisionUnfenced(...args));
export const markActionInFlight = (...args) => fenced(() => markActionInFlightUnfenced(...args));
export const setActionStatus = (...args) => fenced(() => setActionStatusUnfenced(...args));
