import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { sourceLabel } from "./dashboard-date-burst-card.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, episodeCode, formatDate, platformName } from "./utils.js?v=2.8.0.0.13";
import { createRowLock, HISTORY_BOX, listHtml, refreshHistoryBehind, rowButtons, rowHtml, rowsHtml, sameRows, showBoxMessage, STALE_LIST, titleLink } from "./tools-library-rows.js?v=2.8.0.0.13";

// Two results of Check my library: suspicious watches and missing episode names.
// Each has a read-only scan and a separate fix that asks first. The Remove
// Suspicious Watches and Restore Episode Names fixes send nothing to connected
// apps. Remove on one suspicious watch, Remove all, or Fix Match on a show, does
// what that change does anywhere else in Plekt.

let _showConfirmModal = () => {};
let _loadHistory = async () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};
let _openFixMatchDialog = () => {};
let suspicious = new Map();
let keptSuspicious = new Map();
let gapShows = new Map();

const ROW_ACTIONS = { keep: "Keep", remove: "Remove" };
const SUSPICIOUS_BOX = "phantom-watch-audit";
const NAMES_BOX = "episode-title-gap-fix";
const suspiciousLock = createRowLock(["phantomAuditList", "phantomWatchKept", "phantomRemoveAllButton"]);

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

function rowName(row = {}) {
  const title = row.show_title || row.title || "Unknown";
  return row.season == null || row.episode == null ? title : `${title} ${episodeCode(row.season, row.episode)}`;
}

function showList(id, html) {
  const list = byId(id);
  if (!list) return;
  list.innerHTML = html;
  list.classList.toggle("hidden", !html);
}

// ── Suspicious watches ──────────────────────────────────────────────────────

const KINDS = { hand: "Added by hand", flag: "Marked watched, not played", duplicate: "Duplicate of a synced watch" };

export function watchKindLabel({ kind, source }) {
  if (KINDS[kind]) return KINDS[kind];
  if (!source) return "Source unknown";
  return `Synced from ${/_import$/.test(source) ? `${sourceLabel(source)} import` : platformName(source)}`;
}

// The source follows only when the kind does not already say it.
const when = (row) => `${watchKindLabel(row)}. ${formatDate(row.watched_at)}${row.kind === "duplicate" || row.kind === "flag" ? ` (${platformName(row.source)})` : ""}`;
const watchName = (row) => `the ${formatDate(row.watched_at)} watch of ${rowName(row)}`;

function suspiciousRow(row, detail, actions = ROW_ACTIONS) {
  return rowHtml(rowName(row), detail, rowButtons(actions, { watch: row.id }, watchName(row)),
    row.page && titleLink(row.show_title || row.title, row.page, rowName(row)));
}

function showKeptSuspicious(rows) {
  keptSuspicious = new Map(rows.map((row) => [row.id, row]));
  const list = byId("phantomWatchKept");
  if (!list) return;
  list.innerHTML = rows.length
    ? rowsHtml(rows.map((row) => suspiciousRow(row, when(row), { restore: "Restore for review" })))
    : '<p class="playstate-alias-note">No kept suspicious watches.</p>';
}

export async function scanSuspiciousWatches() {
  const body = await request("/api/phantom-watch-audit");
  const fix = Number(body.removable_count || 0);
  const look = Number(body.review_only_count || 0);
  const removable = body.removable_rows || [];
  const review = (body.review_only || []).map((group) => ({ ...group.records?.at(-1), gap: group.gap_seconds }));
  suspicious = new Map([...removable, ...review].map((row) => [row.id, row]));
  const list = byId("phantomAuditList");
  showList("phantomAuditList", [
    listHtml(`Can be removed: ${fix.toLocaleString()}`, removable.map((row) => suspiciousRow(row, when(row))), { more: "removable", container: list }),
    listHtml(`Look at these yourself: ${look.toLocaleString()}`, review.map((row) => {
      const minutes = Math.round(Number(row.gap || 0) / 60);
      return suspiciousRow(row, `${when(row)}, ${minutes ? plural(minutes, "minute") : "less than a minute"} after another watch of it`);
    }), { more: "review", container: list }),
  ].join(""));
  showKeptSuspicious(body.kept_rows || []);
  byId("phantomRepairButton")?.classList.toggle("hidden", !fix);
  byId("phantomRemoveAllButton")?.classList.toggle("hidden", !suspicious.size);
  return { fix, look, status: fix ? `${fix.toLocaleString()} to remove` : look ? `${look.toLocaleString()} to look at` : "" };
}

