import { state } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, registerConfirmDialog, releaseConfirmDialog } from "./utils.js?v=2.8.0.0.12";
import { hydratePosters, posterMarkup, posterUrlFor } from "./images.js?v=2.8.0.0.12";
import { mediaCardHref } from "./media-card.js?v=2.8.0.0.12";
import { formatUpNextRelativeTime, handleUpNextDialogKey, SYNC_PROVIDER_NAMES, syncProviderLabels } from "./up-next-shared.js?v=2.8.0.0.12";

const TILES_PER_GROUP = 12;
const HIDE_ROW_LIMIT = 20;
const ATTENTION_OUTCOMES = new Set(["unsupported", "conflict", "failed", "unverified", "unavailable"]);

function providerName(provider) {
  return SYNC_PROVIDER_NAMES[provider] || provider || "App";
}

// Decided by outcome, not the legacy status: a matched item can carry status "skipped".
function needsAttention(entry) {
  const outcome = String(entry.outcome || "").toLowerCase();
  if (outcome) return ATTENTION_OUTCOMES.has(outcome);
  return entry.status === "failed" || entry.status === "unverified";
}

function absoluteTime(at) {
  const timestamp = Number(at);
  return timestamp > 0 ? new Date(timestamp).toLocaleString() : "";
}

function summaryText(sync, pushed, failed) {
  if (sync.status === "succeeded") return pushed.length ? `Pushed to ${pushed.join(", ")}.` : "The last sync finished.";
  if (sync.status === "partial") {
    return `Pushed to ${pushed.join(", ") || "the available apps"}. ${failed.join(", ") || "Another app"} could not be reached. Check it is running, then sync again.`;
  }
  if (sync.status === "failed") {
    return `The last sync failed${failed.length ? `: ${failed.join(", ")} could not be reached` : ""}.`;
  }
  return "The last sync finished.";
}

// Up Next items already loaded on the page, indexed so an outcome title
// ("Show - S02E10" or a movie name) can borrow its artwork.
function artworkIndex() {
  const byEpisode = new Map();
  const byShow = new Map();
  const byTitle = new Map();
  for (const item of state.upNextItems || []) {
    if (!posterUrlFor(item)) continue;
    const show = String(item.show_title || item.showTitle || "").trim().toLowerCase();
    const season = Number(item.season);
    const episode = Number(item.episode);
    if (show && Number.isInteger(season) && Number.isInteger(episode)) byEpisode.set(`${show}|${season}|${episode}`, item);
    if (show && !byShow.has(show)) byShow.set(show, item);
    const title = String(item.title || "").trim().toLowerCase();
    if (title && !byTitle.has(title)) byTitle.set(title, item);
  }
  return { byEpisode, byShow, byTitle };
}

function artworkFor(title, index) {
  const episodeMatch = /^(.*) - S(\d+)E(\d+)$/i.exec(String(title || "").trim());
  if (episodeMatch) {
    const show = episodeMatch[1].trim().toLowerCase();
    return index.byEpisode.get(`${show}|${Number(episodeMatch[2])}|${Number(episodeMatch[3])}`)
      || index.byShow.get(show)
      || null;
  }
  return index.byTitle.get(String(title || "").trim().toLowerCase()) || null;
}

// The same problem on each app differs only by the app's name and a
// parenthetical hint, so reasons are compared without those.
const APP_NAME_PATTERN = /\b(plex|emby|jellyfin)('s)?\b/gi;
function reasonText(reason) {
  return String(reason || "")
    .replace(/\([^)]*\)/g, "")
    .replace(APP_NAME_PATTERN, "the server")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
}

// Causes that are not a problem: counted in one line, not listed.
const FINE_CAUSES = new Set(["done", "protected", "unreleased"]);

function causeOf(entry) {
  const reason = String(entry.reason || "").toLowerCase();
  const outcome = String(entry.outcome || "").toLowerCase();
  if (/queue changed/.test(reason)) return "retry";
  if (/earlier released episode is still unwatched/.test(reason)) return "earlier";
  if (/no watched episode immediately before|immediately preceding episode/.test(reason)) return "order";
  if (/not released yet/.test(reason)) return "unreleased";
  if (/already watched|already shown/.test(reason)) return "done";
  if (/resume progress|resume position/.test(reason)) return "protected";
  if (outcome === "unavailable" || /not returned by its series inventory|not found|not in the library/.test(reason)) return "missing";
  return "other";
}

