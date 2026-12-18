// Pure aggregation over watch-history rows answering: which media did each
// platform report "No matching item found" for during outbound playstate sync?
// Works on the rows returned by getCachedHistory() (current per-record state),
// so a record that later synced or was resolved by Force Sync is not counted.
//
// The target-line regex matches both telemetry formats the app writes
// ("Target plex status: ..." from the scheduler and "Plex status: ..." from the
// webhook path) and mirrors telemetryTargetStates() in public/modules/sync.js -
// keep the two in step.

import { extractTargetStates, parseDispatchTelemetry } from "./syncHistoryTelemetry.js";

const SAMPLE_LIMIT = 20;

// A missing provider id means Plembfin never established the media identity.
// A provider id plus a missing library item is a cross-library availability
// difference, not a match issue, so it must not raise Sync Activity attention.
export function isUnresolvedMatchSample(sample = {}) {
  if (sample.imdb_id || sample.tmdb_id || sample.tvdb_id) return false;
  const key = String(sample.media_key || "");
  if (!key) return true;
  return !/:(imdb|tmdb|tvdb):/.test(key);
}

export function parseTelemetryTargetStates(rowOrTelemetry = "") {
  return extractTargetStates(rowOrTelemetry)
    .filter((entry) => ["plex", "emby", "jellyfin", "silo"].includes(entry.target))
    .map((entry) => ({
      target: entry.target,
      status: entry.status,
      detail: entry.detail,
      ...(entry.connectionId ? { connectionId: entry.connectionId } : {}),
      ...(entry.serverId ? { serverId: entry.serverId } : {}),
      ...(entry.serverName ? { serverName: entry.serverName } : {}),
    }));
}

// Rows created by an initial history import that never had an outbound sync job
// (same definition as isLegacyInitialSyncPlaceholder in dataRepo.js).
function isLegacyInitialSyncPlaceholder(parsed = {}, states = []) {
  return parsed.origin.toLowerCase().endsWith("_initial_sync")
    && !states.length
    && parsed.details.toLowerCase().includes("awaiting outbound sync telemetry");
}

function targetStateNotFound(state = {}) {
  return `${state.status || ""} ${state.detail || ""}`.toLowerCase().includes("no matching item found");
}

function createPlatformAggregate() {
  return { rowCount: 0, media: new Map() };
}

function finalizePlatformAggregate(aggregate) {
  const media = [...aggregate.media.values()];
  return {
    rowCount: aggregate.rowCount,
    uniqueMediaCount: media.length,
    movies: media.filter((item) => item.media_type === "movie").length,
    episodes: media.filter((item) => item.media_type === "episode").length,
    samples: media.slice(0, SAMPLE_LIMIT),
  };
}

function addSampleToAggregate(aggregate, row, state) {
  aggregate.rowCount += 1;
  const mediaKey = row.media_key || row.id || `${row.title || ""}|${row.media_type || ""}`;
  const existing = aggregate.media.get(mediaKey);
  if (existing) {
    existing.rowCount += 1;
  } else {
    aggregate.media.set(mediaKey, {
      media_key: row.media_key || null,
      id: row.id || null,
      // The provider ids say whether this record knows what it is, which is
      // what separates "we never identified this" from "the library has no
      // copy". media_key is not a substitute: it is stamped at insert and
      // is not rebuilt when a Fix Match resolves an id later.
      imdb_id: row.imdb_id || null,
      tmdb_id: row.tmdb_id || null,
      tvdb_id: row.tvdb_id || null,
      title: row.title || "",
      show_title: row.show_title || null,
      media_type: row.media_type || "",
      season: row.season ?? null,
      episode: row.episode ?? null,
      watched_at: row.watched_at || "",
      detail: state.detail || "No matching item found",
      rowCount: 1,
    });
  }
}