// For Earlier repairs and dismissed items, before any check has run.
export async function loadKeptSuspiciousWatches() {
  showKeptSuspicious((await request("/api/phantom-watch-audit")).kept_rows || []);
}

// No confirmation: nothing is deleted or sent, and it can be undone.
function setSuspiciousKept(row, keep) {
  const box = keep ? SUSPICIOUS_BOX : HISTORY_BOX;
  // The other box may still hold the message this action undoes.
  showBoxMessage(keep ? HISTORY_BOX : SUSPICIOUS_BOX);
  return suspiciousLock(async () => {
    try {
      await request("/api/phantom-watch-keep", { method: "POST", body: JSON.stringify({ id: row.id, keep }) });
      showBoxMessage(box, keep
        ? `Kept ${watchName(row)}. It will not be listed or removed by a cleanup. You can restore it under Earlier repairs and dismissed items.`
        : `Restored ${watchName(row)}. It is listed again under Suspicious watches.`, "success");
    } catch (error) {
      showBoxMessage(box, `${keep ? "Keeping" : "Restoring"} the watch failed: ${error.message}`, "error");
    }
    await _recheck("phantom-watch-audit");
  });
}

// The server says first what would be left, so the question is exact.
function removeSuspicious(row) {
  const name = rowName(row);
  const remove = (extra) => request("/api/phantom-watch-remove", { method: "POST", body: JSON.stringify({ id: row.id, ...extra }) });
  return suspiciousLock(async () => {
    let preview;
    try {
      preview = await remove({ preview: true });
    } catch (error) {
      showBoxMessage(SUSPICIOUS_BOX, `Removing the watch failed: ${error.message}`, "error");
      await _recheck("phantom-watch-audit");
      return;
    }
    const after = preview.outcome === "watched"
      ? `Only this watch is removed. ${name} stays watched: the watch of ${formatDate(preview.other_watched_at)} is kept. The watched state is sent to every connected app.`
      : `This is the only watch of ${name}, so it becomes unwatched in Plekt and in every connected app.`;
    _showConfirmModal(
      `Remove ${watchName(row)}?\n\nKind of watch: ${watchKindLabel(row)}.\n\n${after} This cannot be undone.`,
      () => suspiciousLock(async () => {
        try {
          await remove({ expect: preview.outcome, other_watched_at: preview.other_watched_at });
          showBoxMessage(SUSPICIOUS_BOX, `Removed ${watchName(row)}.`, "success");
          refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
        } catch (error) {
          showBoxMessage(SUSPICIOUS_BOX, `Removing the watch failed: ${error.message}`, "error");
        }
        await _recheck("phantom-watch-audit");
      }),
      { title: "Remove this watch", approveLabel: "Remove" },
    );
  });
}