function listText(values) {
  const list = [...values];
  if (list.length <= 1) return list.join("");
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

// One section per cause: what to do, then the affected shows as poster tiles
// that open the show on Plekt. Fine causes are counted, not listed.
function attentionHtml(outcomes, index) {
  const buckets = new Map();
  const fineTitles = new Set();
  for (const entry of outcomes.filter(needsAttention)) {
    const cause = causeOf(entry);
    const title = entry.title || "Item";
    if (FINE_CAUSES.has(cause)) {
      fineTitles.add(title);
      continue;
    }
    const key = cause === "other" ? `other:${reasonText(entry.reason)}` : cause;
    if (!buckets.has(key)) buckets.set(key, { cause, reason: reasonText(entry.reason), titles: new Map(), apps: new Set() });
    const bucket = buckets.get(key);
    if (!bucket.titles.has(title)) bucket.titles.set(title, { providers: new Set(), artwork: artworkFor(title, index) });
    bucket.titles.get(title).providers.add(providerName(entry.provider));
    bucket.apps.add(providerName(entry.provider));
  }
  const sections = [...buckets.values()].map((bucket) => {
    const apps = listText(bucket.apps);
    const heading = {
      retry: "Sync again. Nothing is wrong with these items.",
      order: `Mark the episode before each one as watched on ${apps}, then sync again.`,
      earlier: `An earlier episode is still unwatched on ${apps}.`,
      missing: `Check each item is in the ${apps} library, then sync again.`,
    }[bucket.cause] || `Plekt could not push these. ${bucket.reason}`;
    const tiles = [...bucket.titles].slice(0, TILES_PER_GROUP).map(([title, { providers, artwork }]) => {
      const poster = artwork ? posterMarkup({ ...artwork, eager_poster: false }, "up-next-sync-poster") : "";
      const href = artwork ? mediaCardHref(artwork) : "";
      const image = poster && href
        ? `<a class="up-next-sync-tile-link" href="${escapeHtml(href)}" data-media-card-href="${escapeHtml(href)}" aria-label="Open ${escapeHtml(title)} on Plekt">${poster}</a>`
        : poster;
      const caption = `<figcaption><span class="up-next-sync-tile-title">${escapeHtml(title)}</span><span class="muted-copy">${escapeHtml(listText(providers))}</span></figcaption>`;
      return `<figure class="up-next-sync-tile${image ? "" : " is-text"}">${image}${caption}</figure>`;
    }).join("");
    const more = bucket.titles.size > TILES_PER_GROUP ? `<p class="muted-copy">and ${bucket.titles.size - TILES_PER_GROUP} more</p>` : "";
    return `
      <section class="up-next-sync-group">
        <h4>${escapeHtml(heading)}</h4>
        <p class="muted-copy">${bucket.titles.size} ${bucket.titles.size === 1 ? "item" : "items"}</p>
        <div class="up-next-sync-tiles">${tiles}</div>
        ${more}
      </section>`;
  }).join("");
  const fine = fineTitles.size
    ? `<p class="muted-copy">${fineTitles.size} ${fineTitles.size === 1 ? "item is" : "items are"} fine as they are (already watched, in Continue Watching, partly watched or not released yet).</p>`
    : "";
  if (!sections && !fine) return "";
  return `<section><h4>Needs attention</h4>${sections}${fine}</section>`;
}

function orderHtml(sync) {
  const notes = Object.entries(sync?.railReport?.providers || {})
    .filter(([, entry]) => entry?.order?.checked && ["unsupported", "failed"].includes(entry.order.outcome) && entry.order.out_of_order_count > 0)
    .map(([provider, entry]) => `<li><b>${escapeHtml(providerName(provider))}</b>: ${escapeHtml(entry.order.reason || "Order could not be confirmed.")}</li>`);
  return notes.length ? `<section><h4>Custom order</h4><ul>${notes.join("")}</ul></section>` : "";
}

function mirrorHidesHtml(sync) {
  const hides = Array.isArray(sync?.recentMirrorHides) && sync.recentMirrorHides.length
    ? sync.recentMirrorHides
    : (Array.isArray(sync?.mirrorHides) ? sync.mirrorHides : []);
  if (!hides.length) return "";
  const outcome = (status) => status === "hidden" ? "Hidden" : status === "skipped" ? "Skipped" : status === "unverified" ? "Unverified" : "Failed";
  const rows = hides.slice(0, HIDE_ROW_LIMIT).map((entry) => {
    const when = absoluteTime(entry.at);
    return `<li><b>${escapeHtml(providerName(entry.provider))}</b> · ${escapeHtml(entry.title || "Item")} · ${escapeHtml(entry.reason || "")} · ${escapeHtml(outcome(entry.status))}${when ? ` · ${escapeHtml(when)}` : ""}</li>`;
  }).join("");
  return `<section><h4>Recent Mirror hides</h4><p class="muted-copy">Hidden items on Plex and Emby return when played again.</p><ul>${rows}</ul></section>`;
}

export function upNextSyncDetailsHtml(sync = state.upNextSyncStatus) {
  const hasRun = sync && typeof sync === "object" && Number(sync.at) > 0;
  if (!hasRun) {
    return `<p class="up-next-sync-details-summary">No Up Next sync has run yet. Use the sync icon to push the queue.</p>`;
  }
  const pushed = syncProviderLabels(sync.pushedProviders);
  const failed = syncProviderLabels([
    ...(Array.isArray(sync.unreachableProviders) ? sync.unreachableProviders : []),
    ...(Array.isArray(sync.failedFeedProviders) ? sync.failedFeedProviders : []),
  ]);
  const outcomes = Array.isArray(sync.railOutcomes) ? sync.railOutcomes : [];
  const tone = sync.status === "succeeded" ? "success" : sync.status === "partial" ? "warning" : sync.status === "failed" ? "danger" : "muted";
  const modeText = sync.mode === "manual" ? "Manual sync" : "Auto-sync";
  const meta = `${modeText} ${formatUpNextRelativeTime(sync.at)}`;
  return `
    <p class="up-next-sync-details-summary" data-tone="${escapeHtml(tone)}">${escapeHtml(summaryText(sync, pushed, failed))}</p>
    <p class="up-next-sync-details-meta muted-copy">${escapeHtml(meta)}</p>
    ${attentionHtml(outcomes, artworkIndex())}
    ${orderHtml(sync)}
    ${mirrorHidesHtml(sync)}`;
}

export function openUpNextSyncDetailsModal() {
  document.querySelector(".up-next-sync-details-overlay")?._upNextClose?.();
  const opener = document.activeElement;
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay up-next-sync-details-overlay";
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal up-next-sync-details-modal" role="dialog" aria-modal="true" aria-labelledby="upNextSyncDetailsTitle">
      <header class="settings-modal-head">
        <h3 id="upNextSyncDetailsTitle">Up Next sync</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body">${upNextSyncDetailsHtml()}</div>
      <footer class="settings-modal-foot">
        <div class="settings-modal-actions">
          <button class="button-ghost settings-modal-cancel" type="button">Close</button>
        </div>
      </footer>
    </div>
  `;
  const onKeydown = (event) => handleUpNextDialogKey(event, overlay, close);
  const close = () => {
    if (!releaseConfirmDialog(close)) return;
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    if (opener && opener.isConnected !== false) opener.focus?.();
  };
  registerConfirmDialog(close);
  overlay._upNextClose = close;
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay || event.target.closest?.("a[data-media-card-href]")) close();
  }, true);
  overlay.querySelector(".settings-modal-close").addEventListener("click", close);
  overlay.querySelector(".settings-modal-cancel").addEventListener("click", close);
  document.addEventListener("keydown", onKeydown, true);
  document.body.appendChild(overlay);
  hydratePosters(overlay, { allowNetwork: true });
  overlay.querySelector(".settings-modal-close").focus({ preventScroll: true });
}

let detailsBound = false;
export function initUpNextSyncDetails() {
  if (detailsBound) return;
  detailsBound = true;
  document.addEventListener("click", (event) => {
    const trigger = event.target.closest?.("#upNextSyncStatusButton");
    if (!trigger || trigger.classList.contains("hidden")) return;
    event.preventDefault();
    openUpNextSyncDetailsModal();
  });
}
