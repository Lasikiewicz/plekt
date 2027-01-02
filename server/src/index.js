import { sendJson, sendApiError, notFound } from "./utils/http.js";
import { isClaimRequired } from "./appConfig.js";
import { handleLogin, handleLogout, handleAuthStatus, handleAuthApiKey, handleAuthWebhookSecret, handleAuthCredentials, handleAuthClaim, handleRevokeAllSessions, requireAdmin, resolveAdminPrincipal, isSameOrigin } from "./utils/auth.js";
import { backfillUnknownShowTitles } from "./utils/dataRepo.js";
import { runScheduledTick, startPlexNotificationListener, stopPlexNotificationListener } from "./scheduler.js";
import { handleBackupExport, handleBackupImport, handleImport, handlePlektBackups, handleWatchBackups } from "./routes/backups.js";
import { handleFixMatchContext } from "./routes/fixMatchContext.js";
import { handleAppearance, handleConfig, handleMediaAppLinks, handleTestConnection, handleTestPlexNotifications } from "./routes/admin.js";
import { handleAddWatchDate, handleClearMissingTelemetry, handleDeleteHistoryRecord, handleDeleteMedia, handleDeleteWatchDate, handleDeleteWatchDates, handleFullSyncWatchstates, handleHistory, handleHistoryAudit, handleMergeShows, handleMovies, handleRematchShow, handleShow, handleShows, handleUpdateWatch, handleUpdateWatchDates, handleWatchDates } from "./routes/media.js";
import { handleActiveSessions, handleCronSync, handleCronSyncServers, handleCronSyncStatus, handleNowPlaying } from "./routes/sessionSync.js";
import { handleForceSync, handleForceSyncPlan, handleForceSyncCancellation, handleMediaForceSync, handleMediaForceSyncStatus, handleServerInitialSync, handleServerInitialSyncCancel, handleServerInitialSyncStatus, handleStopForceSync } from "./routes/forceSync.js";
import { handleManualUnwatch, handleManualWatch } from "./routes/manualWatches.js";
import { handleDuplicateWatchCleanup, handleDuplicateWatchKeep, handleDuplicateWatchScan } from "./routes/repeatWatches.js";
import { handleLostWatches, handleLostWatchRestore } from "./routes/lostWatches.js";
import { handlePlaybackProgressList, handlePlaybackProgressUnwatch, handlePlaybackProgressWatch, handleUpNextRemove, handleUpNextSync, handleUpNextDismissed, handleUpNextRestore } from "./routes/progressSync.js";
import { handleDismissSyncHistory, handleRetryAllSyncActivity, handleRetrySync, handleRetrySyncActivityGroup, handleRetrySyncHistory } from "./routes/syncRetries.js";
import { handleDismissSyncMatch, handleSyncActivity, handleSyncActivityGroup, handleSyncHistory, handleSyncJobs, handleSyncLibraries } from "./routes/syncActivity.js";
import { handleWebhook } from "./routes/sync.js";
import { handleSeasonPosterOptions, handleSeasonPosters } from "./routes/seasonArtwork.js";
import { handleShowSeasonSource, handleShowSeasonSourcePreview, handleShowSeasonSourceTraktPreview, handleShowSeasonSourceTraktReplace } from "./routes/showSeasonSource.js";
import { handleEpisodeOrder, handleEpisodeOrderPreflight } from "./routes/episodeOrder.js";
import { handleLegacyImage } from "./routes/legacyImage.js";
import { handleMediaDetailCore } from "./routes/mediaDetail.js";
import { handleDiscover, handleDiscoverDismiss, handleFanartImages, handleFixMatchSearch, handleMediaSearch, handleOmdbRating, handlePoster, handlePosterBatch, handleRemoteArtwork, handleTmdbCollection, handleTmdbDetails, handleTmdbDetailsBatch, handleTmdbImages, handleTmdbPerson, handleTmdbPoster, handleTmdbProfile, handleTmdbSearch, handleTmdbSeason, handleTvdbImages, handleTvdbSearch, handleUpcoming, handleUpNext, handleUpNextShow, handleYoutubeMeta } from "./routes/metadata.js";
import { handleUpNextReport } from "./routes/upNextReport.js";
import { handleCalendarFeed, handleCalendarFeedSettings } from "./routes/calendarFeed.js";
import { handleAdminFixHistory, handleBackfillStatus, handleBackfillTrakt, handleCacheStats, handleChangelog, handleClearCache, handleDebugPlexMatch, handleDiagnosticLogs, handlePing, handleRefreshTmdbMetadata, handleRefreshTvdbMetadata, handleRematchTvShows, handleSyncHealth, handleSyncMatchReport, handleEpisodeTitleAudit, handleEpisodeTitleBackfill, handleStaleTraktImportAudit, handleStaleTraktImportRepair, handleStalePendingWatchAudit, handleStalePendingWatchRepair, handleSplitIdentityUnwatchAudit, handleSplitIdentityUnwatchRepair, handleLikelyFalseUnwatchAudit, handleLikelyFalseUnwatchRepair } from "./routes/maintenance.js";
import { handlePhantomWatchAudit, handlePhantomWatchKeep, handlePhantomWatchRemove, handlePhantomWatchRemoveAll, handlePhantomWatchRepair } from "./routes/phantomWatches.js";
import { handleWipeDataPreview, handleWipeData } from "./routes/wipeData.js";
import { handleEmbyLikeAuth, handleMediaConnections, handlePlexAuth, handleSiloConnect, handleSiloWritebackConfig } from "./routes/mediaAuth.js";
import { handlePlexShares } from "./routes/plexShares.js";
import { handleLibraryMonitoring } from "./routes/libraryMonitoring.js";
import { handleTrackerAuth, handleTrackerConnections } from "./routes/trackerAuth.js";
import { handleLiveUpdates } from "./routes/liveUpdates.js";
import { handleSyncAttention } from "./routes/syncAttention.js";
import { handleSetupStatus, handleSetupStep, handleSetupImport, handleSetupComplete, handleSetupRestart, handleSetupChecklistDismiss, handleSetupCtaDismiss } from "./routes/onboarding.js";
import { handleInstallCheck } from "./routes/installCheck.js";
import { handleInitialSyncStatus, handleInitialSyncResend, handleInitialSyncMatches, handleInitialSyncNeverWatched, handleInitialSyncDefer, handleInitialSyncHeld, handleInitialSyncLeftOutTitles } from "./routes/initialSync.js";
import { handlePersonalMedia } from "./routes/personal.js";
import { handleRatingSync } from "./routes/ratingSync.js";
import { handleWatchlistSync } from "./routes/watchlistSync.js";
import { handleDroppedTitles } from "./routes/droppedTitles.js";
import { handleManualWatchReview } from "./routes/manualWatchReview.js";
import { handleRewatchMarkWatched, handleRewatchRetry, handleRewatchShow, handleRewatchStart, handleRewatchStop } from "./routes/rewatch.js";
import { handleSyncWizard } from "./routes/syncWizard.js";
import { handlePlaystateAliases } from "./routes/playstateAliases.js";
import { handleSplitEpisodeRepair } from "./routes/splitEpisodeRepair.js";
import { handleIdentityRepair } from "./routes/identityRepair.js";
import { handleWebhookPort } from "./routes/webhookPort.js";
import { handlePluginUpdates, notePluginWebhookRequest } from "./routes/pluginUpdates.js";
import { handleWebhookTest } from "./routes/webhookTest.js";
import { isDemoMode } from "./utils/demoMode.js";
import { handleManagedProfileMoves } from "./routes/managedProfileMoves.js";
import { PAUSED_CODE, PAUSED_MESSAGE, isManagedMovePaused, isRefusedWhilePaused } from "./utils/managedProfilePause.js";
import { handleTautulli } from "./routes/tautulli.js";
import { handleSiloHistory } from "./routes/siloHistory.js";
import { handleNetflixImport } from "./routes/netflixImport.js";
import { handleAnidb } from "./routes/anidb.js";
import { handlePlektRestore, handlePlektRestoreUpload } from "./routes/plektRestore.js";
import { handleUsers, handleUserPassword, handleUserManage } from "./routes/users.js";
import { handleUserSetup, isUserSetupPath } from "./routes/userSetup.js";
import { handleAddMissingWatches } from "./routes/userSendHistory.js";
import { handleImportSummary } from "./routes/importSummary.js";
import { handleImportDateBursts, isImportDateBurstPath } from "./routes/importDateBursts.js";
import { handleStorageCompactDb, handleStorageOptimizeArtwork, handleStorageRecompressBackups, handleStorageStatus, handleUpgradeStatus } from "./routes/storage.js";
import { handleSeerrMediaStatus, handleSeerrRequest, handleSeerrRetry, handleSeerrStatus } from "./routes/seerr.js";
import { handleSeerrRequestOptions, handleSeerrServerChoices, handleSeerrTitleStates } from "./routes/seerrOptions.js";
import { handleSeerrRequestAction, handleSeerrRequests } from "./routes/seerrRequests.js";
import { handleDismissSeason, handleNextSeasons } from "./routes/seerrNextSeasons.js";
import { handleSeerrIssue } from "./routes/seerrIssues.js";
import { handleUserSeerrMatches } from "./routes/userSeerrMatches.js";
import { noteRequestActivity } from "./utils/cacheWarmup.js";
import { handleCompanion } from "./routes/companion.js";
import { handleCompanionReview } from "./routes/companionReview.js";
import { handleCompanionTokens } from "./routes/companionTokens.js";
import { isCompanionRoute } from "./utils/companion/paths.js";
import { waitForHistoryReplacement } from "./utils/watchHistoryRestore.js";