// Every listed watch, also those to look at. The server counts them again first,
// so the question names each kind and what is left of their titles. A list that no
// longer matches that count is drawn again behind the question.
export function removeAllSuspicious() {
  const remove = (body) => request("/api/phantom-watch-remove-all", { method: "POST", body: JSON.stringify(body) });
  const failed = (error) => showBoxMessage(SUSPICIOUS_BOX, `Removing suspicious watches failed: ${error.message}`, "error");
  return suspiciousLock(async () => {
    let preview;
    try {
      preview = await remove({ preview: true });
    } catch (error) {
      failed(error);
      await _recheck("phantom-watch-audit");
      return;
    }
    const total = preview.rows.length;
    if (!sameRows(suspicious, preview.rows.map((row) => row.id))) {
      showBoxMessage(SUSPICIOUS_BOX, STALE_LIST);
      await _recheck("phantom-watch-audit");
    }
    if (!total) {
      showBoxMessage(SUSPICIOUS_BOX, "There is nothing left to remove.", "success");
      await _recheck("phantom-watch-audit");
      return;
    }
    const kinds = new Map();
    for (const row of preview.rows) kinds.set(watchKindLabel(row), (kinds.get(watchKindLabel(row)) || 0) + 1);
    const unwatched = preview.unwatched.length;
    const stays = total - unwatched;
    const left = unwatched
      ? `${stays ? `${plural(stays, "watch", "watches")}: the title stays watched. ` : ""}${plural(unwatched, "watch", "watches")}: no other watch of the title is left, so it becomes unwatched in Plekt and in every connected app.`
      : "Every title stays watched: another watch of each is kept.";
    _showConfirmModal(
      `Remove all ${plural(total, "listed suspicious watch", "listed suspicious watches")}?\n\n${[...kinds].map(([kind, count]) => `${kind}: ${count.toLocaleString()}`).join("\n")}\n\n${left} Only the listed watches are removed, and the watched state is sent to every connected app. This cannot be undone.`,
      () => suspiciousLock(async () => {
        try {
          const body = await remove({ ids: preview.rows.map((row) => row.id), unwatched: preview.unwatched });
          showBoxMessage(SUSPICIOUS_BOX, [
            `Removed ${plural(body.removed, "suspicious watch", "suspicious watches")}.`,
            body.unwatched ? `${plural(body.unwatched, "watch", "watches")} left no other watch, so the title is now unwatched.` : "",
            body.skipped ? `${plural(body.skipped, "watch", "watches")} no longer listed or kept since, and left alone.` : "",
          ].filter(Boolean).join(" "), "success");
          refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
        } catch (error) {
          failed(error);
        }
        await _recheck("phantom-watch-audit");
      }),
      { title: "Remove all suspicious watches", approveLabel: "Remove all" },
    );
  });
}

function onSuspiciousClick(event) {
  const button = event.target.closest("[data-row-action]");
  if (!button) return;
  const action = button.dataset.rowAction;
  const row = (action === "restore" ? keptSuspicious : suspicious).get(button.dataset.watch);
  if (!row) return;
  if (action === "remove") removeSuspicious(row);
  else setSuspiciousKept(row, action === "keep");
}

