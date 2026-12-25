import { buildAuthHeaders } from "./auth.js?v=2.7.1.1.1";
import { state } from "./state.js?v=2.7.1.1.1";
import { heldTitlesMarkup, leftOutChoiceMarkup, refreshHeldTitleLists } from "./initial-sync-left-out.js?v=2.7.1.1.1";
import { listConfiguredConnections } from "./server-disambiguation.js?v=2.7.1.1.1";
import { escapeAttribute, escapeHtml, isDemoMode } from "./utils.js?v=2.7.1.1.1";

// The first outward transfer is shown as one progress row per destination.
// Setup's Continue on Import & sync starts it in the background; it is
// followed on the Initial sync page (sidebar chip and hold lines link there).
// Settings → Sync tools keeps a short deep link to the same page.
const VISIBLE_STATUSES = new Set(["waiting", "planning", "running", "waiting_quota", "interrupted", "partial", "failed"]);
export const VISIBLE_INITIAL_SYNC_STATUSES = VISIBLE_STATUSES;
export const ACTIVE_INITIAL_SYNC_STATUSES = new Set(["waiting", "planning", "running", "waiting_quota"]);
const ACTIVE_STATUSES = ACTIVE_INITIAL_SYNC_STATUSES;
export const INITIAL_SYNC_RESULTS_PATH = "/initial-sync";

// While the first transfer is visible (running, held, interrupted, failed),
// scheduled sync stays on hold and the sidebar reads Sync - Hold. The server says so itself (holdsSync): it knows
// when every held title was answered.
export function initialSyncHoldsSync(data = summary) {
  if (typeof data?.holdsSync === "boolean") return data.holdsSync;
  // "Come back later": the media apps are done and syncing has resumed, so the sidebar no longer reads Sync - Hold.
  if (data?.deferred) return false;
  return VISIBLE_STATUSES.has(String(data?.status || "").toLowerCase());
}

function syncHoldingFlag(data = summary) {
  return Boolean(state.token) && !isDemoMode() && initialSyncHoldsSync(data);
}
const TITLE_HOLD_REASONS = new Set([
  "ambiguous_identity", "tracker_ambiguous", "no_verified_id",
  "no_watched_date", "implausible_watch_date", "plekt_no_longer_watched", "plekt_changed_since_preview",
]);
let summary = null;
let loadError = "";
let requestPromise = null;
let requestSerial = 0;
let listenersBound = false;
const renderedBodies = new WeakMap();

function node(selector) {
  return document.querySelector(selector);
}

function statusLabel(status) {
  const labels = {
    not_started: "Not started",
    skipped: "Nothing to send",
    queued: "Queued",
    waiting: "Waiting",
    planning: "Comparing",
    running: "Sending",
    waiting_quota: "Waiting for quota",
    interrupted: "Interrupted",
    partial: "Partially completed",
    failed: "Failed",
    completed: "Complete",
    cancelled: "Cancelled",
  };
  return labels[String(status || "").toLowerCase()] || "Status unavailable";
}

function badgeClass(status) {
  const value = String(status || "").toLowerCase();
  if (["failed", "cancelled"].includes(value)) return "badge badge-error";
  if (["completed", "skipped"].includes(value)) return "badge badge-success";
  if (["partial", "interrupted", "waiting_quota", "running", "planning"].includes(value)) return "badge badge-warning";
  return "badge";
}

// Settings Sync Tools uses status-pill for summary status; the pane CSS
// renders those as plain coloured text, not capsule pills.
function pageStatusClass(status) {
  const value = String(status || "").toLowerCase();
  if (["failed", "cancelled"].includes(value)) return "status-pill status-error";
  if (["completed", "skipped"].includes(value)) return "status-pill status-success";
  if (["partial", "interrupted", "waiting_quota", "running", "planning", "waiting"].includes(value)) {
    return "status-pill status-warning";
  }
  return "status-pill status-muted";
}

export function holdReasonCopy(reason = "", detail = "") {
  const value = String(reason || "").toLowerCase();
  const text = String(detail || "");
  if (["missing_item", "server_item_missing"].includes(value) || /not_on_server|not found on the server/i.test(text)) {
    return "not found on this destination";
  }
  if (["ambiguous_identity", "tracker_ambiguous", "no_verified_id"].includes(value)) return "need an ID check";
  if (["no_watched_date", "implausible_watch_date"].includes(value)) return "need a watch-date check";
  if (["plekt_no_longer_watched", "plekt_changed_since_preview"].includes(value)) return "changed in Plekt before they could be sent";
  if (value === "out_of_scope") return "outside the libraries in scope";
  if (value === "pending_write") return "waiting on an open write";
  if (["connection_unavailable", "connection_changed"].includes(value)) return "blocked by a connection change";
  if (value === "provider_limitation") return "unsupported by this destination";
  if (value === "check_failed") return "could not be checked on the server";
  if (value === "write_not_confirmed") return "not confirmed by the server";
  if (value === "newer_state_kept") return "the server has a newer change of its own";
  if (value === "no_library_scope") return "no libraries are in scope on this server";
  if (/quota|quota reset/i.test(text)) return "waiting on tracker quota";
  if (/recorded 0 plays|not in its watched history/i.test(text)) return "accepted but not recorded by the tracker";
  if (/numbering/i.test(text)) return "need an episode-number check";
  if (/did not accept|did not show this play|not confirmed by readback|batch item|could not confirm/i.test(text)) return "not confirmed by the tracker";
  if (/not in the .+ catalog|could not match this title/i.test(text)) return "not in the tracker catalog";
  return "held for review";
}

const NOT_IN_LIBRARY_REASONS = new Set(["missing_item", "server_item_missing"]);
const isNotInLibrary = (hold) => NOT_IN_LIBRARY_REASONS.has(String(hold?.reason || "").toLowerCase());
// Two servers can share a name and account, so holds belong to a destination key. Only a summary without keys falls
// back to the label.
const holdBelongsTo = (hold, destination) => (hold.destinationKey && destination.key
  ? hold.destinationKey === destination.key
  : (hold.destination || hold.provider) === (destination.label || destination.provider));

function count(value) {
  return Math.max(Number(value) || 0, 0).toLocaleString("en-GB");
}

function localDateTime(value) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
}

const ICON_PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo", "trakt", "simkl"]);

function destinationIcon(provider) {
  const icon = ICON_PROVIDERS.has(provider) ? `<img class="user-card-server-icon" src="/icons/${provider}.svg?v=2.7.1.1.1" alt="" />` : "";
  return `<span class="setup-import-icon" aria-hidden="true">${icon}</span>`;
}

export function destinationDetail(destination, status) {
  const added = Number(destination.confirmed) || 0;
  const already = destination.already == null ? "" : ` · ${count(destination.already)} already there`;
  switch (status) {
    case "waiting": return "Starts after the selected imports finish.";
    case "planning": return "Comparing with Plekt history.";
    case "running": return `${count(added)} added so far · ${count(destination.pending)} to send.`;
    case "waiting_quota": {
      const when = localDateTime(destination.nextRunAt || destination.pacing?.nextResetAt);
      return `${count(destination.pending)} to send. ${when ? `Resumes ${escapeHtml(when)}` : "Resumes automatically after the quota resets"}.`;
    }
    case "skipped": return destination.leftOut ? "Left out of the first sync." : "Nothing was missing.";
    case "cancelled": return "Sending was cancelled.";
  }
  if (status === "failed" && destination.error && !added) return escapeHtml(friendlyError(destination));
  // Plex always stamps its own date, and Emby, Jellyfin or Silo can refuse Plekt's.
  const ownDates = Number(destination.datesNotKept) || 0;
  const leftOutTitles = Number(destination.leftOutTitles) ? ` ${count(destination.leftOutTitles)} left out.` : "";
  const kept = Number(destination.keptPositions) || 0;
  const keptNote = kept ? ` ${count(kept)} not marked: you are part way through ${kept === 1 ? "it" : "them"} there, so the position was kept.` : "";
  return `${count(added)} added${already}.${leftOutTitles}${keptNote}${ownDates ? ` The server set its own watch date on ${count(ownDates)}.` : ""}`;
}

