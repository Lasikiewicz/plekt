import { buildAuthHeaders } from "./auth.js?v=2.7.1.2.4";
import { state } from "./state.js?v=2.7.1.2.4";
import { platformName, showTitleFrom } from "./utils.js?v=2.7.1.2.4";
import { formatServerLabel } from "./server-disambiguation.js?v=2.7.1.2.4";
import { beginButtonBusy, formatCount } from "./sync-activity-copy.js?v=2.7.1.2.4";
import { canonicalShowKey } from "./sync-activity-issues.js?v=2.7.1.2.4";

let attentionRequestToken = 0;
let syncAttentionLoadPromise = null;
let hooks = {};

export function configureAttentionHooks(nextHooks = {}) {
  hooks = { ...hooks, ...nextHooks };
}

function authHeaders() {
  return buildAuthHeaders(state.token);
}

export async function postJson(url, payload, fallbackError) {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(body.error || `${fallbackError} (${response.status})`), {
      status: response.status,
      response: body,
    });
  }
  return body;
}

export function normalizeAttentionTone(value, fallback = "warning") {
  const normalized = String(value || "").trim().toLowerCase();
  if (["error", "critical", "blocking", "red", "failed", "attention"].includes(normalized)) return "error";
  if (["warning", "warn", "degraded", "amber"].includes(normalized)) return "warning";
  return fallback;
}

export function attentionToneForItem(item = {}) {
  return normalizeAttentionTone(item.severity || item.tone, "warning");
}

export function isAutoCheckTrackerItem(item = {}) {
  return item.source === "tracker_write" && item.automaticRecheck && !item.competing;
}

export function serverAttentionItems() {
  return Array.isArray(state.syncAttention) ? state.syncAttention : [];
}

export function clientAttentionItems() {
  return Array.isArray(state.clientAttention) ? state.clientAttention : [];
}

export function unresolvedMatchSamples() {
  const connections = state.syncActivityMatchReport?.connections;
  if (Array.isArray(connections) && connections.length) {
    return connections.flatMap((entry) => (Array.isArray(entry?.samples) ? entry.samples : []).map((sample) => ({
      ...sample,
      platform: entry.provider || sample.platform || "",
      connectionId: entry.connectionId || "",
      platformLabel: formatServerLabel(state.savedConfig, entry, { peerTargets: connections }) || platformName(entry.provider),
    })));
  }
  const platforms = state.syncActivityMatchReport?.platforms || {};
  return Object.entries(platforms).flatMap(([platform, stats]) => (
    (Array.isArray(stats?.samples) ? stats.samples : []).map((sample) => ({
      ...sample,
      platform,
      platformLabel: platformName(platform),
    }))
  ));
}

export function unresolvedMatchIssueCount() {
  const keys = new Set();
  for (const sample of unresolvedMatchSamples()) {
    const key = sample.id || sample.media_key || `${sample.media_type || ""}|${sample.title || ""}`;
    keys.add(`${key}|${sample.media_type || ""}`);
  }
  return keys.size;
}

export function matchAttentionItem() {
  const samples = unresolvedMatchSamples();
  const issueCount = unresolvedMatchIssueCount();
  if (!issueCount) return null;
  const issueItems = samples.map((sample, index) => ({
    key: `match:${sample.platform}:${sample.id || sample.media_key || index}`,
    sourceRowId: String(sample.id || ""),
    title: sample.title || "Unknown title",
    sourceTitle: sample.title || "Unknown title",
    type: sample.media_type || "movie",
    provider: sample.platform,
    target: sample.platform,
    mediaKey: sample.media_key || "",
    showTitle: sample.show_title || "",
    season: sample.season ?? null,
    episode: sample.episode ?? null,
    watchedAt: sample.watched_at || "",
    reason: `${sample.platformLabel} couldn’t find this title during sync.`,
  }));
  const platforms = [...new Set(samples.map((sample) => sample.platformLabel).filter(Boolean))].join(", ");
  return {
    id: "sync-match-report",
    source: "match_report",
    kind: "cross_platform_match_issues",
    severity: "error",
    summary: `${formatCount(issueCount, "title")} couldn’t be matched${platforms ? ` on ${platforms}` : ""}.`,
    context: { issueCount, issueItems, issueItemsComplete: true },
  };
}

