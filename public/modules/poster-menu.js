// Builds and positions the dropdown for the poster three-dot overflow button
// (see `posterOverflowMenu` in images.js). The dropdown is appended to
// <body> rather than nested under the button, because the poster wrappers
// it hovers over are small and clip overflow, and because the button itself
// usually sits inside an <a> card - portaling the menu items out of that
// anchor means clicking them never triggers card navigation.

import { isRouteModuleLoaded, loadRouteModule } from "./route-modules.js?v=2.8.0.0.13";
import { currentTenantCacheKey, state } from "./state.js?v=2.8.0.0.13";
import { customListsForPersonalItem, isPersonalWatchlisted, loadPersonalMedia, personalItemFromPosterMenuDataset } from "./personal-media.js?v=2.8.0.0.13";
import { isShowInUpNext, upNextRemovalMatches } from "./up-next-shared.js?v=2.8.0.0.13";
import { playlistAcceptsItem, playlistItemKind } from "./playlists.js?v=2.8.0.0.13";
import { loadDroppedTitleState, handleDroppedTitleAction, isDroppedUnDropBusy } from "./dropped-titles.js?v=2.8.0.0.13";

let openMenu = null; // { dropdown, button, submenu, submenuTrigger, inlineSubmenu, actionPending, keepOpen, actionButton, openScrollY, openScrollX }

function isMobileMenuViewport() {
  return window.innerWidth <= 760;
}

function restoreInlineSubmenu() {
  if (!openMenu?.inlineSubmenu) return;
  const { savedNodes, container } = openMenu.inlineSubmenu;
  container.replaceChildren(...savedNodes);
  openMenu.submenuTrigger?.setAttribute("aria-expanded", "false");
  openMenu.submenu = null;
  openMenu.submenuTrigger = null;
  openMenu.inlineSubmenu = null;
  positionDropdown(openMenu.dropdown, openMenu.button, false);
}

function closeSubmenu() {
  if (openMenu?.inlineSubmenu) {
    restoreInlineSubmenu();
    return;
  }
  if (!openMenu?.submenu) return;
  openMenu.submenu.remove();
  openMenu.submenuTrigger?.setAttribute("aria-expanded", "false");
  openMenu.submenu = null;
  openMenu.submenuTrigger = null;
}

function closeOpenMenu() {
  if (!openMenu) return;
  closeSubmenu();
  openMenu.button.setAttribute("aria-expanded", "false");
  openMenu.button.classList.remove("is-open");
  openMenu.dropdown.remove();
  openMenu = null;
}

// Drop scrubs its card away while it saves. The show's Up Next items leave the
// state at once, so the rail repaint that follows the save (the Up Next SSE
// refresh repaints before it fetches) cannot paint the card back at full size.
// A failed drop puts them back for the next repaint.
function takeDroppedShowFromUpNext(card) {
  const cardId = card?.dataset.upNextCardId;
  const items = Array.isArray(state.upNextItems) ? state.upNextItems : [];
  const index = cardId ? items.findIndex((item) => String(item?.id ?? item?.media_key ?? "") === cardId) : -1;
  if (index < 0) return null;
  const target = items[index];
  const taken = items.filter((item) => item === target || upNextRemovalMatches(target, item, "show"));
  state.upNextItems = items.filter((item) => !taken.includes(item));
  return { items: taken, index };
}

// The card dissolves block by block: an SVG mask whose squares switch off at
// random times. It is then held invisible until the rail repaints, and the
// rail waits for the dissolve to finish (up-next.js). Returns an undo for a
// failed drop.
const DROP_DISSOLVE_MS = 3000;
const DROP_BLOCK_PX = 14;

