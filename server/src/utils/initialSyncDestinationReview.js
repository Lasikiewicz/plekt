import { createHash } from 'node:crypto';
import { reviewServer } from './migrationReview.js';
import { listEffectiveServerConnections, providerSupportsWatchedSync } from './connectionConfig.js';
import { canReceiveState } from './syncRoles.js';
import { watchTargetPolicy, TARGET_DECISIONS } from './watchSyncPolicy.js';
import { watchedPlayedSyncEnabled } from './syncFlags.js';
import { getTrackerConnection } from './trackerConnectionRepo.js';

// Compares a first-sync destination with the connection as it is now. The transfer itself refuses anything that
// differs from what was approved; the Initial sync page shows the difference so it can be confirmed or left out.

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const labels = { plex: 'Plex', emby: 'Emby', jellyfin: 'Jellyfin', silo: 'Silo', trakt: 'Trakt', simkl: 'Simkl' };
export const destinationKeyOf = (destination) => destination.key || destination.provider;

export const writableSiloConnections = (config) => listEffectiveServerConnections(config, { provider: 'silo', includeDisabled: false })
  .filter((conn) => conn.forceSyncEnabled !== false && conn.writebackConfigured === true
    && canReceiveState(config, config?.connections?.[conn.connectionId] ? conn.connectionId : 'silo', 'watched'));
// Destinations without a key come from jobs armed before each server was approved on its own.
export const mediaRevision = (config, provider) => digest(provider === 'silo'
  ? writableSiloConnections(config).map(({ writebackLastVerifiedAt, writebackLastError, ...connection }) => connection)
  : (config[provider] ?? null));
export const writable = (config, provider) => {
  if (!watchedPlayedSyncEnabled() || !providerSupportsWatchedSync(provider)) return false;
  if (provider === 'silo') { if (!writableSiloConnections(config).length) return false; }
  else if (!canReceiveState(config, provider, 'watched')) return false;
  return watchTargetPolicy({ target: provider, intent: 'historical', state: 'watched' }).decision === TARGET_DECISIONS.SEND;
};

const found = (state, revision, patch, shown = {}) => ({ state, revision, patch, label: shown.label || '', libraries: shown.libraries || [], role: shown.role || '', reason: shown.reason || '' });
const removed = () => found('removed', '', null);

/** null when the destination is still as approved, otherwise what it is now: removed, blocked or changed. */
export function destinationChange(config, destination, { connectionRead = getTrackerConnection } = {}) {
  const { provider } = destination;
  if (destination.kind === 'tracker') {
    const connection = connectionRead(provider);
    if (connection?.status !== 'connected') return removed();
    if (connection.id === destination.connectionId && connection.remoteUserId === destination.accountId) return null;
    const label = [labels[provider], connection.remoteUsername].filter(Boolean).join(' · ');
    return found('changed', digest([connection.id, connection.remoteUserId]), { connectionId: connection.id, accountId: connection.remoteUserId, label }, { label });
  }
  if (destination.key) {
    const conn = listEffectiveServerConnections(config, { includeDisabled: true }).find((entry) => entry.connectionId === destination.connectionId);
    if (!conn) return removed();
    const now = reviewServer(config, conn.status === 'disabled' ? { ...conn, disabled: true } : conn);
    if (!now.reason && now.revision === destination.revision) return null;
    return found(now.reason ? 'blocked' : 'changed', now.revision, { revision: now.revision, label: now.label }, now);
  }
  const revision = mediaRevision(config, provider);
  const canWrite = writable(config, provider);
  if (canWrite && revision === destination.revision) return null;
  return canWrite ? found('changed', revision, { revision }, { label: destination.label })
    : found('blocked', revision, null, { label: destination.label, reason: 'It cannot receive watches.' });
}

const FINISHED = new Set(['completed', 'skipped']);
const ACTIVE = new Set(['waiting', 'planning', 'running', 'queued', 'waiting_quota']);

/** Adds `change` to each unfinished, idle destination of a summary that no longer matches what was approved. */
export function withDestinationChanges(summary, job, config, options) {
  if (!job) return summary;
  const byKey = new Map(job.destinations.map((destination) => [destinationKeyOf(destination), destination]));
  return { ...summary, destinations: summary.destinations.map((entry) => {
    const destination = byKey.get(entry.key);
    if (!destination || ACTIVE.has(entry.status) || (FINISHED.has(entry.status) && !entry.held && !entry.interrupted)) return entry;
    const change = destinationChange(config, destination, options);
    if (!change) return entry;
    const { patch, ...shown } = change;
    return { ...entry, change: shown };
  }) };
}
