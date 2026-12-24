import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { getActiveUserName } from './userContext.js';
import { configuredSyncConnections, scopedLibraryIds, normalizeScope, DEFAULT_CLIENTS } from './forceSyncPlanner.js';
import { canReceiveState } from './syncRoles.js';
import { plexHistoricalSyncAllowed } from './watchSyncPolicy.js';
import { collectReconciliationInventory } from './reconciliationInventory.js';
import { createReconciliationProviderAdapters } from './reconciliationProviderAdapters.js';
import { readReconciliationSnapshot } from './reconciliationSnapshot.js';
import { isRewatchTargetShielded } from './rewatchShield.js';
import { mergeConnectionRecords } from './syncWizardScan.js';
import { cachedReleaseDateOf, fetchMissingSeasons, missingSeasonsFor } from './syncWizardReleaseDates.js';
import { unknownWatchDatePolicy } from './unknownWatchDate.js';
import { createPushOutHandlers, planPushOut } from './syncWizardPushOut.js';
import { fillPlexEpisodeIds, loadAlternateOrders } from './syncWizardOrderCoordinates.js';

// Onboarding's server push (Import & sync) sends Plekt's watched history to each server with the Full Sync wizard's
// push-out rules: identity grouping, ambiguity and conflict holds, alternate-order placement, a recheck before every
// write and a readback after it. No wizard run row exists; the handlers get a synthetic run and onboarding's own lease.
//
// Libraries are Force Sync's selection (scopedLibraryIds): the monitored libraries when monitoring is enforced for
// the server, otherwise every library the server lists (the same live listing Force Sync uses). A server with no
// library in scope is reported and not scanned. Plekt is never changed and nothing is ever unwatched.

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const REASON_TEXT = {
  missing_item: 'This item was not found on the server, so nothing was sent.',
  ambiguous_identity: 'The match is ambiguous, so nothing was sent.',
  no_watched_date: 'Plekt has no watched date for this item, so nothing was sent.',
  implausible_watch_date: 'Plekt\'s watched date for this item is a placeholder, so nothing was sent.',
  provider_limitation: 'This server cannot mark the item played, so nothing was sent.',
};
const SKIP_TEXT = {
  already_watched_on_server: 'Already watched on the server.',
  plekt_changed_since_preview: 'Plekt changed this item after the plan was made; it was not sent.',
  plekt_no_longer_watched: 'Plekt no longer has this item as watched; it was not sent.',
  server_item_missing: 'The server item is no longer there; it was not sent.',
  connection_unavailable: 'The server connection is not available; it was not sent.',
  out_of_scope: 'The item is outside the libraries in scope; it was not sent.',
};
const media = (entry) => ({
  type: entry.season != null ? 'episode' : 'movie', title: entry.title || '', showTitle: '', season: entry.season ?? null, episode: entry.episode ?? null, ids: {},
});
const rowOf = (id, mediaValue, patch = {}) => ({
  id, title: mediaValue.title, showTitle: mediaValue.showTitle || '', type: mediaValue.type, season: mediaValue.season, episode: mediaValue.episode,
  media: mediaValue, status: 'pending', detail: '', ...patch,
});

/** The server connections one destination covers (Silo: only the writable profiles in `connectionIds`). */
export function serverConnectionsFor(config, provider, connectionIds = null) {
  return configuredSyncConnections(config)
    .filter((conn) => conn.provider === provider)
    .map((conn) => ({ ...conn, connectionId: conn.connectionId || `legacy:${provider}` }))
    .filter((conn) => !connectionIds?.length || connectionIds.includes(conn.connectionId))
    .filter((conn) => provider !== 'plex' || plexHistoricalSyncAllowed({ config, connectionId: conn.isLegacy ? provider : conn.connectionId }))
    .filter((conn) => canReceiveState(config, config?.connections?.[conn.connectionId] ? conn.connectionId : provider, 'watched'));
}

// Force Sync's library selection for one connection; a server that is not monitor-enforced lists its libraries live.
async function libraryIdsFor(conn, config, clients) {
  const scope = normalizeScope({});
  const selected = scopedLibraryIds(scope, { ...conn, connectionId: conn.isLegacy ? '' : conn.connectionId }, config);
  if (Array.isArray(selected)) return selected.map(String);
  const list = clients[`list${conn.provider.charAt(0).toUpperCase()}${conn.provider.slice(1)}Libraries`];
  return (await list(conn.config || config[conn.provider])).map((library) => String(library.id));
}

