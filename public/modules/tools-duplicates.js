import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { sourceLabel } from "./dashboard-date-burst-card.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { episodeCode, formatDate, platformName } from "./utils.js?v=2.8.0.0.12";
import { createRowLock, HISTORY_BOX, listHtml, refreshHistoryBehind, rowButtons, rowHtml, rowsHtml, sameRows, showBoxMessage, STALE_LIST, titleLink } from "./tools-library-rows.js?v=2.8.0.0.12";

// ── Library-wide duplicate watch cleanup ────────────────────────────────────
// A result of Check my library. The server judges every repeat watch
// (repeatWatchPolicy.js). Only "watched" flags with no playback can be removed
// together, after a fresh count and a confirmation. Every listed repeat also has
// its own Keep this and Remove buttons, and Remove all removes every listed one.
// Kept ones are not listed or removed by a cleanup until restored under Earlier
// repairs and dismissed items.
// Tracked rewatches, watches added by hand and real plays are never listed.

let _showConfirmModal = () => {};
let _loadHistory = async () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};
const BOX = "remove-duplicate-watches";
let listedRows = new Map();
const keptRows = new Map();
const lock = createRowLock(["duplicateWatchList", "duplicateWatchKept", "duplicateRemoveAllButton"]);

const KINDS = [
  { mediaType: "episode", button: "duplicateWatchTvButton", label: "TV" },
  { mediaType: "movie", button: "duplicateWatchMovieButton", label: "film" },
];

export function initDuplicateWatchTools(callbacks = {}) {
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  for (const kind of KINDS) byId(kind.button)?.addEventListener("click", () => runDuplicateWatchCleanup(kind.mediaType));
  byId("duplicateRemoveAllButton")?.addEventListener("click", () => removeAllRepeatWatches());
  byId("duplicateWatchList")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-row-action]");
    const row = button && listedRows.get(button.dataset.watch);
    if (!row) return;
    if (button.dataset.rowAction === "keep") setKept(row, true);
    else removeOneWatch(row);
  });
  byId("duplicateWatchKept")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-row-action]");
    const row = button && [...keptRows.values()].flat().find((entry) => entry.id === button.dataset.watch);
    if (row) setKept(row, false);
  });
}

function byId(id) { return document.getElementById(id); }

