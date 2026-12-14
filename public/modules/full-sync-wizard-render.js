// Markup for the Full Sync wizard in Settings > Sync tools. Pure string builders: no fetches,
// no state. The controller (full-sync-wizard.js) wires the data-fs-* controls.
// Visual language follows the neighbouring Sync Tools panels: status-pill chips, hairline
// tiles, sync-progress bars and compact disclosure rows; copy stays to one short line per stage.
import { FULL_SYNC_STAGE_LABELS } from "./full-sync-indicator.js?v=2.5.0.1.3";
import { groupItemsByShow, couldntMatchInfo, mergeLockedInItems } from "./full-sync-model.js?v=2.5.0.1.3";
import { episodeOrderPanelHtml } from "./full-sync-episode-order.js?v=2.5.0.1.3";

// Tracker sync is switched off for now (server WIZARD_TRACKERS_ENABLED); its step and scope box are hidden.
export const TRACKERS_ENABLED = false;
export const WIZARD_STEPS = Object.freeze(["scope", "scan", "pull_in", "review", "push_out", ...(TRACKERS_ENABLED ? ["trackers"] : []), "summary"]);
export const APPROVAL_STAGES = Object.freeze(["pull_in", "push_out", ...(TRACKERS_ENABLED ? ["trackers"] : [])]);
export const PAGE_SIZE = 25;

export const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
export const num = (value) => Number(value || 0).toLocaleString();
export const stageLabel = (stage) => FULL_SYNC_STAGE_LABELS[stage] || String(stage || "");
export const humanize = (value) => String(value || "").replaceAll("_", " ");
const sentence = (value) => { const text = humanize(value); return text.charAt(0).toUpperCase() + text.slice(1); };

const KIND_LABELS = {
  import: "Import into Plekt", queue_review: "Send to Manual Watch review", push_watched: "Mark watched", push_ids: "Write IDs to Plex", retry_reject: "Mark unwatched (rejected review)",
  push_tracker_watched: "Add play", review_approve: "Approve review", review_reject: "Reject review",
  match_server: "Fix the match on the server", merge_identity: "Merge Plekt IDs",
};
const STATUS_LABELS = {
  decision: "To fix", pending: "Pending", held: "Awaiting approval", in_flight: "Writing", succeeded: "Done", failed: "Failed", skipped: "Skipped", not_applied: "Not approved", unresolved: "Couldn't match",
};
// Plain-language labels for every unresolved, skip and exclusion reason code the wizard reports.
// [label, optional hint]. Unknown codes fall back to the humanised code.
const REASONS = {
  missing_item: ["Not on server"],
  ambiguous_identity: ["Ambiguous match", "more than one possible item, so nothing is written"],
  provider_limitation: ["Server cannot do this", "the server cannot mark this item, or a copy stayed unwatched"],
  provider_cannot_mark_played: ["Server cannot mark played"],
  missing_verified_id: ["No verified ID on the server", "add an IMDb, TMDB or TVDB ID to the item on the server"],
  no_verified_id: ["No usable ID in Plekt", "fix the item's IDs in Plekt"],
  no_usable_id: ["No usable ID"],
  no_watched_date: ["No watched date in Plekt", "set a watch date in Plekt"],
  plekt_has_no_watched_date: ["No watched date in Plekt"],
  implausible_watch_date: ["Watch date is a placeholder", "set the real watch date in Plekt"],
  plekt_watch_date_placeholder: ["Watch date is a placeholder"],
  tracker_ambiguous: ["ID mismatch", "the tracker's IDs for this title differ from Plekt's"],
  tracker_ids_conflict: ["Tracker IDs conflict"],
  pending_write: ["Already being sent by normal sync", "a write for this play is open or settled in the last 30 minutes"],
  tracker_write_already_open: ["Tracker write already open"],
  unsupported_media_type: ["Not a movie or episode"],
  invalid_episode_coordinate: ["Invalid season or episode number"],
  episode_id_not_series_id: ["Episode ID where a show ID is expected", "fix the show's IDs on the server"],
  conflicting_own_ids: ["IMDb and TMDB ids point to different films", "this title's own ids disagree on this server"],
  conflicting_verified_ids: ["Conflicting IDs", "the same title carries IDs that disagree"],
  unclassified_id_scope: ["ID type unknown", "cannot tell whether an ID is for the episode or the show"],
  ambiguous_same_title: ["Same title, different items", "for example a remake"],
  alternate_episode_order: ["Alternate episode order"],
  episode_series_id_mismatch: ["Episode and show IDs disagree"],
  already_watched_in_plekt: ["Already watched in Plekt"],
  already_watched_on_server: ["Already watched on the server"],
  plekt_unwatched_since_preview: ["Unwatched in Plekt since the preview"],
  plekt_changed_since_preview: ["Changed in Plekt since the preview"],
  plekt_no_longer_watched: ["No longer watched in Plekt"],
  review_already_pending: ["Already waiting in Review"],
  server_state_unverified: ["Server state could not be read", "try again later"],
  server_no_longer_watched: ["No longer watched on the server"],
  server_item_missing: ["Item no longer on the server"],
  connection_unavailable: ["Server connection unavailable", "check the server under Settings > Media servers"],
  out_of_scope: ["Outside this run's scope"],
  not_pending: ["Review already decided"],
  not_a_wizard_review: ["Not a Full Sync review"],
  preview_superseded: ["Replaced by a newer preview"],
  preview_stale: ["Preview went out of date"],
  not_applied: ["Not approved"],
  stage_finished: ["Stage finished first"],
  readback_mismatch: ["Write did not read back"],
  readback_unavailable: ["Write could not be read back"],
  no_agreeing_candidate: ["No matching candidate found on server", "open the server and use Fix Match on this title"],
  not_connected: ["Not connected"],
  baseline_pending: ["First tracker check not finished"],
  incomplete_read: ["Tracker history could not be read completely"],
  read_failed: ["Tracker history read failed"],
  scan_incomplete: ["Scan incomplete"],
  scan_attempts_exhausted: ["Scan failed three times"],
};
// Counted only, never listed: nothing to do, or already done.
const COUNT_ONLY_REASONS = new Set(["missing_item", "already_watched_in_plekt", "already_watched_on_server"]);
export const reasonLabel = (code) => REASONS[code]?.[0] || humanize(code);
export const reasonHint = (code) => REASONS[code]?.[1] || "";
export const isListableReason = (code) => !COUNT_ONLY_REASONS.has(code);

const STATUS_FILTERS = ["", "pending", "held", "in_flight", "succeeded", "failed", "skipped", "not_applied"];

export function formatDateTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

export function itemTitle(item) {
  const title = item.title || "Unknown title";
  const hasCoordinates = item.season != null && item.episode != null && !/S\d+E\d+/i.test(title);
  return hasCoordinates ? `${title} S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}` : title;
}

export function itemSubLabel(item, serverLabel) {
  const server = item.connectionId ? (typeof serverLabel === "function" ? serverLabel(item.connectionId) : item.connectionId) : item.provider;
  const text = itemActionText(item, server, { withTitle: false });
  if (!server) return text;
  if (!text) return server;
  return text.toLowerCase().includes(String(server).toLowerCase()) ? text : `${text} · ${server}`;
}

// Plain words for what one item does when approved. `server` is the display name of the item's server or tracker.
export function itemActionText(item, server = "", { withTitle = true } = {}) {
  const on = server || "the server";
  const to = withTitle ? ` ${itemTitle(item)}` : "";
  switch (item.kind) {
    case "match_server": return withTitle ? `Lock in the chosen Plekt identity for ${itemTitle(item)}` : "Lock in the chosen Plekt identity";
    case "queue_review": return "Send to Manual Watch review (no match)";
    case "merge_identity": return withTitle ? `Merge Plekt IDs for ${itemTitle(item)}` : "Merge Plekt IDs";
    case "import": return "Mark watched in Plekt";
    case "push_watched": return `Mark watched on ${on}`;
    case "push_ids": return `Write the approved IDs to ${on}`;
    case "retry_reject": return `Mark unwatched on ${on}`;
    case "push_tracker_watched": return `Add play to ${on}${withTitle ? `:${to}` : ""}`;
    default: return KIND_LABELS[item.kind] || humanize(item.kind);
  }
}
const ACTION_NOUNS = { match_server: ["fix", "fixes"], merge_identity: ["merge", "merges"], import: ["import", "imports"], queue_review: ["review", "reviews"], push_watched: ["mark", "marks"], push_ids: ["ID write", "ID writes"], retry_reject: ["unwatch", "unwatches"], push_tracker_watched: ["play", "plays"] };

// "Approve 3 Plex fixes: A, B, C and 2 more". `items` are the approvable rows that are loaded; `count` is the full number.
export function approveLabel(items, count, { scope = "", all = false } = {}) {
  const n = num(count);
  const kinds = [...new Set(items.map((item) => item.kind))];
  const noun = kinds.length === 1 && ACTION_NOUNS[kinds[0]] ? ACTION_NOUNS[kinds[0]][Number(count) === 1 ? 0 : 1] : Number(count) === 1 ? "item" : "items";
  const head = all ? `Approve all ${n}` : `Approve ${n}${scope ? ` ${scope}` : ""} ${noun}`;
  const shown = items.slice(0, 3).map(itemTitle);
  if (!shown.length) return head;
  const more = Number(count) - shown.length;
  return `${head}: ${shown.join(", ")}${more > 0 ? ` and ${num(more)} more` : ""}`;
}
// The tooltip lists the plain action for each loaded item (first 3); `action` may carry a trailing data attribute.
function approveButton(action, cls, label, items, serverLabel) {
  const tip = items.slice(0, 3).map((item) => itemActionText(item, item.connectionId ? serverLabel(item.connectionId) : item.provider)).join("\n");
  return `<button type="button" class="${cls}" data-fs-action="${action}"${tip ? ` title="${esc(tip)}"` : ""}>${esc(label)}</button>`;
}
// A Fix match or a merge is decided on its own row (pick, confirm) and written to Plekt at once, so it has no approve step.
const approvable = (item) => ["pending", "held"].includes(item.status) && item.approved === false && !item.lockIn;
// A locked-in pick stays on the page as "Manually matched" until the run ends, so the user sees it was done.
const awaitingDecision = (item) => (["pending", "held"].includes(item.status) && item.lockIn === true) || item.lockedIn === true;

