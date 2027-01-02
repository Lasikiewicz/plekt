import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, episodeCode, formatDate } from "./utils.js?v=2.8.0.0.12";
import { HISTORY_BOX, showBoxMessage } from "./tools-library-rows.js?v=2.8.0.0.12";

// ── Watch-state aliases ─────────────────────────────────────────────────────
// Episode playstate rows keyed on the episode's own ids that no TMDB or TVDB
// lookup could tie to the show (plan/active/playstate-episode-id-repair/plan.md). The
// scheduled repair never folds these; the user decides per show. Only local
// playstate changes, nothing is dispatched to connected platforms.

let _showConfirmModal = () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};
let _openFixMatchDialog = () => {};
const BOX = "playstate-aliases";
let shows = [];
let dismissed = [];

const REASONS = {
  "title-only": "This entry has only a title. Confirm the show identity before moving it.",
  "no-profile": "No show identity is available yet. This entry can be moved once the show is matched in your history.",
  "newer-conflict": "This entry is newer and disagrees with the show's watch state. Choose which show it belongs to to keep the newest state.",
  "no-lookup": "Only a TMDB episode id is stored, which cannot be looked up.",
  "series-id": "TMDB says this id is a whole show, not an episode.",
  "not-found": "Neither TMDB nor TVDB could identify this id.",
  "tvdb-unmatched": "TVDB knows this episode, but not under this show's TVDB id or episode number.",
  "other-show": "TMDB places this episode in another show.",
  coordinate: "TMDB numbers this episode differently.",
  ambiguous: "More than one show with this title matches.",
};

function byId(id) { return document.getElementById(id); }
function authHeaders() { return buildAuthHeaders(state.token); }

function idsText(ids = {}) {
  const parts = [["IMDb", ids.imdb], ["TMDB", ids.tmdb], ["TVDB", ids.tvdb]]
    .filter(([, value]) => value)
    .map(([label, value]) => `${label} ${value}`);
  return parts.join(" · ") || "no ids";
}

function stateText(entry) {
  if (!entry) return "no entry";
  return `${entry.state || "unknown"}${entry.updatedAt ? `, ${formatDate(entry.updatedAt)}` : ""}`;
}

// The buttons carry data-alias-show, not data-show-key: the app opens the show
// page for a click on anything with data-show-key.
function renderShow(show) {
  const several = show.profiles.length > 1;
  const profileLines = show.profiles
    .map((ids, index) => `<p class="playstate-alias-ids">${several ? `Show ${index + 1}: ` : "Show ids: "}${escapeHtml(idsText(ids))}</p>`)
    .join("");
  const warning = show.tmdbDisagreement
    ? `<p class="playstate-alias-warning">TMDB places these episodes in show ${escapeHtml(show.tmdbDisagreement.findShowId)}, but your history records this show as TMDB ${escapeHtml(show.tmdbDisagreement.profileTmdbIds.join(", "))}. The history itself may be matched to the wrong show.</p>`
    : "";
  const rows = show.rows.map((row) => {
    const showKeyed = show.profiles
      .map((ids, index) => `${several ? `Show ${index + 1}` : "Show"}: ${stateText(row.showKeyed[index])}`)
      .join("; ");
    return `<li>
      <span>${escapeHtml(episodeCode(row.season, row.episode))}</span>
      <span>Entry: ${escapeHtml(stateText(row))} (${escapeHtml(idsText(row.ids))})</span>
      <span>${escapeHtml(showKeyed)}</span>
      <small>${escapeHtml(REASONS[row.reason] || "")}</small>
    </li>`;
  }).join("");
  const key = escapeAttribute(show.showKey);
  const anchors = show.anchors || [];
  const matchButtons = anchors.map((id, index) => (id ? `
    <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-alias-action="match" data-alias-show="${key}" data-profile="${index}" aria-label="${escapeAttribute(`Fix Match: ${show.title}${several ? `, show ${index + 1}` : ""}`)}">${several ? `Fix Match show ${index + 1}` : "Fix Match"}</button>` : "")).join("");
  const foldButtons = show.profiles.map((ids, index) => `
    <button class="button-primary sync-action-btn sync-tool-button" type="button" data-alias-action="fold" data-alias-show="${key}" data-profile="${index}">${several ? `Belongs to show ${index + 1}` : "Belongs to this show"}</button>`).join("");
  return `<article class="playstate-alias-show">
    <h4>${escapeHtml(show.title)}</h4>
    ${profileLines}
    ${warning}
    <ul class="playstate-alias-rows">${rows}</ul>
    <div class="settings-actions">
      ${foldButtons}
      ${matchButtons}
      ${show.profiles.length ? "" : '<p class="playstate-alias-note">Match this show in your history before moving these entries.</p>'}
      ${anchors.length ? "" : '<p class="playstate-alias-note">Fix Match needs a watch of this show in your history, and there is none.</p>'}
      <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-alias-action="dismiss" data-alias-show="${key}">Different show</button>
    </div>
  </article>`;
}

