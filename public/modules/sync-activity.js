import { initEpisodeOrder } from "./episode-order.js?v=2.6.0.4.3";
import { buildAuthHeaders } from "./auth.js?v=2.6.0.4.3";
import { state, elements } from "./state.js?v=2.6.0.4.3";
import { escapeAttribute, escapeHtml, formatDate, movieHref, movieTmdbHref, platformIconMarkup, showTitleFrom, slug, tvShowTmdbHref, tvShowTvdbHref } from "./utils.js?v=2.6.0.4.3";
import { formatServerLabel, formatServerTooltip, normalizeTargetDispatchStates } from "./server-disambiguation.js?v=2.6.0.4.3";
import { applyCurrentSyncTargetLink, currentSyncDisplayState, normalizeSyncProgress } from "./status-indicators.js?v=2.6.0.4.3";
import { INITIAL_SYNC_RESULTS_PATH, loadInitialSyncSummary } from "./initial-sync.js?v=2.6.0.4.3";
import { beginButtonBusy, formatCount, plainActionLabel, plainProviderLabel } from "./sync-activity-copy.js?v=2.6.0.4.3";
import {
  attentionIssueMarkup,
  bindTrackerReviewEvents,
  groupActivityWork,
  groupAttentionIssues,
  handleSimklEpisodeOrderReviewClick,
  isTraktEpisodeNotFound,
  renderBackgroundStrip,
  renderNeedsAttention,
  renderSyncAttentionItem,
} from "./sync-activity-issues.js?v=2.6.0.4.3";
import {
  attentionItems,
  attentionToneForItem,
  clearClientAttention,
  clearClientAttentionForRoute,
  clientAttentionItems,
  configureAttentionHooks,
  handleAttentionActionClick,
  isAutoCheckTrackerItem,
  loadSyncAttention,
  postJson,
  recordClientAttention,
  retryClientAttention,
  retrySyncAttentionItem,
  retrySyncAttentionShow,
  serverAttentionCount,
  setSyncAttentionSummary,
  skipSyncAttention,
  skipSyncAttentionItem,
  skipSyncAttentionShow,
} from "./sync-activity-attention.js?v=2.6.0.4.3";
import {
  activityGroupRowMarkup,
  bulkRetrySnapshotKey,
  clearGroupEventCache,
  clearHistoryCaches,
  compareSyncActivityGroups,
  configureHistoryHooks,
  downloadSyncActivityLog,
  fetchAllRetryableSyncActivityIds,
  getBulkRetryProgress,
  getGroupCachedEvents,
  isAwaitingBulkRetry,
  isAwaitingBulkRetryGroup,
  loadActivityGroupPage,
  loadOlderSyncActivityGroup,
  paginationItems,
  patchActivityRows,
  renderSyncActivityPagination,
  resetBulkRetryState,
  resumeRetryAllSyncActivityIfRunning,
  setSyncActivityGroupView,
  startRetryAllSyncActivity,
  targetResultsMarkup,
  toggleSyncActivityRowLog,
  buildSyncActivityLog as formatSyncActivityLog,
} from "./sync-activity-history.js?v=2.6.0.4.3";

export {
  attentionIssueMarkup,
  clearClientAttention,
  clearClientAttentionForRoute,
  compareSyncActivityGroups,
  downloadSyncActivityLog,
  fetchAllRetryableSyncActivityIds,
  groupAttentionIssues,
  loadOlderSyncActivityGroup,
  loadSyncAttention,
  paginationItems,
  recordClientAttention,
  resumeRetryAllSyncActivityIfRunning,
  retryClientAttention,
  retrySyncAttentionItem,
  retrySyncAttentionShow,
  setSyncActivityGroupView,
  setSyncAttentionSummary,
  skipSyncAttention,
  skipSyncAttentionItem,
  skipSyncAttentionShow,
  startRetryAllSyncActivity,
  toggleSyncActivityRowLog,
};

const REFRESH_MS = 15000;
const SEARCH_DEBOUNCE_MS = 180;
const ACTIVITY_PAGE_SIZE = 25;
const DEFAULT_PAGINATION = { page: 1, limit: ACTIVITY_PAGE_SIZE, total: 0, totalPages: 1, from: 0, to: 0, hasPrevious: false, hasNext: false };

const PLATFORMS = {
  plex: { name: "Plex", icon: "/icons/plex.svg?v=2.6.0.4.3" },
  emby: { name: "Emby", icon: "/icons/emby.svg?v=2.6.0.4.3" },
  jellyfin: { name: "Jellyfin", icon: "/icons/jellyfin.svg?v=2.6.0.4.3" },
  trakt: { name: "Trakt", icon: "/icons/trakt.svg?v=2.6.0.4.3" },
  simkl: { name: "Simkl", icon: "/icons/simkl.svg?v=2.6.0.4.3" },
  silo: { name: "Silo", icon: "/icons/silo.svg?v=2.6.0.4.3" },
  plembfin: { name: "Plekt", icon: "" },
};

let refreshTimer = null;
let visibilityRefreshHandler = null;
let searchTimer = null;
let activityChangeRefreshTimer = null;
let loadRequestToken = 0;
let workEntries = null;
let currentWork = null;
let workError = false;
let pausedProgressSnapshot = null;
let syncActivityActionStatus = null;
let syncActivityActionStatusTimer = null;
let lastActivityRowsKey = "";
let lastActivitySummaryKey = "";
let lastAttentionKey = "";
let lastBackgroundKey = "";
let lastTraktProgressKey = "";
let eventCallbacks = {};
const retryingActivityIds = new Set();
const activityFeedback = new Map();
const activityNotes = new Map();
const groupRetryProgress = new Map();
const boundTargets = new WeakSet();

export function activityPlatform(value) {
  const key = String(value || "").trim().toLowerCase();
  if (key.includes("trakt")) return { key: "trakt", ...PLATFORMS.trakt };
  if (key.includes("simkl")) return { key: "simkl", ...PLATFORMS.simkl };
  if (key.startsWith("emby")) return { key: "emby", ...PLATFORMS.emby };
  if (key.startsWith("jellyfin")) return { key: "jellyfin", ...PLATFORMS.jellyfin };
  if (key.startsWith("silo")) return { key: "silo", ...PLATFORMS.silo };
  if (key.startsWith("plex")) return { key: "plex", ...PLATFORMS.plex };
  if (key.startsWith("manual") || key.startsWith("force_sync") || key.startsWith("plembfin")) {
    return { key: "plembfin", ...PLATFORMS.plembfin };
  }
  return { key: "unknown", name: key ? key.charAt(0).toUpperCase() + key.slice(1) : "Unknown", icon: "" };
}

function platformIcon(platform, className = "sync-activity-icon") {
  if (platform.key === "plembfin") return platformIconMarkup("plembfin", className, "sync-activity-icon-set");
  if (!platform.icon) return "";
  return `<img class="${className}" src="${escapeAttribute(platform.icon)}" alt="${escapeAttribute(platform.name)}" loading="eager" decoding="async" />`;
}

