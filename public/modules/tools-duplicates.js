import { buildAuthHeaders } from "./auth.js?v=2.7.1.2.0";
import { sourceLabel } from "./dashboard-date-burst-card.js?v=2.7.1.2.0";
import { state } from "./state.js?v=2.7.1.2.0";
import { escapeHtml, escapeAttribute, episodeCode, formatDate, platformName } from "./utils.js?v=2.7.1.2.0";

// ── Library-wide duplicate watch cleanup ────────────────────────────────────
// A result of Check my library. The server judges every repeat watch
// (repeatWatchPolicy.js). Only "watched" flags with no playback can be removed
// together, after a fresh count and a confirmation. Repeats with no evidence
// either way are listed with their own Keep this and Remove buttons. Kept ones are
// not listed again until restored under Earlier repairs and dismissed items.
// Tracked rewatches, watches added by hand and real plays are never listed.

let _setMessage = () => {};
let _showConfirmModal = () => {};
let _loadHistory = async () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};
let reviewRows = new Map();
const keptRows = new Map();

const LISTED_ROWS = 20;
const KINDS = [
  { mediaType: "episode", button: "duplicateWatchTvButton", label: "TV" },
  { mediaType: "movie", button: "duplicateWatchMovieButton", label: "film" },
];

export function initDuplicateWatchTools(callbacks = {}) {
  if (callbacks.setMessage) _setMessage = callbacks.setMessage;
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  for (const kind of KINDS) byId(kind.button)?.addEventListener("click", () => runDuplicateWatchCleanup(kind.mediaType));
  byId("duplicateWatchList")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-repeat-watch]");
    if (!button) return;
    if (button.dataset.repeatAction === "keep") setKept(reviewRows.get(button.dataset.repeatWatch), true, "duplicateWatchList");
    else removeOneWatch(button);
  });
  byId("duplicateWatchKept")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-repeat-watch]");
    const row = button && [...keptRows.values()].flat().find((entry) => entry.id === button.dataset.repeatWatch);
    setKept(row, false, "duplicateWatchKept");
  });
}

function byId(id) { return document.getElementById(id); }

function plural(count, one, many = `${one}s`) {
  return `${Number(count).toLocaleString()} ${count === 1 ? one : many}`;
}

