import { collectReconciliationInventory } from "./reconciliationInventory.js";
import {
  beginScanUnit, checkpointScanUnit, clearScanPages, completeScanUnit, failScanUnit, getScanUnits, isWizardRunActive, loadScanPages,
  recordScanPage,
} from "./syncWizardStore.js";

export const SCAN_MAX_ATTEMPTS = 3;

// Identifies one persisted provider response (a library page or a Silo item detail).
export const scanPageKey = (info) => [info.feed, info.path || "", info.detail ? `detail:${info.detail}` : String(info.cursorIn ?? "")].join("|");

// One scan unit is a single (connection, library). A unit is stored only when
// its feeds finished completely, so an interrupted scan leaves nothing partial:
// on resume every unit that is not `complete` is scanned again, while finished
// units are skipped. Page cursors are persisted for progress and diagnosis; the
// provider feeds cannot start mid-library, so an interrupted unit restarts from
// its first page. A unit that keeps failing excludes its whole server.
// Servers scan concurrently (one worker per server connection) so one slow server never blocks another;
// within each server, its selected libraries still scan one at a time in bounded retry passes.
async function scanUnitAttempt({ runId, unit, connection, adapters, fingerprint, stopped, maxAttempts, log }) {
  if (!connection) {
    failScanUnit(runId, unit.connectionId, unit.libraryId, "connection_unavailable", { exclude: true });
    return;
  }
  if (unit.attempts >= maxAttempts) {
    failScanUnit(runId, unit.connectionId, unit.libraryId, unit.error || "scan_attempts_exhausted", { exclude: true });
    return;
  }
  let print = "";
  try { print = String(await fingerprint({ connectionId: unit.connectionId, libraryId: unit.libraryId, connection }) || ""); } catch { print = ""; }
  if (!beginScanUnit(runId, unit.connectionId, unit.libraryId, print)) return;
  try {
    // Page-level resume: pages persisted by an interrupted attempt replay through the
    // provider's normal strict checks (total, duplicates, overlap) and the scan
    // continues from the first page that was not stored. If that fails closed, the
    // stored pages are discarded and the unit restarts from page one.
    const stored = loadScanPages(runId, unit.connectionId, unit.libraryId);
    const attemptScan = async (replay) => {
      let replayedPages = 0;
      const result = await collectReconciliationInventory({
        connections: [{ ...connection, libraryIds: [unit.libraryId] }], adapters, isCancelled: stopped, log,
        ...(replay ? { resumePage: async (info) => { const payload = stored.get(scanPageKey(info)); if (payload) replayedPages += 1; return payload ? JSON.parse(payload) : null; } } : {}),
        onCheckpoint: async (page) => {
          if (page.replayed) return;
          checkpointScanUnit(runId, unit.connectionId, unit.libraryId,
            { feed: page.feed, libraryId: page.libraryId, cursorIn: page.cursorIn, cursorOut: page.cursorOut }, page.count);
          if (page.raw) recordScanPage(runId, unit.connectionId, unit.libraryId, scanPageKey(page), page.raw);
        },
      });
      return { result, replayedPages };
    };
    let { result, replayedPages } = await attemptScan(stored.size > 0);
    if ((!result.complete || result.inventories.length !== 1) && replayedPages > 0 && !(await stopped())) {
      log(`Resume of ${unit.connectionId} library ${unit.libraryId} failed closed (${result.errors.map((e) => e.message || e.reason).join("; ")}); restarting from page one.`);
      clearScanPages(runId, unit.connectionId, unit.libraryId);
      stored.clear();
      ({ result, replayedPages } = await attemptScan(false));
    }
    if (await stopped()) return;
    if (!result.complete || result.inventories.length !== 1) {
      const reason = result.errors.map((entry) => entry.message || entry.reason).join("; ") || "inventory_incomplete";
      failScanUnit(runId, unit.connectionId, unit.libraryId, reason, { exclude: unit.attempts + 1 >= maxAttempts });
      log(`Scan of ${unit.connectionId} library ${unit.libraryId} failed: ${reason}`);
    } else {
      // Each item remembers the library it was scanned in, so a later review needs no provider lookup.
      const inventory = result.inventories[0];
      completeScanUnit(runId, unit.connectionId, unit.libraryId, {
        ...inventory, records: inventory.records.map((record) => (record.kind === "playstate" ? { ...record, libraryIds: [unit.libraryId] } : record)),
      });
    }
  } catch (error) {
    if (error?.code === "LEASE_LOST") throw error;
    if (await stopped()) return;
    failScanUnit(runId, unit.connectionId, unit.libraryId, error?.message || String(error), { exclude: unit.attempts + 1 >= maxAttempts });
  }
}

