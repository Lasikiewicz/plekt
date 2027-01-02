import { slug, isStackedDetail } from "./utils.js?v=2.8.0.0.13";
import { state, elements, PERSONAL_MEDIA_VIEWS } from "./state.js?v=2.8.0.0.13";
import { advancedSwitchShown } from "./settings-advanced.js?v=2.8.0.0.13";

// The phone detail styles reach DETAIL_STACKED_MAX on movie and show pages only. Elsewhere this class
// keeps them to phone widths.
const phoneQuery = globalThis.window?.matchMedia?.("(max-width: 640px)");
function syncStackedDetail() {
  const { classList } = document.body;
  const titlePage = classList.contains("media-detail-active") && !classList.contains("person-detail-active");
  classList.toggle("stacked-detail-off", !titlePage && !window.matchMedia("(max-width: 640px)").matches);
}
phoneQuery?.addEventListener?.("change", syncStackedDetail);

export function isPersonalMediaView(view) {
  return PERSONAL_MEDIA_VIEWS.includes(view);
}
function settingsTopbarTitle() {
  const route = state.activeSettingsRoute;
  if (route?.title === "Settings overview") return "Settings";
  const crumbs = ["Settings", route?.groupLabel, route?.title || "Overview"].filter(Boolean);
  return crumbs.join(" - ");
}