function renderSnapshot(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

function invalidateFeedCaches() {
  clearHistoryCaches();
  lastActivityRowsKey = "";
  lastAttentionKey = "";
  lastBackgroundKey = "";
}

function feedbackHtml(id) {
  const feedback = activityFeedback.get(String(id || ""));
  return feedback ? `<div class="sync-activity-row-feedback sync-activity-row-feedback--${escapeAttribute(feedback.tone || "muted")}" role="status">${escapeHtml(feedback.text)}</div>` : "";
}

function appendActivityNote(id, text) {
  const key = String(id || "");
  if (!key || !text) return;
  const list = activityNotes.get(key) || [];
  list.push({ timestamp: Date.now(), text });
  activityNotes.set(key, list.slice(-10));
}

export function setSyncActivityActionStatus(text, tone = "muted", { duration = 0 } = {}) {
  if (syncActivityActionStatusTimer) window.clearTimeout(syncActivityActionStatusTimer);
  syncActivityActionStatusTimer = null;
  const message = String(text || "").trim();
  syncActivityActionStatus = message ? { text: message, tone: String(tone || "muted").trim().toLowerCase() || "muted" } : null;
  renderSyncActivityStatus();
  if (syncActivityActionStatus && Number(duration) > 0) {
    syncActivityActionStatusTimer = window.setTimeout(() => {
      syncActivityActionStatus = null;
      syncActivityActionStatusTimer = null;
      renderSyncActivityStatus();
    }, Number(duration));
  }
}

function activitySourceInfo(entry = {}) {
  const platform = activityPlatform(entry.source);
  const ref = {
    provider: entry.source || "",
    connectionId: entry.source_connection_id || entry.sourceConnectionId || entry.rawPayloadDebug?.originConnectionId || "",
    serverId: entry.source_server_id || entry.sourceServerId || entry.rawPayloadDebug?.originServerId || "",
    serverName: entry.source_server_name || entry.sourceServerName || "",
  };
  return { ...platform, name: formatServerLabel(state.savedConfig, ref) || platform.name, tooltip: formatServerTooltip(state.savedConfig, ref) || platform.name };
}

function activityTargetStates(entry = {}) {
  return normalizeTargetDispatchStates(state.savedConfig, entry);
}

export function targetResults(entry = {}, options = {}) {
  return targetResultsMarkup(entry, activityTargetStates(entry), { activityPlatform, platformIcon, ...options });
}

function routeTargetNames(entry = {}) {
  return [...new Set(activityTargetStates(entry).map((t) => t.displayLabel || activityPlatform(t.provider).name).filter(Boolean))];
}

export function mediaHrefFor(entry = {}) {
  const isMovie = String(entry.mediaType || "").toLowerCase() === "movie";
  const ids = entry.rawPayloadDebug?.ids || {};
  const tmdbId = ids.tmdb ? String(ids.tmdb) : "";
  const tvdbId = ids.tvdb ? String(ids.tvdb) : "";
  const rawTitle = entry.title || "";
  if (isMovie) {
    const known = (state.history || []).find((r) => String(r.media_type || r.type || "").toLowerCase() === "movie" && slug(r.title) === slug(rawTitle))
      || (state.moviesRaw || []).find((m) => slug(m.title) === slug(rawTitle));
    return known ? movieHref(known) : tmdbId ? movieTmdbHref(tmdbId, rawTitle) : `/search?q=${encodeURIComponent(rawTitle)}`;
  }
  const showTitle = showTitleFrom(rawTitle);
  const knownShow = (state.showsRaw || []).find((s) => (tmdbId && String(s.tmdb_id || "") === tmdbId) || (tvdbId && String(s.tvdb_id || "") === tvdbId))
    || ((!tmdbId && !tvdbId) ? (state.showsRaw || []).find((s) => slug(s.title) === slug(showTitle)) : null);
  if (knownShow?.tmdb_id) return tvShowTmdbHref(knownShow.tmdb_id, knownShow.title);
  if (knownShow?.tvdb_id) return tvShowTvdbHref(knownShow.tvdb_id, knownShow.title);
  if (knownShow) return `/tvshow/${slug(knownShow.title)}`;
  return tmdbId ? tvShowTmdbHref(tmdbId, showTitle) : tvdbId ? tvShowTvdbHref(tvdbId, showTitle) : `/search?q=${encodeURIComponent(showTitle)}`;
}

export function hasRetryableActivityTarget(entry = {}) {
  return entry.action !== "progress" && entry.action !== "mapping" && activityTargetStates(entry).some((t) => t.retryable);
}

export function isFailedSyncActivityEntry(entry = {}) {
  const status = String(entry.status || "").toLowerCase();
  return ["error", "failed"].includes(status) || (status === "partial" && activityTargetStates(entry).some((t) => t.retryable));
}

export function isRetryableActivity(entry = {}) {
  return entry.action !== "progress" && entry.isLatestForItem !== false && isFailedSyncActivityEntry(entry) && hasRetryableActivityTarget(entry);
}

export function isTraktNotFoundMatchIssue(entry = {}) {
  return isTraktEpisodeNotFound(entry);
}

function activityTvdbId(entry = {}) {
  const ids = entry?.rawPayloadDebug?.ids || entry?.rawPayloadDebug?.media?.ids || {};
  return String(ids.tvdb || ids.tvdb_id || "").trim();
}

function activityCoordinate(entry = {}, field = "season") {
  const debug = entry?.rawPayloadDebug || {};
  const value = debug[field] ?? debug.media?.[field] ?? entry[field];
  const number = Number(value);
  return Number.isInteger(number) && number >= (field === "episode" ? 1 : 0) ? String(number) : "";
}

function syncActivityEntryActionMarkup(entry = {}, groupKey = "") {
  const awaitingRetry = isAwaitingBulkRetry(entry);
  const id = entry.id != null ? String(entry.id) : "";
  const isEpisode = String(entry.mediaType || "").toLowerCase() === "episode";
  const showTitle = isEpisode ? showTitleFrom(entry.title || "") : "";
  const groupRetrying = groupRetryProgress.has(String(groupKey || entry.activityGroupKey || ""));
  const matchIssue = isTraktNotFoundMatchIssue(entry);
  const busy = retryingActivityIds.has(id);
  const canDismiss = Boolean(id && !id.startsWith("queued:") && entry.isLatestForItem !== false && isFailedSyncActivityEntry(entry));
  const actions = [];
  if (id && showTitle && !awaitingRetry && !groupRetrying && matchIssue) {
    actions.push(`<button class="button-ghost button-small" type="button" data-sync-activity-fix-match="${escapeAttribute(id)}" data-sync-activity-fix-match-title="${escapeAttribute(showTitle)}" data-sync-activity-fix-match-current-tvdb="${escapeAttribute(activityTvdbId(entry))}" data-sync-activity-fix-match-source-season="${escapeAttribute(activityCoordinate(entry, "season"))}" data-sync-activity-fix-match-source-episode="${escapeAttribute(activityCoordinate(entry, "episode"))}">Fix show match</button>`);
    actions.push(`<button class="button-ghost button-small" type="button" data-sync-activity-dismiss="${escapeAttribute(id)}" data-sync-activity-dismiss-title="${escapeAttribute(showTitle)}">Ignore on Trakt</button>`);
  }
  if (!awaitingRetry && !matchIssue && !groupRetrying && isRetryableActivity(entry)) {
    actions.push(`<button class="button-primary button-small" type="button" data-sync-activity-retry-inline="${escapeAttribute(id)}" ${busy ? 'disabled aria-busy="true"' : ""}>${busy ? "Retrying…" : "Retry"}</button>`);
  }
  if (!awaitingRetry && !matchIssue && !groupRetrying && canDismiss) {
    actions.push(`<button class="button-ghost button-small" type="button" data-sync-activity-dismiss-inline="${escapeAttribute(id)}" data-sync-activity-dismiss-title="${escapeAttribute(entry.title || "this item")}" ${busy ? "disabled" : ""}>Dismiss</button>`);
  }
  return actions.join("");
}

export function syncActivityIssueMarkup(entry = {}, groupKey = "") {
  const id = entry.id != null ? String(entry.id) : "";
  const title = entry.title || "Unknown title";
  const failedTargets = activityTargetStates(entry).filter((t) => t.status === "error");
  const primary = failedTargets[0];
  const failureSummary = failedTargets.length === 1 && primary?.reason
    ? `${primary.displayLabel || plainProviderLabel(primary.provider)}: ${primary.reason}`
    : failedTargets.length
      ? `${failedTargets.map((t) => t.displayLabel || plainProviderLabel(t.provider)).join(", ")} couldn’t save this update.`
      : "No response was recorded before the update failed.";
  const actionMarkup = syncActivityEntryActionMarkup(entry, groupKey);
  return `
    <article class="sync-activity-current-issue" data-status="error" data-sync-activity-current-issue="${escapeAttribute(id)}">
      <div class="sync-activity-current-issue-header">
        <div class="sync-activity-current-issue-heading">
          <span class="sync-status-dot sync-status-dot--error" aria-hidden="true"></span>
          <strong>${escapeHtml(plainActionLabel(entry))} failed</strong><span aria-hidden="true">·</span>
          <button class="sync-activity-row-title sync-activity-current-issue-title" type="button" data-media-href="${escapeAttribute(mediaHrefFor(entry))}">${escapeHtml(title)}</button><span aria-hidden="true">·</span>
          <time>${escapeHtml(formatDate(entry.timestamp))}</time>
        </div>
        <span class="sync-activity-status-pill" data-tone="error">Failed</span>
      </div>
      <div class="sync-activity-current-issue-body">
        <p class="sync-activity-current-issue-cause">${escapeHtml(failureSummary)}</p>
        <div class="sync-target-chips">${targetResults(entry, { showDetails: true })}</div>
        ${entry.details ? `<p class="sync-activity-current-issue-explanation">${escapeHtml(entry.details)}</p>` : ""}
        ${feedbackHtml(id)}
      </div>
      ${actionMarkup ? `<div class="sync-activity-current-issue-actions">${actionMarkup}</div>` : ""}
    </article>`;
}

export function syncAttentionItemMarkup(item = {}) {
  return renderSyncAttentionItem(item, state);
}

export function clientAttentionItemMarkup(item = {}) {
  return renderSyncAttentionItem(item, state);
}

function logContext() {
  return { activityTargetStates, activitySourceInfo, activityPlatform, routeTargetNames, activityNotes };
}

export function buildSyncActivityLog(entry = {}) {
  return formatSyncActivityLog(entry, logContext());
}

function detailContext() {
  return {
    failedOnly: Boolean(state.syncActivityFailedOnly),
    activityTargetStates,
    activitySourceInfo,
    activityPlatform,
    platformIcon,
    mediaHrefFor,
    isFailed: isFailedSyncActivityEntry,
    isAwaitingBulkRetry,
    feedbackHtml,
    entryActionMarkup: syncActivityEntryActionMarkup,
    syncActivityIssueMarkup,
    logOptions: logContext(),
  };
}

export async function retrySyncActivity(id, identity = {}) {
  const key = String(id || "");
  if (!key || retryingActivityIds.has(key)) return null;
  retryingActivityIds.add(key);
  activityFeedback.delete(key);
  renderSyncActivity();
  const payload = { id: key };
  if (identity.connectionId || identity.targetConnectionId) payload.connectionId = String(identity.connectionId || identity.targetConnectionId).trim();
  if (identity.tvdbId || identity.tvdb_id) payload.tvdbId = String(identity.tvdbId || identity.tvdb_id).trim();
  if (identity.showTitle || identity.show_title) payload.showTitle = String(identity.showTitle || identity.show_title).trim();
  if (identity.traktTmdbId || identity.trakt_tmdb_id) {
    payload.traktTmdbId = String(identity.traktTmdbId || identity.trakt_tmdb_id).trim();
    payload.traktSourceSeason = Number(identity.traktSourceSeason ?? identity.trakt_source_season);
    payload.traktTargetSeason = Number(identity.traktTargetSeason ?? identity.trakt_target_season ?? 1);
  }
  try {
    const response = await fetch("/api/sync-history/retry", {
      method: "POST",
      headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok && response.status === 409 && body.code === "SYNC_ACTIVITY_SUPERSEDED") {
      activityFeedback.set(key, { text: body.error || "Already updated by a newer sync.", tone: "muted" });
      await loadSyncActivity({ force: true, page: 1 });
      return { status: "skipped", details: body.error };
    }
    if (!response.ok) throw new Error(body.error || `Retry failed (${response.status})`);
    const text = body.status === "success" ? "Synced on retry." : body.status === "skipped" ? (body.details || "Skipped.") : "Retry finished with an error.";
    activityFeedback.set(key, { text, tone: body.status === "success" ? "success" : "warning" });
    appendActivityNote(key, text);
    invalidateFeedCaches();
    await loadSyncActivity({ force: true, page: 1 });
    return body;
  } catch (error) {
    const text = error.message || "Retry failed.";
    activityFeedback.set(key, { text, tone: "error" });
    appendActivityNote(key, text);
    throw error;
  } finally {
    retryingActivityIds.delete(key);
    renderSyncActivity();
  }
}

export async function dismissSyncActivity(id) {
  const key = String(id || "").trim();
  if (!key) return null;
  const body = await postJson("/api/sync-history/dismiss", { id: key }, "Could not dismiss update");
  activityFeedback.set(key, { text: body.details || "Dismissed.", tone: "muted" });
  appendActivityNote(key, body.details || "Dismissed.");
  invalidateFeedCaches();
  await loadSyncActivity({ force: true, page: 1 });
  return body;
}

export async function dismissSyncActivityGroup(groupKey) {
  const key = String(groupKey || "").trim();
  if (!key) return null;
  const cached = getGroupCachedEvents(key) || await loadActivityGroupPage(key, { force: true, latestOnly: true });
  const ids = (cached?.events || []).filter(isTraktNotFoundMatchIssue).map((e) => String(e.id || "").trim()).filter(Boolean);
  if (!ids.length) return { ok: true, dismissed: 0, failed: 0, results: [] };
  const body = await postJson("/api/sync-history/dismiss", { ids, scope: "show" }, "Could not dismiss Trakt errors");
  clearGroupEventCache(key);
  invalidateFeedCaches();
  await loadSyncActivity({ force: true, page: 1 });
  return body;
}

export async function retrySyncActivityGroup(groupKey, identity = {}) {
  const key = String(groupKey || "").trim();
  if (!key || groupRetryProgress.has(key)) return null;
  const payload = { groupKey: key };
  if (identity.tvdbId || identity.tvdb_id) payload.tvdbId = String(identity.tvdbId || identity.tvdb_id).trim();
  if (identity.showTitle || identity.show_title) payload.showTitle = String(identity.showTitle || identity.show_title).trim();
  if (identity.traktTmdbId || identity.trakt_tmdb_id) {
    payload.traktTmdbId = String(identity.traktTmdbId || identity.trakt_tmdb_id).trim();
    payload.traktSourceSeason = Number(identity.traktSourceSeason ?? identity.trakt_source_season);
    payload.traktTargetSeason = Number(identity.traktTargetSeason ?? identity.trakt_target_season ?? 1);
  }
  groupRetryProgress.set(key, { total: 1 });
  renderSyncActivity();
  try {
    const body = await postJson("/api/sync-history/retry-group", payload, "Could not retry show");
    clearGroupEventCache(key);
    invalidateFeedCaches();
    await loadSyncActivity({ force: true, page: 1 });
    return body;
  } finally {
    groupRetryProgress.delete(key);
    renderSyncActivity();
  }
}

function currentActivityIssueCount() {
  const activityCount = currentWork ? currentWork.filter((group) => !group.waiting).length : Number(state.syncActivityCurrentIssueCount);
  const matchCount = Number(state.syncActivityMatchIssueCount);
  return (Number.isFinite(activityCount) && activityCount > 0 ? activityCount : 0) + (Number.isFinite(matchCount) && matchCount > 0 ? matchCount : 0);
}

function syncAttentionNeeded() {
  return serverAttentionCount() > 0 || clientAttentionItems().length > 0 || currentActivityIssueCount() > 0 || Boolean(state.syncAttentionError || workError);
}

export function renderSyncActivityStatus() {
  const hasAttention = syncAttentionNeeded();
  const total = Number(state.syncActivityProgress?.total) || 0;
  const completed = Number(state.syncActivityProgress?.completed) || 0;
  const active = Boolean(state.syncActivityProgress?.active) || (total > 0 && completed < total);
  const holding = !active && Boolean(state.initialSyncHolding);
  const sidebarText = active
    ? (state.syncActivityProgress?.label ? `Sync - ${state.syncActivityProgress.label}` : "Sync - Working")
    : holding
      ? "Sync - Hold"
      : hasAttention ? "Sync - Attention Needed" : "Sync - Idle";
  const pageText = total > 0 && completed < total
    ? `Syncing ${completed} of ${total}`
    : active
      ? (state.syncActivityProgress?.label || "Syncing…")
      : holding
        ? "On hold until Initial sync finishes"
        : syncActivityActionStatus?.text || (hasAttention ? "Needs attention" : "Up to date");
  const stateName = active ? "active" : holding ? "hold" : hasAttention ? "attention" : "idle";
  const attentionToneName = holding
    ? "warning"
    : hasAttention
      ? (state.syncAttentionError || state.syncAttentionSeverity === "error" || currentActivityIssueCount() > 0 ? "error" : "warning")
      : syncActivityActionStatus?.tone === "error" ? "error" : "clear";

  if (elements.syncProgressIndicator && elements.syncProgressText) {
    elements.syncProgressText.textContent = sidebarText;
    elements.syncProgressIndicator.dataset.syncState = stateName;
    elements.syncProgressIndicator.dataset.attentionTone = holding || hasAttention ? attentionToneName : "clear";
    if (holding) {
      elements.syncProgressIndicator.dataset.settingsPath = INITIAL_SYNC_RESULTS_PATH;
      elements.syncProgressIndicator.title = "Open Initial sync — scheduled sync waits until the first transfer finishes";
    } else {
      delete elements.syncProgressIndicator.dataset.settingsPath;
      elements.syncProgressIndicator.title = hasAttention ? "Open sync activity — issues need attention" : "Open sync activity";
    }
  }
  if (elements.syncActivityStatus && elements.syncActivityStatusText) {
    elements.syncActivityStatusText.textContent = pageText;
    elements.syncActivityStatus.dataset.syncState = stateName;
    elements.syncActivityStatus.dataset.attentionTone = attentionToneName;
  }
  if (elements.startupScanNotice) elements.startupScanNotice.classList.toggle("hidden", !state.syncActivityProgress?.startupScanActive);

  const progressBox = elements.syncActivityCurrentProgress;
  if (progressBox) {
    const progress = pausedProgressSnapshot || state.syncActivityProgress || {};
    const display = currentSyncDisplayState(progress);
    const visible = Boolean(display.active || progress.startupScanActive);
    progressBox.classList?.toggle("hidden", !visible);
    progressBox.dataset.syncState = display.active ? "active" : "idle";
    progressBox.dataset.indeterminate = display.active && !display.determinate ? "true" : "false";
    progressBox.dataset.paused = state.syncActivityPaused ? "true" : "false";
    if (elements.syncActivityCurrentProgressLabel) elements.syncActivityCurrentProgressLabel.textContent = display.label;
    if (elements.syncActivityCurrentProgressMeta) elements.syncActivityCurrentProgressMeta.textContent = display.meta;
    if (elements.syncActivityCurrentProgressTrack) elements.syncActivityCurrentProgressTrack.setAttribute("aria-valuenow", String(display.percent));
    if (elements.syncActivityCurrentProgressFill) elements.syncActivityCurrentProgressFill.style.width = `${display.percent}%`;
    applyCurrentSyncTargetLink(display.active, progress);
    if (elements.syncActivityPause) {
      elements.syncActivityPause.textContent = state.syncActivityPaused ? "Resume updates" : "Pause updates";
      elements.syncActivityPause.setAttribute("aria-pressed", state.syncActivityPaused ? "true" : "false");
    }
    if (elements.syncActivityPauseStatus) elements.syncActivityPauseStatus.classList?.toggle("hidden", !state.syncActivityPaused);
  }

  const sbContainer = elements.sidebarSyncAttention;
  const sbBtn = elements.sidebarSyncAttentionButton;
  if (sbContainer && sbBtn) {
    const clientItems = clientAttentionItems();
    const visible = clientItems.length > 0;
    sbContainer.classList.toggle("hidden", !visible);
    if (visible) {
      const tone = clientItems.some((i) => attentionToneForItem(i) === "error") ? "error" : "warning";
      sbContainer.dataset.attentionTone = tone;
      sbBtn.dataset.attentionTone = tone;
      if (elements.sidebarSyncAttentionTitle) elements.sidebarSyncAttentionTitle.textContent = "Attention";
      if (elements.sidebarSyncAttentionText) elements.sidebarSyncAttentionText.textContent = formatCount(clientItems.length, tone === "error" ? "issue" : "warning");
    }
  }
}

export function setSyncActivityProgress(input = {}) {
  state.syncActivityProgress = normalizeSyncProgress(input);
  renderSyncActivityStatus();
}

function preserveOpenDetails(container, renderFn) {
  const openKeys = typeof container?.querySelectorAll === "function"
    ? new Set([...container.querySelectorAll("details[open][data-work-key]")].map((el) => el.dataset.workKey))
    : new Set();
  renderFn();
  if (openKeys.size && typeof container?.querySelectorAll === "function") {
    for (const detail of container.querySelectorAll("details[data-work-key]")) {
      if (openKeys.has(detail.dataset.workKey)) detail.open = true;
    }
  }
}

export function renderSyncAttention() {
  const isRetrying = (entry) => isAwaitingBulkRetry(entry) || retryingActivityIds.has(String(entry.id));
  currentWork = workEntries ? groupActivityWork(workEntries, activityTargetStates, isRetrying) : null;
  const items = attentionItems();
  const workGroups = currentWork || [];
  const waitingGroups = workGroups.filter((group) => group.waiting);
  const autoCheckTrackers = items.filter(isAutoCheckTrackerItem);

  const bgContainer = elements.syncActivityBackground;
  if (bgContainer) {
    const bgKey = renderSnapshot({ waitingGroups, autoCheckTrackers, feedback: [...activityFeedback.entries()], retrying: [...retryingActivityIds].sort() });
    if (bgKey !== lastBackgroundKey) {
      lastBackgroundKey = bgKey;
      preserveOpenDetails(bgContainer, () => {
        const bgHtml = renderBackgroundStrip({
          waitingGroups,
          autoCheckTrackers,
          targetsFor: activityTargetStates,
          mediaHrefFor,
          isRetrying,
          canRetry: isRetryableActivity,
          feedbackFor: (id) => activityFeedback.get(String(id || "")),
        });
        bgContainer.classList?.toggle("hidden", !bgHtml);
        bgContainer.innerHTML = bgHtml;
      });
    }
  }

  const attContainer = elements.syncActivityAttention;
  const activeAttentionAction = Boolean(
    state.syncAttentionSkipping
    || state.syncAttentionIssueSkipping
    || state.syncAttentionIssueRetrying
    || state.syncAttentionShowSkipping
    || state.syncAttentionShowRetrying
    || state.clientAttentionRetrying,
  );
  if (!attContainer || (!activeAttentionAction && lastAttentionKey && state.syncAttentionLoading === true && state.syncAttentionLoaded === true)) return;
  const attKey = renderSnapshot({
    workGroups, workError, items,
    loading: state.syncAttentionLoading === true, loaded: state.syncAttentionLoaded === true, error: state.syncAttentionError || "",
    skipping: state.syncAttentionSkipping || "", issueSkipping: state.syncAttentionIssueSkipping || "",
    issueRetrying: state.syncAttentionIssueRetrying || "", issueRetryTerminal: state.syncAttentionIssueRetryTerminal || null,
    showSkipping: state.syncAttentionShowSkipping || "", showRetrying: state.syncAttentionShowRetrying || "",
    showRetryTerminal: state.syncAttentionShowRetryTerminal || null, clientRetrying: state.clientAttentionRetrying || "",
    expandedShows: state.syncAttentionExpandedShows instanceof Set ? [...state.syncAttentionExpandedShows].sort() : [],
    feedback: [...activityFeedback.entries()], retrying: [...retryingActivityIds].sort(),
  });
  if (attKey === lastAttentionKey) return;
  lastAttentionKey = attKey;

  preserveOpenDetails(attContainer, () => {
    const html = renderNeedsAttention({
      workGroups, attentionItems: items, error: String(state.syncAttentionError || "").trim(), workError,
      loading: state.syncAttentionLoading === true, loaded: state.syncAttentionLoaded === true, stateObj: state,
      workContext: { targetsFor: activityTargetStates, mediaHrefFor, isRetrying, canRetry: isRetryableActivity, feedbackFor: (id) => activityFeedback.get(String(id || "")) },
    });
    attContainer.classList?.toggle("hidden", !html);
    attContainer.innerHTML = html;
  });
}

export function renderSyncActivity() {
  renderSyncAttention();
  renderSyncActivityStatus();
  if (elements.syncActivityTraktProgress) {
    const trakt = state.traktDispatchProgress;
    const traktKey = renderSnapshot(trakt || null);
    if (traktKey !== lastTraktProgressKey) {
      lastTraktProgressKey = traktKey;
      elements.syncActivityTraktProgress.classList.toggle("hidden", !trakt?.pending);
      elements.syncActivityTraktProgress.textContent = trakt?.pending ? `Propagating imported Trakt history: ${Math.max(0, trakt.total - trakt.pending)} of ${trakt.total} processed.` : "";
    }
  }
  if (!elements.syncActivityRows) return;
  renderSyncActivityPagination();

  if (state.syncActivityLoading && !state.syncActivity.length) {
    if (lastActivityRowsKey !== "loading") {
      lastActivityRowsKey = "loading";
      elements.syncActivityRows.innerHTML = '<div class="empty-log"><b>Loading sync activity…</b><span>Reading recent updates.</span></div>';
    }
    return;
  }

  const query = state.syncActivitySearch || "";
  const pageRows = [...state.syncActivity];
  const failedOnly = Boolean(state.syncActivityFailedOnly);
  const groupToneFor = (group = {}) => Number(group.problemCount || 0) > 0 ? "error"
    : Number(group.pendingCount || 0) > 0 ? "pending"
      : isFailedSyncActivityEntry(group.latest || group.latestEvent || {}) ? "error" : "success";
  const rows = failedOnly ? pageRows.filter((g) => groupToneFor(g) === "error") : pageRows;
  const pagination = { ...DEFAULT_PAGINATION, ...(state.syncActivityPagination || {}) };
  const total = Math.max(Number(pagination.total) || 0, pageRows.length);
  const issueCount = Math.max(Number(state.syncActivityCurrentIssueCount) || 0, 0) + Math.max(Number(state.syncActivityMatchIssueCount) || 0, 0);
  const hasFailures = issueCount > 0 || pageRows.some((g) => groupToneFor(g) === "error") || failedOnly;
  const summaryText = !pageRows.length ? (failedOnly ? "Issues only: no matching updates" : query ? "No matching updates" : "No activity yet")
    : `${formatCount(total, "title")}${failedOnly ? " (issues only)" : ""}`;
  const summaryKey = renderSnapshot({ summaryText, failedOnly, hasFailures });
  if (elements.syncActivitySummary && summaryKey !== lastActivitySummaryKey) {
    lastActivitySummaryKey = summaryKey;
    const toggle = hasFailures
      ? `<button class="button-ghost button-small sync-activity-failed-toggle" type="button" data-sync-activity-failed-toggle="1" aria-pressed="${failedOnly ? "true" : "false"}">${failedOnly ? "Show all" : "Failed only"}</button>`
      : "";
    elements.syncActivitySummary.innerHTML = `<span class="sync-activity-summary-text">${escapeHtml(summaryText)}</span>${toggle}`;
  }

  const bulkProgress = getBulkRetryProgress();
  if (elements.syncActivityRetryAllFailed) {
    const button = elements.syncActivityRetryAllFailed;
    const retryableCount = Math.max(Number(state.syncActivityRetryableCount) || 0, 0);
    button.hidden = !bulkProgress && retryableCount === 0;
    button.disabled = Boolean(bulkProgress) || retryableCount === 0;
    if (bulkProgress) button.setAttribute?.("aria-busy", "true");
    else button.removeAttribute?.("aria-busy");
    button.textContent = bulkProgress ? (bulkProgress.total ? `Retrying ${bulkProgress.index} of ${bulkProgress.total}…` : "Retrying…") : "Retry all failed";
  }

  if (!rows.length) {
    const emptyHtml = failedOnly
      ? `<div class="empty-log"><b>${query ? "No failed updates match that search" : "No failed updates on this page"}</b><span>Clear the filter to see all updates.</span></div>`
      : query ? '<div class="empty-log"><b>No matching sync activity</b><span>Try another title, app, or action.</span></div>'
        : '<div class="empty-log"><b>Nothing synced yet</b><span>Watches synced across your apps appear here, newest first.</span></div>';
    if (lastActivityRowsKey !== emptyHtml) {
      lastActivityRowsKey = emptyHtml;
      elements.syncActivityRows.innerHTML = emptyHtml;
    }
    return;
  }

  const rowsKey = renderSnapshot({ rows, query, failedOnly, pagination, retrying: [...retryingActivityIds].sort(), bulk: bulkRetrySnapshotKey(), groupRetry: [...groupRetryProgress.entries()] });
  if (rowsKey === lastActivityRowsKey) return;
  lastActivityRowsKey = rowsKey;

  const expandedKeys = new Set([...elements.syncActivityRows.querySelectorAll('.sync-activity-row[aria-expanded="true"]')].map((r) => r.dataset.activityGroupKey));
  const rowCtx = { failedOnly, activityTargetStates, activitySourceInfo, activityPlatform, platformIcon, mediaHrefFor, groupTone: groupToneFor, isFailed: isFailedSyncActivityEntry, isRetryable: isRetryableActivity, isAwaitingBulkRetryGroup, retryingActivityIds, groupRetryProgress };
  patchActivityRows(elements.syncActivityRows, rows, {
    expandedKeys,
    paused: Boolean(state.syncActivityPaused),
    renderRow: (group) => activityGroupRowMarkup(group, rowCtx),
    rowKeyFor: (group) => renderSnapshot({ group, failedOnly, retrying: [...retryingActivityIds].sort(), bulk: bulkRetrySnapshotKey() }),
  });
  renderSyncActivityPagination();
}

export function setSyncActivitySearch(value) {
  state.syncActivitySearch = String(value || "").slice(0, 120);
  state.syncActivityPagination = { ...DEFAULT_PAGINATION, ...(state.syncActivityPagination || {}), page: 1 };
  renderSyncActivity();
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => { searchTimer = null; loadSyncActivity({ force: true, page: 1 }).catch(() => null); }, SEARCH_DEBOUNCE_MS);
}

export function toggleSyncActivityFailedOnly() {
  state.syncActivityFailedOnly = !state.syncActivityFailedOnly;
  state.syncActivityPagination = { ...DEFAULT_PAGINATION, ...(state.syncActivityPagination || {}), page: 1 };
  state.syncActivity = [];
  renderSyncActivity();
  return loadSyncActivity({ force: true, page: 1 }).catch(() => null);
}

export function toggleSyncActivityPaused() {
  state.syncActivityPaused = !state.syncActivityPaused;
  pausedProgressSnapshot = state.syncActivityPaused ? { ...(state.syncActivityProgress || {}) } : null;
  renderSyncActivityStatus();
  return state.syncActivityPaused;
}

export function resetSyncActivity() {
  loadRequestToken += 1;
  currentWork = workEntries = null;
  workError = false;
  resetBulkRetryState();
  if (syncActivityActionStatusTimer) window.clearTimeout(syncActivityActionStatusTimer);
  syncActivityActionStatusTimer = null;
  syncActivityActionStatus = null;
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = null;
  if (activityChangeRefreshTimer) window.clearTimeout(activityChangeRefreshTimer);
  activityChangeRefreshTimer = null;
  state.syncAttentionIssueRetrying = "";
  state.syncAttentionIssueRetryTerminal = null;
  state.syncActivity = [];
  state.syncActivityLoaded = false;
  state.syncActivityLoading = false;
  state.syncActivitySearch = "";
  state.syncActivityFailedOnly = false;
  state.syncActivityCurrentIssueGroupCount = 0;
  state.syncActivityCurrentIssueCount = 0;
  state.syncActivityRetryableCount = 0;
  state.syncActivityMatchReport = null;
  state.syncActivityMatchIssueCount = 0;
  state.syncActivityPaused = false;
  pausedProgressSnapshot = null;
  state.syncActivityPagination = { ...DEFAULT_PAGINATION };
  invalidateFeedCaches();
  groupRetryProgress.clear();
  lastActivitySummaryKey = "";
  lastTraktProgressKey = "";
}

export async function loadSyncActivity({ force = false, page } = {}) {
  if (!state.token || (state.syncActivityLoading && !force)) return state.syncActivity;
  const currentPage = Number(state.syncActivityPagination?.page) || 1;
  const requestedPage = page == null ? currentPage : Math.max(Math.floor(Number(page) || 1), 1);
  const prevPagination = { ...DEFAULT_PAGINATION, ...(state.syncActivityPagination || {}) };
  const requestToken = ++loadRequestToken;
  const requestedSearch = state.syncActivitySearch || "";
  state.syncActivityPagination = { ...DEFAULT_PAGINATION, ...(state.syncActivityPagination || {}), page: requestedPage };
  state.syncActivityLoading = true;
  renderSyncActivity();
  try {
    const url = new URL("/api/sync-activity", window.location.origin);
    url.searchParams.set("limit", String(ACTIVITY_PAGE_SIZE));
    url.searchParams.set("page", String(requestedPage));
    url.searchParams.set("work", "1");
    if (requestedSearch.trim()) url.searchParams.set("search", requestedSearch.trim());
    if (state.syncActivityFailedOnly) url.searchParams.set("failedOnly", "1");
    const response = await fetch(url, { headers: buildAuthHeaders(state.token), cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Could not load sync activity (${response.status})`);
    if (requestToken !== loadRequestToken || requestedSearch !== state.syncActivitySearch) return state.syncActivity;
    workEntries = Array.isArray(body.work) ? body.work : null;
    workError = !workEntries;
    state.syncActivity = (Array.isArray(body.groups) ? body.groups : []).slice().sort(compareSyncActivityGroups);
    state.syncActivityMatchReport = body.matchReport && typeof body.matchReport === "object" ? body.matchReport : null;
    state.syncActivityMatchIssueCount = attentionItems().find((i) => i.id === "sync-match-report")?.context?.issueCount || 0;
    const pageIssueCount = state.syncActivity.reduce((sum, g) => sum + Math.max(Number(g.problemCount) || 0, 0), 0);
    state.syncActivityCurrentIssueGroupCount = Object.prototype.hasOwnProperty.call(body, "currentIssueGroupCount") ? Math.max(Number(body.currentIssueGroupCount) || 0, 0) : state.syncActivity.filter((g) => Number(g.problemCount || 0) > 0).length;
    state.syncActivityCurrentIssueCount = Object.prototype.hasOwnProperty.call(body, "currentIssueCount") ? Math.max(Number(body.currentIssueCount) || 0, 0) : pageIssueCount;
    state.syncActivityRetryableCount = Object.prototype.hasOwnProperty.call(body, "retryableCount") ? Math.max(Number(body.retryableCount) || 0, 0) : pageIssueCount;
    state.traktDispatchProgress = body.traktDispatchProgress || null;
    const rawPag = body.pagination && typeof body.pagination === "object" ? body.pagination : {};
    const limit = Math.min(Math.max(Number(rawPag.limit) || ACTIVITY_PAGE_SIZE, 1), 200);
    const total = Math.max(Number(rawPag.total) || state.syncActivity.length, 0);
    const totalPages = Math.max(Number(rawPag.totalPages) || Math.ceil(total / limit) || 1, 1);
    const resolvedPage = Math.min(Math.max(Number(rawPag.page) || requestedPage, 1), totalPages);
    state.syncActivityPagination = {
      ...DEFAULT_PAGINATION, ...rawPag, page: resolvedPage, limit, total, totalPages,
      from: Number(rawPag.from) || (total ? ((resolvedPage - 1) * limit + 1) : 0),
      to: Number(rawPag.to) || (total ? Math.min(resolvedPage * limit, total) : 0),
      hasPrevious: rawPag.hasPrevious === true || resolvedPage > 1,
      hasNext: rawPag.hasNext === true || resolvedPage < totalPages,
    };
    state.syncActivityLoaded = true;
    return state.syncActivity;
  } catch (error) {
    if (requestToken === loadRequestToken) { workError = true; state.syncActivityPagination = prevPagination; }
    throw error;
  } finally {
    if (requestToken === loadRequestToken) { state.syncActivityLoading = false; renderSyncActivity(); }
  }
}

export function queueSyncActivityRefresh({ immediate = false } = {}) {
  if (!state.token || state.activeView !== "syncActivity" || state.syncActivityPaused) return;
  if (activityChangeRefreshTimer) { if (!immediate) return; window.clearTimeout(activityChangeRefreshTimer); }
  activityChangeRefreshTimer = window.setTimeout(() => {
    activityChangeRefreshTimer = null;
    if (state.activeView === "syncActivity" && !state.syncActivityPaused) loadSyncActivity({ force: true }).catch(() => null);
  }, immediate ? 40 : 140);
}

export function startSyncActivityRefresh() {
  stopSyncActivityRefresh();
  const refresh = () => {
    if (state.activeView !== "syncActivity" || state.syncActivityPaused) return;
    loadSyncActivity({ force: true }).catch(() => null);
    loadSyncAttention({ force: true }).catch(() => null);
  };
  visibilityRefreshHandler = () => {
    if (document.visibilityState !== "visible") return;
    refresh();
    // Coming back to the tab restarts the first-sync panel too.
    if (state.activeView === "syncActivity" && !state.syncActivityPaused) loadInitialSyncSummary().catch(() => null);
  };
  document.addEventListener("visibilitychange", visibilityRefreshHandler);
  refreshTimer = window.setInterval(() => { if (document.visibilityState === "visible") refresh(); }, REFRESH_MS);
}

export function stopSyncActivityRefresh() {
  if (refreshTimer) window.clearInterval(refreshTimer);
  refreshTimer = null;
  if (visibilityRefreshHandler) document.removeEventListener("visibilitychange", visibilityRefreshHandler);
  visibilityRefreshHandler = null;
  if (activityChangeRefreshTimer) window.clearTimeout(activityChangeRefreshTimer);
  activityChangeRefreshTimer = null;
}

export function initSyncActivityEvents(callbacks = {}) {
  eventCallbacks = callbacks;
  if (document.documentElement?.dataset) initEpisodeOrder();
  const setMessage = (...args) => callbacks.setMessage?.(...args);
  const navigateTo = (...args) => callbacks.navigateTo?.(...args);
  const openConfirmDialog = (...args) => callbacks.openConfirmDialog ? callbacks.openConfirmDialog(...args) : Promise.resolve(true);
  const refreshAll = () => Promise.all([loadSyncAttention({ force: true }).catch(() => null), loadSyncActivity({ force: true }).catch(() => null)]);
  const bindOnce = (el, fn) => { if (el && !boundTargets.has(el)) { boundTargets.add(el); fn(el); } };

  bindOnce(elements.syncActivityPause, (el) => el.addEventListener("click", () => toggleSyncActivityPaused()));
  bindOnce(elements.syncActivityRefresh, (el) => el.addEventListener("click", () => {
    if (el.disabled) return;
    const done = beginButtonBusy(el, "Refreshing…");
    void refreshAll().finally(done);
  }));
  bindOnce(elements.syncActivitySearch, (el) => el.addEventListener("input", (e) => setSyncActivitySearch(e.target.value)));
  bindOnce(elements.syncActivityPrevious, (el) => el.addEventListener("click", () => {
    const p = Math.max(Number(state.syncActivityPagination?.page) || 1, 1) - 1;
    if (p < 1 || el.disabled) return;
    const done = beginButtonBusy(el, "Loading…");
    loadSyncActivity({ page: p }).catch(() => null).finally(() => {
      done();
      el.disabled = Boolean(state.syncActivityLoading) || !state.syncActivityPagination?.hasPrevious;
    });
  }));
  bindOnce(elements.syncActivityNext, (el) => el.addEventListener("click", () => {
    const pag = state.syncActivityPagination || {};
    const p = Math.max(Number(pag.page) || 1, 1) + 1;
    if ((pag.totalPages && p > Number(pag.totalPages)) || el.disabled) return;
    const done = beginButtonBusy(el, "Loading…");
    loadSyncActivity({ page: p }).catch(() => null).finally(() => {
      done();
      el.disabled = Boolean(state.syncActivityLoading) || !state.syncActivityPagination?.hasNext;
    });
  }));
  bindOnce(elements.syncActivityPagination, (el) => el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sync-activity-page]");
    const p = btn ? Number(btn.dataset.syncActivityPage) : 0;
    if (p >= 1 && p !== Number(state.syncActivityPagination?.page) && !btn.disabled) {
      const done = beginButtonBusy(btn, "");
      loadSyncActivity({ page: p }).catch(() => null).finally(() => {
        done();
        const activeBtn = el.querySelector("[data-sync-activity-page][aria-current=\"page\"]");
        if (activeBtn && !state.syncActivityLoading) activeBtn.removeAttribute?.("aria-busy");
      });
      const currentBtn = el.querySelector("[data-sync-activity-page][aria-current=\"page\"]");
      if (currentBtn && state.syncActivityLoading) currentBtn.setAttribute?.("aria-busy", "true");
    }
  }));
  bindOnce(elements.syncActivitySummary, (el) => el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sync-activity-failed-toggle]");
    if (!btn || btn.disabled) return;
    const loading = toggleSyncActivityFailedOnly();
    const freshBtn = el.querySelector("[data-sync-activity-failed-toggle]");
    const done = beginButtonBusy(freshBtn, "Loading…");
    Promise.resolve(loading).finally(done);
  }));

  bindOnce(elements.syncActivityRetryAllFailed, (el) => el.addEventListener("click", async () => {
    if (el.disabled) return;
    const done = beginButtonBusy(el, "Checking…");
    let started = false;
    try {
      const ids = await fetchAllRetryableSyncActivityIds();
      if (!ids.length) { setMessage("No failed updates to retry.", "muted"); return; }
      if (!await openConfirmDialog({ title: `Retry all ${formatCount(ids.length, "failed update")}?`, body: `This retries the latest failed update for ${formatCount(ids.length, "title")} in the background, one at a time.`, confirmLabel: "Retry all" })) return;
      started = true;
      await startRetryAllSyncActivity((res) => {
        if (res) setMessage(res.cancelled ? "Retry all stopped." : `Retry all finished: ${res.succeeded || 0} synced, ${res.stillFailed || 0} still failed.`, res.stillFailed ? "warning" : "success");
      }, ids);
    } catch (error) { setMessage(error.message || "Could not start retry all.", "error"); } finally { if (!started) done(); }
  }));

  const handleActionClick = async (event) => {
    if (handleSimklEpisodeOrderReviewClick(event, { openConfirmDialog, setMessage })) return;
    if (await handleAttentionActionClick(event, { openConfirmDialog, openFixMatchDialog: callbacks.openFixMatchDialog, setMessage, refreshAll })) return;

    const inlineRetry = event.target.closest("[data-sync-activity-retry-inline]");
    if (inlineRetry && !inlineRetry.disabled) {
      const done = beginButtonBusy(inlineRetry, "Retrying…");
      retrySyncActivity(inlineRetry.dataset.syncActivityRetryInline).then(() => loadSyncAttention({ force: true }).catch(() => null))
        .catch((err) => setMessage(err.message || "Retry failed.", "error"))
        .finally(done);
      return;
    }

    const inlineDismiss = event.target.closest("[data-sync-activity-dismiss-inline]");
    if (inlineDismiss && !inlineDismiss.disabled) {
      const done = beginButtonBusy(inlineDismiss, "Dismissing…");
      dismissSyncActivity(inlineDismiss.dataset.syncActivityDismissInline)
        .then(() => { setMessage(`Dismissed ${inlineDismiss.dataset.syncActivityDismissTitle || "update"}.`, "muted"); return loadSyncAttention({ force: true }).catch(() => null); })
        .catch((err) => setMessage(err.message || "Could not dismiss update.", "error"))
        .finally(done);
      return;
    }

    const workRetry = event.target.closest("[data-work-retry]");
    if (workRetry && !workRetry.disabled && !getBulkRetryProgress()) {
      const group = currentWork?.find((item) => !item.waiting && item.key === workRetry.dataset.workRetry);
      if (!group) return;
      const ids = group.entries.map((e) => String(e.id));
      if (!await openConfirmDialog({ title: `Retry ${formatCount(ids.length, "update")} on ${group.name}?`, body: "Only these failed updates will be retried.", confirmLabel: "Retry updates" })) return;
      const done = beginButtonBusy(workRetry, "Starting…");
      startRetryAllSyncActivity((res) => { if (res) setMessage(`${res.succeeded || 0} synced, ${res.stillFailed || 0} still failed.`, res.stillFailed || res.errored ? "warning" : "success"); }, ids, true)
        .catch((err) => setMessage(err.message || "Could not start retries.", "error"))
        .finally(done);
      return;
    }

    const workDismiss = event.target.closest("[data-work-dismiss-group]");
    if (workDismiss && !workDismiss.disabled) {
      const ids = JSON.parse(workDismiss.dataset.workDismissGroup || "[]");
      if (!ids.length || !await openConfirmDialog({ title: `Dismiss ${formatCount(ids.length, "failed notice")}?`, body: "Your watch history stays unchanged.", confirmLabel: `Dismiss (${ids.length})` })) return;
      const done = beginButtonBusy(workDismiss, "Dismissing…");
      postJson("/api/sync-history/dismiss", { ids }, "Could not dismiss notices")
        .then(() => { setMessage(`Dismissed ${formatCount(ids.length, "notice")}.`, "muted"); invalidateFeedCaches(); return refreshAll(); })
        .catch((err) => setMessage(err.message, "error"))
        .finally(done);
      return;
    }

    const fixBtn = event.target.closest("[data-sync-activity-fix-show], [data-sync-activity-fix-match]");
    if (fixBtn) {
      const isShow = fixBtn.hasAttribute("data-sync-activity-fix-show");
      const targetKey = isShow ? fixBtn.dataset.syncActivityFixShow : fixBtn.dataset.syncActivityFixMatch;
      const showTitle = String(isShow ? fixBtn.dataset.syncActivityFixShowTitle : fixBtn.dataset.syncActivityFixMatchTitle || "").trim();
      if (!targetKey || !showTitle) return;
      callbacks.openFixMatchDialog?.(null, "", showTitle, "episode", async (saved = {}) => {
        const identity = { tvdbId: saved.tvdb_id || saved.tvdbId || "", showTitle: saved.show_title || saved.title || showTitle, traktTmdbId: saved.trakt_tmdb_id || "", traktSourceSeason: saved.trakt_source_season || "", traktTargetSeason: saved.trakt_target_season || "" };
        if (isShow) { await retrySyncActivityGroup(targetKey, identity); setMessage(`Updated match for ${showTitle} and retried failed episodes.`, "success"); }
        else { await retrySyncActivity(targetKey, identity); }
      }, { headerTitle: `Fix match · ${showTitle}`, currentTvdbId: fixBtn.dataset.syncActivityFixShowCurrentTvdb || fixBtn.dataset.syncActivityFixMatchCurrentTvdb || "", traktSourceSeason: fixBtn.dataset.syncActivityFixShowSourceSeason || fixBtn.dataset.syncActivityFixMatchSourceSeason || "", traktTargetSeason: "1" });
      return;
    }

    const dismissShow = event.target.closest("[data-sync-activity-dismiss-show]");
    if (dismissShow && !dismissShow.disabled) {
      const showTitle = String(dismissShow.dataset.syncActivityDismissShowTitle || "").trim() || "this show";
      const count = Math.max(Number(dismissShow.dataset.syncActivityDismissShowCount) || 1, 1);
      if (!await openConfirmDialog({ title: `Ignore ${showTitle} on Trakt?`, body: `Skip ${formatCount(count, "episode")} on Trakt. Your local watch history stays unchanged.`, confirmLabel: `Ignore (${count})` })) return;
      const done = beginButtonBusy(dismissShow, "Ignoring…");
      dismissSyncActivityGroup(dismissShow.dataset.syncActivityDismissShow)
        .then(() => setMessage(`Ignored ${showTitle} on Trakt.`, "muted"))
        .catch((e) => setMessage(e.message, "error"))
        .finally(done);
      return;
    }

    const dismissTrakt = event.target.closest("[data-sync-activity-dismiss]");
    if (dismissTrakt && !dismissTrakt.disabled) {
      const done = beginButtonBusy(dismissTrakt, "Ignoring…");
      dismissSyncActivity(dismissTrakt.dataset.syncActivityDismiss)
        .then(() => setMessage("Ignored on Trakt.", "muted"))
        .catch((e) => setMessage(e.message, "error"))
        .finally(done);
      return;
    }

    const older = event.target.closest("[data-sync-activity-group-more]");
    if (older && !older.disabled) {
      const done = beginButtonBusy(older, "Loading…");
      loadOlderSyncActivityGroup(older.dataset.syncActivityGroupMore, older.dataset.syncActivityGroupPage, older.dataset.syncActivityGroupLatestOnly)
        .catch((e) => setMessage(e.message, "error"))
        .finally(done);
      return;
    }
    const groupView = event.target.closest("[data-sync-activity-group-view]");
    if (groupView && !groupView.disabled) {
      const done = beginButtonBusy(groupView, "Loading…");
      setSyncActivityGroupView(groupView.dataset.syncActivityGroupKey, groupView.dataset.syncActivityGroupView !== "history")
        .catch((e) => setMessage(e.message, "error"))
        .finally(done);
      return;
    }
    const download = event.target.closest("[data-sync-activity-download]");
    if (download && !download.disabled) {
      const done = beginButtonBusy(download, "Downloading…");
      downloadSyncActivityLog(download.dataset.syncActivityDownload)
        .catch((e) => setMessage(e.message, "error"))
        .finally(done);
      return;
    }
    const mediaBtn = event.target.closest("[data-media-href]");
    if (mediaBtn?.dataset.mediaHref) { navigateTo(mediaBtn.dataset.mediaHref); return; }
    if (event.target.closest(".sync-activity-group-detail")) return;
    const row = event.target.closest(".sync-activity-row");
    if (row) toggleSyncActivityRowLog(row);
  };

  for (const container of [elements.syncActivityAttention, elements.syncActivityBackground, elements.syncActivityRows]) {
    bindOnce(container, (el) => {
      bindTrackerReviewEvents(el, { confirm: callbacks.openConfirmDialog, refresh: () => loadSyncAttention({ force: true }), message: setMessage });
      el.addEventListener("click", handleActionClick);
    });
  }
  bindOnce(elements.syncActivityAttention, (el) => el.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const toggleShow = event.target.closest("[data-sync-attention-toggle-show]");
    if (toggleShow && !event.target.closest("button")) { event.preventDefault(); toggleShow.click(); }
  }));
  bindOnce(elements.syncActivityRows, (el) => el.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest(".sync-activity-group-detail") || event.target.closest("button,[data-media-href]")) return;
    const row = event.target.closest(".sync-activity-group-row");
    if (row) { event.preventDefault(); toggleSyncActivityRowLog(row); }
  }));
}

configureAttentionHooks({
  onStatusChange: renderSyncActivityStatus,
  onRenderAttention: renderSyncAttention,
  getCallbacks: () => eventCallbacks,
});
configureHistoryHooks({
  isRetryable: isRetryableActivity,
  sourceName: (entry) => activitySourceInfo(entry).name,
  detailContext,
  logOptions: logContext,
  renderSyncActivity,
  loadSyncActivity,
  invalidateAll: invalidateFeedCaches,
});

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("plekt:initial-sync-updated", () => {
    renderSyncActivityStatus();
  });
}
