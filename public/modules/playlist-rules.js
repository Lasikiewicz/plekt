// Automatic playlist summaries, status and actions. Editor fields load separately.
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, formatDate } from "./utils.js?v=2.8.0.0.13";
import { formatServerLabel } from "./server-disambiguation.js?v=2.8.0.0.13";

export const APP_LABELS = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin" };
export const SOURCE_LABELS ={ library: "From your libraries", catalogue: "From the whole TMDB catalogue" };
// The type picks the titles; Ranked keeps its ranking (decisions 69 to 71).
export const TYPE_LABELS = {
  top: "Top rated",
  popular: "Popular",
  trending: "Trending this week",
  new: "New releases",
};
export const ORDER_LABELS = {
  ranked: "Ranked",
  newest: "Newest first",
  oldest: "Oldest first",
  title: "Title A to Z",
  rating: "Highest rated",
  random: "Random (shuffled once)",
};
// Original languages (TMDB's ISO 639-1 codes), the most asked for first.
export const LANGUAGES = [
  ["en", "English"], ["ja", "Japanese"], ["ko", "Korean"], ["es", "Spanish"], ["fr", "French"],
  ["de", "German"], ["zh", "Chinese"], ["hi", "Hindi"], ["it", "Italian"], ["pt", "Portuguese"],
  ["ar", "Arabic"], ["cn", "Cantonese"], ["da", "Danish"], ["nl", "Dutch"], ["fi", "Finnish"],
  ["he", "Hebrew"], ["id", "Indonesian"], ["ml", "Malayalam"], ["no", "Norwegian"], ["pl", "Polish"],
  ["ru", "Russian"], ["sv", "Swedish"], ["ta", "Tamil"], ["te", "Telugu"], ["th", "Thai"], ["tr", "Turkish"],
];
export const LANGUAGE_NAMES = new Map(LANGUAGES);

export function isAutomaticPlaylist(list = {}) {
  return Boolean(list?.rule);
}

export function watchedLabels(kind) {
  const what = kind === "tv" ? "episodes" : "titles";
  return { any: "Watched or not", unwatched: `Unwatched ${what} only`, watched: `Watched ${what} only` };
}

function yearsText(rule) {
  const { yearFrom: from, yearTo: to } = rule;
  if (from && to && to - from === 9 && from % 10 === 0) return `the ${from}s`;
  if (from && to) return from === to ? `${from}` : `${from} to ${to}`;
  if (from) return `${from} or later`;
  if (to) return `${to} or earlier`;
  return "";
}

export function languageName(code) {
  return LANGUAGE_NAMES.get(code) || String(code).toUpperCase();
}

// "English or Korean"; nothing when any language will do.
function languagesText(rule) {
  const languages = Array.isArray(rule.languages) ? rule.languages : [];
  return languages.map(languageName).join(" or ");
}

function ruleConnectionLabel(rule = {}) {
  if (!rule?.connectionId || rule.source === "catalogue") return "";
  return formatServerLabel(state.savedConfig, { connectionId: rule.connectionId, serverName: rule.serverName || "" }) || rule.serverName || "";
}

