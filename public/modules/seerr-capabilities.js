// Core module: asked for on every page load, so it stays out of the larger Seerr route module.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { isDemoMode } from "./utils.js?v=2.8.0.0.13";

const RETRY_MS = 30 * 1000;
let running = null;
let askedAt = 0;

/** The account this page was loaded for. Another tab can open a different one, which the server then refuses. */
export const seerrPageAccount = () => String(state.currentUser?.activeUser || "").trim().toLowerCase();

/** What a request says about the page it was sent from. */
export const seerrPageFields = () => ({ account: seerrPageAccount(), connection: state.seerrConnection });

/**
 * Takes over which Seerr the open account uses: `mode` is own, shared, unmatched or none. An answer about
 * another account is ignored. Called without one when nobody is signed in.
 */
export function applySeerrAccess(access = null) {
  if (access && seerrPageAccount() && access.account !== seerrPageAccount()) return false;
  const changed = state.seerrConnection !== (access?.connection || "");
  // The demo refuses every Seerr call, so its pages do not ask.
  state.seerrMode = isDemoMode() ? "" : access?.mode || "";
  state.seerrConnection = access?.connection || "";
  state.seerrActsFor = access?.actsFor || "";
  // Whether this account can request at all. Availability is shown either way.
  state.seerrConfigured = ["own", "shared"].includes(state.seerrMode);
  document.querySelector('.nav-tab[data-view="requests"]')?.classList.toggle("hidden", !state.seerrConfigured);
  if (changed) {
    state.seerrCapabilitiesKnown = false;
    state.seerrSupports4k = { movie: false, tv: false };
    document.dispatchEvent(new CustomEvent("plekt:seerr-access"));
  }
  return true;
}

/** Reads whether this account can ask for 4K, on page load. `changed` also asks which Seerr it uses, after the settings were saved. */
export function refreshSeerrCapabilities({ changed = false } = {}) {
  if (running && changed) return running.catch(() => null).then(() => refreshSeerrCapabilities({ changed }));
  running ??= readCapabilities(changed).finally(() => { running = null; });
  return running;
}

/** For pages that need the answer when no page load asked for it, or the last try failed. */
export function ensureSeerrCapabilities() {
  if (!state.seerrConfigured || state.seerrCapabilitiesKnown || running || Date.now() - askedAt < RETRY_MS) return;
  refreshSeerrCapabilities().catch(() => null);
}

async function readCapabilities(changed) {
  let body = {};
  const askedThrough = state.seerrConnection;
  askedAt = Date.now();
  try {
    if (state.seerrConfigured || changed) {
      const response = await fetch(`/api/seerr/status?account=${encodeURIComponent(seerrPageAccount())}`, { headers: buildAuthHeaders(state.token) });
      body = await response.json();
      // The page may have learned of a newer connection while this was being asked.
      const isLate = body.seerr?.connection !== state.seerrConnection && askedThrough !== state.seerrConnection;
      if (body.seerr && (isLate || !applySeerrAccess(body.seerr))) body = {};
    }
  } finally {
    state.seerrCapabilitiesKnown = body.ok === true;
    state.seerrSupports4k = { movie: Boolean(body.capabilities?.movie4k), tv: Boolean(body.capabilities?.tv4k) };
    document.dispatchEvent(new CustomEvent("plekt:seerr-capabilities"));
  }
}
