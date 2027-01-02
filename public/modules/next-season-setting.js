// The switch for next-season offers, in Settings > General, where every user has their own.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";

const byId = (id) => document.getElementById(id);

async function save(box) {
  const status = byId("nextSeasonsStatus");
  const { activeUser } = state.currentUser || {};
  const wanted = box.checked;
  box.disabled = true;
  status.textContent = "";
  let saved = null;
  try {
    const response = await fetch("/api/config", { method: "POST", headers: { "Content-Type": "application/json", ...buildAuthHeaders(state.token) }, body: JSON.stringify({ requests: { nextSeasons: wanted } }) });
    // A refusal has no config.
    saved = (await response.json()).config?.requests;
  } catch { /* said below */ }
  box.disabled = false;
  // Another account was opened meanwhile, and the switch shows theirs.
  if (activeUser !== state.currentUser?.activeUser) return;
  if (saved) state.savedConfig = { ...state.savedConfig, requests: saved };
  else status.textContent = "Plekt could not save this. Try again in a moment.";
  renderNextSeasonSetting();
  box.focus({ preventScroll: true });
}

/** Shows the saved choice. Without a Seerr to request on there is nothing to choose. */
export function renderNextSeasonSetting() {
  const box = byId("nextSeasonsSwitch");
  if (!box) return;
  byId("nextSeasonsSetting").hidden = !state.seerrConfigured;
  if (!box.disabled) box.checked = state.savedConfig?.requests?.nextSeasons !== false;
  // Assigned, so it is never there twice.
  box.onchange = () => void save(box);
}

document.addEventListener("plekt:seerr-access", renderNextSeasonSetting);