export async function runScanStage({
  runId, connections, adapters, fingerprint = async () => "", isCancelled = async () => false,
  maxAttempts = SCAN_MAX_ATTEMPTS, log = () => {}, onlyUnits = null,
}) {
  const byId = new Map(connections.map((connection) => [connection.connectionId, connection]));
  let cancelled = false;
  const stopped = async () => {
    if (cancelled) return true;
    if (!isWizardRunActive(runId) || await isCancelled()) {
      cancelled = true;
      return true;
    }
    return false;
  };
  const wanted = onlyUnits ? new Set(onlyUnits.map((unit) => `${unit.connectionId}\u0001${unit.libraryId}`)) : null;
  const isTodo = (unit) => ["pending", "running", "failed"].includes(unit.status)
    && (!wanted || wanted.has(`${unit.connectionId}\u0001${unit.libraryId}`));
  const connectionIds = [...new Set(getScanUnits(runId).filter(isTodo).map((unit) => unit.connectionId))];

  await Promise.all(connectionIds.map(async (connectionId) => {
    const connection = byId.get(connectionId);
    for (let pass = 0; pass < maxAttempts; pass += 1) {
      const todo = getScanUnits(runId).filter((unit) => unit.connectionId === connectionId && isTodo(unit));
      if (!todo.length) break;
      for (const unit of todo) {
        if (await stopped()) return;
        await scanUnitAttempt({ runId, unit, connection, adapters, fingerprint, stopped, maxAttempts, log });
      }
    }
  }));

  if (await stopped()) return { status: "cancelled", ...scanSummary(runId) };
  // Anything still unfinished after the bounded retries is excluded, never partial.
  for (const unit of getScanUnits(runId)) {
    if (isTodo(unit)) {
      failScanUnit(runId, unit.connectionId, unit.libraryId, unit.error || "scan_attempts_exhausted", { exclude: true });
    }
  }
  excludeCrossLibraryConflicts(runId);
  const summary = { ...scanSummary(runId), counts: mergedItemCounts(runId) };
  return { status: summary.included.length ? "done" : "failed", ...summary };
}

// A server is usable only if every selected library of it scanned completely.
export function scanSummary(runId) {
  const units = getScanUnits(runId);
  const byConnection = new Map();
  for (const unit of units) (byConnection.get(unit.connectionId) || byConnection.set(unit.connectionId, []).get(unit.connectionId)).push(unit);
  const included = [];
  const excluded = [];
  for (const [connectionId, list] of byConnection) {
    if (list.every((unit) => unit.status === "complete")) included.push(connectionId);
    else excluded.push({ connectionId, reason: list.find((unit) => unit.status !== "complete")?.error || "scan_incomplete" });
  }
  return { included, excluded };
}

// What the run panel shows while a scan may still be going. A server counts as excluded only once one of
// its units failed for good (status "excluded", e.g. after the maximum attempts), or once no scan can still
// finish it (the run left the scan stage and no stage job is running). Servers whose units are simply not
// finished yet are `pending`. Display only: later stages read scanSummary(), where anything incomplete is
// excluded, so an incomplete scan is never used partially.
export function scanProgressSummary(runId, run) {
  const strict = scanSummary(runId);
  const stillScanning = Boolean(run?.active) && (["scope", "scan"].includes(run.stage) || ["queued", "running"].includes(run.stageStatus));
  if (!stillScanning) return { ...strict, pending: [] };
  const units = getScanUnits(runId);
  const excluded = [];
  const pending = [];
  for (const entry of strict.excluded) {
    const failed = units.find((unit) => unit.connectionId === entry.connectionId && unit.status === "excluded");
    if (failed) excluded.push({ connectionId: entry.connectionId, reason: failed.error || "scan_attempts_exhausted" });
    else pending.push({ connectionId: entry.connectionId });
  }
  return { included: strict.included, excluded, pending };
}