function routePath(req) {
  const path = req.path || new URL(req.originalUrl || req.url, "https://local").pathname;
  return path.replace(/^\/api\/?/, "").replace(/^\/+/, "") || "";
}

// Reachable before a pristine install's administrator account is claimed.
// Everything else returns 403 CLAIM_REQUIRED so an unclaimed instance can't
// be driven through any other API surface.
const CLAIM_GATE_WHITELIST = new Set(["ping", "upgrade-status", "changelog", "login", "logout", "auth/status", "auth-status", "auth/claim"]);

// The hosted demo is an immutable catalogue. Read-only catalogue routes are
// still available, but anything that could expose credentials, create a
// connection, run a sync, export/restore data, or inspect diagnostics is
// rejected before it reaches a normal route handler.
const DEMO_DISABLED_ROUTE_PATTERNS = Object.freeze([
  /^setup(?:\/|$)/i,
  /^(?:users|managed-profile-moves)(?:\/|$)/i,
  /^auth\/(?:apikey|webhook-secret|credentials|claim|sessions\/revoke-all)(?:\/|$)/i,
  /^(?:media-auth|media-connections|tracker-auth|tracker-connections)(?:\/|$)/i,
  /^(?:backup|watch-backups|plembfin-backups)(?:\/|$)/i,
  /^(?:import|delete-media|wipe-data|clear-cache|cache-stats|storage)(?:\/|$)/i,
  /^(?:force-sync|full-sync-watchstates|cron-sync|stop-force-sync)(?:\/|$)/i,
  /^(?:sync-jobs|sync\/|sync-match-report|health\/sync|sync-attention|sync-activity|sync-history|manual-watch-review|retry-sync)(?:\/|$)/i,
  /^(?:test-connection|test-plex-notifications|seerr)(?:\/|$)/i,
  /^(?:tautulli)(?:\/|$)/i,
  /^(?:\/api\/)?silo\/history(?:\/|$)/i,
  /^(?:netflix)(?:\/|$)/i,
  /^companion(?:-tokens|-review)?(?:\/|$)/i,
  /^anidb(?:\/|$)/i,
  /^(?:tmdb-search|tvdb-search|fix-match-search|fix-match-context|media-search|refresh-tmdb-metadata|refresh-tvdb-metadata)(?:\/|$)/i,
  /^(?:remote-artwork|tmdb-poster|tmdb-profile|fanart-images|tvdb-images|tmdb-images|season-poster-options|youtube-meta|omdb-rating)(?:\/|$)/i,
  /^(?:admin-|phantom-watch-|episode-title-|stale-|split-identity-|split-episode-|movie-identity-|likely-false-)/i,
  /^(?:rematch-show|merge-shows|duplicate-watch-|lost-watches|playstate-aliases|show-season-source|episode-order)/i,
  /^(?:diagnostic-logs|debug-plex-match|webhook)$/i,
  /^webhook-port(?:\/|$)/i,
  /^webhook-test(?:\/|$)/i,
]);