function friendlyError(destination) {
  const raw = String(destination.error || "").trim();
  if (/History or sync state changed|Initial sync stopped|Stopped early/i.test(raw)) return "Stopped early.";
  return raw;
}

// Titles a server's libraries do not have are information, not a problem.
function notInLibraryCount(destination, holds) {
  const fromHolds = holds.filter((hold) => holdBelongsTo(hold, destination) && isNotInLibrary(hold))
    .reduce((sum, hold) => sum + Math.max(Number(hold.count) || 0, 0), 0);
  return fromHolds || Math.max(Number(destination.notInLibrary) || 0, 0);
}

// One short line per destination + reason, never one per title.
function holdLines(destination, holds) {
  const merged = new Map();
  for (const hold of holds) {
    if (!holdBelongsTo(hold, destination) || isNotInLibrary(hold)) continue;
    const amount = Math.max(Number(hold.count) || 0, 0);
    if (!amount) continue;
    const copy = holdReasonCopy(hold.reason, hold.detail);
    const existing = merged.get(copy);
    if (existing) existing.count += amount;
    else merged.set(copy, { ...hold, copy, count: amount });
  }
  return [...merged.values()]
    .map((hold) => `<p class="setup-transfer-note">${count(hold.count)} held · ${escapeHtml(hold.copy)}.</p>`)
    .join("");
}

function mergedHolds(destination, holds = []) {
  const merged = new Map();
  for (const hold of holds) {
    if (!holdBelongsTo(hold, destination) || isNotInLibrary(hold)) continue;
    const amount = Math.max(Number(hold.count) || 0, 0);
    if (!amount) continue;
    const copy = holdReasonCopy(hold.reason, hold.detail);
    const existing = merged.get(copy);
    if (existing) {
      existing.count += amount;
      existing.reasons.add(String(hold.reason || "").toLowerCase());
      continue;
    }
    merged.set(copy, {
      ...hold,
      copy,
      count: amount,
      reasons: new Set([String(hold.reason || "").toLowerCase()]),
    });
  }
  return [...merged.values()];
}

