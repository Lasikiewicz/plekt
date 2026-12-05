// Plays the shared dashboard exit animation on a Manual Watch review card
// before the page re-renders without it. Resolves immediately when there is no
// card, or when the user prefers reduced motion; the timeout is a safety net if
// animationend never fires (hidden tab, animation disabled by CSS).
const EXIT_CLASS = "dashboard-card-exit";
const EXIT_MS = 200;

export function animateReviewCardOut(card, { win = typeof window === "undefined" ? null : window } = {}) {
  if (typeof card?.classList?.add !== "function" || !win) return Promise.resolve();
  if (win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      card.removeEventListener?.("animationend", finish);
      resolve();
    };
    card.classList.add(EXIT_CLASS);
    card.addEventListener?.("animationend", finish, { once: true });
    (win.setTimeout || globalThis.setTimeout)(finish, EXIT_MS + 80);
  });
}

// Undo the exit styling when the action fails and the card stays on the page.
export function cancelReviewCardExit(card) {
  card?.classList?.remove?.(EXIT_CLASS);
}
