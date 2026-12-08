import {
  beginUpNextRemovalSnapshot,
  completeUpNextRemovalSnapshot,
  failUpNextRemovalSnapshot,
} from "./upNextRemovalSnapshots.js";

function nativeId(provider, item) {
  if (typeof item === "string" || typeof item === "number") return String(item);
  if (!item || typeof item !== "object") return item;
  if (provider === "plex") return item.ratingKey;
  if (provider === "emby" || provider === "jellyfin") return item.Id;
  return item.provider_item_id ?? item.providerItemId ?? item.id;
}

function buildItemMetaMap(provider, items, extractItemMeta) {
  const metaById = Object.create(null);
  if (!Array.isArray(items) || typeof extractItemMeta !== "function") return metaById;
  for (const item of items) {
    const rawId = nativeId(provider, item);
    const id = rawId == null ? "" : String(rawId).trim();
    if (!id) continue;
    const meta = extractItemMeta.length === 1
      ? extractItemMeta(item)
      : extractItemMeta(provider, item);
    if (meta && typeof meta === "object") {
      Object.defineProperty(metaById, id, { value: meta, enumerable: true, configurable: true, writable: true });
    }
  }
  return metaById;
}

export function createUpNextRemovalSnapshotRecorder(params = {}, options = {}) {
  const extractItemMeta = options?.extractItemMeta ?? params?.extractItemMeta ?? null;
  const onCandidates = options?.onCandidates ?? params?.onCandidates ?? null;
  const snapshotParams = {
    provider: params.provider,
    connectionId: params.connectionId,
    scope: params.scope,
  };
  let attempt = null;
  try { attempt = beginUpNextRemovalSnapshot(snapshotParams); } catch { /* snapshot bookkeeping must not block imports */ }
  let finished = false;
  const record = ({ items, complete } = {}) => {
    if (!attempt || finished) return;
    let result;
    try {
      const ids = Array.isArray(items) ? items.map((item) => nativeId(snapshotParams.provider, item)) : items;
      const itemMetaById = complete === true ? buildItemMetaMap(snapshotParams.provider, items, extractItemMeta) : {};
      result = completeUpNextRemovalSnapshot(snapshotParams, attempt.generation, ids, {
        complete: complete === true,
        itemMetaById,
      });
      finished = true;
    } catch {
      try { failUpNextRemovalSnapshot(snapshotParams, attempt.generation); } catch { /* preserve provider import */ }
      return;
    }
    if (typeof onCandidates === "function" && !result.ignored && result.complete && !result.baseline && result.candidates.length > 0) {
      try {
        const pending = onCandidates(result.candidates, result);
        if (pending && typeof pending.then === "function") return pending.catch(() => {});
      } catch { /* preserve completed snapshot and provider import */ }
    }
  };
  record.fail = () => {
    if (!attempt || finished) return;
    finished = true;
    try { failUpNextRemovalSnapshot(snapshotParams, attempt.generation); } catch { /* preserve provider import */ }
  };
  return record;
}

/**
 * Wrap one native resume request. The callback is intentionally native-only;
 * fallbacks must not call it. This function never exposes candidate IDs.
 */
export async function fetchWithUpNextRemovalSnapshot({
  provider, connectionId, scope, fetchItems, extractItemMeta = null, onCandidates = null,
}) {
  const record = createUpNextRemovalSnapshotRecorder({
    provider, connectionId, scope, extractItemMeta, onCandidates,
  });
  let observed = false;
  let pendingCandidateWork = null;
  const onNativeSnapshot = ({ items, complete } = {}) => {
    observed = true;
    pendingCandidateWork = record({ items, complete });
    return pendingCandidateWork;
  };
  try {
    const result = await fetchItems(onNativeSnapshot);
    if (!observed) record.fail();
    else if (pendingCandidateWork && typeof pendingCandidateWork.then === "function") {
      await pendingCandidateWork;
    }
    return result;
  } catch (error) {
    record.fail();
    throw error;
  }
}