function dissolveDroppedCard(card) {
  if (!card) return () => {};
  const parent = card.parentNode;
  const nextSibling = card.nextSibling;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (!reduced) {
    const { width, height } = card.getBoundingClientRect();
    const cols = Math.max(4, Math.round(width / DROP_BLOCK_PX));
    const rows = Math.max(4, Math.round(height / DROP_BLOCK_PX));
    let blocks = "";
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        const begin = (Math.random() * 0.9 * DROP_DISSOLVE_MS / 1000).toFixed(2);
        blocks += `<rect x="${x}" y="${y}" width="1.05" height="1.05"><set attributeName="opacity" to="0" begin="${begin}s"/></rect>`;
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${cols} ${rows}" preserveAspectRatio="none" shape-rendering="crispEdges">${blocks}</svg>`;
    card.style.setProperty("--dropped-card-mask", `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
    card.classList.add("dropped-card-scrub");
  }
  const finish = () => {
    card.classList.remove("dropped-card-scrub");
    card.classList.add("dropped-card-gone");
    // The rail repaints at once instead of leaving an empty slot until its next refresh.
    document.dispatchEvent(new CustomEvent("plekt:dropped-card-dissolved"));
  };
  const timer = reduced ? (finish(), null) : window.setTimeout(finish, DROP_DISSOLVE_MS);
  return () => {
    if (timer) window.clearTimeout(timer);
    if (!card.isConnected && parent?.isConnected) {
      parent.insertBefore(card, nextSibling?.parentNode === parent ? nextSibling : null);
    }
    card.classList.remove("dropped-card-scrub", "dropped-card-gone");
    card.style.removeProperty("--dropped-card-mask");
    document.dispatchEvent(new CustomEvent("plekt:dropped-card-dissolved"));
  };
}

function returnDroppedShowToUpNext(removal) {
  if (!removal) return;
  const items = Array.isArray(state.upNextItems) ? state.upNextItems : [];
  const missing = removal.items.filter((item) => !items.includes(item));
  const index = Math.min(removal.index, items.length);
  state.upNextItems = [...items.slice(0, index), ...missing, ...items.slice(index)];
}

function droppedCardForAction(action, dropping) {
  const selector = dropping
    ? ".dashboard-up-next-card, .shared-media-card"
    : "#explorerDroppedPanel .explorer-history-card";
  const openedCard = openMenu?.button?.closest(selector);
  if (openedCard?.isConnected) return openedCard;
  if (dropping) return null;

  const title = String(action?.dataset?.droppedTitle || "").trim().toLocaleLowerCase();
  const ids = ["droppedTmdb", "droppedTvdb"];
  return [...(document.querySelectorAll?.("#explorerDroppedPanel .explorer-history-card") || [])].find((card) => {
    const template = card.querySelector("template[data-dropped-menu-action]");
    const currentAction = template?.content?.querySelector?.("[data-plekt-dropped-title-action]");
    if (!currentAction) return false;
    let matchedId = false;
    for (const key of ids) {
      const actionId = String(action.dataset[key] || "").trim();
      const cardId = String(currentAction.dataset[key] || "").trim();
      if (actionId && cardId) {
        if (actionId !== cardId) return false;
        matchedId = true;
      }
    }
    return matchedId || String(currentAction.dataset.droppedTitle || "").trim().toLocaleLowerCase() === title;
  }) || null;
}

export function closePosterOverflowMenu() {
  closeOpenMenu();
}

export function setPosterOverflowMenuActionPending(button, pending) {
  if (!openMenu) return;
  if (button && openMenu.actionButton && openMenu.actionButton !== button) return;
  if (pending) {
    openMenu.actionPending = true;
    openMenu.keepOpen = true;
    openMenu.actionButton = button || openMenu.actionButton || null;
    return;
  }
  if (!button || openMenu.actionButton === button) {
    openMenu.actionPending = false;
    openMenu.actionButton = null;
  }
}

function menuItem(className, label, dataset) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `poster-overflow-item ${className}`.trim();
  btn.setAttribute("role", "menuitem");
  btn.textContent = label;
  for (const [key, value] of Object.entries(dataset)) {
    if (value) btn.dataset[key] = value;
  }
  return btn;
}

function ratingDataset(d, overrides = {}) {
  return {
    mediaRate: "1",
    mediaRateMediaType: overrides.mediaRateMediaType || d.posterMenuRatingMediaType || d.posterMenuMediaType || "movie",
    mediaRateTmdbId: overrides.mediaRateTmdbId || d.posterMenuRatingTmdbId || "",
    mediaRateTvdbId: overrides.mediaRateTvdbId || d.posterMenuRatingTvdbId || "",
    mediaRateImdbId: overrides.mediaRateImdbId || d.posterMenuRatingImdbId || "",
    mediaRateShowTmdbId: overrides.mediaRateShowTmdbId || d.posterMenuRatingShowTmdbId || "",
    mediaRateShowTvdbId: overrides.mediaRateShowTvdbId || d.posterMenuRatingShowTvdbId || "",
    mediaRateShowImdbId: overrides.mediaRateShowImdbId || d.posterMenuRatingShowImdbId || "",
    mediaRateEpisodeTmdbId: overrides.mediaRateEpisodeTmdbId || d.posterMenuRatingEpisodeTmdbId || "",
    mediaRateEpisodeTvdbId: overrides.mediaRateEpisodeTvdbId || d.posterMenuRatingEpisodeTvdbId || "",
    mediaRateEpisodeImdbId: overrides.mediaRateEpisodeImdbId || d.posterMenuRatingEpisodeImdbId || "",
    mediaRateTitle: overrides.mediaRateTitle || d.posterMenuRatingTitle || d.posterMenuShowTitle || d.posterMenuTitle || "Untitled",
    mediaRateShowTitle: overrides.mediaRateShowTitle || d.posterMenuRatingShowTitle || "",
    mediaRateSeason: overrides.mediaRateSeason || d.posterMenuRatingSeason || "",
    mediaRateEpisode: overrides.mediaRateEpisode || d.posterMenuRatingEpisode || "",
    mediaRatePosterUrl: overrides.mediaRatePosterUrl || d.posterMenuRatingPosterUrl || "",
    mediaRateOverview: overrides.mediaRateOverview || d.posterMenuRatingOverview || "",
    mediaRateReleaseDate: overrides.mediaRateReleaseDate || d.posterMenuRatingReleaseDate || "",
  };
}

function personalDataset(d) {
  return {
    posterMenuRatingMediaType: d.posterMenuRatingMediaType || d.posterMenuMediaType || "movie",
    posterMenuRatingTmdbId: d.posterMenuRatingTmdbId || "",
    posterMenuRatingTvdbId: d.posterMenuRatingTvdbId || "",
    posterMenuRatingImdbId: d.posterMenuRatingImdbId || "",
    posterMenuRatingShowTmdbId: d.posterMenuRatingShowTmdbId || "",
    posterMenuRatingShowTvdbId: d.posterMenuRatingShowTvdbId || "",
    posterMenuRatingShowImdbId: d.posterMenuRatingShowImdbId || "",
    posterMenuRatingEpisodeTmdbId: d.posterMenuRatingEpisodeTmdbId || "",
    posterMenuRatingEpisodeTvdbId: d.posterMenuRatingEpisodeTvdbId || "",
    posterMenuRatingEpisodeImdbId: d.posterMenuRatingEpisodeImdbId || "",
    posterMenuRatingTitle: d.posterMenuRatingTitle || d.posterMenuTitle || "Untitled",
    posterMenuRatingShowTitle: d.posterMenuRatingShowTitle || d.posterMenuShowTitle || "",
    posterMenuRatingSeason: d.posterMenuRatingSeason || "",
    posterMenuRatingEpisode: d.posterMenuRatingEpisode || "",
    posterMenuRatingPosterUrl: d.posterMenuRatingPosterUrl || "",
    posterMenuRatingOverview: d.posterMenuRatingOverview || "",
    posterMenuRatingReleaseDate: d.posterMenuRatingReleaseDate || "",
    posterMenuKind: d.posterMenuKind || "",
    posterMenuMode: d.posterMenuMode || "",
    posterMenuPersonalKey: d.posterMenuPersonalKey || "",
    posterMenuPersonalRemoveLabel: d.posterMenuPersonalRemoveLabel || "",
    posterMenuShowTitle: d.posterMenuShowTitle || "",
    posterMenuTitle: d.posterMenuTitle || "",
    posterMenuUpNextShowTitle: d.posterMenuUpNextShowTitle || "",
    posterMenuUpNextMediaType: d.posterMenuUpNextMediaType || d.posterMenuMediaType || "movie",
    posterMenuUpNextQueueKind: d.posterMenuUpNextQueueKind || "next_up",
    posterMenuUpNextTitle: d.posterMenuUpNextTitle || d.posterMenuTitle || "",
    posterMenuUpNextTmdbId: d.posterMenuUpNextTmdbId || "",
    posterMenuUpNextTvdbId: d.posterMenuUpNextTvdbId || "",
    posterMenuUpNextImdbId: d.posterMenuUpNextImdbId || "",
    posterMenuUpNextEpisodeTmdbId: d.posterMenuUpNextEpisodeTmdbId || "",
    posterMenuUpNextEpisodeTvdbId: d.posterMenuUpNextEpisodeTvdbId || "",
    posterMenuUpNextEpisodeImdbId: d.posterMenuUpNextEpisodeImdbId || "",
    posterMenuUpNextSeason: d.posterMenuUpNextSeason || "",
    posterMenuUpNextEpisode: d.posterMenuUpNextEpisode || "",
    posterMenuUpNextPosterUrl: d.posterMenuUpNextPosterUrl || "",
    posterMenuUpNextAirDate: d.posterMenuUpNextAirDate || "",
    posterMenuUpNextProviderItems: d.posterMenuUpNextProviderItems || "{}",
    posterMenuDiscoverTitle: d.posterMenuDiscoverTitle || "",
    posterMenuDiscoverImdbId: d.posterMenuDiscoverImdbId || "",
    posterMenuDiscoverPosterUrl: d.posterMenuDiscoverPosterUrl || "",
    posterMenuDiscoverOverview: d.posterMenuDiscoverOverview || "",
    posterMenuDiscoverReleaseDate: d.posterMenuDiscoverReleaseDate || "",
  };
}

function isWatchlisted(d) {
  const item = personalItemFromPosterMenuDataset(d);
  return isPersonalWatchlisted(item)
    || d.posterMenuDiscoverWatchlisted === "true";
}

function buildCustomListSubmenu(trigger) {
  const submenu = document.createElement("div");
  submenu.className = "poster-overflow-submenu";
  submenu.setAttribute("role", "menu");
  submenu.setAttribute("aria-label", "Playlists");
  const dataset = personalDataset(trigger.dataset);
  const item = personalItemFromPosterMenuDataset(trigger.dataset);
  // Only playlists of the item's type (Movies or TV) and Mixed ones are offered.
  const lists = (Array.isArray(state.personalLists) ? state.personalLists : [])
    .filter((list) => playlistAcceptsItem(list, item));
  const listIds = new Set(customListsForPersonalItem(item).map((list) => String(list.id)));

  if (!lists.length) {
    const empty = document.createElement("div");
    empty.className = "poster-overflow-submenu-empty";
    empty.setAttribute("role", "presentation");
    empty.textContent = playlistItemKind(item) === "tv" ? "No TV or Mixed playlists yet" : "No movie or Mixed playlists yet";
    submenu.appendChild(empty);
  } else {
    for (const list of lists) {
      const listName = list.name || "Untitled playlist";
      const alreadyAdded = listIds.has(String(list.id));
      const action = alreadyAdded ? "remove" : "add";
      const listButton = menuItem("", alreadyAdded ? `Remove from ${listName}` : listName, {
        posterMenuListId: String(list.id || ""),
        posterMenuListAction: action,
        posterMenuListName: listName,
        ...dataset,
      });
      listButton.title = alreadyAdded ? `Remove from ${listName}` : `Add to ${listName}`;
      submenu.appendChild(listButton);
    }
  }

  submenu.appendChild(menuItem("poster-overflow-item-create", "Create a new playlist", {
    posterMenuCreateList: "1",
    ...dataset,
  }));
  return submenu;
}

function positionSubmenu(submenu, trigger) {
  submenu.style.position = "absolute";
  submenu.style.visibility = "hidden";
  document.body.appendChild(submenu);
  const triggerRect = trigger.getBoundingClientRect();
  const submenuRect = submenu.getBoundingClientRect();
  const viewportLeft = window.scrollX;
  const viewportRight = viewportLeft + window.innerWidth;
  const viewportTop = window.scrollY;
  const viewportBottom = viewportTop + window.innerHeight;
  const gutter = 4;
  const edge = 8;
  let left = triggerRect.right + window.scrollX + gutter;
  if (left + submenuRect.width > viewportRight - edge) {
    left = triggerRect.left + window.scrollX - submenuRect.width - gutter;
  }
  const maxLeft = Math.max(viewportLeft + edge, viewportRight - submenuRect.width - edge);
  left = Math.max(viewportLeft + edge, Math.min(left, maxLeft));
  let top = triggerRect.top + window.scrollY;
  const maxTop = Math.max(viewportTop + edge, viewportBottom - submenuRect.height - edge);
  top = Math.max(viewportTop + edge, Math.min(top, maxTop));
  submenu.style.left = `${left}px`;
  submenu.style.top = `${top}px`;
  submenu.style.visibility = "visible";
}

function mountInlineSubmenu(submenu, trigger) {
  if (!openMenu) return;
  const container = openMenu.dropdown;
  const savedNodes = [...container.childNodes];
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "poster-overflow-item poster-overflow-item-back";
  backBtn.textContent = "← Back";
  backBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    restoreInlineSubmenu();
  });
  submenu.classList.add("poster-overflow-submenu--inline");
  container.replaceChildren(backBtn, submenu);
  openMenu.inlineSubmenu = { savedNodes, container };
  openMenu.submenu = submenu;
  openMenu.submenuTrigger = trigger;
  trigger.setAttribute("aria-expanded", "true");
  positionDropdown(container, openMenu.button, false);
}

function toggleCustomListSubmenu(trigger) {
  if (!openMenu) return;
  if (openMenu.submenuTrigger === trigger) {
    closeSubmenu();
    return;
  }
  closeSubmenu();
  // Playlists load only on some routes; a page opened directly (e.g. /movies)
  // has none yet, so load them here and rebuild once they arrive.
  const needsLoad = !state.personalMediaLoadedAt;
  const submenu = needsLoad ? buildLoadingSubmenu() : buildCustomListSubmenu(trigger);
  const inline = isMobileMenuViewport();
  if (inline) {
    mountInlineSubmenu(submenu, trigger);
  } else {
    positionSubmenu(submenu, trigger);
    trigger.setAttribute("aria-expanded", "true");
    openMenu.submenu = submenu;
    openMenu.submenuTrigger = trigger;
  }
  if (!needsLoad) return;
  const menu = openMenu;
  loadPersonalMedia().catch(() => { }).finally(() => {
    if (openMenu !== menu || menu.submenu !== submenu) return;
    const loaded = buildCustomListSubmenu(trigger);
    if (inline && menu.inlineSubmenu) {
      loaded.classList.add("poster-overflow-submenu--inline");
      submenu.replaceWith(loaded);
      menu.submenu = loaded;
      positionDropdown(menu.dropdown, menu.button, false);
    } else {
      submenu.remove();
      positionSubmenu(loaded, trigger);
      menu.submenu = loaded;
    }
  });
}

function buildLoadingSubmenu() {
  const submenu = document.createElement("div");
  submenu.className = "poster-overflow-submenu";
  submenu.setAttribute("role", "menu");
  submenu.setAttribute("aria-label", "Playlists");
  const loading = document.createElement("div");
  loading.className = "poster-overflow-submenu-empty";
  loading.setAttribute("role", "presentation");
  loading.textContent = "Loading playlists...";
  submenu.appendChild(loading);
  return submenu;
}

function deferCloseAfterAction() {
  const menu = openMenu;
  window.setTimeout(() => {
    if (openMenu === menu) closeOpenMenu();
  }, 0);
}

function appendPersonalMenuActions(dropdown, button) {
  const d = button.dataset;
  const personal = personalDataset(d);
  const watchlisted = isWatchlisted(d);
  dropdown.appendChild(menuItem("", watchlisted ? "Remove from watchlist" : "Add to watch list", {
    posterMenuWatchlist: watchlisted ? "remove" : "add",
    ...personal,
  }));
  const listTrigger = menuItem("poster-overflow-item-has-submenu", "Add to playlist", {
    posterMenuCustomList: "1",
    ...personal,
  });
  listTrigger.setAttribute("aria-haspopup", "true");
  listTrigger.setAttribute("aria-expanded", "false");
  dropdown.appendChild(listTrigger);
  if (d.posterMenuPersonalAction && d.posterMenuPersonalAction !== "remove-watchlist") {
    dropdown.appendChild(menuItem("poster-overflow-item-danger", d.posterMenuPersonalRemoveLabel || "Remove", {
      posterMenuPersonalAction: "1",
      personalAction: d.posterMenuPersonalAction,
      personalKey: d.posterMenuPersonalKey || "",
    }));
  }
}

function appendUpNextShowMenuAction(dropdown, button) {
  const d = button.dataset;
  if (d.posterMenuMediaType !== "tv") return;
  const show = {
    title: d.posterMenuUpNextShowTitle || d.posterMenuShowTitle || d.posterMenuTitle || "TV show",
    tmdb_id: d.posterMenuUpNextShowTmdbId || "",
    tvdb_id: d.posterMenuUpNextShowTvdbId || "",
    imdb_id: d.posterMenuUpNextShowImdbId || "",
    poster_url: d.posterMenuUpNextShowPosterUrl || "",
  };
  const selected = isShowInUpNext(show);
  dropdown.appendChild(menuItem(selected ? "poster-overflow-item-danger" : "", selected ? "Remove from up next" : "Add to up next", {
    upNextShowToggle: selected ? "remove" : "add",
    upNextShowTitle: show.title,
    upNextShowTmdbId: show.tmdb_id,
    upNextShowTvdbId: show.tvdb_id,
    upNextShowImdbId: show.imdb_id,
    upNextShowPosterUrl: show.poster_url,
  }));
}

function buildDropdown(button) {
  const d = button.dataset;
  const dropdown = document.createElement("div");
  dropdown.className = "poster-overflow-dropdown";
  dropdown.setAttribute("role", "menu");
  const droppedTemplate = button.parentElement?.querySelector("template[data-dropped-menu-action]");
  const appendDroppedAction = () => {
    if (!droppedTemplate) return;
    const action = droppedTemplate.content.firstElementChild.cloneNode(true);
    action.classList.add("poster-overflow-item-danger");
    action.querySelector("[data-dropped-icon]")?.remove();
    action.dataset.droppedLoaded = "1";
    dropdown.appendChild(action);
    void loadDroppedTitleState(action);
  };

  // A Dropped-only library card has no watch history, so Un-drop is its only action.
  if (d.posterMenuMode === "dropped") {
    appendDroppedAction();
    return dropdown;
  }

  if (d.posterMenuMode === "personal") {
    appendPersonalMenuActions(dropdown, button);
    appendUpNextShowMenuAction(dropdown, button);
    return dropdown;
  }

  if (d.posterMenuMode === "up-next") {
    const mediaType = d.posterMenuUpNextMediaType === "episode" ? "episode" : "movie";
    const isEpisode = mediaType === "episode";
    const queueKind = d.posterMenuUpNextQueueKind === "resume" ? "resume" : "next_up";
    const itemTitle = d.posterMenuUpNextTitle || d.posterMenuTitle || "Untitled";
    const showTitle = d.posterMenuUpNextShowTitle || (isEpisode ? d.posterMenuTitle : "");
    const providerItems = d.posterMenuUpNextProviderItems || "{}";
    if (isEpisode && (d.posterMenuUpNextTmdbId || d.posterMenuUpNextTvdbId || d.posterMenuUpNextImdbId)) {
      dropdown.appendChild(menuItem("", "Up Next options", {
        upNextShowOptions: "1",
        upNextShowTitle: showTitle,
        upNextShowTmdbId: d.posterMenuUpNextTmdbId || "",
        upNextShowTvdbId: d.posterMenuUpNextTvdbId || "",
        upNextShowImdbId: d.posterMenuUpNextImdbId || "",
      }));
    }
    dropdown.appendChild(menuItem("", "Mark watched", {
      upNextMenuWatch: d.posterMenuUpNextWatch || d.posterMenuId || "",
      upNextMediaType: mediaType,
      upNextQueueKind: queueKind,
      upNextTitle: itemTitle,
      season: isEpisode ? d.posterMenuUpNextSeason || "" : "",
      episode: isEpisode ? d.posterMenuUpNextEpisode || "" : "",
      showTitle,
      tmdbId: d.posterMenuUpNextTmdbId || "",
      tvdbId: d.posterMenuUpNextTvdbId || "",
      imdbId: d.posterMenuUpNextImdbId || "",
      episodeTitle: d.posterMenuUpNextEpisodeTitle || "",
      airDate: d.posterMenuUpNextAirDate || "",
      posterUrl: d.posterMenuUpNextPosterUrl || "",
      providerItems,
    }));
    dropdown.appendChild(menuItem("", "Rate", ratingDataset(d, {
      mediaRateMediaType: isEpisode ? "episode" : "movie",
      mediaRateTmdbId: d.posterMenuUpNextTmdbId || "",
      mediaRateTvdbId: d.posterMenuUpNextTvdbId || "",
      mediaRateImdbId: d.posterMenuUpNextImdbId || "",
      mediaRateShowTmdbId: isEpisode ? d.posterMenuUpNextTmdbId || "" : "",
      mediaRateShowTvdbId: isEpisode ? d.posterMenuUpNextTvdbId || "" : "",
      mediaRateShowImdbId: isEpisode ? d.posterMenuUpNextImdbId || "" : "",
      mediaRateEpisodeTmdbId: d.posterMenuUpNextEpisodeTmdbId || "",
      mediaRateEpisodeTvdbId: d.posterMenuUpNextEpisodeTvdbId || "",
      mediaRateEpisodeImdbId: d.posterMenuUpNextEpisodeImdbId || "",
      mediaRateTitle: isEpisode ? d.posterMenuUpNextEpisodeTitle || showTitle || "Untitled" : itemTitle,
      mediaRateShowTitle: showTitle,
      mediaRateSeason: isEpisode ? d.posterMenuUpNextSeason || "" : "",
      mediaRateEpisode: isEpisode ? d.posterMenuUpNextEpisode || "" : "",
      mediaRatePosterUrl: d.posterMenuUpNextPosterUrl || "",
      mediaRateReleaseDate: d.posterMenuUpNextAirDate || "",
    })));
    appendPersonalMenuActions(dropdown, button);
    if (queueKind === "resume" && d.posterMenuUpNextHasProgress === "true") {
      dropdown.appendChild(menuItem("poster-overflow-item-danger", "Clear progress", {
        upNextClear: d.posterMenuUpNextWatch || d.posterMenuId || "",
        upNextMediaType: mediaType,
        upNextTitle: itemTitle,
        upNextShowTitle: showTitle,
        upNextTmdbId: d.posterMenuUpNextTmdbId || "",
        upNextTvdbId: d.posterMenuUpNextTvdbId || "",
        upNextImdbId: d.posterMenuUpNextImdbId || "",
        upNextSeason: isEpisode ? d.posterMenuUpNextSeason || "" : "",
        upNextEpisode: isEpisode ? d.posterMenuUpNextEpisode || "" : "",
        upNextProviderItems: providerItems,
      }));
    }
    appendDroppedAction();
    dropdown.appendChild(menuItem("poster-overflow-item-danger", "Remove from up next", {
      upNextRemove: d.posterMenuUpNextWatch || d.posterMenuId || "",
      upNextMediaType: mediaType,
      upNextQueueKind: queueKind,
      upNextTitle: itemTitle,
      upNextShowTitle: showTitle,
      upNextTmdbId: d.posterMenuUpNextTmdbId || "",
      upNextTvdbId: d.posterMenuUpNextTvdbId || "",
      upNextImdbId: d.posterMenuUpNextImdbId || "",
      upNextSeason: isEpisode ? d.posterMenuUpNextSeason || "" : "",
      upNextEpisode: isEpisode ? d.posterMenuUpNextEpisode || "" : "",
      upNextEpisodeTitle: d.posterMenuUpNextEpisodeTitle || "",
      upNextAirDate: d.posterMenuUpNextAirDate || "",
      upNextPosterUrl: d.posterMenuUpNextPosterUrl || "",
      upNextProviderItems: providerItems,
    }));
    return dropdown;
  }

  if (d.posterMenuMode === "discover") {
    const discoverItem = {
      discoverMediaType: d.posterMenuDiscoverMediaType || "movie",
      discoverTmdbId: d.posterMenuDiscoverTmdbId || "",
      discoverTvdbId: d.posterMenuDiscoverTvdbId || "",
      discoverImdbId: d.posterMenuDiscoverImdbId || "",
      discoverTitle: d.posterMenuDiscoverTitle || d.posterMenuTitle || "",
      discoverPosterUrl: d.posterMenuDiscoverPosterUrl || "",
      discoverReleaseDate: d.posterMenuDiscoverReleaseDate || "",
    };
    dropdown.appendChild(menuItem("", "Mark watched", {
      discoverMarkWatched: "1",
      ...discoverItem,
    }));
    // Seerr knows titles only by their TMDB ID.
    if (state.seerrConfigured && discoverItem.discoverTmdbId) {
      dropdown.appendChild(menuItem("", `Request on Seerr${state.seerrActsFor ? ` as ${state.seerrActsFor}` : ""}`, {
        discoverSeerrRequest: "1",
        ...discoverItem,
      }));
    }
    dropdown.appendChild(menuItem("", "Rate", {
      discoverRate: "1",
      ...discoverItem,
    }));
    dropdown.appendChild(menuItem("poster-overflow-item-danger", "Don't recommend", {
      discoverDontRecommend: "1",
      ...discoverItem,
    }));
    appendPersonalMenuActions(dropdown, button);
    appendUpNextShowMenuAction(dropdown, button);
    return dropdown;
  }

  dropdown.appendChild(menuItem("media-edit-date-btn", "Edit watch date", {
    editId: d.posterMenuId,
    watchedAt: d.posterMenuWatchedAt || "",
  }));
  dropdown.appendChild(menuItem("media-fix-match-btn", "Fix match", {
    editId: d.posterMenuId,
    title: d.posterMenuTitle || "",
    mediaType: d.posterMenuMediaType || "movie",
    gridOrigin: d.posterMenuGrid || "",
  }));
  dropdown.appendChild(menuItem("", "Rate", ratingDataset(d)));
  appendPersonalMenuActions(dropdown, button);
  appendUpNextShowMenuAction(dropdown, button);
  appendDroppedAction();
  dropdown.appendChild(menuItem("poster-overflow-item-danger", "Mark unwatched", {
    unwatchId: d.posterMenuId,
    unwatchKind: d.posterMenuKind || "item",
    unwatchLabel: d.posterMenuLabel || "",
    showTitle: d.posterMenuShowTitle || "",
    gridOrigin: d.posterMenuGrid || "",
  }));

  return dropdown;
}

function positionDropdown(dropdown, button, append = true) {
  // Set position: absolute (and hide) before appending/measuring - body is a
  // flex column with stretch-aligned children, so an in-flow flex item would
  // measure at the full body width instead of its own compact width, which
  // throws off the right-edge clamp below and pins the menu to the left.
  dropdown.style.position = "absolute";
  dropdown.style.visibility = "hidden";
  if (append || !dropdown.isConnected) document.body.appendChild(dropdown);
  const rect = button.getBoundingClientRect();
  const dropdownRect = dropdown.getBoundingClientRect();
  const edge = 8;
  const gap = 4;
  const viewportLeft = window.scrollX;
  const viewportRight = viewportLeft + window.innerWidth;
  const viewportTop = window.scrollY;
  const viewportBottom = viewportTop + window.innerHeight;
  // Clamp horizontally to the visible viewport (never documentElement.scrollWidth).
  const maxLeft = Math.max(viewportLeft + edge, viewportRight - dropdownRect.width - edge);
  const left = Math.min(
    Math.max(viewportLeft + edge, rect.left + window.scrollX),
    maxLeft,
  );
  // Open below when it fits; otherwise flip above if there is more room above,
  // and clamp vertically inside the visible viewport.
  const spaceBelow = window.innerHeight - rect.bottom - edge - gap;
  const spaceAbove = rect.top - edge - gap;
  let top = rect.bottom + window.scrollY + gap;
  if (dropdownRect.height > spaceBelow && spaceAbove > spaceBelow) {
    top = rect.top + window.scrollY - dropdownRect.height - gap;
  }
  const maxTop = Math.max(viewportTop + edge, viewportBottom - dropdownRect.height - edge);
  top = Math.min(Math.max(viewportTop + edge, top), maxTop);
  dropdown.style.left = `${left}px`;
  dropdown.style.top = `${top}px`;
  dropdown.style.visibility = "visible";
}

// A cold dashboard has no detail listener yet. Deliver the original click
// directly after loading, without redispatching it to other document handlers.
let pendingDetailAction = 0;
export async function forwardPosterDetailAction(event, setMessage) {
  const request = ++pendingDetailAction;
  if (isRouteModuleLoaded("media-detail-events")) return;
  const { href } = window.location;
  const { token } = state;
  const tenant = currentTenantCacheKey();
  const current = () => request === pendingDetailAction && href === window.location.href
    && token === state.token && tenant === currentTenantCacheKey();
  try {
    const detail = await loadRouteModule("media-detail-events");
    if (current()) await detail.handleMediaDetailClick(event);
  } catch (error) {
    if (current()) setMessage(error.message, "error");
  }
}

export function initPosterOverflowMenu(setMessage = () => {}) {
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const toggle = target?.closest(".poster-overflow-btn");
    if (toggle) {
      event.preventDefault();
      event.stopPropagation();
      const reopening = openMenu?.button === toggle;
      closeOpenMenu();
      if (reopening) return;
      const dropdown = buildDropdown(toggle);
      positionDropdown(dropdown, toggle);
      toggle.setAttribute("aria-expanded", "true");
      toggle.classList.add("is-open");
      openMenu = {
        dropdown,
        button: toggle,
        submenu: null,
        submenuTrigger: null,
        inlineSubmenu: null,
        actionPending: false,
        keepOpen: false,
        actionButton: null,
        openScrollX: window.scrollX,
        openScrollY: window.scrollY,
      };
      return;
    }

    if (!openMenu) return;
    const submenuTrigger = target?.closest("[data-poster-menu-custom-list]");
    if (submenuTrigger && submenuTrigger.closest(".poster-overflow-dropdown") === openMenu.dropdown) {
      event.preventDefault();
      event.stopPropagation();
      toggleCustomListSubmenu(submenuTrigger);
      return;
    }

    if (openMenu.submenu && target?.closest(".poster-overflow-submenu") === openMenu.submenu) {
      if (target.closest("[data-poster-menu-list-id]")) {
        // The app-level delegated handler performs the request and keeps the
        // menu open while the selected list item changes to Saving…/Added.
        setPosterOverflowMenuActionPending(target.closest("[data-poster-menu-list-id]"), true);
        return;
      }
      if (target.closest("[data-poster-menu-create-list]")) {
        // The app-level delegated handler opens a dialog. Defer this cleanup
        // so that handler can still read the portaled button dataset.
        deferCloseAfterAction();
        return;
      }
      closeOpenMenu();
      return;
    }

    if (target?.closest(".poster-overflow-dropdown") === openMenu.dropdown) {
      const droppedAction = target.closest("[data-plekt-dropped-title-action]");
      if (droppedAction) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!droppedAction.disabled) {
          // Drop dissolves its rail card; Un-drop dissolves the card in the Dropped-only list.
          const dropping = droppedAction.getAttribute("aria-pressed") !== "true";
          // Opening this menu while another Un-drop is saving can briefly look enabled;
          // do not start a dissolve the action handler will reject.
          if (!dropping && isDroppedUnDropBusy()) return;
          const card = droppedCardForAction(droppedAction, dropping);
          closeOpenMenu();
          const undoDissolve = dissolveDroppedCard(card);
          const removal = takeDroppedShowFromUpNext(card);
          void handleDroppedTitleAction(droppedAction).then((saved) => {
            if (saved) return;
            returnDroppedShowToUpNext(removal);
            undoDissolve();
          });
        }
        return;
      }
      const watchlistAction = target.closest("[data-poster-menu-watchlist]");
      if (watchlistAction) {
        // The app-level delegated handler performs the request and keeps the
        // menu open while the action changes to Saving…/Added or Removing…/Removed.
        setPosterOverflowMenuActionPending(watchlistAction, true);
        return;
      }
      if (target.closest(".media-edit-date-btn, .media-fix-match-btn, [data-unwatch-id], [data-up-next-show-add]")) {
        void forwardPosterDetailAction(event, setMessage);
      }
      closeOpenMenu();
      return;
    }
    closeOpenMenu();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && openMenu) closeOpenMenu();
  });

  const closeMenuOnViewportChange = (event) => {
    if (openMenu?.actionPending || openMenu?.keepOpen) return;
    // Ignore scrolling inside the menu itself or tiny mobile touch bounce.
    if (event?.type === "scroll") {
      if (event.target instanceof Element && (openMenu?.dropdown?.contains(event.target) || openMenu?.submenu?.contains(event.target))) {
        return;
      }
      if (openMenu && event.target === document) {
        const dx = Math.abs(window.scrollX - (openMenu.openScrollX ?? window.scrollX));
        const dy = Math.abs(window.scrollY - (openMenu.openScrollY ?? window.scrollY));
        if (dx < 8 && dy < 8) return;
      }
    }
    closeOpenMenu();
  };
  window.addEventListener("resize", closeMenuOnViewportChange);
  // Any scroll (including a card row's own horizontal scroll container)
  // invalidates the button's captured position, so close rather than drift.
  document.addEventListener("scroll", closeMenuOnViewportChange, true);
}