// The same native item can sit in several libraries of one server (a Silo library that
// mirrors another, an Emby or Jellyfin collection). It is one item, not two copies: records
// are merged per connection by (kind, itemId), copies are united, and a native item whose
// watched state differs between libraries fails closed for that server.
export function mergeConnectionRecords(unitInventories) {
  const merged = new Map();
  const conflicts = [];
  for (const inventory of unitInventories) {
    for (const record of inventory.records) {
      const key = `${record.kind}${record.itemId}`;
      const existing = merged.get(key);
      if (!existing) { merged.set(key, record); continue; }
      if (record.kind === "playstate") {
        if (existing.state !== record.state) { conflicts.push(String(record.itemId)); continue; }
        const copies = [...new Set([...(existing.copies || []), ...(record.copies || [])])];
        const libraryIds = [...new Set([...(existing.libraryIds || []), ...(record.libraryIds || [])])];
        merged.set(key, { ...existing, copies, ...(libraryIds.length ? { libraryIds } : {}) });
      } else if ((record.updatedAt || 0) > (existing.updatedAt || 0)) {
        merged.set(key, record);
      }
    }
  }
  return { records: [...merged.values()], conflicts };
}

function connectionInventories(runId) {
  const units = getScanUnits(runId, { withInventory: true }).filter((unit) => unit.status === "complete" && unit.inventory);
  const byConnection = new Map();
  for (const unit of units) (byConnection.get(unit.connectionId) || byConnection.set(unit.connectionId, []).get(unit.connectionId)).push(unit);
  return byConnection;
}

// A server with an item whose state conflicts between its libraries is excluded entirely.
export function excludeCrossLibraryConflicts(runId) {
  const all = getScanUnits(runId);
  for (const [connectionId, units] of connectionInventories(runId)) {
    if (units.length < 2) continue;
    const { conflicts } = mergeConnectionRecords(units.map((unit) => unit.inventory));
    if (!conflicts.length) continue;
    for (const unit of all.filter((entry) => entry.connectionId === connectionId)) {
      failScanUnit(runId, connectionId, unit.libraryId, `item_state_conflict_across_libraries: ${conflicts.slice(0, 3).join(", ")}`, { exclude: true });
    }
  }
}

// Complete inventories of included servers, shaped for the later stages.
export function loadScanInventories(runId) {
  const { included } = scanSummary(runId);
  const inventories = [];
  for (const [connectionId, units] of connectionInventories(runId)) {
    if (!included.includes(connectionId)) continue;
    const { records } = mergeConnectionRecords(units.map((unit) => unit.inventory));
    inventories.push({
      connectionId, provider: units[0].inventory.provider, libraryIds: units.map((unit) => unit.libraryId), records,
      progressComplete: units.every((unit) => unit.inventory.progressComplete === true),
    });
  }
  return inventories;
}

// Per included server: playstate items after merging libraries (the real item count) next to
// the raw per-library total, so cross-library duplicates are visible.
export function mergedItemCounts(runId) {
  const { included } = scanSummary(runId);
  const counts = {};
  for (const [connectionId, units] of connectionInventories(runId)) {
    if (!included.includes(connectionId)) continue;
    const playstate = (inventory) => inventory.records.filter((record) => record.kind === "playstate").length;
    const raw = units.reduce((sum, unit) => sum + playstate(unit.inventory), 0);
    const merged = mergeConnectionRecords(units.map((unit) => unit.inventory)).records.filter((record) => record.kind === "playstate").length;
    counts[connectionId] = { items: merged, rawItems: raw, duplicatesMerged: raw - merged, libraries: units.length };
  }
  return counts;
}
