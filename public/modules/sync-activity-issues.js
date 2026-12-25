import { buildAuthHeaders } from "./auth.js?v=2.7.1.1.1";
import { state } from "./state.js?v=2.7.1.1.1";
import { escapeAttribute, escapeHtml, formatDate, movieTmdbHref, showTitleFrom, tvShowTmdbHref, tvShowTvdbHref } from "./utils.js?v=2.7.1.1.1";
import {
  beginButtonBusy,
  describeDvdOrderWarning,
  extractShowAndEpisode,
  formatCount,
  hasSimklEpisodeOrderSkip,
  plainActionLabel,
  plainActivitySummary,
  plainDiagnosis,
  plainProviderLabel,
  plainTargetReason,
  plainTargetStatus,
} from "./sync-activity-copy.js?v=2.7.1.1.1";

const PENDING_STATUSES = new Set(["pending", "queued", "in_progress", "in progress", "checking"]);
const SIMKL_FULL_SYNC_URL = "/api/tracker-connections/simkl/full-sync";

const TRACKER_HISTORY_LINKS = {
  simkl: { href: "https://simkl.com/my/history/watch-history/", label: "Open Simkl history" },
  trakt: { href: "https://app.trakt.tv/history", label: "Open Trakt history" },
};

const selectedTrackerGroups = new Set();
const expandedTrackerGroups = new Set();
let pendingTrackerDetails = new Map();
let trackerReviewBusy = false;
let trackerReviewAction = "";
let trackerReviewStatus = "";
let trackerHoldOpen = false;
let simklReviewPending = false;

export function isTrackerHoldOpen() {
  return trackerHoldOpen;
}

export function setTrackerHoldOpen(open) {
  trackerHoldOpen = Boolean(open);
}

export function isTrackerReviewBusy() {
  return trackerReviewBusy;
}

export function getTrackerReviewStatus() {
  return trackerReviewStatus;
}

export function setTrackerReviewStatus(text = "") {
  trackerReviewStatus = String(text || "").trim();
}

export function syncActivityResultSummary(entry = {}) {
  const translated = plainActivitySummary(entry);
  return translated || entry.details || "";
}

export function simklEpisodeOrderGuidance(entries = [], groupKey = "") {
  if (!groupKey || !entries.some((entry) => entry?.action === "watched" && hasSimklEpisodeOrderSkip(entry))) return "";
  return `
    <div class="sync-activity-row-detail sync-activity-episode-order-guidance">
      <strong>Episodes skipped for Simkl because of alternate numbering</strong>
      <p>Check which skipped watches match episodes on Simkl, then choose which ones to send.</p>
      <div class="sync-activity-group-action-buttons"><button type="button" class="button-ghost" data-simkl-episode-order-review="${escapeAttribute(groupKey)}" aria-haspopup="dialog">Review Simkl updates</button></div>
    </div>`;
}

