import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { sourceLabel } from "./dashboard-date-burst-card.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, escapeAttribute, episodeCode, formatDate, platformName } from "./utils.js?v=2.8.0.0.13";
import { refreshHistoryBehind, showBoxMessage } from "./tools-library-rows.js?v=2.8.0.0.13";

// ── Watches removed by mistake ──────────────────────────────────────────────
// A result of Check my library (bug 191): titles in a non-Latin script shared a
// stored key, so marking one unwatched also removed watches of another. The
// server lists them; the picked ones are restored in Plekt only.

let _showConfirmModal = () => {};
let _loadHistory = async () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};
let restoring = false;
const BOX = "lost-watch-restore";

export function initLostWatchTools(callbacks = {}) {
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  byId("lostWatchList")?.addEventListener("change", showSelection);
  byId("lostWatchSelectAllButton")?.addEventListener("click", () => selectAll(true));
  byId("lostWatchClearButton")?.addEventListener("click", () => selectAll(false));
  byId("lostWatchRestoreButton")?.addEventListener("click", () => confirmRestore());
}

function byId(id) { return document.getElementById(id); }

const plural = (count) => `${Number(count).toLocaleString()} ${count === 1 ? "watch" : "watches"}`;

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

const boxes = () => [...(byId("lostWatchList")?.querySelectorAll("[data-lost-watch]") || [])];
const picked = () => boxes().filter((box) => box.checked).map((box) => box.dataset.lostWatch);

function showSelection() {
  const button = byId("lostWatchRestoreButton");
  if (!button) return;
  const count = picked().length;
  button.textContent = `Restore selected (${count.toLocaleString()})`;
  button.disabled = restoring || !count;
}

function selectAll(checked) {
  boxes().forEach((box) => { box.checked = checked; });
  showSelection();
}

function sourceName(source) {
  if (!source) return "Plekt";
  return /_import$/.test(source) ? `${sourceLabel(source)} import` : platformName(source);
}

const rowName = (row) => (row.showTitle && row.season != null && row.episode != null
  ? `${row.showTitle} ${episodeCode(row.season, row.episode)}` : row.title);
const day = (value) => formatDate(new Date(value).toISOString());

function rowHtml(row) {
  const removed = `Removed ${day(row.removedAt)}${row.removedWith ? `, when you marked ${row.removedWith} unwatched` : ""}`;
  return `<li><label class="checkbox-label lost-watch-row"><input type="checkbox" data-lost-watch="${escapeAttribute(row.id)}">`
    + `<span class="lost-watch-title" dir="auto">${escapeHtml(rowName(row))}</span>`
    + `<span class="lost-watch-watched">${escapeHtml(`Watched ${day(row.watchedAt)} from ${sourceName(row.source)}`)}</span>`
    + `<span class="lost-watch-removed">${escapeHtml(removed)}</span></label></li>`;
}

function introText({ total, restored, coveredFrom }) {
  const since = coveredFrom ? day(coveredFrom) : "";
  if (total) {
    return "These watches look to have been removed when a different title was marked unwatched. Restoring adds them back in Plekt only. "
      + `Nothing is sent to your apps or trackers.${since ? ` The log covers removals since ${since}.` : ""}`;
  }
  if (restored) return "All listed watches are restored.";
  return since ? `No removed watches found. Plekt can only check removals since ${since}.` : "No removed watches found.";
}

export async function scanLostWatches() {
  const body = await request("/api/lost-watches");
  const rows = body.rows || [];
  const intro = byId("lostWatchIntro");
  if (intro) intro.textContent = introText(body);
  const list = byId("lostWatchList");
  if (list) {
    list.innerHTML = rows.length ? `<ul class="lost-watch-rows">${rows.map(rowHtml).join("")}</ul>` : "";
    list.classList.toggle("hidden", !rows.length);
  }
  byId("lostWatchActions")?.classList.toggle("hidden", !rows.length);
  showSelection();
  return { fix: rows.length, look: 0, status: rows.length ? `${rows.length.toLocaleString()} removed` : "", error: "" };
}

function confirmRestore() {
  const ids = picked();
  if (!ids.length || restoring) return;
  _showConfirmModal(
    `Restore ${plural(ids.length)}?\n\nThey are added back in Plekt only, with their original dates. Nothing is sent to your apps or trackers.`,
    () => restore(ids),
    { title: "Restore removed watches", approveLabel: "Restore" },
  );
}

async function restore(ids) {
  restoring = true;
  showSelection();
  try {
    const { restored = 0, skipped = 0 } = await request("/api/lost-watches/restore", { method: "POST", body: JSON.stringify({ ids }) });
    showBoxMessage(BOX, `Restored ${plural(restored)} in Plekt only. Nothing was sent to your apps or trackers.`
      + `${skipped ? ` ${plural(skipped)} no longer needed restoring.` : ""}`, "success");
    refreshHistoryBehind(_clearDerivedUiCaches, _loadHistory);
  } catch (error) {
    showBoxMessage(BOX, `Restoring failed: ${error.message}`, "error");
  } finally {
    restoring = false;
  }
  await _recheck("lost-watch-restore");
}
