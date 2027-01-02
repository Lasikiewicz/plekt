// Recently watched catch-up import from Plex, Emby and Jellyfin, with Plex user matching (split from scheduled.js).
import { watchImportMode } from "./tuning.js";
import { isRecentOutboundJellyfinNextUpNudge, syncMediaPlaystate } from "./syncOrchestrator.js";
import { buildPlexMediaFromMetadata, isPlexLocalOnly, parsePlexMediaIds } from "./parsers.js";
import { storePlexPersonalWatch } from "./plexPersonalWatch.js";
import { resolvePlexAccountId } from "./plexClient.js";
import { fetchPlexWithRefresh } from "./plexFetch.js";
import { ensurePlexServerOwnership } from "./plexTokenManager.js";
import { isAuthoritativeRestoreActive, loadRuntimeState, setRuntimeState } from "./configStore.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { loadWatchBackupRuntime } from "./watchHistoryBackups.js";
import { isWebhookTestHeldItem } from "./webhookTest.js";
import { releaseDateForSourceItem, resolvePlexWatchDate, resolveWatchImportDate, runtimeMinutesForSourceItem, watchedAtForEmbyLikeItem, watchedAtForPlexItem } from "./watchDates.js";
import { remoteEpisodeImportError } from "./episodeImportGuard.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { earliestTrackerWatchedAt } from "./mediaForceSync.js";
import { findWatchedByAnyMediaKey, getCachedHistory, getPlaystateForMedia, invalidateHistoryDerivedCaches, mediaToWatchRecord, updateWatchTelemetry, upsertPlaystateForMedia } from "./dataRepo.js";
import { insertRecentWatchIfMissing } from "./recentWatchImportInsert.js";
import { librarySeriesItemId, withSeriesIdentity } from "./seriesIdentity.js";
import { enqueueManualWatchReview } from "./manualWatchReview.js";
import { feedStatesForImport, undecidedPlayedDate } from "./recentMarkEvidence.js";
import { recheckPendingPlexReviewsFromTautulli, resolveNewPlexReviewFromTautulli } from "./tautulliReviewEvidence.js";
import { addTimingHistoryRow, recordSyncHistory, telemetryByConnection } from "./syncHistoryTelemetry.js";
import { withPendingDispatchHeld } from "./pendingDispatchGuard.js";
import { checkIncomingEpisodeSourceMismatch } from "./sourceMismatch.js";
import { keepOrderProvenance, resolveOrderMediaForPolling } from "./episodeOrderWatch.js";
import { getProviderLibrarySelection, resolveItemLibraryMembership } from "./librarySelection.js";
import { excludeConnections, listEffectiveServerConnections } from "./connectionConfig.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { freshStartAt, leftOutForOlderWatch } from "./initialSyncStore.js";
import { isOwnMoveMark } from "./managedProfilePause.js";
import { createLoopPause } from "./eventLoop.js";
import { withEveryListedEpisode } from "./sharedEpisodeFiles.js";
import { settledDispatchTelemetry } from "./trackers/telemetry.js";

// A library-history endpoint exposes the server's current played snapshot; it
// does not prove another viewing occurred. A canonical Plembfin playstate can
// outlive the provider history row the user deliberately removed. Keep an
// explicit canonical unwatch sticky here: provider history is polled data and
// can repeat the old played flag after Plembfin has cleared it.
export function shouldSkipLibraryHistoryImport(existing, playstate) {
  return playstate?.state === "unwatched"
    || (!existing && playstate?.state === "watched");
}

// What a Plex/Emby/Jellyfin library-history row does, given Plembfin's own
// state. A review is never queued for an item Plembfin already has watched:
// its manual watch pushed to the server comes back as a played flag, and
// reviewing it again is noise (Marshals S01E02 on Emby, 23 September 2026).
// A locally unwatched item still goes to review (decision 32).
export function libraryHistoryDecision({ requiresReview = false, existing = null, playstate = null, now = Date.now() } = {}) {
  if (requiresReview) {
    const alreadyWatched = playstate?.state === "watched" || (Boolean(existing) && playstate?.state !== "unwatched");
    return alreadyWatched ? "skip_already_watched" : "review";
  }
  if (recentUnwatchBlocksLibraryImport(playstate, now)) return "skip_recent_unwatch";
  if (shouldSkipLibraryHistoryImport(existing, playstate)) return "skip_already_watched";
  return "import";
}
const SCHEDULED_RECENT_WATCH_LIMIT = 50;
const RECENT_UNWATCH_IMPORT_GUARD_MS = 5 * 60 * 1000;

export function recentUnwatchBlocksLibraryImport(playstate = null, now = Date.now()) {
  return playstate?.state === "unwatched"
    && Number(playstate.updated_at || 0) > 0
    && now - Number(playstate.updated_at) <= RECENT_UNWATCH_IMPORT_GUARD_MS;
}

// Start fresh keeps history from before Continue out, so only a watch the server dates after it is imported or reviewed.
// A watched flag without a date cannot be shown to be new and is left alone. `freshAt` is 0 for everyone else.
const beforeFreshStart = (watchedAt, freshAt) => freshAt > 0 && !(Date.parse(watchedAt) >= freshAt);

// A tracker's earlier date for a watch, unless Start fresh leaves that earlier watch out.
function trackerDateFor(index, media, freshAt) {
  const watchedAt = earliestTrackerWatchedAt(index, media);
  return watchedAt != null && watchedAt < freshAt ? null : watchedAt;
}

function scheduledMediaInScope(config, media) {
  const scope = config?.syncScope || {};
  if (Array.isArray(scope.servers) && scope.servers.length && !scope.servers.includes(String(media.source || "").replace(/_initial_sync$/, ""))) return false;
  if (Array.isArray(scope.connectionIds) && scope.connectionIds.length && media.sourceConnectionId && !scope.connectionIds.includes(media.sourceConnectionId)) return false;
  if (Array.isArray(scope.mediaTypes) && scope.mediaTypes.length && !scope.mediaTypes.includes(media.type)) return false;
  const watchedAt = new Date(media.watched_at || media.timestamp || 0).getTime();
  if (scope.watchedAfter && (!watchedAt || watchedAt < new Date(scope.watchedAfter).getTime())) return false;
  if (scope.watchedBefore && (!watchedAt || watchedAt > new Date(scope.watchedBefore).getTime())) return false;
  return true;
}

function isRealConnectionId(provider, connectionId = "") {
  const clean = String(connectionId || "").trim();
  return Boolean(clean && clean.toLowerCase() !== `legacy:${String(provider || "").toLowerCase()}`);
}

function providerConnectionsForImport(config = {}, provider = "") {
  const listed = listEffectiveServerConnections(config, { provider });
  if (listed.length) return listed;
  const section = config?.[provider];
  if (!section || section.disabled || !section.baseUrl) return [];
  if (provider === "plex") {
    if (!section.token) return [];
  } else if (!section.apiKey || !section.userId) {
    return [];
  }
  return [{
    ...section,
    connectionId: section.connectionId || `legacy:${provider}`,
    provider,
    isPrimary: true,
    isLegacy: !section.connectionId || String(section.connectionId).toLowerCase() === `legacy:${provider}`,
  }];
}