function titleSamplesFor(destination, items = [], hold = null) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (!holdBelongsTo(item, destination)) return false;
    const reason = String(item.reason || "").toLowerCase();
    if (!TITLE_HOLD_REASONS.has(reason)) return false;
    if (hold && !(hold.reasons.has(reason) || holdReasonCopy(item.reason, item.detail) === hold.copy)) return false;
    // The same title can be held twice (two copies in Plekt); list it once.
    const key = titleSampleLabel(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function titleSampleLabel(item = {}) {
  const title = String(item.title || item.showTitle || "Untitled").trim() || "Untitled";
  // Some titles already carry their episode code ("Show - S01E01"); do not add it twice.
  if (item.season != null && item.episode != null && !/\bS\d+E\d+\b/i.test(title)) return `${title} · S${item.season}E${item.episode}`;
  return title;
}

export function transferDestinationKey(destination = {}) {
  return String(destination.key || (destination.connectionId ? `server:${destination.connectionId}` : destination.provider) || "");
}

const resending = new Set();

function resendActionMarkup(destination, { busy = false } = {}) {
  const key = transferDestinationKey(destination);
  const status = busy ? "planning" : String(destination?.status || "").toLowerCase();
  const interrupted = Math.max(Number(destination?.interrupted) || 0, 0);
  const held = Math.max(Number(destination?.held) || 0, 0) + Math.max(Number(destination?.leftOutTitles) || 0, 0);
  // A connection that changed is confirmed or left out on the Initial sync page; Recheck would be refused.
  const canResend = key && !destination?.change && !ACTIVE_STATUSES.has(status)
    && (interrupted || held > 0 || ["failed", "interrupted", "partial"].includes(status));
  if (!canResend) return "";
  const waiting = resending.size > 0 || ACTIVE_STATUSES.has(String(summary?.status || "").toLowerCase());
  const label = interrupted ? "Continue sending" : held > 0 ? "Retry held" : "Recheck";
  return `<button type="button" class="button-ghost sync-action-btn sync-tool-button" data-initial-sync-resend="${escapeAttribute(key)}"${waiting ? ' disabled title="Available when the current send finishes."' : ""}>${busy ? "Rechecking..." : label}</button>`;
}

// The "Sent" line for one destination. Setup puts it inside the matching import
// row; the Initial sync page shows the richer card via initialSyncPageMarkup.
export function transferLineMarkup(destination, holds = [], { links = true } = {}) {
  const key = transferDestinationKey(destination);
  const busy = resending.has(key);
  const status = busy ? "planning" : String(destination?.status || "").toLowerCase();
  const interrupted = Math.max(Number(destination?.interrupted) || 0, 0);
  // Setup (no links) keeps each destination to one line: holds are a single
  // count, since nothing about them can be fixed from that step.
  const compact = !links;
  const notSent = interrupted && !busy && !compact ? `<p class="setup-transfer-note">${count(interrupted)} not sent yet.</p>` : "";
  const missing = notInLibraryCount(destination, holds);
  const held = compact && !busy ? Math.max(Number(destination?.held) || 0, 0) : 0;
  // Same line as the counts: information, not a problem, and no extra height.
  const detail = busy ? "Rechecking and sending missing watches." : destinationDetail(destination, status);
  const extras = [
    destination?.change && !busy ? "changed since the first sync started, see the Initial sync page" : "",
    missing ? `${count(missing)} not in this server's libraries` : "",
    held ? `${count(held)} held` : "",
    compact && interrupted && !busy ? `${count(interrupted)} not sent yet` : "",
  ].filter(Boolean);
  const detailText = extras.length ? `${detail.replace(/\.$/, "")} · ${extras.join(" · ")}.` : detail;
  const action = resendActionMarkup(destination, { busy });
  return `<div class="setup-transfer-line" data-initial-sync-destination="${escapeAttribute(key)}" data-status="${escapeAttribute(status)}">
        <div class="setup-import-result-head"><span class="setup-transfer-line-label">Sent</span><span class="${badgeClass(status)}">${escapeHtml(statusLabel(status))}</span><span class="muted-copy">${detailText}</span>${compact ? action : ""}</div>
        ${compact ? "" : `${notSent}${holdLines(destination, holds)}${action ? `<div class="setup-transfer-actions">${action}</div>` : ""}`}
      </div>`;
}

// Redraw only the Sent lines already on the page. Returns false when the page
// shows a different set of destinations, so the caller redraws everything.
export function patchTransferLines(root, data = summary, { links = false } = {}) {
  const lines = [...(root?.querySelectorAll?.("[data-initial-sync-destination]") || [])];
  const destinations = Array.isArray(data?.destinations) ? data.destinations : [];
  if (!lines.length || lines.length !== destinations.length) return false;
  const byKey = new Map(destinations.map((destination) => [transferDestinationKey(destination), destination]));
  if (lines.some((line) => !byKey.has(line.dataset.initialSyncDestination))) return false;
  const holds = Array.isArray(data?.holds) ? data.holds : [];
  for (const line of lines) line.outerHTML = transferLineMarkup(byKey.get(line.dataset.initialSyncDestination), holds, { links });
  return true;
}

export function transferRowMarkup(destination, holds = [], options = {}) {
  const label = destination?.label || destination?.provider || "Destination";
  const tracker = ["trakt", "simkl"].includes(destination?.provider);
  return `<div class="setup-import-row setup-transfer-row" data-transfer-row="${escapeAttribute(transferDestinationKey(destination))}">
      ${destinationIcon(destination?.provider)}
      <div class="setup-import-source"><b>${escapeHtml(label)}</b><span>${tracker ? "Watch tracker" : "Media server"}</span></div>
      <div class="setup-import-result">${transferLineMarkup(destination, holds, options)}</div>
    </div>`;
}

// Servers match by connection, trackers by provider. A legacy job keyed by
// provider still matches that provider's first server row.
export function findTransferDestination(data, { provider = "", connectionId = "" } = {}) {
  const destinations = Array.isArray(data?.destinations) ? data.destinations : [];
  if (["trakt", "simkl"].includes(provider)) return destinations.find((entry) => entry.provider === provider) || null;
  if (connectionId) {
    const exact = destinations.find((entry) => entry.connectionId === connectionId);
    if (exact) return exact;
  }
  return destinations.find((entry) => entry.provider === provider && !entry.connectionId) || null;
}

// `links: false` keeps Setup on its step: no jumps into History or Settings
// from the middle of the wizard.
export function initialTransferRowsMarkup(data = summary, { links = true } = {}) {
  const destinations = Array.isArray(data?.destinations) ? data.destinations : [];
  const holds = Array.isArray(data?.holds) ? data.holds : [];
  if (!destinations.length) {
    return `<p class="muted-copy">${data?.status === "waiting" ? "Waiting for the selected imports to finish." : "No destinations were selected for the first transfer."}</p>`;
  }
  return `<div class="setup-import-list setup-transfer-list">${destinations.map((destination) => transferRowMarkup(destination, holds, { links })).join("")}</div>`;
}

export function initialSyncResultsMarkup(data = summary, error = loadError) {
  const status = String(data?.status || "").toLowerCase();
  const held = Math.max(Number(data?.held) || 0, 0);
  const interrupted = Math.max(Number(data?.interrupted) || 0, 0);
  const lead = error
    ? error
    : ACTIVE_STATUSES.has(status)
      ? "The first transfer is still running. Scheduled sync stays on hold until it finishes."
      : held || interrupted
        ? "Held watches are grouped by destination and reason. Nothing was overwritten, and you do not need to check every title. Scheduled sync stays on hold until this is resolved."
        : "The first transfer finished. New activity follows each server's sync role.";
  return `<p class="muted-copy setup-transfer-lead"${error ? ' role="alert"' : ""}>${escapeHtml(lead)}</p>${initialTransferRowsMarkup(data)}`;
}

const ACCORDION_CHEVRON = `<svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>`;

// One plain next step per hold reason, keyed by holdReasonCopy().
const HOLD_HINTS = {
  "not confirmed by the tracker": "The tracker did not show these plays after they were sent. Retrying once is fine; if they stay, check the show on the tracker, since episode numbering often differs.",
  "need an ID check": "Plekt could not tell which show or film these watches belong to, so it sent nothing. Use Fix match on a title to pick the right one. This destination is rechecked as soon as you save.",
  "waiting on an open write": "A write to this destination is still in progress. Wait for it, then retry.",
  "need a watch-date check": "The watch date is missing or looks like a placeholder, so it was not sent. Use Fix watch date to set the real day. This destination is rechecked as soon as you save.",
  "not in the tracker catalog": "The tracker has no entry under these numbers, often double-length episodes or specials that it numbers differently. Nothing to retry; check the show on the tracker.",
  "waiting on tracker quota": "The tracker's request limit was reached. Use Retry held after the limit resets.",
  "accepted but not recorded by the tracker": "The tracker said yes but did not add these plays, so they are not on it yet. Check them on the tracker; retrying rarely changes this.",
  "need an episode-number check": "The tracker numbers these episodes differently (often specials or season 0). Check them on the tracker and add by hand if needed.",
  "unsupported by this destination": "This destination cannot receive watches. Check its sync role in Media Servers.",
  "blocked by a connection change": "The connection changed during the transfer. Test it in Media Servers, then retry.",
};

// Holds a person can settle on this page: pick the right show or film, or set a real date.
const MATCH_FIX_REASONS = new Set(["ambiguous_identity", "tracker_ambiguous", "no_verified_id"]);
const DATE_FIX_REASONS = new Set(["no_watched_date", "implausible_watch_date"]);

// Plekt's episode titles often carry "- S01E02"; the show name is what Fix match searches for.
function sampleShowName(item = {}) {
  const base = String(item.showTitle || item.title || "").trim();
  return base.replace(/\s+(?:-\s+)?S\d{1,3}E\d{1,3}.*$/i, "").trim() || base;
}

function sampleQuery(item = {}) {
  const episode = item.season != null && item.episode != null;
  return { title: sampleShowName(item), season: episode ? Number(item.season) : null, episode: episode ? Number(item.episode) : null, type: episode ? "episode" : "movie" };
}

export function initialSyncMatchKey(query = {}) {
  return [query.type === "movie" ? "movie" : "episode", String(query.title || "").trim().toLowerCase(), query.season ?? "", query.episode ?? ""].join("|");
}

// What Plekt holds under each held title, loaded from the server in the background.
const matchCache = new Map();
const matchPending = new Set();

// Kept for this tab only, so a refresh does not blank the notes and pending fixes while they reload.
const STORE_MATCHES = "plekt:initial-sync-matches";
const STORE_FIXES = "plekt:initial-sync-fixes";
const MATCH_TTL_MS = 15 * 60 * 1000;
const FIX_TTL_MS = 60 * 60 * 1000;
function tabStore() {
  try { return typeof sessionStorage !== "undefined" ? sessionStorage : null; } catch { return null; }
}
function readTabStore(key, ttl) {
  const store = tabStore();
  if (!store) return null;
  try {
    const value = JSON.parse(store.getItem(key) || "null");
    return value && Date.now() - Number(value.at) < ttl && Array.isArray(value.data) ? value.data : null;
  } catch { return null; }
}
function writeTabStore(key, data) {
  const store = tabStore();
  if (!store) return;
  try {
    if (data && data.length) store.setItem(key, JSON.stringify({ at: Date.now(), data }));
    else store.removeItem(key);
  } catch { /* storage full or blocked: the in-memory copy still works */ }
}
for (const [key, candidates] of readTabStore(STORE_MATCHES, MATCH_TTL_MS) || []) {
  if (Array.isArray(candidates)) matchCache.set(key, candidates);
}

export function clearInitialSyncMatches() {
  matchCache.clear();
  writeTabStore(STORE_MATCHES, null);
}

export async function loadInitialSyncMatches(queries = []) {
  const wanted = [];
  const seen = new Set();
  for (const query of queries) {
    const key = initialSyncMatchKey(query);
    if (!query.title || seen.has(key) || matchCache.has(key) || matchPending.has(key)) continue;
    seen.add(key);
    wanted.push(query);
  }
  if (!wanted.length || !state.token || isDemoMode()) return [];
  const loaded = [];
  for (let start = 0; start < wanted.length; start += 60) {
    const batch = wanted.slice(start, start + 60);
    batch.forEach((query) => matchPending.add(initialSyncMatchKey(query)));
    try {
      const response = await fetch("/api/setup/initial-sync/matches", {
        method: "POST",
        headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
        body: JSON.stringify({ items: batch }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(body.matches)) throw new Error(body.error || `Could not look up these titles (${response.status}).`);
      body.matches.forEach((match, index) => {
        matchCache.set(initialSyncMatchKey(batch[index]), Array.isArray(match.candidates) ? match.candidates : []);
        loaded.push(batch[index]);
      });
      writeTabStore(STORE_MATCHES, [...matchCache]);
    } catch {
      // The buttons still work: they look the title up when pressed.
    } finally {
      batch.forEach((query) => matchPending.delete(initialSyncMatchKey(query)));
    }
  }
  return loaded;
}

// Every held title on the page that offers an in-page fix, for the background lookup.
export function initialSyncFixQueries(data = summary) {
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.filter((item) => MATCH_FIX_REASONS.has(String(item.reason || "").toLowerCase()) || DATE_FIX_REASONS.has(String(item.reason || "").toLowerCase()))
    .map(sampleQuery);
}

function shortDate(value) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
}

function candidateIdLabel(candidate = {}) {
  const ids = candidate.ids || {};
  if (ids.tvdb) return `TVDB ${ids.tvdb}`;
  if (ids.tmdb) return `TMDB ${ids.tmdb}`;
  if (ids.imdb) return `IMDb ${ids.imdb}`;
  return "no ID";
}

// What a person can tell two same-named shows or films apart by: when they were watched and how much. No ids.
function candidateSummary(candidate = {}) {
  const first = shortDate(candidate.firstWatchedAt);
  const count = Number(candidate.watchedEpisodes) || 0;
  return [first ? `first watched ${first}` : "watched", count ? `${count} episode${count === 1 ? "" : "s"} in Plekt` : ""].filter(Boolean).join(", ");
}

function candidateDescription(candidate = {}, { episodes = true } = {}) {
  const first = shortDate(candidate.firstWatchedAt);
  const count = Number(candidate.watchedEpisodes) || 0;
  return [candidateIdLabel(candidate), first ? `first watched ${first}` : "", episodes && count ? `${count} episode${count === 1 ? "" : "s"} in Plekt` : ""].filter(Boolean).join(", ");
}

// Rows the person has just fixed stay in the list and show their progress, so they can keep working down it
// while the destination is rechecked in the background. State: "saved" (waiting), "syncing" or "done" (kept, with Rematch).
const fixedRows = new Map();
// A refresh forgets the running recheck but not the saved fixes: they come back as "saved" and are rechecked again.
for (const [key, entry] of readTabStore(STORE_FIXES, FIX_TTL_MS) || []) {
  if (key && entry?.destination) fixedRows.set(key, { destination: entry.destination, state: entry.state === "done" ? "done" : "saved", what: entry.what || "match" });
}
function persistFixes() {
  // A save still in flight is not stored: the work finishes on the server whatever the page does.
  writeTabStore(STORE_FIXES, [...fixedRows].filter(([, entry]) => entry.state !== "saving").map(([key, entry]) => [key, { destination: entry.destination, state: entry.state === "done" ? "done" : "saved", what: entry.what || "match" }]));
}

// Destinations that still owe a recheck for fixes saved earlier (this page load or before a refresh).
export function pendingFixDestinations() {
  return [...new Set([...fixedRows.values()].filter((entry) => entry.state === "saved" || entry.state === "syncing").map((entry) => entry.destination).filter(Boolean))];
}

// A button was pressed and its dialog is still on the way (a lookup, or a busy server): the row says so at once
// instead of looking frozen. It survives the page redraws that replace the button.
const openingRows = new Set();
export function markInitialSyncOpening(rowKey, on) {
  if (!rowKey) return;
  if (on) openingRows.add(rowKey); else openingRows.delete(rowKey);
  announce();
}

// The person confirmed: the row shows the work as running while it happens in the background.
export function beginInitialSyncSave(rowKey, destination, what = "match") {
  if (rowKey) fixedRows.set(rowKey, { destination, state: "saving", what });
  announce();
}

// The background work failed: the row goes back to normal so it can be tried again.
export function failInitialSyncSave(rowKey) {
  if (rowKey && fixedRows.get(rowKey)?.state === "saving") fixedRows.delete(rowKey);
  announce();
}

export function markInitialSyncFix(rowKey, destination, what = "match") {
  if (rowKey) fixedRows.set(rowKey, { destination, state: "saved", what });
  persistFixes();
  announce();
}

// A saved fix changes Plekt's own history, so every destination holding the same title is affected, not only
// the one the button was pressed on. A match fix covers the whole show (it rewrites every episode); a date fix
// covers that one episode. Marks those rows as saved and returns every destination key to recheck.
export function markInitialSyncFixEverywhere(query = {}, kind = "match", destination = "", data = summary, what = "match") {
  const targets = new Set(destination ? [destination] : []);
  const wantedReasons = kind === "date" ? DATE_FIX_REASONS : MATCH_FIX_REASONS;
  const title = String(query.title || "").trim().toLowerCase();
  const destinations = Array.isArray(data?.destinations) ? data.destinations : [];
  for (const item of Array.isArray(data?.items) ? data.items : []) {
    if (!wantedReasons.has(String(item.reason || "").toLowerCase())) continue;
    const itemQuery = sampleQuery(item);
    if (itemQuery.type !== (query.type === "movie" ? "movie" : "episode")) continue;
    if (itemQuery.title.trim().toLowerCase() !== title) continue;
    if (kind === "date" && (itemQuery.season !== (query.season ?? null) || itemQuery.episode !== (query.episode ?? null))) continue;
    const owner = destinations.find((entry) => holdBelongsTo(item, entry));
    if (!owner) continue;
    const key = transferDestinationKey(owner);
    targets.add(key);
    fixedRows.set(`${key}|${initialSyncMatchKey(itemQuery)}`, { destination: key, state: "saved", what });
  }
  persistFixes();
  announce();
  return [...targets];
}

export function startInitialSyncFixes(destination) {
  for (const entry of fixedRows.values()) if (entry.destination === destination && entry.state === "saved") entry.state = "syncing";
  announce();
}

export function finishInitialSyncFixes(destination) {
  // A saved row keeps saying so (in green, with Rematch) so a fix never looks like nothing happened.
  for (const entry of fixedRows.values()) if (entry.destination === destination && entry.state === "syncing") entry.state = "done";
  persistFixes();
  announce();
}

// What Plekt itself holds for one candidate show, so the Fix match dialog can show it beside the poster.
function candidateDetailLines(candidate = {}, heldLabel = "") {
  const lines = [];
  const count = Number(candidate.watchedEpisodes) || 0;
  if (count) lines.push(`Watched in Plekt: ${count} episode${count === 1 ? "" : "s"}${candidate.episodeRanges ? ` (${candidate.episodeRanges})` : ""}`);
  const held = shortDate(candidate.firstWatchedAt);
  if (heldLabel) lines.push(`This held watch: ${heldLabel}${held ? `, watched ${held}` : ""}`);
  const from = shortDate(candidate.showFirstWatchedAt);
  const to = shortDate(candidate.showLastWatchedAt);
  if (from) lines.push(to && to !== from ? `All watches between ${from} and ${to}` : `All watches on ${from}`);
  const sources = (candidate.showSources || candidate.sources || []).map((source) => String(source).replace(/_/g, " "));
  if (sources.length) lines.push(`Added by ${sources.join(", ")}`);
  return lines;
}

// "Mark unwatched" removes the watches of the titles listed in one row from Plekt and marks them unwatched on
// every server and tracker, after a confirmation that lists what will happen. The server finds the rows by title.
function unwatchButton({ query, items, destination, rowKey = "" }) {
  const listed = items.map((item) => ({ title: sampleQuery(item).title, type: query.type, season: sampleQuery(item).season, episode: sampleQuery(item).episode }));
  const attrs = [
    "data-initial-sync-unwatch",
    `data-destination="${escapeAttribute(destination)}"`,
    `data-title="${escapeAttribute(query.title)}"`,
    `data-type="${escapeAttribute(query.type)}"`,
    `data-items="${escapeAttribute(JSON.stringify(listed))}"`,
    rowKey ? `data-row-key="${escapeAttribute(rowKey)}"` : "",
  ].filter(Boolean).join(" ");
  return `<button type="button" class="button-ghost button-small sync-tool-button" ${attrs}>Mark unwatched</button>`;
}

function fixButton({ kind, query, destination, label, rowId = "", watchedAt = "", tvdbIds = "", rowKey = "", details = null, neverRows = null }) {
  const attrs = [
    `data-initial-sync-fix="${kind}"`,
    `data-destination="${escapeAttribute(destination)}"`,
    `data-title="${escapeAttribute(query.title)}"`,
    `data-type="${escapeAttribute(query.type)}"`,
    query.season != null ? `data-season="${escapeAttribute(query.season)}"` : "",
    query.episode != null ? `data-episode="${escapeAttribute(query.episode)}"` : "",
    rowId ? `data-row-id="${escapeAttribute(rowId)}"` : "",
    watchedAt ? `data-watched-at="${escapeAttribute(watchedAt)}"` : "",
    tvdbIds ? `data-candidate-tvdb="${escapeAttribute(tvdbIds)}"` : "",
    rowKey ? `data-row-key="${escapeAttribute(rowKey)}"` : "",
    details ? `data-candidate-details="${escapeAttribute(JSON.stringify(details))}"` : "",
    neverRows ? `data-candidate-rows="${escapeAttribute(JSON.stringify(neverRows))}"` : "",
  ].filter(Boolean).join(" ");
  return `<button type="button" class="button-ghost button-small sync-tool-button" ${attrs}>${escapeHtml(label)}</button>`;
}

// One list row per held title. Episodes of a show that Plekt holds twice under one name are listed together,
// since they share the same two candidate shows.
function sampleRowsMarkup(destination, hold, samples) {
  const destinationKey = transferDestinationKey(destination);
  const rows = [];
  const grouped = new Map();
  for (const item of samples) {
    const reason = String(item.reason || "").toLowerCase();
    const query = sampleQuery(item);
    const candidates = matchCache.get(initialSyncMatchKey(query));
    const kind = DATE_FIX_REASONS.has(reason) ? "date" : MATCH_FIX_REASONS.has(reason) ? "match" : "";
    // Every episode of one show that needs the same match fix is one row; a date fix is per episode.
    const sameShow = kind === "match" && query.type === "episode";
    if (!sameShow) { rows.push({ items: [item], query, candidates, kind }); continue; }
    const key = `${query.title.toLowerCase()}|${(candidates || []).map((candidate) => candidateIdLabel(candidate)).join(",")}`;
    const existing = grouped.get(key);
    if (existing) { existing.items.push(item); continue; }
    const row = { items: [item], query, candidates, kind };
    grouped.set(key, row);
    rows.push(row);
  }
  return rows.map(({ items, query, candidates, kind }) => {
    const label = items.length > 1
      ? `${query.title} · ${items.slice().sort((a, b) => (a.season - b.season) || (a.episode - b.episode)).map((item) => `S${item.season}E${item.episode}`).join(", ")}`
      : titleSampleLabel(items[0]);
    let note = "";
    let actions = "";
    const rowKey = `${destinationKey}|${initialSyncMatchKey(query)}`;
    const loaded = Array.isArray(candidates);
    // Two different shows Plekt knows by full ids of their own are not a mistake in Plekt, so there is nothing
    // for Fix match to correct. The row says what the tracker has and what Plekt has instead.
    const twinShows = kind === "match" && loaded && candidates.length > 1 && query.type === "episode"
      && candidates.every((candidate) => candidate.ids?.tvdb || candidate.ids?.tmdb || candidate.ids?.imdb);
    if (twinShows) {
      const recorded = items.find((item) => Array.isArray(item.conflicts) && item.conflicts.length)?.conflicts || [];
      const conflicts = recorded.filter((entry) => entry.tracker);
      const reviewed = recorded.filter((entry) => !entry.tracker);
      const trackerName = destination?.provider ? destination.provider.charAt(0).toUpperCase() + destination.provider.slice(1) : "The tracker";
      const idText = (list, side) => list.map((entry) => `${String(entry.namespace).toUpperCase()} ${entry[side]}`).join(", ");
      const heldList = items.length > 1 ? items.slice().sort((a, b) => (a.season - b.season) || (a.episode - b.episode)).map((item) => `S${item.season}E${item.episode}`).join(", ") : titleSampleLabel(items[0]).replace(/^.*? · /, "");
      note = `Plekt keeps ${candidates.length === 2 ? "two" : candidates.length} separate shows called ${query.title}: ${candidates.map((candidate) => candidateSummary(candidate)).join("; and ")}. ${!conflicts.length && reviewed.length
        ? `${trackerName} has ${idText(reviewed, "plekt")} on its own review list, so nothing was sent.`
        : conflicts.length
        ? `${trackerName} already lists ${items.length > 1 ? "these episodes" : "this episode"} under ${idText(conflicts, "tracker")}, which does not match Plekt's ${idText(conflicts, "plekt")}, so nothing was sent.`
        : ""}`.trim();
      // One button, as for any other pair of shows: the dialog lists them first, and each "In Plekt" card there
      // can be marked Never watched. Nothing here shows ids; the dialog shows the posters and years.
      actions = fixButton({ kind, query, destination: destinationKey, rowId: candidates[0].rowId, label: "Fix match", rowKey, details: Object.fromEntries(candidates.filter((candidate) => candidate.ids?.tvdb).map((candidate) => [candidate.ids.tvdb, candidateDetailLines(candidate, heldList)])), neverRows: Object.fromEntries(candidates.filter((candidate) => candidate.ids?.tvdb && candidate.rowId).map((candidate) => [candidate.ids.tvdb, candidate.rowId])), tvdbIds: candidates.map((candidate) => candidate.ids?.tvdb).filter(Boolean).join(",") });
    } else if (kind === "match" && loaded && candidates.length > 1) {
      const names = candidates.map((candidate) => candidateSummary(candidate)).join("; or ");
      note = `Plekt holds ${candidates.length === 2 ? "two" : candidates.length} different ${query.type === "movie" ? "films" : "shows"} called ${query.title}: ${names}.`;
      // One button: the dialog lists these shows first so the right one is a single click.
      actions = fixButton({ kind, query, destination: destinationKey, rowId: candidates[0].rowId, label: "Fix match", rowKey, details: Object.fromEntries(candidates.filter((candidate) => candidate.ids?.tvdb).map((candidate) => [candidate.ids.tvdb, candidateDetailLines(candidate, items.length > 1 ? items.slice().sort((a, b) => (a.season - b.season) || (a.episode - b.episode)).map((item) => `S${item.season}E${item.episode}`).join(", ") : titleSampleLabel(items[0]).replace(/^.*? · /, ""))])), tvdbIds: candidates.map((candidate) => candidate.ids?.tvdb).filter(Boolean).join(",") });
    } else if (kind === "match") {
      const only = loaded ? candidates[0] : null;
      if (only) note = items.length > 1 ? `Plekt has these under ${candidateIdLabel(only)}.` : `Plekt has this under ${candidateDescription(only, { episodes: false })}.`;
      else if (loaded) note = "Plekt has no history record under this exact title, so there is nothing here to rematch. Retry held checks it again.";
      actions = loaded && !only ? "" : `${fixButton({ kind, query, destination: destinationKey, rowId: only?.rowId || "", label: "Fix match", rowKey })}${only ? unwatchButton({ query, items, destination: destinationKey, rowKey }) : ""}`;
    } else if (kind === "date") {
      const only = loaded ? candidates[0] : null;
      if (only?.lastWatchedAt) note = `Plekt has this watched on ${shortDate(only.lastWatchedAt)}${items[0]?.reason === "implausible_watch_date" ? ", which looks like a placeholder" : ""}.`;
      actions = fixButton({ kind, query, destination: destinationKey, rowId: only?.rowId || "", watchedAt: only?.lastWatchedAt || "", label: "Fix watch date", rowKey });
    }
    const fixed = fixedRows.get(rowKey);
    if (fixed?.state === "done" && fixed.what === "unwatch") {
      actions = `<span class="initial-sync-fix-state" data-state="done" role="status">Marked unwatched</span>`;
    } else if (fixed?.state === "done") {
      actions = `<span class="initial-sync-fix-state" data-state="done" role="status" title="Saved and rechecked. This title is still held, so it stays here until a recheck can send it.">Saved, still held</span>${actions.replace(">Fix match<", ">Rematch<").replace(">Fix watch date<", ">Change date<")}`;
    } else if (!fixed && openingRows.has(rowKey)) {
      actions = `<span class="initial-sync-fix-state" data-state="syncing" role="status">Opening...</span>`;
    } else if (fixed?.state === "saving") {
      actions = `<span class="initial-sync-fix-state" data-state="syncing" role="status">${fixed.what === "unwatch" ? "Marking unwatched..." : "Saving match..."}</span>`;
    } else if (fixed) {
      // The note stays so the row keeps its height while the state changes.
      actions = `<span class="initial-sync-fix-state" data-state="${fixed.state}" role="status">${fixed.state === "syncing" ? "Saved. Rechecking and sending..." : "Saved. Waiting for the recheck."}</span>`;
    }
    // The note is always one line, reserved from the start, so rows never change height when the lookup arrives.
    const shown = note || (kind && !loaded ? "Checking Plekt history..." : "");
    return `<li class="initial-sync-sample" data-sample-key="${escapeAttribute(rowKey)}"><div class="initial-sync-sample-head"><span>${escapeHtml(label)}</span><span class="initial-sync-sample-actions">${actions}</span></div>${kind ? `<p class="setup-transfer-note initial-sync-sample-note" title="${escapeAttribute(shown)}">${shown ? escapeHtml(shown) : "&nbsp;"}</p>` : ""}</li>`;
  }).join("");
}

function pageHoldGroupsMarkup(destination, holds, items) {
  const groups = mergedHolds(destination, holds);
  if (!groups.length) return "";
  return groups.map((hold) => {
    const samples = titleSamplesFor(destination, items, hold);
    const canExpand = samples.length > 0;
    const list = canExpand
      ? `<ul class="initial-sync-title-list">${sampleRowsMarkup(destination, hold, samples)}</ul>`
      : "";
    const toggle = canExpand
      ? `<button type="button" class="button-ghost button-small sync-tool-button" data-initial-sync-expand aria-expanded="false">Show titles (${samples.length < hold.count ? `${samples.length} of ${count(hold.count)}` : samples.length})</button>`
      : "";
    const hint = HOLD_HINTS[hold.copy] ? `<p class="setup-transfer-note initial-sync-hold-hint">${escapeHtml(HOLD_HINTS[hold.copy])}</p>` : "";
    return `<div class="initial-sync-hold-group" data-initial-sync-hold-group="${escapeAttribute(`${transferDestinationKey(destination)}|${hold.copy}`)}" data-expanded="false">
      <div class="initial-sync-hold-group-head">
        <p class="setup-transfer-note">${count(hold.count)} held · ${escapeHtml(hold.copy)}.</p>
        ${toggle}
      </div>
      ${hint}
      ${list}
    </div>`;
  }).join("");
}

// A server (or tracker account) that is no longer what was approved: what it is now, then confirm it or leave it out.
function changeMarkup(destination, { tracker = false } = {}) {
  const change = destination.change;
  const key = escapeAttribute(transferDestinationKey(destination));
  const noun = tracker ? "tracker" : "server";
  const disabled = resending.size > 0 || ACTIVE_STATUSES.has(String(summary?.status || "").toLowerCase()) ? " disabled" : "";
  const heading = change.state === "removed" ? `This ${noun} is no longer connected` : `This ${noun} changed after the first sync started`;
  const facts = change.state === "removed" ? [] : [
    ["Now", change.label],
    ["Libraries", (change.libraries || []).join(", ")],
    ["Role", change.role],
    ["Problem", change.state === "blocked" ? change.reason : ""],
  ].filter(([, value]) => value);
  const canLeaveOut = !tracker || change.state === "removed";
  const next = change.state === "changed"
    ? `Confirm it to send the watches it is missing${canLeaveOut ? ", or leave it out of the first sync" : ""}.`
    : change.state === "blocked" ? "Fix this in its settings and refresh, or leave it out of the first sync."
      : "Leave it out of the first sync, or connect it again and refresh.";
  return `<div class="initial-sync-change" data-change-state="${escapeAttribute(change.state)}">
      <strong>${heading}</strong>
      ${facts.length ? `<dl>${facts.map(([name, value]) => `<div><dt>${name}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>` : ""}
      <p class="setup-transfer-note">${next} Scheduled sync resumes when nothing else here is waiting.</p>
      <div class="initial-sync-change-actions">
        ${change.state === "changed" ? `<button type="button" class="button-primary button-small" data-initial-sync-confirm="${key}" data-revision="${escapeAttribute(change.revision)}"${disabled}>Confirm and recheck</button>` : ""}
        ${canLeaveOut ? `<button type="button" class="button-ghost button-small sync-tool-button" data-initial-sync-leave-out="${key}"${disabled}>Leave it out</button>` : ""}
      </div>
    </div>`;
}

function pageCardMarkup(destination, holds = [], items = []) {
  const key = transferDestinationKey(destination);
  const busy = resending.has(key);
  const status = busy ? "planning" : String(destination?.status || "").toLowerCase();
  const interrupted = Math.max(Number(destination?.interrupted) || 0, 0);
  // "Not in this server's libraries" is explained once in the page footnote, not on every row.
  const changed = destination?.change && !busy ? changeMarkup(destination, { tracker: ["trakt", "simkl"].includes(destination.provider) }) : "";
  const detailText = busy ? "Rechecking and sending missing watches."
    : changed ? (destination.change.state === "removed" ? "No longer connected. Open to continue." : "Changed since the first sync started. Open to continue.")
      : destinationDetail(destination, status);
  const notSent = interrupted && !busy ? `<p class="setup-transfer-note">${count(interrupted)} not sent yet.</p>` : "";
  const action = resendActionMarkup(destination, { busy });
  const label = destination?.label || destination?.provider || "Destination";
  const tracker = ["trakt", "simkl"].includes(destination?.provider);
  const heldOrLeftOut = (Number(destination?.held) || 0) + (Number(destination?.leftOutTitles) || 0);
  const compactComplete = ["completed", "skipped"].includes(status) && !interrupted && !heldOrLeftOut;
  const holdsMarkup = pageHoldGroupsMarkup(destination, holds, items);
  const retryNote = destination?.retryError && !busy ? `<p class="setup-transfer-note">The last retry stopped before it sent anything: ${escapeHtml(destination.retryError)}</p>` : "";
  const settled = !busy && !ACTIVE_STATUSES.has(status);
  const choice = settled && !changed ? leftOutChoiceMarkup(destination, key, { disabled: resending.size > 0 || ACTIVE_STATUSES.has(String(summary?.status || "").toLowerCase()) }) : "";
  const allTitles = settled ? heldTitlesMarkup(destination, key, { sampled: titleSamplesFor(destination, items).length }) : "";
  const kind = tracker ? "Watch tracker" : "Media server";
  // A partial or stopped destination must always say what is outstanding, even
  // when every hold is a "not in this server's libraries" one (hidden as information).
  const unexplained = !compactComplete && !busy && !changed && !holdsMarkup && !notSent
    && ["partial", "failed", "interrupted"].includes(status);
  const unexplainedCopy = unexplained
    ? `<p class="setup-transfer-note">${escapeHtml(destination?.error && status !== "partial"
      ? friendlyError(destination)
      : `Some watches were not confirmed by ${label}.`)} Use Recheck to scan again and send anything still missing.</p>`
    : "";
  const body = compactComplete && !action
    ? ""
    : `<div class="tool-item-row">
        ${changed}
        ${notSent}
        ${retryNote}
        ${holdsMarkup || unexplainedCopy || (compactComplete ? `<p class="muted-copy">Nothing left to send from this destination.</p>` : "")}
        ${allTitles}
        ${choice}
        ${action ? `<div class="media-force-sync-choice">
          <span class="media-force-sync-choice-copy">
            <strong>${interrupted ? "Continue sending" : heldOrLeftOut > 0 ? "Retry held watches" : "Recheck this destination"}</strong>
            <small>${tracker ? "Replans this tracker add-only and sends what is still missing." : "Replans this server add-only and sends what is still missing."}</small>
          </span>
          ${action}
        </div>` : ""}
      </div>`;
  return `<details class="sync-tool-details initial-sync-destination" data-initial-sync-destination="${escapeAttribute(key)}" data-status="${escapeAttribute(status)}">
    <summary class="accordion-header">
      <div class="sync-tool-summary-title">
        ${ACCORDION_CHEVRON}
        ${destinationIcon(destination?.provider)}
        <b>${escapeHtml(label)}</b>
      </div>
      <span>${escapeHtml(kind)}. ${detailText}</span>
      <span class="${pageStatusClass(status)}">${escapeHtml(statusLabel(status))}</span>
    </summary>
    ${body}
  </details>`;
}

export function initialSyncPageMarkup(data = summary, error = loadError) {
  const destinations = Array.isArray(data?.destinations) ? data.destinations : [];
  const holds = Array.isArray(data?.holds) ? data.holds : [];
  const items = Array.isArray(data?.items) ? data.items : [];
  if (error && !destinations.length) {
    return `<p class="muted-copy" role="alert">${escapeHtml(error)}</p>`;
  }
  if (!destinations.length) {
    return `<p class="muted-copy">${data?.status === "waiting" ? "Waiting for the selected imports to finish." : "No destinations were selected for the first transfer."}</p>`;
  }
  // Problems first. Finished destinations fold into one line once something else needs attention.
  const finished = (destination) => ["completed", "skipped"].includes(String(destination?.status || "").toLowerCase())
    && !(Number(destination?.held) || 0) && !(Number(destination?.leftOutTitles) || 0) && !(Number(destination?.interrupted) || 0);
  const attention = destinations.filter((destination) => !finished(destination));
  const done = destinations.filter(finished);
  const cards = (list) => list.map((destination) => pageCardMarkup(destination, holds, items)).join("");
  const folded = attention.length && done.length > 1
    ? `<details class="sync-tool-details initial-sync-finished-group">
      <summary class="accordion-header">
        <div class="sync-tool-summary-title">${ACCORDION_CHEVRON}<b>${count(done.length)} destinations complete</b></div>
        <span>Nothing left to send.</span>
        <span class="status-pill status-success">Complete</span>
      </summary>
      <div class="tool-item-row">${cards(done)}</div>
    </details>`
    : cards(done);
  const missing = Math.max(0, ...destinations.map((destination) => notInLibraryCount(destination, holds)));
  const footnote = missing
    ? `<p class="muted-copy initial-sync-footnote">Titles a server's libraries do not have (up to ${count(missing)} per server) are skipped on purpose. That is expected and needs no action.</p>`
    : "";
  return `${deferRowMarkup(data)}${cards(attention)}${folded}${footnote}`;
}

// Once every media app is done and only trackers still hold titles, the person can leave that list for later:
// syncing resumes and the held titles stay out of the trackers. One fixed line, so the page does not jump.
function deferRowMarkup(data = {}) {
  if (!data?.deferrable && !data?.deferred) return "";
  const text = data.deferred
    ? "Syncing has resumed. Held titles wait here and are not sent to your trackers until you resolve them."
    : "Your media apps are done. Finish the tracker list later: syncing resumes and held titles stay out of your trackers.";
  return `<div class="initial-sync-defer" data-deferred="${data.deferred ? "true" : "false"}">
    <span class="initial-sync-defer-text" title="${escapeAttribute(text)}">${escapeHtml(text)}</span>
    <button type="button" class="button-ghost button-small sync-tool-button" data-initial-sync-defer="${data.deferred ? "off" : "on"}">${data.deferred ? "Hold sync again" : "Come back later"}</button>
  </div>`;
}

// Sets or clears the "come back later" choice and returns the fresh summary.
export async function setInitialSyncDeferred(deferred) {
  const response = await fetch("/api/setup/initial-sync/defer", {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify({ deferred }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not change that (${response.status}).`);
  applyInitialSyncSummary(body);
  return body;
}

/** A summary that came back with a choice: redraws the page and tells the sidebar and Sync Activity at once. */
export function applyInitialSyncSummary(body) {
  renderInitialSync(body, "");
  announce();
}

/** Keeps open title lists in step with the summary, redrawing the page body when they load. */
export function refreshOpenHeldLists(data = summary) {
  refreshHeldTitleLists(data?.destinations, transferDestinationKey, () => renderInitialSync());
}

export function currentInitialSyncSummary() {
  return summary;
}

export function initialSyncLoadError() {
  return loadError;
}

// A redraw replaces every node, so the browser cannot keep the page where it was. Remember which row sat
// nearest the top of the view and put it back at the same place, so rows above it can grow or shrink
// without the row being clicked jumping away.
const ANCHOR_SELECTOR = "[data-sample-key],[data-initial-sync-hold-group],[data-initial-sync-destination]";
const anchorKeyOf = (element) => element.getAttribute("data-sample-key") || element.getAttribute("data-initial-sync-hold-group") || element.getAttribute("data-initial-sync-destination") || "";
// Remembers a few rows in view, in order. When the first one is gone after a redraw (a cleared row), the next one
// still holds the page where it was instead of letting everything jump.
function captureScrollAnchor(body) {
  if (typeof body.querySelectorAll !== "function") return null;
  const found = [];
  let above = null;
  for (const element of body.querySelectorAll(ANCHOR_SELECTOR)) {
    const rect = element.getBoundingClientRect?.();
    if (!rect || rect.bottom <= 0) continue;
    if (rect.top >= 0) { found.push({ key: anchorKeyOf(element), top: rect.top }); if (found.length >= 6) break; }
    else above = { key: anchorKeyOf(element), top: rect.top };
  }
  const list = [...found, ...(above ? [above] : [])];
  return list.length ? list : null;
}
function scrollParentOf(element) {
  for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
    const overflowY = globalThis.getComputedStyle?.(parent)?.overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return null;
}
function restoreScrollAnchor(body, anchors) {
  if (!anchors?.length || typeof body.querySelectorAll !== "function") return;
  const elements = [...body.querySelectorAll(ANCHOR_SELECTOR)];
  for (const anchor of anchors) {
    if (!anchor.key) continue;
    const element = elements.find((candidate) => anchorKeyOf(candidate) === anchor.key);
    const rect = element?.getBoundingClientRect?.();
    if (!rect) continue;
    const delta = rect.top - anchor.top;
    if (Math.abs(delta) < 1) return;
    const parent = scrollParentOf(element);
    if (parent) parent.scrollTop += delta;
    else globalThis.scrollBy?.(0, delta);
    return;
  }
}

// Redraws the page body only when it changed, and keeps the title lists the person has open, open.
export function paintInitialSyncPageBody(body, markup) {
  if (!body || renderedBodies.get(body) === markup) return;
  const anchor = captureScrollAnchor(body);
  const open = new Set([...(body.querySelectorAll?.('[data-initial-sync-hold-group][data-expanded="true"]') || [])]
    .map((group) => group.getAttribute("data-initial-sync-hold-group")));
  // The page starts collapsed; whatever the person opened stays open across redraws.
  const openCards = [...(body.querySelectorAll?.("details[open][data-initial-sync-destination]") || [])]
    .map((card) => card.getAttribute("data-initial-sync-destination"));
  const finishedOpen = Boolean(body.querySelector?.("details.initial-sync-finished-group[open]"));
  body.innerHTML = markup;
  if (body.dataset) body.dataset.rendered = markup;
  renderedBodies.set(body, markup);
  for (const card of body.querySelectorAll?.("details[data-initial-sync-destination]") || []) {
    if (openCards.includes(card.getAttribute("data-initial-sync-destination"))) card.setAttribute("open", "");
  }
  if (finishedOpen) body.querySelector?.("details.initial-sync-finished-group")?.setAttribute("open", "");
  for (const group of body.querySelectorAll?.("[data-initial-sync-hold-group]") || []) {
    if (!open.has(group.getAttribute("data-initial-sync-hold-group"))) continue;
    group.setAttribute("data-expanded", "true");
    group.querySelector("[data-initial-sync-expand]")?.setAttribute("aria-expanded", "true");
  }
  restoreScrollAnchor(body, anchor);
}

export function renderInitialSync(data = summary, error = loadError) {
  summary = data;
  loadError = error || "";
  state.initialSyncHolding = syncHoldingFlag(data);
  const chip = node("#initialSyncChip");
  const status = String(data?.status || "").toLowerCase();
  const signedIn = Boolean(state.token) && !isDemoMode();
  const visible = signedIn && VISIBLE_STATUSES.has(status);
  if (chip) {
    chip.classList.toggle("hidden", !visible);
    if (visible) {
      const remaining = Math.max(Number(data?.remaining) || 0, 0);
      const interrupted = Math.max(Number(data?.interrupted) || 0, 0);
      const held = Math.max(Number(data?.held) || 0, 0);
      const hasBreakdown = held > 0 || interrupted > 0;
      const label = data?.deferred ? "Initial sync · Trackers later" : ACTIVE_STATUSES.has(status) ? "Initial sync" : `Initial sync · ${statusLabel(status)}`;
      const leftover = hasBreakdown
        ? (held ? `${count(held)} held` : `${count(interrupted)} not sent`)
        : `${count(remaining)} left`;
      const resume = status === "waiting_quota"
        ? localDateTime(data?.nextRunAt || data?.destinations?.find((item) => item?.status === "waiting_quota")?.nextRunAt)
        : "";
      // When reasons are listed under the chip, keep the chip itself short.
      const text = hasBreakdown
        ? `${label}${status === "waiting_quota" ? " · waiting for quota" : ""}`
        : `${label}${status === "waiting_quota" ? " · waiting for quota" : ""} · ${leftover}`;
      const chipText = node("#initialSyncChipText");
      if (chipText) chipText.textContent = `${text}${resume ? ` · resumes ${resume}` : ""}`;
      chip.dataset.status = status;
      chip.dataset.settingsPath = INITIAL_SYNC_RESULTS_PATH;
      chip.setAttribute("aria-label", `${text}${hasBreakdown ? ` · ${leftover}` : ""}${resume ? `. Next resume ${resume}` : ""}. Open Initial sync.`);
    }
  }
  followOnInitialSyncPage(status);
  const pageBody = node("#initialSyncPageBody");
  if (pageBody && state.activeView === "initialSync") {
    const markup = initialSyncPageMarkup(data, error);
    paintInitialSyncPageBody(pageBody, markup);
  }
}

// While the Initial sync page is open and the transfer is moving, refresh it
// every few seconds instead of waiting for the 30-second status poll.
let activityTimer = null;
function followOnInitialSyncPage(status) {
  if (activityTimer || state.activeView !== "initialSync" || !ACTIVE_STATUSES.has(status) || status === "waiting_quota") return;
  activityTimer = setTimeout(() => {
    activityTimer = null;
    if (state.activeView === "initialSync" && document.visibilityState !== "hidden") loadInitialSyncSummary().catch(() => {});
  }, 5000);
  activityTimer.unref?.();
}

export async function loadInitialSyncSummary() {
  if (!state.token || isDemoMode()) {
    summary = null;
    loadError = "";
    renderInitialSync(null, "");
    return null;
  }
  if (requestPromise) return requestPromise;
  const serial = ++requestSerial;
  requestPromise = fetch("/api/setup/initial-sync", {
    headers: buildAuthHeaders(state.token),
    cache: "no-store",
  }).then(async (response) => {
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) throw new Error(body.error || `Initial sync status failed with ${response.status}`);
    if (serial === requestSerial) {
      summary = body;
      loadError = "";
      renderInitialSync();
      announce();
    }
    return summary;
  }).catch((error) => {
    if (serial === requestSerial) {
      loadError = error?.message || "Initial sync status could not be loaded.";
      renderInitialSync();
      announce(loadError);
    }
    throw error;
  }).finally(() => {
    requestPromise = null;
  });
  return requestPromise;
}

// Settings > Sync tools > Advanced merge or overwrite: a single overlay, never
// stacked on another dialog.
async function openTransfer() {
  const { loadRouteModule } = await import("./route-modules.js?v=2.7.1.1.1");
  const mod = await loadRouteModule("server-initial-sync");
  const list = listConfiguredConnections(state.savedConfig);
  const notice = node("#transferNotice");
  if (!list.length) {
    if (notice) notice.textContent = "Connect and test a server in Media Servers first.";
    return;
  }
  mod.openInitialServerSyncModal(list, {
    async reloadConfig() {
      const response = await fetch("/api/config", { headers: buildAuthHeaders(state.token), cache: "no-store" });
      if (!response.ok) throw new Error("Could not refresh monitored libraries.");
      const body = await response.json();
      state.savedConfig = body.config || body;
    },
    onToast(message) {
      if (notice) notice.textContent = message;
    },
  });
}

function announce(error = "") {
  if (typeof CustomEvent !== "function" || typeof document.dispatchEvent !== "function") return;
  document.dispatchEvent(new CustomEvent("plekt:initial-sync-updated", { detail: { summary, error } }));
}

let followTimer = null;
function followUntilSettled() {
  if (followTimer) return;
  const tick = () => {
    followTimer = null;
    // announce() takes an error text; never pass it the summary.
    loadInitialSyncSummary().then(() => announce()).catch(() => {}).finally(() => {
      if (ACTIVE_STATUSES.has(String(summary?.status || "")) && summary?.status !== "waiting_quota") {
        followTimer = setTimeout(tick, 2000);
      }
    });
  };
  followTimer = setTimeout(tick, 2000);
}

// Continue sending / Recheck: resend one destination in place. No dialog,
// preview or log; the row's Sent line shows the progress.
// `choice` answers a changed connection: { confirm: revision } or { leaveOut: true }.
export async function resendTransferDestination(key, choice = {}) {
  if (!key || resending.has(key)) return null;
  resending.add(key);
  renderInitialSync();
  announce();
  try {
    const response = await fetch("/api/setup/initial-sync/resend", {
      method: "POST",
      headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
      body: JSON.stringify({ destination: key, ...choice }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) throw new Error(body.error || `Could not continue sending (${response.status}).`);
    requestSerial += 1;
    summary = body;
    loadError = "";
    resending.delete(key);
    renderInitialSync();
    announce();
    followUntilSettled();
    return summary;
  } catch (error) {
    resending.delete(key);
    loadError = error.message;
    renderInitialSync();
    announce(error.message);
    return null;
  }
}

async function reloadAfterRefusal() {
  const reason = loadError;
  await loadInitialSyncSummary();
  loadError = reason;
  announce(reason);
}

function bindEvents() {
  if (listenersBound) return;
  listenersBound = true;
  document.addEventListener("plekt:full-sync-changed", () => { loadInitialSyncSummary().catch(() => {}); });
  document.addEventListener("click", (event) => {
    const resend = event.target?.closest?.("[data-initial-sync-resend]");
    if (resend) {
      event.preventDefault?.();
      if (resend.disabled) return;
      // Immediate feedback, before any redraw.
      resend.disabled = true;
      resend.textContent = "Rechecking...";
      resendTransferDestination(resend.dataset.initialSyncResend).catch(() => {});
      return;
    }
    const change = event.target?.closest?.("[data-initial-sync-confirm], [data-initial-sync-leave-out]");
    if (change) {
      event.preventDefault?.();
      if (change.disabled) return;
      change.disabled = true;
      const { initialSyncConfirm: confirm, initialSyncLeaveOut: leaveOut, revision } = change.dataset;
      // A refusal can mean it changed once more: reload so the page shows what it is now.
      resendTransferDestination(confirm || leaveOut, confirm ? { confirm: revision } : { leaveOut: true })
        .then((done) => (done ? null : reloadAfterRefusal())).catch(() => {});
      return;
    }
    const transfer = event.target?.closest?.("[data-advanced-transfer]");
    if (!transfer) return;
    openTransfer().catch(error => {
      const notice = node("#transferNotice");
      if (notice) notice.textContent = error.message;
    });
  });
}

export function startInitialSyncUi() {
  bindEvents();
  if (!state.token || isDemoMode()) {
    summary = null;
    renderInitialSync(null, "");
    announce();
    return Promise.resolve(null);
  }
  return loadInitialSyncSummary();
}

export function stopInitialSyncUi() {
  clearTimeout(followTimer);
  followTimer = null;
  clearTimeout(activityTimer);
  activityTimer = null;
  resending.clear();
  fixedRows.clear();
  requestSerial += 1;
  requestPromise = null;
  summary = null;
  loadError = "";
  renderInitialSync(null, "");
  announce();
}
