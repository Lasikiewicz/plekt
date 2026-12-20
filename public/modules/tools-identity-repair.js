import { buildAuthHeaders } from "./auth.js?v=2.6.0.5.0";
import { state } from "./state.js?v=2.6.0.5.0";
import { escapeHtml, formatDate } from "./utils.js?v=2.6.0.5.0";

// ── Repair Remake Film Identities ───────────────────────────────────────────
// Movies stored under a title-only key (no IMDb/TMDB/TVDB id). The upgrade
// scan is read-only. Apply merges the rows that have exactly one ID-keyed
// sibling, after a full backup, and never changes the "needs review" rows.
// Nothing is sent to Trakt, Simkl or a media server.

let _setMessage = () => {};
let _showConfirmModal = () => {};
let _clearDerivedUiCaches = () => {};
let current = null;

const REASONS = {
  no_sibling: "No matching film with an id was found.",
  multiple_ids: "More than one film shares this title (a remake).",
  state_conflict: "Its watch state is newer than, and differs from, the matching film.",
};

function byId(id) { return document.getElementById(id); }

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function setStatus(text, tone = "muted") {
  const pill = byId("identityRepairStatus");
  if (!pill) return;
  pill.textContent = text;
  pill.className = `status-pill status-${tone}`;
}

function showResult(text, tone) {
  const log = byId("identityRepairLog");
  if (log) {
    log.textContent = text;
    log.classList.remove("hidden");
  }
  _setMessage(text, tone);
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: "no-store",
    ...options,
    headers: { ...buildAuthHeaders(state.token), ...(options.body ? { "Content-Type": "application/json" } : {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function rowsText(counts = {}) {
  return `${plural(counts.playstate || 0, "watch state")}, ${plural(counts.watch_history || 0, "history row")}`;
}

function render() {
  const list = byId("identityRepairList");
  const applyButton = byId("identityRepairApplyButton");
  const scan = current?.scan;
  if (!list || !scan) return;
  list.classList.remove("hidden");
  const mergeable = scan.totals.mergeable;
  const review = scan.totals.review;
  const samples = (scan.mergeableSamples || []).map((row) => `<li><span>${escapeHtml(row.title || row.key)}</span></li>`).join("");
  const reviewRows = (scan.review || []).map((row) => `<li>
      <span>${escapeHtml(row.title || row.key)}</span>
      <small>${escapeHtml(REASONS[row.reason] || row.reason)}</small>
    </li>`).join("");
  const last = current.lastApplied
    ? `<p class="playstate-alias-note">Last applied ${escapeHtml(formatDate(current.lastApplied.at))}: ${escapeHtml(rowsText(current.lastApplied.merged))} merged${current.lastApplied.backup ? `. Backup ${escapeHtml(current.lastApplied.backup)}` : ""}.</p>`
    : "";
  list.innerHTML = `<article class="playstate-alias-show">
      <h4>Can be merged: ${mergeable}</h4>
      <p class="playstate-alias-note">${escapeHtml(rowsText(scan.counts.mergeable))}. Each has exactly one matching film with an id for the same title.</p>
      ${samples ? `<details><summary>Examples</summary><ul class="playstate-alias-rows">${samples}</ul></details>` : ""}
    </article>
    <article class="playstate-alias-show">
      <h4>Needs your review: ${review}</h4>
      <p class="playstate-alias-note">${escapeHtml(rowsText(scan.counts.review))}. These are never changed by this repair.</p>
      ${reviewRows ? `<details><summary>Show list</summary><ul class="playstate-alias-rows">${reviewRows}</ul></details>` : ""}
    </article>
    <p class="playstate-alias-note">Checked ${escapeHtml(formatDate(scan.scannedAt))}.</p>${last}`;
  if (applyButton) applyButton.classList.toggle("hidden", !mergeable);
  setStatus(mergeable ? `${mergeable} to merge` : review ? `${review} to review` : "Nothing to repair", mergeable ? "warning" : "ready");
}

export async function loadIdentityRepair({ rescan = false } = {}) {
  const button = byId("identityRepairScanButton");
  if (button) button.disabled = true;
  setStatus("Checking...", "warning");
  try {
    current = rescan
      ? await request("/api/movie-identity-repair/scan", { method: "POST", body: "{}" })
      : await request("/api/movie-identity-repair");
    render();
  } catch (error) {
    setStatus(`Error: ${error.message}`, "error");
    _setMessage(`Checking remake film identities failed: ${error.message}`, "error");
  } finally {
    if (button) button.disabled = false;
  }
}

function confirmApply() {
  const scan = current?.scan;
  if (!scan?.totals.mergeable) return;
  const message = `Merge ${plural(scan.totals.mergeable, "title-only film row")} into the matching film that has an id?\n\nPlekt takes a full backup first and stops if it cannot. Rows that need review are not changed. Nothing is sent to Trakt, Simkl or your media servers.`;
  _showConfirmModal(message, async () => {
    const button = byId("identityRepairApplyButton");
    if (button) button.disabled = true;
    try {
      const result = await request("/api/movie-identity-repair/apply", { method: "POST", body: "{}" });
      showResult(`${rowsText(result.merged)} merged${result.backup ? ` (backup ${result.backup})` : ""}; ${result.left} left for review.`, "success");
      current = { scan: result.scan, lastApplied: result.lastApplied };
      await _clearDerivedUiCaches();
    } catch (error) {
      showResult(error.message, "error");
    } finally {
      if (button) button.disabled = false;
    }
    await loadIdentityRepair();
  }, { title: "Repair remake film identities", approveLabel: "Merge" });
}

export function initIdentityRepairTools(callbacks = {}) {
  if (callbacks.setMessage) _setMessage = callbacks.setMessage;
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  byId("identityRepairScanButton")?.addEventListener("click", () => loadIdentityRepair({ rescan: true }));
  byId("identityRepairApplyButton")?.addEventListener("click", () => confirmApply());
  byId("identity-repair")?.addEventListener("toggle", (event) => {
    if (event.target.open && !current) loadIdentityRepair();
  });
}
