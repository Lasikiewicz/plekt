import { state } from "./state.js?v=2.8.0.0.12";

// Load on hover for Explorer and History cards. When the pointer rests on a card that
// opens a detail page for a moment, its full TMDB details are requested so the detail
// page can open with them warm. Only cards that navigate are warmed: folder cards (no
// href or data-show-href) are skipped.
const HOVER_PREFETCH_DELAY_MS = 100;
const CARD_SELECTOR = "[data-prefetch-type][href], [data-prefetch-type][data-show-href]";

let hoverTimer = 0;
let hoveredCard = null;
let fetchDetails = null;

function scheduleHoverPrefetch(card) {
  if (card === hoveredCard) return;
  window.clearTimeout(hoverTimer);
  hoverTimer = 0;
  hoveredCard = card;
  if (!card || !state.token || !fetchDetails) return;
  hoverTimer = window.setTimeout(() => {
    hoverTimer = 0;
    if (hoveredCard !== card || !card.isConnected) return;
    const mediaType = card.dataset.prefetchType;
    const title = card.dataset.prefetchTitle;
    if (!mediaType || !title) return;
    // Full (not light) request: the detail page needs complete data. `immediate` keeps
    // it out of the background batch so the warm-up is not held behind prefetch work.
    fetchDetails(mediaType, card.dataset.prefetchTmdb || undefined, title, undefined, { immediate: true })
      ?.catch?.(() => {});
  }, HOVER_PREFETCH_DELAY_MS);
}

// `fetchTmdbDetails` is passed in by explorer.js, which owns the callback wiring.
export function initExplorerHoverPrefetch({ panels, fetchTmdbDetails }) {
  fetchDetails = fetchTmdbDetails;
  for (const panel of panels) {
    if (!panel || panel.dataset.hoverPrefetchBound) continue;
    panel.dataset.hoverPrefetchBound = "1";
    // pointerover fires for mouse and for the first touch, before any click.
    panel.addEventListener("pointerover", (event) => {
      const card = event.target instanceof Element ? event.target.closest(CARD_SELECTOR) : null;
      scheduleHoverPrefetch(card && panel.contains(card) ? card : null);
    }, { passive: true });
  }
}