function showResult(text, tone, logId = "duplicateWatchLog") {
  const log = byId(logId);
  if (log) {
    log.textContent = text;
    log.classList.remove("hidden");
  }
  _setMessage(text, tone);
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: "no-store",
    ...options,
    headers: { ...buildAuthHeaders(state.token), ...(options.body ? { "Content-Type": "application/json" } : {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

export const scanRepeatWatches = (mediaType) => request(`/api/duplicate-watch-scan?mediaType=${mediaType}`);
export const removeRepeatWatches = (mediaType, ids) => request("/api/duplicate-watch-cleanup", { method: "POST", body: JSON.stringify({ mediaType, ...(ids ? { ids } : {}) }) });

function rowName(row) {
  const title = row.showTitle || row.title || "Unknown";
  return row.season == null || row.episode == null ? title : `${title} ${episodeCode(row.season, row.episode)}`;
}

const REVIEW_ACTIONS = { keep: "Keep this", remove: "Remove" };
const KEPT_ACTIONS = { restore: "Restore for review" };

function rowHtml(row, actions) {
  // platformName calls every source it does not know Plex, imports included.
  const from = row.source ? ` (${/_import$/.test(row.source) ? `${sourceLabel(row.source)} import` : platformName(row.source)})` : "";
  const buttons = Object.entries(actions || {}).map(([action, label]) => `<button class="button-ghost" type="button" data-repeat-action="${action}" data-repeat-watch="${escapeAttribute(row.id)}" aria-label="${escapeAttribute(`${label}: the ${formatDate(row.watchedAt)} watch of ${rowName(row)}`)}">${label}</button>`).join("");
  return `<li><span>${escapeHtml(rowName(row))}</span><span>${escapeHtml(`${formatDate(row.watchedAt)}${from}. First watched ${formatDate(row.oldestWatchedAt)}`)}</span>${buttons ? `<div class="library-check-row-actions">${buttons}</div>` : ""}</li>`;
}

function rowsHtml(rows, actions) {
  return `<ul class="playstate-alias-rows library-check-rows${actions ? " library-check-rows--action" : ""}">${rows.map((row) => rowHtml(row, actions)).join("")}</ul>`;
}

function listHtml(heading, rows, total, actions, expanded = false) {
  if (!total) return "";
  const list = (items) => rowsHtml(items, actions);
  const rest = rows.slice(LISTED_ROWS);
  const more = rest.length ? `<details class="library-check-more"${expanded ? " open" : ""}><summary>Show ${rest.length.toLocaleString()} more</summary>${list(rest)}</details>` : "";
  const note = total > rows.length ? `<p class="playstate-alias-note">Listing ${rows.length.toLocaleString()} of ${Number(total).toLocaleString()}.</p>` : "";
  return `<article class="playstate-alias-show"><h4>${escapeHtml(heading)}</h4>${list(rows.slice(0, LISTED_ROWS))}${more}${note}</article>`;
}

// Read-only. TV and films are checked separately, so one can fail without
// hiding what the other found.
export async function scanDuplicateWatches() {
  const errors = [];
  const remove = { rows: [], total: 0 };
  const review = { rows: [], total: 0 };
  for (const kind of KINDS) {
    const button = byId(kind.button);
    let removable = 0;
    try {
      const body = await scanRepeatWatches(kind.mediaType);
      removable = Number(body.removable || 0);
      remove.total += removable;
      remove.rows.push(...(body.removableRows || []));
      review.total += Number(body.review || 0);
      review.rows.push(...(body.reviewRows || []).map((row) => ({ ...row, mediaType: kind.mediaType })));
      storeKept(kind.mediaType, body);
    } catch (error) {
      errors.push(`${kind.label}: ${error.message}`);
    }
    if (button) {
      button.classList.toggle("hidden", !removable);
      button.textContent = `Remove ${plural(removable, `false ${kind.label} watch`, `false ${kind.label} watches`)}`;
    }
  }
  reviewRows = new Map(review.rows.map((row) => [row.id, row]));
  const list = byId("duplicateWatchList");
  if (list) {
    const expanded = Boolean(list.querySelector(".library-check-more[open]"));
    list.innerHTML = [
      listHtml(`Can be removed: ${remove.total.toLocaleString()}`, remove.rows, remove.total, null),
      listHtml(`Look at these yourself: ${review.total.toLocaleString()}`, review.rows, review.total, REVIEW_ACTIONS, expanded),
    ].join("");
    list.classList.toggle("hidden", !remove.total && !review.total);
  }
  byId("duplicateWatchReviewNote")?.classList.toggle("hidden", !review.total);
  return {
    fix: remove.total,
    look: review.total,
    status: remove.total ? `${remove.total.toLocaleString()} to remove` : review.total ? `${review.total.toLocaleString()} to look at` : "",
    error: errors.join("; "),
  };
}

function storeKept(mediaType, body) {
  keptRows.set(mediaType, (body.keptRows || []).map((row) => ({ ...row, mediaType })));
  const list = byId("duplicateWatchKept");
  if (!list) return;
  const rows = [...keptRows.values()].flat();
  list.innerHTML = rows.length ? rowsHtml(rows, KEPT_ACTIONS) : '<p class="playstate-alias-note">No kept watches.</p>';
}

// For Earlier repairs and dismissed items, before any check has run.
export async function loadKeptWatches() {
  for (const { mediaType } of KINDS) storeKept(mediaType, await scanRepeatWatches(mediaType));
}

// No confirmation: nothing is deleted or sent, and it can be undone. The list's
// buttons wait for the new scan, so a second click cannot act on an old list.
async function setKept(row, keep, listId) {
  if (!row) return;
  const logId = keep ? "duplicateWatchLog" : "libraryCheckHistoryLog";
  const watch = `the ${formatDate(row.watchedAt)} watch of ${rowName(row)}`;
  // The other box may still hold the message this action undoes.
  byId(keep ? "libraryCheckHistoryLog" : "duplicateWatchLog")?.classList.add("hidden");
  const buttons = [...byId(listId).querySelectorAll("button")];
  buttons.forEach((button) => { button.disabled = true; });
  try {
    await request("/api/duplicate-watch-keep", { method: "POST", body: JSON.stringify({ mediaType: row.mediaType, id: row.id, keep }) });
    showResult(keep
      ? `Kept ${watch}. It will not be listed again. You can restore it under Earlier repairs and dismissed items.`
      : `Restored ${watch}. It is listed again under Duplicate watches.`, "success", logId);
  } catch (error) {
    showResult(`${keep ? "Keeping" : "Restoring"} the watch failed: ${error.message}`, "error", logId);
  }
  await _recheck("remove-duplicate-watches");
  buttons.forEach((button) => { button.disabled = false; });
}

async function refreshAfterRemoval() {
  await _clearDerivedUiCaches();
  await _loadHistory({ force: true });
}

function removeOneWatch(button) {
  const row = reviewRows.get(button.dataset.repeatWatch);
  if (!row) return;
  const name = rowName(row);
  _showConfirmModal(
    `Remove the ${formatDate(row.watchedAt)} watch of ${name}?\n\nPlekt cannot tell whether this was a real rewatch. The first watch, ${formatDate(row.oldestWatchedAt)}, is kept. The corrected watch state is sent to every connected app. This cannot be undone.`,
    async () => {
      button.disabled = true;
      try {
        await request("/api/delete-watch-date", { method: "POST", body: JSON.stringify({ id: row.id }) });
        showResult(`Removed the ${formatDate(row.watchedAt)} watch of ${name}.`, "success");
        await refreshAfterRemoval();
      } catch (error) {
        button.disabled = false;
        showResult(`Removing the watch failed: ${error.message}`, "error");
      }
      await _recheck("remove-duplicate-watches");
    },
    { title: "Remove this watch", approveLabel: "Remove" },
  );
}

export async function runDuplicateWatchCleanup(mediaType) {
  const kind = KINDS.find((entry) => entry.mediaType === mediaType);
  const button = kind && byId(kind.button);
  if (!button) return;
  const one = `false ${kind.label} watch`;
  const many = `false ${kind.label} watches`;

  button.disabled = true;
  let ids = [];
  try {
    ids = (await scanRepeatWatches(mediaType)).removableIds || [];
  } catch (error) {
    showResult(`Counting ${many} failed: ${error.message}`, "error");
    return;
  } finally {
    button.disabled = false;
  }
  if (!ids.length) {
    showResult(`There are no ${many} left to remove.`, "success");
    await _recheck("remove-duplicate-watches");
    return;
  }

  _showConfirmModal(
    `Remove ${plural(ids.length, one, many)}?\n\n` +
    "An app only marked these as watched, with no playback, and Plekt already has an earlier watch of each. The earliest watch, tracked rewatches, watches you added and real plays are kept. The corrected watch state is sent to every connected app. This cannot be undone.",
    async () => {
      button.disabled = true;
      try {
        const removed = Number((await removeRepeatWatches(mediaType)).removed || 0);
        showResult(`Removed ${plural(removed, one, many)}. The corrected watch state was sent to every connected app.`, "success");
        await refreshAfterRemoval();
      } catch (error) {
        showResult(`Removing ${many} failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
      }
      await _recheck("remove-duplicate-watches");
    },
    { title: "Remove false watches", approveLabel: "Remove" },
  );
}
