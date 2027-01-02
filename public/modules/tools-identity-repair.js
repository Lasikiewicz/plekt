import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, formatDate } from "./utils.js?v=2.8.0.0.12";
import { createRowLock, listHtml, refreshHistoryBehind, rowButtons, rowHtml, showBoxMessage, titleLink } from "./tools-library-rows.js?v=2.8.0.0.12";

// ── Repair Remake Film Identities ───────────────────────────────────────────
// Movies stored under a title-only key (no IMDb/TMDB/TVDB id). The upgrade
// scan is read-only. Apply merges the rows that have exactly one ID-keyed
// sibling, after a full backup, and never changes the "needs review" rows.
// Each listed film also has Fix Match and Delete. Apply and Delete send nothing
// to Trakt, Simkl or a media server.

let _showConfirmModal = () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};
let _openFixMatchDialog = () => {};
let _loadHistory = async () => {};
let current = null;
const BOX = "identity-repair";
const lock = createRowLock(["identityRepairList"]);
const FILM_ACTIONS = { match: "Fix Match", delete: "Delete" };

const REASONS = {
  no_sibling: "No matching film with an id was found.",
  multiple_ids: "More than one film shares this title (a remake).",
  state_conflict: "Its watch state is newer than, and differs from, the matching film.",
};

function byId(id) { return document.getElementById(id); }

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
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

function rowsText(counts = {}) {
  return `${plural(counts.playstate || 0, "watch state")}, ${plural(counts.watch_history || 0, "history row")}`;
}

const filmName = (film) => film.title || film.key;

function filmRow(film) {
  const detail = film.class === "review" ? REASONS[film.reason] || film.reason : "One matching film with an id.";
  return rowHtml(filmName(film), detail, rowButtons(FILM_ACTIONS, { film: film.key }, filmName(film)), titleLink(film.title, null, filmName(film)));
}

function render() {
  const list = byId("identityRepairList");
  const applyButton = byId("identityRepairApplyButton");
  const scan = current?.scan;
  if (!list || !scan) return;
  list.classList.remove("hidden");
  const films = scan.films || [];
  const mergeable = films.filter((film) => film.class === "mergeable");
  const review = films.filter((film) => film.class === "review");
  const last = current.lastApplied
    ? `<p class="playstate-alias-note">Last applied ${escapeHtml(formatDate(current.lastApplied.at))}: ${escapeHtml(rowsText(current.lastApplied.merged))} merged${current.lastApplied.backup ? `. Backup ${escapeHtml(current.lastApplied.backup)}` : ""}.</p>`
    : "";
  list.innerHTML = `${listHtml(`Can be merged: ${mergeable.length}`, mergeable.map(filmRow), { more: "mergeable", container: list })}
    ${listHtml(`Needs your review: ${review.length}`, review.map(filmRow), { more: "review", container: list })}
    ${review.length ? '<p class="playstate-alias-note">The merge never changes the films that need your review.</p>' : ""}
    <p class="playstate-alias-note">Checked ${escapeHtml(formatDate(scan.scannedAt))}.</p>${last}`;
  if (applyButton) applyButton.classList.toggle("hidden", !scan.totals.mergeable);
}

const mergeCount = (scan) => (scan?.films || []).filter((film) => film.mergeable).length;

async function afterFilmChange() {
  refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
  await _recheck("identity-repair");
}

// A film with no watch record keeps only a watched mark, which cannot hold a
// YouTube video, so that choice is not offered for it.
function fixFilmMatch(film) {
  // Not awaited: the dialog closes while the check runs again.
  _openFixMatchDialog(null, film.historyId || "", filmName(film), "movie", () => {
    lock(async () => {
      showBoxMessage(BOX, `Match saved for ${filmName(film)}.`, "success");
      await afterFilmChange();
    });
  }, {
    saveMatch: (updates) => request("/api/movie-identity-repair/match", { method: "POST", body: JSON.stringify({ key: film.key, ...updates }) }),
    noYouTube: !film.historyId,
    ...(film.historyId ? {} : { introText: "Pick the film this watched mark belongs to. The mark moves to it, and nothing is sent to connected apps." }),
  });
}

function deleteFilm(film) {
  _showConfirmModal(
    `Delete ${filmName(film)} from Plekt?\n\nIts watch history, watched mark and saved progress are removed from Plekt only. Nothing is sent to connected apps. An app that still has it marked watched can add it again on a later sync or import. This cannot be undone.`,
    () => lock(async () => {
      try {
        await request("/api/movie-identity-repair/delete", { method: "POST", body: JSON.stringify({ key: film.key, confirm: "DELETE" }) });
        showBoxMessage(BOX, `Deleted ${filmName(film)} from Plekt.`, "success");
      } catch (error) {
        showBoxMessage(BOX, `Deleting ${filmName(film)} failed: ${error.message}`, "error");
      }
      await afterFilmChange();
    }),
    { title: "Delete this film", approveLabel: "Delete" },
  );
}

function onFilmClick(event) {
  const button = event.target.closest("[data-row-action]");
  const film = button && (current?.scan?.films || []).find((entry) => entry.key === button.dataset.film);
  if (!film) return;
  if (button.dataset.rowAction === "match") fixFilmMatch(film);
  else deleteFilm(film);
}

// Scan for Check my library. A POST because it stores the counts it found; it
// changes no watch or watch state.
export async function scanFilmIdentities() {
  current = await request("/api/movie-identity-repair/scan", { method: "POST", body: "{}" });
  render();
  const fix = mergeCount(current.scan);
  const look = (current.scan?.films || []).filter((film) => !film.mergeable).length;
  return { fix, look, status: fix ? `${fix} to merge` : look ? `${look} to look at` : "" };
}

function confirmApply() {
  const scan = current?.scan;
  if (!scan?.totals.mergeable) return;
  const message = `Merge ${plural(mergeCount(scan), "title-only film")} into the matching film that has an id?\n\nPlekt takes a full backup first and stops if it cannot. Rows that need review are not changed. Nothing is sent to Trakt, Simkl or your media servers.`;
  _showConfirmModal(message, async () => {
    const button = byId("identityRepairApplyButton");
    if (button) button.disabled = true;
    try {
      const result = await request("/api/movie-identity-repair/apply", { method: "POST", body: "{}" });
      showBoxMessage(BOX, `${rowsText(result.merged)} merged${result.backup ? ` (backup ${result.backup})` : ""}; ${result.left} left for review.`, "success");
      current = { scan: result.scan, lastApplied: result.lastApplied };
      await _clearDerivedUiCaches();
    } catch (error) {
      showBoxMessage(BOX, `Merging films failed: ${error.message}`, "error");
    } finally {
      if (button) button.disabled = false;
    }
    await _recheck("identity-repair");
  }, { title: "Merge films stored without an ID", approveLabel: "Merge" });
}

export function initIdentityRepairTools(callbacks = {}) {
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  if (callbacks.openFixMatchDialog) _openFixMatchDialog = callbacks.openFixMatchDialog;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  byId("identityRepairList")?.addEventListener("click", onFilmClick);
  byId("identityRepairApplyButton")?.addEventListener("click", () => confirmApply());
}