export function attentionItems() {
  const match = matchAttentionItem();
  return [...serverAttentionItems(), ...(match ? [match] : []), ...clientAttentionItems()];
}

export function serverAttentionCount() {
  if (state.syncAttentionLoaded && serverAttentionItems().length === Number(state.syncAttentionCount)) {
    return serverAttentionItems().filter((item) => !isAutoCheckTrackerItem(item)).length;
  }
  const count = Number(state.syncAttentionCount);
  return Number.isFinite(count) && count > 0 ? count : serverAttentionItems().length;
}

export function issueShowTitle(issue = {}) {
  const explicit = String(issue.showTitle || issue.show_title || "").trim();
  if (explicit) return explicit;
  const title = String(issue.title || "").trim();
  const type = String(issue.type || issue.mediaType || "").trim().toLowerCase();
  if (type === "episode" || /\bS\d{1,3}E\d{1,3}\b/i.test(title)) {
    return title.replace(/\s*-?\s*S\d{1,3}E\d{1,3}\b.*$/i, "").trim();
  }
  return "";
}

export function attentionIssueKey(issue = {}) {
  return String(issue.key || issue.sourceRowId || "").trim();
}

export function setSyncAttentionSummary({ count = 0, status = "", severity = "" } = {}) {
  const normalizedCount = Math.max(Number(count) || 0, 0);
  state.syncAttentionCount = normalizedCount;
  state.syncAttentionStatus = normalizedCount > 0 || String(status || "").toLowerCase() === "attention" ? "attention" : "clear";
  state.syncAttentionSeverity = normalizedCount > 0 ? normalizeAttentionTone(severity || status, "error") : "clear";
  if (normalizedCount === 0) {
    state.syncAttention = [];
    if (String(status || "").toLowerCase() !== "attention") state.syncAttentionError = "";
  }
  hooks.onStatusChange?.();
  if (!state.syncActivityPaused) hooks.onRenderAttention?.();
}