const DEMO_MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DEMO_LOGIN_ROUTES = new Set(["login", "logout"]);
// These endpoints use POST only to carry a bounded batch payload. They read
// the bundled catalogue and do not mutate user/demo state, so they must remain
// available in the immutable demo just like their GET equivalents.
const DEMO_READ_ONLY_POST_ROUTES = new Set(["tmdb-details-batch"]);

function demoRouteDisabled(path) {
  return DEMO_DISABLED_ROUTE_PATTERNS.some((pattern) => pattern.test(path));
}

function demoMutationResponse(path, res) {
  const operationId = `demo:simulated:${Date.now()}`;
  return sendJson(res, {
    ok: true,
    demo: true,
    simulated: true,
    status: "simulated",
    message: "Demo mode: this action was simulated and was not saved.",
    operationId,
    path,
    inserted: 0,
    skipped: 0,
    rejected: [],
    succeeded: 0,
    failed: 0,
    queued: 0,
    propagated: 0,
    syncQueued: 0,
    items: 0,
    synced: 0,
    imported: 0,
    results: [],
    records: [],
    targetStates: [],
    providerDismissals: [],
  }, 200, { "Cache-Control": "no-store" });
}

async function dispatch(req, res) {
  try {
    const path = routePath(req);
    // The Companion extension posts from its own origin. Those three routes need a bearer token and ignore
    // cookies, so there is no session for another site to misuse.
    const companionRoute = isCompanionRoute(path);
    if (!companionRoute && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !isSameOrigin(req)) {
      return sendJson(res, { error: "Cross-site request rejected", code: "ORIGIN_REJECTED", retryable: false }, 403);
    }
    // Health checks poll constantly and cost nothing; only real requests hold off the warm-up.
    if (path !== "ping") noteRequestActivity();
    if (isDemoMode()) {
      if (demoRouteDisabled(path)) {
        return sendJson(res, {
          error: "This action is disabled in the public demo",
          code: "DEMO_DISABLED",
          retryable: false,
        }, 403, { "Cache-Control": "no-store" });
      }
      if (DEMO_MUTATION_METHODS.has(String(req.method || "").toUpperCase())
        && !DEMO_LOGIN_ROUTES.has(path)
        && !DEMO_READ_ONLY_POST_ROUTES.has(path)) {
        if (!(await requireAdmin(req, res))) return;
        return demoMutationResponse(path, res);
      }
    }
    if (isClaimRequired() && !CLAIM_GATE_WHITELIST.has(path)) {
      return sendJson(res, { error: "This instance has not been claimed yet", code: "CLAIM_REQUIRED", retryable: false }, 403);
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) await waitForHistoryReplacement();
    if (companionRoute) return handleCompanion(req, res, path);
    if (isRefusedWhilePaused(path, req.method) && isManagedMovePaused() && resolveAdminPrincipal(req)) {
      return sendJson(res, { error: PAUSED_MESSAGE, code: PAUSED_CODE, retryable: false }, 409, { "Cache-Control": "no-store" });
    }
    if (path === "ping") return handlePing(req, res);
    if (path === "live-updates") return handleLiveUpdates(req, res);
    if (path === "changelog") return handleChangelog(req, res);
    if (path === "diagnostic-logs") return handleDiagnosticLogs(req, res);
    if (path === "debug-plex-match") return handleDebugPlexMatch(req, res);
    if (path === "login") return handleLogin(req, res);
    if (path === "logout") return handleLogout(req, res);
    if (path === "auth/status" || path === "auth-status") return handleAuthStatus(req, res);
    if (path === "auth/claim") return handleAuthClaim(req, res);
    if (path === "users") return handleUsers(req, res);
    if (path === "users/seerr") return handleUserSeerrMatches(req, res);
    if (path === "users/password") return handleUserPassword(req, res);
    if (path === "managed-profile-moves/profiles") return handleManagedProfileMoves(req, res, "profiles");
    if (path === "managed-profile-moves/status") return handleManagedProfileMoves(req, res, "status");
    if (path === "managed-profile-moves/results") return handleManagedProfileMoves(req, res, "results");
    if (/^managed-profile-moves\/(?:read|preview|send-preview|start|continue|finish|cancel|sign-in(?:\/(?:check|confirm|forget))?)$/.test(path)) return handleManagedProfileMoves(req, res, path.slice(path.indexOf("/") + 1));
    if (path === "users/manage") return handleUserManage(req, res);
    if (isUserSetupPath(path)) return handleUserSetup(req, res, path);
    if (path === "dashboard/import-summary" || path === "dashboard/import-summary/dismiss") return handleImportSummary(req, res, path);
    if (isImportDateBurstPath(path)) return handleImportDateBursts(req, res, path);
    if (path === "setup/status") return handleSetupStatus(req, res);
    if (path === "setup/initial-sync") return handleInitialSyncStatus(req, res);
    if (path === "setup/initial-sync/resend") return handleInitialSyncResend(req, res);
    if (path === "setup/initial-sync/matches") return handleInitialSyncMatches(req, res);
    if (path === "setup/initial-sync/never-watched") return handleInitialSyncNeverWatched(req, res);
    if (path === "setup/initial-sync/defer") return handleInitialSyncDefer(req, res);
    if (path === "setup/initial-sync/held") return handleInitialSyncHeld(req, res);
    if (path === "setup/initial-sync/left-out") return handleInitialSyncLeftOutTitles(req, res);
    if (path === "setup/step") return handleSetupStep(req, res);
    if (path === "setup/import") return handleSetupImport(req, res);
    if (path === "setup/complete") return handleSetupComplete(req, res);
    if (path === "setup/restart") return handleSetupRestart(req, res);
    if (path === "setup/checklist/dismiss") return handleSetupChecklistDismiss(req, res);
    if (path === "setup/cta-dismiss") return handleSetupCtaDismiss(req, res);
    if (path === "install-check") return handleInstallCheck(req, res);
    if (path === "auth/apikey") return handleAuthApiKey(req, res);
    if (path === "auth/webhook-secret") return handleAuthWebhookSecret(req, res);
    if (path === "auth/sessions/revoke-all") return handleRevokeAllSessions(req, res);
    if (path === "auth/credentials") return handleAuthCredentials(req, res);
    if (path === "companion-tokens" || /^companion-tokens\/[a-f\d-]+$/i.test(path)) return handleCompanionTokens(req, res, path);
    if (path === "companion-review" || /^companion-review\/(?:show|approve|dismiss|match)$/i.test(path)) return handleCompanionReview(req, res, path);
    if (path === "media-auth/plex/shares" || path === "media-auth/plex/shares/connect") return handlePlexShares(req, res, path);
    if (path === "media-auth/plex/start" || /^media-auth\/plex\/[a-f\d-]+(?:\/(?:status|server))?$/i.test(path)) return handlePlexAuth(req, res, path);
    if (path === "media-auth/emby/login" || path === "media-auth/jellyfin/login" || path === "media-auth/jellyfin/quick-connect/start" || /^media-auth\/jellyfin\/quick-connect\/[a-f\d-]+\/status$/i.test(path)) return handleEmbyLikeAuth(req, res, path);
    if (path === "media-auth/silo/connect") return handleSiloConnect(req, res);
    if (path === "media-auth/silo/writeback") return handleSiloWritebackConfig(req, res);
    if (path === "media-connections" || /^media-connections\/[^/]+$/i.test(path)) return handleMediaConnections(req, res, path);
    if (/^tracker-auth\/[a-z0-9_-]+\/(?:start|pending|[a-f\d-]+\/(?:status|cancel))$/i.test(path)) return handleTrackerAuth(req, res, path);
    if (path === "tracker-connections" || /^tracker-connections\/[a-z0-9_-]+(?:\/full-sync(?:\/compare)?)?$/i.test(path)) return handleTrackerConnections(req, res, path);
    if (path === "config") return handleConfig(req, res);
    if (path === "anidb" || path.startsWith("anidb/")) return handleAnidb(req, res, path);
    if (path === "tautulli/status") return handleTautulli(req, res, "status");
    if (path === "tautulli/users") return handleTautulli(req, res, "users");
    if (path === "tautulli/test") return handleTautulli(req, res, "test");
    if (path === "tautulli/backup") return handleTautulli(req, res, "backup");
    if (path === "tautulli/import/preview/start") return handleTautulli(req, res, "preview-start");
    if (path === "tautulli/import/preview/status") return handleTautulli(req, res, "preview-status");
    if (path === "tautulli/import/preview") return handleTautulli(req, res, "preview");
    if (path === "tautulli/import") return handleTautulli(req, res, "import");
    if (path.startsWith("silo/history/")) return handleSiloHistory(req, res, path.slice("silo/history/".length));
    if (path === "netflix/import/preview/start") return handleNetflixImport(req, res, "preview-start");
    if (path === "netflix/import/preview/status") return handleNetflixImport(req, res, "preview-status");
    if (path === "netflix/import/preview/review") return handleNetflixImport(req, res, "preview-review");
    if (path === "netflix/import") return handleNetflixImport(req, res, "import");
    if (path === "appearance") return handleAppearance(req, res);
    if (path === "history") return handleHistory(req, res);
    if (path === "history-audit") return handleHistoryAudit(req, res);
    if (path === "delete-history-record") return handleDeleteHistoryRecord(req, res);
    if (path === "sync-jobs") return handleSyncJobs(req, res);
    if (path === "sync/libraries") return handleSyncLibraries(req, res);
    if (path === "library-monitoring" || /^library-monitoring\/[^/]+(?:\/libraries)?$/i.test(path)) return handleLibraryMonitoring(req, res, path);
    if (path === "sync-match-report") return handleSyncMatchReport(req, res);
    if (path === "sync-match-report/dismiss") return handleDismissSyncMatch(req, res);
    if (path === "health/sync") return handleSyncHealth(req, res);
    if (path === "sync-attention") return handleSyncAttention(req, res);
    if (path === "sync-activity") return handleSyncActivity(req, res);
    if (path === "sync-activity/group") return handleSyncActivityGroup(req, res);
    if (path === "sync-history") return handleSyncHistory(req, res);
    if (path === "sync-history/retry") return handleRetrySyncHistory(req, res);
    if (path === "sync-history/dismiss") return handleDismissSyncHistory(req, res);
    if (path === "sync-history/retry-group") return handleRetrySyncActivityGroup(req, res);
    if (path === "sync-history/retry-all") return handleRetryAllSyncActivity(req, res);
    if (path === "clear-missing-telemetry") return handleClearMissingTelemetry(req, res);
    if (path === "movies") return handleMovies(req, res);
    if (path === "delete-media") return handleDeleteMedia(req, res);
    if (path === "shows") return handleShows(req, res);
    if (path === "show") return handleShow(req, res);
    if (path === "upcoming") return handleUpcoming(req, res);
    if (path === "calendar-feed/settings") return handleCalendarFeedSettings(req, res);
    if (path === "calendar-feed.ics") return handleCalendarFeed(req, res);
    if (path === "up-next") return handleUpNext(req, res);
    if (path === "up-next/report") return handleUpNextReport(req, res);
    if (path === "up-next/show") return handleUpNextShow(req, res);
    if (path === "up-next/remove") return handleUpNextRemove(req, res);
    if (path === "up-next/sync") return handleUpNextSync(req, res);
    if (path === "up-next/dismissed") return handleUpNextDismissed(req, res);
    if (path === "up-next/restore") return handleUpNextRestore(req, res);
    if (path === "dropped-titles") return handleDroppedTitles(req, res);
    if (path === "full-sync-watchstates") return handleFullSyncWatchstates(req, res);
    if (path === "import") return handleImport(req, res);
    if (path === "backup/export") return handleBackupExport(req, res);
    if (path === "backup/import") return handleBackupImport(req, res);
    if (path === "watch-backups") return handleWatchBackups(req, res);
    if (path === "plembfin-backups") return handlePlektBackups(req, res);
    if (path === "plembfin-backups/restore") return handlePlektRestore(req, res);
    if (path === "plembfin-backups/upload") return handlePlektRestoreUpload(req, res);
    if (path === "manual-watch") return handleManualWatch(req, res);
    if (path === "manual-unwatch") return handleManualUnwatch(req, res);
    if (path === "manual-watch-review" || path.startsWith("manual-watch-review/")) return handleManualWatchReview(req, res, path);
    if (path.startsWith("sync-wizard/")) return handleSyncWizard(req, res, path);
    if (path === "playstate-aliases" || path.startsWith("playstate-aliases/")) return handlePlaystateAliases(req, res, path);
    if (path === "split-episode-audit" || path === "split-episode-repair" || path === "split-episode-undo") return handleSplitEpisodeRepair(req, res, path);
    if (path === "movie-identity-repair" || path.startsWith("movie-identity-repair/")) return handleIdentityRepair(req, res, path);
    if (path === "webhook-port/status") return handleWebhookPort(req, res, path);
    if (path === "plugin-updates" || path.startsWith("plugin-updates/")) return handlePluginUpdates(req, res, path);
    if (path.startsWith("webhook-test/")) return handleWebhookTest(req, res, path);
    if (path === "playback-progress") return handlePlaybackProgressList(req, res);
    if (path === "playback-progress/watch") return handlePlaybackProgressWatch(req, res);
    if (path === "playback-progress/unwatch") return handlePlaybackProgressUnwatch(req, res);
    if (path === "retry-sync") return handleRetrySync(req, res);
    if (path === "update-watch") return handleUpdateWatch(req, res);
    if (path === "watch-dates") return handleWatchDates(req, res);
    if (path === "add-watch-date") return handleAddWatchDate(req, res);
    if (path === "delete-watch-date") return handleDeleteWatchDate(req, res);
    if (path === "delete-watch-dates") return handleDeleteWatchDates(req, res);
    if (path === "duplicate-watch-scan") return handleDuplicateWatchScan(req, res);
    if (path === "duplicate-watch-cleanup") return handleDuplicateWatchCleanup(req, res);
    if (path === "duplicate-watch-keep") return handleDuplicateWatchKeep(req, res);
    if (path === "lost-watches") return handleLostWatches(req, res);
    if (path === "lost-watches/restore") return handleLostWatchRestore(req, res);
    if (path === "update-watch-dates") return handleUpdateWatchDates(req, res);
    if (path === "rematch-show") return handleRematchShow(req, res);
    if (path === "merge-shows") return handleMergeShows(req, res);
    if (path === "show-season-source/preview") return handleShowSeasonSourcePreview(req, res);
    if (path === "legacy-image") return handleLegacyImage(req, res);
    if (path === "episode-order") return handleEpisodeOrder(req, res);
    if (path === "episode-order/preflight") return handleEpisodeOrderPreflight(req, res);
    if (path === "show-season-source") return handleShowSeasonSource(req, res);
    if (path === "show-season-source/trakt-preview") return handleShowSeasonSourceTraktPreview(req, res);
    if (path === "show-season-source/trakt-replace") return handleShowSeasonSourceTraktReplace(req, res);
    if (path === "rewatch/show") return handleRewatchShow(req, res);
    if (path === "rewatch/start") return handleRewatchStart(req, res);
    if (path === "rewatch/stop") return handleRewatchStop(req, res);
    if (path === "rewatch/retry") return handleRewatchRetry(req, res);
    if (path === "rewatch/mark-watched") return handleRewatchMarkWatched(req, res);
    if (path === "now-playing") return handleNowPlaying(req, res);
    if (path === "active-sessions") return handleActiveSessions(req, res);
    if (path === "cron-sync") return handleCronSync(req, res);
    if (path === "cron-sync/servers") return handleCronSyncServers(req, res);
    if (path === "cron-sync/status") return handleCronSyncStatus(req, res);
    if (path === "force-sync/media/cancel") return handleForceSyncCancellation(req, res);
    if (path === "server-initial-sync/cancel") return handleServerInitialSyncCancel(req, res);
    if (path === "server-initial-sync/status") return handleServerInitialSyncStatus(req, res);
    if (path === "server-initial-sync") return handleServerInitialSync(req, res);
    if (path === "add-missing-watches") return handleAddMissingWatches(req, res);
    if (path === "force-sync/media/status") return handleMediaForceSyncStatus(req, res);
    if (path === "force-sync/media") return handleMediaForceSync(req, res);
    if (path === "force-sync") return handleForceSync(req, res);
    if (path === "force-sync/plan" || path.startsWith("force-sync/plan/")) return handleForceSyncPlan(req, res);
    if (path === "stop-force-sync") return handleStopForceSync(req, res);
    if (path === "phantom-watch-audit") return handlePhantomWatchAudit(req, res);
    if (path === "phantom-watch-repair") return handlePhantomWatchRepair(req, res);
    if (path === "phantom-watch-remove") return handlePhantomWatchRemove(req, res);
    if (path === "phantom-watch-remove-all") return handlePhantomWatchRemoveAll(req, res);
    if (path === "phantom-watch-keep") return handlePhantomWatchKeep(req, res);
    if (path === "episode-title-audit") return handleEpisodeTitleAudit(req, res);
    if (path === "episode-title-backfill") return handleEpisodeTitleBackfill(req, res);
    if (path === "stale-trakt-import-audit") return handleStaleTraktImportAudit(req, res);
    if (path === "stale-trakt-import-repair") return handleStaleTraktImportRepair(req, res);
    if (path === "stale-pending-watch-audit") return handleStalePendingWatchAudit(req, res);
    if (path === "stale-pending-watch-repair") return handleStalePendingWatchRepair(req, res);
    if (path === "split-identity-unwatch-audit") return handleSplitIdentityUnwatchAudit(req, res);
    if (path === "split-identity-unwatch-repair") return handleSplitIdentityUnwatchRepair(req, res);
    if (path === "likely-false-unwatch-audit") return handleLikelyFalseUnwatchAudit(req, res);
    if (path === "likely-false-unwatch-repair") return handleLikelyFalseUnwatchRepair(req, res);
    if (path === "tmdb-details") return handleTmdbDetails(req, res);
    if (path === "media-detail-core") return handleMediaDetailCore(req, res);
    if (path === "tmdb-details-batch") return handleTmdbDetailsBatch(req, res);
    if (path === "poster-batch") return handlePosterBatch(req, res);
    if (path === "refresh-tmdb-metadata") return handleRefreshTmdbMetadata(req, res);
    if (path === "refresh-tvdb-metadata") return handleRefreshTvdbMetadata(req, res);
    if (path === "rematch-tv-shows") return handleRematchTvShows(req, res);
    if (path === "media-details") return handleTmdbDetails(req, res);
    if (path === "tmdb-search") return handleTmdbSearch(req, res);
    if (path === "tvdb-search") return handleTvdbSearch(req, res);
    if (path === "fix-match-search") return handleFixMatchSearch(req, res);
    if (path === "fix-match-context") return handleFixMatchContext(req, res);
    if (path === "media-search") return handleMediaSearch(req, res);
    if (path === "tmdb-collection") return handleTmdbCollection(req, res);
    if (path === "discover/dismiss") return handleDiscoverDismiss(req, res);
    if (path === "discover") return handleDiscover(req, res);
    if (path === "personal-media") return handlePersonalMedia(req, res);
    if (["rating-sync/status", "rating-sync/run", "rating-sync/push", "rating-sync/retry", "rating-sync"].includes(path)) return handleRatingSync(req, res);
    if (["watchlist-sync/status", "watchlist-sync/preview", "watchlist-sync/run", "watchlist-sync/activity"].includes(path)) return handleWatchlistSync(req, res);
    if (path === "tmdb-season") return handleTmdbSeason(req, res);
    if (path === "tmdb-images") return handleTmdbImages(req, res);
    if (path === "tvdb-images") return handleTvdbImages(req, res);
    if (path === "fanart-images") return handleFanartImages(req, res);
    if (path === "season-posters") return handleSeasonPosters(req, res);
    if (path === "season-poster-options") return handleSeasonPosterOptions(req, res);
    if (path === "tmdb-person") return handleTmdbPerson(req, res);
    if (path === "youtube-meta") return handleYoutubeMeta(req, res);
    if (path === "omdb-rating") return handleOmdbRating(req, res);
    if (path === "webhook") return handleWebhook(req, res).then((result) => { if (res.statusCode < 400) notePluginWebhookRequest(req); return result; });
    if (path === "test-connection") return handleTestConnection(req, res);
    if (path === "test-plex-notifications") return handleTestPlexNotifications(req, res);
    if (path === "seerr/status") return handleSeerrStatus(req, res);
    if (path === "seerr/media-status") return handleSeerrMediaStatus(req, res);
    if (path === "seerr/request") return handleSeerrRequest(req, res);
    if (path === "seerr/retry") return handleSeerrRetry(req, res);
    if (path === "seerr/request-options") return handleSeerrRequestOptions(req, res);
    if (path === "seerr/server-choices") return handleSeerrServerChoices(req, res);
    if (path === "seerr/title-states") return handleSeerrTitleStates(req, res);
    if (path === "seerr/next-seasons") return handleNextSeasons(req, res);
    if (path === "seerr/dismiss-season") return handleDismissSeason(req, res);
    if (path === "seerr/issue") return handleSeerrIssue(req, res);
    if (path === "seerr/requests") return handleSeerrRequests(req, res);
    if (path === "seerr/request-action") return handleSeerrRequestAction(req, res);
    if (path === "media-app-links") return handleMediaAppLinks(req, res);
    if (path === "tmdb-poster") return handleTmdbPoster(req, res);
    if (path === "tmdb-profile") return handleTmdbProfile(req, res);
    if (path === "remote-artwork") return handleRemoteArtwork(req, res);
    if (path === "poster") return handlePoster(req, res);
    if (path === "upgrade-status") return handleUpgradeStatus(req, res);
    if (path === "storage/status") return handleStorageStatus(req, res);
    if (path === "storage/compact-db") return handleStorageCompactDb(req, res);
    if (path === "storage/optimize-artwork") return handleStorageOptimizeArtwork(req, res);
    if (path === "storage/recompress-backups") return handleStorageRecompressBackups(req, res);
    if (path === "cache-stats") return handleCacheStats(req, res);
    if (path === "clear-cache") return handleClearCache(req, res);
    if (path === "wipe-data/preview") return handleWipeDataPreview(req, res);
    if (path === "wipe-data") return handleWipeData(req, res);
    if (path === "admin-backfill-status") return handleBackfillStatus(req, res);
    if (path === "admin-backfill-trakt") return handleBackfillTrakt(req, res);
    if (path === "admin-fix-history") return handleAdminFixHistory(req, res);
    return notFound(res);
  } catch (error) {
    console.error("API route failed", error);
    const status = Number(error?.status);
    if (Number.isInteger(status) && status >= 400 && (status < 500 || error?.expose)) {
      return sendApiError(res, error, { error: error.message || "Request failed" }, status);
    }
    return sendApiError(res, error, { error: "API route failed" }, 500);
  }
}

export { dispatch, runScheduledTick, startPlexNotificationListener, stopPlexNotificationListener, backfillUnknownShowTitles };
