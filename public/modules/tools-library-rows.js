// Shared by the Check my library results that act on single rows: a list with a
// "Show more" for the rest, its buttons, a lock so one click acts once, and the
// message line each result has.
import { escapeAttribute, escapeHtml, movieHref, tvShowBaseHrefFromEpisode } from "./utils.js?v=2.8.0.0.12";

export const LISTED_ROWS = 20;
export const HISTORY_BOX = "libraryCheckHistory";

let lastMessage = null;

// Brings the latest message on screen when it is not, and leaves the page alone
// when it is. Centred, so no edge or bar covers it.
export function revealBoxMessage() {
  const line = lastMessage;
  if (!line?.getBoundingClientRect || line.classList.contains("hidden")) return;
  const { top, bottom, height } = line.getBoundingClientRect();
  // No height: the box is closed and there is nothing to scroll to.
  if (height && (top < 0 || bottom > window.innerHeight)) line.scrollIntoView({ block: "center" });
}

// What an action in this result did, or why it failed, on the result's own line
// under its list. It stays while the check runs again. No text clears it.
export function showBoxMessage(boxId, text = "", tone = "muted") {
  const line = document.getElementById(boxId)?.querySelector("[data-check-message]");
  if (!line) return;
  line.textContent = text;
  line.dataset.tone = tone === "success" ? "ready" : tone;
  line.classList.toggle("hidden", !text);
  if (!text) return;
  lastMessage = line;
  revealBoxMessage();
}

// `actions` is { action: label }. `data` names the attributes the click handler
// reads; `name` completes each button's spoken label.
export function rowButtons(actions, data, name) {
  const attributes = Object.entries(data).map(([key, value]) => ` data-${key}="${escapeAttribute(String(value))}"`).join("");
  return Object.entries(actions).map(([action, label]) => `<button class="button-ghost" type="button" data-row-action="${action}"${attributes} aria-label="${escapeAttribute(`${label}: ${name}`)}">${escapeHtml(label)}</button>`).join("");
}

// Where a row's title leads: the show of an episode, otherwise the film.
// `page` is what the scan sends for it; `text` is the title as the row shows it.
export function titleLink(title, page, text = title) {
  if (!title) return null;
  const show = page?.media_type === "episode";
  return {
    href: show ? tvShowBaseHrefFromEpisode(page, title) : movieHref({ title, tmdb_id: page?.tmdb_id }),
    label: `${text}: open the ${show ? "show" : "film"} page`,
    type: show ? "tv" : "movie",
    tmdbId: (show ? page.show_tmdb_id : page?.tmdb_id) || "",
    title,
  };
}

// data-media-card-href is how the app opens a link without reloading the page.
function titleHtml(text, link) {
  if (!link) return escapeHtml(text);
  const href = escapeAttribute(link.href);
  return `<a href="${href}" data-media-card-href="${href}" data-prefetch-type="${link.type}" data-prefetch-tmdb="${escapeAttribute(String(link.tmdbId))}" data-prefetch-title="${escapeAttribute(link.title)}" aria-label="${escapeAttribute(link.label)}">${escapeHtml(text)}</a>`;
}

export function rowHtml(title, detail, buttons = "", link = null) {
  return `<li><span>${titleHtml(title, link)}</span><span>${escapeHtml(detail)}</span>${buttons ? `<div class="library-check-row-actions">${buttons}</div>` : ""}</li>`;
}

export function rowsHtml(items) {
  const action = items.some((item) => item.includes("library-check-row-actions"));
  return `<ul class="playstate-alias-rows library-check-rows${action ? " library-check-rows--action" : ""}">${items.join("")}</ul>`;
}

// `more` names this list, so it stays open when the list is drawn again.
export function listHtml(heading, items, { more = "rows", container = null } = {}) {
  if (!items.length) return "";
  const rest = items.slice(LISTED_ROWS);
  const open = Boolean(container?.querySelector(`.library-check-more[data-more="${more}"][open]`));
  const tail = rest.length ? `<details class="library-check-more" data-more="${more}"${open ? " open" : ""}><summary>Show ${rest.length.toLocaleString()} more</summary>${rowsHtml(rest)}</details>` : "";
  return `<article class="playstate-alias-show"><h4>${escapeHtml(heading)}</h4>${rowsHtml(items.slice(0, LISTED_ROWS))}${tail}</article>`;
}

// Whether a fresh count names exactly the rows a list is showing. Another window
// or a sync can change them after the list was drawn.
export const sameRows = (listed, ids) => listed.size === ids.length && ids.every((id) => listed.has(id));
export const STALE_LIST = "The list had changed since it was shown, so it was checked again.";

// After a change: History catches up behind the new check, and a refresh that
// fails is not reported as the change failing.
export function refreshHistoryBehind(clearCaches, loadHistory) {
  Promise.resolve()
    .then(() => clearCaches())
    .then(() => loadHistory({ force: true }))
    .catch((error) => console.warn("Refreshing history after a library fix failed", error));
}

// Runs one action at a time for a result. Its buttons stay off until `work` is
// done, including the new check, so no second click can act on an old list.
export function createRowLock(listIds) {
  let busy = false;
  return async function run(work) {
    if (busy) return;
    busy = true;
    // An id names a button itself or a list of them.
    const buttons = listIds.flatMap((id) => {
      const element = document.getElementById(id);
      return element?.tagName === "BUTTON" ? [element] : [...(element?.querySelectorAll("button") || [])];
    });
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await work();
    } finally {
      busy = false;
      buttons.forEach((button) => { button.disabled = false; });
    }
  };
}
