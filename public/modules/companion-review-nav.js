// The Companion review entry in the sidebar: shown only while items are waiting. What may only have been started has no number.
import { buildAuthHeaders } from "./auth.js?v=2.7.1.2.7";
import { currentTenantCacheKey, state } from "./state.js?v=2.7.1.2.7";

export function setCompanionReviewCount(value, unfinished = 0) {
  state.companionReviewCount = Math.max(Number(value) || 0, 0);
  const button = document.querySelector("#companionReviewButton");
  if (!button) return;
  const count = state.companionReviewCount;
  button.classList.toggle("hidden", !state.token || !(count || unfinished));
  button.setAttribute("aria-label", count ? `Companion review - ${count} item${count === 1 ? "" : "s"} waiting` : "Companion review - titles you may not have finished");
  const badge = document.querySelector("#companionReviewCount");
  badge.textContent = count > 999 ? "999+" : String(count);
  badge.classList.toggle("hidden", !count);
}

export async function loadCompanionReviewSummary() {
  if (!state.token) return setCompanionReviewCount(0);
  const user = currentTenantCacheKey();
  const response = await fetch("/api/companion-review?summary=1", { cache: "no-store", headers: buildAuthHeaders(state.token) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Companion review failed with ${response.status}`);
  if (state.token && currentTenantCacheKey() === user) setCompanionReviewCount(body.total, body.unfinished);
  return undefined;
}
