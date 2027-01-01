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
import { showTitleFrom } from "./mediaRecordIdentity.js";
import { decodeStoredWatchTitle } from "./watchDerivedFields.js";

const PROVIDER_KEY = /:(imdb|tmdb|tvdb):/;
const SAMPLE_LIMIT = 20;
// Titles listed on the Sync Activity card. The total beside them is never capped.
const TITLE_LIMIT = 50;

// A missing provider id means Plembfin never established the media identity.
// A provider id plus a missing library item is a cross-library availability
// difference, not a match issue, so it must not raise Sync Activity attention.
export function isUnresolvedMatchSample(sample = {}) {
  if (sample.imdb_id || sample.tmdb_id || sample.tvdb_id) return false;
  const key = String(sample.media_key || "");
  if (!key) return true;
  return !PROVIDER_KEY.test(key);
}

// Case, spacing, punctuation and HTML encoding do not make a different title.
// Letters of every script do, and so do + and # (C++ and C#).
function comparableTitle(value) {
  const text = decodeStoredWatchTitle(value).normalize("NFC").toLowerCase().replace(/[\uFE00-\uFE0F]/g, "").trim();
  const letters = text.replace(/[^\p{L}\p{M}\p{N}+#]+/gu, "");
  return /[\p{L}\p{N}]/u.test(letters) ? letters : text;
}

// Which watches count as the same title, both when listing and when dismissing.
// A media key without a provider id keeps only a-z and 0-9 from the title, so
// every film named in Japanese, Korean or Cyrillic shares one key. The title
// itself has to agree as well.
export function matchTitleIdentity(row = {}) {
  const mediaKey = String(row.media_key || "");
  if (!mediaKey) return String(row.id || `${row.title || ""}|${row.media_type || ""}`);
  if (PROVIDER_KEY.test(mediaKey)) return mediaKey;
  const show = row.media_type === "episode" ? comparableTitle(row.show_title || showTitleFrom(row.title)) : "";
  return JSON.stringify([mediaKey, comparableTitle(row.title), show]);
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
  return { media: new Map() };
}

function mediaTotals(media) {
  return {
    rowCount: media.reduce((sum, item) => sum + item.rowCount, 0),
    uniqueMediaCount: media.length,
    movies: media.filter((item) => item.media_type === "movie").length,
    episodes: media.filter((item) => item.media_type === "episode").length,
  };
}

function finalizePlatformAggregate(aggregate) {
  const media = [...aggregate.media.values()];
  return { ...mediaTotals(media), samples: media.slice(0, SAMPLE_LIMIT) };
}

function addSampleToAggregate(aggregate, row, state) {
  const identity = matchTitleIdentity(row);
  const existing = aggregate.media.get(identity);
  if (existing) {
    existing.rowCount += 1;
  } else {
    aggregate.media.set(identity, {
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

function collectUnmatched(rows) {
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

  return { scannedRows, platforms, connections: [...connectionMap.values()] };
}

const connectionFields = ({ connectionId, provider, serverId, serverName }) => ({ connectionId, provider, serverId, serverName });

function assembleReport({ scannedRows, platforms, connections }, finalize) {
  const report = {
    scannedRows,
    totalUnmatchedRows: 0,
    platforms: {},
    connections: connections
      .map((agg) => ({ ...connectionFields(agg), ...finalize(agg) }))
      .filter((entry) => entry.rowCount)
      .sort((a, b) => b.rowCount - a.rowCount || a.provider.localeCompare(b.provider) || a.serverName.localeCompare(b.serverName)),
  };
  for (const [platform, aggregate] of Object.entries(platforms)) {
    report.platforms[platform] = finalize(aggregate);
    report.totalUnmatchedRows += report.platforms[platform].rowCount;
  }
  return report;
}

export function buildSyncMatchReport(rows = []) {
  return assembleReport(collectUnmatched(rows), finalizePlatformAggregate);
}

// The Sync Activity card: only titles that were never identified. Each title is
// listed once with every server that missed it. Filtering and counting use the
// complete data; only the finished list is shortened.
export function buildUnresolvedSyncMatchReport(rows = []) {
  const collected = collectUnmatched(rows);
  const report = assembleReport(collected, (aggregate) => (
    mediaTotals([...aggregate.media.values()].filter(isUnresolvedMatchSample))
  ));
  const titles = new Map();
  for (const connection of collected.connections) {
    for (const [identity, sample] of connection.media) {
      if (!isUnresolvedMatchSample(sample)) continue;
      const title = titles.get(identity);
      if (title) title.servers.push(connectionFields(connection));
      else titles.set(identity, { ...sample, servers: [connectionFields(connection)] });
    }
  }
  return {
    ...report,
    titleCount: titles.size,
    // Newest watch first, so the order does not depend on which server missed it.
    titles: [...titles.values()]
      .sort((a, b) => (a.watched_at === b.watched_at ? 0 : a.watched_at > b.watched_at ? -1 : 1))
      .slice(0, TITLE_LIMIT),
  };
}