export async function loadSyncAttention({ force = false } = {}) {
  if (!state.token || (state.syncAttentionLoading && !force)) return state.syncAttention;
  if (syncAttentionLoadPromise) return syncAttentionLoadPromise;
  const requestToken = ++attentionRequestToken;
  syncAttentionLoadPromise = (async () => {
    state.syncAttentionLoading = true;
    state.syncAttentionError = "";
    hooks.onRenderAttention?.();
    try {
      const response = await fetch("/api/sync-attention", { headers: authHeaders(), cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `Couldn’t load sync issues (${response.status})`);
      if (requestToken !== attentionRequestToken) return state.syncAttention;
      state.syncAttention = Array.isArray(body.attention) ? body.attention : [];
      state.syncAttentionCount = Math.max(Number(body.count) || state.syncAttention.length, 0);
      state.syncAttentionStatus = state.syncAttentionCount ? "attention" : "clear";
      state.syncAttentionSeverity = state.syncAttentionCount
        ? (state.syncAttention.some((item) => attentionToneForItem(item) === "error") ? "error" : "warning")
        : "clear";
      state.syncAttentionLoaded = true;
      return state.syncAttention;
    } catch (error) {
      if (requestToken === attentionRequestToken) {
        state.syncAttentionError = error.message || "Couldn’t load sync issues.";
        state.syncAttentionStatus = "attention";
        state.syncAttentionSeverity = "error";
      }
      throw error;
    } finally {
      if (requestToken === attentionRequestToken) {
        state.syncAttentionLoading = false;
        hooks.onStatusChange?.();
        hooks.onRenderAttention?.();
      }
    }
  })();
  try {
    return await syncAttentionLoadPromise;
  } finally {
    syncAttentionLoadPromise = null;
  }
}

export async function skipSyncAttention(id) {
  const key = String(id || "").trim();
  if (!key || state.syncAttentionSkipping || state.syncAttentionIssueSkipping || state.syncAttentionIssueRetrying) return null;
  state.syncAttentionSkipping = key;
  state.syncAttentionError = "";
  hooks.onRenderAttention?.();
  try {
    const body = await postJson("/api/sync-attention", { id: key }, "Could not skip sync issue");
    await loadSyncAttention({ force: true });
    return body;
  } catch (error) {
    state.syncAttentionError = error.message || "Could not skip sync issue.";
    throw error;
  } finally {
    state.syncAttentionSkipping = "";
    hooks.onRenderAttention?.();
  }
}

export async function skipSyncAttentionItem(id, itemKey) {
  const parentId = String(id || "").trim();
  const issueKey = String(itemKey || "").trim();
  if (!parentId || !issueKey || state.syncAttentionSkipping || state.syncAttentionIssueSkipping || state.syncAttentionIssueRetrying) return null;
  const actionKey = `${parentId}:${issueKey}`;
  state.syncAttentionIssueSkipping = actionKey;
  state.syncAttentionError = "";
  hooks.onRenderAttention?.();
  try {
    const body = await postJson("/api/sync-attention", { id: parentId, itemKey: issueKey, action: "skip-item" }, "Could not skip restore item");
    await loadSyncAttention({ force: true });
    return body;
  } catch (error) {
    state.syncAttentionError = error.message || "Could not skip restore item.";
    throw error;
  } finally {
    if (state.syncAttentionIssueSkipping === actionKey) state.syncAttentionIssueSkipping = "";
    hooks.onRenderAttention?.();
  }
}

export async function retrySyncAttentionItem(id, itemKey) {
  const parentId = String(id || "").trim();
  const issueKey = String(itemKey || "").trim();
  if (!parentId || !issueKey || state.syncAttentionSkipping || state.syncAttentionIssueSkipping || state.syncAttentionIssueRetrying) return null;
  const actionKey = `${parentId}:${issueKey}`;
  state.syncAttentionIssueRetrying = actionKey;
  state.syncAttentionIssueRetryTerminal = { actionKey, status: "running", lines: ["Retrying item…"] };
  state.syncAttentionError = "";
  hooks.onRenderAttention?.();
  try {
    const body = await postJson("/api/sync-attention", { id: parentId, itemKey: issueKey, action: "repair" }, "Could not retry restore item");
    state.syncAttentionIssueRetryTerminal = { actionKey, status: "success", lines: [body.message || "Retry completed."] };
    await loadSyncAttention({ force: true });
    return body;
  } catch (error) {
    state.syncAttentionIssueRetryTerminal = { actionKey, status: "error", lines: [error.message || "Retry failed."] };
    state.syncAttentionError = error.message || "Could not retry restore item.";
    throw error;
  } finally {
    if (state.syncAttentionIssueRetrying === actionKey) state.syncAttentionIssueRetrying = "";
    hooks.onRenderAttention?.();
  }
}

export async function skipSyncAttentionShow(id, showKey) {
  const parentId = String(id || "").trim();
  const key = String(showKey || "").trim();
  const parent = (state.syncAttention || []).find((c) => String(c.id) === parentId);
  const issues = (Array.isArray(parent?.context?.issueItems) ? parent.context.issueItems : [])
    .filter((issue) => canonicalShowKey(issueShowTitle(issue)) === key);
  const itemKeys = issues.map(attentionIssueKey).filter(Boolean);
  if (!parentId || !itemKeys.length || state.syncAttentionSkipping || state.syncAttentionShowSkipping || state.syncAttentionShowRetrying) return null;
  const actionKey = `${parentId}:${key}`;
  state.syncAttentionShowSkipping = actionKey;
  state.syncAttentionError = "";
  hooks.onRenderAttention?.();
  try {
    let result = null;
    if (itemKeys.length === 1) {
      result = await postJson("/api/sync-attention", { id: parentId, itemKey: itemKeys[0], action: "skip-item" }, "Could not skip item");
    } else {
      try {
        result = await postJson("/api/sync-attention", { id: parentId, itemKeys, action: "skip-items" }, "Could not skip show items");
      } catch (err) {
        if (err.status === 400 && /unsupported/i.test(err.message || "")) {
          for (const singleKey of itemKeys) result = await postJson("/api/sync-attention", { id: parentId, itemKey: singleKey, action: "skip-item" }, "Could not skip item");
        } else throw err;
      }
    }
    await loadSyncAttention({ force: true });
    return result;
  } finally {
    if (state.syncAttentionShowSkipping === actionKey) state.syncAttentionShowSkipping = "";
    hooks.onRenderAttention?.();
  }
}

export async function retrySyncAttentionShow(id, showKey) {
  const parentId = String(id || "").trim();
  const key = String(showKey || "").trim();
  const parent = (state.syncAttention || []).find((c) => String(c.id) === parentId);
  const issues = (Array.isArray(parent?.context?.issueItems) ? parent.context.issueItems : [])
    .filter((issue) => canonicalShowKey(issueShowTitle(issue)) === key);
  const repairable = issues.filter((issue) => Boolean(attentionIssueKey(issue)) && issue.candidate !== true);
  if (!parentId || !repairable.length || state.syncAttentionShowSkipping || state.syncAttentionShowRetrying) return null;
  const actionKey = `${parentId}:${key}`;
  if (!state.syncAttentionExpandedShows) state.syncAttentionExpandedShows = new Set();
  state.syncAttentionExpandedShows.add(actionKey);
  state.syncAttentionShowRetrying = actionKey;
  state.syncAttentionShowRetryTerminal = { actionKey, status: "running", lines: [`Retrying ${repairable.length} plays…`] };
  hooks.onRenderAttention?.();
  let succeeded = 0;
  let failed = 0;
  for (const [index, issue] of repairable.entries()) {
    try {
      await postJson("/api/sync-attention", { id: parentId, itemKey: attentionIssueKey(issue), action: "repair" }, "Retry failed");
      succeeded += 1;
      state.syncAttentionShowRetryTerminal.lines.push(`[${index + 1}/${repairable.length}] ${issue.title || "Play"}: Repaired`);
    } catch (error) {
      failed += 1;
      state.syncAttentionShowRetryTerminal.lines.push(`[${index + 1}/${repairable.length}] ${issue.title || "Play"}: ${error.message}`);
    }
    hooks.onRenderAttention?.();
  }
  state.syncAttentionShowRetryTerminal.status = failed > 0 ? (succeeded > 0 ? "partial" : "error") : "success";
  try {
    await loadSyncAttention({ force: true });
  } finally {
    if (state.syncAttentionShowRetrying === actionKey) state.syncAttentionShowRetrying = "";
    hooks.onRenderAttention?.();
  }
  return { succeeded, failed, total: repairable.length };
}

function clientAttentionRoute() {
  return typeof window === "undefined" ? "" : `${window.location.pathname || "/"}${window.location.search || ""}${window.location.hash || ""}`;
}

export function recordClientAttention(message, tone = "error", options = {}) {
  const text = String(message || "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const route = String(options.route || clientAttentionRoute());
  const sig = `${route}\n${text}`.slice(0, 600);
  let hash = 0;
  for (let i = 0; i < sig.length; i += 1) hash = (((hash << 5) - hash) + sig.charCodeAt(i)) | 0;
  const id = `client:${Math.abs(hash).toString(36)}`;
  const item = {
    id,
    source: "client",
    kind: "client_request_failure",
    severity: normalizeAttentionTone(tone, "error"),
    title: String(options.title || "Request needs attention").trim(),
    summary: String(options.summary || text),
    explanation: String(options.explanation || "Plekt couldn’t finish that action."),
    recommendations: Array.isArray(options.recommendations) ? options.recommendations.filter(Boolean) : ["Check your connection in Settings, then retry."],
    canSkip: false,
    createdAt: Date.now(),
    context: {
      ...(options.context && typeof options.context === "object" ? options.context : {}),
      route,
      ...(options.retry && typeof options.retry === "object" ? { retry: options.retry } : {}),
    },
  };
  state.clientAttention = [item, ...clientAttentionItems().filter((c) => c.id !== id)].slice(0, 8);
  hooks.onStatusChange?.();
  hooks.onRenderAttention?.();
  return item;
}

export function clearClientAttention() {
  if (!clientAttentionItems().length) return;
  state.clientAttention = [];
  hooks.onStatusChange?.();
  hooks.onRenderAttention?.();
}

export function clearClientAttentionForRoute(route = clientAttentionRoute()) {
  const target = String(route || "");
  const remaining = clientAttentionItems().filter((item) => String(item.context?.route || "") !== target);
  if (remaining.length === clientAttentionItems().length) return;
  state.clientAttention = remaining;
  hooks.onStatusChange?.();
  hooks.onRenderAttention?.();
}

export async function retryClientAttention(id) {
  const key = String(id || "").trim();
  const item = clientAttentionItems().find((c) => String(c.id || "") === key);
  const retry = item?.context?.retry;
  if (!key || !retry?.endpoint || state.clientAttentionRetrying) return null;
  state.clientAttentionRetrying = key;
  hooks.onRenderAttention?.();
  try {
    const response = await fetch(String(retry.endpoint), {
      method: String(retry.method || "POST").toUpperCase(),
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: retry.body == null ? undefined : JSON.stringify(retry.body),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Retry failed (${response.status})`);
    state.clientAttention = clientAttentionItems().filter((c) => String(c.id || "") !== key);
    return body;
  } catch (error) {
    state.clientAttention = clientAttentionItems().map((c) => (c.id === key ? {
      ...c,
      summary: `Retry failed. ${c.summary || ""}`,
      explanation: `${error.message || "Retry failed."} Fix the issue and try again.`,
      context: { ...(c.context || {}), failureReason: String(error?.message || "Retry failed.").trim() },
    } : c));
    throw error;
  } finally {
    if (state.clientAttentionRetrying === key) state.clientAttentionRetrying = "";
    hooks.onStatusChange?.();
    hooks.onRenderAttention?.();
  }
}

export async function resolveFixMatchAnchor(issue = {}) {
  const sourceRowId = String(issue.sourceRowId || "").trim();
  if (sourceRowId) {
    const res = await fetch(`/api/history?id=${encodeURIComponent(sourceRowId)}`, { headers: authHeaders(), cache: "no-store" }).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    if (body?.row?.id) return body.row;
  }
  const type = String(issue.type || issue.mediaType || "").trim().toLowerCase();
  const showTitle = String(issue.showTitle || issue.sourceShowTitle || showTitleFrom(issue.sourceTitle || issue.title || "")).trim();
  const search = type === "episode" ? showTitle : String(issue.sourceTitle || issue.title || "").trim();
  if (!search) return null;
  const url = new URL("/api/history", window.location.origin);
  url.searchParams.set("search", search);
  url.searchParams.set("mediaType", type);
  url.searchParams.set("limit", "50");
  url.searchParams.set("dedupe", "false");
  const response = await fetch(url, { headers: authHeaders(), cache: "no-store" }).catch(() => null);
  const body = response?.ok ? await response.json().catch(() => null) : null;
  const rows = Array.isArray(body?.history) ? body.history : [];
  const sourceKey = String(issue.sourceRowId || issue.sourceMediaKey || issue.sourcePlaystateKey || issue.mediaKey || "").trim();
  return (sourceKey && rows.find((r) => String(r.media_key || r.mediaKey || "") === sourceKey)) || rows[0] || null;
}

export async function openAttentionFixMatch(issue = {}) {
  const cb = hooks.getCallbacks?.() || {};
  const type = String(issue.type || issue.mediaType || "").trim().toLowerCase() === "episode" ? "episode" : "movie";
  const anchor = await resolveFixMatchAnchor(issue);
  if (!anchor?.id) {
    if (issue.localHref) {
      cb.navigateTo?.(issue.localHref);
      cb.setMessage?.("Opened the title page so you can check its match.", "warning");
      return;
    }
    throw new Error("Couldn’t find that local watch record to fix its match.");
  }
  const currentTitle = type === "episode"
    ? String(issue.showTitle || issue.sourceShowTitle || showTitleFrom(issue.sourceTitle || issue.title || "")).trim()
    : String(issue.sourceTitle || issue.title || anchor.title || "").trim();
  cb.openFixMatchDialog?.(null, anchor.id, currentTitle, type, async () => {
    cb.setMessage?.("Match updated. You can retry this update now.", "success");
    await loadSyncAttention({ force: true }).catch(() => null);
    await Promise.resolve(cb.refreshAll?.()).catch(() => null);
  }, { headerTitle: `Fix match · ${currentTitle}` });
}

export async function handleAttentionActionClick(event, { openConfirmDialog, openFixMatchDialog, setMessage, refreshAll } = {}) {
  const matchDismiss = event.target.closest("[data-sync-attention-match-dismiss-id]");
  if (matchDismiss && !matchDismiss.disabled) {
    const id = String(matchDismiss.dataset.syncAttentionMatchDismissId || "").trim();
    const done = beginButtonBusy(matchDismiss, "Dismissing…");
    postJson("/api/sync-match-report/dismiss", { id }, "Could not dismiss match warning")
      .then(() => { setMessage?.("Match warning dismissed.", "muted"); return refreshAll?.(); })
      .catch((err) => setMessage?.(err.message, "error"))
      .finally(done);
    return true;
  }

  const matchFix = event.target.closest("[data-sync-attention-match-fix-id]");
  if (matchFix) {
    const id = String(matchFix.dataset.syncAttentionMatchFixId || "").trim();
    const mediaType = String(matchFix.dataset.syncAttentionMatchFixType || "movie").trim().toLowerCase() === "episode" ? "episode" : "movie";
    openFixMatchDialog?.(null, id, String(matchFix.dataset.syncAttentionMatchFixTitle || "").trim(), mediaType, refreshAll);
    return true;
  }

  const attFixMatch = event.target.closest("[data-sync-attention-fix-match]");
  if (attFixMatch && !attFixMatch.disabled) {
    const parent = (state.syncAttention || []).find((c) => String(c.id) === String(attFixMatch.dataset.syncAttentionFixMatch || ""));
    const issue = (Array.isArray(parent?.context?.issueItems) ? parent.context.issueItems : []).find((i) => attentionIssueKey(i) === String(attFixMatch.dataset.syncAttentionItemKey || ""));
    if (issue) {
      const done = beginButtonBusy(attFixMatch, "Opening…");
      openAttentionFixMatch(issue).catch((err) => setMessage?.(err.message, "error")).finally(done);
    }
    return true;
  }

  const clientRetry = event.target.closest("[data-sync-client-retry]");
  if (clientRetry && !clientRetry.disabled) {
    const done = beginButtonBusy(clientRetry, "Retrying…");
    retryClientAttention(clientRetry.dataset.syncClientRetry)
      .then(() => setMessage?.("Update completed.", "success"))
      .catch((e) => setMessage?.(e.message, "error"))
      .finally(done);
    return true;
  }

  const toggleShow = event.target.closest("[data-sync-attention-toggle-show]");
  if (toggleShow && !event.target.closest("button")) {
    const actionKey = `${toggleShow.dataset.syncAttentionToggleShow}:${toggleShow.dataset.syncAttentionShowKey}`;
    if (!state.syncAttentionExpandedShows) state.syncAttentionExpandedShows = new Set();
    if (state.syncAttentionExpandedShows.has(actionKey)) state.syncAttentionExpandedShows.delete(actionKey);
    else state.syncAttentionExpandedShows.add(actionKey);
    hooks.onRenderAttention?.();
    return true;
  }

  const retryShow = event.target.closest("[data-sync-attention-retry-show]");
  if (retryShow && !retryShow.disabled) {
    const done = beginButtonBusy(retryShow, "Retrying…");
    retrySyncAttentionShow(retryShow.dataset.syncAttentionRetryShow, retryShow.dataset.syncAttentionShowKey)
      .catch((e) => setMessage?.(e.message, "error"))
      .finally(done);
    return true;
  }

  const skipShow = event.target.closest("[data-sync-attention-skip-show]");
  if (skipShow && !skipShow.disabled) {
    if (!await openConfirmDialog?.({ title: "Skip this show from restore?", body: "Remaining plays for this show will be skipped in the paused restore.", confirmLabel: "Skip show" })) return true;
    const done = beginButtonBusy(skipShow, "Skipping…");
    skipSyncAttentionShow(skipShow.dataset.syncAttentionSkipShow, skipShow.dataset.syncAttentionShowKey)
      .catch((e) => setMessage?.(e.message, "error"))
      .finally(done);
    return true;
  }

  const retryItem = event.target.closest("[data-sync-attention-retry-item]");
  if (retryItem && !retryItem.disabled) {
    const done = beginButtonBusy(retryItem, "Retrying…");
    retrySyncAttentionItem(retryItem.dataset.syncAttentionRetryItem, retryItem.dataset.syncAttentionItemKey)
      .catch((e) => setMessage?.(e.message, "error"))
      .finally(done);
    return true;
  }

  const skipItem = event.target.closest("[data-sync-attention-skip-item]");
  if (skipItem && !skipItem.disabled) {
    if (!await openConfirmDialog?.({ title: "Skip this item?", body: "Your local watch history stays unchanged. Only this restore warning is skipped.", confirmLabel: "Skip" })) return true;
    const done = beginButtonBusy(skipItem, "Skipping…");
    skipSyncAttentionItem(skipItem.dataset.syncAttentionSkipItem, skipItem.dataset.syncAttentionItemKey)
      .catch((e) => setMessage?.(e.message, "error"))
      .finally(done);
    return true;
  }

  const skipBtn = event.target.closest("[data-sync-attention-skip]");
  if (skipBtn && !skipBtn.disabled) {
    const id = String(skipBtn.dataset.syncAttentionSkip || "");
    const item = (state.syncAttention || []).find((c) => String(c.id) === id);
    if (item?.source !== "tracker_write") {
      if (!await openConfirmDialog?.({ title: item?.skipLabel ? `${item.skipLabel}?` : "Skip this sync blocker?", body: "Your watch history stays unchanged.", confirmLabel: item?.skipLabel || "Skip" })) return true;
    }
    const done = beginButtonBusy(skipBtn, item?.source === "tracker_write" ? "Cancelling…" : "Skipping…");
    const copyRow = skipBtn.closest?.(".sync-tracker-copy-row");
    copyRow?.classList?.add("is-busy");
    skipSyncAttention(id)
      .catch((e) => setMessage?.(e.message, "error"))
      .finally(() => {
        done();
        copyRow?.classList?.remove("is-busy");
      });
    return true;
  }

  return false;
}