// One complete inventory per connection, scanned library by library and merged as the wizard's scan stage does.
// Anything incomplete or in conflict fails the whole destination closed: a partial scan is never used.
async function scanConnection(conn, libraryIds, adapters, isCancelled) {
  const units = [];
  for (const libraryId of libraryIds) {
    const result = await collectReconciliationInventory({ connections: [{ connectionId: conn.connectionId, provider: conn.provider, config: conn.config, libraryIds: [libraryId] }], adapters, isCancelled });
    if (!result.complete || result.inventories.length !== 1) throw new Error('Media-server watched-state read failed; no items sent.');
    const [inventory] = result.inventories;
    units.push({ ...inventory, records: inventory.records.map((record) => (record.kind === 'playstate' ? { ...record, libraryIds: [libraryId] } : record)) });
  }
  const { records, conflicts } = mergeConnectionRecords(units);
  if (conflicts.length) throw new Error('Media-server watched-state read failed; no items sent.');
  return { connectionId: conn.connectionId, provider: conn.provider, libraryIds: [...libraryIds], records, progressComplete: units.every((unit) => unit.progressComplete === true) };
}

/**
 * Read-only: scan the in-scope libraries and plan the push. Returns the plan, the libraries each connection is
 * scoped to, and the connections with no library in scope (reported, never scanned).
 */
export async function planInitialServerPush({ config, provider, connectionIds = null, isCancelled, deps = {} }) {
  const d = { clients: DEFAULT_CLIENTS, adapters: createReconciliationProviderAdapters(), readSnapshot: () => readReconciliationSnapshot(db, { tenantId: getActiveUserName() }), loadOrders: loadAlternateOrders, fillEpisodeIds: fillPlexEpisodeIds, planner: planPushOut,
    releaseDateOf: cachedReleaseDateOf, fetchMissingSeasons, unknownWatchDate: unknownWatchDatePolicy, ...deps };
  const inventories = [];
  const scope = [];
  const notScanned = [];
  for (const conn of serverConnectionsFor(config, provider, connectionIds)) {
    const libraryIds = await libraryIdsFor(conn, config, d.clients);
    if (!libraryIds.length) { notScanned.push({ connectionId: conn.connectionId, label: conn.serverName || provider }); continue; }
    scope.push({ connectionId: conn.connectionId, libraryIds });
    inventories.push(await scanConnection(conn, libraryIds, d.adapters, isCancelled));
  }
  if (!inventories.length) return { plan: { writes: [], idWrites: [], unwatches: [], unresolved: [], skippedNoIds: [], servers: [] }, scope, notScanned };
  const snapshot = await d.readSnapshot();
  const orders = await d.loadOrders(inventories);
  const planned = orders?.size ? await d.fillEpisodeIds(inventories, orders).catch(() => inventories) : inventories;
  // No reject retries and no ID fixes: onboarding has no wizard decisions, so only add-only writes can be planned.
  const input = { snapshot, inventories: planned, orders, rewatchProtected: isRewatchTargetShielded };
  // Air dates decide which Plekt dates are believable. The first pass only lists the titles that would be written, so
  // only their seasons are fetched; a season that cannot be fetched keeps the placeholder check only.
  if (provider !== 'plex') {
    const dated = [];
    d.planner({ ...input, releaseDateOf: (group) => { dated.push(group); return ''; } });
    const missing = missingSeasonsFor(dated);
    if (missing.size) await d.fetchMissingSeasons(missing);
  }
  const plan = d.planner({ ...input, releaseDateOf: d.releaseDateOf, unknownDate: d.unknownWatchDate() });
  return { plan, scope, notScanned };
}

/**
 * Plan, then send each planned write one at a time: recheck, write, readback, under the caller's lease.
 * `setItems(rows)` stores the destination's rows, `updateItems(outcomes)` changes them, `current()` is the
 * async guard, `lease()` the synchronous one the handlers call before each write, `backup()` runs once before the first write.
 */
