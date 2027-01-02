import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.12";

// Titles a media server held during the first sync: the full list with a plain reason for each, "Leave these out and
// resume sync", and "Hold sync again" to take that choice back.
const lists = new Map();
const number = (value) => Math.max(Number(value) || 0, 0);
const shown = (value) => number(value).toLocaleString("en-GB");
const titles = (value) => `${shown(value)} title${number(value) === 1 ? "" : "s"}`;
const button = (attributes, label, disabled) => `<button type="button" class="button-ghost sync-action-btn sync-tool-button" ${attributes}${disabled ? " disabled" : ""}>${label}</button>`;

export function leftOutChoiceMarkup(destination, key, { disabled = false } = {}) {
  const label = escapeHtml(destination.label || destination.provider || "this server");
  const rows = [];
  const row = (heading, text, action = "") => `<div class="media-force-sync-choice">
      <span class="media-force-sync-choice-copy"><strong>${heading}</strong><small>${text}</small></span>${action}
    </div>`;
  if (destination.leaveOut?.offered) {
    rows.push(row(`Leave ${titles(destination.held)} out of ${label}`,
      "Nothing here is sent to this server until you resolve it on this page. Your other servers are not affected. Scheduled sync resumes when nothing else here is waiting.",
      button(`data-initial-sync-left-out="on" data-destination="${escapeAttribute(key)}"`, "Leave these out and resume sync", disabled)));
  } else if (destination.leaveOut?.reason) {
    rows.push(row("These titles cannot be left out yet", escapeHtml(destination.leaveOut.reason)));
  }
  if (number(destination.leftOutTitles)) {
    rows.push(row(`${titles(destination.leftOutTitles)} left out of ${label}`,
      "Not sent to this server. Retry held tries again, and a title the server confirms syncs normally from then on.",
      button(`data-initial-sync-left-out="off" data-destination="${escapeAttribute(key)}"`, "Hold sync again", disabled)));
  }
  return rows.join("");
}

const stampOf = (destination) => [destination.status, number(destination.held), number(destination.leftOutTitles)].join("|");

// `sampled` is how many held titles the page already lists above; the full list is offered when it adds something.
export function heldTitlesMarkup(destination, key, { sampled = 0 } = {}) {
  const total = number(destination.held) + number(destination.leftOutTitles);
  if (!total || sampled >= total) return "";
  const list = lists.get(key);
  const open = Boolean(list?.open);
  const target = `data-destination="${escapeAttribute(key)}"`;
  const body = !open ? "" : `<ul class="initial-sync-title-list">${list.items.map((item) => `<li><div class="initial-sync-sample-head"><span>${escapeHtml(item.label)}</span></div><p class="setup-transfer-note">${item.leftOut ? "Left out. " : ""}${escapeHtml(item.reason)}</p></li>`).join("")}</ul>
      ${list.error ? `<p class="setup-transfer-note" role="alert">${escapeHtml(list.error)}</p>` : ""}
      ${list.loading && !list.items.length ? `<p class="setup-transfer-note">Loading titles...</p>` : ""}
      ${list.items.length < list.total || list.error ? `<button type="button" class="button-ghost button-small sync-tool-button" data-initial-sync-held-more ${target}${list.loading ? " disabled" : ""}>Show more (${shown(list.items.length)} of ${shown(list.total)})</button>` : ""}`;
  return `<div class="initial-sync-hold-group" data-expanded="${open}">
      <div class="initial-sync-hold-group-head">
        <p class="setup-transfer-note">Every held title, with its reason.</p>
        <button type="button" class="button-ghost button-small sync-tool-button" data-initial-sync-held-list ${target} aria-expanded="${open}">${open ? "Hide the full list" : total === 1 ? "Show the title" : `Show all ${titles(total)}`}</button>
      </div>
      ${body}
    </div>`;
}

async function request(path, options = {}) {
  const response = await fetch(`/api/setup/initial-sync/${path}`, { cache: "no-store", ...options,
    headers: { ...buildAuthHeaders(state.token), ...(options.body ? { "Content-Type": "application/json" } : {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not do that (${response.status}).`);
  return body;
}

async function loadPage(key, repaint, { restart = false } = {}) {
  const list = lists.get(key);
  if (!list) return;
  const turn = (list.turn || 0) + 1;
  Object.assign(list, { turn, loading: true, error: "" });
  repaint();
  // A refreshed list keeps as many titles on screen as the person had already opened.
  const offset = restart ? 0 : list.items.length;
  const limit = restart ? Math.min(200, Math.max(50, list.items.length)) : 50;
  try {
    const page = await request(`held?destination=${encodeURIComponent(key)}&offset=${offset}&limit=${limit}`);
    if (list.turn !== turn) return;
    Object.assign(list, { items: restart ? page.items : [...list.items, ...page.items], total: page.total });
  } catch (error) {
    if (list.turn !== turn) return;
    list.error = error?.message || "The titles could not be loaded.";
  }
  list.loading = false;
  repaint();
}

/** After a redraw: an open list whose destination changed (a retry, a choice) is read again. */
export function refreshHeldTitleLists(destinations = [], keyOf, repaint) {
  for (const destination of destinations) {
    const key = keyOf(destination);
    const list = lists.get(key);
    if (!list?.open || list.stamp === stampOf(destination)) continue;
    list.stamp = stampOf(destination);
    loadPage(key, repaint, { restart: true });
  }
}

/** Handles a click on this module's buttons. Returns false when the click was for something else. */
export function handleLeftOutClick(target, { destinationFor, repaint, apply, notify }) {
  const control = target?.closest?.("[data-initial-sync-left-out], [data-initial-sync-held-list], [data-initial-sync-held-more]");
  if (!control) return false;
  if (control.disabled) return true;
  const key = control.dataset.destination || "";
  const choice = control.dataset.initialSyncLeftOut;
  if (choice) {
    control.disabled = true;
    const leftOut = choice === "on";
    request("left-out", { method: "POST", body: JSON.stringify({ destination: key, leftOut }) })
      .then((body) => {
        apply(body);
        notify(!leftOut ? "These titles are waiting for an answer again. Scheduled sync is on hold until then."
          : body.holdsSync ? "Left out. Scheduled sync resumes when everything else on this page is settled."
            : "Left out. Scheduled sync has resumed.", "success");
      })
      .catch((error) => { control.disabled = false; notify(error?.message || "Could not change that.", "error"); });
    return true;
  }
  if (control.dataset.initialSyncHeldMore !== undefined) {
    loadPage(key, repaint);
    return true;
  }
  const list = lists.get(key) || { items: [], total: 0 };
  lists.set(key, list);
  list.open = !list.open;
  if (list.open) {
    list.stamp = stampOf(destinationFor(key) || {});
    loadPage(key, repaint, { restart: true });
  } else repaint();
  return true;
}