export async function runPhantomWatchRepair() {
  const button = byId("phantomRepairButton");
  if (!button) return;
  button.disabled = true;
  let count = 0;
  try {
    // Counted again, so the question names what would be removed now.
    count = Number((await request("/api/phantom-watch-audit")).removable_count || 0);
  } catch (error) {
    showBoxMessage(SUSPICIOUS_BOX, `Could not count the watches: ${error.message}`, "error");
    return;
  } finally {
    button.disabled = false;
  }
  if (!count) {
    showBoxMessage(SUSPICIOUS_BOX, "There is nothing left to remove.", "success");
    await _recheck("phantom-watch-audit");
    return;
  }
  _showConfirmModal(
    `Remove ${plural(count, "suspicious watch", "suspicious watches")} from Plekt?\n\nThese look like import errors, not real plays. Watches you marked by hand are kept. Nothing is sent to connected apps. This cannot be undone.`,
    async () => {
      button.disabled = true;
      try {
        const body = await request("/api/phantom-watch-repair", { method: "POST", body: "{}" });
        showBoxMessage(SUSPICIOUS_BOX, `Removed ${plural(Number(body.deleted || 0), "suspicious watch", "suspicious watches")}.`, "success");
        refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
      } catch (error) {
        showBoxMessage(SUSPICIOUS_BOX, `Removing suspicious watches failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
      }
      await _recheck("phantom-watch-audit");
    },
    { title: "Remove suspicious watches", approveLabel: "Remove" },
  );
}

// ── Missing episode names ───────────────────────────────────────────────────

export async function scanEpisodeNames() {
  const body = await request("/api/episode-title-audit");
  const fix = Number(body.total || 0);
  const noTitle = Number(body.noTitleProvided || 0);
  const shows = body.shows || [];
  gapShows = new Map(shows.map((show) => [show.id, show]));
  const list = byId("episodeTitleList");
  showList("episodeTitleList", listHtml(`Missing a name: ${fix.toLocaleString()}`, shows.map((show) => rowHtml(show.show_title, `${plural(show.count, "name")} missing`, rowButtons({ match: "Fix Match" }, { show: show.id }, show.show_title))), { more: "shows", container: list })
    + (fix && noTitle ? `<p class="playstate-alias-note">${plural(noTitle, "other watch", "other watches")} had no name to find and ${noTitle === 1 ? "is" : "are"} not counted.</p>` : ""));
  byId("episodeTitleBackfillButton")?.classList.toggle("hidden", !fix);
  return { fix, look: 0, status: fix ? `${fix.toLocaleString()} missing` : "" };
}

// The dialog covers the page while it is open and rematches the whole show.
function fixShowMatch(event) {
  const show = gapShows.get(event.target.closest("[data-row-action]")?.dataset.show);
  if (!show) return;
  // Not awaited: the dialog closes while the check runs again.
  _openFixMatchDialog(null, show.id, show.show_title, "episode", () => {
    showBoxMessage(NAMES_BOX, `Match saved for ${show.show_title}.`, "success");
    Promise.resolve(_clearDerivedUiCaches()).then(() => _recheck("episode-title-gap-fix"));
  }, { currentTvdbId: show.tvdb_id });
}

export function runEpisodeTitleBackfill() {
  const button = byId("episodeTitleBackfillButton");
  if (!button) return;
  _showConfirmModal(
    "Restore missing episode names?\n\nPlekt fills in the names from what it has stored, then looks up the rest online. Watch dates do not change and nothing is sent to connected apps. This cannot be undone.",
    async () => {
      button.disabled = true;
      button.textContent = "Restoring...";
      try {
        const body = await request("/api/episode-title-backfill", { method: "POST", body: JSON.stringify({ limit: 200, allow_fetch: true }) });
        const remaining = Number(body.remaining || 0);
        const noTitle = Number(body.no_title_provided || 0);
        showBoxMessage(NAMES_BOX, [
          `Restored ${plural(Number(body.backfilled || 0), "episode name")}.`,
          noTitle ? `${plural(noTitle, "watch", "watches")} had no name to find.` : "",
          remaining ? `${plural(remaining, "name")} could not be looked up yet. Try again later.` : "",
        ].filter(Boolean).join(" "), "success");
        await _clearDerivedUiCaches();
      } catch (error) {
        showBoxMessage(NAMES_BOX, `Restoring episode names failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
        button.textContent = "Restore Episode Names";
      }
      await _recheck("episode-title-gap-fix");
    },
    { title: "Restore episode names", approveLabel: "Restore" },
  );
}

export function initWatchRepairTools(callbacks = {}) {
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  if (callbacks.openFixMatchDialog) _openFixMatchDialog = callbacks.openFixMatchDialog;
  byId("phantomAuditList")?.addEventListener("click", onSuspiciousClick);
  byId("phantomWatchKept")?.addEventListener("click", onSuspiciousClick);
  byId("episodeTitleList")?.addEventListener("click", fixShowMatch);
  byId("phantomRepairButton")?.addEventListener("click", () => runPhantomWatchRepair());
  byId("phantomRemoveAllButton")?.addEventListener("click", () => removeAllSuspicious());
  byId("episodeTitleBackfillButton")?.addEventListener("click", () => runEpisodeTitleBackfill());
}
