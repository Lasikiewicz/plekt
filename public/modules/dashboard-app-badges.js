// Open-in-app buttons on the dashboard's part watched (resume) Up Next cards.
// The "App Used" badge of a media server is the button. One document listener
// serves the rail and the copies the Now Playing panel makes with cloneNode.

import { escapeAttribute, escapeHtml, isDemoMode, platformBadge, platformIconMarkup, platformSourceValues, safeHttpUrl, showTitleFrom, sourceBadgeHtml, sourceClass } from "./utils.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { listConfiguredConnections, normalizeAppLinksList } from "./server-disambiguation.js?v=2.8.0.0.13";
import { lazyExport } from "./route-modules.js?v=2.8.0.0.13";
import { appPlatform, nativeAppEnabled, showAppActions } from "./media-app-launch.js?v=2.8.0.0.13";

const APP_TARGETS = ["plex", "emby", "jellyfin", "silo"];
const openAppLinkServerPicker = lazyExport("media-detail-shared", "openAppLinkServerPicker");
// Keyed by card and app, so a re-rendered or copied card cannot launch twice.
const lookups = new Set();
let showMessage = () => {};

export function initDashboardAppBadges({ setMessage } = {}) {
  if (setMessage) showMessage = setMessage;
}

// An episode opens its show, so only the show's title and ids are sent: the
// row's own ids can be the episode's.
function appBadgeHtml(target, entry) {
  const episode = entry.media_type === "episode";
  const label = platformBadge(target);
  const icon = platformIconMarkup(target);
  const data = {
    target,
    type: episode ? "tv" : "movie",
    title: episode ? entry.show_title || showTitleFrom(entry.title) : entry.title,
    tmdb: episode ? entry.show_tmdb_id : entry.tmdb_id,
    imdb: episode ? entry.show_imdb_id : entry.imdb_id,
    tvdb: episode ? entry.show_tvdb_id : entry.tvdb_id,
  };
  const attributes = Object.entries(data).map(([key, value]) => ` data-app-badge-${key}="${escapeAttribute(value || "")}"`).join("");
  return `<button class="source-badge source-badge--icon${icon ? " source-badge--icon-only" : ""} ${sourceClass(target)} part-watched-app-badge dashboard-app-badge" type="button"${attributes} aria-label="${escapeAttribute(`Open in ${label}`)}" title="${escapeAttribute(`Open in ${label}`)}">${icon || `<span>${escapeHtml(label)}</span>`}</button>`;
}

export function resumeAppBadges(entry = {}) {
  // platformSourceValues also lists servers found only in play history, so a
  // button also needs the row itself to name that server.
  const named = [...(Array.isArray(entry.sources) ? entry.sources : [entry.sources]), entry.source]
    .map((source) => String(source || "").trim().toLowerCase());
  return platformSourceValues(entry).map((source) => (
    !isDemoMode() && APP_TARGETS.includes(source) && named.some((value) => value.startsWith(source))
      ? appBadgeHtml(source, entry)
      : sourceBadgeHtml(source, { iconOnly: true })
  )).join(" ") || "None";
}

async function fetchLinks(data) {
  const target = data.appBadgeTarget;
  const params = new URLSearchParams({ mediaType: data.appBadgeType, title: data.appBadgeTitle, targets: target });
  for (const [key, value] of [["tmdbId", data.appBadgeTmdb], ["imdbId", data.appBadgeImdb], ["tvdbId", data.appBadgeTvdb]]) {
    if (value) params.set(key, value);
  }
  const response = await fetch(`/api/media-app-links?${params.toString()}`, { headers: buildAuthHeaders(state.token), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  const links = normalizeAppLinksList(state.savedConfig, body.links)
    .filter((link) => link.target === target && safeHttpUrl(link.url));
  if (!response.ok || !links.length) throw new Error(`Could not open ${platformBadge(target)}.`);
  return links;
}

function showPicker(pick, target, links) {
  return pick({
    platformLabel: platformBadge(target),
    target,
    showSingle: true,
    choices: links.map((link) => ({
      url: link.url, appUrls: link.appUrls, connectionId: link.connectionId,
      label: link.displayLabel || link.label, tooltip: link.tooltip,
    })),
  });
}

// The rail and the panel redraw while a lookup runs, so the card is found by
// its identity, not by the node that was tapped.
function cardStillShown(cardId, target) {
  return state.activeView === "dashboard" && [...document.querySelectorAll("[data-app-badge-target]")].some((button) => (
    button.dataset.appBadgeTarget === target && button.closest("[data-up-next-card-id]")?.dataset.upNextCardId === cardId
  ));
}

export async function openDashboardApp(button, event = {}, { pick = openAppLinkServerPicker, showActions = showAppActions } = {}) {
  const data = { ...button.dataset };
  const target = data.appBadgeTarget;
  const cardId = button.closest("[data-up-next-card-id]")?.dataset.upNextCardId || "";
  const key = `${cardId}|${target}`;
  if (lookups.has(key)) return;

  const native = nativeAppEnabled(target) && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  // With one server the tab is opened inside the click. With several the user
  // may have to choose first, so no blank tab is opened ahead of the lookup.
  const several = listConfiguredConnections(state.savedConfig).filter((connection) => connection.provider === target).length > 1;
  let popup = null;
  if (!native && !several) {
    popup = window.open("about:blank", "_blank");
    if (!popup) {
      showMessage("Allow pop-ups to open the media app.", "error");
      return;
    }
    popup.opener = null;
  }

  lookups.add(key);
  try {
    const links = await fetchLinks(data);
    if (popup && links.length === 1) {
      popup.location.href = links[0].url;
      return;
    }
    popup?.close();
    popup = null;
    if (!cardStillShown(cardId, target)) return;
    if (links.length > 1) {
      await showPicker(pick, target, links);
      return;
    }
    if (native) {
      showActions(target, links[0].url, links[0].appUrls?.[appPlatform()]);
      return;
    }
    const opened = window.open("about:blank", "_blank");
    if (!opened) {
      await showPicker(pick, target, links);
      return;
    }
    opened.opener = null;
    opened.location.href = links[0].url;
  } catch (error) {
    popup?.close();
    showMessage(error.message, "error");
  } finally {
    lookups.delete(key);
  }
}

if (typeof document !== "undefined") {
  document.addEventListener?.("click", (event) => {
    const button = event.target.closest?.("[data-app-badge-target]");
    if (!button) return;
    event.preventDefault();
    openDashboardApp(button, event);
  });
}