export function connectionLibraryEnforced(config = {}, conn = {}) {
  const provider = String(conn.provider || "").toLowerCase();
  const section = config?.[provider];
  return Boolean(
    config?.libraryMonitoring
      || conn?.libraryMonitoringEnforced
      || Array.isArray(conn?.monitoredLibraryIds)
      || section?.libraryMonitoringEnforced
      || Array.isArray(section?.monitoredLibraryIds),
  );
}

export function connectionLibrarySelection(config = {}, conn = {}) {
  const connId = String(conn.connectionId || "").trim();
  const lookupKey = connId && config?.connections?.[connId] ? connId : conn.provider;
  return getProviderLibrarySelection(config, lookupKey);
}

function readPlexCatchupCursor(runtimeState = {}, connectionKey = "", cursorScope = "") {
  const raw = runtimeState?.plexCatchupSectionCursor;
  if (!raw || typeof raw !== "object") return null;
  const scoped = raw.byConnection?.[connectionKey];
  if (scoped && scoped.scope === cursorScope) return scoped;
  if (raw.scope === cursorScope) return raw;
  return null;
}

async function writePlexCatchupCursor(connectionKey, { scope, nextSectionId }) {
  const runtime = await loadRuntimeState().catch(() => ({}));
  const existing = runtime?.plexCatchupSectionCursor && typeof runtime.plexCatchupSectionCursor === "object"
    ? runtime.plexCatchupSectionCursor
    : {};
  const byConnection = existing.byConnection && typeof existing.byConnection === "object"
    ? { ...existing.byConnection }
    : {};
  byConnection[connectionKey] = { scope, nextSectionId };
  await setRuntimeState({
    plexCatchupSectionCursor: {
      scope,
      nextSectionId,
      byConnection,
    },
  });
}

// A further episode of a shared file is recorded and sent nowhere.
function keepInPlekt(watchRecord, source, connectionId) {
  const settled = settledDispatchTelemetry(source, "A further episode of a played file, recorded in Plekt only.", {
    targetDetail: "One file with another episode; not sent", ingestPath: `${source}_scheduled_library_history`, originConnectionId: connectionId, action: "watched",
  });
  watchRecord.sync_dispatch_telemetry = settled.text;
  watchRecord.sync_dispatch_json = settled.json;
}

/** Sends one imported watch to the other servers and saves each server's answer on its row. */
async function sendImportedWatch(media, { watchRecordId, sourceLabel, config, loopStore }) {
  const summary = await withPendingDispatchHeld(watchRecordId, async () => {
    const sent = await syncMediaPlaystate({ ...media, leftOutConnectionIds: leftOutForOlderWatch(media.watched_at), watchRecordId }, config, loopStore).catch((error) => ({
      skipped: false,
      status: "error",
      details: `Outbound sync failed: ${error.message || String(error)}`,
      targetStates: [],
    }));
    const telemetry = [
      `Origin: ${sourceLabel.toLowerCase()}`,
      `Loop-check: Passed`,
      `Dispatch status: ${sent.status}`,
      `Details: Watch event fetched from ${sourceLabel} library history; sync completed.`,
      ...(sent.targetStates || []).map(
        (t) => `Target ${t.target}${t.serverName ? ` [${t.serverName}]` : ""} status: ${t.status}${t.detail ? ` - ${t.detail}` : ""}`
      ),
    ].join("\n");
    await updateWatchTelemetry(watchRecordId, telemetryByConnection(telemetry, sent.targetStates), { skipInvalidate: true });
    return sent;
  });
  await recordSyncHistory(media, summary, "watched");
}

function currentWatchImportMode() {
  return watchImportMode();
}

export function providerWatchFingerprint(item = {}, source = "", kind = "") {
  const userData = item.UserData || {};
  return [
    String(source || "").toLowerCase(),
    kind,
    item.ratingKey || item.key || item.Id || "",
    item.lastViewedAt ?? item.viewedAt ?? "",
    userData.LastPlayedDate ?? userData.PlayedDate ?? item.LastPlayedDate ?? item.PlayedDate ?? "",
    userData.PlayCount ?? item.PlayCount ?? "",
    userData.Played ?? userData.IsPlayed ?? item.Played ?? item.IsPlayed ?? "",
    item.viewCount ?? "",
  ].join("|");
}

function normalizePlexIdentity(value = "") {
  return String(value || "").trim().toLowerCase();
}

