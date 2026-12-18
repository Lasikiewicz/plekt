// Silo Media Server watch history export normalization, preview, deduplication,
// review classification, telemetry construction, and commit helpers.
import { createHash } from "node:crypto";
import {
  batchInsertWatchRecords,
  getCachedHistory,
  getPlaystateForMediaSync,
  isDeletedWatchSuppressed,
  mediaKeyFor,
} from "./dataRepo.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { normalizeSyncRoles } from "./syncRoles.js";
import { canSourceSendState, getTargetConnectionsForSource } from "./syncConnectionRouting.js";
import { trackerProviderIds } from "./trackers/registry.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { TARGET_DECISIONS, watchTargetPolicy } from "./watchSyncPolicy.js";

export const SILO_IMPORT_SOURCE = "silo_import";
export const SILO_REWATCH_REVIEW_WINDOW_DAYS = 31;

const DAY_MS = 86_400_000;
const REVIEW_ACTIONS = new Set(["import", "skip"]);

function cleanString(value) {
  return String(value ?? "").trim();
}

function cleanNonNegativeInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function pad2(value) {
  return String(Math.max(0, Math.trunc(Number(value) || 0))).padStart(2, "0");
}

function normalizeImdbId(value) {
  const raw = cleanString(value).toLowerCase();
  if (!raw) return "";
  const match = raw.match(/tt\d+/);
  return match ? match[0] : raw;
}

function normalizeNumericId(value) {
  const raw = cleanString(value);
  if (!raw) return "";
  const match = raw.match(/^\d+$/);
  return match ? match[0] : raw;
}

function parseIsoTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const raw = cleanString(value);
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num > 100_000_000_000 ? num : num * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function wholeSecondIso(date) {
  if (!date || Number.isNaN(date.getTime())) return "";
  return `${date.toISOString().slice(0, 19)}Z`;
}

function normalizeMediaType(rawType) {
  const value = cleanString(rawType).toLowerCase();
  if (value === "movie" || value === "film") return "movie";
  if (value === "episode" || value === "tv_episode" || value === "show_episode") return "episode";
  return "";
}

function lookupMapEntry(mapOrObj, key) {
  if (!key || !mapOrObj) return null;
  if (mapOrObj instanceof Map) return mapOrObj.get(key) || null;
  if (typeof mapOrObj === "object") return mapOrObj[key] || null;
  return null;
}

function extractSourceExternalIds(obj, mediaType) {
  if (!obj || typeof obj !== "object") return { imdb: "", tmdb: "", tvdb: "" };
  const isEp = mediaType === "episode";
  const imdb = normalizeImdbId(
    (isEp ? (obj.series_imdb_id ?? obj.seriesImdbId) : null)
      ?? obj.imdb_id ?? obj.imdbId ?? obj.imdb ?? "",
  );
  const tmdb = normalizeNumericId(
    (isEp ? (obj.series_tmdb_id ?? obj.seriesTmdbId) : null)
      ?? obj.tmdb_id ?? obj.tmdbId ?? obj.tmdb ?? "",
  );
  const tvdb = normalizeNumericId(
    (isEp ? (obj.series_tvdb_id ?? obj.seriesTvdbId) : null)
      ?? obj.tvdb_id ?? obj.tvdbId ?? obj.tvdb ?? "",
  );
  return { imdb, tmdb, tvdb };
}

function mergeExternalIdsWithMismatchCheck(sources = [], mediaType = "") {
  const seen = {
    imdb: new Map(),
    tmdb: new Map(),
    tvdb: new Map(),
  };
  const chosen = { imdb: "", tmdb: "", tvdb: "" };

  for (const { label, data } of sources) {
    if (!data) continue;
    const ids = extractSourceExternalIds(data, mediaType);
    for (const provider of ["imdb", "tmdb", "tvdb"]) {
      const val = ids[provider];
      if (!val) continue;
      if (!chosen[provider]) chosen[provider] = val;
      if (!seen[provider].has(val)) seen[provider].set(val, []);
      seen[provider].get(val).push(label);
    }
  }

  const mismatches = [];
  for (const provider of ["imdb", "tmdb", "tvdb"]) {
    if (seen[provider].size > 1) {
      mismatches.push({
        provider,
        values: [...seen[provider].entries()].map(([value, labels]) => ({ value, sources: labels })),
      });
    }
  }

  return { ids: chosen, mismatches };
}

