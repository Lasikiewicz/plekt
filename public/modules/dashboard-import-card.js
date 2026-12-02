// Dashboard card for a signed-in user after the administrator imported their
// past watch history ("Add users from your server"). Shows what came in per
// source, says when a title was skipped as unsure, and stays dismissed once closed.
// Talks to GET /api/dashboard/import-summary and POST .../dismiss.
import { buildAuthHeaders, isUserRoleSession } from "./auth.js?v=2.4.0.0.15";
import { state } from "./state.js?v=2.4.0.0.15";
import { escapeHtml, isDemoMode } from "./utils.js?v=2.4.0.0.15";

const SOURCES = [["emby", "Emby"], ["jellyfin", "Jellyfin"], ["plex", "Plex"]];
let requestSerial = 0;
let bound = false;

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function joinNames(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// "843 skipped (partial plays or already recorded), 668 possible rewatches not imported."
function importCardDetail(skipped, ambiguous) {
  const parts = [];
  if (skipped) parts.push(`${skipped} skipped (partial plays or already recorded)`);
  if (ambiguous) parts.push(`${ambiguous} possible ${ambiguous === 1 ? "rewatch" : "rewatches"} not imported`);
  return parts.length ? `${parts.join(", ")}.` : "";
}

// null when nothing should show: no summary, still running, dismissed, or
// nothing imported.
export function importCardModel(summary) {
  if (!summary || summary.dismissed || summary.status === "running") return null;
  const sources = SOURCES
    .map(([key, label]) => ({ key, label, imported: count(summary.providers?.[key]?.imported), ambiguous: count(summary.providers?.[key]?.ambiguous) }));
  const skipped = SOURCES.reduce((total, [key]) => total + count(summary.providers?.[key]?.skipped), 0);
  const ambiguous = sources.reduce((total, source) => total + source.ambiguous, 0);
  const imported = sources.reduce((total, source) => total + source.imported, 0);
  if (!imported) return null;
  const withImports = sources.filter((source) => source.imported > 0);
  return {
    imported,
    sources: withImports.map(({ label, imported: value }) => ({ label, imported: value })),
    message: `We brought in ${imported} ${imported === 1 ? "thing" : "things"} you've watched from ${joinNames(withImports.map((source) => source.label))}.`,
    showSkipped: sources.some((source) => source.ambiguous > 0),
    ambiguous,
    skipped,
    detail: importCardDetail(skipped, ambiguous),
  };
}

export function importCardHtml(model) {
  if (!model) return "";
  return `
    <div class="library-selection-banner-copy">
      <strong class="library-selection-banner-title">Your watch history is here</strong>
      <span class="library-selection-banner-text">${escapeHtml(model.message)}</span>
      ${model.detail ? `<span class="library-selection-banner-text">${escapeHtml(model.detail)}</span>` : ""}
    </div>
    <button class="button-ghost library-selection-banner-link" type="button" data-import-card-dismiss>Dismiss</button>`;
}

function cardElement() {
  return typeof document !== "undefined" ? document.querySelector("#dashboardImportCard") : null;
}

export function renderImportCard(summary) {
  const card = cardElement();
  if (!card) return;
  const model = importCardModel(summary);
  card.innerHTML = importCardHtml(model);
  card.hidden = !model;
}

async function dismissImportCard(button) {
  button.disabled = true;
  try {
    const response = await fetch("/api/dashboard/import-summary/dismiss", { method: "POST", headers: buildAuthHeaders(state.token), credentials: "same-origin" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Could not dismiss");
    renderImportCard(body.summary || { dismissed: true });
  } catch {
    button.disabled = false;
  }
}

function bindCard() {
  if (bound) return;
  const card = cardElement();
  if (!card) return;
  bound = true;
  card.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-import-card-dismiss]");
    if (button) dismissImportCard(button);
  });
}

// Signed-in users only: an administrator's Open view never shows (or dismisses) it.
export async function startImportCard() {
  const serial = ++requestSerial;
  if (!state.token || isDemoMode() || !isUserRoleSession()) return renderImportCard(null);
  bindCard();
  try {
    const response = await fetch("/api/dashboard/import-summary", { headers: buildAuthHeaders(state.token), cache: "no-store", credentials: "same-origin" });
    const body = await response.json().catch(() => ({}));
    if (serial === requestSerial) renderImportCard(response.ok ? body.summary : null);
  } catch {
    if (serial === requestSerial) renderImportCard(null);
  }
}

export function stopImportCard() {
  requestSerial += 1;
  renderImportCard(null);
}