// One line under the heading, e.g. "From your libraries · Comedy or Drama ·
// English · the 1990s · Unwatched titles only · Newest first · Up to 50".
export function playlistRuleSummary(list = {}) {
  const rule = list.rule;
  if (!rule) return "";
  const genres = Array.isArray(rule.genres) ? rule.genres : [];
  const connLabel = ruleConnectionLabel(rule);
  const parts = [
    connLabel ? `From ${connLabel}` : (SOURCE_LABELS[rule.source] || SOURCE_LABELS.library),
    TYPE_LABELS[rule.type] || TYPE_LABELS.top,
    genres.length ? genres.join(rule.genreMatch === "all" ? " and " : " or ") : "Any genre",
    languagesText(rule),
    yearsText(rule),
    list.kind === "tv" ? "Next episode of each show" : "",
    list.kind !== "tv" && rule.watched && rule.watched !== "any" ? watchedLabels(list.kind)[rule.watched] : "",
    rule.addedWithinDays ? `Added in the last ${rule.addedWithinDays} day${rule.addedWithinDays === 1 ? "" : "s"}` : "",
    rule.order && rule.order !== "ranked" ? ORDER_LABELS[rule.order] || "" : "",
    rule.limit ? `Up to ${rule.limit}${list.kind === "tv" ? ` show${rule.limit === 1 ? "" : "s"}` : ""}` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

function ruleHoldText(hold) {
  if (hold.confirmed) return "Confirmed. It applies at the next check.";
  const count = Number(hold.removal_count || 0);
  return `The last check would remove ${count} of this playlist's ${Number(hold.item_count || 0)} items at once, so nothing was changed. Confirm to update it, or discard to keep the items as they are (the next hourly check asks again if the titles still do not match).`;
}

function ruleStatusText(list) {
  const checked = list.rule_checked_at ? `Last checked ${formatDate(Number(list.rule_checked_at))}` : "Not checked yet";
  return `${checked}. Updated every hour; edits made inside an app are put back.`;
}

// Left of the title: a spinner while a check runs, also after a reload
// (decision 63). Refresh now unhides it while its own check runs.
export function playlistRefreshIndicatorHtml(list = {}) {
  if (!isAutomaticPlaylist(list)) return "";
  return `<span class="playlist-refresh-indicator" data-playlist-refresh-indicator role="status" aria-label="Refreshing" title="Checking the rule"${list.rule_checking ? "" : " hidden"}></span>`;
}

// Right of the heading, left of Options: the Auto label (its tooltip gives
// the last check). The rule itself is in Info, so the row stays one line.
export function playlistRuleHeadingHtml(list = {}) {
  if (!isAutomaticPlaylist(list)) return "";
  const status = ruleStatusText(list);
  // A confirmed hold is a small tag here, not a line under the heading (decision 64).
  const confirmed = list.rule_hold?.confirmed
    ? `<span class="playlist-rule-confirmed" title="Confirmed. It applies at the next check.">Confirmed</span>`
    : "";
  return `${confirmed}<span class="playlist-rule-label" title="${escapeAttribute(status)}" aria-label="${escapeAttribute(`Automatic. ${status}`)}">Auto</span>`;
}

// Info, Refresh now, and Stop updating, in the Options menu with Edit and Delete.
export function playlistRuleMenuItemsHtml(list = {}) {
  if (!isAutomaticPlaylist(list)) return "";
  const id = escapeAttribute(list.id);
  const refresh = list.rule_checking
    ? `<button class="playlist-options-item" type="button" role="menuitem" data-playlist-refresh-rule="${id}" disabled aria-busy="true">Refreshing</button>`
    : `<button class="playlist-options-item" type="button" role="menuitem" data-playlist-refresh-rule="${id}" title="Check the rule now">Refresh now</button>`;
  return `<button class="playlist-options-item" type="button" role="menuitem" data-playlist-rule-info="${id}">Info</button>${refresh}<button class="playlist-options-item" type="button" role="menuitem" data-playlist-stop-rule="${id}" title="Keep the items and edit them by hand">Stop updating</button>`;
}

// Every detail of the rule, one row each, for the Info pop-up.
export function playlistRuleDetails(list = {}) {
  const rule = list.rule;
  if (!rule) return [];
  const tv = list.kind === "tv";
  const genres = Array.isArray(rule.genres) ? rule.genres : [];
  const limit = Number(rule.limit) || 0;
  const connLabel = ruleConnectionLabel(rule);
  return [
    ["Titles from", rule.source === "catalogue" ? "The whole TMDB catalogue" : (connLabel ? `Your library (${connLabel})` : "Your libraries")],
    ["Type", TYPE_LABELS[rule.type] || TYPE_LABELS.top],
    ["Genres", genres.length ? genres.join(rule.genreMatch === "all" ? " and " : " or ") : "Any genre"],
    ["Original language", languagesText(rule) || "Any language"],
    ["Years", yearsText(rule) || "Any year"],
    tv ? ["Episodes", "The next episode of each show"] : ["Watched", watchedLabels(list.kind)[rule.watched] || watchedLabels(list.kind).any],
    rule.addedWithinDays ? ["Recently added", `Added in the last ${rule.addedWithinDays} day${rule.addedWithinDays === 1 ? "" : "s"}`] : null,
    ["Order", ORDER_LABELS[rule.order] || ORDER_LABELS.ranked],
    [tv ? "Most shows" : "Most titles", limit ? `Up to ${limit}` : "No maximum"],
    ["Remove items once watched", list.remove_watched ? "On" : "Off"],
    ["Updates", ruleStatusText(list)],
  ].filter(Boolean);
}

function openRuleInfo(list, helpers) {
  const rows = playlistRuleDetails(list)
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join("");
  helpers.dialogFrame(list.name || "Playlist", `
    <dl class="playlist-rule-info">${rows}</dl>
    <div class="personal-media-dialog-actions"><button class="button-ghost personal-media-dialog-close" type="button">Close</button></div>
  `);
}

// Below the heading only when something needs attention: a failed check or a
// held one.
export function playlistRulePanelHtml(list = {}) {
  if (!isAutomaticPlaylist(list)) return "";
  const id = escapeAttribute(list.id);
  // A confirmed hold shows as a tag in the heading instead (decision 64).
  const hold = list.rule_hold?.confirmed ? null : list.rule_hold;
  return `
      ${list.rule_error ? `<p class="playlist-rule-error" role="alert">The last check failed, so the items were left as they were: ${escapeHtml(list.rule_error)}</p>` : ""}
      ${hold ? `<div class="playlist-held-change" role="status">
        <span>${escapeHtml(ruleHoldText(hold))}</span>
        ${hold.confirmed ? "" : `<div class="playlist-held-actions">
          <button class="button-primary" type="button" data-playlist-rule-held="confirm" data-playlist-id="${id}">Confirm</button>
          <button class="button-ghost" type="button" data-playlist-rule-held="discard" data-playlist-id="${id}">Discard</button>
        </div>`}
      </div>` : ""}
  `;
}


function refreshMessage(result = {}) {
  if (result.status === "queued") return ["The check is queued and runs within a minute.", "success"];
  if (result.status === "error") return [`The check failed, so the items were left as they were: ${result.error || "unknown error"}`, "error"];
  if (result.status === "held") return [`The check would remove ${result.removed} items at once. Confirm or discard it on the playlist.`, "success"];
  if (result.status === "changed") {
    const parts = [result.added ? `${result.added} added` : "", result.removed ? `${result.removed} removed` : "", result.reordered ? "order updated" : ""].filter(Boolean);
    return [`Playlist updated: ${parts.join(", ") || "changed"}.`, "success"];
  }
  return ["Checked. The playlist already matches its rule.", "success"];
}

// The spinner left of the title (and "Refreshing" on the menu item) stays
// until the check and reload finish, shown for at least a moment so a quick
// check is still visible.
const REFRESHING_MIN_MS = 900;

async function refreshRule(button, helpers) {
  const listId = button.dataset.playlistRefreshRule;
  const label = button.textContent;
  const indicator = button.closest?.(".personal-media-list-section")?.querySelector?.("[data-playlist-refresh-indicator]");
  if (indicator) indicator.hidden = false;
  button.textContent = "Refreshing";
  button.setAttribute("aria-busy", "true");
  const shown = new Promise((resolve) => setTimeout(resolve, REFRESHING_MIN_MS));
  try {
    const result = await helpers.personalRequest({ action: "list-refresh-rule", list_id: listId });
    await shown;
    await helpers.loadPersonalMedia({ force: true });
    helpers.setMessage(...refreshMessage(result));
  } finally {
    if (indicator?.isConnected) indicator.hidden = true;
    if (button.isConnected) {
      button.textContent = label;
      button.removeAttribute("aria-busy");
    }
  }
}

async function stopRule(list, helpers) {
  const confirmed = await helpers.confirm({
    title: "Stop updating?",
    body: `"${list.name}" keeps its current items and becomes a playlist you edit by hand. It cannot be made automatic again.`,
    confirmLabel: "Stop updating",
    cancelLabel: "Keep automatic",
  });
  if (!confirmed) return;
  await helpers.personalRequest({ action: "list-stop-rule", list_id: list.id });
  await helpers.loadPersonalMedia({ force: true });
  helpers.setMessage(`${list.name} is no longer automatic.`, "success");
}

async function decideRuleHold(button, helpers) {
  const decision = button.dataset.playlistRuleHeld;
  await helpers.personalRequest({ action: "list-rule-held", list_id: button.dataset.playlistId, decision });
  await helpers.loadPersonalMedia({ force: true });
  helpers.setMessage(decision === "confirm" ? "Confirmed. The playlist updates at the next check." : "Discarded. The playlist keeps its items.", "success");
}

// The panel's buttons; `run(button, task)` is playlists.js's click runner.
export function handleRuleClick(target, { run, listById, helpers }) {
  const info = target.closest("[data-playlist-rule-info]");
  if (info) {
    const list = listById(info.dataset.playlistRuleInfo);
    if (list) openRuleInfo(list, helpers);
    return true;
  }
  const refresh = target.closest("[data-playlist-refresh-rule]");
  if (refresh) return run(refresh, () => refreshRule(refresh, helpers));
  const stop = target.closest("[data-playlist-stop-rule]");
  if (stop) {
    const list = listById(stop.dataset.playlistStopRule);
    return list ? run(stop, () => stopRule(list, helpers)) : false;
  }
  const held = target.closest("[data-playlist-rule-held]");
  if (held) return run(held, () => decideRuleHold(held, helpers));
  return false;
}
