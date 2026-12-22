// Stand-in for Silo's live feed. Silo refuses realtime tickets to Full access
// keys, yet only those keys can create the webhook Plekt writes through, so
// those connections compare the profile's newest progress rows instead.
// `/progress` lists the newest change first; marking a title unwatched removes
// its row. Changes go through the same handler as live feed events.
import { fetchSiloProgressList } from "./siloSyncClient.js";
import { handleSiloUserStateEvent, reconcileSiloStateForConnection } from "./siloStateReconciler.js";

const PAGE_LIMIT = 200;
const MAX_SINGLE_CHANGES = 25;

const rowId = (row) => String(row?.media_item_id ?? row?.content_id ?? "").trim();
const rowTime = (row) => Date.parse(row?.updated_at || "") || 0;

function readPage(res) {
  const rows = new Map();
  let oldest = Infinity;
  for (const row of Array.isArray(res?.items) ? res.items : []) {
    const id = rowId(row);
    if (!id) continue;
    const at = rowTime(row);
    oldest = Math.min(oldest, at);
    rows.set(id, { at, signature: `${row.completed === true}|${Number(row.position_seconds) || 0}|${row.updated_at || ""}` });
  }
  return { rows, oldest, complete: !res?.nextCursor };
}

export function changedSiloItems(previous, current) {
  const changed = [];
  for (const [id, row] of current.rows) {
    if (previous.rows.get(id)?.signature === row.signature) continue;
    // A row that slid into the window because newer ones were removed is not a change.
    if (!previous.rows.has(id) && !previous.complete && row.at < previous.oldest) continue;
    changed.push(id);
  }
  for (const [id, row] of previous.rows) {
    // A row older than the page may only have been pushed off it; the full reconcile covers those.
    if (!current.rows.has(id) && (current.complete || row.at > current.oldest)) changed.push(id);
  }
  return changed;
}

/**
 * `state` belongs to one listener lane and keeps the last page between runs.
 * Returns `{ authError: true }` when Silo no longer accepts the key.
 */
export async function pollSiloChanges(connection, config = {}, loopStore = null, state = {}, options = {}) {
  const deps = { fetchSiloProgressList, handleSiloUserStateEvent, reconcileSiloStateForConnection, ...(options.deps || {}) };
  let page;
  try {
    page = readPage(await deps.fetchSiloProgressList({
      baseUrl: connection.baseUrl, apiKey: connection.apiKey, profileId: connection.profileId, status: "", limit: PAGE_LIMIT,
    }));
  } catch (error) {
    if (![401, 403].includes(Number(error?.status))) throw error;
    options.onAuthError?.(error);
    return { ok: false, authError: true };
  }
  const changed = state.page ? changedSiloItems(state.page, page) : null;
  // The first look only records where things stand. Reconciling here would act on everything the
  // profile ever watched; the scheduled catch-up covers changes made while Plekt was not running.
  if (!changed?.length) { state.page = page; return { ok: true, changed: 0 }; }
  // The page is remembered only after its changes were handled, so a failure is retried next time.
  if (changed.length > MAX_SINGLE_CHANGES) {
    const result = await deps.reconcileSiloStateForConnection(connection, config, loopStore, options);
    if (result?.authError) return { ok: false, authError: true };
    state.page = page;
    return { ok: true, changed: changed.length, reconciled: true };
  }
  for (const contentId of changed) {
    const result = await deps.handleSiloUserStateEvent(connection, { content_id: contentId, profile_id: connection.profileId }, config, loopStore, options);
    if (result?.authError) return { ok: false, authError: true };
  }
  state.page = page;
  return { ok: true, changed: changed.length };
}
