import { state } from "./state.js?v=2.8.0.0.12";

// Phone (760px and under) search: the dashboard search icon opens the search box under
// the top bar, and the four search tabs each show one type of result.
const PHONE_QUERY = "(max-width: 760px)";

export function initMobileSearch({ renderSearchPage }) {
  document.querySelectorAll(".search-filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      // On phones a tab shows only its own type, and tapping the open tab again returns
      // to the two-column Movies and TV Shows view (the All tab is hidden there).
      const onPhone = window.matchMedia(PHONE_QUERY).matches;
      const filter = onPhone && state.searchFilter === btn.dataset.filter ? "all" : btn.dataset.filter;
      document.querySelectorAll(".search-filter-btn").forEach((b) => b.classList.toggle("active", b.dataset.filter === filter));
      state.searchFilter = filter;
      renderSearchPage();
    });
  });

  const toggle = document.getElementById("mobileSearchToggle");
  const sideNav = document.querySelector(".topnav");
  let ignoreScrollUntil = 0;
  const closeMobileSearch = () => {
    if (!sideNav?.classList.contains("mobile-search-open")) return;
    sideNav.classList.remove("mobile-search-open");
    toggle?.classList.remove("active");
    toggle?.setAttribute("aria-expanded", "false");
    toggle?.setAttribute("aria-label", "Open search");
  };
  toggle?.addEventListener("click", () => {
    if (!sideNav) return;
    const onSearchView = Boolean(document.querySelector('.page-shell[data-active-view="search"]'));
    if (onSearchView) {
      const hidden = sideNav.classList.contains("mobile-search-scrolled");
      if (hidden && sideNav.classList.contains("nav-open")) document.getElementById("hamburgerButton")?.click();
      sideNav.classList.toggle("mobile-search-scrolled", !hidden);
      toggle.classList.toggle("active", hidden);
      toggle.setAttribute("aria-expanded", String(hidden));
      toggle.setAttribute("aria-label", hidden ? "Close search" : "Open search");
      if (hidden) {
        ignoreScrollUntil = Date.now() + 350;
        document.getElementById("globalSearchInput")?.focus();
      }
      return;
    }
    const open = !sideNav.classList.contains("mobile-search-open");
    // An open menu would sit over the search box and results, so the hamburger closes it first.
    if (open && sideNav.classList.contains("nav-open")) document.getElementById("hamburgerButton")?.click();
    sideNav.classList.toggle("mobile-search-open", open);
    toggle.classList.toggle("active", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close search" : "Open search");
    if (open) {
      ignoreScrollUntil = Date.now() + 350;
      document.getElementById("globalSearchInput")?.focus();
    }
  });

  // Hide the phone search box with an upward transition when clicking outside it or scrolling.
  document.addEventListener("click", (event) => {
    if (!window.matchMedia(PHONE_QUERY).matches) return;
    if (event.target.closest?.(".global-search") || event.target.closest?.("#mobileSearchToggle")) return;
    closeMobileSearch();
    if (sideNav && document.querySelector('.page-shell[data-active-view="search"]')) {
      sideNav.classList.add("mobile-search-scrolled");
    }
  });
  // Capture phase catches scroll events from inner containers as well as window.
  document.addEventListener("scroll", (event) => {
    if (!window.matchMedia(PHONE_QUERY).matches) return;
    if (Date.now() < ignoreScrollUntil) return;
    if (event.target?.closest?.(".global-search")) return;
    closeMobileSearch();
    const el = event.target;
    const scrollTop = el === document ? (window.scrollY || document.documentElement.scrollTop || 0) : (el?.scrollTop || 0);
    if (sideNav) {
      sideNav.classList.toggle("mobile-search-scrolled", scrollTop > 12);
    }
  }, { capture: true, passive: true });
}
