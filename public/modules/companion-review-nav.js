// The Companion review entry in the sidebar: shown only while items are waiting.
import { buildAuthHeaders } from "./auth.js?v=2.7.1.2.3";
import { currentTenantCacheKey, state } from "./state.js?v=2.7.1.2.3";

export function setCompanionReviewCount(value) {
  state.companionReviewCount = Math.max(Number(value) || 0, 0);
  const button = document.querySelector("#companionReviewButton");
  if (!button) return;
  const count = state.companionReviewCount;
  button.classList.toggle("hidden", !state.token || !count);
  button.setAttribute("aria-label", `Companion review - ${count} item${count === 1 ? "" : "s"} waiting`);
  document.querySelector("#companionReviewCount").textContent = count > 999 ? "999+" : String(count);
}

export async function loadCompanionReviewSummary() {
  if (!state.token) return setCompanionReviewCount(0);
  const user = currentTenantCacheKey();
  const response = await fetch("/api/companion-review?summary=1", { cache: "no-store", headers: buildAuthHeaders(state.token) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Companion review failed with ${response.status}`);
  if (state.token && currentTenantCacheKey() === user) setCompanionReviewCount(body.total);
  return undefined;
}