// One box per problem (action kind), not per server: a problem on several servers is one box listing them all.
const PROBLEM_NAMES = { match_server: ["match fix", "match fixes", "Wrong film on the server", "The server matched these titles to a different film, or to none. Pick the right film for each: it is locked in at once, and Plex gets the IDs at Push out."], merge_identity: ["merge", "merges", "One title stored twice in Plekt", "Plekt holds this item under two IDs. Confirm merge joins them into one at once; there is no apply step."], import: ["import", "imports", "Server watched, Plekt did not", "The server shows these as watched and Plekt does not."], queue_review: ["review", "reviews", "No match found", "No safe match was found. These go to Manual Review."], push_watched: ["watched mark", "watched marks", "Plekt watched, server did not", "Plekt shows these as watched and the server does not."], push_ids: ["ID write", "ID writes", "Plex still has the wrong IDs", "You approved a Fix match. Plex gets the chosen IDs here."], retry_reject: ["unwatch", "unwatches", "Rejected watch to undo", "These watches were rejected and will be marked unwatched."], push_tracker_watched: ["tracker play", "tracker plays", "Tracker is missing plays", "The tracker lacks these plays that Plekt has."] };
function approvalBoxes(items, serverLabel) {
  const byKind = new Map();
  for (const item of items) {
    if (!byKind.has(item.kind)) byKind.set(item.kind, []);
    byKind.get(item.kind).push(item);
  }
  return [...byKind].map(([kind, own]) => {
    const names = PROBLEM_NAMES[kind] || [humanize(kind), `${humanize(kind)} items`, humanize(kind), ""];
    const servers = [...new Set(own.map((item) => (item.connectionId ? serverLabel(item.connectionId) : item.provider)).filter(Boolean))];
    const connectionIds = [...new Set(own.map((item) => item.connectionId).filter(Boolean))];
    const prefix = servers.join(" and ");
    const name = `${prefix ? `${prefix} ` : ""}${names[own.length === 1 ? 0 : 1]}`;
    return { kind, items: own, servers, connectionIds, name, problem: names[2], explain: names[3] };
  });
}
// One title inside a section, with its evidence lines under it so nothing from the item list is lost.
// Its own Approve sends only this item through the existing approve call; the checkbox feeds Approve selected.
const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
export function itemApproveLabel(item, serverLabel) {
  return `Approve: ${lowerFirst(itemActionText(item, item.connectionId ? serverLabel(item.connectionId) : item.provider))}`;
}
// The server's icon alone, for a title row; the section header names the server in full.
function serverIconHtml(connectionId, serverIdentity) {
  const icon = serverIdentity?.(connectionId)?.icon;
  return icon ? `<img class="full-sync-server-icon" src="${esc(icon)}" alt="" width="18" height="18">` : "";
}
// The section header's server line: server name, app (type) and address, as "Test Server · Plex · plexfin.example".
export function serverTitleHtml(connectionId, serverIdentity, serverLabel) {
  const id = serverIdentity?.(connectionId);
  if (!id) return `<strong>${esc(serverLabel(connectionId))}</strong>`;
  const icon = id.icon ? `<img class="full-sync-server-icon" src="${esc(id.icon)}" alt="" width="18" height="18">` : "";
  return `<span class="full-sync-approval-server">${icon}<strong>${esc(id.server)}</strong><span class="muted-copy"> · ${esc(id.app)}${id.address ? ` · ${esc(id.address)}` : ""}</span></span>`;
}
function approvalItemHtml(item, serverLabel, selected, serverIdentity) {
  const note = [item.cause ? mismatchCauseLabel(item.cause, item.provider) : "", conflictsText(item), item.detail ? reasonLabel(item.detail) : "", item.ids ? `IDs: ${item.ids}` : ""].filter(Boolean).join(" · ");
  const lines = [...(note ? [note] : []), ...(item.explain || [])];
  const label = itemApproveLabel(item, serverLabel);
  const check = item.id != null ? `<input type="checkbox" class="full-sync-row-check" data-fs-select="${esc(item.id)}" aria-label="Select ${esc(itemTitle(item))}"${selected.has(Number(item.id)) ? " checked" : ""}> ` : "";
  const button = item.id != null ? `<button type="button" class="button-ghost button-small" data-fs-action="approve-group" data-ids="${esc(item.id)}" aria-label="${esc(label)}">${esc(label)}</button>` : "";
  return `<li class="full-sync-approval-item">
    <div class="full-sync-approval-line">${check}${serverIconHtml(item.connectionId, serverIdentity)}<span class="full-sync-approval-title">${esc(itemTitle(item))}</span>${button}</div>
    ${lines.length ? `<ul class="full-sync-lines full-sync-row-note">${lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>` : ""}
  </li>`;
}
// A match fix is one row per title: "Wrong match detected" and one "Fix match", which opens a popup that searches Plekt's own
// sources (TMDB, TVDB and the local library; Plex's own candidates are not listed). "Fix to this" in the popup locks in the
// chosen film as Plekt's identity at once (Plekt's copy is written now; Plex gets the IDs at Push out). There is no approve step. Send to
// Manual Review is the only other action. A "Is this watched?" card for the same title sits under the row.
function matchRowHtml(item, serverIdentity, questions) {
  const watch = item.link && questions.get(item.link) ? questions.get(item.link).html : "";
  if (item.lockedIn) {
    // Locked in: Plekt's copy is already written; Plex gets the IDs at Push out. No buttons any more.
    const named = item.matchedTo ? ` as ${esc(item.matchedTo)}` : "";
    return `<li class="full-sync-approval-item">
    <div class="full-sync-approval-line">${serverIconHtml(item.connectionId, serverIdentity)}<span class="full-sync-approval-title">${esc(itemTitle(item))}</span><span class="status-pill status-success">Manually matched</span></div>
    <ul class="full-sync-lines full-sync-row-note"><li>Manually matched${named}. Plekt's copy is updated; Plex gets the IDs at Push out.</li></ul>
    ${watch}
  </li>`;
  }
  const hasId = item.id != null;
  const send = hasId ? `<button type="button" class="button-ghost button-small" data-fs-action="send-review" data-ids="${esc(item.id)}" aria-label="Send ${esc(itemTitle(item))} to Manual Watch review">Send to Manual Watch review</button>` : "";
  const data = hasId && item.fixable ? esc(JSON.stringify({ id: item.id, title: item.searchTitle || itemTitle(item), year: item.year || null })) : "";
  const fix = data ? `<button type="button" class="button-primary button-small" data-fs-action="fix-match-open" data-item="${data}" aria-label="Fix match: ${esc(itemTitle(item))}">Fix match</button> ` : "";
  const note = (item.explain || [])[0] || "";
  return `<li class="full-sync-approval-item">
    <div class="full-sync-approval-line">${serverIconHtml(item.connectionId, serverIdentity)}<span class="full-sync-approval-title">${esc(itemTitle(item))}</span><span class="status-pill status-warning">Wrong match detected</span>${fix}${send}</div>
    ${note ? `<ul class="full-sync-lines full-sync-row-note"><li>${esc(note)}</li></ul>` : ""}
    ${watch}
  </li>`;
}
// "TMDB 1, TVDB 2, IMDb tt3": the IDs a search result or a picked identity carries.
const identityText = (ids = {}) => [ids.tvdb || ids.tvdb_id ? `TVDB ${ids.tvdb || ids.tvdb_id}` : "", ids.tmdb || ids.tmdb_id ? `TMDB ${ids.tmdb || ids.tmdb_id}` : "", ids.imdb || ids.imdb_id ? `IMDb ${ids.imdb || ids.imdb_id}` : ""].filter(Boolean).join(", ");
// A search result's poster: TMDB's poster path through the poster route, else the artwork URL the result carries.
export function fixMatchPosterUrl(result = {}) {
  if (result.poster_path) return `/api/tmdb-poster?path=${encodeURIComponent(result.poster_path)}${result.tmdb_id ? `&tmdbId=${encodeURIComponent(result.tmdb_id)}` : ""}&mediaType=movie`;
  return String(result.poster_url || result.image_url || "");
}
// The result cards of the Fix match popup: one poster-first button per Plekt search result. Clicking one is the choice.
export function fixMatchResultsHtml(actionId, results = []) {
  return results.map((r) => {
    const name = esc(r.title || "Untitled");
    const year = r.year ? ` <small>(${esc(r.year)})</small>` : "";
    const poster = fixMatchPosterUrl(r);
    const idsText = identityText(r);
    const rawSources = Array.isArray(r.source_labels) ? r.source_labels : [];
    const sources = rawSources.length === 1 && idsText.toUpperCase().startsWith(`${rawSources[0].toUpperCase()} `) ? [] : rawSources;
    const meta = [...sources, idsText].filter(Boolean).join(" · ");
    return `<button class="fix-match-result shared-media-card shared-media-card--discover is-compact fix-match-result--discover" type="button" data-fs-action="pick-identity" data-action-id="${esc(actionId)}" data-tmdb="${esc(r.tmdb_id || "")}" data-tvdb="${esc(r.tvdb_id || "")}" data-imdb="${esc(r.imdb_id || "")}" data-title="${esc(r.title || "")}" data-year="${esc(r.year || "")}" aria-label="Fix to ${esc(r.title || "this")}${r.year ? ` (${esc(r.year)})` : ""}">
          <span class="shared-media-card-poster-wrap"><span class="shared-media-card-poster"><img class="shared-media-card-poster-image" src="${esc(poster || "/favicon.svg")}" alt="" data-err="fav" /></span></span>
          <span class="shared-media-card-body"><span class="shared-media-card-title">${name}${year}</span>${meta ? `<span class="shared-media-card-meta" title="${esc(meta)}">${esc(meta)}</span>` : ""}${r.overview ? `<span class="shared-media-card-description"><span class="shared-media-card-description-text">${esc(r.overview)}</span></span>` : ""}</span>
        </button>`;
  }).join("");
}
// The Fix match popup: a search over Plekt's own sources, the same ones the media page's Fix Match uses. Plain markup; the
// wizard puts it on the page, so a re-render of the panel does not close it. `item` is { id, title, year }.
export function fixMatchDialogHtml(item, { query = item.title || "", results = [], status = "" } = {}) {
  return `<div class="edit-dialog edit-dialog--wide fix-match-dialog glass-panel" role="dialog" aria-modal="true" aria-label="Fix Match">
    <h3>Fix Match · ${esc(item.title)}</h3>
    <p class="muted-copy fix-match-intro">Search Plekt's sources (TMDB, TVDB and your library) and pick the right match. Your pick updates Plekt right away; Plex is never changed here (any ID updates wait until Push out).</p>
    <div class="fix-match-search-row">
      <input class="fix-match-search-input" type="search" data-fs-search-input value="${esc(query)}" placeholder="Search by title" aria-label="Search title">
      <button class="button-primary fix-match-search-btn" type="button" data-fs-action="fix-match-search" data-action-id="${esc(item.id)}">Search all sources</button>
    </div>
    <p class="edit-dialog-status fix-match-search-status" role="status" aria-live="polite" data-fs-status>${esc(status)}</p>
    <div class="fix-match-results" data-fs-results>${fixMatchResultsHtml(item.id, results)}</div>
    <div class="edit-dialog-actions" style="margin-top: 0.5rem;"><button class="button-ghost edit-dialog-cancel" type="button" data-fs-close>Cancel</button></div>
  </div>`;
}
function matchBoxHtml(box, serverIdentity, serverLabel, questions) {
  return `<section class="full-sync-tile full-sync-approval-box" aria-label="${esc(box.name)}">
    <div class="full-sync-tile-head"><strong>${esc(box.problem)}</strong></div>
    <div class="full-sync-approval-servers">${box.connectionIds.map((id) => serverTitleHtml(id, serverIdentity, serverLabel)).join("")}</div>
    <ul class="full-sync-lines">${box.items.map((item) => matchRowHtml(item, serverIdentity, questions)).join("")}</ul>
  </section>`;
}
// A merge row: its own "Confirm merge" writes Plekt at once (no checkbox, no batch approve, no apply step).
function mergeBoxHtml(box, serverLabel, serverIdentity) {
  const rows = box.items.map((item) => {
    const lines = item.explain || [];
    // A merge already written to Plekt shows as done, with no button to click again.
    const button = item.lockedIn ? `<span class="muted-copy full-sync-note">Merged in Plekt</span>` : item.id != null ? `<button type="button" class="button-primary button-small" data-fs-action="confirm-merge" data-ids="${esc(item.id)}" aria-label="Confirm merge: ${esc(itemTitle(item))}">Confirm merge</button>` : "";
    return `<li class="full-sync-approval-item">
    <div class="full-sync-approval-line">${serverIconHtml(item.connectionId, serverIdentity)}<span class="full-sync-approval-title">${esc(itemTitle(item))}</span>${button}</div>
    ${lines.length ? `<ul class="full-sync-lines full-sync-row-note">${lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>` : ""}
  </li>`;
  }).join("");
  return `<section class="full-sync-tile full-sync-approval-box" aria-label="${esc(box.name)}">
    <div class="full-sync-tile-head"><strong>${esc(box.problem)}</strong></div>
    ${box.explain ? `<p class="muted-copy full-sync-note">${esc(box.explain)}</p>` : ""}
    <ul class="full-sync-lines">${rows}</ul>
  </section>`;
}
function approvalBoxHtml(box, serverLabel, selected = new Set(), serverIdentity = null, questions = new Map()) {
  if (box.kind === "match_server") return matchBoxHtml(box, serverIdentity, serverLabel, questions);
  if (box.kind === "merge_identity") return mergeBoxHtml(box, serverLabel, serverIdentity);
  const tip = box.items.slice(0, 3).map((item) => itemActionText(item, item.connectionId ? serverLabel(item.connectionId) : item.provider)).join("\n");
  const ids = box.items.map((item) => item.id).filter((id) => id != null).join(",");
  const picked = box.items.filter((item) => selected.has(Number(item.id))).map((item) => item.id);
  return `<section class="full-sync-tile full-sync-approval-box" aria-label="${esc(box.name)}">
    <div class="full-sync-tile-head"><strong>${esc(box.problem)}</strong></div>
    ${box.explain ? `<p class="muted-copy full-sync-note">${esc(box.explain)}</p>` : ""}
    <div class="full-sync-approval-servers">${box.connectionIds.map((id) => serverTitleHtml(id, serverIdentity, serverLabel)).join("")}</div>
    <ul class="full-sync-lines">
      ${showGroupsHtml(box.items, selected, serverLabel, serverIdentity)}
    </ul>
    <div class="full-sync-approval-foot">
      ${box.items.length > 1 ? `<button type="button" class="button-ghost button-small" data-fs-action="approve-group" data-ids="${esc(ids)}"${tip ? ` title="${esc(tip)}"` : ""}>Approve all (${num(box.items.length)})</button>` : ""}
      ${box.items.length > 1 ? `<button type="button" class="button-ghost button-small" data-fs-action="approve-group" data-ids="${esc(picked.join(","))}"${picked.length ? "" : " disabled"}>Approve selected (${num(picked.length)})</button>` : ""}
    </div>
  </section>`;
}

// The show a title belongs to: "Futurama - S01E01" groups under "Futurama"; a film is its own group.
export function showTitleOf(item) {
  const title = String(item.title || "");
  return String(item.showTitle || title.replace(/\s*-\s*S\d+E\d+.*$/i, "") || title);
}
// One row per TV show with its episodes under it: one Approve for the show's episodes, and a checkbox per episode for
// Approve selected. A film (or a single item with no show) keeps its own row.
function showGroupsHtml(items, selected, serverLabel, serverIdentity) {
  const groups = new Map();
  for (const item of items) {
    const key = item.season != null || /S\d+E\d+/i.test(String(item.title || "")) ? showTitleOf(item) : `item:${item.id ?? item.title}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups].map(([key, own]) => {
    if (own.length === 1 && key.startsWith("item:")) return approvalItemHtml(own[0], serverLabel, selected, serverIdentity);
    const ids = own.map((item) => item.id).filter((id) => id != null).join(",");
    const episodes = own.map((item) => {
      const check = item.id != null ? `<input type="checkbox" class="full-sync-row-check" data-fs-select="${esc(item.id)}" aria-label="Select ${esc(item.title || "")}"${selected.has(Number(item.id)) ? " checked" : ""}> ` : "";
      const code = String(item.title || "").match(/S\d+E\d+/i)?.[0] || item.title || "";
      return `<li>${check}${esc(code)}</li>`;
    }).join("");
    const icon = serverIconHtml(own[0].connectionId, serverIdentity);
    const showPicked = own.filter((item) => selected.has(Number(item.id))).map((item) => item.id);
    const selectedBtn = showPicked.length && showPicked.length < own.length
      ? `<button type="button" class="button-ghost button-small" data-fs-action="approve-group" data-ids="${esc(showPicked.join(","))}" aria-label="Approve selected from ${esc(key)}">Approve selected (${num(showPicked.length)})</button>`
      : "";
    return `<li class="full-sync-approval-item full-sync-show-group">
    <div class="full-sync-approval-line">${icon}<span class="full-sync-approval-title">${esc(key)}</span><small class="muted-copy">${num(own.length)} ${own.length === 1 ? "item" : "episodes"}</small>
      ${selectedBtn}<button type="button" class="button-ghost button-small" data-fs-action="approve-group" data-ids="${esc(ids)}" aria-label="Approve ${esc(key)}">Approve ${esc(key)} (${num(own.length)})</button></div>
    <ul class="full-sync-episodes">${episodes}</ul>
  </li>`;
  }).join("");
}

// ---- shared pieces ----
// tone: ready (green), warning (amber), error (red), muted (grey); the site's status-pill colours.
export const pill = (text, tone = "muted") => `<span class="status-pill status-${tone}">${esc(text)}</span>`;
// A labelled count chip; zero counts are left out.
// A status that is still moving (queued, running, pending): the dot pulses so a stalled-looking row is visibly live.
export const livePill = (text, tone = "warning") => `<span class="status-pill status-${tone} full-sync-live"><span class="full-sync-live-dot" aria-hidden="true"></span>${esc(text)}</span>`;
export const countPill = (count, label, tone = "muted") => (Number(count) > 0 ? pill(`${num(count)} ${label}`, tone) : "");
export const chips = (parts) => { const html = parts.filter(Boolean).join(""); return html ? `<div class="full-sync-chips">${html}</div>` : ""; };
const CHECK = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>`;

// Stage header: title and one short muted line on the left, a status pill on the right.
export function stageHead(title, note = "", status = "", { id = "" } = {}) {
  return `<header class="full-sync-head">
    <div><h3${id ? ` id="${id}"` : ""} class="full-sync-heading">${esc(title)}</h3>${note ? `<small>${esc(note)}</small>` : ""}</div>
    ${status}
  </header>`;
}

// Compact collapsible row: label and count; the Settings-wide summary chevron sits on the right. `attrs` carries the controller's data-* hooks.
function disclosure(label, count, body, { open = false, attrs = "", tone = "muted" } = {}) {
  return `<details class="full-sync-disclosure"${attrs ? ` ${attrs}` : ""}${open ? " open" : ""}>
    <summary><span>${esc(label)}</span>${count == null ? "" : pill(num(count), tone)}</summary>
    <div class="full-sync-disclosure-body">${body}</div>
  </details>`;
}

export const actionsRow = (buttons) => { const html = buttons.filter(Boolean).join(""); return html ? `<div class="full-sync-actions">${html}</div>` : ""; };

export function progressBar(label, title, meta, percent, live = false, status = "") {
  // The shared fill is sized with scaleX, like the Legacy Force Sync bar. A live bar also sweeps a band
  // across the track, so a bar that has not moved yet still shows the run is working.
  const barStatus = status || (percent >= 100 ? "complete" : "");
  const sweep = live && percent < 100 ? '<span class="sync-progress-sweep" aria-hidden="true"></span>' : "";
  return `<div class="sync-progress full-sync-progress-bar${live && percent < 100 ? " is-live" : ""}" role="group" aria-label="${esc(label)}"${barStatus ? ` data-status="${esc(barStatus)}"` : ""}><div class="sync-progress-summary"><strong>${esc(title)}</strong><span>${esc(meta)}</span></div>
    <div class="sync-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span class="sync-progress-fill" style="transform:scaleX(${percent / 100})"></span>${sweep}</div></div>`;
}

// Items that are never written (API: unresolved), shown as neutral categories, none of them a fault:
// "not on server" (missing_item), "already done" (already watched) and "couldn't match" (every
// other reason, listable by reason so it can be fixed at the source).
// Couldn't match counts distinct titles (unresolvedTitleCount); a tracker's own ID mismatch is its own line.
const idMismatchTotal = (summary = {}) => Object.values(summary?.idMismatch || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
function unresolvedSplit(summary = {}) {
  const total = Number(summary?.unresolvedCount) || 0;
  const byReason = summary?.unresolvedByReason || {};
  const count = (test) => Object.entries(byReason).reduce((sum, [reason, value]) => sum + (test(reason) ? Number(value) || 0 : 0), 0);
  const notOnServer = Math.min(count((reason) => reason === "missing_item"), total);
  const done = Math.min(count((reason) => COUNT_ONLY_REASONS.has(reason) && reason !== "missing_item"), total - notOnServer);
  const idMismatch = idMismatchTotal(summary);
  const rows = Math.max(total - notOnServer - done - idMismatch, 0);
  // Previews built before titles were counted fall back to rows.
  const titles = summary?.unresolvedTitleCount != null ? Number(summary.unresolvedTitleCount) || 0 : rows;
  return { total, notOnServer, done, idMismatch, couldntMatch: titles, couldntMatchRows: rows };
}
const plural = (count, one, many) => `${num(count)} ${Number(count) === 1 ? one : many}`;
const unresolvedPills = (summary) => {
  const split = unresolvedSplit(summary);
  const unit = couldntMatchInfo(split.couldntMatch, summary).unit;
  return [split.couldntMatch ? pill(`${plural(split.couldntMatch, unit, unit === "title" ? "titles" : "items")} couldn't match`) : "", countPill(split.notOnServer, "not on server"), countPill(split.done, "already done"),
    ...Object.entries(summary?.idMismatch || {}).map(([tracker, value]) => countPill(value, `${TRACKER_NAMES[tracker] || tracker} ID mismatch`))];
};
const TRACKER_NAMES = { trakt: "Trakt", simkl: "Simkl" };

// The wizard shows six steps: Pull in and Review share one step (the engine still runs them as two stages).
export const STEP_STAGES = Object.freeze(["scope", "scan", "pull_in", "push_out", ...(TRACKERS_ENABLED ? ["trackers"] : []), "summary"]);
const stepOf = (stage) => (stage === "review" ? "pull_in" : stage);
const stepLabel = (step) => (step === "pull_in" ? "Pull in and Review" : stageLabel(step));

export function stepIndicatorHtml(currentStage, run) {
  const finished = run && !run.active;
  const index = finished ? STEP_STAGES.length - 1 : STEP_STAGES.indexOf(stepOf(currentStage));
  return `<ol class="full-sync-steps" aria-label="Full Sync steps">${STEP_STAGES.map((step, position) => {
    const state = position < index || (finished && run.stage === "completed") ? "done" : position === index ? "current" : "todo";
    return `<li class="full-sync-step" data-state="${state}"${state === "current" ? ' aria-current="step"' : ""}><span class="full-sync-step-num">${state === "done" ? CHECK : position + 1}</span><span class="full-sync-step-label">${esc(stepLabel(step))}</span></li>`;
  }).join("")}</ol>`;
}

export function messageHtml(message) {
  if (!message?.text) return "";
  const tone = message.tone === "error" ? "error" : message.tone === "success" ? "success" : "muted";
  return `<p class="message ${tone} full-sync-message" role="${tone === "error" ? "alert" : "status"}">${esc(message.text)}${message.code ? ` <small>(${esc(message.code)})</small>` : ""}</p>`;
}

export function resumeBannerHtml(run, { showCancel = true } = {}) {
  if (!run?.active) return "";
  const running = ["queued", "running"].includes(run.stageStatus);
  const statusLine = run.stageStatus === "done" ? `${stageLabel(run.stage)} complete` : `${stageLabel(run.stage)}, ${humanize(run.stageStatus)}`;
  return `<div class="full-sync-banner" data-state="${running ? "running" : "paused"}">
    <div><strong>${running ? "Full Sync is running" : "Full Sync is waiting for you"}</strong>
    <small>${esc(statusLine)}. Started ${esc(formatDateTime(run.createdAt))}. Normal sync keeps running.</small></div>
    ${showCancel ? '<button type="button" class="button-danger button-small" data-fs-action="cancel-run">Cancel run</button>' : ""}
  </div>`;
}

// ---- scope ----
// The Settings service icons (public/icons); Silo, Trakt and Simkl have their own artwork there.
const ICONS = new Set(["plex", "emby", "jellyfin", "silo", "trakt", "simkl"]);
const serviceIcon = (key) => (ICONS.has(key) ? `<img class="settings-service-icon" src="/icons/${key}.svg?v=2.5.0.1.3" alt="" width="18" height="18">` : "");
// Library type (Plex movie/show, Emby/Jellyfin movies/tvshows) to its media-type box.
const MEDIA_TYPES = [["movies", "Movies"], ["shows", "TV shows"], ["other", "Other libraries"]];
export function mediaTypeOf(type) {
  const value = String(type || "").trim().toLowerCase();
  if (["movie", "movies"].includes(value)) return "movies";
  if (["show", "shows", "tvshows", "series"].includes(value)) return "shows";
  return "other";
}

// One switch row: service icon, server name, then the library or tracker name, the Settings slide switch last.
function scopeRow(input, icon, server, name = "", note = "") {
  return `<label class="checkbox-label full-sync-check full-sync-scope-row">${icon}<span class="full-sync-scope-name"><span class="full-sync-scope-server">${esc(server)}</span>${name ? `<span class="full-sync-scope-library">${esc(name)}</span>` : ""}${note ? `<small>${esc(note)}</small>` : ""}</span>${input}</label>`;
}
const scopeBox = (title, rows, { wide = false, note = "", kind = "" } = {}) => `<fieldset class="full-sync-scope-box${wide ? " full-sync-scope-box-wide" : ""}"${kind ? ` data-fs-box="${kind}"` : ""}>
      <legend class="full-sync-box-head">${esc(title)}</legend>
      <div class="full-sync-scope-list${wide ? " full-sync-scope-list-inline" : ""}">${rows}</div>${note ? `<small class="full-sync-note">${esc(note)}</small>` : ""}
    </fieldset>`;

export function scopeFormHtml({ servers = [], trackers = { trakt: true, simkl: true }, backup = null, busy = false } = {}) {
  // Servers box: one switch per server. Media-type boxes: one row per library, under its server's switch.
  const serverRows = servers.map((server) => {
    const note = server.disabled ? server.disabledReason : server.libraries.length ? "" : "No monitored libraries. Choose them under Settings > Media servers.";
    const input = `<input type="checkbox" data-fs-server="${esc(server.connectionId)}" aria-label="${esc(server.label)}"${server.checked ? " checked" : ""}${server.disabled || !server.libraries.length ? " disabled" : ""}>`;
    return scopeRow(input, serviceIcon(server.provider), server.label, "", note);
  }).join("");
  const byType = Object.fromEntries(MEDIA_TYPES.map(([key]) => [key, []]));
  for (const server of servers) {
    if (server.disabled) continue;
    for (const lib of server.libraries) {
      const name = lib.name || lib.id;
      const input = `<input type="checkbox" data-fs-library="${esc(server.connectionId)}" value="${esc(lib.id)}" aria-label="${esc(`${server.label} ${name}`)}"${lib.checked ? " checked" : ""}${lib.disabled ? " disabled" : ""}>`;
      byType[mediaTypeOf(lib.type)].push(scopeRow(input, serviceIcon(server.provider), server.label, name));
    }
  }
  const mediaBoxes = MEDIA_TYPES.filter(([key]) => key !== "other" || byType.other.length)
    .map(([key, title]) => scopeBox(title, byType[key].join("") || `<small class="full-sync-note">No monitored ${title.toLowerCase()} libraries.</small>`, { kind: key })).join("");
  const trackerRow = (key, label) => scopeRow(`<input type="checkbox" data-fs-tracker="${key}" aria-label="${label}"${trackers[key] ? " checked" : ""}>`, serviceIcon(key), label);
  const backupLine = backup?.text ? `<p class="message ${backup.tone === "error" ? "error" : backup.tone === "success" ? "success" : "muted"}" role="status">${esc(backup.text)}</p>` : "";
  return `<section class="full-sync-stage" aria-labelledby="fullSyncScopeHeading">
    ${stageHead("Choose what to sync", `Only enabled servers and libraries are scanned and written to. Nothing goes to ${TRACKERS_ENABLED ? "a server or tracker" : "a server"} until you approve it; Pull in queues uncertain matches for Manual Watch review.`, "", { id: "fullSyncScopeHeading" })}
    <div class="full-sync-scope-grid">
      ${servers.length ? `${scopeBox("Servers", serverRows, { wide: true, kind: "servers" })}${mediaBoxes}` : `<p class="muted-copy full-sync-scope-box-wide">No media servers with Force Sync enabled are configured.</p>`}
      ${TRACKERS_ENABLED ? scopeBox("Trackers", `${trackerRow("trakt", "Trakt")}${trackerRow("simkl", "Simkl")}`, { wide: true, kind: "trackers", note: "Only missing plays are added. Tracker history is never removed." }) : ""}
    </div>
    <div class="full-sync-backup">
      <div><strong>Back up Plekt first</strong><small>Optional. Encrypted Plekt backup; your media servers are not included.</small>${backupLine}</div>
      <button type="button" class="button-ghost" data-fs-action="backup"${backup?.busy ? " disabled" : ""}>${backup?.busy ? "Backing up..." : "Back up Plekt now"}</button>
    </div>
    <div class="full-sync-actions"><button type="button" class="button-primary" data-fs-action="start"${busy ? " disabled" : ""}>Start Full Sync and scan</button></div>
  </section>`;
}

// ---- scan ----
export function scanPanelHtml(run, { serverLabel, libraryLabel, serverIdentity = null }) {
  const units = run.scan?.units || [];
  const done = units.filter((unit) => ["complete", "excluded"].includes(unit.status)).length;
  const percent = units.length ? Math.round((done / units.length) * 100) : 0;
  const running = ["queued", "running"].includes(run.stageStatus);
  const counts = run.snapshot?.counts || {};
  const excluded = run.scan?.excluded || [];
  const rows = units.map((unit) => {
    const unitNote = unit.status === "running"
      ? (unit.provider === "silo" ? "Reading item details from Silo (can take 1-2 minutes on large libraries)..." : "Reading library items...")
      : unit.error || "";
    return `<li class="full-sync-row">
      <span class="full-sync-row-title">${serverHeadHtml(unit.connectionId, serverIdentity, serverLabel)} <small>${esc(libraryLabel(unit.connectionId, unit.libraryId))} · ${plural(unit.itemCount, "item", "items")}${unit.attempts > 1 ? `, ${unit.attempts} attempts` : ""}</small></span>
      ${["running", "pending", "queued"].includes(unit.status) ? livePill(sentence(unit.status), unit.status === "running" ? "warning" : "muted") : pill(sentence(unit.status), unit.status === "complete" ? "ready" : ["failed", "excluded"].includes(unit.status) ? "error" : "muted")}
      ${unitNote ? `<small class="full-sync-row-note">${esc(unitNote)}</small>` : ""}
    </li>`;
  }).join("");
  const merged = Object.entries(counts).map(([connectionId, entry]) => pill(`${serverLabel(connectionId)}: ${plural(entry.items, "item", "items")}${entry.duplicatesMerged ? `, ${num(entry.duplicatesMerged)} duplicates merged` : ""}`)).join("");
  let actions = "";
  if (!running && run.active) {
    if (run.stage === "scope") actions = `<button type="button" class="button-primary" data-fs-action="stage" data-stage="scan">Start scan</button>`;
    else if (run.stageStatus === "done") actions = `<button type="button" class="button-primary" data-fs-action="stage" data-stage="pull_in">Continue to Pull in and Review</button>`;
    else actions = `<button type="button" class="button-primary" data-fs-action="stage" data-stage="scan">${run.stageStatus === "failed" ? "Retry scan" : "Resume scan"}</button>`;
  }
  const status = running ? livePill("Scanning") : run.stageStatus === "done" ? pill("Complete", "ready") : run.stageStatus === "failed" ? pill("Failed", "error") : pill(sentence(run.stageStatus) || "Waiting");
  return `<section class="full-sync-stage">
    ${stageHead("Scan", "Every selected library is read in full. A library that fails three times leaves its server out of this run.", status)}
    ${progressBar("Scan progress", running ? "Scanning" : run.stageStatus === "done" ? "Scan complete" : `Scan ${humanize(run.stageStatus)}`, `${done} of ${units.length} ${units.length === 1 ? "library" : "libraries"}`, percent, running)}
    ${run.error ? `<p class="message error" role="alert">${esc(run.error)}</p>` : ""}
    ${merged ? `<div class="full-sync-chips">${merged}</div>` : ""}
    ${excluded.length ? `<p class="sync-preview-warning">Left out of this run: ${esc(excluded.map((entry) => `${serverLabel(entry.connectionId)} (${humanize(entry.reason)})`).join(", "))}</p>` : ""}
    ${rows ? `<ul class="full-sync-list full-sync-tile">${rows}</ul>` : ""}
    ${actionsRow([actions])}
  </section>`;
}

// ---- preview, approve, apply (pull in, push out, trackers) ----
const STAGE_INTRO = {
  pull_in: "Adds watched items from your servers that Plekt lacks. Imports wait until approved and applied; inside Decide, Mark unwatched updates that server right away after you confirm while other server writes wait for Push out.",
  push_out: "Sends each server the watched state it is missing. Plex records the push time as the watch date.",
  trackers: "Adds only the plays Trakt and Simkl are missing. Tracker history is never removed or re-dated.",
};

// Pull in's automatic Manual Watch review queueing for the run: sent by this run, and items that already had a review.
function sentToReviewPills(run, summary = {}) {
  const sent = run?.summary?.sentToReview || run?.sentToReview || {};
  const older = Math.max((Number(summary.alreadyQueued) || 0) - (Number(summary.alreadyQueuedThisRun) || 0), 0);
  return [countPill(sent.sent, "in Manual Watch review", "warning"), countPill(older, "waiting from earlier runs"), countPill(sent.failed, "could not be sent to Review", "error")];
}

function previewMetricsHtml(stage, summary = {}, serverLabel, run = null, counts = {}) {
  const parts = [];
  if (stage === "pull_in") parts.push(countPill(counts.decision, Number(counts.decision) === 1 ? "match or merge to fix" : "matches or merges to fix", "warning"), countPill(summary.imports, "to approve & import", "ready"), ...sentToReviewPills(run, summary));
  if (stage === "push_out") parts.push(countPill(summary.writes, "watched writes", "ready"), countPill(summary.unwatches, "rejected-review unwatches", "warning"));
  if (stage === "trackers") parts.push(countPill(summary.writes, "plays to add", "ready"));
  parts.push(...unresolvedPills(summary));
  const targets = [];
  const notes = [];
  if (stage === "push_out" && Array.isArray(summary.servers)) {
    targets.push(...summary.servers.map((server) => pill(`${serverLabel(server.connectionId)}: ${num(server.writes)} writes, ${num(server.converged)} already match`)));
    notes.push(...new Set(summary.servers.map((server) => server.dateNote).filter(Boolean)));
  }
  if (stage === "trackers") {
    targets.push(...(summary.trackers || []).map((tracker) => pill(`${tracker.label || tracker.provider}${tracker.account ? ` (${tracker.account})` : ""}: ${num(tracker.missing)} missing, ${num(tracker.present)} present`)));
    notes.push(...new Set((summary.trackers || []).map((tracker) => tracker.dateNote).filter(Boolean)));
  }
  const warnings = [];
  if (stage === "trackers" && (summary.excludedTrackers || []).length) warnings.push(`Left out: ${summary.excludedTrackers.map((entry) => `${entry.provider} (${humanize(entry.reason)})`).join(", ")}`);
  if (Array.isArray(summary.excluded) && summary.excluded.length) warnings.push(`Servers left out by the scan: ${summary.excluded.map((entry) => serverLabel(entry.connectionId)).join(", ")}`);
  return `${chips(parts)}${chips(targets)}${notes.length ? `<p class="muted-copy full-sync-note">${esc(notes.join(" "))}</p>` : ""}${warnings.map((text) => `<p class="sync-preview-warning">${esc(text)}</p>`).join("")}`;
}

function countsLine(counts = {}, approved = false) {
  const labels = approved ? { ...STATUS_LABELS, pending: "approved" } : { ...STATUS_LABELS, pending: "awaiting approval" };
  const order = ["decision", "pending", "held", "in_flight", "succeeded", "failed", "skipped", "not_applied"];
  return order.filter((key) => counts[key]).map((key) => `${num(counts[key])} ${labels[key].toLowerCase()}`).join(", ") || "nothing planned";
}

export function pagerHtml(list, key) {
  const size = Number(list?.request?.limit) || PAGE_SIZE;
  if (!list || list.total <= size) return "";
  const page = Math.floor(list.offset / size) + 1;
  const pages = Math.max(Math.ceil(list.total / size), 1);
  return `<div class="full-sync-pager">
    <button type="button" class="button-ghost button-small" data-fs-action="page" data-list="${key}" data-offset="${Math.max(list.offset - size, 0)}"${list.offset <= 0 ? " disabled" : ""}>Previous</button>
    <span>Page ${page} of ${pages}</span>
    <button type="button" class="button-ghost button-small" data-fs-action="page" data-list="${key}" data-offset="${list.offset + size}"${list.offset + size >= list.total ? " disabled" : ""}>Next</button>
  </div>`;
}

// The two ID values behind a tracker ID mismatch, per namespace: "IMDb: Plekt tt1, Simkl tt2". A review-list id has no tracker value.
const NAMESPACE_NAMES = { imdb: "IMDb", tmdb: "TMDB", tvdb: "TVDB", trakt: "Trakt", simkl: "Simkl" };
function conflictsText(item) {
  const tracker = TRACKER_NAMES[item.provider] || "Tracker";
  return (item.conflicts || []).map((entry) => {
    const name = NAMESPACE_NAMES[entry.namespace] || String(entry.namespace || "").toUpperCase();
    return entry.tracker == null ? `${name}: Plekt ${entry.plekt}, on ${tracker} review list` : `${name}: Plekt ${entry.plekt}, ${tracker} ${entry.tracker}`;
  }).join("; ");
}

// showStatus: false inside a section that already names the status (the pill would repeat on every row).
// group: collapse episodes of one show on one server into a single collapsible line.
export function itemRowsHtml(list, { serverLabel, selectable = false, selected = new Set(), showStatus = true, group = false } = {}) {
  if (!list) return `<p class="muted-copy">Loading items...</p>`;
  if (list.error) return `<p class="message error" role="alert">${esc(list.error)}</p>`;
  if (!list.items.length) return `<p class="muted-copy">No items.</p>`;
  const rowHtml = (item) => {
    const canSelect = selectable && item.id != null && ["pending", "held"].includes(item.status) && item.approved === false && !item.lockIn;
    const status = item.status === "pending" && item.approved ? "Approved" : STATUS_LABELS[item.status] || humanize(item.status);
    // `ids` tells apart two Plekt identities that share a title (unresolved items only).
    const note = [item.reason && item.status !== "not_on_server" ? reasonLabel(item.reason) : "", item.cause ? mismatchCauseLabel(item.cause, item.provider) : "", conflictsText(item), item.error && item.error !== "not_applied" ? reasonLabel(item.error) : "", item.detail ? reasonLabel(item.detail) : "", item.ids ? `IDs: ${item.ids}` : ""].filter(Boolean).join(" · ");
    const tone = item.status === "succeeded" ? "ready" : item.status === "failed" ? "error" : "muted";
    return `<li class="full-sync-row">
      ${selectable ? `<input type="checkbox" class="full-sync-row-check" data-fs-select="${esc(item.id)}" aria-label="Select ${esc(itemTitle(item))}"${canSelect ? "" : " disabled"}${canSelect && selected.has(Number(item.id)) ? " checked" : ""}>` : ""}
      <span class="full-sync-row-title">${esc(itemTitle(item))} <small>${esc(itemSubLabel(item, serverLabel))}</small></span>
      ${showStatus ? (["pending", "in_flight"].includes(item.status) ? livePill(status, item.status === "in_flight" ? "warning" : "muted") : pill(status, tone)) : ""}
      ${note ? `<small class="full-sync-row-note">${esc(note)}</small>` : ""}
      ${(item.explain || []).length ? `<ul class="full-sync-lines full-sync-row-note">${item.explain.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>` : ""}
    </li>`;
  };
  if (!group) return `<ul class="full-sync-list">${list.items.map(rowHtml).join("")}</ul>`;
  return `<ul class="full-sync-list">${groupItemsByShow(list.items).map((entry) => {
    if (entry.type === "item") return rowHtml(entry.item);
    const label = `${entry.show}, ${num(entry.count)} episodes${entry.serverId ? ` (${serverLabel(entry.serverId)})` : ""}`;
    return `<li class="full-sync-row"><details class="full-sync-disclosure"><summary><span>${esc(label)}</span></summary><div class="full-sync-disclosure-body"><ul class="full-sync-list">${entry.items.map(rowHtml).join("")}</ul></div></details></li>`;
  }).join("")}</ul>`;
}

// The run exposes no live progress while a preview builds, so this states the stage in fixed words (no counts).
const BUILDING_STEPS = {
  trackers: ["Reading each tracker's watched items.", "Comparing them with Plekt.", "Listing the changes to send."],
  push_out: ["Reading each server's watched items.", "Comparing them with Plekt.", "Listing the changes to send."],
};
const BUILDING_DEFAULT = ["Reading each server's watched items.", "Comparing them with Plekt.", "Listing the matches that need a decision."];

function buildingHtml(stage) {
  const steps = BUILDING_STEPS[stage] || BUILDING_DEFAULT;
  return `<div class="full-sync-building" role="status">
    <p class="full-sync-state"><span class="full-sync-live-dot" aria-hidden="true"></span><b>Building the preview...</b></p>
    <div class="full-sync-building-track" aria-hidden="true"><span class="full-sync-building-bar"></span></div>
    <ol class="full-sync-building-steps">${steps.map((line) => `<li>${esc(line)}</li>`).join("")}</ol>
  </div>`;
}

export function previewPanelHtml(stage, ctx) {
  const { run, preview, rebuilt, staleOnly, list, unresolved, unresolvedView, filters, selected, serverLabel, review = null, decisionsRunning = false, serverIdentity = null, title = "", extraActions = "", reviewSelected = new Set(), orderChoices = new Map(), leftItems = new Set() } = ctx;
  // Pull in and Review share one screen: while the review stage runs, the Pull in preview is not being built.
  const reviewing = stage === "pull_in" && run.stage === "review";
  const running = !reviewing && ["queued", "running"].includes(run.stageStatus);
  // The Trackers stage groups by tracker (Trakt, Simkl), never by server.
  const words = stage === "trackers"
    ? { filter: "Tracker", all: "All trackers", approve: "Approve" }
    : { filter: "Server", all: "All servers", approve: "Approve" };
  const approved = Boolean(list?.previewApproved);
  const counts = list?.counts || {};
  const awaiting = Boolean(preview) && !running && run.active && run.stage === stage && run.stageStatus !== "done";
  const toApprove = (counts.pending || 0) * (approved ? 0 : 1) + (counts.held || 0);
  const waiting = approved ? counts.pending || 0 : 0;
  const building = running && !preview?.approvedAt;
  let state = "";
  if (running) state = preview?.approvedAt ? "Applying approved items..." : "Building the preview...";
  else if (staleOnly) state = "The last preview went out of date because Plekt or a server changed. Build a fresh preview.";
  else if (!preview && run.stageStatus !== "done") state = "No preview yet.";
  const finishable = run.active && run.stage === stage && !running && run.stageStatus !== "done";
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const finished = (counts.succeeded || 0) + (counts.failed || 0) + (counts.skipped || 0) + (counts.not_applied || 0);
  const percent = total ? Math.round((finished / total) * 100) : 0;
  // Titles come from the loaded page of items; the label counts the rest ("and N more").
  const loadedApprovable = (list?.items || []).filter(approvable);
  const approveBoxes = approvalBoxes(loadedApprovable, serverLabel);
  // Rows that wait for a pick or a confirm are shown beside the approvable ones but never feed an approve button.
  const problemBoxes = approvalBoxes([...loadedApprovable, ...(list?.items || []).filter(awaitingDecision)], serverLabel);
  const servers = (list?.servers || []).map((server) => `<li class="full-sync-row full-sync-server-row">
      <span class="full-sync-row-title">${serverHeadHtml(server.connectionId, serverIdentity, serverLabel)} <small>${esc(countsLine(server.counts))}</small></span>
    </li>`).join("");
  // Match fixes on screen and the "Is this watched?" reviews that share their title link: one card each, shown once.
  const matchLinks = new Set(loadedApprovable.map((item) => item.link).filter(Boolean));
  const questions = awaiting && problemBoxes.length && review
    ? new Map([...watchQuestionsByLink(review, { serverLabel, decisionsRunning, leftItems })].filter(([link]) => matchLinks.has(link)))
    : new Map();
  const mergedIds = new Set([...questions.values()].map((question) => question.id));
  const boxesHtml = awaiting && problemBoxes.length ? problemBoxes.map((box) => approvalBoxHtml(box, serverLabel, selected, serverIdentity, questions)).join("") : "";
  const filterOptions = STATUS_FILTERS.map((value) => `<option value="${value}"${filters.status === value ? " selected" : ""}>${value ? STATUS_LABELS[value] : "All statuses"}</option>`).join("");
  const serverOptions = [`<option value="">${words.all}</option>`, ...(list?.servers || []).map((server) => `<option value="${esc(server.connectionId)}"${filters.connectionId === server.connectionId ? " selected" : ""}>${esc(serverLabel(server.connectionId))}</option>`)].join("");
  const pageSelectable = (list?.items || []).filter(approvable);
  const nextStage = WIZARD_STEPS[WIZARD_STEPS.indexOf(stage) + 1];
  // A loaded preview with no actions at all: one Continue finishes this stage and starts the next.
  const nothingToWrite = awaiting && !staleOnly && Boolean(list) && !list.error && total === 0;
  // Matches waiting for a decision are not server writes; they must not read as "nothing to do".
  const pendingDecisions = stage === "pull_in" ? Number(review?.pending || 0) : 0;
  // Pull in's next step is Review, which is part of the same step, so the button names what comes after it.
  const nextLabel = nextStage === "summary" ? "Continue to Summary" : nextStage === "review" ? "Continue to Push out" : `Continue to ${stageLabel(nextStage)}`;
  const status = reviewing ? (["queued", "running"].includes(run.stageStatus) ? livePill("Deciding") : pill("Ready to continue", "ready"))
    : running ? pill(preview?.approvedAt ? "Applying" : "Building preview", "warning")
    : run.stageStatus === "done" ? pill("Done", "ready")
      : staleOnly ? pill("Out of date", "warning")
        : nothingToWrite ? (pendingDecisions ? pill(`${num(pendingDecisions)} to decide`, "warning") : pill("Nothing to write", "ready"))
          : toApprove ? pill("Needs approval", "warning")
            : waiting ? pill("Ready to apply", "warning")
              : pill(preview ? "Preview ready" : "No preview");
  const itemsBody = `<div class="full-sync-filters">
      <label>Status <select class="field" data-fs-filter="status">${filterOptions}</select></label>
      <label>${words.filter} <select class="field" data-fs-filter="connectionId">${serverOptions}</select></label>
    </div>
    ${awaiting && pageSelectable.length ? `<div class="full-sync-select-bar"><label class="checkbox-label full-sync-check"><input type="checkbox" data-fs-select-page${pageSelectable.every((item) => selected.has(Number(item.id))) ? " checked" : ""}> Select all on this page</label>
      <button type="button" class="button-ghost button-small" data-fs-action="approve-selected"${selected.size ? "" : " disabled"}>Approve selected (${selected.size})</button></div>` : ""}
    ${itemRowsHtml(list, { serverLabel, selectable: awaiting, selected })}
    ${pagerHtml(list, "items")}`;
  const readyToApply = awaiting && approved && waiting > 0 ? (list?.items || []).filter((item) => item.status === "pending" && item.approved === true) : [];
  const approvedBoxHtml = readyToApply.length
    ? `<section class="full-sync-tile full-sync-approval-box" aria-label="Approved and ready to apply">
        <div class="full-sync-tile-head"><strong>Approved — ready to apply</strong>${pill("Approved (pending apply)", "ready")}</div>
        <p class="muted-copy full-sync-note">Click Apply approved items below to import these into Plekt, or Finish stage to skip unapplied items.</p>
        <ul class="full-sync-lines">${readyToApply.map((item) => `<li class="full-sync-approval-item"><div class="full-sync-approval-line">${serverIconHtml(item.connectionId, serverIdentity)}<span class="full-sync-approval-title">${esc(itemTitle(item))}</span><small class="muted-copy">${esc(item.connectionId ? serverLabel(item.connectionId) : item.provider)}</small></div></li>`).join("")}</ul>
      </section>`
    : "";
  const compactReview = reviewing && !toApprove && !waiting && !problemBoxes.length;
  return `<section class="full-sync-stage">
    ${stageHead(title || stageLabel(stage), compactReview ? "Pull in finished. Decide Server writes below before continuing to Push out." : STAGE_INTRO[stage], status)}
    ${!reviewing && rebuilt && preview ? `<p class="sync-preview-warning">Plekt or a server changed, so the earlier preview was rebuilt. Check this one before approving.</p>` : ""}
    ${run.error && run.stage === stage ? `<p class="message error" role="alert">${esc(run.error)}</p>` : ""}
    ${building ? buildingHtml(stage) : state ? `<p class="muted-copy full-sync-state">${esc(state)}</p>` : ""}
    ${preview && !compactReview ? previewMetricsHtml(stage, preview.summary, serverLabel, run, counts) : ""}
    ${preview && total && !compactReview ? progressBar(`${stageLabel(stage)} progress`, `${num(finished)} of ${num(total)} processed`, countsLine(counts, approved), percent) : ""}
    ${servers && stage !== "pull_in" ? `<ul class="full-sync-list full-sync-tile">${servers}</ul>` : ""}
    ${boxesHtml}
    ${approvedBoxHtml}
    ${nothingToWrite && pendingDecisions ? `<p class="message success full-sync-state" role="status"><b>No server changes to write.</b> Decide the matches below before you continue.</p>` : ""}
    ${nothingToWrite && !pendingDecisions ? `<p class="message success full-sync-state" role="status"><b>Nothing to write.</b> No watched items need to be added to Plekt.</p>` : ""}
    ${stage === "pull_in" ? reviewPanelHtml(run, review, { serverLabel, decisionsRunning, inline: true, serverIdentity, reviewSelected, orderChoices, leftItems, mergedIds, openShows: ctx.openShows }) : ""}
    ${awaiting ? actionsRow([
    toApprove && approveBoxes.length > 1 ? approveButton("approve-all", "button-primary", `Approve all: ${approveBoxes.map((box) => box.name).join(", ")}`, loadedApprovable, serverLabel) : "",
    toApprove && approveBoxes.length <= 1 && !boxesHtml ? approveButton("approve-all", "button-primary", approveLabel(loadedApprovable, toApprove, { all: true }), loadedApprovable, serverLabel) : "",
    waiting ? `<button type="button" class="button-primary" data-fs-action="apply" data-stage="${stage}">Apply approved items (${num(waiting)})</button>` : "",
  ]) : ""}
    ${preview ? `<div class="full-sync-disclosures">
      ${stage === "pull_in" ? "" : disclosure("Items", list?.total || 0, itemsBody, { open: filters.open, attrs: "data-fs-items" })}
      ${unresolvedBreakdownHtml(stage, preview.summary, { serverLabel, view: unresolvedView, list: unresolved, titles: ctx.titles, titleView: ctx.titleView })}
    </div>` : ""}
    ${actionsRow([
    !running && run.active && run.stage === stage && run.stageStatus !== "done" && (!preview || staleOnly) ? `<button type="button" class="button-primary" data-fs-action="stage" data-stage="${stage}">Build preview</button>` : "",
    !running && run.active && run.stage === stage && ["idle", "failed"].includes(run.stageStatus) && preview ? `<button type="button" class="button-ghost" data-fs-action="resume" data-stage="${stage}">Resume</button>` : "",
    nothingToWrite ? `<button type="button" class="button-primary" data-fs-action="finish-continue" data-next="${esc(nextStage || "")}" aria-label="${esc(nextLabel)}">${stage === "pull_in" ? `Continue to Push out${review?.pending ? ` (${num(review.pending)} stay pending)` : ""}` : "Continue"}</button>` : "",
    finishable && preview && !nothingToWrite ? `<button type="button" class="button-ghost" data-fs-action="finish" title="Anything not approved and applied is left unsent and counted as not approved">Finish stage</button>` : "",
    run.active && run.stage === stage && run.stageStatus === "done" && nextStage ? `<button type="button" class="button-primary" data-fs-action="stage" data-stage="${nextStage}">${nextStage === "summary" ? "Finish and show Summary" : esc(nextLabel)}</button>` : "",
  ])}
    ${finishable && preview && !nothingToWrite ? `<p class="muted-copy full-sync-note">Finish stage leaves anything not approved and applied unsent.</p>` : ""}
    ${extraActions}
  </section>`;
}

// The merged Pull in and Review step: the Pull in preview with its review decisions on the same screen.
// While the engine's review stage runs or has finished, the same screen carries Resume decisions and Continue to Push out.
export function pullInReviewPanelHtml(run, ctx) {
  const decided = run.actions?.review || {};
  const open = (decided.pending || 0) + (decided.in_flight || 0);
  const reviewing = Boolean(run.active) && run.stage === "review";
  const resume = reviewing && open && !ctx.decisionsRunning ? `<button type="button" class="button-ghost" data-fs-action="resume-decisions">Resume decisions</button>` : "";
  const pushOut = reviewing && ["awaiting_approval", "done"].includes(run.stageStatus) ? `<button type="button" class="button-primary" data-fs-action="${run.stageStatus === "done" ? "stage" : "review-summary"}" data-stage="push_out">Continue to Push out${ctx.review?.pending ? ` (${num(ctx.review.pending)} stay pending)` : ""}</button>` : "";
  const extra = (ctx.pushWritesHtml || "") + (reviewing && (resume || pushOut) ? actionsRow([resume, pushOut]) : "");
  // Couldn't match and the wrong-match counts come from the plan stored when Review started (run.summary.reviewPlan).
  const plan = run.summary?.reviewPlan;
  const breakdown = plan ? unresolvedBreakdownHtml("review", plan, { serverLabel: ctx.serverLabel, view: ctx.unresolvedView, list: ctx.unresolved, titles: ctx.titles, titleView: ctx.titleView }) : "";
  const wrongIds = wrongIdSectionHtml(plan?.wrongIdTitles, ctx.serverLabel, ctx.wrongIdsOpen === "review", 'data-fs-wrong-ids="review"');
  const planBlocks = `${breakdown}${wrongIds}`;
  const planHtml = plan && run.active && ["review", "push_out", "trackers"].includes(run.stage) && planBlocks.trim()
    ? `<section class="full-sync-tile" aria-label="Review checks"><div class="full-sync-disclosures">${planBlocks}</div></section>`
    : "";
  const lockedItems = mergeLockedInItems(run.lockedIn, ctx.list?.items);
  return decidedSummaryHtml(lockedItems, ctx.review, ctx.serverLabel) + previewPanelHtml("pull_in", { ...ctx, run, title: "Pull in and Review", extraActions: extra }) + planHtml;
}

// What this run has already decided: each locked-in match or merge, and Manual Watch review decisions. Shown above
// the decision list so decided titles are not read as open questions. Nothing here is a button.
export function decidedSummaryHtml(items = [], review = null, serverLabel = null) {
  const locked = (items || []).filter((item) => item.lockedIn);
  const decidedList = Array.isArray(review?.decidedItems) && review.decidedItems.length ? review.decidedItems : [];
  const reviewed = Number(review?.decisions?.succeeded || 0);
  if (!locked.length && !decidedList.length && !reviewed) return "";
  const lines = locked.map((item) => item.kind === "merge_identity"
    ? `<li><b>${esc(itemTitle(item))}</b>: merged in Plekt. Nothing was sent to servers.</li>`
    : `<li><b>${esc(itemTitle(item))}</b>: matched${item.matchedTo ? ` as ${esc(item.matchedTo)}` : ""} in Plekt. Plex gets the IDs at Push out.</li>`);
  if (decidedList.length) {
    for (const entry of decidedList) {
      const server = entry.connectionId && serverLabel ? serverLabel(entry.connectionId) : "the server";
      lines.push(`<li><b>${esc(itemTitle(entry))}</b>: ${entry.decision === "approve" ? "marked watched in Plekt" : `marked unwatched on ${esc(server)}`} in this run.</li>`);
    }
  } else if (reviewed) lines.push(`<li>${num(reviewed)} ${reviewed === 1 ? "title" : "titles"} decided in Manual Watch review in this run.</li>`);
  return `<section class="full-sync-tile full-sync-approval-box" aria-label="Decided in this run">
    <div class="full-sync-tile-head"><strong>Decided in this run</strong></div>
    <ul class="full-sync-lines">${lines.join("")}</ul>
  </section>`;
}

// ---- couldn't match (API: unresolved): one row per title, with its servers, a plain reason and the Tools repair ----
// The repairs live in Settings > Tools > Database repairs; data-settings-path is the app-wide deep link.
const repairLink = (fix) => (fix?.id ? `<button type="button" class="button-ghost button-small" data-settings-path="/settings/database-repairs#${esc(fix.id)}">Open ${esc(fix.label || "the repair")}</button>` : "");

export function titleRowsHtml(list, { serverLabel } = {}) {
  if (!list) return `<p class="muted-copy">Loading titles...</p>`;
  if (list.error) return `<p class="message error" role="alert">${esc(list.error)}</p>`;
  if (!list.items.length) return `<p class="muted-copy">No titles.</p>`;
  return `<ul class="full-sync-list">${list.items.map((item) => `<li class="full-sync-row">
      <span class="full-sync-row-title">${esc(itemTitle(item))} <small>${esc([item.reason, (item.servers || []).map((server) => serverLabel(server)).join(", ")].filter(Boolean).join(" · "))}</small>${item.hint ? ` <span class="muted-copy">${esc(item.hint)}</span>` : ""}</span>
      ${repairLink(item.fix)}
    </li>`).join("")}</ul>`;
}

// One read-only "Show items" row: a label, its complete count and a paged list (the actions route) that opens under it.
// The open list is the one `view` names (stage, group, status, reason, cause); only that row shows items.
function listRowHtml(stage, { label, count, note = "", group = "", status = "unresolved", reason = "", cause = "", kept = true }, { serverLabel, view, list }) {
  const showing = view?.stage === stage && (view.group || "") === group && (view.status || "unresolved") === status && (view.reason || "") === reason && (view.cause || "") === cause;
  // The not-on-server list keeps a capped number of titles per server; say so when it is cut (total = stored, count = complete).
  const cut = showing && status === "not_on_server" && list && !list.error && Number(list.count) > Number(list.total) && Number(list.total) > 0
    ? `<p class="muted-copy full-sync-cut-note">Showing the first ${num(list.total)} of ${num(list.count)} titles. The full count is in the summary.</p>` : "";
  const items = showing ? `<div class="full-sync-row-note">${cut}${itemRowsHtml(list, { serverLabel, showStatus: status === "unresolved" })}${pagerHtml(list, "unresolved")}</div>` : "";
  const button = kept ? `<button type="button" class="button-ghost button-small" data-fs-action="unresolved" data-stage="${stage}" data-group="${esc(group)}" data-status="${esc(status)}" data-reason="${esc(reason)}" data-cause="${esc(cause)}" aria-expanded="${showing}">${showing ? "Hide items" : "Show items"}</button>` : "";
  return `<li class="full-sync-row">
      <span class="full-sync-row-title">${esc(label)} <b class="full-sync-count">${num(count)}</b> <small>${esc(note)}</small></span>
      ${button}${items}
    </li>`;
}

// Plain words for why a tracker listed an ID mismatch (the cause code is stored with each item).
export const mismatchCauseLabel = (cause, tracker) => (cause === "tracker_review" ? `${TRACKER_NAMES[tracker] || tracker || "Tracker"} review list` : "Contradicts");
const MISMATCH_CAUSE_NOTE = {
  contradicts: (name) => `A shared ID matches on ${name}, but another ID disagrees. Fix the IDs on ${name} if needed.`,
  tracker_review: (name) => `${name}'s own review list holds these titles. Resolve them on ${name} if needed.`,
};

// A tracker's own ID mismatch, split by cause: grey, listable, with the note that it is fixed on the tracker.
function idMismatchHtml(stage, summary = {}, ctx) {
  const rows = Object.entries(summary.idMismatch || {}).filter(([, value]) => Number(value) > 0).flatMap(([tracker, value]) => {
    const name = TRACKER_NAMES[tracker] || tracker;
    const byCause = Object.entries(summary.idMismatchByCause?.[tracker] || {}).filter(([, count]) => Number(count) > 0);
    // Older previews have no cause split: one row, as before.
    if (!byCause.length) return [listRowHtml(stage, { label: `${name} ID mismatch`, count: value, note: `${name} uses different IDs for these titles; fix them on ${name} if needed.`, group: tracker, reason: "tracker_ambiguous" }, ctx)];
    return byCause.map(([cause, count]) => listRowHtml(stage, { label: `${name} ID mismatch: ${mismatchCauseLabel(cause, tracker)}`, count, note: (MISMATCH_CAUSE_NOTE[cause] || MISMATCH_CAUSE_NOTE.contradicts)(name), group: tracker, reason: "tracker_ambiguous", cause }, ctx));
  }).join("");
  return rows ? `<ul class="full-sync-list full-sync-tile">${rows}</ul>` : "";
}

// Titles a server does not have (push out) and the plays a tracker would be sent (trackers): counts with a paged list.
function notOnServerHtml(stage, summary = {}, ctx) {
  if (stage !== "push_out") return "";
  const kept = Number(summary.notOnServerStored) > 0 || Array.isArray(summary.notOnServer);
  const rows = (summary.servers || []).filter((server) => Number(server.unresolved?.missing_item) > 0).map((server) => listRowHtml(stage, {
    label: `${ctx.serverLabel(server.connectionId)} not on server`, count: server.unresolved.missing_item, group: server.connectionId, status: "not_on_server",
    note: kept ? "" : "Details weren't kept for this older run.", kept,
  }, ctx)).join("");
  // Its own disclosure row beside Couldn't match (same pattern as Items and the summary lists); it stays open while one of its lists is shown.
  const total = (summary.servers || []).reduce((sum, server) => sum + (Number(server.unresolved?.missing_item) || 0), 0);
  const open = ctx.view?.stage === stage && ctx.view?.status === "not_on_server";
  const body = `<small class="full-sync-note">Plekt has these watched; this server does not have the title. Nothing is written.</small><ul class="full-sync-list">${rows}</ul>`;
  return rows ? disclosure("Not on server", total, body, { open, attrs: 'data-fs-section="not-on-server"' }) : "";
}
function trackerWritesHtml(stage, summary = {}, ctx) {
  if (stage !== "trackers") return "";
  const rows = (summary.trackers || []).filter((tracker) => Number(tracker.missing) > 0).map((tracker) => listRowHtml(stage, {
    label: `${tracker.label || TRACKER_NAMES[tracker.provider] || tracker.provider} plays to add`, count: tracker.missing, group: tracker.connectionId, status: "tracker_writes",
    note: "Plays Plekt has that the tracker lacks, with the IDs used to add them.",
  }, ctx)).join("");
  return rows ? `<ul class="full-sync-list full-sync-tile">${rows}</ul>` : "";
}

// Titles whose conflict comes from a wrong ID on a server: one line each, never a Plekt repair.
export function wrongIdLine(entry, serverLabel) {
  return `Wrong ID on ${(entry.servers || []).map((server) => serverLabel(server)).join(", ") || "a server"}. Fix the match there.`;
}

export function wrongIdSectionHtml(wrongIdTitles = [], serverLabel, open = false, attrs = 'data-fs-wrong-ids="review"') {
  if (!wrongIdTitles?.length) return "";
  const rows = wrongIdTitles.map((entry) => `<li class="full-sync-row"><span class="full-sync-row-title">${esc(itemTitle(entry))} <small>${esc(wrongIdLine(entry, serverLabel))}</small></span></li>`).join("");
  const body = `<small class="full-sync-note">These titles have conflicting IDs on the server itself. Fix the match on that server.</small><ul class="full-sync-list">${rows}</ul>`;
  return disclosure("Wrong ID on a server", wrongIdTitles.length, body, { open, attrs, tone: "warning" });
}

export function unresolvedBreakdownHtml(stage, summary = {}, { serverLabel, view = null, list = null, titles = null, titleView = null, inSummary = false, wrongIdsOpen = false } = {}) {
  // Push out shows no Couldn't match or mismatch lists on its own live screen: they are Review's (pullInReviewPanelHtml), and Summary inspects them via inSummary.
  if (stage === "push_out" && !inSummary) return "";
  const split = unresolvedSplit(summary);
  const ctx = { serverLabel, view, list };
  // Wrong IDs are decided in Pull in and Review (Fix match rows) and inspected under Wrong ID on a server.
  // "Not on server" is ignored on purpose: Plekt is a watch history tracker, and a server is not expected to hold every title.
  const wrongIds = inSummary ? wrongIdSectionHtml(summary?.wrongIdTitles, serverLabel, wrongIdsOpen, `data-fs-wrong-ids="${esc(stage)}"`) : "";
  const mismatch = `${trackerWritesHtml(stage, summary, ctx)}${idMismatchHtml(stage, summary, ctx)}`;
  if (!split.couldntMatch) return `${mismatch}${wrongIds}`;
  // Already-done reasons are counts only (the chips); not on server, tracker plays and ID mismatches list above; couldn't match lists each title once.
  const open = titleView?.stage === stage;
  const shown = open && titles?.request?.stage === stage ? titles : null;
  const info = couldntMatchInfo(split.couldntMatch, summary, shown && !shown.error ? shown.total : null);
  const intro = info.detailsKept ? `Not written${stage === "trackers" ? " to a tracker" : ""}. Each title shows why, and the Tools repair that fixes it where there is one.` : `Not written${stage === "trackers" ? " to a tracker" : ""}.`;
  const listing = info.detailsKept
    ? `${info.truncated ? `<p class="muted-copy">Only the first ${num(shown.total)} titles are kept for listing.</p>` : ""}${titleRowsHtml(shown, { serverLabel })}${pagerHtml(shown, "titles")}`
    : `<p class="muted-copy">Details weren't kept for this older run.</p>`;
  const body = `<small class="full-sync-note">${intro}</small>
    ${open ? listing : ""}`;
  return `${disclosure("Couldn't match", split.couldntMatch, body, { open, attrs: `data-fs-titles="${stage}"` })}${wrongIds}${mismatch}`;
}

// ---- review ----
// Plain reason for one item that needs a decision, from its wizard review kind and reasons.
export function reviewReason(item, server) {
  const reasons = item.reasons || [];
  if (item.kind === "plekt_unwatch") return `Watched on ${server} but unwatched in Plekt`;
  if (item.kind === "server_watched") return `Watched on ${server}, no watch in Plekt`;
  if (reasons.some((reason) => ["episode_order_unplaceable", "alternate_episode_order"].includes(reason))) return `Episode order on ${server} doesn't match Plekt's`;
  if (reasons.includes("implausible_date")) return `Watched on ${server} with only a release-day or placeholder date`;
  if (item.kind === "undated_import") return `Watched on ${server} with no play date`;
  if (reasons.includes("ambiguous_same_title")) return `${server} has a different item with the same title`;
  return `The match between ${server} and Plekt isn't certain`;
}

// inline: the same decision list shown under Pull in, so people decide without leaving the stage.
// Server header for the decision lists: icon, app name, server name and address, so two servers of
// the same app can't be confused. Falls back to the plain label when the connection is unknown.
export function serverHeadHtml(connectionId, serverIdentity, serverLabel) {
  const id = serverIdentity?.(connectionId);
  if (!id) return `<strong>${esc(serverLabel(connectionId))}</strong>`;
  const icon = id.icon ? `<img class="full-sync-server-icon" src="${esc(id.icon)}" alt="" width="18" height="18">` : "";
  return `<span class="full-sync-server-id">${icon}<strong>${esc(id.app)}</strong><span class="muted-copy"> · ${esc(id.server)}${id.address ? ` · ${esc(id.address)}` : ""}</span></span>`;
}

// Review items picked for one server, as the numeric review ids sent to /review/decide.
// Keys are "connectionId|reviewId" (see data-fs-review-select).
export function selectedReviewIds(reviewSelected, connectionId) {
  const prefix = `${connectionId}|`;
  // Review ids are text (UUIDs): kept as strings, as the route compares them by String().
  return [...reviewSelected].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

// Plain-language copy for a decision button and its confirmation. `kind` is the scope:
// "server" (every pending item on that server), "show", "season" or "selected" (ticked rows).
export function reviewDecisionCopy(decision, { kind, name = "", count, server }) {
  const n = num(count);
  const one = Number(count) === 1;
  const scope = kind === "server" ? `all ${n}` : kind === "selected" ? `${n} selected` : `${n} from ${name}`;
  // "item": one row's own question ("Is this watched?"), so the button names no count.
  const lead = kind === "item" ? "" : ` ${scope}`;
  if (decision === "approve") {
    return {
      label: `Mark${lead} watched in Plekt`,
      confirm: "Mark watched in Plekt",
      title: `Mark ${n} ${one ? "item" : "items"} watched in Plekt?`,
      body: `Plekt will copy ${server}'s watched state for ${one ? "this item" : "these items"} into Plekt. ${server} is not changed.`,
      effect: `Copies ${server}'s watched state into Plekt. ${server} is not changed.`,
    };
  }
  return {
    label: `Mark${lead} unwatched on ${server}`,
    confirm: `Mark unwatched on ${server}`,
    title: `Mark ${n} ${one ? "item" : "items"} unwatched on ${server}?`,
    body: `${server} will show ${one ? "this item" : "these items"} as unwatched. Plekt is not changed.`,
    effect: `Marks them unwatched on ${server}. Plekt is not changed.`,
  };
}

// "Is this watched?" for one review (kind server_watched): Plekt's state, each server's state and the metadata problem,
// with the row's own three choices. Nothing is sent until a choice is confirmed; "Leave it" sends nothing.
const PLEKT_STATE = { none: "No watch in Plekt", unwatched: "Unwatched in Plekt", watched: "Watched in Plekt" };
const ID_NAMES = { imdb: "IMDb", tmdb: "TMDB", tvdb: "TVDB" };
export function watchQuestionLines(evidence = {}, serverLabel = (id) => id) {
  const lines = [`Plekt: ${PLEKT_STATE[evidence.plekt] || PLEKT_STATE.none}.`];
  for (const server of evidence.servers || []) lines.push(`${serverLabel(server.connectionId)}: ${server.state === "watched" ? "watched" : "unwatched"}${server.ids ? ` (${server.ids})` : ""}.`);
  for (const problem of evidence.problems || []) {
    if (problem.kind === "wrong_id") {
      const name = serverLabel(problem.connectionId);
      lines.push(`Metadata problem: ${name}'s copy also carries ${ID_NAMES[problem.namespace] || problem.namespace} ${problem.value}, which belongs to ${problem.ownerTitle}. Fix the match directly on ${name}.`);
    } else if (problem.kind === "wrong_match") lines.push(`Metadata problem: ${serverLabel(problem.connectionId)} matched this title to ${problem.serverIds}, not ${problem.expected}. Use Fix match in Pull in above.`);
  }
  return lines;
}
function watchQuestionHtml(item, { serverName, serverLabel, conn, decisionsRunning, left }) {
  const target = { kind: "item", count: 1, server: serverName };
  const approve = reviewDecisionCopy("approve", target);
  const reject = reviewDecisionCopy("reject", target);
  const attrs = `${conn} data-review-id="${esc(item.id)}" data-count="1" data-scope="item" data-server-name="${esc(serverName)}"${decisionsRunning ? " disabled" : ""}`;
  const buttons = left ? `<p class="muted-copy">Left pending in Manual Watch review. Nothing was changed.</p>` : `<span class="full-sync-decide">
      <button type="button" class="button-ghost button-small" data-fs-action="decide" data-decision="approve" title="${esc(approve.effect)}" ${attrs}>${esc(approve.label)}</button>
      <button type="button" class="button-danger button-small" data-fs-action="decide" data-decision="reject" title="${esc(reject.effect)}" ${attrs}>${esc(reject.label)}</button>
      <button type="button" class="button-ghost button-small" data-fs-action="review-leave" data-review-id="${esc(item.id)}"${decisionsRunning ? " disabled" : ""}>Leave it</button>
    </span>`;
  return `<div class="full-sync-tile full-sync-question" role="group" aria-label="${esc(item.evidence.question || "Is this watched?")}">
    <strong>${esc(item.evidence.question || "Is this watched?")}</strong>
    <ul class="full-sync-lines">${watchQuestionLines(item.evidence, serverLabel).map((line) => `<li>${esc(line)}</li>`).join("")}</ul>
    ${buttons}
  </div>`;
}

// The "Is this watched?" cards of the review list, keyed by their title link (evidence.link), so a match fix with the
// same link can show the card in its own box. The first review per link wins; each entry keeps its review id.
export function watchQuestionsByLink(review, { serverLabel, decisionsRunning = false, leftItems = new Set() }) {
  const map = new Map();
  for (const server of review?.servers || []) {
    const conn = `data-connection="${esc(server.connectionId)}"`;
    const serverName = serverLabel(server.connectionId);
    for (const show of server.shows || []) for (const season of show.seasons || []) for (const item of season.reviews || []) {
      const link = item.evidence?.link;
      if (!link || map.has(link)) continue;
      map.set(link, { id: String(item.id), html: watchQuestionHtml(item, { serverName, serverLabel, conn, decisionsRunning, left: leftItems.has(String(item.id)) }) });
    }
  }
  return map;
}

export function reviewPanelHtml(run, review, { serverLabel, decisionsRunning, inline = false, serverIdentity = null, reviewSelected = new Set(), orderChoices = new Map(), leftItems = new Set(), mergedIds = new Set(), openShows = new Set() }) {
  const servers = review?.servers || [];
  if (!servers.length) return "";
  const decided = run.actions?.review || {};
  const open = (decided.pending || 0) + (decided.in_flight || 0);
  // target: { kind, name, count, server } where server is the display name of the server being decided.
  const decision = (target, attrs) => {
    const approve = reviewDecisionCopy("approve", target);
    const reject = reviewDecisionCopy("reject", target);
    const meta = `data-count="${Number(target.count)}" data-scope="${target.kind}" data-scope-name="${esc(target.name || "")}" data-server-name="${esc(target.server)}"`;
    return `<span class="full-sync-decide">
      <button type="button" class="button-ghost button-small" data-fs-action="decide" data-decision="approve" title="${esc(approve.effect)}" ${attrs} ${meta}${decisionsRunning ? " disabled" : ""}>${esc(approve.label)}</button>
      <button type="button" class="button-danger button-small" data-fs-action="decide" data-decision="reject" title="${esc(reject.effect)}" ${attrs} ${meta}${decisionsRunning ? " disabled" : ""}>${esc(reject.label)}</button>
    </span>`;
  };
  const body = servers.map((server) => {
    const conn = `data-connection="${esc(server.connectionId)}"`;
    const serverName = serverLabel(server.connectionId);
    const shows = server.shows.map((show) => {
      const showAttrs = `${conn} data-show="${esc(show.showKey)}"`;
      const seasons = show.seasons.map((season) => {
        const items = season.reviews.slice(0, 50).map((item) => {
          const key = `${server.connectionId}|${item.id}`;
          const box = item.id != null ? `<input type="checkbox" class="full-sync-row-check" data-fs-review-select="${esc(key)}" aria-label="Select ${esc(itemTitle(item))}"${reviewSelected.has(key) ? " checked" : ""}${decisionsRunning ? " disabled" : ""}>` : "";
          // A question whose title has a match fix on screen is asked inside that fix's card instead.
          const folded = mergedIds.has(String(item.id));
          const question = item.evidence && !folded ? watchQuestionHtml(item, { serverName, serverLabel, conn, decisionsRunning, left: leftItems.has(String(item.id)) }) : "";
          const foldedNote = folded ? `<small class="muted-copy">Asked with its match fix above.</small>` : "";
          return `<li class="full-sync-row">${box}<span class="full-sync-row-title">${esc(itemTitle(item))} <small>${esc(reviewReason(item, serverLabel(server.connectionId)))}</small></span>${item.lastError ? `<small class="full-sync-row-note">${esc(item.lastError)}</small>` : ""}${question}${foldedNote}</li>`;
        }).join("");
        const more = season.reviews.length > 50 ? `<li class="muted-copy">and ${num(season.reviews.length - 50)} more</li>` : "";
        return `<div class="full-sync-season"><div class="full-sync-season-head"><strong>${season.season == null ? "Items" : `Season ${esc(season.season)}`}</strong> ${pill(num(season.reviews.length))}
          ${show.type === "episode" && season.season != null ? decision({ kind: "season", name: `Season ${season.season}`, count: season.reviews.length, server: serverName }, `${showAttrs} data-season="${esc(season.season)}"`) : ""}</div><ul class="full-sync-list">${items}${more}</ul></div>`;
      }).join("");
      const showKey = `${server.connectionId}|${show.showKey}`;
      return `<details class="full-sync-disclosure full-sync-show" data-fs-show="${esc(showKey)}"${openShows.has(showKey) ? " open" : ""}><summary><span>${esc(show.title)}</span>${pill(`${num(show.count)} pending`, "warning")}</summary>
        <div class="full-sync-disclosure-body"><div class="full-sync-season-head">${decision({ kind: "show", name: show.title, count: show.count, server: serverName }, showAttrs)}</div>${seasons}</div></details>`;
    }).join("");
    const picked = [...reviewSelected].filter((key) => key.startsWith(`${server.connectionId}|`)).length;
    const selectedTarget = { kind: "selected", count: picked, server: serverName };
    const selectedMeta = `data-count="${picked}" data-scope="selected" data-server-name="${esc(serverName)}"`;
    const pickedButtons = picked ? `<span class="full-sync-decide"><button type="button" class="button-ghost button-small" data-fs-action="decide-selected" data-decision="approve" title="${esc(reviewDecisionCopy("approve", selectedTarget).effect)}" ${conn} ${selectedMeta}${decisionsRunning ? " disabled" : ""}>${esc(reviewDecisionCopy("approve", selectedTarget).label)}</button><button type="button" class="button-danger button-small" data-fs-action="decide-selected" data-decision="reject" title="${esc(reviewDecisionCopy("reject", selectedTarget).effect)}" ${conn} ${selectedMeta}${decisionsRunning ? " disabled" : ""}>${esc(reviewDecisionCopy("reject", selectedTarget).label)}</button></span>` : "";
    const selectBar = picked ? `<div class="full-sync-select-bar"><span class="muted-copy">${num(picked)} selected</span>${pickedButtons}</div>` : "";
    return `<div class="full-sync-tile full-sync-review-server"><div class="full-sync-season-head">${serverHeadHtml(server.connectionId, serverIdentity, serverLabel)} ${pill(`${num(server.count)} Pending`, "warning")}${decision({ kind: "server", count: server.count, server: serverName }, conn)}</div>${selectBar}<div class="full-sync-disclosures">${shows}</div></div>`;
  }).join("");
  const pendingCount = servers.reduce((sum, server) => sum + server.count, 0);
  {
    return `<section class="full-sync-tile full-sync-review-box" aria-label="Items to decide">
    <div class="full-sync-tile-head"><strong>${pendingCount ? `Decide ${num(pendingCount)} ${pendingCount === 1 ? "item" : "items"}` : "Nothing to decide"}</strong>${pendingCount ? pill("Your decision", "warning") : ""}</div>
    ${episodeOrderPanelHtml(review?.episodeOrder || [], { serverLabel, choices: orderChoices, disabled: decisionsRunning })}
    <ul class="full-sync-lines">
      <li>Plekt and a server disagree on these items.</li>
      <li>Pick the rows you want to decide, or use a button for a whole server.</li>
      <li><b>Mark watched in Plekt</b>: copies the server's watched state into Plekt. Only Plekt changes.</li>
      <li><b>Mark unwatched on [server]</b>: marks the item unwatched on that server only. Plekt does not change.</li>
      <li>Rows you leave stay pending in Manual Watch review.</li>
    </ul>
    ${pendingCount && (review?.episodeOrder || []).length ? `<div class="full-sync-tile full-sync-recommend" role="note"><strong>Recommended</strong>
      <ul class="full-sync-lines">
        <li>Keep Plekt's order. Do not switch.</li>
        <li>Do not mark these rows yet. Plekt cannot place some of them, so the marks will probably fail.</li>
        <li>Leave them pending until the import problem is fixed.</li>
      </ul></div>` : ""}
    ${decisionsRunning || open ? chips([pill(`${num(open)} left`, "warning"), countPill(decided.succeeded, "done", "ready"), countPill(decided.failed, "failed", "error")]) : ""}
    ${open ? `<p class="muted-copy full-sync-note">${num(open)} ${open === 1 ? "decision is" : "decisions are"} queued and being applied in the background. Each row leaves this list when it has been applied.</p>` : ""}
    <div class="full-sync-tiles full-sync-tiles-stack">${body}</div>
  </section>`;
  }
}

// ---- summary ----
export function summaryPanelHtml(run, { lists, pendingReviews, serverLabel, unresolvedView, titleView = null, wrongIdsOpen = "", newerRun = null, cancelledRun = null }) {
  const actions = run.summary?.actions || run.actions || {};
  const notApplied = run.summary?.notApplied || {};
  const scan = run.summary?.scan || run.scan || {};
  const NOT_APPROVED_NOTE = "Ready to send, but you didn't approve them in this run. Start a new Full Sync to send them.";
  const listBlock = (key, title, tone, note = "") => {
    const list = lists[key];
    if (!list?.total) return "";
    const body = `${note ? `<small class="full-sync-note">${esc(note)}</small>` : ""}${itemRowsHtml(list, { serverLabel, showStatus: false, group: key.startsWith("not_applied:") })}${pagerHtml(list, key)}`;
    return disclosure(title, list.total, body, { attrs: `data-fs-summary-list="${key}"`, tone });
  };
  const reviewItems = run.summary?.notAppliedReview || {};
  const reviewDecided = Number(actions.review?.succeeded || 0);
  const stageCard = (stage) => {
    const counts = actions[stage] || {};
    const preview = (run.previews || []).filter((entry) => entry.stage === stage).slice(-1)[0];
    const notOnServerCount = preview ? unresolvedSplit(preview.summary).notOnServer : 0;
    const parts = [
      pill(`${num(counts.succeeded)} ${stage === "pull_in" ? "applied in Plekt" : "written"}`, counts.succeeded ? "ready" : "muted"),
      ...(stage === "pull_in" && reviewDecided ? [pill(`${num(reviewDecided)} review decided`, "ready")] : []),
      countPill(counts.failed, "failed", "error"),
      countPill(notApplied[stage], "not approved"),
      // Older runs left their automatic Review items unsent; they are Review items, not unapproved work.
      countPill(reviewItems[stage], "review items"),
      ...(stage === "pull_in" ? sentToReviewPills(run, preview?.summary || {}).slice(0, 1) : []),
      ...(preview ? unresolvedPills(preview.summary) : []),
    ];
    const blocks = [
      listBlock(`failed:${stage}`, "Failed", "error"),
      listBlock(`not_applied:${stage}`, "Not approved", "muted", NOT_APPROVED_NOTE),
      preview ? unresolvedBreakdownHtml(stage, preview.summary, { serverLabel, view: unresolvedView, list: lists.unresolved, titles: lists.titles, titleView, inSummary: true, wrongIdsOpen: wrongIdsOpen === stage }) : "",
    ].join("");
    const notOnServerNote = notOnServerCount ? `<small class="muted-copy full-sync-note">Not on server counts items Plekt tracks that are simply absent from a server — normal and not an error.</small>` : "";
    return `<div class="full-sync-tile full-sync-stage-card">
      <div class="full-sync-tile-head"><strong>${esc(stageLabel(stage))}</strong>${chips(parts)}</div>
      ${notOnServerNote}
      ${blocks.trim() ? `<div class="full-sync-disclosures">${blocks}</div>` : ""}
    </div>`;
  };
  const excluded = (scan.excluded || []).length;
  const when = run.stage === "completed" ? `Completed ${formatDateTime(run.finishedAt)}` : `This run was ${run.stage}`;
  // A cancelled newest run gets its own line with Discard it; the run shown here is never the one discarded.
  const note = newerRun && !cancelledRun ? `${when}. A newer run from ${formatDateTime(newerRun.createdAt)} was ${newerRun.stage}.` : `${when}.`;
  const cancelledLine = cancelledRun ? `<div class="full-sync-chips full-sync-cancelled"><small>A run started ${esc(formatDateTime(cancelledRun.createdAt))} was cancelled</small>
    <button type="button" class="button-ghost button-small" data-fs-action="discard-cancelled" data-run="${esc(cancelledRun.id)}">Discard it</button></div>` : "";
  const status = newerRun ? pill("View only") : run.stage === "completed" ? pill("Completed", "ready") : pill(stageLabel(run.stage));
  return `<section class="full-sync-stage">
    ${cancelledLine}
    ${stageHead(newerRun ? "Last completed run" : "Summary", note, status)}
    ${pendingReviews || excluded ? `<div class="full-sync-chips">${countPill(pendingReviews, "reviews still pending", "warning")}${countPill(excluded, "servers left out by the scan", "warning")}
      ${pendingReviews ? `<button type="button" class="button-ghost button-small" data-settings-path="/manual-watch-review">Open Manual Watch review</button>` : ""}</div>` : ""}
    <div class="full-sync-tiles full-sync-tiles-stack">${APPROVAL_STAGES.map(stageCard).join("")}</div>
    ${!run.active ? actionsRow([
    `<button type="button" class="button-danger" data-fs-action="discard">Discard this run's details</button>`,
    `<button type="button" class="button-primary" data-fs-action="new-run">Start a new Full Sync</button>`,
  ]) : ""}
  </section>`;
}