// Dismissed entries are listed under Earlier repairs and dismissed items, so
// they can be restored even when the check finds nothing.
function renderDismissed() {
  const list = byId("playstateAliasDismissed");
  if (!list) return;
  list.innerHTML = dismissed.length
    ? dismissed.map((show) => `<article class="playstate-alias-show"><h4>${escapeHtml(show.title)}</h4><p>${show.rows.length} dismissed ${show.rows.length === 1 ? "entry" : "entries"}</p><div class="settings-actions"><button class="button-ghost sync-action-btn sync-tool-button" type="button" data-alias-action="restore" data-alias-show="${escapeAttribute(show.showKey)}">Restore for review</button></div></article>`).join("")
    : '<p class="playstate-alias-note">No dismissed episodes.</p>';
}

function render() {
  const list = byId("playstateAliasList");
  if (list) {
    list.classList.remove("hidden");
    list.innerHTML = shows.map(renderShow).join("")
      || '<p class="playstate-alias-note">Nothing to review. Every episode watch state is stored under its show, or is still being looked up.</p>';
  }
  renderDismissed();
}

async function loadAliases() {
  const response = await fetch("/api/playstate-aliases", { headers: authHeaders(), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  dismissed = Array.isArray(body.dismissed) ? body.dismissed : [];
  return Array.isArray(body.shows) ? body.shows : [];
}

// Read-only scan for Check my library.
export async function scanPlaystateAliases() {
  shows = await loadAliases();
  render();
  const count = shows.reduce((total, show) => total + show.rows.length, 0);
  // Without a known show there is nothing to link to yet.
  const fix = shows.filter((show) => show.profiles.length).reduce((total, show) => total + show.rows.length, 0);
  return {
    fix,
    look: count - fix,
    status: count ? `${count} episode${count === 1 ? "" : "s"} in ${shows.length} show${shows.length === 1 ? "" : "s"}` : "",
  };
}

export async function loadDismissedAliases() {
  await loadAliases();
  renderDismissed();
}

async function postAction(action, payload) {
  const response = await fetch(`/api/playstate-aliases/${action}`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function confirmAction(button) {
  if (button.dataset.aliasAction === "restore") {
    button.disabled = true;
    postAction("restore", { showKey: button.dataset.aliasShow })
      .then((result) => showBoxMessage(HISTORY_BOX, `Restored ${result.restored} dismissed ${result.restored === 1 ? "entry" : "entries"}, listed again under Episodes not linked to a show.`, "success"))
      .catch((error) => { button.disabled = false; showBoxMessage(HISTORY_BOX, `Restoring the episodes failed: ${error.message}`, "error"); })
      .finally(() => _recheck("playstate-aliases"));
    return;
  }
  const show = shows.find((entry) => entry.showKey === button.dataset.aliasShow);
  if (!show) return;
  if (button.dataset.aliasAction === "match") {
    const id = show.anchors?.[Number(button.dataset.profile || 0)];
    if (id) {
      // Not awaited: the dialog closes while the check runs again.
      _openFixMatchDialog(null, id, show.title, "episode", () => {
        showBoxMessage(BOX, `Match saved for ${show.title}.`, "success");
        Promise.resolve(_clearDerivedUiCaches()).then(() => _recheck("playstate-aliases"));
      });
    }
    return;
  }
  const count = show.rows.length;
  const entries = `${count} watch-state entr${count === 1 ? "y" : "ies"}`;
  const isFold = button.dataset.aliasAction === "fold";
  const message = isFold
    ? `Move ${entries} into ${show.title}?\n\nFor each episode the newest watch state wins and the older entry is deleted. Only Plekt's local watch state changes; nothing is sent to connected platforms. This cannot be undone.`
    : `Mark ${entries} as a different show than ${show.title}?\n\nThey are left as they are and not listed again, and the automatic repair will not move them. You can restore them under Earlier repairs and dismissed items.`;
  _showConfirmModal(message, async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      if (isFold) {
        const result = await postAction("fold", { showKey: show.showKey, profile: Number(button.dataset.profile || 0) });
        showBoxMessage(BOX, `${show.title}: ${result.rekeyed} watch state(s) moved to the show, ${result.deleted} older entr${result.deleted === 1 ? "y" : "ies"} removed.`, "success");
        await _clearDerivedUiCaches();
      } else {
        await postAction("dismiss", { showKey: show.showKey });
        showBoxMessage(BOX, `${show.title}: ${entries} marked as a different show.`, "success");
      }
    } catch (error) {
      showBoxMessage(BOX, `${show.title}: ${error.message}`, "error");
    }
    await _recheck("playstate-aliases");
  }, { title: isFold ? "Belongs to this show" : "Different show", approveLabel: isFold ? "Move" : "Mark" });
}

export function initPlaystateAliasTools(callbacks = {}) {
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  if (callbacks.openFixMatchDialog) _openFixMatchDialog = callbacks.openFixMatchDialog;
  for (const id of ["playstateAliasList", "playstateAliasDismissed"]) {
    byId(id)?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-alias-action]");
      if (button) confirmAction(button);
    });
  }
}