function plexAccountIdFromItem(item = {}) {
  const value = item.accountID ?? item.accountId ?? item.account_id ?? item.userID ?? item.userId;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function plexUsernamesFromItem(item = {}) {
  const user = item.User || item.user || {};
  const account = item.Account || item.account || {};
  return [
    item.username,
    item.user,
    item.userName,
    item.account,
    item.accountName,
    item.accountTitle,
    user.title,
    user.name,
    account.title,
    account.name,
  ]
    .map(normalizePlexIdentity)
    .filter(Boolean);
}

// Condenses a repeated-skip list into one readable clause, so a run reports
// "skipped 14 item(s) (A, B, C and 11 more)" instead of 14 separate lines.
function summariseTitles(titles, max = 3) {
  const unique = [...new Set(titles.filter(Boolean))];
  if (unique.length <= max) return unique.join(", ");
  return `${unique.slice(0, max).join(", ")} and ${unique.length - max} more`;
}

function skipMalformedLibraryHistoryItem(media, source, logger, skipped = []) {
  const rejection = remoteEpisodeImportError(media, { context: "library_history" });
  if (!rejection) return false;
  const label = `${media.title || "unknown"} (${rejection.code})`;
  skipped.push(label);
  logger(`${source}: skipped malformed watched item ${media.title || "unknown"}: ${rejection.message}.`);
  return true;
}

// Delegates to the memoized resolver in plexClient.js so the per-minute
// scheduled sync and playstate operations share one cached /accounts lookup.
async function resolvePlexTargetAccountId(plexConfig, username, logger = console.log) {
  try {
    return await resolvePlexAccountId({ ...plexConfig, username });
  } catch (error) {
    logger(`Plex account mapping failed: ${error.message}`);
    return null;
  }
}

export function plexHistoryItemMatchesConfiguredUser(item = {}, { username = "", accountId = null, accountScoped = false, tokenScoped = false } = {}) {
  if (!username) return true;

  const itemAccountId = plexAccountIdFromItem(item);
  if (itemAccountId != null && accountId != null) {
    return itemAccountId === accountId;
  }

  const itemUsernames = plexUsernamesFromItem(item);
  if (itemUsernames.length) {
    return itemUsernames.includes(username);
  }

  // Plex omits User/Account from library-section results, even when the
  // request is explicitly scoped with accountID. Preserve that request
  // provenance so a valid, server-filtered result is not discarded.
  if (accountScoped && accountId != null) return true;
  // A Plex account that plex.tv records as not owning the server only ever
  // sees its own played flags in library listings (Plex ignores accountID for
  // it), so an unlabelled row from that sign-in is the user's own. Never
  // inferred from a 403: an owner sign-in keeps the strict filter above.
  return tokenScoped;
}

// `excludedConnectionIds` are not read. `report` (utils/syncSources.js) collects what each
// connection returned; totals per provider cannot tell two servers of one app apart.
export async function syncRecentlyWatchedFromPlex(config, loopStore, logger = console.log, trackerWatchedDateIndex = null, { excludedConnectionIds = [], report = null } = {}) {
  const sourceMismatchRunKey = `plex:${Date.now()}`;
  if (isAuthoritativeRestoreActive()) return 0;
  if (!watchedPlayedSyncEnabled()) {
    logger("Plex watched library sync is disabled.");
    return 0;
  }
  const plexConnections = excludeConnections(providerConnectionsForImport(config, "plex"), excludedConnectionIds);
  if (!plexConnections.length) return 0;

  const importMode = currentWatchImportMode();
  const freshAt = freshStartAt();
  const timingHistory = importMode === "episode_timing" ? [...await getCachedHistory().catch(() => [])] : [];
  let syncedCount = 0;
  let historyChanged = false;
  const skippedMalformed = [];

  try {
    for (const plexConn of plexConnections) {
      if (isAuthoritativeRestoreActive()) return syncedCount;
      const connId = String(plexConn.connectionId || "").trim();
      const realConnId = isRealConnectionId("plex", connId) ? connId : "";
      const serverId = String(plexConn.serverId || "").trim();
      const connLabel = plexConn.serverName ? `Plex (${plexConn.serverName})` : "Plex";

      try {
        const plexLibraryEnforced = connectionLibraryEnforced(config, plexConn);
        const plexSelection = connectionLibrarySelection(config, plexConn);
        if (plexLibraryEnforced && !plexSelection.hasSelectedLibraries) {
          logger(`${connLabel}: skipped recently watched sync (no monitored libraries selected).`);
          continue;
        }

        const baseUrl = String(plexConn.baseUrl || "").replace(/\/+$/, "");
        const username = normalizePlexIdentity(plexConn.username || plexConn.remoteUsername);
        const targetAccountId = await resolvePlexTargetAccountId(plexConn, username, logger);
        let serverOwned = plexConn.serverOwned;
        if (serverOwned == null && realConnId) {
          serverOwned = await ensurePlexServerOwnership(realConnId).catch(() => null);
        }
        const tokenScoped = Boolean(username && targetAccountId == null && realConnId && serverOwned === false);
        if (username && targetAccountId == null && !tokenScoped) {
          logger(`${connLabel}: configured user "${plexConn.username || plexConn.remoteUsername}" was not resolved to an account id; rows without a matching username will be skipped.`);
        }

        let items = [];
        if (serverOwned !== false) {
          const historyUrl = new URL(`${baseUrl}/status/sessions/history/all`);
          // Plex lists the oldest plays first without it.
          historyUrl.searchParams.set("sort", "viewedAt:desc");
          historyUrl.searchParams.set("X-Plex-Container-Start", "0");
          historyUrl.searchParams.set("X-Plex-Container-Size", "20");
          if (targetAccountId != null) {
            historyUrl.searchParams.set("accountID", String(targetAccountId));
          }

          const historyRes = await fetchPlexWithRefresh(plexConn, historyUrl);
          if (historyRes.ok) {
            const historyData = await historyRes.json();
            items = historyData?.MediaContainer?.Metadata || [];
          } else if (historyRes.status !== 403) {
            logger(`${connLabel} history fetch failed: HTTP ${historyRes.status}`);
            report?.error(connId, `HTTP ${historyRes.status}`);
          }
        }

        let recentlyViewedItems = [];
        try {
          const sectionsUrl = new URL(`${baseUrl}/library/sections`);
          const sectionsRes = await fetchPlexWithRefresh(plexConn, sectionsUrl);
          if (sectionsRes.ok) {
            const sectionsData = await sectionsRes.json();
            const directories = (sectionsData?.MediaContainer?.Directory || [])
              .filter((dir) => (dir.type === "movie" || dir.type === "show") && dir.key != null)
              .filter((dir) => !plexLibraryEnforced || plexSelection.selectedIdSet.has(String(dir.key)));
            // Bound the per-tick sweep: this runs every minute inside a 50s budget,
            // and each section costs a serial round trip to Plex. Very large installs
            // still converge - the history endpoint above covers recent activity.
            const MAX_SECTIONS_PER_TICK = 6;
            const cursorKey = connId || baseUrl;
            const cursorScope = `${baseUrl}|${realConnId}|${username}`;
            const cursor = readPlexCatchupCursor(await loadRuntimeState(), cursorKey, cursorScope);
            const savedIndex = cursor ? directories.findIndex((dir) => String(dir.key) === cursor.nextSectionId) : -1;
            const start = savedIndex < 0 ? 0 : savedIndex;
            const sectionsToCheck = Math.min(directories.length, MAX_SECTIONS_PER_TICK);
            if (directories.length > MAX_SECTIONS_PER_TICK) logger(`${connLabel} sections check capped at ${MAX_SECTIONS_PER_TICK} sections this tick.`);
            for (let offset = 0; offset < sectionsToCheck; offset++) {
              const index = (start + offset) % directories.length;
              const dir = directories[index];
              const sectionId = dir.key;
              const type = dir.type;

              const sectionAllUrl = new URL(`${baseUrl}/library/sections/${sectionId}/all`);
              sectionAllUrl.searchParams.set("unwatched", "0");
              sectionAllUrl.searchParams.set("sort", "lastViewedAt:desc");
              sectionAllUrl.searchParams.set("X-Plex-Container-Start", "0");
              sectionAllUrl.searchParams.set("X-Plex-Container-Size", "50");
              // Without it Plex lists no <Guid> children, and the import (or a
              // manual watch review it queues) carries no ids at all.
              sectionAllUrl.searchParams.set("includeGuids", "1");
              if (targetAccountId != null) {
                sectionAllUrl.searchParams.set("accountID", String(targetAccountId));
              }
              if (type === "movie") {
                sectionAllUrl.searchParams.set("type", "1");
              } else {
                sectionAllUrl.searchParams.set("type", "4"); // Episode
              }

              try {
                const sectionRes = await fetchPlexWithRefresh(plexConn, sectionAllUrl);
                if (sectionRes.ok) {
                  const sectionData = await sectionRes.json();
                  const metadata = sectionData?.MediaContainer?.Metadata || [];
                  recentlyViewedItems.push(...metadata.map((item) => ({ item, accountScoped: targetAccountId != null, kind: "section" })));
                }
              } finally {
                await writePlexCatchupCursor(cursorKey, {
                  scope: cursorScope,
                  nextSectionId: String(directories[(index + 1) % directories.length].key),
                });
              }
            }
          } else {
            logger(`${connLabel} sections fetch failed: HTTP ${sectionsRes.status}`);
            report?.error(connId, `HTTP ${sectionsRes.status}`);
          }
        } catch (err) {
          logger(`${connLabel} sections check failed: ${err.message}`);
          report?.error(connId, err);
        }

        // Combine and deduplicate
        const allItems = [
          ...items.map((item) => ({ item, accountScoped: targetAccountId != null, kind: "history" })),
          ...recentlyViewedItems,
        ];
        const seenKeys = new Set();
        const uniqueItems = [];
        const pause = createLoopPause();

        for (const candidate of allItems) {
          await pause();
          const { item, accountScoped, kind } = candidate;
          if (!item || typeof item !== "object") continue;
          try {
            if (plexLibraryEnforced) {
              const decision = await resolveItemLibraryMembership("plex", config, item, {
                connectionId: realConnId || connId,
                lane: "sync",
              });
              if (!decision.allowed) continue;
            }
            if (!plexHistoryItemMatchesConfiguredUser(item, { username, accountId: targetAccountId, accountScoped, tokenScoped: tokenScoped && kind === "section" })) continue;
            if (item.type !== "movie" && item.type !== "episode") continue;
            if (kind === "section" && (Number(item.viewCount || 0) <= 0 || isOwnMoveMark(plexConn.connectionId, item))) continue;
            if (beforeFreshStart(watchedAtForPlexItem(item).watchedAt, freshAt)) continue;

            // The history endpoint represents an actual Plex viewing-history entry.
            // Section listings only expose the watched flag/lastViewedAt, which can
            // also be produced by a manual "Mark watched" click. Treat the latter
            // as a manual flag unless the realtime notification path has already
            // established playback evidence.
            const watchDate = resolvePlexWatchDate(item, { hasPlaybackEvidence: kind === "history" });
            const watchedAt = watchDate.watchedAt;

            const dedupeKey = `${item.ratingKey || item.key}-${watchedAt}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);

            uniqueItems.push({ item, watchedAt, watchDate });
          } catch (error) {
            logger(`${connLabel}: failed to prepare watched item ${item?.title || "unknown"}: ${error.message || String(error)}`);
          }
        }

        const orderedItems = importMode === "episode_timing"
          ? uniqueItems.slice().sort((left, right) => {
            const leftIsEpisode = left.item.type === "episode";
            const rightIsEpisode = right.item.type === "episode";
            if (leftIsEpisode !== rightIsEpisode) return leftIsEpisode ? -1 : 1;
            if (!leftIsEpisode) return 0;
            const leftShow = String(left.item.grandparentTitle || left.item.parentTitle || "").toLowerCase();
            const rightShow = String(right.item.grandparentTitle || right.item.parentTitle || "").toLowerCase();
            return leftShow.localeCompare(rightShow)
              || Number(left.item.parentIndex || 0) - Number(right.item.parentIndex || 0)
              || Number(left.item.index || 0) - Number(right.item.index || 0);
          })
          : uniqueItems;

        for (const { item, watchedAt, watchDate } of orderedItems) {
          await pause();
          if (isAuthoritativeRestoreActive()) return syncedCount;
          try {
            if (isPlexLocalOnly(item)) {
              if (await storePlexPersonalWatch({ ...buildPlexMediaFromMetadata(item, { phase: "completed" }), sourceConnectionId: realConnId || connId }, watchedAt, watchedAtForPlexItem(item).watchedAt)) { syncedCount++; report?.found(connId, 1); }
              continue;
            }
            let media = {
              title: item.title,
              type: item.type,
              source: "plex",
              sourceConnectionId: realConnId,
              sourceServerId: serverId,
              isValid: true,
              // Episodes carry their own tmdb/tvdb guid, distinct from the show's -
              // prefer the grandparent (series) guid so a library-history import
              // keys on the same show identity every other ingestion path resolves.
              ids: parsePlexMediaIds(item, item.type),
            };
            if (item.ratingKey) {
              media = attachNativeProviderItemId(media, "plex", String(item.ratingKey), {
                connectionId: realConnId,
                serverId,
              });
            }

            if (item.type === "episode") {
              media.showTitle = item.grandparentTitle || item.parentTitle || "";
              media.season = Number(item.parentIndex);
              media.episode = Number(item.index);
              media.title = `${media.showTitle || "Unknown Show"} - S${String(media.season ?? "?").padStart(2, "0")}E${String(media.episode ?? "?").padStart(2, "0")}`;
              media.episodeTitle = item.title;
              // The modern Plex agent's grandparentGuid is plex://, so the parse
              // above can fall through to the episode's own ids.
              media.seriesItemId = librarySeriesItemId(item, "plex");
              media = await withSeriesIdentity(media, config, {
                connectionId: realConnId,
                serverId,
                providerConfig: plexConn,
              });
              await checkIncomingEpisodeSourceMismatch(media, { runKey: sourceMismatchRunKey }).catch(() => null);
              // Non-Aired order: translate before any dedupe or playstate lookup.
              media = await resolveOrderMediaForPolling(media, config, (message) => logger(`${connLabel}: ${message}`));
              if (!media) continue;
            }

            media.runtimeMinutes = runtimeMinutesForSourceItem(item, "plex");
            const releaseDate = releaseDateForSourceItem(item, "plex");
            const dateChoice = resolveWatchImportDate({
              mode: importMode,
              manualMark: watchDate.manualMark,
              sourceTimestamp: watchDate.sourceTimestamp,
              releaseDate,
              fallbackDate: watchedAt,
              media,
              historyRows: timingHistory,
            });
            media.watched_at = dateChoice.previewWatchedAt;
            if (item.ratingKey && !media.itemId) media.itemId = String(item.ratingKey);
            media.watchProvenance = keepOrderProvenance(media.watchProvenance, buildWatchProvenance(
              { source: "plex", event: "library_history", phase: "completed", itemId: item.ratingKey, user: username },
              { ingestPath: "plex_scheduled_library_history", sourceTimestamp: watchDate.sourceTimestamp, note: [watchDate.note, `Import policy: ${dateChoice.reason}.`].filter(Boolean).join(" ") },
            ));
            if (skipMalformedLibraryHistoryItem(media, connLabel, logger, skippedMalformed)) continue;
            if (!scheduledMediaInScope(config, media)) continue;

            const playstate = await getPlaystateForMedia(media).catch(() => null);
            const existing = await findWatchedByAnyMediaKey(media);
            // A library-history poll is a snapshot of the server's current played
            // flag, not evidence of another viewing. Plembfin may deliberately keep
            // an older local watch date after the user removes newer duplicates;
            // Plex cannot roll its lastViewedAt timestamp back when we reassert the
            // watched flag. In that case an identity-rematched Plex row can evade
            // the history lookup above, but the broader playstate lookup still says
            // the episode is canonically watched. Never let that stale snapshot
            // recreate the watch date the user just removed.
            const libraryDecision = libraryHistoryDecision({ requiresReview: dateChoice.requiresReview, existing, playstate });
            if (libraryDecision === "skip_recent_unwatch") {
              logger(`${connLabel}: ignored stale watched row immediately after unwatch: ${media.title}`);
              continue;
            }
            if (libraryDecision === "skip_already_watched") {
              logger(`${connLabel}: ignored library-history date for an item already watched in Plekt:${media.title}`);
              continue;
            }

            if (libraryDecision === "review") {
              const queued = enqueueManualWatchReview(media, {
                releaseDate,
                observedWatchedAt: watchDate.sourceTimestamp,
                sourceFingerprint: providerWatchFingerprint(item, "plex", item.type === "episode" ? "section_or_history" : "item"),
                reason: watchDate.note || "Plex reported a watched library flag without playback evidence.",
                allowWhenUnwatched: true,
              });
              if (queued.queued) {
                logger(`${connLabel}: queued manual watch review: ${media.title}`);
                // A completed Tautulli play of this exact item by this user is play
                // evidence the flag alone is not; it resolves the review.
                const evidence = await resolveNewPlexReviewFromTautulli(queued.review, { config, logger, invalidate: false });
                if (evidence.status === "resolved" || evidence.status === "duplicate") historyChanged = true;
              }
              continue;
            }

            // Marking an item played on Plex bumps its lastViewedAt, so plembfin's own
            // outbound sync makes an already-recorded watch look freshly viewed on the
            // next poll. Only an item with no watch record at all counts as a new watch
            // here; when the record exists but the playstate has drifted, repair the
            // playstate rather than filing a second watch for the same play.
            if (existing && playstate?.state !== "watched") {
              logger(`${connLabel}: repaired playstate for an already-recorded watch: ${media.title}`);
              if (isAuthoritativeRestoreActive()) return syncedCount;
              await upsertPlaystateForMedia(media, "watched", existing.watched_at, { skipInvalidate: true });
              continue;
            }

            if (!existing) {
              if (isAuthoritativeRestoreActive()) return syncedCount;
              const lastRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
              if (lastRestoreAt && new Date(media.watched_at).getTime() <= lastRestoreAt) {
                logger(`${connLabel}: skipped pre-restore item (played ${media.watched_at}): ${media.title}`);
                continue;
              }
              logger(`${connLabel}: detected new watched item: ${media.title} (watched at ${media.watched_at}; ${dateChoice.reason})`);
              const trackerWatchedAt = watchDate.manualMark ? null : trackerDateFor(trackerWatchedDateIndex, media, freshAt);
              const effectiveWatchedAt = trackerWatchedAt != null && trackerWatchedAt < Date.parse(media.watched_at)
                ? new Date(trackerWatchedAt).toISOString()
                : media.watched_at;
              if (effectiveWatchedAt !== media.watched_at) {
                logger(`${connLabel}: ${media.title} reported ${media.watched_at}, but Trakt has an earlier watch - using Trakt's date instead.`);
              }
              media.watched_at = effectiveWatchedAt;
              const watchRecord = mediaToWatchRecord(media, "plex");
              watchRecord.watched_at = effectiveWatchedAt;
              watchRecord.sync_action = "watched";
              watchRecord.sync_dispatch_telemetry = [
                `Origin: plex`,
                `Loop-check: Passed`,
                `Dispatch status: pending`,
                `Details: Watch event fetched from Plex library history; queueing sync.`,
              ].join("\n");

              const insertOutcome = insertRecentWatchIfMissing(media, watchRecord, {
                watchlistConfig: config,
                shouldSkip: ({ existing: currentExisting, playstate: currentPlaystate }) => {
                  if (isAuthoritativeRestoreActive()) return "restore_active";
                  const decision = libraryHistoryDecision({ existing: currentExisting, playstate: currentPlaystate });
                  if (decision !== "import") return decision;
                  const currentRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
                  return currentRestoreAt && new Date(media.watched_at).getTime() <= currentRestoreAt ? "pre_restore" : "";
                },
              });
              if (!insertOutcome.inserted) {
                if (insertOutcome.reason === "restore_active") return syncedCount;
                if (insertOutcome.reason === "pre_restore") {
                  logger(`${connLabel}: skipped pre-restore item (played ${media.watched_at}): ${media.title}`);
                  continue;
                }
                if (insertOutcome.reason === "skip_recent_unwatch") {
                  logger(`${connLabel}: ignored stale watched row immediately after unwatch: ${media.title}`);
                  continue;
                }
                if (insertOutcome.existing && insertOutcome.playstate?.state !== "watched") {
                  logger(`${connLabel}: repaired playstate for an already-recorded watch: ${media.title}`);
                  if (isAuthoritativeRestoreActive()) return syncedCount;
                  await upsertPlaystateForMedia(media, "watched", insertOutcome.existing.watched_at, { skipInvalidate: true });
                }
                continue;
              }
              const result = insertOutcome.result;
              historyChanged = true;
              if (isAuthoritativeRestoreActive()) return syncedCount;
              await upsertPlaystateForMedia(media, "watched", result.record.watched_at, { skipInvalidate: true });
              await sendImportedWatch(media, { watchRecordId: result.id, sourceLabel: "Plex", config, loopStore });
              addTimingHistoryRow(timingHistory, media, effectiveWatchedAt);
              syncedCount++;
              report?.found(connId, 1);
            }
          } catch (error) {
            logger(`${connLabel}: failed to process watched item ${item?.title || "unknown"}: ${error.message || String(error)}`);
          }
        }
      } catch (error) {
        logger(`${connLabel} sync recently watched failed: ${error.message}`);
        report?.error(connId, error);
      }
    }
  } finally {
    if (historyChanged) await invalidateHistoryDerivedCaches("syncRecentlyWatchedFromPlex").catch(() => null);
  }

  if (skippedMalformed.length) {
    logger(`Plex: skipped ${skippedMalformed.length} malformed watched item(s) (${summariseTitles(skippedMalformed)}).`);
  }
  // Tautulli logs a play when the session stops, which can be after the
  // review was queued. Rate limited inside; a no-op without Tautulli.
  if (!isAuthoritativeRestoreActive()) {
    await recheckPendingPlexReviewsFromTautulli(config, logger).catch((error) => logger(`Plex: Tautulli review check failed: ${error.message || String(error)}`));
  }
  return syncedCount;
}