export function buildSyncMatchReport(rows = []) {
  const platforms = {
    plex: createPlatformAggregate(),
    emby: createPlatformAggregate(),
    jellyfin: createPlatformAggregate(),
    silo: createPlatformAggregate(),
  };
  const connectionMap = new Map();
  let scannedRows = 0;

  for (const row of rows) {
    if (row?.sync_match_ignored_at) continue;
    const telemetry = String(row?.sync_dispatch_telemetry || "");
    if (!row?.sync_dispatch_json && !telemetry.trim()) continue;
    scannedRows += 1;
    const parsed = parseDispatchTelemetry(row);
    if (parsed.forceSyncResolved) continue;
    const states = parseTelemetryTargetStates(parsed);
    if (isLegacyInitialSyncPlaceholder(parsed, states)) continue;

    for (const state of states) {
      const aggregate = platforms[state.target];
      if (!aggregate || !targetStateNotFound(state)) continue;
      addSampleToAggregate(aggregate, row, state);

      const connectionId = String(state.connectionId || "").trim();
      const serverId = String(state.serverId || "").trim();
      const serverName = String(state.serverName || "").trim();
      const connKey = connectionId || `${state.target}:${serverId || "default"}`;
      let connAgg = connectionMap.get(connKey);
      if (!connAgg) {
        connAgg = {
          connectionId,
          provider: state.target,
          serverId,
          serverName,
          ...createPlatformAggregate(),
        };
        connectionMap.set(connKey, connAgg);
      } else {
        if (!connAgg.serverId && serverId) connAgg.serverId = serverId;
        if (!connAgg.serverName && serverName) connAgg.serverName = serverName;
      }
      addSampleToAggregate(connAgg, row, state);
    }
  }

  const report = {
    scannedRows,
    totalUnmatchedRows: 0,
    platforms: {},
    connections: [...connectionMap.values()]
      .map((agg) => ({
        connectionId: agg.connectionId,
        provider: agg.provider,
        serverId: agg.serverId,
        serverName: agg.serverName,
        ...finalizePlatformAggregate(agg),
      }))
      .sort((a, b) => b.rowCount - a.rowCount || a.provider.localeCompare(b.provider) || a.serverName.localeCompare(b.serverName)),
  };
  for (const [platform, aggregate] of Object.entries(platforms)) {
    const finalized = finalizePlatformAggregate(aggregate);
    report.platforms[platform] = finalized;
    report.totalUnmatchedRows += finalized.rowCount;
  }
  return report;
}

export function unresolvedSyncMatchReport(report = {}) {
  const next = {
    scannedRows: Number(report.scannedRows) || 0,
    totalUnmatchedRows: 0,
    platforms: {},
    connections: [],
  };
  for (const [platform, stats] of Object.entries(report.platforms || {})) {
    const samples = (Array.isArray(stats?.samples) ? stats.samples : []).filter(isUnresolvedMatchSample);
    const rowCount = samples.reduce((sum, sample) => sum + (Number(sample.rowCount) || 1), 0);
    const normalized = {
      rowCount,
      uniqueMediaCount: samples.length,
      movies: samples.filter((sample) => sample.media_type === "movie").length,
      episodes: samples.filter((sample) => sample.media_type === "episode").length,
      samples,
    };
    next.platforms[platform] = normalized;
    next.totalUnmatchedRows += rowCount;
  }
  for (const entry of Array.isArray(report.connections) ? report.connections : []) {
    const samples = (Array.isArray(entry?.samples) ? entry.samples : []).filter(isUnresolvedMatchSample);
    const rowCount = samples.reduce((sum, sample) => sum + (Number(sample.rowCount) || 1), 0);
    if (!rowCount) continue;
    next.connections.push({
      connectionId: String(entry.connectionId || ""),
      provider: String(entry.provider || ""),
      serverId: String(entry.serverId || ""),
      serverName: String(entry.serverName || ""),
      rowCount,
      uniqueMediaCount: samples.length,
      movies: samples.filter((sample) => sample.media_type === "movie").length,
      episodes: samples.filter((sample) => sample.media_type === "episode").length,
      samples,
    });
  }
  return next;
}