function plural(count, one, many = `${one}s`) {
  return `${Number(count).toLocaleString()} ${count === 1 ? one : many}`;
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

const ROW_ACTIONS = { keep: "Keep this", remove: "Remove" };
const KEPT_ACTIONS = { restore: "Restore for review" };

function watchRow(row, actions) {
  // An import is named as one, not only by its service.
  const from = row.source ? ` (${/_import$/.test(row.source) ? `${sourceLabel(row.source)} import` : platformName(row.source)})` : "";
  return rowHtml(rowName(row), `${formatDate(row.watchedAt)}${from}. First watched ${formatDate(row.oldestWatchedAt)}`,
    rowButtons(actions, { watch: row.id }, `the ${formatDate(row.watchedAt)} watch of ${rowName(row)}`),
    row.page && titleLink(row.showTitle || row.title, row.page, rowName(row)));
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
      remove.rows.push(...(body.removableRows || []).map((row) => ({ ...row, mediaType: kind.mediaType, removable: true })));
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
  listedRows = new Map([...remove.rows, ...review.rows].map((row) => [row.id, row]));
  const list = byId("duplicateWatchList");
  if (list) {
    list.innerHTML = [
      listHtml(`Can be removed: ${remove.total.toLocaleString()}`, remove.rows.map((row) => watchRow(row, ROW_ACTIONS)), { more: "removable", container: list }),
      listHtml(`Look at these yourself: ${review.total.toLocaleString()}`, review.rows.map((row) => watchRow(row, ROW_ACTIONS)), { more: "review", container: list }),
    ].join("");
    list.classList.toggle("hidden", !remove.total && !review.total);
  }
  byId("duplicateWatchReviewNote")?.classList.toggle("hidden", !review.total);
  byId("duplicateRemoveAllButton")?.classList.toggle("hidden", !listedRows.size);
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
  list.innerHTML = rows.length ? rowsHtml(rows.map((row) => watchRow(row, KEPT_ACTIONS))) : '<p class="playstate-alias-note">No kept watches.</p>';
}

// For Earlier repairs and dismissed items, before any check has run.
export async function loadKeptWatches() {
  for (const { mediaType } of KINDS) storeKept(mediaType, await scanRepeatWatches(mediaType));
}

// No confirmation: nothing is deleted or sent, and it can be undone.
function setKept(row, keep) {
  const watch = `the ${formatDate(row.watchedAt)} watch of ${rowName(row)}`;
  const box = keep ? BOX : HISTORY_BOX;
  // The other box may still hold the message this action undoes.
  showBoxMessage(keep ? HISTORY_BOX : BOX);
  return lock(async () => {
    try {
      await request("/api/duplicate-watch-keep", { method: "POST", body: JSON.stringify({ mediaType: row.mediaType, id: row.id, keep }) });
      showBoxMessage(box, keep
        ? `Kept ${watch}. It will not be listed again. You can restore it under Earlier repairs and dismissed items.`
        : `Restored ${watch}. It is listed again under Duplicate watches.`, "success");
    } catch (error) {
      showBoxMessage(box, `${keep ? "Keeping" : "Restoring"} the watch failed: ${error.message}`, "error");
    }
    await _recheck("remove-duplicate-watches");
  });
}

// The server judges the watch again and removes it only while it is still listed.
function removeOneWatch(row) {
  const name = rowName(row);
  const why = row.removable
    ? "An app only marked this as watched, with no playback."
    : "Plekt cannot tell whether this was a real rewatch.";
  _showConfirmModal(
    `Remove the ${formatDate(row.watchedAt)} watch of ${name}?\n\n${why} The first watch, ${formatDate(row.oldestWatchedAt)}, is kept. The corrected watch state is sent to every connected app. This cannot be undone.`,
    () => lock(async () => {
      try {
        const body = await request("/api/duplicate-watch-cleanup", { method: "POST", body: JSON.stringify({ mediaType: row.mediaType, ids: [row.id], ...(row.removable ? {} : { listed: "review" }) }) });
        if (!body.removed) throw new Error("That watch is no longer listed.");
        showBoxMessage(BOX, `Removed the ${formatDate(row.watchedAt)} watch of ${name}.`, "success");
        refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
      } catch (error) {
        showBoxMessage(BOX, `Removing the watch failed: ${error.message}`, "error");
      }
      await _recheck("remove-duplicate-watches");
    }),
    { title: "Remove this watch", approveLabel: "Remove" },
  );
}

// Every listed watch, TV and films, also the possible rewatches. Both are counted
// again first, and a list that no longer matches is drawn again behind the
// question. The server judges each one again before it deletes.
export function removeAllRepeatWatches() {
  return lock(async () => {
    const found = [];
    try {
      for (const kind of KINDS) {
        const body = await scanRepeatWatches(kind.mediaType);
        const flags = (body.removableRows || []).map((row) => row.id);
        const maybe = (body.reviewRows || []).map((row) => row.id);
        found.push({ ...kind, ids: [...flags, ...maybe], flags: flags.length, maybe: maybe.length });
      }
    } catch (error) {
      showBoxMessage(BOX, `Counting duplicate watches failed: ${error.message}`, "error");
      return;
    }
    const sum = (key) => found.reduce((total, kind) => total + kind[key], 0);
    const total = sum("flags") + sum("maybe");
    if (!sameRows(listedRows, found.flatMap((kind) => kind.ids))) {
      showBoxMessage(BOX, STALE_LIST);
      await _recheck("remove-duplicate-watches");
    }
    if (!total) {
      showBoxMessage(BOX, "There are no duplicate watches left to remove.", "success");
      await _recheck("remove-duplicate-watches");
      return;
    }
    const why = [
      sum("flags") ? `${plural(sum("flags"), "watch", "watches")}: an app only marked it as watched, with no playback.` : "",
      sum("maybe") ? `${plural(sum("maybe"), "watch", "watches")}: Plekt cannot tell whether it was a real rewatch.` : "",
    ].filter(Boolean).join("\n");
    _showConfirmModal(
      `Remove all ${plural(total, "listed duplicate watch", "listed duplicate watches")}?\n\nTV: ${found[0].ids.length.toLocaleString()}\nFilms: ${found[1].ids.length.toLocaleString()}\n\n${why}\n\nThe first watch of each is kept, so every title stays watched. Kept watches, tracked rewatches, watches you added and real plays are not removed. The corrected watch state is sent to every connected app. This cannot be undone.`,
      () => lock(async () => {
        const done = [];
        const errors = [];
        let skipped = 0;
        for (const kind of found.filter((entry) => entry.ids.length)) {
          try {
            const body = await request("/api/duplicate-watch-cleanup", { method: "POST", body: JSON.stringify({ mediaType: kind.mediaType, ids: kind.ids, listed: "all" }) });
            done.push(plural(Number(body.removed || 0), `${kind.label} watch`, `${kind.label} watches`));
            skipped += Number(body.skipped || 0);
          } catch (error) {
            errors.push(`Removing ${kind.label} watches failed: ${error.message}`);
          }
        }
        showBoxMessage(BOX, [
          done.length ? `Removed ${done.join(" and ")}.` : "",
          skipped ? `${plural(skipped, "watch", "watches")} no longer listed or kept since, and left alone.` : "",
          ...errors,
        ].filter(Boolean).join(" "), errors.length ? "error" : "success");
        if (done.length) refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
        await _recheck("remove-duplicate-watches");
      }),
      { title: "Remove all duplicate watches", approveLabel: "Remove all" },
    );
  });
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
    showBoxMessage(BOX, `Counting ${many} failed: ${error.message}`, "error");
    return;
  } finally {
    button.disabled = false;
  }
  if (!ids.length) {
    showBoxMessage(BOX, `There are no ${many} left to remove.`, "success");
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
        showBoxMessage(BOX, `Removed ${plural(removed, one, many)}. The corrected watch state was sent to every connected app.`, "success");
        refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
      } catch (error) {
        showBoxMessage(BOX, `Removing ${many} failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
      }
      await _recheck("remove-duplicate-watches");
    },
    { title: "Remove false watches", approveLabel: "Remove" },
  );
}
