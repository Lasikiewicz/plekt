// Browser Back and Forward move between setup steps, and a narrow screen keeps the current step in view in the strip.
import { state } from "./state.js?v=2.8.0.0.13";

export function createSetupHistory({ currentStep, showStep }) {
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("popstate", () => {
      const step = history.state?.setupStep;
      if (window.location.pathname === "/setup" && step && step !== currentStep()) showStep(step);
    });
  }
  return {
    /** Call before the step changes from `from` to `to`: the entry being left remembers its step. */
    record(from, to) {
      if (typeof history === "undefined" || window.location.pathname !== "/setup" || from === to) return;
      const index = history.state?.index || 0;
      history.replaceState({ ...history.state, index, setupStep: from }, "", "/setup");
      history.pushState({ index: index + 1, setupStep: to }, "", "/setup");
      state.internalHistoryCount = index + 1;
    },
  };
}

// Only the strip scrolls; scrollIntoView() would move the page too.
export function showCurrentSetupStep(root) {
  const strip = root?.querySelector?.(".setup-progress");
  const active = strip?.querySelector(".setup-progress-step.active");
  if (!active || strip.scrollWidth <= strip.clientWidth) return;
  const from = strip.getBoundingClientRect();
  const to = active.getBoundingClientRect();
  strip.scrollLeft += to.left - from.left - (from.width - to.width) / 2;
}