export async function syncRecentlyWatchedFromEmby(config, loopStore, logger = console.log, trackerWatchedDateIndex = null, { excludedConnectionIds = [], report = null } = {}) {
  const sourceMismatchRunKey = `emby:${Date.now()}`;
  if (isAuthoritativeRestoreActive()) return 0;
  if (!watchedPlayedSyncEnabled()) {
    logger("Emby watched library sync is disabled.");
    return 0;
  }
  const embyConnections = excludeConnections(providerConnectionsForImport(config, "emby"), excludedConnectionIds);
  if (!embyConnections.length) return 0;

  let syncedCount = 0;
  let historyChanged = false;
  const skippedMalformed = [];
  const importMode = currentWatchImportMode();
  const freshAt = freshStartAt();
  const feeds = await feedStatesForImport();
  const timingHistory = importMode === "episode_timing" ? [...await getCachedHistory().catch(() => [])] : [];
  try {
    const { fetchEmbyWatchedItems } = await import("./embyClient.js");
    const { normalizeProviderIds } = await import("./parsers.js");
    for (const embyConn of embyConnections) {
      if (isAuthoritativeRestoreActive()) return syncedCount;
      const connId = String(embyConn.connectionId || "").trim();
      const realConnId = isRealConnectionId("emby", connId) ? connId : "";
      const serverId = String(embyConn.serverId || "").trim();
      const connLabel = embyConn.serverName ? `Emby (${embyConn.serverName})` : "Emby";

      try {
        const embyLibraryEnforced = connectionLibraryEnforced(config, embyConn);
        const embySelection = connectionLibrarySelection(config, embyConn);
        if (embyLibraryEnforced && !embySelection.hasSelectedLibraries) {
          logger(`${connLabel}: skipped recently watched sync (no monitored libraries selected).`);
          continue;
        }
        const raw = await fetchEmbyWatchedItems(embyConn, {
          limit: SCHEDULED_RECENT_WATCH_LIMIT,
          ...(embyLibraryEnforced ? { libraryIds: embySelection.selectedIds } : {}),
        });
        for (const item of withEveryListedEpisode(raw, (_item, reason) => logger(`${connLabel}: ${reason}`))) {
          if (isAuthoritativeRestoreActive()) return syncedCount;
          try {
            // The item a webhook delivery test captured stays out of the scan until the person unmarks it or leaves it marked.
            if (isWebhookTestHeldItem("emby", item.Id)) continue;
            // For episodes, prefer series-level provider IDs (SeriesProviderIds) so that Plex and
            // other targets can match by series GUID rather than failing on episode-level IDs.
            const rawIds = item.Type === "Episode"
              ? { ...(item.ProviderIds || {}), ...(item.SeriesProviderIds || {}) }
              : (item.ProviderIds || {});
            const ids = normalizeProviderIds(rawIds);
            let media = await withSeriesIdentity({
              title: item.Type === "Episode" ? `${item.SeriesName} - S${String(item.ParentIndexNumber ?? "?").padStart(2, "0")}E${String(item.IndexNumber ?? "?").padStart(2, "0")}` : item.Name,
              showTitle: item.Type === "Episode" ? (item.SeriesName || "") : null,
              type: item.Type === "Episode" ? "episode" : "movie",
              season: item.ParentIndexNumber != null ? Number(item.ParentIndexNumber) : null,
              episode: item.IndexNumber != null ? Number(item.IndexNumber) : null,
              ids: {
                imdb: ids.imdb || undefined,
                tmdb: ids.tmdb || undefined,
                tvdb: ids.tvdb || undefined,
              },
              episodeTitle: item.Type === "Episode" ? item.Name : null,
              source: "emby",
              sourceConnectionId: realConnId,
              sourceServerId: serverId,
              seriesItemId: librarySeriesItemId(item, "emby"),
              isValid: true,
            }, config, { connectionId: realConnId, serverId, providerConfig: embyConn });
            if (item.Id) {
              media = attachNativeProviderItemId(media, "emby", String(item.Id), {
                connectionId: realConnId,
                serverId,
              });
            }
            await checkIncomingEpisodeSourceMismatch(media, { runKey: sourceMismatchRunKey }).catch(() => null);
            const { watchedAt, reason: watchedAtReason } = watchedAtForEmbyLikeItem(item);
            if (beforeFreshStart(watchedAt, freshAt)) continue;
            const manualMark = !watchedAt && watchedAtReason === "marked without playback";
            if (!watchedAt && !manualMark) {
              logger(`${connLabel}: skipped watched item without a reliable played date: ${media.title}`);
              continue;
            }
            // Non-Aired order: translate before any dedupe or playstate lookup.
            if (media.type === "episode") {
              media = await resolveOrderMediaForPolling(media, config, (message) => logger(`${connLabel}: ${message}`));
              if (!media) continue;
            }
            const releaseDate = releaseDateForSourceItem(item, "emby");
            media.runtimeMinutes = runtimeMinutesForSourceItem(item, "emby");
            const dateChoice = resolveWatchImportDate({
              mode: importMode,
              manualMark,
              sourceTimestamp: watchedAt,
              releaseDate,
              fallbackDate: watchedAt,
              media,
              historyRows: timingHistory,
            });
            media.watched_at = dateChoice.previewWatchedAt;
            if (item.Id && !media.itemId) media.itemId = String(item.Id);

            media.watchProvenance = keepOrderProvenance(media.watchProvenance, buildWatchProvenance(
              { source: "emby", event: "library_history", phase: "completed", itemId: item.Id, user: embyConn.userId },
              { ingestPath: "emby_scheduled_library_history", sourceTimestamp: watchedAt, note: `Import policy: ${dateChoice.reason}.` },
            ));
            if (skipMalformedLibraryHistoryItem(media, connLabel, logger, skippedMalformed)) continue;
            if (!scheduledMediaInScope(config, media)) continue;

            const playstate = await getPlaystateForMedia(media).catch(() => null);
            const existing = await findWatchedByAnyMediaKey(media);
            const libraryDecision = libraryHistoryDecision({ requiresReview: dateChoice.requiresReview, existing, playstate });
            if (libraryDecision === "skip_recent_unwatch") {
              logger(`${connLabel}: ignored stale watched row immediately after unwatch: ${media.title}`);
              continue;
            }

            if (libraryDecision === "skip_already_watched") {
              logger(`${connLabel}: ignored library-history date for an item already watched in Plekt:${media.title}`);
              continue;
            }

            if (libraryDecision === "review") {
              const queued = enqueueManualWatchReview(media, {
                releaseDate,
                observedWatchedAt: watchedAt,
                sourceFingerprint: providerWatchFingerprint(item, "emby", "watched_library"),
                reason: watchedAtReason === "marked without playback"
                  ? "Emby reported an API-marked watched flag without playback evidence."
                  : "Emby reported a watched flag without a usable playback timestamp.",
                allowWhenUnwatched: true,
              });
              if (queued.queued) logger(`${connLabel}: queued manual watch review: ${media.title}`);
              continue;
            }

            const undecided = existing ? "" : undecidedPlayedDate(media, { connectionId: connId, watchedAt, feeds });
            if (undecided) {
              logger(`${connLabel}: left a played title alone, ${undecided}: ${media.title}`);
              continue;
            }

            if (!existing) {
              if (isAuthoritativeRestoreActive()) return syncedCount;
              const lastRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
              if (lastRestoreAt && new Date(media.watched_at).getTime() <= lastRestoreAt) {
                logger(`${connLabel}: skipped pre-restore item (played ${media.watched_at}): ${media.title}`);
                continue;
              }
              logger(`${connLabel}: detected new watched item: ${media.title} (${dateChoice.reason} ${media.watched_at})`);
              const trackerWatchedAt = !watchedAt ? null : trackerDateFor(trackerWatchedDateIndex, media, freshAt);
              const effectiveWatchedAt = trackerWatchedAt != null && trackerWatchedAt < Date.parse(media.watched_at)
                ? new Date(trackerWatchedAt).toISOString()
                : media.watched_at;
              if (effectiveWatchedAt !== media.watched_at) {
                logger(`${connLabel}: ${media.title} reported ${media.watched_at}, but Trakt has an earlier watch - using Trakt's date instead.`);
              }
              media.watched_at = effectiveWatchedAt;
              const watchRecord = mediaToWatchRecord(media, "emby");
              watchRecord.watched_at = effectiveWatchedAt;
              watchRecord.sync_action = "watched";
              watchRecord.sync_dispatch_telemetry = [
                `Origin: emby`,
                `Loop-check: Passed`,
                `Dispatch status: pending`,
                `Details: Watch event fetched from Emby library history; queueing sync.`,
              ].join("\n");
              if (item.addedFromFile) keepInPlekt(watchRecord, "emby", connId);

              const insertOutcome = insertRecentWatchIfMissing(media, watchRecord, {
                watchlistConfig: config,
                shouldSkip: ({ existing: currentExisting, playstate: currentPlaystate }) => {
                  if (isAuthoritativeRestoreActive()) return "restore_active";
                  const decision = libraryHistoryDecision({ existing: currentExisting, playstate: currentPlaystate });
                  if (decision !== "import") return decision;
                  const currentRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
                  return currentRestoreAt && new Date(media.watched_at).getTime() <= currentRestoreAt ? "pre_restore" : "";
                },
              });
              if (!insertOutcome.inserted) {
                if (insertOutcome.reason === "restore_active") return syncedCount;
                if (insertOutcome.reason === "pre_restore") logger(`${connLabel}: skipped pre-restore item (played ${media.watched_at}): ${media.title}`);
                else if (insertOutcome.reason === "skip_recent_unwatch") logger(`${connLabel}: ignored stale watched row immediately after unwatch: ${media.title}`);
                continue;
              }
              const result = insertOutcome.result;
              historyChanged = true;
              if (isAuthoritativeRestoreActive()) return syncedCount;
              await upsertPlaystateForMedia(media, "watched", result.record.watched_at, { skipInvalidate: true });
              if (item.addedFromFile) {
                addTimingHistoryRow(timingHistory, media, effectiveWatchedAt);
                syncedCount++;
                report?.found(connId, 1);
                continue;
              }
              await sendImportedWatch(media, { watchRecordId: result.id, sourceLabel: "Emby", config, loopStore });
              addTimingHistoryRow(timingHistory, media, effectiveWatchedAt);
              syncedCount++;
              report?.found(connId, 1);
            }
          } catch (error) {
            logger(`${connLabel}: failed to process watched item ${item?.Name || "unknown"}: ${error.message || String(error)}`);
          }
        }
      } catch (error) {
        logger(`${connLabel} sync recently watched failed: ${error.message}`);
        report?.error(connId, error);
      }
    }
  } finally {
    if (historyChanged) await invalidateHistoryDerivedCaches("syncRecentlyWatchedFromEmby").catch(() => null);
  }
  if (skippedMalformed.length) {
    logger(`Emby: skipped ${skippedMalformed.length} malformed watched item(s) (${summariseTitles(skippedMalformed)}).`);
  }
  return syncedCount;
}

