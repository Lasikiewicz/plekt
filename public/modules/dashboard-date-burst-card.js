// Dashboard card for a burst of watches dated only the day they were imported (a Silo or tracker import with
// no real dates). Offers to re-date the whole burst at once. Talks to GET /api/dashboard/import-date-bursts and
// POST .../redate (server/src/utils/importDateBursts.js). Plekt-only: nothing is sent to media apps or trackers.
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, escapeAttribute, isDemoMode, storageGet, storageSet } from "./utils.js?v=2.8.0.0.12";

const SOURCE_LABELS = { silo_import: "Silo", simkl_import: "Simkl", trakt_import: "Trakt", tautulli_import: "Tautulli", netflix_import: "Netflix", plex_import: "Plex", emby_import: "Emby", jellyfin_import: "Jellyfin" };
const NOT_NOW_KEY = "plekt:date-burst-not-now";
let requestSerial = 0;
let bound = false;
let busyId = "";
let resultText = "";
let resultTimer = null;
export const RESULT_VISIBLE_MS = 6000;

// The result line is a confirmation, not a standing notice: it goes after a few seconds.
function scheduleResultClear() {
  clearTimeout(resultTimer);
  resultTimer = setTimeout(() => { resultText = ""; load(); }, RESULT_VISIBLE_MS);
}

export const sourceLabel = (source) => SOURCE_LABELS[source] || String(source || "an import").replace(/_import$/, "").replace(/_/g, " ");

export function formatBurstDay(day) {
  const time = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(time) ? new Date(time).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : String(day || "");
}

function notNowIds() {
  try { return new Set(JSON.parse(storageGet(NOT_NOW_KEY) || "[]")); } catch { return new Set(); }
}

// The first burst that has not been put off, or null.
export function dateBurstModel(bursts = [], hidden = new Set()) {
  const burst = (bursts || []).find((entry) => entry && entry.count > 0 && !hidden.has(entry.id));
  if (!burst) return null;
  const label = sourceLabel(burst.source);
  const what = burst.count === 1 ? "watch" : "watches";
  return {
    id: burst.id,
    hasEpisodes: burst.episodes > 0,
    title: "Some watch dates look like import dates",
    message: `${burst.count} ${what} from ${label} are dated ${formatBurstDay(burst.day)}, the day they were imported, so Last Played hides them. Pick a date to give all of them.`,
  };
}

export function dateBurstHtml(model, { busy = false, result = "" } = {}) {
  if (!model) return result ? `<div class="library-selection-banner-copy"><span class="library-selection-banner-text">${escapeHtml(result)}</span></div>` : "";
  const disabled = busy ? " disabled" : "";
  return `
    <div class="library-selection-banner-copy">
      <strong class="library-selection-banner-title">${escapeHtml(model.title)}</strong>
      <span class="library-selection-banner-text">${escapeHtml(busy ? "Backing up, then re-dating..." : model.message)}</span>
      ${result ? `<span class="library-selection-banner-text">${escapeHtml(result)}</span>` : ""}
    </div>
    <div class="date-burst-actions">
      <button class="button-primary library-selection-banner-link" type="button" data-date-burst-redate="release_date" data-date-burst-id="${escapeAttribute(model.id)}"${disabled}>Use release dates</button>
      ${model.hasEpisodes ? `<button class="button-ghost library-selection-banner-link" type="button" data-date-burst-redate="neighbour_episode" data-date-burst-id="${escapeAttribute(model.id)}"${disabled}>Use nearby episode dates</button>` : ""}
      <button class="button-ghost library-selection-banner-link" type="button" data-date-burst-not-now="${escapeAttribute(model.id)}"${disabled}>Not now</button>
    </div>`;
}

const cardElement = () => (typeof document !== "undefined" ? document.querySelector("#dashboardDateBurstCard") : null);

function render(bursts) {
  const card = cardElement();
  if (!card) return;
  const model = dateBurstModel(bursts, notNowIds());
  const html = dateBurstHtml(model, { busy: Boolean(busyId), result: resultText });
  card.innerHTML = html;
  card.hidden = !html;
}

async function load() {
  const serial = ++requestSerial;
  if (!state.token || isDemoMode()) return render([]);
  try {
    const response = await fetch("/api/dashboard/import-date-bursts", { headers: buildAuthHeaders(state.token), cache: "no-store", credentials: "same-origin" });
    const body = await response.json().catch(() => ({}));
    if (serial === requestSerial) render(response.ok ? body.bursts : []);
  } catch {
    if (serial === requestSerial) render([]);
  }
}

async function redate(button) {
  const id = button.dataset.dateBurstId;
  const mode = button.dataset.dateBurstRedate;
  busyId = id;
  resultText = "";
  clearTimeout(resultTimer);
  const card = cardElement();
  if (card) card.querySelectorAll("button").forEach((entry) => { entry.disabled = true; });
  try {
    const response = await fetch("/api/dashboard/import-date-bursts/redate", {
      method: "POST", headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ id, mode }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Could not re-date these watches");
    resultText = `Updated ${body.updated} ${body.updated === 1 ? "watch" : "watches"}.${body.skipped ? ` ${body.skipped} had no known date and were left as they are.` : ""}`;
    // The dashboard feed changed (rows left or re-dated); fetch it again.
    import("./dashboard.js?v=2.8.0.0.12").then((module) => module.refreshDashboardHistoryFromLive?.()).catch(() => {});
  } catch (error) {
    resultText = error.message;
  } finally {
    busyId = "";
    await load();
    // A finished burst leaves the card; keep the result line visible until the next load.
    const element = cardElement();
    if (element && element.hidden && resultText) { element.innerHTML = dateBurstHtml(null, { result: resultText }); element.hidden = false; }
    if (resultText) scheduleResultClear();
  }
}

function bind() {
  if (bound) return;
  const card = cardElement();
  if (!card) return;
  bound = true;
  card.addEventListener("click", (event) => {
    const redateButton = event.target.closest?.("[data-date-burst-redate]");
    if (redateButton) { redate(redateButton); return; }
    const notNow = event.target.closest?.("[data-date-burst-not-now]");
    if (notNow) {
      const ids = notNowIds();
      ids.add(notNow.dataset.dateBurstNotNow);
      storageSet(NOT_NOW_KEY, JSON.stringify([...ids]));
      resultText = "";
      clearTimeout(resultTimer);
      load();
    }
  });
}

export function startDateBurstCard() {
  bind();
  return load();
}

export function stopDateBurstCard() {
  requestSerial += 1;
  clearTimeout(resultTimer);
  resultText = "";
  const card = cardElement();
  if (card) { card.innerHTML = ""; card.hidden = true; }
}
