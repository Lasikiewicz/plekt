// Collect both sides of a provider's library state. A provider is considered
// complete only if both explicitly scoped scans succeed; never interpret a
// failed/partial feed as an empty library.
//
// onCheckpoint({ connectionId, provider, feed, libraryId, cursorIn, cursorOut,
// count }) is awaited after every page so a wizard can persist scan progress.
// Capture timestamped positions for comparison without inferring clears.
export async function collectReconciliationInventory({ connections, adapters, isCancelled = async () => false, onCheckpoint = null, resumePage = null, log }) {
  const inventories = [];
  const errors = [];
  for (const connection of connections) {
    const { connectionId, provider, libraryIds } = connection;
    if (await isCancelled()) throw new Error("Reconciliation inventory cancelled");
    if (!connectionId || !Array.isArray(libraryIds) || libraryIds.length === 0) {
      errors.push({ connectionId: connectionId || "", provider, reason: "missing_explicit_library_scope" });
      continue;
    }
    const adapter = adapters[provider];
    if (!adapter || typeof adapter.fetchPlayed !== "function" || typeof adapter.fetchUnplayed !== "function"
      || typeof adapter.normalize !== "function") {
      errors.push({ connectionId, provider, reason: "inventory_not_supported" });
      continue;
    }
    try {
      const pageHook = (feed) => (typeof onCheckpoint === "function"
        ? (page) => onCheckpoint({ connectionId, provider, feed, ...page }) : undefined);
      // resumePage({ connectionId, provider, feed, libraryId, ... }) returns a stored raw
      // page (replayed through the provider's normal checks) or null to fetch it.
      const resumeHook = (feed) => (typeof resumePage === "function" ? (info) => resumePage({ connectionId, provider, feed, ...info }) : undefined);
      const played = await adapter.fetchPlayed(connection, { libraryIds, isCancelled, log, onPage: pageHook("played"), resumePage: resumeHook("played") });
      if (await isCancelled()) throw new Error("Reconciliation inventory cancelled");
      const unplayed = await adapter.fetchUnplayed(connection, { libraryIds, isCancelled, onPage: pageHook("unplayed"), resumePage: resumeHook("unplayed") });
      if (!Array.isArray(played) || !Array.isArray(unplayed)) throw new Error("Inventory feed is incomplete");
      const copies = new Map();
      for (const [items, state] of [[played, "watched"], [unplayed, "unwatched"]]) {
        for (const item of items) {
          if (await isCancelled()) throw new Error("Reconciliation inventory cancelled");
          const normalized = await adapter.normalize(item, connection);
          if (!normalized?.itemId || !normalized.media) throw new Error("Inventory item is missing identity");
          const id = String(normalized.itemId);
          const existing = copies.get(id);
          if (existing && existing.state !== state) throw new Error("Inventory item appears in both watched and unwatched feeds");
          copies.set(id, { ...normalized, source: "provider", kind: "playstate", state, connectionId });
        }
      }
      const records = [...copies.values()];
      for (const record of [...records]) {
        if (record.progress && Number.isFinite(record.progress.positionMs) && Number.isFinite(record.progress.updatedAt)
          && record.progress.updatedAt > 0) {
          records.push({ source: "provider", kind: "progress", connectionId, itemId: record.itemId,
            media: record.media, positionMs: record.progress.positionMs, updatedAt: record.progress.updatedAt });
        }
      }
      // A known resume position is not proof that all clears or progress
      // timestamps are available. Callers must gate progress merge separately.
      inventories.push({ connectionId, provider, libraryIds: [...libraryIds], records,
        progressComplete: adapter.progressComplete === true });
      // Legacy feed helpers may silently stop on malformed or repeated pages;
      // they cannot establish completeness merely by returning an array.
      if (adapter.verifiesCompleteness !== true) {
        errors.push({ connectionId, provider, reason: "inventory_completeness_unverified" });
      }
    } catch (error) {
      if (await isCancelled()) throw new Error("Reconciliation inventory cancelled");
      errors.push({ connectionId, provider, reason: "inventory_failed", message: String(error?.message || error).slice(0, 300) });
    }
  }
  return { complete: errors.length === 0, inventories, errors };
}