export function renderPageTopbar(syncTopbarControlsMenuState) {
  if (!elements.pageTopbar) return;

  const path = window.location.pathname;
  const query = new URLSearchParams(window.location.search);
  const isPersonDetail = path.startsWith("/person/");
  const isInlineDetail = state.mediaDetailInline || isPersonDetail;
  const isMobile = window.matchMedia("(max-width: 640px)").matches;
  const isMobileTopbar = window.matchMedia("(max-width: 760px)").matches;
  document.body.classList.toggle("media-detail-active", isInlineDetail);
  document.body.classList.toggle("person-detail-active", isPersonDetail);
  syncStackedDetail();
  const controlGroups = [
    elements.explorerTopbarControls,
    elements.historyTopbarControls,
    elements.searchTopbarControls,
    elements.statsTopbarControls,
    elements.upcomingTopbarControls,
    elements.discoverTopbarControls,
    elements.personalMediaTopbarControls,
    elements.requestsTopbarControls,
    elements.settingsAdvancedBar,
    elements.settingsSubMenu,
  ].filter(Boolean);
  let title = "Dashboard";
  let subtitle = "Overview";
  let activeControls = null;
  // On phones the search tabs sit at the top of the results, not in the tune menu.
  let searchTabsInline = false;

  if (state.activeView === "explorer") {
    const mode = state.explorerMode === "shows" ? "shows" : "movies";
    title = mode === "shows" ? "TV Shows" : "Movies";
    if (isInlineDetail) {
      if (mode === "shows" && state.activeShowModalKey) {
        const activeShow = state.showsRaw?.find(s => slug(s.title) === state.activeShowModalKey);
        if (activeShow?.title) title = `TV Shows - ${activeShow.title}`;
      } else if (mode === "shows" && state.activeShowModalTitle) {
        title = `TV Shows - ${state.activeShowModalTitle}`;
      } else if (mode === "movies" && state.activeMovieModalId) {
        const activeMovie =
          state.history?.find(h => h.id === state.activeMovieModalId) ||
          state.moviesRaw?.find(movie => String(movie.id) === String(state.activeMovieModalId));
        if (activeMovie?.title) title = `Movies - ${activeMovie.title}`;
      }
    } else {
      title = `${title} - ${state.savedConfig?.plex?.username || "Watched history library"}`;
    }
    subtitle = "";
    activeControls = isInlineDetail ? null : elements.explorerTopbarControls;
  } else if (state.activeView === "history") {
    title = "Watch History";
    subtitle = "";
    activeControls = elements.historyTopbarControls;
  } else if (state.activeView === "syncActivity") {
    title = "Sync Activity";
    subtitle = "";
    activeControls = null;
  } else if (state.activeView === "manualWatchReview") {
    title = "Manual Watch review";
    subtitle = "";
    activeControls = null;
  } else if (state.activeView === "companionReview") {
    title = "Companion review";
    subtitle = "";
    activeControls = null;
  } else if (state.activeView === "initialSync") {
    title = "Initial sync";
    subtitle = "";
    activeControls = null;
  } else if (state.activeView === "stats") {
    title = "Stats";
    subtitle = "";
    activeControls = elements.statsTopbarControls;
  } else if (state.activeView === "upcoming") {
    title = "Upcoming";
    subtitle = "";
    activeControls = elements.upcomingTopbarControls;
  } else if (state.activeView === "discover") {
    title = "Discover";
    subtitle = "";
    activeControls = elements.discoverTopbarControls;
  } else if (isPersonalMediaView(state.activeView)) {
    title = state.activeView === "ratings"
      ? "Ratings"
      : state.activeView === "playlists"
        ? "Playlists"
        : "Watchlist";
    subtitle = "";
    activeControls = elements.personalMediaTopbarControls;
  } else if (state.activeView === "requests") {
    title = "Requests";
    subtitle = "";
    activeControls = elements.requestsTopbarControls;
  } else if (state.activeView === "settings") {
    title = settingsTopbarTitle();
    subtitle = "";
    activeControls = advancedSwitchShown() ? elements.settingsAdvancedBar : null;
  } else if (state.activeView === "about") {
    title = "About";
    subtitle = "Product details, integrations, and privacy";
    activeControls = null;

  } else if (state.activeView === "search") {
    const searchQuery = state.searchQuery || query.get("q") || "";
    title = searchQuery
      ? `Search Results for "${searchQuery}" - Local and global database search results`
      : "Search Results - Local and global database search results";
    subtitle = "";
    searchTabsInline = isMobileTopbar;
    activeControls = searchTabsInline ? null : elements.searchTopbarControls;
  } else if (state.activeView === "setup") {
    title = "Initial Setup";
    subtitle = "";
    activeControls = null;
  }

  if (isPersonDetail && state.personProfileName) {
    title = state.personProfileName;
    subtitle = "";
  }

  const usePageOptionsMenu = Boolean(activeControls && isMobileTopbar && !isInlineDetail);

  if (elements.explorerTitle) elements.explorerTitle.textContent = title;
  if (elements.explorerSubtitle) {
    elements.explorerSubtitle.textContent = subtitle;
    elements.explorerSubtitle.classList.toggle("hidden", !subtitle);
  }

  elements.pageTopbarOnboardingButton?.classList.toggle(
    "hidden",
    !(state.activeView === "settings" && state.activeSettingsRoute?.group === "tools"),
  );

  const backButton = document.querySelector("#explorerBackButton");
  backButton?.classList.toggle("hidden", !isInlineDetail);

  const mobileSettingsNav = document.getElementById("mobileSettingsNav");
  const showMobileSettingsNav = state.activeView === "settings" && isMobileTopbar;
  mobileSettingsNav?.classList.toggle("hidden", !showMobileSettingsNav);
  const mobileSettingsBack = document.getElementById("mobileSettingsBackButton");
  mobileSettingsBack?.classList.toggle("hidden", !(showMobileSettingsNav && state.activeSettingsRoute?.kind === "task"));

  document.body.classList.toggle("page-controls-options-active", usePageOptionsMenu);
  if (elements.topbarControlsMenu && elements.pageTopbarActions) {
    if (!usePageOptionsMenu && elements.topbarControlsMenu.parentElement !== elements.pageTopbarActions) {
      elements.pageTopbarActions.insertBefore(elements.topbarControlsMenu, elements.pageTopbarActions.firstChild);
    }
    elements.topbarControlsMenu.classList.toggle("hidden", !usePageOptionsMenu);
    const controlGroupId = usePageOptionsMenu ? activeControls.id : "";
    if (!usePageOptionsMenu || elements.topbarControlsMenu.dataset.controlsFor !== controlGroupId) {
      elements.topbarControlsMenu.removeAttribute("open");
    }
    if (usePageOptionsMenu) {
      elements.topbarControlsMenu.dataset.controlsFor = controlGroupId;
    } else {
      delete elements.topbarControlsMenu.dataset.controlsFor;
    }
  }

  for (const group of controlGroups) {
    restoreTopbarControlGroup(group);
    group.classList.add("hidden");
  }
  if (searchTabsInline && elements.searchTopbarControls) {
    document.getElementById("searchViewLoading")?.before(elements.searchTopbarControls);
    elements.searchTopbarControls.classList.remove("hidden");
  }

  if (!isMobile && state.activeView === "settings" && elements.settingsSubMenu) {
    elements.settingsSubMenu.classList.remove("hidden");
  }

  const mediaDetailActions = document.getElementById("mediaDetailActions");
  // The detail action manager moves Options into the title row on phones.
  // Keep it there when syncing the rest of the topbar because the original
  // toolbar row is hidden at that viewport size.
  const keepMediaActionsInline = isInlineDetail && (isPersonDetail ? isMobile : isStackedDetail()) &&
    mediaDetailActions?.parentElement?.classList.contains("page-topbar-title");
  if (elements.pageTopbarActions) {
    if (usePageOptionsMenu && elements.topbarControlsMenu && elements.topbarControlsPanel) {
      const titleContainer = elements.pageTopbar?.querySelector(".page-topbar-title");
      if (titleContainer && elements.topbarControlsMenu.parentElement !== titleContainer) {
        titleContainer.appendChild(elements.topbarControlsMenu);
      }
      elements.topbarControlsPanel.appendChild(activeControls);
      activeControls.classList.remove("hidden");
    } else if (activeControls) {
      const targetNextSibling = mediaDetailActions || null;
      if (activeControls.parentElement !== elements.pageTopbarActions || activeControls.nextSibling !== targetNextSibling) {
        elements.pageTopbarActions.insertBefore(activeControls, targetNextSibling);
      }
      activeControls.classList.remove("hidden");
    }
    if (mediaDetailActions && mediaDetailActions.parentElement !== elements.pageTopbarActions && !keepMediaActionsInline) {
      elements.pageTopbarActions.appendChild(mediaDetailActions);
    }
  }
  syncTopbarControlsMenuState();
  const hasVisibleTopbarAction = Boolean(
    usePageOptionsMenu
    || showMobileSettingsNav
    || (activeControls && !activeControls.classList.contains("hidden"))
    // The row is hidden while empty, so a control inside it has no client rects and the
    // check below would never see it. Read the toggle state directly instead.
    || Boolean(elements.pageTopbarOnboardingButton && !elements.pageTopbarOnboardingButton.classList.contains("hidden"))
    || Array.from(elements.pageTopbarActions?.querySelectorAll("button, a, input, select, [role='button']") || [])
      .some((control) => (
        !control.closest(".hidden") && getComputedStyle(control).display !== "none" && control.getClientRects().length > 0
      )),
  );
  const hasVisibleBackAction = isInlineDetail && backButton && !backButton.classList.contains("hidden");
  elements.pageTopbar.classList.toggle("page-topbar--empty", !hasVisibleTopbarAction && !hasVisibleBackAction);
}

function restoreTopbarControlGroup(group) {
  if (!group) return;
  if (group.id === "sidebarSettingsMenu") {
    const settingsButton = document.querySelector('[data-view="settings"]');
    if (settingsButton && (group.parentElement !== settingsButton.parentElement || settingsButton.nextElementSibling !== group)) {
      settingsButton.after(group);
    }
    return;
  }
  if (elements.topbarControlsPanel?.contains(group) && elements.pageTopbarActions) {
    const mediaDetailActions = document.getElementById("mediaDetailActions");
    elements.pageTopbarActions.insertBefore(group, mediaDetailActions || null);
  }
}