export async function syncRecentlyWatchedFromJellyfin(config, loopStore, logger = console.log, trackerWatchedDateIndex = null, { excludedConnectionIds = [], report = null } = {}) {
  const sourceMismatchRunKey = `jellyfin:${Date.now()}`;
  if (isAuthoritativeRestoreActive()) return 0;
  if (!watchedPlayedSyncEnabled()) {
    logger("Jellyfin watched library sync is disabled.");
    return 0;
  }
  const jellyfinConnections = excludeConnections(providerConnectionsForImport(config, "jellyfin"), excludedConnectionIds);
  if (!jellyfinConnections.length) return 0;

  let syncedCount = 0;
  let historyChanged = false;
  const skippedMalformed = [];
  const importMode = currentWatchImportMode();
  const freshAt = freshStartAt();
  const feeds = await feedStatesForImport();
  const timingHistory = importMode === "episode_timing" ? [...await getCachedHistory().catch(() => [])] : [];
  try {
    const { fetchJellyfinWatchedItems } = await import("./jellyfinClient.js");
    const { normalizeProviderIds } = await import("./parsers.js");
    for (const jellyfinConn of jellyfinConnections) {
      if (isAuthoritativeRestoreActive()) return syncedCount;
      const connId = String(jellyfinConn.connectionId || "").trim();
      const realConnId = isRealConnectionId("jellyfin", connId) ? connId : "";
      const serverId = String(jellyfinConn.serverId || "").trim();
      const connLabel = jellyfinConn.serverName ? `Jellyfin (${jellyfinConn.serverName})` : "Jellyfin";

      try {
        const jellyfinLibraryEnforced = connectionLibraryEnforced(config, jellyfinConn);
        const jellyfinSelection = connectionLibrarySelection(config, jellyfinConn);
        if (jellyfinLibraryEnforced && !jellyfinSelection.hasSelectedLibraries) {
          logger(`${connLabel}: skipped recently watched sync (no monitored libraries selected).`);
          continue;
        }
        const raw = await fetchJellyfinWatchedItems(jellyfinConn, {
          limit: SCHEDULED_RECENT_WATCH_LIMIT,
          ...(jellyfinLibraryEnforced ? { libraryIds: jellyfinSelection.selectedIds } : {}),
        });
        for (const item of withEveryListedEpisode(raw, (_item, reason) => logger(`${connLabel}: ${reason}`))) {
          if (isAuthoritativeRestoreActive()) return syncedCount;
          try {
            // The item a webhook delivery test captured stays out of the scan until the person unmarks it or leaves it marked.
            if (isWebhookTestHeldItem("jellyfin", item.Id)) continue;
            // For episodes, prefer series-level provider IDs (SeriesProviderIds) so that Plex and
            // other targets can match by series GUID rather than failing on episode-level IDs.
            const rawIds = item.Type === "Episode"
              ? { ...(item.ProviderIds || {}), ...(item.SeriesProviderIds || {}) }
              : (item.ProviderIds || {});
            const ids = normalizeProviderIds(rawIds);
            let media = await withSeriesIdentity({
              title: item.Type === "Episode" ? `${item.SeriesName} - S${String(item.ParentIndexNumber ?? "?").padStart(2, "0")}E${String(item.IndexNumber ?? "?").padStart(2, "0")}` : item.Name,
              showTitle: item.Type === "Episode" ? (item.SeriesName || "") : null,
              type: item.Type === "Episode" ? "episode" : "movie",
              season: item.ParentIndexNumber != null ? Number(item.ParentIndexNumber) : null,
              episode: item.IndexNumber != null ? Number(item.IndexNumber) : null,
              ids: {
                imdb: ids.imdb || undefined,
                tmdb: ids.tmdb || undefined,
                tvdb: ids.tvdb || undefined,
              },
              episodeTitle: item.Type === "Episode" ? item.Name : null,
              source: "jellyfin",
              sourceConnectionId: realConnId,
              sourceServerId: serverId,
              seriesItemId: librarySeriesItemId(item, "jellyfin"),
              isValid: true,
            }, config, { connectionId: realConnId, serverId, providerConfig: jellyfinConn });
            if (item.Id) {
              media = attachNativeProviderItemId(media, "jellyfin", String(item.Id), {
                connectionId: realConnId,
                serverId,
              });
            }
            await checkIncomingEpisodeSourceMismatch(media, { runKey: sourceMismatchRunKey }).catch(() => null);
            if (await isRecentOutboundJellyfinNextUpNudge({ ...media, itemId: item.Id }, loopStore, { connectionId: realConnId }).catch(() => false)) {
              logger(`${connLabel}: ignored watched-library echo from a Next Up ordering nudge: ${media.title}`);
              continue;
            }
            const { watchedAt, reason: watchedAtReason } = watchedAtForEmbyLikeItem(item);
            if (beforeFreshStart(watchedAt, freshAt)) continue;
            const manualMark = !watchedAt && watchedAtReason === "marked without playback";
            if (!watchedAt && !manualMark) {
              logger(`${connLabel}: skipped watched item without a reliable played date: ${media.title}`);
              continue;
            }
            // Non-Aired order: translate before any dedupe or playstate lookup.
            if (media.type === "episode") {
              media = await resolveOrderMediaForPolling(media, config, (message) => logger(`${connLabel}: ${message}`));
              if (!media) continue;
            }
            const releaseDate = releaseDateForSourceItem(item, "jellyfin");
            media.runtimeMinutes = runtimeMinutesForSourceItem(item, "jellyfin");
            const dateChoice = resolveWatchImportDate({
              mode: importMode,
              manualMark,
              sourceTimestamp: watchedAt,
              releaseDate,
              fallbackDate: watchedAt,
              media,
              historyRows: timingHistory,
            });
            media.watched_at = dateChoice.previewWatchedAt;
            if (item.Id && !media.itemId) media.itemId = String(item.Id);

            media.watchProvenance = keepOrderProvenance(media.watchProvenance, buildWatchProvenance(
              { source: "jellyfin", event: "library_history", phase: "completed", itemId: item.Id, user: jellyfinConn.userId },
              { ingestPath: "jellyfin_scheduled_library_history", sourceTimestamp: watchedAt, note: `Import policy: ${dateChoice.reason}.` },
            ));
            if (skipMalformedLibraryHistoryItem(media, connLabel, logger, skippedMalformed)) continue;
            if (!scheduledMediaInScope(config, media)) continue;

            const playstate = await getPlaystateForMedia(media).catch(() => null);
            const existing = await findWatchedByAnyMediaKey(media);
            const libraryDecision = libraryHistoryDecision({ requiresReview: dateChoice.requiresReview, existing, playstate });
            if (libraryDecision === "skip_recent_unwatch") {
              logger(`${connLabel}: ignored stale watched row immediately after unwatch: ${media.title}`);
              continue;
            }

            if (libraryDecision === "skip_already_watched") {
              logger(`${connLabel}: ignored library-history date for an item already watched in Plekt:${media.title}`);
              continue;
            }

            if (libraryDecision === "review") {
              const queued = enqueueManualWatchReview(media, {
                releaseDate,
                observedWatchedAt: watchedAt,
                sourceFingerprint: providerWatchFingerprint(item, "jellyfin", "watched_library"),
                reason: watchedAtReason === "marked without playback"
                  ? "Jellyfin reported an API-marked watched flag without playback evidence."
                  : "Jellyfin reported a watched flag without a usable playback timestamp.",
                allowWhenUnwatched: true,
              });
              if (queued.queued) logger(`${connLabel}: queued manual watch review: ${media.title}`);
              continue;
            }

            const undecided = existing ? "" : undecidedPlayedDate(media, { connectionId: connId, watchedAt, feeds });
            if (undecided) {
              logger(`${connLabel}: left a played title alone, ${undecided}: ${media.title}`);
              continue;
            }

            if (!existing) {
              if (isAuthoritativeRestoreActive()) return syncedCount;
              const lastRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
              if (lastRestoreAt && new Date(media.watched_at).getTime() <= lastRestoreAt) {
                logger(`${connLabel}: skipped pre-restore item (played ${media.watched_at}): ${media.title}`);
                continue;
              }
              logger(`${connLabel}: detected new watched item: ${media.title} (${dateChoice.reason} ${media.watched_at})`);
              const trackerWatchedAt = !watchedAt ? null : trackerDateFor(trackerWatchedDateIndex, media, freshAt);
              const effectiveWatchedAt = trackerWatchedAt != null && trackerWatchedAt < Date.parse(media.watched_at)
                ? new Date(trackerWatchedAt).toISOString()
                : media.watched_at;
              if (effectiveWatchedAt !== media.watched_at) {
                logger(`${connLabel}: ${media.title} reported ${media.watched_at}, but Trakt has an earlier watch - using Trakt's date instead.`);
              }
              media.watched_at = effectiveWatchedAt;
              const watchRecord = mediaToWatchRecord(media, "jellyfin");
              watchRecord.watched_at = effectiveWatchedAt;
              watchRecord.sync_action = "watched";
              watchRecord.sync_dispatch_telemetry = [
                `Origin: jellyfin`,
                `Loop-check: Passed`,
                `Dispatch status: pending`,
                `Details: Watch event fetched from Jellyfin library history; queueing sync.`,
              ].join("\n");
              if (item.addedFromFile) keepInPlekt(watchRecord, "jellyfin", connId);

              const insertOutcome = insertRecentWatchIfMissing(media, watchRecord, {
                watchlistConfig: config,
                shouldSkip: ({ existing: currentExisting, playstate: currentPlaystate }) => {
                  if (isAuthoritativeRestoreActive()) return "restore_active";
                  const decision = libraryHistoryDecision({ existing: currentExisting, playstate: currentPlaystate });
                  if (decision !== "import") return decision;
                  const currentRestoreAt = Number(loadWatchBackupRuntime().lastRestoreAt || 0);
                  return currentRestoreAt && new Date(media.watched_at).getTime() <= currentRestoreAt ? "pre_restore" : "";
                },
              });
              if (!insertOutcome.inserted) {
                if (insertOutcome.reason === "restore_active") return syncedCount;
                if (insertOutcome.reason === "pre_restore") logger(`${connLabel}: skipped pre-restore item (played ${media.watched_at}): ${media.title}`);
                else if (insertOutcome.reason === "skip_recent_unwatch") logger(`${connLabel}: ignored stale watched row immediately after unwatch: ${media.title}`);
                continue;
              }
              const result = insertOutcome.result;
              historyChanged = true;
              if (isAuthoritativeRestoreActive()) return syncedCount;
              await upsertPlaystateForMedia(media, "watched", result.record.watched_at, { skipInvalidate: true });
              if (item.addedFromFile) {
                addTimingHistoryRow(timingHistory, media, effectiveWatchedAt);
                syncedCount++;
                report?.found(connId, 1);
                continue;
              }
              await sendImportedWatch(media, { watchRecordId: result.id, sourceLabel: "Jellyfin", config, loopStore });
              addTimingHistoryRow(timingHistory, media, effectiveWatchedAt);
              syncedCount++;
              report?.found(connId, 1);
            }
          } catch (error) {
            logger(`${connLabel}: failed to process watched item ${item?.Name || "unknown"}: ${error.message || String(error)}`);
          }
        }
      } catch (error) {
        logger(`${connLabel} sync recently watched failed: ${error.message}`);
        report?.error(connId, error);
      }
    }
  } finally {
    if (historyChanged) await invalidateHistoryDerivedCaches("syncRecentlyWatchedFromJellyfin").catch(() => null);
  }
  if (skippedMalformed.length) {
    logger(`Jellyfin: skipped ${skippedMalformed.length} malformed watched item(s) (${summariseTitles(skippedMalformed)}).`);
  }
  return syncedCount;
}