export function buildSiloPreviewBinding(connection = {}, selectedLibraryIds = []) {
  const connectionId = cleanString(connection?.connectionId || connection?.id);
  const serverId = cleanString(connection?.serverId);
  const baseUrl = cleanString(connection?.baseUrl).replace(/\/+$/, "");
  const profileId = cleanString(connection?.profileId || connection?.remoteUserId || connection?.userId);
  const sortedLibraryIds = [...new Set((Array.isArray(selectedLibraryIds) ? selectedLibraryIds : []).map(cleanString).filter(Boolean))].sort();
  const syncRole = normalizeSyncRoles(connection?.sync || {});

  const payload = {
    connectionId,
    serverId,
    baseUrl,
    profileId,
    selectedLibraryIds: sortedLibraryIds,
    syncRole,
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");

  return {
    ...payload,
    fingerprint,
  };
}

export function normalizeSiloReviewDecisions(raw = null) {
  const map = new Map();
  if (!raw) return map;
  const entries = raw instanceof Map ? [...raw.entries()] : (typeof raw === "object" ? Object.entries(raw) : []);
  for (const [key, value] of entries) {
    const cleanKey = cleanString(key);
    if (!cleanKey) continue;
    const action = cleanString(typeof value === "string" ? value : value?.action).toLowerCase();
    if (!REVIEW_ACTIONS.has(action)) continue;
    map.set(cleanKey, action);
  }
  return map;
}

export function normalizeSiloExportRow(
  row = {},
  {
    itemsById = null,
    catalogById = null,
    allowedLibraryIds = [],
    selectedLibraryIds = [],
    connectionId = "",
    serverId = "",
    profileId = "",
    profileName = "",
  } = {},
) {
  const rawItemRef = row?.item;
  const contentId = cleanString(
    typeof rawItemRef === "string" || typeof rawItemRef === "number"
      ? rawItemRef
      : (rawItemRef?.content_id ?? rawItemRef?.id ?? row?.content_id ?? row?.identity?.content_id ?? ""),
  );
  const exportItem = lookupMapEntry(itemsById, contentId);
  const catalogItem = lookupMapEntry(catalogById, contentId);
  const rowIdentity = row?.identity && typeof row.identity === "object" ? row.identity : null;
  const exportIdentity = exportItem?.identity && typeof exportItem.identity === "object" ? exportItem.identity : null;
  const siloSource = cleanString(row?.source).toLowerCase() || "playback";

  const resolvedTitle = cleanString(
    catalogItem?.title
      || exportItem?.title
      || rowIdentity?.title
      || exportIdentity?.title
      || "",
  );

  if (row?.completed !== true) {
    return {
      status: "skipped_incomplete",
      reason: "incomplete_playback",
      contentId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: cleanString(row?.watched_at),
    };
  }

  const mediaType = normalizeMediaType(
    catalogItem?.type
      || exportItem?.type
      || exportItem?.kind
      || rowIdentity?.type
      || rowIdentity?.kind
      || exportIdentity?.type
      || exportIdentity?.kind
      || "",
  );
  if (!mediaType) {
    return {
      status: "rejected",
      reason: "unsupported_type",
      contentId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: cleanString(row?.watched_at),
    };
  }

  const libraryId = cleanString(
    catalogItem?.libraryId
      || catalogItem?.library_id
      || exportItem?.library_id
      || exportItem?.libraryId
      || rowIdentity?.library_id
      || "",
  );

  const allowedSet = new Set((Array.isArray(allowedLibraryIds) ? allowedLibraryIds : []).map(cleanString).filter(Boolean));
  const selectedSet = new Set((Array.isArray(selectedLibraryIds) ? selectedLibraryIds : []).map(cleanString).filter(Boolean));
  if (libraryId && allowedSet.size > 0 && !allowedSet.has(libraryId)) {
    return {
      status: "skipped_library_scope",
      reason: "outside_allowed_libraries",
      contentId,
      libraryId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: cleanString(row?.watched_at),
    };
  }
  if (selectedSet.size > 0 && !selectedSet.has(libraryId)) {
    return {
      status: "skipped_library_scope",
      reason: libraryId ? "outside_selected_libraries" : "unverified_library_membership",
      contentId,
      libraryId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: cleanString(row?.watched_at),
    };
  }

  const parsedDate = parseIsoTimestamp(row?.watched_at);
  if (!parsedDate) {
    return {
      status: "rejected",
      reason: "missing_date",
      contentId,
      libraryId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: cleanString(row?.watched_at),
    };
  }
  const watchedAt = parsedDate.toISOString();
  const watchedAtSecond = wholeSecondIso(parsedDate);

  // Preserve Season 0 specials (season_number === 0 or is_specials === true).
  const isSpecials = Boolean(
    catalogItem?.is_specials
      ?? exportItem?.is_specials
      ?? rowIdentity?.is_specials
      ?? exportIdentity?.is_specials
      ?? false,
  );
  let season = null;
  let episode = null;
  if (mediaType === "episode") {
    const rawSeason = catalogItem?.season_number
      ?? exportItem?.season_number
      ?? rowIdentity?.season_number
      ?? rowIdentity?.season
      ?? exportIdentity?.season_number
      ?? exportIdentity?.season;
    season = cleanNonNegativeInt(rawSeason);
    if (season === null && isSpecials) season = 0;

    const rawEpisode = catalogItem?.episode_number
      ?? exportItem?.episode_number
      ?? rowIdentity?.episode_number
      ?? rowIdentity?.episode
      ?? exportIdentity?.episode_number
      ?? exportIdentity?.episode;
    episode = cleanNonNegativeInt(rawEpisode);
  }

  const { ids, mismatches: providerIdMismatches } = mergeExternalIdsWithMismatchCheck(
    [
      { label: "catalog", data: catalogItem },
      { label: "export_item", data: exportItem },
      { label: "export_item_identity", data: exportIdentity },
      { label: "row_identity", data: rowIdentity },
    ],
    mediaType,
  );

  if (!ids.imdb && !ids.tmdb && !ids.tvdb) {
    return {
      status: "rejected",
      reason: "missing_ids",
      contentId,
      libraryId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: watchedAt,
    };
  }

  if (mediaType === "episode" && (season === null || episode === null)) {
    return {
      status: "rejected",
      reason: "missing_ids",
      contentId,
      libraryId,
      siloSource,
      title: resolvedTitle || contentId || "Unknown",
      watched_at: watchedAt,
    };
  }

  const showTitle = mediaType === "episode"
    ? cleanString(
      catalogItem?.series_title
        || exportItem?.series_title
        || rowIdentity?.series_title
        || exportIdentity?.series_title
        || resolvedTitle
        || "Unknown",
    )
    : "";
  const episodeTitle = mediaType === "episode" ? resolvedTitle : "";
  const fullTitle = mediaType === "episode"
    ? `${showTitle} - S${pad2(season)}E${pad2(episode)}`
    : (resolvedTitle || "Unknown");

  const year = catalogItem?.year ?? exportItem?.year ?? rowIdentity?.year ?? null;
  const cleanConnId = cleanString(connectionId);
  const cleanServerId = cleanString(serverId);
  const cleanProfileId = cleanString(profileId);
  const cleanProfileName = cleanString(profileName);

  const provenance = buildWatchProvenance(
    {
      source: SILO_IMPORT_SOURCE,
      event: "history_import",
      phase: "silo",
      item_id: contentId,
      user: cleanProfileName || cleanProfileId,
    },
    {
      ingestPath: "historical_import",
      sourceTimestamp: watchedAt,
      note: `Silo export import (source: ${siloSource}${cleanProfileId ? `, profile: ${cleanProfileId}` : ""})`,
    },
  );

  let record = {
    title: fullTitle,
    ...(mediaType === "episode" ? { show_title: showTitle } : {}),
    ...(episodeTitle ? { episode_title: episodeTitle } : {}),
    media_type: mediaType,
    watched_at: watchedAt,
    source: SILO_IMPORT_SOURCE,
    ...(cleanConnId ? { source_connection_id: cleanConnId } : {}),
    ...(cleanServerId ? { source_server_id: cleanServerId } : {}),
    imdb_id: ids.imdb || undefined,
    tmdb_id: ids.tmdb || undefined,
    tvdb_id: ids.tvdb || undefined,
    season,
    episode,
    sync_action: "watched",
    watch_provenance: provenance,
  };

  if (contentId) {
    record = attachNativeProviderItemId(record, "silo", contentId, {
      connectionId: cleanConnId,
      serverId: cleanServerId,
    });
  }

  return {
    status: "ready",
    record,
    meta: {
      contentId,
      libraryId,
      siloSource,
      watchedAtSecond,
      providerIdMismatches,
      year,
    },
  };
}

function addToIndex(map, key, value) {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function buildExistingHistoryIndex(history = []) {
  const byMediaKey = new Map();
  const byExternalId = new Map();

  for (const row of Array.isArray(history) ? history : []) {
    if (!row || typeof row !== "object") continue;
    const key = mediaKeyFor(row);
    if (key) addToIndex(byMediaKey, key, row);

    const mediaType = cleanString(row.media_type).toLowerCase();
    const epSuffix = mediaType === "episode" && row.season !== null && row.season !== undefined && row.episode !== null && row.episode !== undefined
      ? `:s${Number(row.season)}e${Number(row.episode)}`
      : "";

    const imdb = normalizeImdbId(row.imdb_id);
    const tmdb = normalizeNumericId(row.tmdb_id);
    const tvdb = normalizeNumericId(row.tvdb_id);
    if (imdb) addToIndex(byExternalId, `${mediaType}:imdb:${imdb}${epSuffix}`, row);
    if (tmdb) addToIndex(byExternalId, `${mediaType}:tmdb:${tmdb}${epSuffix}`, row);
    if (tvdb) addToIndex(byExternalId, `${mediaType}:tvdb:${tvdb}${epSuffix}`, row);
  }

  return { byMediaKey, byExternalId };
}

function findMatchingExistingRows(index, record) {
  const matches = new Set();
  const key = mediaKeyFor(record);
  if (key) {
    for (const row of index.byMediaKey.get(key) || []) matches.add(row);
  }
  const mediaType = cleanString(record.media_type).toLowerCase();
  const epSuffix = mediaType === "episode" && record.season !== null && record.season !== undefined && record.episode !== null && record.episode !== undefined
    ? `:s${Number(record.season)}e${Number(record.episode)}`
    : "";

  const imdb = normalizeImdbId(record.imdb_id);
  const tmdb = normalizeNumericId(record.tmdb_id);
  const tvdb = normalizeNumericId(record.tvdb_id);
  if (imdb) {
    for (const row of index.byExternalId.get(`${mediaType}:imdb:${imdb}${epSuffix}`) || []) matches.add(row);
  }
  if (tmdb) {
    for (const row of index.byExternalId.get(`${mediaType}:tmdb:${tmdb}${epSuffix}`) || []) matches.add(row);
  }
  if (tvdb) {
    for (const row of index.byExternalId.get(`${mediaType}:tvdb:${tvdb}${epSuffix}`) || []) matches.add(row);
  }
  return [...matches];
}

function isSameTimestampSecond(a, b) {
  const left = parseIsoTimestamp(a);
  const right = parseIsoTimestamp(b);
  if (!left || !right) return false;
  return Math.floor(left.getTime() / 1000) === Math.floor(right.getTime() / 1000);
}

function dayGapBetween(a, b) {
  const left = Date.parse(String(a || ""));
  const right = Date.parse(String(b || ""));
  if (!Number.isFinite(left) || !Number.isFinite(right)) return Infinity;
  return Math.abs(left - right) / DAY_MS;
}

function newestUnwatchTimestampMs(record, existingMatches = []) {
  let newest = 0;
  for (const row of existingMatches) {
    if (cleanString(row.sync_action || "watched").toLowerCase() !== "unwatched") continue;
    const at = Math.max(Number(row.created_at) || 0, Date.parse(String(row.watched_at || "")) || 0);
    if (at > newest) newest = at;
  }
  try {
    const playstate = getPlaystateForMediaSync(record);
    if (playstate && cleanString(playstate.state).toLowerCase() === "unwatched") {
      const psAt = Math.max(
        Number(playstate.updated_at || playstate.updatedAt || 0),
        Date.parse(String(playstate.watched_at || playstate.watchedAt || "")) || 0,
      );
      if (psAt > newest) newest = psAt;
    }
  } catch {
    // Allow isolated unit tests without an initialized DB playstate table to proceed cleanly.
  }
  return newest;
}

function overlapSummary(row, recordWatchedAt) {
  const gap = dayGapBetween(row.watched_at, recordWatchedAt);
  return {
    id: row.id || null,
    title: cleanString(row.title),
    media_type: cleanString(row.media_type),
    watched_at: cleanString(row.watched_at),
    source: cleanString(row.source),
    exactTimestampMatch: isSameTimestampSecond(row.watched_at, recordWatchedAt),
    gapDays: Number.isFinite(gap) ? Math.round(gap * 10) / 10 : null,
  };
}

function buildReviewKey(connectionId, profileId, mediaKey, watchedAtSecond, siloSource) {
  return createHash("sha256")
    .update(`${connectionId}|${profileId}|${mediaKey}|${watchedAtSecond}|${siloSource}`)
    .digest("hex")
    .slice(0, 24);
}

function effectiveConfigWithConnection(config, connection) {
  const base = config && typeof config === "object" ? config : {};
  const connId = cleanString(connection?.connectionId || connection?.id);
  if (!connId) return base;
  if (base.connections?.[connId]) return base;
  return {
    ...base,
    connections: {
      ...(base.connections || {}),
      [connId]: { ...connection, connectionId: connId },
    },
  };
}

export function buildSiloImportTelemetry(config = {}, connection = {}, record = {}, { forwardToTargets = false } = {}) {
  const connId = cleanString(connection?.connectionId || connection?.id);
  const serverId = cleanString(connection?.serverId);
  const effectiveConfig = effectiveConfigWithConnection(config, connection);
  const canSend = canSourceSendState(
    effectiveConfig,
    { source: SILO_IMPORT_SOURCE, sourceConnectionId: connId },
    "watched",
  );

  if (!canSend || !forwardToTargets) {
    const reason = !canSend
      ? "Silo connection sync role does not allow sending watched state"
      : "Outbound forwarding was not enabled for this Silo import";
    return [
      `Origin: ${SILO_IMPORT_SOURCE}`,
      "Loop-check: Skipped",
      "Dispatch status: settled",
      `Details: Historical Silo watch imported locally; not re-propagated (${reason})`,
      "Ingest path: historical_import",
      "Source event: history_import",
    ].join("\n");
  }

  const targetDescriptors = getTargetConnectionsForSource(
    SILO_IMPORT_SOURCE,
    effectiveConfig,
    "watched",
    {
      originConnectionId: connId,
      originServerId: serverId,
      media: record,
    },
  ).filter((desc) => desc.provider !== "silo");

  const targetLines = [];
  let pendingCount = 0;

  for (const desc of targetDescriptors) {
    const policy = watchTargetPolicy({
      target: desc.provider,
      connectionId: desc.connectionId,
      config: effectiveConfig,
      intent: "import",
      state: "watched",
    });
    const label = cleanString(desc.serverName) || cleanString(desc.connectionId);
    const bracket = label ? ` [${label}]` : "";
    if (policy.decision === TARGET_DECISIONS.SEND) {
      pendingCount += 1;
      targetLines.push(`Target ${desc.provider}${bracket} status: pending`);
    } else {
      targetLines.push(`Target ${desc.provider}${bracket} status: skipped - ${policy.detail || policy.decision}`);
    }
  }

  if (pendingCount === 0) {
    return [
      `Origin: ${SILO_IMPORT_SOURCE}`,
      "Loop-check: Skipped",
      "Dispatch status: settled",
      "Details: Historical Silo watch imported locally; no eligible outbound targets to forward to",
      "Ingest path: historical_import",
      "Source event: history_import",
      ...targetLines,
    ].join("\n");
  }

  return [
    `Origin: ${SILO_IMPORT_SOURCE}`,
    "Loop-check: Pending",
    "Dispatch status: pending",
    `Details: Historical Silo watch imported into Plekt; ${pendingCount} target(s) queued for outbound sync`,
    "Ingest path: historical_import",
    "Source event: history_import",
    ...trackerProviderIds().map((provider) => `Target ${provider} status: skipped - No tracker destination selected for this import`),
    ...targetLines,
  ].join("\n");
}

function validateSiloExportStructure(exportData) {
  if (!exportData || typeof exportData !== "object" || Array.isArray(exportData)) {
    const error = new Error("Invalid Silo profile export payload.");
    error.status = 400;
    error.code = "SILO_UNSUPPORTED_EXPORT_FORMAT";
    throw error;
  }
  const format = cleanString(exportData.format);
  if (format && format.toLowerCase() !== "silo-profile-export") {
    const error = new Error(`Unsupported Silo export format: ${format}`);
    error.status = 400;
    error.code = "SILO_UNSUPPORTED_EXPORT_FORMAT";
    throw error;
  }
  if (exportData.version !== undefined && exportData.version !== null && String(exportData.version).trim() !== "") {
    const versionNum = Number(exportData.version);
    if (!Number.isFinite(versionNum) || Math.trunc(versionNum) !== 2) {
      const error = new Error(`Unsupported Silo export version: ${exportData.version}`);
      error.status = 400;
      error.code = "SILO_UNSUPPORTED_EXPORT_FORMAT";
      throw error;
    }
  }
}

export async function prepareSiloHistoryImport(
  exportData,
  {
    connection = {},
    catalogItems = [],
    selectedLibraryIds = [],
    allowedLibraryIds = [],
    existingHistory = null,
    reviewDecisions = new Map(),
    config = null,
    forwardToTargets = false,
  } = {},
) {
  validateSiloExportStructure(exportData);

  const connectionId = cleanString(connection?.connectionId || connection?.id);
  const serverId = cleanString(connection?.serverId);
  const profileId = cleanString(connection?.profileId || connection?.remoteUserId || connection?.userId);
  const profileName = cleanString(connection?.profileName || connection?.remoteUsername);
  const binding = buildSiloPreviewBinding(connection, selectedLibraryIds);
  const decisions = normalizeSiloReviewDecisions(reviewDecisions);
  const effectiveConfig = effectiveConfigWithConnection(config, connection);

  const rawItems = Array.isArray(exportData.items)
    ? exportData.items
    : (Array.isArray(exportData.data?.items) ? exportData.data.items : []);
  const rawHistory = Array.isArray(exportData.history)
    ? exportData.history
    : (Array.isArray(exportData.data?.watch_history?.history) ? exportData.data.watch_history.history : []);

  const itemsById = new Map();
  for (const item of rawItems) {
    const id = cleanString(item?.content_id ?? item?.contentId ?? item?.id);
    if (id) itemsById.set(id, item);
  }
  const catalogById = new Map();
  for (const item of Array.isArray(catalogItems) ? catalogItems : []) {
    const id = cleanString(item?.content_id ?? item?.contentId ?? item?.id);
    if (id) catalogById.set(id, item);
  }

  const historyRows = Array.isArray(existingHistory) ? existingHistory : await getCachedHistory();
  const historyIndex = buildExistingHistoryIndex(historyRows);

  const summary = {
    totalRows: rawHistory.length,
    new: 0,
    merged: 0,
    needs_review: 0,
    reviewed_imported: 0,
    reviewed_skipped: 0,
    skipped_incomplete: 0,
    skipped_library_scope: 0,
    skipped_deleted: 0,
    skipped_newer_unwatch: 0,
    rejected: 0,
    collapsedDuplicateCount: 0,
    collapsedDuplicateNote: "",
    importableCount: 0,
  };

  const records = [];
  const reviewItems = [];
  const skippedItems = [];
  const collapsedMap = new Map();
  const seenExportDedupKeys = new Set();

  for (const [index, row] of rawHistory.entries()) {
    const normalized = normalizeSiloExportRow(row, {
      itemsById,
      catalogById,
      allowedLibraryIds,
      selectedLibraryIds,
      connectionId,
      serverId,
      profileId,
      profileName,
    });

    if (normalized.status === "skipped_incomplete") {
      summary.skipped_incomplete += 1;
      skippedItems.push({ index, status: "skipped_incomplete", reason: normalized.reason, title: normalized.title, contentId: normalized.contentId });
      continue;
    }
    if (normalized.status === "skipped_library_scope") {
      summary.skipped_library_scope += 1;
      skippedItems.push({
        index,
        status: "skipped_library_scope",
        reason: normalized.reason,
        title: normalized.title,
        contentId: normalized.contentId,
        libraryId: normalized.libraryId,
      });
      continue;
    }
    if (normalized.status === "rejected") {
      summary.rejected += 1;
      skippedItems.push({ index, status: "rejected", reason: normalized.reason, title: normalized.title, contentId: normalized.contentId });
      continue;
    }

    const { record, meta } = normalized;
    const mediaKey = mediaKeyFor(record);
    const dedupKey = `${connectionId}|${profileId}|${mediaKey}|${meta.watchedAtSecond}|${meta.siloSource}`;
    if (seenExportDedupKeys.has(dedupKey)) {
      summary.collapsedDuplicateCount += 1;
      const existingCollapse = collapsedMap.get(dedupKey);
      if (existingCollapse) {
        existingCollapse.collapsedCount += 1;
      } else {
        collapsedMap.set(dedupKey, {
          mediaKey,
          title: record.title,
          media_type: record.media_type,
          watched_at: record.watched_at,
          source: meta.siloSource,
          collapsedCount: 1,
        });
      }
      continue;
    }
    seenExportDedupKeys.add(dedupKey);

    let suppressed = false;
    try {
      suppressed = Boolean(isDeletedWatchSuppressed(record, record.watched_at));
    } catch {
      suppressed = false;
    }
    if (suppressed) {
      summary.skipped_deleted += 1;
      skippedItems.push({ index, status: "skipped_deleted", reason: "deleted_watch_suppressed", title: record.title, watched_at: record.watched_at });
      continue;
    }

    const existingMatches = findMatchingExistingRows(historyIndex, record);
    const unwatchedAtMs = newestUnwatchTimestampMs(record, existingMatches);
    const rowTimeMs = Date.parse(record.watched_at) || 0;
    if (unwatchedAtMs && rowTimeMs <= unwatchedAtMs) {
      summary.skipped_newer_unwatch += 1;
      skippedItems.push({
        index,
        status: "skipped_newer_unwatch",
        reason: "newer_unwatch_exists",
        title: record.title,
        watched_at: record.watched_at,
        unwatched_at: new Date(unwatchedAtMs).toISOString(),
      });
      continue;
    }

    const existingWatched = existingMatches.filter(
      (candidate) => cleanString(candidate.sync_action || "watched").toLowerCase() === "watched",
    );
    const exactMatch = existingWatched.find((candidate) => isSameTimestampSecond(candidate.watched_at, record.watched_at));
    const nearbyOverlaps = existingWatched
      .map((candidate) => overlapSummary(candidate, record.watched_at))
      .filter((overlap) => overlap.exactTimestampMatch || (overlap.gapDays !== null && overlap.gapDays <= SILO_REWATCH_REVIEW_WINDOW_DAYS))
      .sort((a, b) => (a.gapDays ?? Infinity) - (b.gapDays ?? Infinity));

    const reviewKey = buildReviewKey(connectionId, profileId, mediaKey, meta.watchedAtSecond, meta.siloSource);
    let reviewReason = "";
    // Hold only ambiguous rows. Clean Silo manual marks and mirrored imports are
    // ordinary history for a one-time profile export — reviewing hundreds of them
    // is not workable. Exact matches merge; near overlaps stay as possible rewatches.
    if (meta.providerIdMismatches.length > 0) {
      reviewReason = "provider_id_mismatch";
    } else if (exactMatch) {
      summary.merged += 1;
      skippedItems.push({
        index,
        status: "merged",
        reason: "already_in_history",
        title: record.title,
        watched_at: record.watched_at,
        matchedId: exactMatch.id || null,
        matchedSource: cleanString(exactMatch.source),
      });
      continue;
    } else if (nearbyOverlaps.length > 0) {
      reviewReason = "possible_rewatch";
    }

    if (reviewReason) {
      const decision = decisions.get(reviewKey);
      if (decision === "skip") {
        summary.reviewed_skipped += 1;
        skippedItems.push({ index, status: "reviewed_skipped", reason: reviewReason, title: record.title, watched_at: record.watched_at, reviewKey });
        continue;
      }
      if (decision === "import") {
        summary.reviewed_imported += 1;
        records.push(record);
        continue;
      }
      summary.needs_review += 1;
      reviewItems.push({
        reviewKey,
        index,
        reason: reviewReason,
        title: record.title,
        show_title: record.show_title || undefined,
        episode_title: record.episode_title || undefined,
        media_type: record.media_type,
        season: record.season,
        episode: record.episode,
        watched_at: record.watched_at,
        siloSource: meta.siloSource,
        contentId: meta.contentId,
        ...(meta.providerIdMismatches.length ? { providerIdMismatches: meta.providerIdMismatches } : {}),
        overlaps: nearbyOverlaps.slice(0, 5),
        hasOverlap: nearbyOverlaps.length > 0,
      });
      continue;
    }

    summary.new += 1;
    records.push(record);
  }

  summary.importableCount = records.length;
  if (summary.collapsedDuplicateCount > 0) {
    summary.collapsedDuplicateNote = `${summary.collapsedDuplicateCount} identical same-second duplicate watch ${summary.collapsedDuplicateCount === 1 ? "row was" : "rows were"} collapsed into a single watch.`;
  }

  const telemetryForRecord = (rec) => buildSiloImportTelemetry(effectiveConfig, connection, rec, { forwardToTargets });

  return {
    summary,
    records,
    reviewItems,
    skippedItems,
    collapsedDuplicates: [...collapsedMap.values()],
    binding,
    telemetryForRecord,
  };
}

export async function commitSiloHistoryImport(exportData, options = {}) {
  const preview = await prepareSiloHistoryImport(exportData, options);
  if (typeof options.onProgress === "function" && preview.records.length) {
    options.onProgress({ done: 0, total: preview.records.length, phase: "importing" });
  }
  const insertedResult = await batchInsertWatchRecords(preview.records, {
    source: SILO_IMPORT_SOURCE,
    prefetch: false,
    telemetryForRecord: (rec) => preview.telemetryForRecord(rec),
    onProgress: options.onProgress,
  });
  return {
    ok: true,
    inserted: insertedResult.inserted,
    skipped: insertedResult.skipped,
    rejected: insertedResult.rejected,
    summary: preview.summary,
    binding: preview.binding,
  };
}