async function postSimklFullSync(path, payload) {
  const response = await fetch(SIMKL_FULL_SYNC_URL + path, {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (/^FULL_SYNC_(?:PLAN_(?:STALE|EXPIRED)|PREVIEW_REQUIRED)$/.test(body.code || "")) {
      throw new Error("The preview changed or expired. Open Review Simkl updates again to check the latest matches.");
    }
    throw new Error(body.error || "Could not complete the Simkl request.");
  }
  return body.fullSync;
}

function formatWatchedAt(value) {
  const date = new Date(value || "");
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function simklReviewItemMarkup(item) {
  const coordinate = item.season != null && item.episode != null
    ? `S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`
    : "";
  const detail = [coordinate, formatWatchedAt(item.watchedAt), item.reason].filter(Boolean).join(" · ");
  return `<label class="tracker-preview-item"><input type="checkbox" value="${escapeAttribute(item.id)}" ${item.selectable ? "checked" : "disabled"}><span><b>${escapeHtml(item.title)}</b>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</span></label>`;
}

async function showSimklEpisodeOrderReview(preview, openConfirmDialog) {
  const items = preview.items.filter((item) => item.side === "tracker");
  const hasSelectable = items.some((item) => item.selectable);
  const description = hasSelectable
    ? "Send the selected watches to Simkl with their saved dates."
    : items.length
      ? "No watches are ready to send."
      : "There are no skipped watches to review for this show.";
  const listId = `simkl-review-${preview.id}`;
  const selectedIds = () => [...(document.getElementById(listId)?.querySelectorAll("input:checked:not(:disabled)") || [])]
    .map((input) => input.value);
  const dialog = openConfirmDialog({
    title: "Review Simkl updates",
    mediaHtml: `<div class="confirm-modal-media-info"><p class="tracker-preview-note">${description}</p><div class="tracker-preview-groups" id="${escapeAttribute(listId)}">${items.map(simklReviewItemMarkup).join("")}</div></div>`,
    confirmLabel: hasSelectable ? "Send selected watches" : "Close",
    cancelLabel: "Cancel",
    pendingLabel: "Checking and queuing the watches…",
    runOnConfirm: hasSelectable ? async () => {
      const ids = selectedIds();
      if (!ids.length) return "Select at least one watch to send.";
      document.getElementById(listId)?.querySelectorAll("input").forEach((input) => { input.disabled = true; });
      const result = await postSimklFullSync("", { direction: "push", planId: preview.id, selectedIds: ids });
      if (!result?.runId) throw new Error("Plekt could not confirm that the Simkl updates were queued. Check Settings → Connections → Simkl.");
      document.dispatchEvent?.(new CustomEvent("plekt:full-sync-changed", { detail: { provider: "simkl" } }));
      return `Queued ${ids.length} ${ids.length === 1 ? "watch" : "watches"} for Simkl. Track progress in Settings → Connections → Simkl.`;
    } : undefined,
  });
  const list = document.getElementById(listId);
  const modal = list?.closest(".confirm-dialog");
  if (hasSelectable) {
    const confirm = modal?.querySelector(".confirm-dialog-confirm");
    if (confirm) list.addEventListener("change", () => { confirm.disabled = !selectedIds().length; });
    list?.querySelector("input:not(:disabled)")?.focus();
  } else {
    const cancel = modal?.querySelector(".confirm-dialog-cancel");
    if (cancel) cancel.hidden = true;
  }
  await dialog;
}

export function handleSimklEpisodeOrderReviewClick(event, { openConfirmDialog, setMessage } = {}) {
  const button = event.target.closest("[data-simkl-episode-order-review]");
  if (!button) return false;
  if (button.disabled || simklReviewPending || !openConfirmDialog) return true;
  const label = button.textContent;
  simklReviewPending = true;
  button.disabled = true;
  button.textContent = "Checking episodes…";
  button.setAttribute("aria-busy", "true");
  void postSimklFullSync("/compare", { activityGroupKey: button.dataset.simklEpisodeOrderReview })
    .then((fullSync) => {
      if (!fullSync?.preview?.id || !Array.isArray(fullSync.preview.items)) throw new Error("Could not load the Simkl preview.");
      button.textContent = label;
      button.removeAttribute("aria-busy");
      return showSimklEpisodeOrderReview(fullSync.preview, openConfirmDialog);
    })
    .catch((error) => setMessage?.(error.message || "Could not review the Simkl updates.", "error"))
    .finally(() => {
      simklReviewPending = false;
      button.disabled = false;
      button.textContent = label;
      button.removeAttribute("aria-busy");
    });
  return true;
}

export function isTraktEpisodeNotFound(entry = {}) {
  if (entry.isLatestForItem === false) return false;
  if (String(entry.mediaType || "").trim().toLowerCase() !== "episode") return false;
  return (entry.targetStates || []).some((target) => {
    const targetName = String(target?.target || target?.provider || "").trim().toLowerCase();
    const status = String(target?.status || "").trim().toLowerCase();
    const detail = `${target?.detail || target?.reason || ""} ${entry.details || ""}`;
    return targetName === "trakt" && ["error", "failed"].includes(status) && /not[_ -]?found/i.test(detail);
  });
}

function isAutoCheckTrackerItem(item = {}) {
  return item.source === "tracker_write" && item.automaticRecheck && !item.competing;
}

function activityTargetIssueList(targets = []) {
  return targets.filter((t) => t.status === "error");
}

function hasRetryableTarget(targets = []) {
  return targets.some((t) => t.retryable);
}

function isDismissibleEntry(entry = {}) {
  const id = entry.id != null ? String(entry.id).trim() : "";
  if (!id || id.startsWith("queued:") || entry.isLatestForItem === false) return false;
  const status = String(entry.status || "").toLowerCase();
  return ["error", "failed"].includes(status)
    || (status === "partial" && (entry.targetStates || []).some((t) => ["error", "failed"].includes(String(t?.status || "").toLowerCase())));
}

export function groupActivityWork(entries = [], targetsFor = () => [], isRetrying = () => false) {
  const groups = new Map();
  for (const entry of entries) {
    const targets = targetsFor(entry);
    const errors = activityTargetIssueList(targets);
    const active = Boolean(isRetrying(entry));
    const queued = targets.filter((t) => PENDING_STATUSES.has(t.status));
    const statusLower = String(entry.status || "").toLowerCase();
    const waiting = active
      || Boolean(entry.retryAt)
      || PENDING_STATUSES.has(statusLower)
      || (!errors.length && queued.length > 0 && !["failed", "error"].includes(statusLower));
    const affected = errors.length ? errors : queued;
    const singleTarget = affected.length === 1 ? affected[0] : null;
    const { showTitle, episodeCode, season, episode } = extractShowAndEpisode(entry);
    const mapping = entry.action === "mapping"
      && /DVD order mapping warning:\s*(plex|jellyfin|emby|silo|simkl|trakt) cannot safely match TVDB episode (\d+)\s*\(S(\d+)E(\d+)\)/i.exec(entry.details || "");
    const tvdbId = String(entry.rawPayloadDebug?.ids?.tvdb || "");
    const validTvdb = /^\d+$/.test(tvdbId) ? tvdbId : "";
    const traktMismatch = !waiting && isTraktEpisodeNotFound(entry);
    const name = mapping
      ? plainProviderLabel(mapping[1])
      : affected.map((t) => t.displayLabel || plainProviderLabel(t.provider)).filter(Boolean).join(", ");

    let fix;
    let key;
    let kind = "failure";
    if (waiting) {
      kind = "waiting";
      fix = {
        cause: "waiting",
        heading: active ? "Retry in progress" : entry.retryAt ? "Automatic retry scheduled" : "Waiting to sync",
        message: active
          ? "Retrying this update now."
          : entry.retryAt
            ? `Plekt will retry automatically at ${formatDate(entry.retryAt)}.`
            : "Waiting for a response from the connected apps.",
      };
      key = `waiting:${entry.activityGroupKey || entry.id}`;
    } else if (mapping && validTvdb) {
      kind = "order";
      const targetProvider = plainProviderLabel(mapping[1]);
      const warningCopy = describeDvdOrderWarning(entry.details);
      fix = {
        cause: "order",
        tvdb: validTvdb,
        heading: `${showTitle || "Show"} · Episode order mismatch on ${targetProvider}`,
        message: warningCopy?.cardMessage || `${targetProvider} couldn’t match using DVD order. Open Episode order and link the missing episode to its aired episode.`,
      };
      key = JSON.stringify(["order", validTvdb, mapping[1].toLowerCase()]);
    } else if (traktMismatch) {
      kind = "trakt_not_found";
      fix = {
        cause: "trakt_not_found",
        heading: `${showTitle || entry.title || "Show"} · Not found on Trakt`,
        message: "Trakt couldn’t match this show. Choose the right show and Plekt will retry the Trakt updates automatically.",
      };
      key = JSON.stringify(["trakt-not-found", entry.activityGroupKey || showTitle || entry.id]);
    } else if (entry.action === "progress") {
      kind = "progress";
      fix = {
        cause: "progress",
        heading: `${entry.title || "Title"} · Resume point didn’t sync${name ? ` to ${name}` : ""}`,
        message: "Compare the latest resume positions in Full Sync before making a change.",
        href: "/settings/sync#sync-tools-full-sync",
        label: "Compare in Full Sync",
      };
      key = `progress:${entry.id}`;
    } else if (singleTarget) {
      const diag = plainDiagnosis(singleTarget, entry.details);
      fix = diag;
      const identity = singleTarget.connectionId || singleTarget.serverId || (["trakt", "simkl"].includes(singleTarget.provider) ? singleTarget.provider : "");
      key = identity && diag.cause !== "unknown"
        ? JSON.stringify([singleTarget.provider, identity, diag.cause])
        : `item:${entry.id}`;
    } else {
      fix = {
        cause: "multi",
        heading: `${entry.title || "Sync update"}${name ? ` · ${name}` : ""}`,
        message: errors.length
          ? "One or more apps didn’t accept this update. Check each response below, then retry or dismiss."
          : "No response was recorded. Check Logs for details.",
        ...(errors.length ? {} : { href: "/settings/logs", label: "Open logs" }),
      };
      key = `item:${entry.id}`;
    }

    if (!groups.has(key)) {
      groups.set(key, {
        key,
        kind,
        name,
        waiting,
        fix,
        tvdb: validTvdb,
        showTitle,
        groupKey: String(entry.activityGroupKey || ""),
        season,
        episode,
        episodeCode,
        entries: [],
      });
    }
    const group = groups.get(key);
    group.entries.push(entry);
    if (!group.showTitle && showTitle) group.showTitle = showTitle;
    if (!group.groupKey && entry.activityGroupKey) group.groupKey = String(entry.activityGroupKey);
    if (!group.tvdb && validTvdb) group.tvdb = validTvdb;
  }
  return [...groups.values()];
}

function targetChipListMarkup(targets = [], { showDetails = false } = {}) {
  if (!targets.length) return "";
  return targets.map((t) => {
    const tone = t.status === "success" ? "success" : t.status === "error" ? "error" : "pending";
    const name = (t.displayLabel || plainProviderLabel(t.provider)) + (t.key?.endsWith(":progress") ? " (resume)" : "");
    const statusLabel = plainTargetStatus(t.status);
    const plainReason = plainTargetReason(t);
    const rawDetail = String(t.reason || t.detail || "").trim();
    const detail = showDetails ? rawDetail : plainReason;
    const title = [t.tooltip || name, statusLabel, rawDetail].filter(Boolean).join(" — ");
    return `<span class="sync-target-chip" data-status="${tone}" title="${escapeAttribute(title)}"><strong>${escapeHtml(name)}</strong><span>${escapeHtml(statusLabel)}${detail ? ` · ${escapeHtml(detail)}` : ""}</span></span>`;
  }).join("");
}

function renderTechDetails(entry = {}, targets = []) {
  const id = entry.id != null ? String(entry.id) : "";
  const source = plainProviderLabel(entry.source);
  const rawSummary = String(entry.details || "").trim();
  const targetLines = targets.length
    ? `<div class="sync-tech-targets">${targetChipListMarkup(targets, { showDetails: true })}</div>`
    : "";
  return `
    <details class="sync-tech-details" data-work-key="tech-${escapeAttribute(id)}">
      <summary>Technical details</summary>
      <div class="sync-tech-body">
        <div class="sync-tech-meta">${escapeHtml(formatDate(entry.timestamp))} · From ${escapeHtml(source)} · ${escapeHtml(plainActionLabel(entry))}${id ? ` · Record #${escapeHtml(id)}` : ""}</div>
        ${targetLines}
        ${rawSummary ? `<p class="sync-tech-raw">${escapeHtml(rawSummary)}</p>` : ""}
      </div>
    </details>`;
}

function renderWorkItemRow(entry = {}, group = {}, {
  targetsFor,
  mediaHrefFor,
  isRetrying,
  canRetry,
  feedbackFor,
  showTitlePrefix = false,
} = {}) {
  const id = entry.id != null ? String(entry.id) : "";
  const targets = targetsFor(entry);
  const errors = activityTargetIssueList(targets);
  const { showTitle, episodeCode } = extractShowAndEpisode(entry);
  const retrying = Boolean(isRetrying?.(entry));
  const traktMismatch = isTraktEpisodeNotFound(entry);
  const retryable = !group.waiting && !traktMismatch && Boolean(canRetry?.(entry)) && hasRetryableTarget(targets);
  const dismissible = !group.waiting && !traktMismatch && isDismissibleEntry(entry);
  const href = mediaHrefFor ? mediaHrefFor(entry) : "";
  const label = showTitlePrefix
    ? (entry.title || "Unknown title")
    : (episodeCode || entry.title || "Update");
  const titleEl = href
    ? `<button type="button" class="sync-activity-row-title sync-issue-item-title" data-media-href="${escapeAttribute(href)}">${escapeHtml(label)}</button>`
    : `<strong class="sync-issue-item-title">${escapeHtml(label)}</strong>`;
  const plainReasons = [...new Set(errors.map((t) => {
    const app = t.displayLabel || plainProviderLabel(t.provider);
    const reason = plainTargetReason(t);
    return reason ? `${app}: ${reason}` : app;
  }).filter(Boolean))];
  const summaryText = plainReasons.join(" · ") || plainActivitySummary(entry, targets);
  const feedback = feedbackFor?.(id);
  const buttons = [];
  if (traktMismatch && showTitle && !group.waiting) {
    const ids = entry.rawPayloadDebug?.ids || {};
    buttons.push(`<button type="button" class="button-ghost button-small" data-sync-activity-fix-match="${escapeAttribute(id)}" data-sync-activity-fix-match-title="${escapeAttribute(showTitle)}" data-sync-activity-fix-match-current-tvdb="${escapeAttribute(String(ids.tvdb || ""))}" data-sync-activity-fix-match-source-season="${escapeAttribute(String(entry.rawPayloadDebug?.season ?? ""))}" data-sync-activity-fix-match-source-episode="${escapeAttribute(String(entry.rawPayloadDebug?.episode ?? ""))}">Fix match</button>`);
    buttons.push(`<button type="button" class="button-ghost button-small" data-sync-activity-dismiss="${escapeAttribute(id)}" data-sync-activity-dismiss-title="${escapeAttribute(showTitle)}">Ignore on Trakt</button>`);
  }
  if (retryable) {
    buttons.push(`<button type="button" class="button-primary button-small" data-sync-activity-retry-inline="${escapeAttribute(id)}" ${retrying ? "disabled aria-busy=\"true\"" : ""}>${retrying ? "Retrying…" : "Retry"}</button>`);
  }
  if (dismissible) {
    buttons.push(`<button type="button" class="button-ghost button-small" data-sync-activity-dismiss-inline="${escapeAttribute(id)}" data-sync-activity-dismiss-title="${escapeAttribute(entry.title || "this item")}" ${retrying ? "disabled" : ""}>Dismiss</button>`);
  }
  return `
    <div class="sync-issue-item">
      <div class="sync-issue-item-main">
        <div class="sync-issue-item-top">
          ${titleEl}
          <span class="sync-issue-item-badge">${escapeHtml(plainActionLabel(entry))}</span>
          <time class="sync-issue-item-time">${escapeHtml(entry.retryAt ? `Next retry ${formatDate(entry.retryAt)}` : formatDate(entry.timestamp))}</time>
        </div>
        ${summaryText ? `<div class="sync-issue-item-reason">${escapeHtml(summaryText)}</div>` : ""}
        ${feedback ? `<div class="sync-activity-row-feedback sync-activity-row-feedback--${escapeAttribute(feedback.tone || "muted")}" role="status">${escapeHtml(feedback.text)}</div>` : ""}
        ${renderTechDetails(entry, targets)}
      </div>
      ${buttons.length ? `<div class="sync-issue-item-actions">${buttons.join("")}</div>` : ""}
    </div>`;
}

export function renderWorkGroupCard(group, ctx = {}) {
  const { entries = [], fix = {}, waiting = false, kind = "failure", key = "", tvdb = "", showTitle = "", groupKey = "" } = group;
  const many = entries.length > 1;
  const first = entries[0] || {};
  let heading = fix.heading || first.title || "Sync issue";
  if (!many && kind === "failure" && fix.cause && fix.cause !== "multi" && first.title && !heading.includes(first.title)) {
    heading = `${first.title} · ${heading}`;
  }
  const canRetryGroup = !waiting && kind !== "order" && kind !== "trakt_not_found" && kind !== "progress"
    && entries.every((entry) => Boolean(ctx.canRetry?.(entry)) && hasRetryableTarget(ctx.targetsFor(entry)));
  const dismissibleIds = entries.filter(isDismissibleEntry).map((entry) => String(entry.id));
  const groupActions = [];
  if (tvdb && kind === "order") {
    groupActions.push(`<button type="button" class="button-primary" data-episode-order-tvdb="${escapeAttribute(tvdb)}">Fix episode order</button>`);
  } else if (kind === "trakt_not_found" && groupKey && showTitle && many) {
    const ids = first.rawPayloadDebug?.ids || {};
    groupActions.push(`<button type="button" class="button-primary" data-sync-activity-fix-show="${escapeAttribute(groupKey)}" data-sync-activity-fix-show-title="${escapeAttribute(showTitle)}" data-sync-activity-fix-show-current-tvdb="${escapeAttribute(String(ids.tvdb || ""))}" data-sync-activity-fix-show-source-season="${escapeAttribute(String(group.season ?? ""))}">Fix show match &amp; retry (${entries.length})</button>`);
    groupActions.push(`<button type="button" class="button-ghost" data-sync-activity-dismiss-show="${escapeAttribute(groupKey)}" data-sync-activity-dismiss-show-title="${escapeAttribute(showTitle)}" data-sync-activity-dismiss-show-count="${entries.length}">Ignore on Trakt (${entries.length})</button>`);
  } else if (fix.href) {
    groupActions.push(`<a class="button-ghost" href="${escapeAttribute(fix.href)}">${escapeHtml(fix.label || "Open settings")}</a>`);
  }
  if (many && canRetryGroup) {
    groupActions.push(`<button type="button" class="button-primary" data-work-retry="${escapeAttribute(key)}">Retry all (${entries.length})</button>`);
  }
  if (many && kind !== "trakt_not_found" && dismissibleIds.length > 1) {
    groupActions.push(`<button type="button" class="button-ghost" data-work-dismiss-group="${escapeAttribute(JSON.stringify(dismissibleIds))}">Dismiss all (${dismissibleIds.length})</button>`);
  }

  const inlineLimit = 3;
  const showTitlePrefix = kind !== "order" && kind !== "trakt_not_found";
  const inlineRows = entries.slice(0, inlineLimit).map((entry) => renderWorkItemRow(entry, group, { ...ctx, showTitlePrefix })).join("");
  const extraRows = entries.slice(inlineLimit).map((entry) => renderWorkItemRow(entry, group, { ...ctx, showTitlePrefix })).join("");
  const itemsMarkup = extraRows
    ? `${inlineRows}<details class="sync-issue-more" data-work-key="more-${escapeAttribute(key)}"><summary>Show all ${entries.length} affected items</summary><div class="sync-issue-items">${extraRows}</div></details>`
    : inlineRows;

  return `
    <article class="sync-issue-card" data-tone="${waiting ? "pending" : "error"}">
      <div class="sync-issue-card-header">
        <div class="sync-issue-card-title-wrap">
          <span class="sync-status-dot sync-status-dot--${waiting ? "pending" : "error"}" aria-hidden="true"></span>
          <div>
            <h3>${escapeHtml(heading)}</h3>
            <p class="sync-issue-card-desc">${escapeHtml(fix.message || "")}</p>
          </div>
        </div>
        ${many ? `<span class="sync-issue-count">${escapeHtml(formatCount(entries.length, kind === "order" || kind === "trakt_not_found" ? "episode" : "update"))}</span>` : ""}
      </div>
      ${groupActions.length ? `<div class="sync-issue-card-actions">${groupActions.join("")}</div>` : ""}
      <div class="sync-issue-items">${itemsMarkup}</div>
    </article>`;
}

function trackerWriteNextCheck(item = {}) {
  if (item.duplicate) return "Already synced. Clearing this extra copy won’t affect your history.";
  if (item.competing) return "Check the watch times and cancel any extra copy.";
  if (!item.automaticRecheck) {
    return "Won’t retry automatically. Fix the match or watch date, or cancel this update.";
  }
  const at = Number(item.nextCheckAt);
  if (!Number.isFinite(at) || at <= 0) return "Checks automatically every 6 hours.";
  if (at <= Date.now()) return "Next automatic check is due now.";
  return `Next check: ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(at))}`;
}

function trackerWriteTitle(item = {}) {
  const provider = String(item.provider || "").trim();
  return String(item.title || "Watch update").replace(new RegExp(`^${provider}:\\s*`, "i"), "");
}

function trackerMediaHref(item = {}) {
  const ids = item.ids || {};
  const title = item.groupTitle || trackerWriteTitle(item);
  if (item.isShow) {
    if (ids.tmdb) return tvShowTmdbHref(ids.tmdb, title);
    if (ids.tvdb) return tvShowTvdbHref(ids.tvdb, title);
  } else if (ids.tmdb) {
    return movieTmdbHref(ids.tmdb, title);
  }
  return `/search?q=${encodeURIComponent(title)}`;
}

function trackerWriteGroupStatus(records = []) {
  const reasons = [...new Set(records.map((item) => item.reasonText).filter(Boolean))];
  const reasonText = reasons.length === 1 ? reasons[0] : reasons.length ? `${reasons.length} different reasons.` : "";
  const automatic = records.filter((item) => item.automaticRecheck && Number(item.nextCheckAt) > 0);
  const nextAt = automatic.length ? Math.min(...automatic.map((item) => Number(item.nextCheckAt))) : 0;
  const nextText = automatic.length
    ? trackerWriteNextCheck({ automaticRecheck: true, nextCheckAt: nextAt })
    : trackerWriteNextCheck(records[0] || {});
  return { reasonText, nextText };
}

export function renderTrackerWriteRow(item = {}, stateObj = state) {
  const history = TRACKER_HISTORY_LINKS[String(item.provider || "").toLowerCase()];
  const skipping = stateObj.syncAttentionSkipping === String(item.id || "");
  const busy = Boolean(stateObj.syncAttentionSkipping || stateObj.syncAttentionIssueSkipping || stateObj.syncAttentionIssueRetrying);
  const title = trackerWriteTitle(item);
  const watched = formatWatchedAt(item.watchedAt);
  const providerLabel = plainProviderLabel(item.provider);
  const isUnsent = item.notSent ?? String(item.explanation || "").includes("It was not sent.");
  const summary = item.duplicate
    ? `Already synced on ${providerLabel}${watched ? ` (${watched})` : ""}.`
    : item.reasonText || item.summary || `Waiting on ${providerLabel}.`;
  return `
    <div class="sync-issue-item sync-attention-item--tracker-write" data-sync-attention-item="${escapeAttribute(item.id)}">
      <div class="sync-issue-item-main">
        <div class="sync-issue-item-top">
          <button type="button" class="sync-activity-row-title sync-issue-item-title" data-media-href="${escapeAttribute(trackerMediaHref(item))}">${escapeHtml(title)}</button>
          <span class="sync-issue-item-badge">${escapeHtml(providerLabel)}</span>
          ${watched ? `<time class="sync-issue-item-time">${escapeHtml(watched)}</time>` : ""}
        </div>
        <div class="sync-issue-item-reason">${escapeHtml(summary)}</div>
        <div class="sync-issue-item-meta">${escapeHtml(trackerWriteNextCheck(item))}</div>
      </div>
      <div class="sync-issue-item-actions sync-attention-tracker-actions">
        ${history && !isUnsent ? `<a class="button-ghost button-small sync-attention-tracker-link" href="${history.href}" target="_blank" rel="noopener noreferrer">${history.label}</a>` : ""}
        <button class="button-ghost button-small sync-attention-skip" type="button" data-sync-attention-skip="${escapeAttribute(item.id)}" ${busy ? "disabled" : ""} ${skipping ? 'aria-busy="true"' : ""}>${escapeHtml(skipping ? "Cancelling…" : "Cancel update")}</button>
      </div>
    </div>`;
}

export function renderTrackerWriteReview(items = [], renderItem = (row) => renderTrackerWriteRow(row, state), { lazy = false } = {}) {
  pendingTrackerDetails = new Map();
  const groups = new Map();
  const other = [];
  for (const item of items) {
    if (item.source !== "tracker_write") {
      other.push(renderItem(item));
      continue;
    }
    const key = JSON.stringify([Boolean(item.automaticRecheck && !item.competing), item.groupKey || item.id]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const key of selectedTrackerGroups) if (!groups.has(key)) selectedTrackerGroups.delete(key);
  for (const key of expandedTrackerGroups) if (!groups.has(key)) expandedTrackerGroups.delete(key);
  if (!groups.size) return other.join("");
  const disabled = trackerReviewBusy ? " disabled" : "";
  const groupRows = [...groups].sort(([, a], [, b]) =>
    (a[0].groupTitle || a[0].title).localeCompare(b[0].groupTitle || b[0].title)).map(([key, records]) => {
    const first = records[0];
    const status = trackerWriteGroupStatus(records);
    const title = first.groupTitle || first.title;
    const providers = [...new Set(records.map(({ provider }) => provider).filter(Boolean))].sort().map(plainProviderLabel);
    const episodes = new Map();
    for (const item of records) {
      const code = item.episodeCode || "";
      if (!episodes.has(code)) episodes.set(code, []);
      episodes.get(code).push(item);
    }
    const episodeCodes = [...episodes.keys()].filter(Boolean);
    const episodeSummary = episodeCodes.length === 1 ? episodeCodes[0] : episodeCodes.length ? `${episodeCodes.length} episodes` : "";
    const meta = [episodeSummary, formatCount(records.length, "update"), providers.join(", ")].filter(Boolean).join(" · ");
    const renderDetails = () => [...episodes].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([code, writes]) => `<div class="sync-attention-list">${code ? `<h4>${escapeHtml(code)}</h4>` : ""}${writes.map(renderItem).join("")}</div>`).join("");
    if (lazy) pendingTrackerDetails.set(key, renderDetails);
    const details = !lazy || expandedTrackerGroups.has(key) ? renderDetails() : "";
    return `
      <details class="sync-attention-item" data-tracker-review-group="${escapeAttribute(key)}"${expandedTrackerGroups.has(key) ? " open" : ""}>
        <summary title="${escapeAttribute([title, meta, status.reasonText, status.nextText].filter(Boolean).join(" · "))}">
          <input type="checkbox" data-tracker-review-select aria-label="Select ${escapeAttribute(title)}"${selectedTrackerGroups.has(key) ? " checked" : ""}${disabled}>
          <span class="tracker-review-group-title"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(meta)}</span>${status.reasonText ? `<span class="tracker-review-group-reason" title="${escapeAttribute(status.reasonText)}">${escapeHtml(status.reasonText)}</span>` : ""}<span class="tracker-review-group-next">${escapeHtml(status.nextText)}</span></span>
        </summary>
        <div class="sync-attention-list" data-tracker-details>${details}</div>
        ${records.map(({ id }) => `<span hidden data-tracker-review-id="${escapeAttribute(id)}"></span>`).join("")}
      </details>`;
  }).join("");
  return `
    <section class="sync-attention-list" data-tracker-review>
      <div class="tracker-review-toolbar">
        <label><input type="checkbox" data-tracker-review-select-all${selectedTrackerGroups.size === groups.size ? " checked" : ""}${disabled}> Select all</label>
        <span data-tracker-review-selection>${selectedTrackerGroups.size} of ${groups.size} titles selected</span>
        <div class="tracker-review-buttons">
          <button type="button" class="button-ghost button-small" data-tracker-review-cancel aria-describedby="trackerReviewCancelHelp"${trackerReviewBusy || !selectedTrackerGroups.size ? " disabled" : ""}${trackerReviewBusy && trackerReviewAction === "cancel" ? ' aria-busy="true"' : ""}>${trackerReviewBusy && trackerReviewAction === "cancel" ? "Cancelling…" : "Cancel selected"}</button>
          <button type="button" class="button-primary button-small" data-tracker-review-recheck${disabled}${trackerReviewBusy && trackerReviewAction === "recheck" ? ' aria-busy="true"' : ""}>${trackerReviewBusy && trackerReviewAction === "recheck" ? "Checking…" : "Check all now"}</button>
        </div>
      </div>
      <p id="trackerReviewCancelHelp" class="tracker-review-help">Cancelling removes queued updates without changing your watch history.</p>
      <p class="tracker-review-help" data-tracker-review-status role="status"${trackerReviewStatus ? "" : " hidden"}>${escapeHtml(trackerReviewStatus)}</p>
      <div class="sync-attention-list">${groupRows}</div>
    </section>
    ${other.join("")}`;
}

export function renderManualTrackerCard(items = [], stateObj = state) {
  const duplicates = items.filter((item) => item.duplicate);
  const reviewItems = items.filter((item) => !item.duplicate);
  const cards = [];

  if (duplicates.length) {
    cards.push(`
      <article class="sync-issue-card sync-issue-card--info" data-tone="info">
        <div class="sync-issue-card-header">
          <div class="sync-issue-card-title-wrap">
            <span class="sync-status-dot sync-status-dot--pending" aria-hidden="true"></span>
            <div>
              <h3>${escapeHtml(formatCount(duplicates.length, "extra Simkl copy", "extra Simkl copies"))} already synced</h3>
              <p class="sync-issue-card-desc">These duplicate copies were never sent. Clearing them keeps your watch history unchanged.</p>
            </div>
          </div>
          <div class="sync-issue-card-actions">
            <button type="button" class="button-ghost" data-clear-duplicates="${escapeAttribute(JSON.stringify(duplicates.map((row) => row.id)))}"${trackerReviewBusy ? " disabled" : ""}${trackerReviewBusy && trackerReviewAction === "clear" ? ' aria-busy="true"' : ""}>${trackerReviewBusy && trackerReviewAction === "clear" ? "Clearing…" : `Clear ${duplicates.length} extra ${duplicates.length === 1 ? "copy" : "copies"}`}</button>
          </div>
        </div>
      </article>`);
  }

  if (reviewItems.length) {
    const groups = new Map();
    for (const item of reviewItems) {
      const key = item.groupKey || item.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const ordered = [...groups.values()].sort((a, b) => (a[0].groupTitle || a[0].title).localeCompare(b[0].groupTitle || b[0].title));
    const renderTitleGroup = (records) => {
      const first = records[0];
      const title = first.groupTitle || trackerWriteTitle(first);
      const code = [...new Set(records.map((r) => r.episodeCode).filter(Boolean))].join(", ");
      const providers = [...new Set(records.map((r) => plainProviderLabel(r.provider)))].join(", ");
      const historyLink = TRACKER_HISTORY_LINKS[String(first.provider || "").toLowerCase()];
      const confirmedOnTracker = records.some((item) => (
        item.confirmedOnTracker
        || item.duplicate
        || /^Ambiguous provider event \d+/.test(String(item.reason || ""))
      ));
      const reasonCopy = confirmedOnTracker
        ? (records.length > 1
          ? `Already on ${providers} — Plekt paused ${records.length} extra queued copies to avoid duplicates. Safe to cancel all copies; nothing in Plekt or ${providers} will be lost.`
          : `Already on ${providers} — Plekt paused this extra queued copy to avoid a duplicate. Safe to cancel; nothing in Plekt or ${providers} will be lost.`)
        : records.some((item) => item.competing)
          ? (records.length > 1
            ? `${records.length} copies of this watch are queued for ${providers}, so Plekt paused them to avoid duplicates. Check ${providers} history before cancelling all copies — your Plekt watch history stays safe.`
            : `This queued update was paused while checking for duplicates on ${providers}. Use “Check on trackers now” or check ${providers} history — cancelling never deletes your Plekt watch history.`)
          : first.reasonText || "Needs review before sending.";
      const copies = records.map((item) => {
        const watched = formatWatchedAt(item.watchedAt) || "Unknown date";
        const skipping = stateObj.syncAttentionSkipping === String(item.id || "");
        const busy = Boolean(stateObj.syncAttentionSkipping);
        return `
          <div class="sync-tracker-copy-row${skipping ? " is-busy" : ""}" data-sync-attention-item="${escapeAttribute(item.id)}">
            <span>${escapeHtml(watched)}</span>
            <button type="button" class="button-ghost button-small sync-attention-skip" data-sync-attention-skip="${escapeAttribute(item.id)}" ${busy ? "disabled" : ""} ${skipping ? 'aria-busy="true"' : ""}>${escapeHtml(skipping ? "Cancelling…" : "Cancel copy")}</button>
          </div>`;
      }).join("");
      return `
        <div class="sync-issue-item sync-issue-item--stacked">
          <div class="sync-issue-item-main">
            <div class="sync-issue-item-top">
              <button type="button" class="sync-activity-row-title sync-issue-item-title" data-media-href="${escapeAttribute(trackerMediaHref(first))}">${escapeHtml(title)}</button>
              ${code ? `<span class="sync-issue-item-badge">${escapeHtml(code)}</span>` : ""}
              <span class="sync-issue-item-badge">${escapeHtml(providers)}</span>
              ${confirmedOnTracker ? `<span class="sync-issue-item-badge sync-issue-item-badge--success">Already on ${escapeHtml(providers)}</span>` : ""}
            </div>
            <div class="sync-issue-item-reason">${escapeHtml(reasonCopy)}</div>
            <div class="sync-tracker-copy-list">${copies}</div>
          </div>
          ${historyLink ? `<div class="sync-issue-item-actions"><a class="button-ghost button-small" href="${historyLink.href}" target="_blank" rel="noopener noreferrer">${historyLink.label}</a></div>` : ""}
        </div>`;
    };
    const inlineGroups = ordered.slice(0, 5).map(renderTitleGroup).join("");
    const extraGroups = ordered.slice(5).map(renderTitleGroup).join("");
    cards.push(`
      <article class="sync-issue-card" data-tone="warning">
        <div class="sync-issue-card-header">
          <div class="sync-issue-card-title-wrap">
            <span class="sync-status-dot sync-status-dot--pending" aria-hidden="true"></span>
            <div>
              <h3>Watch updates needing review</h3>
              <p class="sync-issue-card-desc">Cancelling removes paused updates from Plekt’s queue — your watch history in Plekt and on your tracker is never deleted.</p>
            </div>
          </div>
          <span class="sync-issue-count">${escapeHtml(formatCount(ordered.length, "title"))}</span>
        </div>
        <div class="sync-issue-card-actions">
          <button type="button" class="button-primary" data-tracker-recheck-all ${trackerReviewBusy ? "disabled" : ""}${trackerReviewBusy && trackerReviewAction === "recheck" ? ' aria-busy="true"' : ""}>${trackerReviewBusy && trackerReviewAction === "recheck" ? "Checking…" : "Check on trackers now"}</button>
        </div>
        ${trackerReviewStatus ? `<p class="tracker-review-help" data-tracker-review-status role="status">${escapeHtml(trackerReviewStatus)}</p>` : '<p class="tracker-review-help" data-tracker-review-status role="status" hidden></p>'}
        <div class="sync-issue-items">${inlineGroups}${extraGroups ? `<details class="sync-issue-more"><summary>Show all ${ordered.length} titles</summary><div class="sync-issue-items">${extraGroups}</div></details>` : ""}</div>
      </article>`);
  }

  return cards.join("");
}

function issueShowTitle(issue = {}) {
  const explicit = String(issue.showTitle || issue.show_title || "").trim();
  if (explicit) return explicit;
  const title = String(issue.title || "").trim();
  const type = String(issue.type || issue.mediaType || "").trim().toLowerCase();
  if (type === "episode" || /\bS\d{1,3}E\d{1,3}\b/i.test(title)) {
    const stripped = title.replace(/\s*-?\s*S\d{1,3}E\d{1,3}\b.*$/i, "").trim();
    if (stripped) return stripped;
  }
  return "";
}

export function canonicalShowKey(title) {
  return String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, "").trim();
}

export function groupAttentionIssues(issues = []) {
  const groups = [];
  const byKey = new Map();
  for (const issue of issues) {
    const showTitle = issueShowTitle(issue);
    if (showTitle) {
      const key = canonicalShowKey(showTitle) || "unknown-show";
      if (!byKey.has(key)) {
        const group = { key, kind: "show", title: showTitle, issues: [] };
        byKey.set(key, group);
        groups.push(group);
      }
      byKey.get(key).issues.push(issue);
    } else {
      const issueKey = String(issue.key || issue.sourceRowId || Math.random());
      groups.push({ key: `movie:${issueKey}`, kind: "movie", title: String(issue.title || "Movie").trim(), issues: [issue] });
    }
  }
  return groups;
}

function restoreIssueCanRepair(issue = {}) {
  const provider = String(issue.provider || issue.target || "").trim().toLowerCase();
  if (!["trakt", "plex", "emby", "jellyfin", "silo"].includes(provider) || issue.candidate === true) return false;
  const type = String(issue.type || issue.mediaType || "").trim().toLowerCase();
  if (!["episode", "movie"].includes(type)) return false;
  const sourceRowId = String(issue.sourceRowId || "").trim();
  const sourceKey = String(issue.sourcePlaystateKey || issue.mediaKey || "").trim();
  const sourceMediaKey = String(issue.sourceMediaKey || "").trim();
  return provider === "trakt" ? Boolean(sourceRowId) : Boolean(sourceRowId || sourceKey || sourceMediaKey);
}

function restoreProgressMarkup(terminal, actionKey, headingLabel) {
  if (!terminal || terminal.actionKey !== actionKey) return "";
  const status = ["running", "success", "error", "partial"].includes(terminal.status) ? terminal.status : "running";
  const lines = Array.isArray(terminal.lines) ? terminal.lines : [];
  const latest = [...lines].reverse().find((line) => String(line).trim()) || headingLabel;
  return `
    <div class="sync-inline-progress" data-status="${escapeAttribute(status)}" data-sync-attention-terminal="${escapeAttribute(actionKey)}" role="status" aria-live="polite" aria-busy="${status === "running" ? "true" : "false"}">
      <div class="sync-inline-progress-header">
        <strong>${escapeHtml(headingLabel)}</strong>
        <span>${escapeHtml(status === "success" ? "Done" : status === "error" ? "Failed" : status === "partial" ? "Partial" : "Working…")}</span>
      </div>
      <div class="sync-inline-progress-line">${escapeHtml(String(latest).replace(/^\[[^\]]+\]\s*/g, ""))}</div>
      ${lines.length > 1 ? `<details class="sync-tech-details"><summary>Progress details (${lines.length})</summary><pre class="sync-tech-raw">${escapeHtml(lines.join("\n"))}</pre></details>` : ""}
    </div>`;
}

export function attentionIssueMarkup(parentId, issue = {}, stateObj = state) {
  const issueKey = String(issue.key || issue.sourceRowId || "").trim();
  if (!issueKey) return "";
  const actionKey = `${parentId}:${issueKey}`;
  const skipping = stateObj.syncAttentionIssueSkipping === actionKey;
  const retrying = stateObj.syncAttentionIssueRetrying === actionKey;
  const actionBusy = Boolean(stateObj.syncAttentionSkipping) || skipping || retrying;
  const canRepair = restoreIssueCanRepair(issue);
  const provider = plainProviderLabel(issue.provider || issue.target);
  const canFixMatch = ["plex", "emby", "jellyfin"].includes(String(issue.provider || issue.target || "").toLowerCase())
    && ["episode", "movie"].includes(String(issue.type || issue.mediaType || "").toLowerCase())
    && issue.candidate !== true;
  const rawSeason = issue.sourceSeason ?? issue.season;
  const rawEpisode = issue.sourceEpisode ?? issue.episode;
  // Number(null) is 0, so a movie without coordinates must not become S00E00.
  const season = rawSeason == null || rawSeason === "" ? NaN : Number(rawSeason);
  const episode = rawEpisode == null || rawEpisode === "" ? NaN : Number(rawEpisode);
  const code = String(issue.type || issue.mediaType || "").toLowerCase() !== "movie" && Number.isInteger(season) && Number.isInteger(episode) ? `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}` : "";
  const meta = [code, issue.watchedAt ? `Watched ${formatDate(issue.watchedAt)}` : "", provider ? `App: ${provider}` : ""].filter(Boolean).join(" · ");
  const href = String(issue.localHref || "").trim();
  const reason = String(issue.reason || `${provider || "App"} couldn’t match this restored watch.`);
  return `
    <div class="sync-issue-item" data-sync-attention-issue="${escapeAttribute(issueKey)}">
      <div class="sync-issue-item-main">
        <div class="sync-issue-item-top">
          <strong class="sync-issue-item-title">${escapeHtml(issue.title || "Unknown title")}</strong>
          ${issue.candidate ? '<span class="sync-issue-item-badge">Example</span>' : ""}
        </div>
        ${meta ? `<div class="sync-issue-item-meta">${escapeHtml(meta)}</div>` : ""}
        <div class="sync-issue-item-reason">${escapeHtml(reason)}</div>
        ${restoreProgressMarkup(stateObj.syncAttentionIssueRetryTerminal, actionKey, `Retrying ${issue.title || "watch"}`)}
      </div>
      <div class="sync-issue-item-actions sync-attention-issue-actions">
        ${href ? `<a class="button-ghost button-small" href="${escapeAttribute(href)}">${escapeHtml(issue.localLinkLabel || "Open")}</a>` : ""}
        ${canFixMatch ? `<button class="button-ghost button-small" type="button" data-sync-attention-fix-match="${escapeAttribute(parentId)}" data-sync-attention-item-key="${escapeAttribute(issueKey)}" ${actionBusy ? "disabled" : ""}>Fix match</button>` : ""}
        ${canRepair ? `<button class="button-primary button-small sync-attention-issue-retry" type="button" data-sync-attention-retry-item="${escapeAttribute(parentId)}" data-sync-attention-item-key="${escapeAttribute(issueKey)}" ${actionBusy ? "disabled" : ""} ${retrying ? 'aria-busy="true"' : ""}>${escapeHtml(retrying ? "Retrying…" : String(issue.repairLabel || "Retry"))}</button><button class="button-ghost button-small sync-attention-issue-skip" type="button" data-sync-attention-skip-item="${escapeAttribute(parentId)}" data-sync-attention-item-key="${escapeAttribute(issueKey)}" ${actionBusy ? "disabled" : ""} ${skipping ? 'aria-busy="true"' : ""}>${escapeHtml(skipping ? "Skipping…" : "Skip")}</button>` : ""}
      </div>
    </div>`;
}

function attentionShowGroupMarkup(parentId, group, stateObj = state) {
  const showKey = group.key;
  const actionKey = `${parentId}:${showKey}`;
  const isExpanded = stateObj.syncAttentionExpandedShows instanceof Set && stateObj.syncAttentionExpandedShows.has(actionKey);
  const skipping = stateObj.syncAttentionShowSkipping === actionKey;
  const retrying = stateObj.syncAttentionShowRetrying === actionKey;
  const actionBusy = Boolean(stateObj.syncAttentionSkipping || stateObj.syncAttentionIssueSkipping || stateObj.syncAttentionIssueRetrying || stateObj.syncAttentionShowSkipping || stateObj.syncAttentionShowRetrying);
  const canRepair = group.issues.some(restoreIssueCanRepair);
  const provider = plainProviderLabel(group.issues[0]?.provider || group.issues[0]?.target || "trakt");
  return `
    <div class="sync-attention-show-group ${isExpanded ? "is-expanded" : ""}" data-sync-attention-show="${escapeAttribute(showKey)}">
      <div class="sync-attention-show-header" role="button" tabindex="0" aria-expanded="${isExpanded ? "true" : "false"}" data-sync-attention-toggle-show="${escapeAttribute(parentId)}" data-sync-attention-show-key="${escapeAttribute(showKey)}">
        <div class="sync-attention-show-header-left">
          <span class="sync-attention-show-chevron ${isExpanded ? "is-expanded" : ""}" aria-hidden="true">›</span>
          <div class="sync-attention-show-title-copy">
            <h4 class="sync-attention-show-title">${escapeHtml(group.title)}</h4>
            <span class="sync-attention-show-meta">${escapeHtml(formatCount(group.issues.length, "affected watch", "affected watches"))} · ${escapeHtml(provider)}</span>
          </div>
        </div>
        <div class="sync-attention-show-actions">
          ${canRepair ? `<button class="button-primary button-small sync-attention-show-retry" type="button" data-sync-attention-retry-show="${escapeAttribute(parentId)}" data-sync-attention-show-key="${escapeAttribute(showKey)}" ${actionBusy ? "disabled" : ""} ${retrying ? 'aria-busy="true"' : ""}>${escapeHtml(retrying ? "Retrying…" : "Retry show")}</button>` : ""}
          <button class="button-ghost button-small sync-attention-show-skip" type="button" data-sync-attention-skip-show="${escapeAttribute(parentId)}" data-sync-attention-show-key="${escapeAttribute(showKey)}" ${actionBusy ? "disabled" : ""} ${skipping ? 'aria-busy="true"' : ""}>${escapeHtml(skipping ? "Skipping…" : "Skip show")}</button>
        </div>
      </div>
      ${restoreProgressMarkup(stateObj.syncAttentionShowRetryTerminal, actionKey, `Retrying ${group.title}`)}
      ${isExpanded ? `<div class="sync-attention-show-episodes">${group.issues.map((issue) => attentionIssueMarkup(parentId, issue, stateObj)).join("")}</div>` : ""}
    </div>`;
}

export function renderSyncAttentionItem(item = {}, stateObj = state) {
  if (item.source === "tracker_write") return renderTrackerWriteRow(item, stateObj);

  const recommendations = Array.isArray(item.recommendations) ? item.recommendations.filter(Boolean) : [];
  const skipping = stateObj.syncAttentionSkipping === String(item.id || "");
  const busy = Boolean(stateObj.syncAttentionSkipping || stateObj.syncAttentionIssueSkipping || stateObj.syncAttentionIssueRetrying);
  const tone = String(item.severity || item.tone || "warning").toLowerCase();
  const isError = ["error", "critical", "blocking", "failed", "attention"].includes(tone);
  const issues = Array.isArray(item.context?.issueItems) ? item.context.issueItems : [];
  const issueCount = Math.max(Number(item.context?.issueCount) || issues.length, issues.length);
  const groups = groupAttentionIssues(issues);
  const issueListHtml = issues.length
    ? `<div class="sync-issue-items">${groups.map((group) => group.kind === "show" ? attentionShowGroupMarkup(item.id, group, stateObj) : attentionIssueMarkup(item.id, group.issues[0], stateObj)).join("")}</div>`
    : Array.isArray(item.context?.examples) && item.context.examples.length
      ? `<ul class="sync-issue-examples">${item.context.examples.map((ex) => `<li>${escapeHtml(ex)}</li>`).join("")}</ul>`
      : "";

  const isClient = item.source === "client";
  const retry = item.context?.retry;
  const clientRetrying = isClient && stateObj.clientAttentionRetrying === String(item.id || "");
  const route = String(item.context?.route || "").trim();
  const internalRoute = isClient && route.startsWith("/") && !route.startsWith("//") ? route : "";
  const clientContextFields = isClient ? [
    item.context?.actionLabel ? `<div><span>Action</span><strong>${escapeHtml(item.context.actionLabel)}</strong></div>` : "",
    item.context?.affectedMedia ? `<div><span>Affected media</span><strong>${escapeHtml(item.context.affectedMedia)}</strong></div>` : "",
    item.context?.sourceApps ? `<div><span>Reported by</span><strong>${escapeHtml(item.context.sourceApps)}</strong></div>` : "",
    item.context?.provider ? `<div><span>App</span><strong>${escapeHtml(item.context.provider)}</strong></div>` : "",
  ].filter(Boolean) : [];
  const clientContextHtml = clientContextFields.length ? `<div class="sync-attention-client-context">${clientContextFields.join("")}</div>` : "";
  const clientCauseHtml = isClient && item.context?.failureReason
    ? `<div class="sync-attention-client-cause"><span>Failure reason</span><code>${escapeHtml(item.context.failureReason)}</code></div>`
    : "";
  const actions = [];
  if (retry?.endpoint) {
    actions.push(`<button class="button-primary" type="button" data-sync-client-retry="${escapeAttribute(item.id)}" ${clientRetrying ? "disabled aria-busy=\"true\"" : ""}>${escapeHtml(clientRetrying ? "Retrying…" : String(retry.label || "Retry"))}</button>`);
  }
  if (internalRoute) {
    actions.push(`<a class="button-ghost" href="${escapeAttribute(internalRoute)}">${escapeHtml(item.context?.routeLabel || "Open affected page")}</a>`);
  }
  if (isClient) {
    actions.push('<a class="button-ghost" href="/settings/logs">Open logs</a>');
  }
  if (item.canSkip) {
    actions.push(`<button class="button-ghost sync-attention-skip" type="button" data-sync-attention-skip="${escapeAttribute(item.id)}" ${busy ? "disabled" : ""} ${skipping ? 'aria-busy="true"' : ""}>${escapeHtml(skipping ? "Skipping…" : String(item.skipLabel || "Skip"))}</button>`);
  }

  return `
    <article class="sync-issue-card" data-tone="${isError ? "error" : "warning"}" data-sync-attention-item="${escapeAttribute(item.id)}">
      <div class="sync-issue-card-header">
        <div class="sync-issue-card-title-wrap">
          <span class="sync-status-dot sync-status-dot--${isError ? "error" : "pending"}" aria-hidden="true"></span>
          <div>
            <h3>${escapeHtml(item.title || "Sync issue")}</h3>
            <p class="sync-issue-card-desc">${escapeHtml(item.summary || "")}</p>
          </div>
        </div>
        ${issueCount ? `<span class="sync-issue-count">${escapeHtml(formatCount(issueCount, "item"))}</span>` : ""}
      </div>
      ${clientContextHtml}
      ${clientCauseHtml}
      ${item.explanation ? `<p class="sync-issue-card-explain">${escapeHtml(item.explanation)}</p>` : ""}
      ${recommendations.length ? `<ul class="sync-issue-steps">${recommendations.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ul>` : ""}
      ${issueListHtml}
      ${actions.length ? `<div class="sync-issue-card-actions">${actions.join("")}</div>` : ""}
    </article>`;
}

export function renderMatchAttentionCard(item = {}) {
  const issues = Array.isArray(item.context?.issueItems) ? item.context.issueItems : [];
  const issueCount = Number(item.context?.issueCount) || issues.length;
  const renderRow = (issue) => {
    const title = issue.type === "episode" ? issue.showTitle || issue.title : issue.title;
    const code = issue.season != null && issue.episode != null ? `S${String(issue.season).padStart(2, "0")}E${String(issue.episode).padStart(2, "0")}` : "";
    const meta = [plainProviderLabel(issue.provider), issue.type === "episode" ? "TV" : "Movie", code].filter(Boolean).join(" · ");
    return `
      <div class="sync-issue-item sync-attention-match-row">
        <div class="sync-issue-item-main">
          <div class="sync-issue-item-top">
            <strong class="sync-issue-item-title">${escapeHtml(issue.title || "Unknown title")}</strong>
            <span class="sync-issue-item-meta">${escapeHtml(meta)}</span>
          </div>
        </div>
        ${issue.sourceRowId ? `<div class="sync-issue-item-actions sync-attention-match-actions">
          <button class="button-primary button-small sync-attention-match-fix" type="button" data-sync-attention-match-fix-id="${escapeAttribute(issue.sourceRowId)}" data-sync-attention-match-fix-title="${escapeAttribute(title)}" data-sync-attention-match-fix-type="${escapeAttribute(issue.type || "movie")}">Fix match</button>
          <button class="button-ghost button-small sync-attention-match-dismiss" type="button" data-sync-attention-match-dismiss-id="${escapeAttribute(issue.sourceRowId)}" data-sync-attention-match-dismiss-title="${escapeAttribute(title)}">Dismiss</button>
        </div>` : ""}
      </div>`;
  };
  const inlineRows = issues.slice(0, 5).map(renderRow).join("");
  const extraRows = issues.slice(5).map(renderRow).join("");
  return `
    <article class="sync-issue-card" data-tone="error" data-sync-attention-item="${escapeAttribute(item.id)}">
      <div class="sync-issue-card-header">
        <div class="sync-issue-card-title-wrap">
          <span class="sync-status-dot sync-status-dot--error" aria-hidden="true"></span>
          <div>
            <h3>Check title matches</h3>
            <p class="sync-issue-card-desc">${escapeHtml(item.summary || `${formatCount(issueCount, "title")} couldn’t be matched.`)} Choose the right title, or dismiss to keep your watch history unchanged.</p>
          </div>
        </div>
        <span class="sync-issue-count">${escapeHtml(formatCount(issueCount, "title"))}</span>
      </div>
      <div class="sync-issue-items">${inlineRows}${extraRows ? `<details class="sync-issue-more"><summary>Show all ${issues.length} titles</summary><div class="sync-issue-items">${extraRows}</div></details>` : ""}</div>
    </article>`;
}

export function renderBackgroundStrip({ waitingGroups = [], autoCheckTrackers = [], targetsFor, mediaHrefFor, isRetrying, canRetry, feedbackFor } = {}) {
  if (!waitingGroups.length && !autoCheckTrackers.length) return "";
  const blocks = [];

  if (autoCheckTrackers.length) {
    const providers = [...new Set(autoCheckTrackers.map((item) => plainProviderLabel(item.provider)))].join(", ");
    const nextTimes = autoCheckTrackers.filter((item) => item.automaticRecheck && Number(item.nextCheckAt) > 0).map((item) => Number(item.nextCheckAt));
    const earliest = nextTimes.length ? Math.min(...nextTimes) : 0;
    const nextLabel = earliest && earliest > Date.now()
      ? `Next check at ${new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(earliest))}`
      : "Automatic check due soon";
    const hasReceiptOnly = autoCheckTrackers.some((item) => item.receiptOnly);
    const allReceiptOnly = hasReceiptOnly && autoCheckTrackers.every((item) => item.receiptOnly);
    const stripNote = allReceiptOnly
      ? "Checking existing history without resending — already-watched items clear after 24 hours; missing ones move to Needs attention."
      : hasReceiptOnly
        ? "Some older holds are checked without resending — already-watched items clear after 24 hours; missing ones move to Needs attention."
        : "No action needed — Plekt clears these automatically once confirmed.";
    blocks.push(`
      <div class="sync-bg-card">
        <div class="sync-bg-main">
          <span class="sync-status-dot sync-status-dot--pending" aria-hidden="true"></span>
          <div class="sync-bg-copy">
            <strong>Checking ${escapeHtml(formatCount(autoCheckTrackers.length, `${providers} watch`, `${providers} watches`))} in the background</strong>
            <span>${escapeHtml(nextLabel)} · ${escapeHtml(stripNote)}</span>
          </div>
          <div class="sync-bg-actions">
            <button type="button" class="button-ghost button-small" data-tracker-recheck-all ${trackerReviewBusy ? "disabled" : ""}${trackerReviewBusy && trackerReviewAction === "recheck" ? ' aria-busy="true"' : ""}>${trackerReviewBusy ? "Checking…" : "Check now"}</button>
          </div>
        </div>
        <p class="tracker-review-help" data-tracker-review-status role="status"${trackerReviewStatus ? "" : " hidden"}>${escapeHtml(trackerReviewStatus)}</p>
        <details class="sync-bg-details" data-tracker-hold-panel${trackerHoldOpen ? " open" : ""}>
          <summary>View list (${autoCheckTrackers.length})</summary>
          ${renderTrackerWriteReview(autoCheckTrackers, (row) => renderTrackerWriteRow(row, state), { lazy: true })}
        </details>
      </div>`);
  }

  if (waitingGroups.length) {
    const waitingCount = waitingGroups.reduce((sum, group) => sum + group.entries.length, 0);
    const itemsHtml = waitingGroups.map((group) =>
      group.entries.map((entry) => renderWorkItemRow(entry, group, { targetsFor, mediaHrefFor, isRetrying, canRetry, feedbackFor, showTitlePrefix: true })).join("")).join("");
    blocks.push(`
      <div class="sync-bg-card">
        <div class="sync-bg-main">
          <span class="sync-status-dot sync-status-dot--pending" aria-hidden="true"></span>
          <div class="sync-bg-copy">
            <strong>${escapeHtml(formatCount(waitingCount, "update"))} waiting in the queue</strong>
            <span>Scheduled retries and in-progress updates finish automatically.</span>
          </div>
        </div>
        <details class="sync-bg-details" data-work-key="bg-waiting">
          <summary>View queued updates (${waitingCount})</summary>
          <div class="sync-issue-items">${itemsHtml}</div>
        </details>
      </div>`);
  }

  return blocks.join("");
}

export function renderNeedsAttention({
  workGroups = [],
  attentionItems = [],
  error = "",
  workError = false,
  loading = false,
  loaded = false,
  stateObj = state,
  workContext = {},
} = {}) {
  const actionableWork = workGroups.filter((group) => !group.waiting);
  const manualTrackers = attentionItems.filter((item) => item.source === "tracker_write" && !isAutoCheckTrackerItem(item));
  const otherAttention = attentionItems.filter((item) => item.source !== "tracker_write");
  const totalCards = actionableWork.length + otherAttention.length + (manualTrackers.length ? 1 : 0);

  if (!totalCards && !error && !workError && (!loading || loaded)) return "";

  if (loading && !loaded && !totalCards) {
    return '<div class="sync-attention-loading"><b>Checking for sync issues…</b><span>Reading active tasks and recent updates.</span></div>';
  }

  const parts = [];
  if (error || workError) {
    parts.push(`
      <div class="sync-issue-card" data-tone="error">
        <div class="sync-issue-card-header">
          <div class="sync-issue-card-title-wrap">
            <span class="sync-status-dot sync-status-dot--error" aria-hidden="true"></span>
            <div>
              <h3>Couldn’t check all sync issues</h3>
              <p class="sync-issue-card-desc">${escapeHtml(error || "Refresh the page to check again. Some updates below may be out of date.")}</p>
            </div>
          </div>
          <div class="sync-issue-card-actions"><a class="button-ghost button-small" href="/settings/logs">Open logs</a></div>
        </div>
      </div>`);
  }

  for (const item of otherAttention) {
    if (item.source === "match_report") parts.push(renderMatchAttentionCard(item));
    else parts.push(renderSyncAttentionItem(item, stateObj));
  }
  for (const group of actionableWork) {
    parts.push(renderWorkGroupCard(group, workContext));
  }
  if (manualTrackers.length) {
    parts.push(renderManualTrackerCard(manualTrackers, stateObj));
  }

  if (!parts.length) return "";
  return `
    <div class="sync-issues-header">
      <h2>Needs attention</h2>
    </div>
    <div class="sync-attention-list">${parts.join("")}</div>`;
}

async function requestTrackerReview(cancel, ids, duplicatesOnly = false) {
  const res = await fetch("/api/sync-attention", {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify({ action: cancel ? "cancel-tracker-writes" : "recheck-tracker-writes", ids, duplicatesOnly }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(result.error || (cancel ? "Could not cancel the selected updates." : "Could not check watch status."));
  return result;
}

export function bindTrackerReviewEvents(container, { confirm, refresh, message } = {}) {
  if (!container) return;
  container.addEventListener("toggle", (event) => {
    if (event.target.matches?.("[data-tracker-hold-panel]")) {
      trackerHoldOpen = event.target.open;
      return;
    }
    const group = event.target.closest?.("[data-tracker-review-group]");
    if (!group || group !== event.target) return;
    if (group.open) {
      expandedTrackerGroups.add(group.dataset.trackerReviewGroup);
      const body = group.querySelector("[data-tracker-details]");
      const render = pendingTrackerDetails.get(group.dataset.trackerReviewGroup);
      if (body && !body.childElementCount && render) body.innerHTML = render();
    } else {
      expandedTrackerGroups.delete(group.dataset.trackerReviewGroup);
    }
  }, true);

  container.addEventListener("change", (event) => {
    const panel = event.target.closest("[data-tracker-review]");
    if (!panel || trackerReviewBusy) return;
    const master = panel.querySelector("[data-tracker-review-select-all]");
    const boxes = [...panel.querySelectorAll("[data-tracker-review-select]")];
    if (event.target === master) {
      for (const box of boxes) box.checked = master.checked;
    } else if (!boxes.includes(event.target)) return;
    for (const box of boxes) {
      const key = box.closest("[data-tracker-review-group]").dataset.trackerReviewGroup;
      if (box.checked) selectedTrackerGroups.add(key);
      else selectedTrackerGroups.delete(key);
    }
    master.checked = boxes.every((box) => box.checked);
    master.indeterminate = selectedTrackerGroups.size > 0 && !master.checked;
    panel.querySelector("[data-tracker-review-selection]").textContent = `${selectedTrackerGroups.size} of ${boxes.length} titles selected`;
    panel.querySelector("[data-tracker-review-cancel]").disabled = !selectedTrackerGroups.size;
  });

  container.addEventListener("click", async (event) => {
    const clear = event.target.closest("[data-clear-duplicates]");
    if (clear && !trackerReviewBusy) {
      const ids = JSON.parse(clear.dataset.clearDuplicates);
      trackerReviewBusy = true;
      trackerReviewAction = "clear";
      let done = () => {};
      clear.disabled = true;
      try {
        if (confirm && !await confirm({
          title: "Clear extra Simkl copies?",
          body: `Clear ${ids.length} extra queued ${ids.length === 1 ? "copy" : "copies"} that were already synced. Your watch history won’t change.`,
          confirmLabel: "Clear extra copies",
        })) return;
        done = beginButtonBusy(clear, "Clearing…");
        const result = await requestTrackerReview(true, ids, true);
        message?.(`Cleared ${result.cancelled} extra Simkl ${result.cancelled === 1 ? "copy" : "copies"}. Watch history is unchanged.`, "success");
        trackerReviewBusy = false;
        trackerReviewAction = "";
        done();
        await refresh?.();
      } catch (error) {
        message?.(error.message, "error");
      } finally {
        done();
        trackerReviewBusy = false;
        trackerReviewAction = "";
        if (clear.isConnected !== false) clear.disabled = false;
      }
      return;
    }

    const button = event.target.closest("[data-tracker-recheck-all], [data-tracker-review-cancel], [data-tracker-review-recheck]");
    if (!button || trackerReviewBusy) return;
    const panel = button.closest("[data-tracker-review]");
    const cancel = button.hasAttribute("data-tracker-review-cancel");
    const ids = cancel && panel
      ? [...panel.querySelectorAll("[data-tracker-review-select]:checked")].flatMap((box) =>
        [...box.closest("[data-tracker-review-group]").querySelectorAll("[data-tracker-review-id]")].map((item) => item.dataset.trackerReviewId))
      : [];
    trackerReviewBusy = true;
    trackerReviewAction = cancel ? "cancel" : "recheck";
    const controls = [...(panel || button.parentElement || container).querySelectorAll("button, input")].filter((c) => !c.disabled);
    for (const control of controls) control.disabled = true;
    let done = cancel ? () => {} : beginButtonBusy(button, "Checking…");
    const showStatus = (text) => {
      trackerReviewStatus = text;
      const scope = button.closest(".sync-bg-card, .sync-issue-card") || container;
      const status = scope?.querySelector?.("[data-tracker-review-status]");
      if (!status) return;
      status.hidden = false;
      status.textContent = text;
    };
    try {
      if (cancel && (!ids.length || (confirm && !await confirm({
        title: "Cancel selected watch updates?",
        body: `Remove ${ids.length} watch ${ids.length === 1 ? "update" : "updates"} from Plekt’s queue. Your watch history stays unchanged.`,
        confirmLabel: "Cancel updates",
        danger: true,
      })))) return;
      if (cancel) done = beginButtonBusy(button, "Cancelling…");
      else showStatus("Checking connected trackers for matching watches…");
      const result = await requestTrackerReview(cancel, ids);
      const status = cancel
        ? `Cancelled ${result.cancelled} queued ${result.cancelled === 1 ? "update" : "updates"}.`
        : `${result.confirmed} confirmed. ${result.remaining} still waiting. ${(result.errors || []).join(" ")}`.trim();
      showStatus(status);
      message?.(status, result.errors?.length ? "warning" : "success");
      if (cancel) selectedTrackerGroups.clear();
    } catch (error) {
      showStatus(error.message);
      message?.(error.message, "error");
    } finally {
      done();
      trackerReviewBusy = false;
      trackerReviewAction = "";
      for (const control of controls) if (control.isConnected !== false) control.disabled = false;
      await refresh?.();
    }
  });
}
