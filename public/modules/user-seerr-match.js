// Settings > Users: which Seerr account each user requests as (server/src/routes/userSeerrMatches.js).
// Only the install administrator sees it, and only when Seerr is set up.
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.12";
import { isInstallAdminView } from "./user-setup-panel.js?v=2.8.0.0.12";

const STATES = {
  none: ["Not matched", "status-muted"],
  suggested: ["Suggested", "status-warning"],
  confirmed: ["Confirmed", "status-success"],
  broken: ["Broken", "status-error"],
};
let _authHeaders = () => ({});
let _data = null;
let _loadError = "";
const _messages = new Map();

export const renderUserSeerrSlot = (user) => `<div class="user-seerr-match" data-user-seerr="${escapeAttribute(user.name)}" hidden></div>`;

function explanation(row) {
  if (row.ownSeerr) return "This user has their own Seerr, which is used instead of yours.";
  if (row.state === "confirmed") return `Requests by this user are made on your Seerr as ${row.account.name}.`;
  if (row.state === "suggested") return `${row.account.name} has the same media server account. Confirm it before this user can request.`;
  if (row.state === "broken") return `The Seerr account this user was matched to (${row.account.name}) was deleted or is now somebody else's. Choose the right one.`;
  return row.addressChanged ? "Your Seerr address has changed, so this user has to be matched again." : "This user cannot request until you match them to an account on your Seerr.";
}

function sectionHtml(row, { accounts = [], listError = "", proxyProblem = null }) {
  const [label, tone] = STATES[row.state];
  const chosen = row.state === "broken" ? 0 : row.account?.id || 0;
  const holders = new Map(_data.users.filter((user) => user.state === "confirmed" && user.name !== row.name).map((user) => [user.account.id, user.name]));
  const options = accounts.map(({ id, name }) => `<option value="${id}"${id === chosen ? " selected" : ""}${holders.has(id) ? " disabled" : ""}>${escapeHtml(name)} (#${id}${holders.has(id) ? `, matched to ${escapeHtml(holders.get(id))}` : ""})</option>`).join("");
  const attr = escapeAttribute(row.name);
  const note = _messages.get(row.name);
  const problem = proxyProblem ? `Something between Plekt and Seerr removed who a request was from. A reverse proxy has to forward the X-API-User header.${proxyProblem.stopped ? " Requests by matched users are stopped until you test the connection in Settings > Seerr." : ""}` : "";
  return `
    <div class="user-option user-option-card">
      <div class="user-option-copy">
        <b>Seerr account <span class="status-pill ${tone}">${label}</span></b>
        <span>${escapeHtml(explanation(row))}</span>
        ${listError ? `<span data-tone="error">${escapeHtml(`Your Seerr accounts could not be listed. ${listError}`)}</span>` : ""}
        ${problem ? `<span data-tone="error">${escapeHtml(problem)}</span>` : ""}
      </div>
      <div class="user-option-actions">
        <select class="field" data-user-seerr-account="${attr}" aria-label="Seerr account for ${attr}"${accounts.length ? "" : " disabled"}>
          <option value="">Choose an account</option>${options}
        </select>
        <button class="button-primary sync-action-btn sync-tool-button" type="button" data-user-seerr-confirm="${attr}"${accounts.length ? "" : " disabled"}>${row.state === "confirmed" ? "Change" : "Confirm"}</button>
        ${["confirmed", "broken"].includes(row.state) ? `<button class="button-ghost sync-action-btn sync-tool-button" type="button" data-user-seerr-remove="${attr}">Remove match</button>` : ""}
      </div>
      <p class="message user-seerr-status" role="status" aria-live="polite"${note ? ` data-tone="${note.tone}"` : ""}>${escapeHtml(note?.text || "")}</p>
    </div>`;
}

function renderAll() {
  for (const slot of document.querySelectorAll("#usersList [data-user-seerr]")) {
    const row = _data?.configured ? _data.users.find((user) => user.name === slot.dataset.userSeerr) : null;
    slot.hidden = !row && !_loadError;
    slot.innerHTML = row ? sectionHtml(row, _data) : _loadError ? `<p class="message" data-tone="error">${escapeHtml(_loadError)}</p>` : "";
  }
}

export async function refreshUserSeerrMatches() {
  if (!isInstallAdminView() || !document.querySelector("#usersList [data-user-seerr]")) return;
  renderAll();
  try {
    const response = await fetch("/api/users/seerr", { credentials: "same-origin", cache: "no-store", headers: _authHeaders() });
    const body = await response.json();
    _loadError = response.ok ? "" : body.error || "Plekt could not read the Seerr matches.";
    if (response.ok) _data = body;
  } catch {
    _loadError = "Plekt could not read the Seerr matches.";
  }
  renderAll();
}

async function change(name, seerrUserId) {
  _messages.set(name, { text: "Asking Seerr...", tone: "muted" });
  renderAll();
  let result = {};
  try {
    const response = await fetch("/api/users/seerr", {
      method: "POST", credentials: "same-origin", headers: { ..._authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ name, seerrUserId, server: _data?.server }),
    });
    result = await response.json();
  } catch { /* said below */ }
  if (result.ok) _messages.set(name, { text: seerrUserId ? "Match confirmed." : "Match removed.", tone: "success" });
  else _messages.set(name, { text: result.error || "Plekt could not change the match.", tone: "error" });
  await refreshUserSeerrMatches();
}

export function bindUserSeerrMatches(list, { authHeaders } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  list.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-user-seerr-confirm], [data-user-seerr-remove]") : null;
    if (!button) return;
    const { userSeerrConfirm: name, userSeerrRemove } = button.dataset;
    if (userSeerrRemove) return void change(userSeerrRemove, null);
    const chosen = Number(button.closest("[data-user-seerr]").querySelector("select").value);
    if (chosen) return void change(name, chosen);
    _messages.set(name, { text: "Choose a Seerr account first.", tone: "error" });
    renderAll();
  });
}
