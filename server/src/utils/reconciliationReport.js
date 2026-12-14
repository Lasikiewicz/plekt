import { groupReconciliationRecords, resolveReconciliationState } from "./reconciliationIdentity.js";
import { reconciliationRecordsFromSnapshot } from "./reconciliationSnapshot.js";

// Preview only: this function performs no provider or local writes. Absence
// from a provider's inventory is never interpreted as an unwatched item.
export function buildReconciliationReport({ snapshot, inventory, mode, connectionId, tenantId }) {
  if (!["plekt", "merge_all", "merge_app"].includes(mode)) throw new Error("Invalid reconciliation mode");
  if (tenantId !== undefined && String(snapshot?.tenantId ?? "") !== String(tenantId)) {
    return { complete: false, reason: "tenant_mismatch", actions: [], unresolved: [], flagged: [] };
  }
  if (!inventory?.complete) return { complete: false, reason: "incomplete_inventory", actions: [], unresolved: [] };
  const selected = mode === "merge_app" ? inventory.inventories.filter((entry) => entry.connectionId === connectionId) : inventory.inventories;
  if (mode === "merge_app" && (!connectionId || selected.length !== 1)) {
    return { complete: false, reason: "invalid_connection", actions: [], unresolved: [] };
  }
  const grouped = groupReconciliationRecords([...reconciliationRecordsFromSnapshot(snapshot), ...selected.flatMap((entry) => entry.records)]);
  const actions = [];
  const unresolved = [...grouped.ambiguous];
  const flagged = grouped.flagged;
  for (const group of grouped.groups) {
    const state = resolveReconciliationState(group.records, { mode, connectionId });
    if (state.canonicalConflict || !state.state) {
      unresolved.push({ reason: state.canonicalConflict ? "conflicting_canonical_state" : "unknown_state", records: group.records });
      continue;
    }
    const canonical = resolveReconciliationState(group.records, { mode: "plekt" });
    if (canonical.canonicalConflict) {
      unresolved.push({ reason: "conflicting_canonical_state", records: group.records });
      continue;
    }
    // Only an unwatch made in Plekt may clear a server; any other unwatched
    // observation is surfaced for review rather than propagated.
    if (state.state === "unwatched" && !state.plektUnwatch) {
      unresolved.push({ reason: "unwatch_not_made_in_plekt", records: group.records });
      continue;
    }
    // Merge modes may import a known provider observation into Plekt. Keep the
    // full group identity so a later executor can revalidate, never title-match.
    if (mode !== "plekt" && canonical.state !== state.state) {
      actions.push({ target: "plekt", state: state.state, media: { type: group.type, season: group.season, episode: group.episode, ids: group.ids } });
    }
    for (const record of group.records) {
      if (record.source !== "provider" || record.kind !== "playstate" || record.state === state.state) continue;
      actions.push({ target: record.connectionId, itemId: record.itemId, state: state.state,
        media: { type: group.type, season: group.season, episode: group.episode, ids: group.ids } });
    }
  }
  return { complete: true, actions, unresolved, flagged,
    progressComplete: selected.every((entry) => entry.progressComplete === true) };
}
