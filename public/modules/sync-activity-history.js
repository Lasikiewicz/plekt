import { buildAuthHeaders } from "./auth.js?v=2.5.0.1.2";
import { state, elements } from "./state.js?v=2.5.0.1.2";
import { escapeAttribute, escapeHtml, formatDate } from "./utils.js?v=2.5.0.1.2";
import { syncHistoryActionLabel, syncHistoryTone } from "./sync.js?v=2.5.0.1.2";
import {
  formatCount,
  plainActionLabel,
  plainActivitySummary,
  plainProviderLabel,
  plainStatusLabel,
  plainTargetReason,
  plainTargetStatus,
} from "./sync-activity-copy.js?v=2.5.0.1.2";
import { isTraktEpisodeNotFound, simklEpisodeOrderGuidance } from "./sync-activity-issues.js?v=2.5.0.1.2";

const PENDING_STATUSES = new Set(["pending", "queued", "in_progress", "in progress", "checking", "deferred"]);
const INLINE_CLEAN_LIMIT = 5;

function numericTimestamp(value) {
  if (value == null || value === "") return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function groupLatestEntry(group = {}) {
  if (group?.latest && typeof group.latest === "object") return group.latest;
  if (group?.latestEvent && typeof group.latestEvent === "object") return group.latestEvent;
  return {};
}

function activityGroupTimestamp(group = {}) {
  const latest = groupLatestEntry(group);
  const timestamps = [
    group.timestamp,
    group.latestTimestamp,
    latest.timestamp,
    latest.createdAt,
  ].map(numericTimestamp).filter((value) => value > 0);
  return timestamps.length ? Math.max(...timestamps) : 0;
}

function activityGroupLatestId(group = {}) {
  const latest = groupLatestEntry(group);
  const value = Number(latest.id || group.latestId || group.latest_id || 0);
  return Number.isFinite(value) ? value : 0;
}

export function compareSyncActivityGroups(left = {}, right = {}) {
  const timestampDelta = activityGroupTimestamp(right) - activityGroupTimestamp(left);
  if (timestampDelta) return timestampDelta;
  const idDelta = activityGroupLatestId(right) - activityGroupLatestId(left);
  if (idDelta) return idDelta;
  return String(left.groupKey || "").localeCompare(String(right.groupKey || ""));
}

export function paginationItems(page, totalPages) {
  const total = Math.max(Math.floor(Number(totalPages) || 1), 1);
  const current = Math.min(Math.max(Math.floor(Number(page) || 1), 1), total);
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  if (current <= 3) return [1, 2, 3, 4, "ellipsis", total];
  if (current >= total - 2) return [1, "ellipsis", total - 3, total - 2, total - 1, total];
  return [1, "ellipsis", current - 1, current, current + 1, "ellipsis", total];
}

function mediaTypeBadge(mediaType) {
  const type = String(mediaType || "").trim().toLowerCase();
  if (type === "episode" || type === "show" || type === "series" || type === "tv") return "TV";
  if (type === "movie") return "Movie";
  return type ? type.charAt(0).toUpperCase() + type.slice(1) : "";
}

function entryStatusTone(entry = {}, targets = [], hasIssues = false) {
  if (hasIssues) return "error";
  const status = String(entry.status || "").trim().toLowerCase();
  if (["error", "failed"].includes(status)) return "error";
  if (status === "partial") return "warning";
  if (PENDING_STATUSES.has(status)) return "pending";
  if (status === "skipped") return targets.some((target) => target.status === "error") ? "error" : "neutral";
  if (status === "cancelled" || status === "historical") return "neutral";
  return syncHistoryTone(entry) || "success";
}

function defaultSourceInfo(entry = {}, activityPlatform) {
  const rawSource = String(entry.sourceLabel || entry.sourceName || entry.source || "app").trim();
  const label = plainProviderLabel(rawSource);
  const platform = typeof activityPlatform === "function"
    ? activityPlatform(rawSource)
    : { key: rawSource.toLowerCase(), name: label, icon: "" };
  return { name: label, tooltip: label, ...platform };
}

export function targetResultsMarkup(entry = {}, targets = [], {
  activityPlatform,
  platformIcon,
  failedOnly = false,
  showDetails = false,
  showSkipReasons = false,
  compact = false,
} = {}) {
  const filtered = failedOnly ? targets.filter((target) => target.status === "error") : targets;
  if (!filtered.length) {
    const status = String(entry.status || "").toLowerCase();
    if (failedOnly) {
      return '<span class="sync-activity-target sync-activity-target--empty" data-status="pending">No failed target response on this result</span>';
    }
    const noTargets = status === "skipped" || /no enabled sync destinations/i.test(entry.details || "");
    const label = status === "pending"
      ? "Waiting for sync"
      : noTargets
        ? "No connected apps needed updating"
        : "No destination reply recorded";
    return `<span class="sync-activity-target sync-activity-target--empty" data-status="neutral">${label}</span>`;
  }

  return filtered.map((target) => {
    const status = String(target.status || "").trim().toLowerCase();
    const chipTone = status === "success"
      ? "success"
      : status === "error" || status === "failed"
        ? "error"
        : PENDING_STATUSES.has(status)
          ? "pending"
          : "neutral";
    const platform = typeof activityPlatform === "function" ? activityPlatform(target.provider) : { key: target.provider, name: plainProviderLabel(target.provider), icon: "" };
    const baseName = target.displayLabel || platform.name || plainProviderLabel(target.provider);
    const label = target.key?.endsWith(":progress") ? `${baseName} (resume)` : baseName;
    const icon = typeof platformIcon === "function" ? platformIcon(platform, "sync-target-chip-icon") : "";
    const statusText = plainTargetStatus(status);
    const showReason = showDetails || status === "error" || status === "failed" || (showSkipReasons && ["skipped", "deferred"].includes(status));
    const detail = showReason
      ? (showDetails ? String(target.reason || target.detail || "").trim() : plainTargetReason(target))
      : "";
    const rawDetail = String(target.reason || target.detail || "").trim();
    const tooltip = [target.tooltip || label, statusText, rawDetail].filter(Boolean).join(" — ");
    return `<span class="sync-target-chip" data-status="${chipTone}" title="${escapeAttribute(tooltip)}">${icon}<strong>${escapeHtml(label)}</strong><span>${escapeHtml(statusText)}${detail && !compact ? ` · ${escapeHtml(detail)}` : ""}</span></span>`;
  }).join("");
}

function logTimestamp(value) {
  const time = numericTimestamp(value);
  if (!time) return "Unknown";
  return `${formatDate(time)} (${new Date(time).toISOString()})`;
}

export function buildSyncActivityLog(entry = {}, {
  activityTargetStates,
  activitySourceInfo,
  activityPlatform,
  routeTargetNames,
  activityNotes,
} = {}) {
  const targets = typeof activityTargetStates === "function"
    ? activityTargetStates(entry)
    : Array.isArray(entry.targetStates) ? entry.targetStates : [];
  const source = typeof activitySourceInfo === "function"
    ? activitySourceInfo(entry)
    : defaultSourceInfo(entry, activityPlatform);
  const destinationNames = typeof routeTargetNames === "function"
    ? routeTargetNames(entry)
    : [...new Set(targets.map((target) => target.displayLabel || plainProviderLabel(target.provider || target.target)).filter(Boolean))];
  const lines = [
    "Plekt sync log",
    `Exported: ${new Date().toISOString()}`,
    "",
    `Title: ${entry.title || "Unknown media"}`,
    `Media type: ${entry.mediaType || "unknown"}`,
    `Action: ${syncHistoryActionLabel(entry)}`,
    `Status: ${entry.status || "unknown"}`,
    `Logged at: ${logTimestamp(entry.timestamp)}`,
    `Record id: ${entry.id != null ? entry.id : "unknown"}`,
    "",
    `Request came from: ${source.name}`,
    `Dispatched to: ${destinationNames.join(", ") || "No targets recorded"}`,
    "",
    `Details: ${entry.details || "No details"}`,
    "",
    "Target results:",
  ];

  if (!targets.length) {
    lines.push("  No target detail recorded.");
  } else {
    for (const target of targets) {
      const name = target.displayLabel || plainProviderLabel(target.provider || target.target);
      const detail = target.reason || target.detail ? ` - ${target.reason || target.detail}` : "";
      lines.push(`  ${name}: ${target.status || "unknown"}${detail}`);
    }
  }

  const debug = entry.rawPayloadDebug && Object.keys(entry.rawPayloadDebug).length ? entry.rawPayloadDebug : null;
  if (debug) {
    lines.push("", "Raw payload debug:", JSON.stringify(debug, null, 2));
  }

  const notes = activityNotes instanceof Map && entry.id != null
    ? (activityNotes.get(String(entry.id)) || [])
    : [];
  if (notes.length) {
    lines.push("", "Retry attempts (this browser session):");
    for (const note of notes) lines.push(`  ${logTimestamp(note.timestamp)}: ${note.text}`);
  }

  return `${lines.join("\n")}\n`;
}

export function buildSyncActivityGroupLog(group = {}, events = [], ctx = {}) {
  const latest = groupLatestEntry(group);
  const lines = [
    "Plekt grouped sync log",
    `Exported: ${new Date().toISOString()}`,
    "",
    `Title: ${group.title || latest.title || "Unknown media"}`,
    `Media type: ${group.mediaType || latest.mediaType || "unknown"}`,
    `Recorded events: ${events.length || Number(group.eventCount) || 0}`,
    `Latest activity: ${logTimestamp(group.timestamp || group.latestTimestamp || latest.timestamp)}`,
    "",
  ];
  for (const [index, event] of events.entries()) {
    lines.push(`===== Event ${index + 1} of ${events.length} =====`, buildSyncActivityLog(event, ctx).trim(), "");
  }
  return `${lines.join("\n")}\n`;
}

function historyEntryMarkup(entry = {}, groupKey = "", ctx = {}) {
  const {
    activityTargetStates,
    activitySourceInfo,
    activityPlatform,
    platformIcon,
    mediaHrefFor,
    isFailed,
    isAwaitingBulkRetry,
    feedbackHtml,
    entryActionMarkup,
    logOptions,
  } = ctx;

  const id = entry.id != null ? String(entry.id) : "";
  const targets = typeof activityTargetStates === "function" ? activityTargetStates(entry) : [];
  const hasIssues = typeof isFailed === "function"
    ? Boolean(isFailed(entry))
    : targets.some((target) => target.status === "error");
  const awaiting = typeof isAwaitingBulkRetry === "function" && isAwaitingBulkRetry(entry);
  const historicalIssue = entry.isLatestForItem === false && hasIssues;
  const tone = awaiting ? "pending" : entryStatusTone(entry, targets, hasIssues);
  const statusText = awaiting
    ? "Waiting to retry"
    : plainStatusLabel(entry.isLatestForItem === false ? "historical" : entry.status, { hasIssues });
  const source = typeof activitySourceInfo === "function"
    ? activitySourceInfo(entry)
    : defaultSourceInfo(entry, activityPlatform);
  const sourceIcon = typeof platformIcon === "function"
    ? platformIcon(source, "sync-target-chip-icon")
    : "";
  const href = typeof mediaHrefFor === "function" ? mediaHrefFor(entry) : "";
  const isEpisode = String(entry.mediaType || "").trim().toLowerCase() === "episode";
  const entryTitle = isEpisode && entry.title
    ? entry.title
    : plainActionLabel(entry);
  const plainSummary = isTraktEpisodeNotFound(entry)
    ? "Trakt couldn’t match this show. Choose the right show and Plekt will retry automatically."
    : plainActivitySummary(entry, targets);
  const actions = typeof entryActionMarkup === "function" ? entryActionMarkup(entry, groupKey).trim() : "";
  const feedback = typeof feedbackHtml === "function" ? feedbackHtml(id) : "";

  const routeHtml = targets.length
    ? `<span class="sync-activity-route-source" title="${escapeAttribute(source.tooltip || source.name)}">${sourceIcon}<span>${escapeHtml(source.name)}</span></span><span class="sync-activity-route-arrow" aria-hidden="true">→</span><div class="sync-target-chips">${targetResultsMarkup(entry, targets, { activityPlatform, platformIcon, showSkipReasons: true })}</div>`
    : `<span class="sync-activity-route-source" title="${escapeAttribute(source.tooltip || source.name)}">${sourceIcon}<span>${escapeHtml(source.name)}</span></span>`;

  const techText = buildSyncActivityLog(entry, logOptions).trim();
  const isHistorical = entry.isLatestForItem === false;

  return `
    <div class="sync-activity-entry${isHistorical ? " is-historical" : ""}${awaiting ? " is-awaiting-retry" : ""}" data-sync-activity-entry-id="${escapeAttribute(id)}" data-status="${escapeAttribute(tone)}">
      <div class="sync-activity-entry-top">
        <div class="sync-activity-entry-title-wrap">
          <span class="sync-status-dot sync-status-dot--${tone}" aria-hidden="true"></span>
          ${href && isEpisode
            ? `<button type="button" class="sync-activity-row-title sync-activity-entry-title" data-media-href="${escapeAttribute(href)}">${escapeHtml(entryTitle)}</button>`
            : `<strong class="sync-activity-entry-title">${escapeHtml(entryTitle)}</strong>`}
          <span class="sync-issue-item-badge">${escapeHtml(plainActionLabel(entry))}</span>
          ${isHistorical ? '<span class="sync-issue-item-badge sync-issue-item-badge--muted">Earlier attempt</span>' : ""}
        </div>
        <div class="sync-activity-entry-meta">
          <time>${escapeHtml(formatDate(entry.timestamp))}</time>
          <span class="sync-activity-status-pill" data-tone="${escapeAttribute(tone)}">${escapeHtml(statusText)}</span>
        </div>
      </div>
      <div class="sync-activity-group-route">${routeHtml}</div>
      ${plainSummary ? `<p class="sync-activity-entry-summary">${escapeHtml(plainSummary)}</p>` : ""}
      ${historicalIssue ? '<p class="sync-activity-entry-summary is-muted">Older attempt — only the latest update for this item can be retried.</p>' : ""}
      ${awaiting ? '<p class="sync-activity-entry-summary is-muted" role="status">Waiting in the retry queue.</p>' : ""}
      ${feedback}
      <div class="sync-activity-entry-footer">
        ${actions ? `<div class="sync-activity-entry-actions">${actions}</div>` : "<span></span>"}
        <details class="sync-tech-details">
          <summary>Technical details</summary>
          <pre class="sync-activity-log">${escapeHtml(techText)}</pre>
        </details>
      </div>
    </div>`;
}

export function renderGroupDetailMarkup(groupKey, payload = {}, ctx = {}) {
  const {
    failedOnly = false,
    mediaHrefFor,
    isFailed,
    syncActivityIssueMarkup,
  } = ctx;

  const group = payload?.group || {};
  const pagination = payload?.pagination || {};
  const loadedEvents = Array.isArray(payload?.events) ? payload.events : [];
  const latestOnly = payload?.latestOnly !== false;
  const currentEvents = loadedEvents.filter((entry) => entry?.isLatestForItem !== false);
  const currentIssueEvents = currentEvents.filter((entry) => (typeof isFailed === "function" ? isFailed(entry) : false));
  const currentCleanEvents = currentEvents.filter((entry) => !(typeof isFailed === "function" ? isFailed(entry) : false));
  const historicalEvents = latestOnly
    ? []
    : loadedEvents.filter((entry) => entry?.isLatestForItem === false);

  const currentResultCount = currentEvents.length || Math.max(Number(group.currentItemCount) || 0, 0);
  const totalCount = Math.max(Number(group.eventCount) || 0, Number(pagination.total) || 0, currentResultCount);
  const href = typeof mediaHrefFor === "function" ? mediaHrefFor(groupLatestEntry(group)) : "";
  const badge = mediaTypeBadge(group.mediaType || groupLatestEntry(group).mediaType);
  const mediaLabel = badge === "TV" ? "Open show" : badge === "Movie" ? "Open movie" : "Open title";
  const title = group.title || groupLatestEntry(group).title || "Sync activity";

  const pinnedMarkup = currentIssueEvents.length && typeof syncActivityIssueMarkup === "function"
    ? `<div class="sync-activity-detail-section"><h4 class="sync-activity-detail-heading">Needs attention (${currentIssueEvents.length})</h4><div class="sync-activity-current-issue-list">${currentIssueEvents.map((entry) => syncActivityIssueMarkup(entry, groupKey)).join("")}</div></div>`
    : "";

  let cleanMarkup = "";
  if (!failedOnly && currentCleanEvents.length) {
    const cleanRows = currentCleanEvents.map((entry) => historyEntryMarkup(entry, groupKey, ctx)).join("");
    if (currentIssueEvents.length && currentCleanEvents.length > INLINE_CLEAN_LIMIT) {
      cleanMarkup = `
        <details class="sync-issue-more">
          <summary>Show ${currentCleanEvents.length} completed updates</summary>
          <div class="sync-activity-detail-items">${cleanRows}</div>
        </details>`;
    } else {
      cleanMarkup = `<div class="sync-activity-detail-items">${cleanRows}</div>`;
    }
  } else if (!currentIssueEvents.length && !currentCleanEvents.length) {
    cleanMarkup = '<div class="empty-log"><b>No updates recorded</b><span>Refresh the page to check again.</span></div>';
  }

  const hasEarlierActivity = totalCount > currentResultCount || !latestOnly || Boolean(pagination.hasNext);
  let earlierMarkup = "";
  if (hasEarlierActivity) {
    const earlierCount = Math.max(totalCount - currentResultCount, historicalEvents.length);
    const olderButton = pagination.hasNext
      ? `<button class="button-ghost button-small sync-activity-group-more" type="button" data-sync-activity-group-more="${escapeAttribute(groupKey)}" data-sync-activity-group-page="${Number(pagination.page || 1) + 1}" data-sync-activity-group-latest-only="0">Load older updates</button>`
      : "";
    earlierMarkup = `
      <div class="sync-activity-earlier-wrap">
        <button type="button" class="button-ghost button-small sync-activity-earlier-toggle" data-sync-activity-group-key="${escapeAttribute(groupKey)}" data-sync-activity-group-view="${latestOnly ? "history" : "latest"}" aria-expanded="${latestOnly ? "false" : "true"}">${latestOnly ? `Earlier activity (${earlierCount})` : "Hide earlier activity"}</button>
        ${!latestOnly ? `
          <div class="sync-activity-earlier-list">
            ${historicalEvents.length
              ? `${historicalEvents.map((entry) => historyEntryMarkup(entry, groupKey, ctx)).join("")}${olderButton}`
              : `<div class="empty-log"><b>No older updates</b><span>No earlier sync attempts were recorded for this title.</span></div>${olderButton}`}
          </div>` : ""}
      </div>`;
  }

  return `
    <div class="sync-activity-detail-header">
      <div class="sync-activity-detail-meta">
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(formatCount(totalCount, "update"))}</span>
      </div>
      <div class="sync-activity-detail-actions">
        ${href ? `<button type="button" class="button-ghost button-small" data-media-href="${escapeAttribute(href)}">${escapeHtml(mediaLabel)}</button>` : ""}
        <button type="button" class="button-ghost button-small sync-activity-download" data-sync-activity-download="${escapeAttribute(groupKey)}">Download log</button>
      </div>
    </div>
    ${failedOnly ? "" : simklEpisodeOrderGuidance(currentEvents, groupKey)}
    ${pinnedMarkup}
    ${cleanMarkup}
    ${earlierMarkup}`;
}

export function activityGroupRowMarkup(group = {}, ctx = {}) {
  const {
    failedOnly = false,
    activityTargetStates,
    activitySourceInfo,
    activityPlatform,
    platformIcon,
    mediaHrefFor,
    groupTone,
    isFailed,
    isRetryable,
    isAwaitingBulkRetryGroup,
    retryingActivityIds,
    groupRetryProgress,
  } = ctx;

  const latest = groupLatestEntry(group);
  const targets = typeof activityTargetStates === "function" ? activityTargetStates(latest) : [];
  const awaitingRetry = typeof isAwaitingBulkRetryGroup === "function" && isAwaitingBulkRetryGroup(group);
  const groupKey = String(group.groupKey || latest.activityGroupKey || latest.id || "");
  const title = group.title || latest.title || "Unknown media";
  const badge = mediaTypeBadge(group.mediaType || latest.mediaType);
  const currentCount = Number.isFinite(Number(group.currentItemCount))
    ? Math.max(Number(group.currentItemCount), 0)
    : (Number(group.eventCount) || 1);
  const totalCount = Math.max(Number(group.eventCount) || currentCount, 1);
  const issueCount = Math.max(Number(group.problemCount ?? group.issueCount) || 0, 0);
  const latestIsIssue = typeof isFailed === "function" ? isFailed(latest) : targets.some((t) => t.status === "error");
  const tone = awaitingRetry
    ? "pending"
    : typeof groupTone === "function"
      ? groupTone(group)
      : issueCount > 0 || latestIsIssue
        ? "error"
        : Number(group.pendingCount || 0) > 0
          ? "pending"
          : entryStatusTone(latest, targets, false);

  const groupRetry = groupRetryProgress instanceof Map ? groupRetryProgress.get(groupKey) : null;
  const latestId = latest.id != null ? String(latest.id) : "";
  const retryingLatest = Boolean(retryingActivityIds instanceof Set && latestId && retryingActivityIds.has(latestId));
  const quickRetry = Boolean(
    !awaitingRetry
    && !groupRetry
    && latestId
    && !isTraktEpisodeNotFound(latest)
    && (typeof isRetryable === "function" ? isRetryable(latest) : false),
  );
  const statusText = retryingLatest
    ? "Retrying…"
    : groupRetry
      ? "Retrying show…"
      : plainStatusLabel(issueCount > 0 ? "error" : latest.status, {
        hasIssues: issueCount > 0 || latestIsIssue,
        awaitingRetry,
      });

  const href = typeof mediaHrefFor === "function" ? mediaHrefFor(latest) : "";
  const source = typeof activitySourceInfo === "function"
    ? activitySourceInfo(latest)
    : defaultSourceInfo(latest, activityPlatform);
  const sourceIcon = typeof platformIcon === "function"
    ? platformIcon(source, "sync-target-chip-icon")
    : "";

  const routeTargets = issueCount > 0 && !latestIsIssue
    ? `<span class="sync-activity-target sync-activity-target--empty" data-status="error">${escapeHtml(formatCount(issueCount, "item"))} need attention — open for details</span>`
    : `<div class="sync-target-chips">${targetResultsMarkup(latest, targets, { activityPlatform, platformIcon, failedOnly, showSkipReasons: true })}</div>`;

  const routeHtml = targets.length || (issueCount > 0 && !latestIsIssue)
    ? `<span class="sync-activity-route-source" title="${escapeAttribute(source.tooltip || source.name)}">${sourceIcon}<span>${escapeHtml(source.name)}</span></span><span class="sync-activity-route-arrow" aria-hidden="true">→</span>${routeTargets}`
    : `<span class="sync-activity-route-source" title="${escapeAttribute(source.tooltip || source.name)}">${sourceIcon}<span>${escapeHtml(source.name)}</span></span>`;

  const plainSummary = issueCount > 0 && !latestIsIssue
    ? ""
    : isTraktEpisodeNotFound(latest)
      ? "Trakt couldn’t match this show — open to fix match or ignore."
      : plainActivitySummary(latest, targets);
  const timeStamp = activityGroupTimestamp(group);
  const titleEl = href
    ? `<button class="sync-activity-row-title sync-activity-group-title" type="button" data-media-href="${escapeAttribute(href)}" title="Open ${escapeAttribute(title)}">${escapeHtml(title)}</button>`
    : `<strong class="sync-activity-row-title sync-activity-row-title-static">${escapeHtml(title)}</strong>`;

  return `
    <article class="sync-activity-row sync-activity-group-row${awaitingRetry ? " sync-activity-group-row--awaiting-retry" : ""}" data-tone="${escapeAttribute(tone)}" data-activity-group-key="${escapeAttribute(groupKey)}" role="button" tabindex="0" aria-expanded="false"${awaitingRetry ? ' aria-busy="true"' : ""}>
      <div class="sync-activity-group-main">
        <div class="sync-activity-group-title-line">
          ${titleEl}
          ${badge ? `<span class="sync-issue-item-badge">${escapeHtml(badge)}</span>` : ""}
          ${timeStamp ? `<time class="sync-activity-group-time">${escapeHtml(formatDate(timeStamp))}</time>` : ""}
        </div>
        <div class="sync-activity-group-route">${routeHtml}</div>
        ${plainSummary ? `<p class="sync-activity-group-summary">${escapeHtml(plainSummary)}</p>` : ""}
      </div>
      <div class="sync-activity-group-aside">
        ${quickRetry ? `<button type="button" class="button-primary button-small" data-sync-activity-retry-inline="${escapeAttribute(latestId)}" ${retryingLatest ? 'disabled aria-busy="true"' : ""}>${retryingLatest ? "Retrying…" : "Retry"}</button>` : ""}
        <span class="sync-activity-status-pill" data-tone="${escapeAttribute(tone)}">${escapeHtml(statusText)}</span>
        ${issueCount > 0 ? `<span class="sync-activity-group-issue-count">${escapeHtml(formatCount(issueCount, "issue"))}</span>` : ""}
        ${totalCount > 1 ? `<span class="sync-activity-group-count">${escapeHtml(formatCount(totalCount, "update"))}</span>` : ""}
        <span class="sync-activity-group-chevron" aria-hidden="true">›</span>
      </div>
      <div class="sync-activity-group-detail hidden" data-sync-activity-group-detail></div>
    </article>`;
}

function rowFromMarkup(markup) {
  const template = document.createElement("template");
  template.innerHTML = String(markup || "").trim();
  return template.content.firstElementChild;
}

export function patchActivityRows(container, rows = [], {
  renderRow,
  rowKeyFor,
  expandedKeys = new Set(),
  paused = false,
} = {}) {
  if (!container) return;
  for (const child of [...container.children]) {
    if (!child.classList.contains("sync-activity-group-row")) child.remove();
  }
  const existing = new Map(
    [...container.querySelectorAll(".sync-activity-group-row")]
      .map((row) => [row.dataset.activityGroupKey, row]),
  );
  const firstRects = new Map(
    [...existing.values()].map((row) => [row.dataset.activityGroupKey, row.getBoundingClientRect()]),
  );
  const nextKeys = new Set();
  const nextRows = [];

  for (const group of rows) {
    const latest = groupLatestEntry(group);
    const key = String(group.groupKey || latest.activityGroupKey || "");
    if (!key) continue;
    nextKeys.add(key);
    const previous = existing.get(key);
    const rowKey = typeof rowKeyFor === "function" ? rowKeyFor(group) : "";
    let row = previous;
    if (!row || row.dataset.syncActivityRowKey !== rowKey) {
      row = rowFromMarkup(renderRow(group));
      if (!row) continue;
      row.dataset.syncActivityRowKey = rowKey;
      const wasExpanded = expandedKeys.has(key) || previous?.getAttribute("aria-expanded") === "true";
      if (wasExpanded) {
        row.setAttribute("aria-expanded", "true");
        const previousDetail = previous?.querySelector("[data-sync-activity-group-detail]");
        const nextDetail = row.querySelector("[data-sync-activity-group-detail]");
        if (previousDetail && nextDetail) {
          nextDetail.innerHTML = previousDetail.innerHTML;
          nextDetail.classList.toggle("hidden", previousDetail.classList.contains("hidden"));
        }
      }
      if (previous) previous.replaceWith(row);
      else if (!paused && !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
        row.classList.add("sync-activity-row--entering");
        window.setTimeout(() => row.classList.remove("sync-activity-row--entering"), 260);
      }
    }
    nextRows.push(row);
  }

  for (const [key, row] of existing) {
    if (!nextKeys.has(key)) row.remove();
  }

  let nextPosition = container.firstElementChild;
  for (const row of nextRows) {
    if (row === nextPosition) {
      nextPosition = nextPosition.nextElementSibling;
      continue;
    }
    container.insertBefore(row, nextPosition);
  }

  const reducedMotion = paused || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  for (const row of nextRows) {
    const first = firstRects.get(row.dataset.activityGroupKey);
    if (!first || reducedMotion || typeof row.animate !== "function") continue;
    const last = row.getBoundingClientRect();
    const deltaY = first.top - last.top;
    if (Math.abs(deltaY) > 1) {
      row.animate(
        [{ transform: `translateY(${deltaY}px)` }, { transform: "translateY(0)" }],
        { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
    }
  }
}

const DEFAULT_PAGINATION = {
  page: 1,
  limit: 25,
  total: 0,
  totalPages: 1,
  from: 0,
  to: 0,
  hasPrevious: false,
  hasNext: false,
};

let historyHooks = {};
let bulkRetryPollTimer = null;
let bulkRetryProgress = null;
let bulkRetryQueueIds = new Set();
let bulkRetryQueueGroupKeys = new Map();
let lastActivityPaginationKey = "";
const groupEventCache = new Map();
const groupEventLoading = new Set();
const groupEventView = new Map();

export function configureHistoryHooks(nextHooks = {}) {
  historyHooks = { ...historyHooks, ...nextHooks };
}

function authHeaders() {
  return buildAuthHeaders(state.token);
}

function renderSnapshot(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

function groupEventCacheKey(groupKey, latestOnly = true) {
  return `${String(groupKey || "")}\u0000${latestOnly ? "latest" : "history"}`;
}

function isLatestOnlyValue(value, fallback = true) {
  if (value == null || value === "") return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return ["1", "true", "latest", "current"].includes(String(value).trim().toLowerCase());
}

export function clearGroupEventCache(groupKey) {
  const prefix = `${String(groupKey || "")}\u0000`;
  for (const key of groupEventCache.keys()) {
    if (key.startsWith(prefix)) groupEventCache.delete(key);
  }
}

export function clearHistoryCaches() {
  groupEventCache.clear();
  groupEventLoading.clear();
  groupEventView.clear();
  lastActivityPaginationKey = "";
}

export function resetBulkRetryState() {
  stopBulkRetryPoll();
  bulkRetryProgress = null;
  bulkRetryQueueIds = new Set();
  bulkRetryQueueGroupKeys = new Map();
}

export function getBulkRetryProgress() {
  return bulkRetryProgress;
}

export function hasGroupCachedEvents(groupKey, id) {
  const cached = groupEventCache.get(groupEventCacheKey(groupKey, true));
  return Boolean(cached && id && (cached.events || []).some((e) => String(e.id) === String(id)));
}

export function getGroupCachedEvents(groupKey) {
  return groupEventCache.get(groupEventCacheKey(groupKey, true));
}

export function currentActivityGroup(groupKey) {
  const key = String(groupKey || "");
  const live = (state.syncActivity || []).find((group) => String(group.groupKey || "") === key);
  if (live) return live;
  for (const cached of groupEventCache.values()) {
    if (String(cached?.group?.groupKey || "") === key) return cached.group;
  }
  return null;
}

export function isAwaitingBulkRetryId(id) {
  const key = id != null ? String(id) : "";
  if (!bulkRetryProgress?.total || !key || !bulkRetryQueueIds.size || !bulkRetryQueueIds.has(key)) return false;
  if (bulkRetryProgress.completedIds?.has(key)) return false;
  if (!bulkRetryProgress.completedIds?.size && bulkRetryProgress.index > 0) {
    const position = [...bulkRetryQueueIds].indexOf(key);
    if (position >= 0 && position < bulkRetryProgress.index) return false;
  }
  return true;
}

export function isAwaitingBulkRetry(entry = {}) {
  return Boolean(historyHooks.isRetryable?.(entry)) && isAwaitingBulkRetryId(entry.id);
}

export function isAwaitingBulkRetryGroup(group = {}) {
  if (!bulkRetryProgress?.total || Number(group.problemCount || 0) <= 0 || !bulkRetryQueueGroupKeys.size) return false;
  const groupKey = String(group.groupKey || groupLatestEntry(group).activityGroupKey || "");
  if (!groupKey) return false;
  for (const [id, candidateGroupKey] of bulkRetryQueueGroupKeys.entries()) {
    if (candidateGroupKey === groupKey && isAwaitingBulkRetryId(id)) return true;
  }
  return false;
}

export function bulkRetrySnapshotKey() {
  return renderSnapshot({
    progress: bulkRetryProgress ? { index: bulkRetryProgress.index, total: bulkRetryProgress.total, done: [...(bulkRetryProgress.completedIds || [])].sort() } : null,
    queueIds: [...bulkRetryQueueIds].sort(),
    groupKeys: [...bulkRetryQueueGroupKeys.entries()],
  });
}

function logFilename(entry = {}) {
  const safeTitle = String(entry.title || "media")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "media";
  const stamp = Number(entry.timestamp) > 0 ? new Date(Number(entry.timestamp)).toISOString().replace(/[:.]/g, "-") : "unknown-time";
  return `${safeTitle}-sync-${stamp}.log`;
}

export async function requestActivityGroupPage(groupKey, page = 1, limit = 200, latestOnly = true) {
  const url = new URL("/api/sync-activity/group", window.location.origin);
  url.searchParams.set("key", String(groupKey || ""));
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("page", String(Math.max(Number(page) || 1, 1)));
  if (latestOnly) url.searchParams.set("latest", "1");
  const response = await fetch(url, { headers: authHeaders(), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not load activity details (${response.status})`);
  return body;
}

function cacheActivityGroupPage(groupKey, body, append = false, latestOnly = isLatestOnlyValue(body?.latestOnly, true)) {
  const key = String(groupKey || "");
  const cacheKey = groupEventCacheKey(key, latestOnly);
  const previous = groupEventCache.get(cacheKey);
  const incoming = Array.isArray(body?.events) ? body.events : [];
  const events = append
    ? [...(previous?.events || []), ...incoming.filter((event) => !(previous?.events || []).some((item) => String(item.id) === String(event.id)))]
    : incoming;
  const cached = {
    group: body?.group || previous?.group || currentActivityGroup(key),
    events,
    pagination: body?.pagination || previous?.pagination || { page: 1, total: events.length, totalPages: 1, hasNext: false },
    latestOnly: Boolean(latestOnly),
  };
  groupEventCache.set(cacheKey, cached);
  return cached;
}

export async function loadActivityGroupPage(groupKey, { page = 1, force = false, latestOnly = true } = {}) {
  const key = String(groupKey || "");
  if (!key) throw new Error("Sync activity group is missing");
  const cacheKey = groupEventCacheKey(key, latestOnly);
  const cached = groupEventCache.get(cacheKey);
  if (!force && Number(page) === 1 && cached) return cached;
  const body = await requestActivityGroupPage(key, page, 200, latestOnly);
  return cacheActivityGroupPage(key, body, Number(page) > 1 && !force, latestOnly);
}

export async function downloadSyncActivityLog(groupKey) {
  const group = currentActivityGroup(groupKey);
  if (!group) return false;
  const first = await requestActivityGroupPage(groupKey, 1, 500, false);
  const events = [...(Array.isArray(first.events) ? first.events : [])];
  const totalPages = Math.max(Number(first.pagination?.totalPages) || 1, 1);
  for (let page = 2; page <= totalPages; page += 1) {
    const body = await requestActivityGroupPage(groupKey, page, 500, false);
    for (const event of Array.isArray(body.events) ? body.events : []) {
      if (!events.some((item) => String(item.id) === String(event.id))) events.push(event);
    }
  }
  const logText = buildSyncActivityGroupLog(first.group || group, events, historyHooks.logOptions?.() || {});
  const blob = new Blob([logText], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = logFilename({ title: (first.group || group).title, timestamp: (first.group || group).timestamp });
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
  return true;
}

export function toggleSyncActivityRowLog(row) {
  if (!row) return false;
  const detail = row.querySelector("[data-sync-activity-group-detail]");
  const groupKey = String(row.dataset.activityGroupKey || "");
  if (!detail || !groupKey) return false;
  if (row.getAttribute("aria-expanded") === "true") {
    detail.classList.add("hidden");
    row.setAttribute("aria-expanded", "false");
    return true;
  }
  row.setAttribute("aria-expanded", "true");
  detail.classList.remove("hidden");
  const latestOnly = groupEventView.get(groupKey) !== "history";
  const cached = groupEventCache.get(groupEventCacheKey(groupKey, latestOnly));
  const current = currentActivityGroup(groupKey);
  const cachedTime = Number(cached?.group?.timestamp || cached?.group?.latest?.timestamp || 0);
  const currentTime = Number(current?.timestamp || current?.latest?.timestamp || 0);
  const cacheFresh = cached && (!current || cachedTime > currentTime || (cachedTime === currentTime && Number(cached?.group?.latest?.id || 0) >= Number(current?.latest?.id || 0)));
  const ctx = historyHooks.detailContext?.() || {};
  if (cacheFresh) {
    detail.innerHTML = renderGroupDetailMarkup(groupKey, cached, ctx);
    return true;
  }
  detail.innerHTML = '<div class="empty-log"><b>Loading updates…</b><span>Fetching the latest results for this title.</span></div>';
  if (!groupEventLoading.has(groupKey)) {
    groupEventLoading.add(groupKey);
    loadActivityGroupPage(groupKey, { force: Boolean(cached), latestOnly })
      .then((payload) => {
        if (row.getAttribute("aria-expanded") === "true") detail.innerHTML = renderGroupDetailMarkup(groupKey, payload, historyHooks.detailContext?.() || ctx);
      })
      .catch((error) => {
        if (row.getAttribute("aria-expanded") === "true") {
          detail.innerHTML = `<div class="empty-log"><b>Couldn’t load activity details</b><span>${escapeHtml(error.message || "Refresh the page and try again.")}</span></div>`;
        }
      })
      .finally(() => groupEventLoading.delete(groupKey));
  }
  return true;
}

export async function setSyncActivityGroupView(groupKey, latestOnly = true) {
  const key = String(groupKey || "");
  if (!key) return false;
  const currentLatestOnly = isLatestOnlyValue(latestOnly, true);
  groupEventView.set(key, currentLatestOnly ? "latest" : "history");
  const row = [...(elements.syncActivityRows?.querySelectorAll(".sync-activity-group-row") || [])]
    .find((candidate) => candidate.dataset.activityGroupKey === key);
  const detail = row?.querySelector("[data-sync-activity-group-detail]");
  if (!row || !detail || row.getAttribute("aria-expanded") !== "true") return true;
  detail.innerHTML = '<div class="empty-log"><b>Loading updates…</b></div>';
  const payload = await loadActivityGroupPage(key, { force: true, latestOnly: currentLatestOnly });
  if (row.getAttribute("aria-expanded") === "true") detail.innerHTML = renderGroupDetailMarkup(key, payload, historyHooks.detailContext?.() || {});
  return true;
}

export async function loadOlderSyncActivityGroup(groupKey, page, latestOnly = true) {
  const key = String(groupKey || "");
  const currentLatestOnly = isLatestOnlyValue(latestOnly, groupEventView.get(key) !== "history");
  groupEventView.set(key, currentLatestOnly ? "latest" : "history");
  const payload = await loadActivityGroupPage(key, { page: Math.max(Number(page) || 1, 1), latestOnly: currentLatestOnly });
  const row = [...(elements.syncActivityRows?.querySelectorAll(".sync-activity-group-row") || [])]
    .find((candidate) => candidate.dataset.activityGroupKey === key);
  if (row?.getAttribute("aria-expanded") === "true") {
    row.querySelector("[data-sync-activity-group-detail]").innerHTML = renderGroupDetailMarkup(key, payload, historyHooks.detailContext?.() || {});
  }
  return payload;
}

export function renderSyncActivityPagination() {
  const container = elements.syncActivityPagination;
  if (!container) return;
  const pagination = { ...DEFAULT_PAGINATION, ...(state.syncActivityPagination || {}) };
  const total = Math.max(Number(pagination.total) || 0, 0);
  const totalPages = Math.max(Number(pagination.totalPages) || 1, 1);
  const page = Math.min(Math.max(Number(pagination.page) || 1, 1), totalPages);
  const from = total ? Math.max(Number(pagination.from) || ((page - 1) * pagination.limit + 1), 1) : 0;
  const to = total ? Math.max(Number(pagination.to) || Math.min(page * pagination.limit, total), from) : 0;
  const key = renderSnapshot({ total, totalPages, page, from, to, hasPrevious: Boolean(pagination.hasPrevious), hasNext: Boolean(pagination.hasNext), loading: Boolean(state.syncActivityLoading) });
  if (key === lastActivityPaginationKey) return;
  lastActivityPaginationKey = key;

  container.classList.toggle("hidden", totalPages <= 1 || !total);
  if (elements.syncActivityPageRange) elements.syncActivityPageRange.textContent = total ? `Showing ${from}–${to} of ${total}` : "Showing 0–0 of 0";
  if (elements.syncActivityPageLabel) elements.syncActivityPageLabel.textContent = `Page ${page} of ${totalPages}`;
  if (elements.syncActivityPageNumbers) {
    elements.syncActivityPageNumbers.innerHTML = paginationItems(page, totalPages).map((item) => {
      if (item === "ellipsis") return '<span class="sync-activity-page-ellipsis" aria-hidden="true">&hellip;</span>';
      const current = item === page;
      return `<button class="button-ghost sync-activity-page-number ${current ? "is-current" : ""}" type="button" data-sync-activity-page="${item}" ${current ? 'aria-current="page" disabled' : `aria-label="Go to page ${item}"`}>${item}</button>`;
    }).join("");
  }
  if (elements.syncActivityPrevious) elements.syncActivityPrevious.disabled = Boolean(state.syncActivityLoading) || !pagination.hasPrevious;
  if (elements.syncActivityNext) elements.syncActivityNext.disabled = Boolean(state.syncActivityLoading) || !pagination.hasNext;
}

export async function fetchAllRetryableSyncActivityIds() {
  const latestByItem = new Map();
  bulkRetryQueueGroupKeys = new Map();
  const loweredSearch = (state.syncActivitySearch || "").trim().toLowerCase();
  for (let page = 1; ; page += 1) {
    const url = new URL("/api/sync-history", window.location.origin);
    url.searchParams.set("limit", "200");
    url.searchParams.set("page", String(page));
    const response = await fetch(url, { headers: authHeaders(), cache: "no-store" });
    if (!response.ok) break;
    const body = await response.json().catch(() => null);
    const history = Array.isArray(body?.history) ? body.history : [];
    for (const entry of history) {
      const itemKey = String(entry.activityItemKey || "").trim()
        || `${String(entry.mediaType || "unknown").toLowerCase()}|${String(entry.title || "").trim().toLowerCase()}|${String(entry.rawPayloadDebug?.season ?? "")}|${String(entry.rawPayloadDebug?.episode ?? "")}`;
      const current = latestByItem.get(itemKey);
      const entryTime = Number(entry.timestamp || entry.createdAt || 0) || 0;
      const currentTime = Number(current?.timestamp || current?.createdAt || 0) || 0;
      if (!current || entryTime > currentTime || (entryTime === currentTime && Number(entry.id) > Number(current?.id))) {
        latestByItem.set(itemKey, entry);
      }
    }
    const totalPages = Math.max(Number(body?.pagination?.totalPages) || 1, 1);
    if (!history.length || page >= totalPages) break;
  }
  const retryable = [...latestByItem.values()].filter((entry) => {
    if (historyHooks.isRetryable && !historyHooks.isRetryable(entry)) return false;
    if (!loweredSearch) return true;
    const sourceName = historyHooks.sourceName?.(entry) || "";
    const haystack = [entry.mediaType, entry.title, entry.source, sourceName, entry.status, entry.details, entry.action, JSON.stringify(entry.targetStates || [])].join(" ").toLowerCase();
    return haystack.includes(loweredSearch);
  });
  bulkRetryQueueGroupKeys = new Map(retryable.map((e) => [String(e.id || ""), String(e.activityGroupKey || "")]).filter(([id, g]) => id && g));
  return retryable.map((entry) => String(entry.id));
}

export function stopBulkRetryPoll() {
  if (bulkRetryPollTimer) window.clearTimeout(bulkRetryPollTimer);
  bulkRetryPollTimer = null;
}

function parseBulkRetryProgress(log = []) {
  let index = 0;
  let total = 0;
  const completedIds = new Set();
  for (const line of log) {
    const item = /^\[(\d+)\/(\d+)\]/.exec(line);
    if (item) {
      index = Math.max(index, Number(item[1]) || 0);
      total = Number(item[2]) || total;
      const match = /\[activityId=([^\]\s]+)\]/.exec(line);
      if (match) completedIds.add(match[1]);
    }
    const found = /^Found (\d+) failed/.exec(line);
    if (found) total = Number(found[1]);
  }
  return { index, total: total || bulkRetryQueueIds.size, completedIds };
}

async function pollRetryAllSyncActivity(onDone) {
  stopBulkRetryPoll();
  if (!state.token) return;
  let body;
  try {
    const response = await fetch("/api/sync-history/retry-all", { headers: authHeaders(), cache: "no-store" });
    if (response.status === 401 || response.status === 403) return;
    body = await response.json();
  } catch {
    if (state.token) bulkRetryPollTimer = window.setTimeout(() => pollRetryAllSyncActivity(onDone), 3000);
    return;
  }
  if (!state.token) return;
  if (body.active) {
    bulkRetryProgress = parseBulkRetryProgress(Array.isArray(body.log) ? body.log : []);
    historyHooks.renderSyncActivity?.();
    bulkRetryPollTimer = window.setTimeout(() => pollRetryAllSyncActivity(onDone), 2000);
    return;
  }
  bulkRetryProgress = null;
  bulkRetryQueueIds = new Set();
  bulkRetryQueueGroupKeys = new Map();
  historyHooks.invalidateAll?.();
  await historyHooks.loadSyncActivity?.({ force: true, page: 1 }).catch(() => {});
  historyHooks.renderSyncActivity?.();
  if (typeof onDone === "function") onDone(body.result || null);
}

export async function startRetryAllSyncActivity(onDone, queueIds = [], scoped = false) {
  const response = await fetch("/api/sync-history/retry-all", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(scoped ? { selectedIds: queueIds } : {}),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Retry all failed (${response.status})`);
  bulkRetryQueueIds = new Set((Array.isArray(queueIds) ? queueIds : []).map((id) => String(id)));
  bulkRetryProgress = { index: 0, total: bulkRetryQueueIds.size, completedIds: new Set() };
  historyHooks.renderSyncActivity?.();
  pollRetryAllSyncActivity(onDone);
}

export async function resumeRetryAllSyncActivityIfRunning() {
  if (bulkRetryPollTimer) return;
  try {
    const response = await fetch("/api/sync-history/retry-all", { headers: authHeaders(), cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!body?.active) {
      bulkRetryProgress = null;
      bulkRetryQueueIds = new Set();
      bulkRetryQueueGroupKeys = new Map();
      return;
    }
    bulkRetryProgress = parseBulkRetryProgress(Array.isArray(body.log) ? body.log : []);
    historyHooks.renderSyncActivity?.();
    (Array.isArray(body.selectedIds) ? Promise.resolve(body.selectedIds) : fetchAllRetryableSyncActivityIds())
      .then((ids) => {
        bulkRetryQueueIds = new Set(ids.map((id) => String(id)));
        historyHooks.renderSyncActivity?.();
      }).catch(() => {});
    pollRetryAllSyncActivity();
  } catch {
    // Next periodic refresh retries automatically.
  }
}