export async function runInitialServerPush({ config, provider, connectionIds = null, current, lease, setItems, updateItems, backup, verifyPlan, isCancelled, loopStore = null, deps = {} }) {
  const { plan, scope, notScanned } = await planInitialServerPush({ config, provider, connectionIds, isCancelled, deps });
  verifyPlan?.({ plan, scope, notScanned });
  await current();
  const run = { scope: { servers: scope } };
  const handlers = (deps.createHandlers || createPushOutHandlers)({ loadRun: () => run, assertLease: lease, loadConfig: async () => config, ...(loopStore ? { loopStore } : {}), ...(deps.handlerDeps || {}) });
  const writes = plan.writes.map((write) => {
    write.payload.plektToken = handlers.stateToken(write.payload);
    return { write, row: rowOf(digest([provider, write.key]), { ...write.payload.media, ids: write.payload.media.ids }) };
  });
  const held = [
    ...notScanned.map((entry) => rowOf(digest([provider, 'no_library_scope', entry.connectionId]), { type: 'movie', title: entry.label, showTitle: '', season: null, episode: null, ids: {} },
      { status: 'review', reason: 'out_of_scope', detail: 'No libraries are in scope for this server (none monitored or none listed), so it was not scanned and nothing was sent.' })),
    ...plan.unresolved.map((entry, index) => rowOf(digest([provider, 'unresolved', index, entry.connectionId, entry.reason, entry.title, entry.season, entry.episode, entry.ids || '']), media(entry),
      { status: 'review', reason: entry.reason, detail: `${REASON_TEXT[entry.reason] || 'This item was held.'}${entry.detail ? ` (${entry.detail})` : ''}` })),
  ];
  const skippedNoIds = Array.isArray(plan.skippedNoIds) ? plan.skippedNoIds : [];
  if (skippedNoIds.length) {
    const sample = skippedNoIds.slice(0, 5).map((item) => item.title || 'Untitled').join(', ');
    const suffix = skippedNoIds.length > 5 ? ` (+${skippedNoIds.length - 5} more)` : '';
    (deps.log || console.warn)(`[initial-sync] Skipped ${skippedNoIds.length} watch${skippedNoIds.length === 1 ? '' : 'es'} with no external IDs for ${provider}: ${sample}${suffix}`);
  }
  setItems([...writes.map(({ row }) => row), ...held], { already: (plan.servers || []).reduce((n, s) => n + (s.converged || 0), 0), planned: writes.length });
  if (writes.length) await backup();
  const ctx = { runId: 'onboarding', config };
  let position = 0;
  try {
    for (; position < writes.length; position += 1) {
      const { write, row } = writes[position];
      const action = { id: row.id, key: write.key, kind: write.kind, connectionId: write.connectionId, payload: write.payload };
      ctx.config = await current();
      updateItems([{ id: row.id, status: 'sending' }]);
      let outcome;
      let checked;
      try {
        checked = await handlers.recheck(action, ctx);
      } catch (error) {
        updateItems([{ id: row.id, status: 'review', detail: `The destination could not be checked: ${String(error?.message || error).slice(0, 200)}` }]);
        continue;
      }
      // The remote read can outlast a cancellation or profile change. A failed
      // guard must stop the whole destination, not just hold this one item.
      if (!checked.skip) {
        ctx.config = await current();
        // Later-server transfers have no onboarding-wide history lease. An
        // unwatch can arrive while reading the destination or refreshing config.
        if (handlers.stateToken(action.payload) !== action.payload.plektToken) {
          checked = { skip: true, reason: 'plekt_changed_since_preview' };
        }
      }
      try {
        if (checked.skip) {
          // A server item that is already watched is the wanted end state; every other skip is held for review.
          outcome = checked.reason === 'already_watched_on_server' ? { status: 'completed', detail: SKIP_TEXT.already_watched_on_server }
            : { status: 'review', reason: checked.reason, detail: SKIP_TEXT[checked.reason] || `Skipped before sending (${checked.reason}).` };
        } else {
          const applied = await handlers.apply(action, ctx);
          const readback = await handlers.readback(action, ctx);
          // A completed row with a detail counts as already there, so a date the server did not keep is a reason code.
          outcome = readback?.applied === true ? { status: 'completed', detail: '', ...(applied?.outcome?.dateApplied === false ? { reason: 'date_not_kept' } : {}) }
            : { status: 'review', detail: readback?.applied === false ? 'The server did not show this item as watched after the write.' : 'The server could not confirm this item after the write.' };
        }
      } catch (error) {
        outcome = { status: 'review', detail: `The write was not confirmed: ${String(error?.message || error).slice(0, 200)}` };
      }
      updateItems([{ id: row.id, ...outcome }]);
    }
  } catch (error) {
    // Guard failed: remaining planned writes are retryable at the destination, not per-title review.
    updateItems(writes.slice(position).map(({ row }) => ({
      id: row.id,
      status: 'review',
      reason: 'interrupted_send',
      detail: 'Not sent yet. Recheck this destination to continue.',
    })));
    throw error;
  }
  return { writes: writes.length, held: held.length, skippedNoIds: skippedNoIds.length };
}
