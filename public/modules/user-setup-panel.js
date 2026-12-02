// Settings > Users "Add from server" panel (install administrator only): lists
// the people on the administrator's connected Emby and Jellyfin servers and in
// their Tautulli, lets the administrator tick people and choose each one's
// Plekt username, combines ticked rows that share a username into one user,
// and creates them with POST /api/users/add-from-server. Payload and messages
// come from user-setup-logic.js. User card additions live in user-setup-cards.js.

import { escapeAttribute, escapeHtml, isDemoMode } from "./utils.js?v=2.4.0.0.12";
import { SERVER_COLUMNS, addButtonLabel, buildAddPayload, groupPeopleByName, isManagedProfile, managedProfileWarnings, personKey, selectionFromRows, setupErrorMessage } from "./user-setup-logic.js?v=2.4.0.0.12";

let _authHeaders = () => ({ "Content-Type": "application/json" });
let _onUsersAdded = async () => {};
let _people = null;
let _rows = [];
let _bound = false;

export const isInstallAdminView = () => !document.documentElement.classList.contains("backup-status-only") && !isDemoMode();

function rootEl() {
  return document.querySelector("#userSetupPanel");
}

function existingUserNames() {
  return [...document.querySelectorAll("#usersList [data-user-card]")].map((card) => card.getAttribute("data-user-card") || "");
}

function cellReason(person, reason) {
  if (reason === "linked") return `Linked to ${person.linkedUser}`;
  if (reason === "own") return "Plekt signs in as this";
  if (reason === "owner") return "Server owner";
  if (reason === "unknown") return "Server ID unknown";
  return "";
}

function cellNote(person) {
  if (isManagedProfile(person)) return "Managed profile";
  return person.disabled ? "Disabled" : "";
}

// One server cell: a tick, a muted reason when that account can't be added, or
// a muted dash when the person isn't on that server. The column name shows as a
// chip label on phones, where the header row is hidden.
function renderCell(row, column) {
  const cell = row.cells[column.key];
  const label = `<span class="setup-cell-label">${escapeHtml(column.title)}</span>`;
  if (!cell) return `<span class="setup-cell is-absent"><span class="setup-cell-none" aria-label="Not on ${escapeAttribute(column.title)}">-</span></span>`;
  const { person, reason } = cell;
  if (reason) return `<span class="setup-cell is-blocked">${label}<small>${escapeHtml(cellReason(person, reason))}</small></span>`;
  const key = escapeAttribute(personKey(person));
  const account = escapeAttribute(person.remoteUsername || person.remoteUserId);
  const note = cellNote(person);
  return `
        <label class="setup-cell" title="${escapeAttribute(column.title)}: ${account}">
          <input type="checkbox" data-setup-tick="${key}" aria-label="Add ${account} from ${escapeAttribute(column.title)}" />
          ${label}${note ? `<small>${escapeHtml(note)}</small>` : ""}
        </label>`;
}

function renderRow(row, columns) {
  const id = escapeAttribute(row.id);
  const name = escapeAttribute(row.name);
  return `
    <div class="setup-row${row.addable ? "" : " is-disabled"}" data-setup-row="${id}">
      <span class="setup-row-name"><b>${escapeHtml(row.name)}</b></span>
      <span class="setup-ticks">${columns.map((column) => renderCell(row, column)).join("")}</span>
      <input class="field" type="text" data-setup-name="${id}" value="${escapeAttribute(row.username)}" maxlength="32" autocomplete="off" data-lpignore="true" data-1p-ignore="true" ${row.addable ? "" : `disabled placeholder="Can't be added"`} aria-label="Plekt username for ${name}" />
    </div>`;
}

function renderSectionError(column, section) {
  return `<div class="setup-error" role="alert"><span class="status-pill status-error">${escapeHtml(column.title)}</span><p>${escapeHtml(section.error.message || "Plekt could not list these users.")}</p></div>`;
}

function renderList(columns) {
  if (!columns.length) return "";
  if (!_rows.length) return `<p class="message setup-empty">No users found.</p>`;
  const plex = columns.find((column) => column.note);
  const head = columns.map((column) => `<span${column.note ? ` title="${escapeAttribute(column.note)}"` : ""}>${escapeHtml(column.title)}</span>`).join("");
  return `
    <div class="setup-list" style="--setup-cols: ${columns.length}">
      <div class="setup-row setup-list-head" aria-hidden="true"><span>Person</span><span class="setup-ticks">${head}</span><span>Plekt username</span></div>
      ${_rows.map((row) => renderRow(row, columns)).join("")}
    </div>
    ${plex ? `<p class="setup-list-note"><b>Plex:</b> ${escapeHtml(plex.note)}</p>` : ""}`;
}

function renderIdle(root, message = "", tone = "muted") {
  root.querySelector("[data-setup-body]").innerHTML = `
    <div class="user-options-footer setup-start">
      <p class="message" role="status" aria-live="polite" data-tone="${tone}">${escapeHtml(message)}</p>
      <button class="button-primary is-ready sync-action-btn sync-tool-button" type="button" data-setup-action="load">Show people on your servers</button>
    </div>`;
  root.querySelector("[data-setup-ticked]")?.classList.add("hidden");
}

function renderPeople(root) {
  const configured = SERVER_COLUMNS.filter((column) => _people?.[column.key]?.configured);
  const errors = configured.filter((column) => _people[column.key].error).map((column) => renderSectionError(column, _people[column.key])).join("");
  const columns = configured.filter((column) => !_people[column.key].error);
  _rows = groupPeopleByName(_people, columns);
  const body = errors + renderList(columns);
  root.querySelector("[data-setup-body]").innerHTML = `
    ${body || `<p class="message">Connect Emby, Jellyfin or Tautulli in Settings first to add people from them.</p>`}
    <div class="setup-summary hidden" aria-live="polite" data-setup-summary></div>
    <div class="setup-notes">
      <p>Linked people don't need Additional user rows in the Emby or Jellyfin plugin.</p>
      <p>New users can't sign in until you set a password on their card.</p>
    </div>
    <p class="message" role="status" aria-live="polite" data-setup-status></p>
    <div class="user-options-footer">
      <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-setup-action="cancel">Cancel</button>
      <button class="button-primary is-ready sync-action-btn sync-tool-button" type="button" data-setup-action="add" disabled>${addButtonLabel(0)}</button>
    </div>`;
  updateSelection(root);
}

// Ticked server accounts with their row's Plekt username, in the order of the
// per-server lists, so the request body is the same as before the rows merged.
function currentSelection(root) {
  const ticked = new Set([...root.querySelectorAll("[data-setup-tick]:checked")].map((tick) => tick.getAttribute("data-setup-tick")));
  const usernameOf = (row) => root.querySelector(`[data-setup-name="${CSS.escape(row.id)}"]`)?.value || "";
  return selectionFromRows(_rows, (key) => ticked.has(key), usernameOf);
}

function updateSelection(root) {
  const selection = currentSelection(root);
  const plan = buildAddPayload(selection, { existingNames: existingUserNames() });
  root.querySelectorAll("[data-setup-row]").forEach((row) => {
    row.classList.toggle("is-ticked", Boolean(row.querySelector("[data-setup-tick]:checked")));
  });
  const pill = root.querySelector("[data-setup-ticked]");
  if (pill) {
    pill.textContent = `${selection.length} ticked`;
    pill.classList.toggle("hidden", !selection.length);
  }
  const summary = root.querySelector("[data-setup-summary]");
  if (summary) {
    summary.classList.toggle("hidden", !selection.length);
    summary.innerHTML = selection.length ? `
      <span class="setup-summary-head">Will create</span>
      ${plan.groups.map((group) => `
        <div class="setup-summary-user"><b>${escapeHtml(group.username)}</b><span class="status-pill status-muted">${group.sources.length} source${group.sources.length === 1 ? "" : "s"}</span></div>
        <ul>${group.sources.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`).join("")}
      ${plan.errors.map((error) => `<p class="message" data-tone="error">${escapeHtml(error.message)}</p>`).join("")}
      ${managedProfileWarnings(selection).map((warning) => `<p class="message" data-tone="warning" role="alert" data-setup-managed-warning><b>${escapeHtml(warning.name)}:</b> ${escapeHtml(warning.message)}</p>`).join("")}` : "";
  }
  const button = root.querySelector('[data-setup-action="add"]');
  if (button) {
    button.textContent = addButtonLabel(plan.users.length);
    button.disabled = !plan.users.length || plan.errors.length > 0;
  }
  return plan;
}

function setStatus(root, text, tone = "muted") {
  const status = root.querySelector("[data-setup-status]");
  if (!status) return;
  status.textContent = text;
  status.dataset.tone = tone;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", headers: _authHeaders(), ...options });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

async function loadPeople(root) {
  root.querySelector("[data-setup-body]").innerHTML = `<p class="message" role="status">Looking for people on your servers...</p>`;
  try {
    const { response, body } = await requestJson("/api/users/server-people");
    if (response.status === 403) {
      root.classList.add("hidden");
      return;
    }
    if (!response.ok) {
      renderIdle(root, setupErrorMessage(body, "Could not list the people on your servers."), "error");
      return;
    }
    _people = body;
    renderPeople(root);
  } catch (error) {
    renderIdle(root, error.message || "Could not list the people on your servers.", "error");
  }
}

function describeResult(body) {
  const users = Array.isArray(body.users) ? body.users : [];
  const added = users.filter((user) => user.created).map((user) => user.username);
  const problems = users.filter((user) => !user.created || user.linkErrors)
    .map((user) => `${user.username}: ${user.error || user.linkErrors?.map((entry) => entry.error).join(" ") || "not added"}`);
  const parts = [];
  if (added.length) parts.push(`Added ${added.join(", ")}. Their past history is being imported.`);
  if (problems.length) parts.push(problems.join(" "));
  return { text: parts.join(" ") || "Nothing was added.", tone: problems.length ? "error" : "success" };
}

async function addUsers(root) {
  const plan = updateSelection(root);
  if (!plan.users.length || plan.errors.length) return;
  const button = root.querySelector('[data-setup-action="add"]');
  if (button) button.disabled = true;
  root.querySelectorAll("[data-setup-name]").forEach((input) => input.removeAttribute("aria-invalid"));
  setStatus(root, `Adding ${plan.users.length === 1 ? plan.users[0].username : `${plan.users.length} users`}...`);
  try {
    const { response, body } = await requestJson("/api/users/add-from-server", { method: "POST", body: JSON.stringify({ users: plan.users }) });
    if (!response.ok) {
      if (body.username) {
        root.querySelectorAll("[data-setup-name]").forEach((input) => {
          if (input.value.trim().toLowerCase() === body.username) input.setAttribute("aria-invalid", "true");
        });
      }
      setStatus(root, setupErrorMessage(body, "Could not add these users."), "error");
      if (button) button.disabled = false;
      return;
    }
    const result = describeResult(body);
    await _onUsersAdded();
    _people = null;
    _rows = [];
    renderIdle(root, result.text, result.tone);
  } catch (error) {
    setStatus(root, error.message || "Could not add these users.", "error");
    if (button) button.disabled = false;
  }
}

function renderShell(root) {
  root.innerHTML = `
    <div class="settings-row-main">
      <article class="glass-panel p-section settings-card tool-section-card" data-user-setup-panel>
        <div class="section-heading sync-heading sync-static-heading">
          <div class="sync-heading-title">
            <p style="margin: 0;">Add from server</p>
            <span class="status-pill status-success hidden" data-setup-ticked></span>
          </div>
          <span>Pick people from your servers. Ticked rows with the same Plekt username become one user.</span>
        </div>
        <div class="setup-body" data-setup-body></div>
      </article>
    </div>
    <div class="settings-row-help">
      <article class="glass-panel p-section settings-card">
        <div class="section-heading"><p>Add from server - Help</p></div>
        <div class="settings-help-content"><div><ul>
          <li><b>Who is listed</b><span>The users on your connected Emby and Jellyfin servers, and the Plex users in your Tautulli. People already linked to a Plekt user can't be ticked again.</span></li>
          <li><b>One row per person</b><span>Accounts with the same name on Emby, Jellyfin and Plex share a row, with a tick for each server. Tick the servers to bring in and check the Plekt username. A dash means they aren't on that server; a short note means that account can't be added. Rows with the same Plekt username still become one user with every link.</span></li>
          <li><b>Past history</b><span>Plekt backs up the new user, then imports their watched history from Emby or Jellyfin, and their Plex history from Tautulli. Nothing is sent on to Trakt, Simkl or other servers.</span></li>
          <li><b>New plays</b><span>Your webhook receives plays for linked Emby and Jellyfin users. Leave those people out of Additional users in the plugin. For Plex, choose Link Plex on their card and send them the sign-in link. Their Plex account needs access to your server.</span></li>
          <li><b>Existing users</b><span>To link someone who already has a Plekt user, open their card and choose Link Emby or Link Jellyfin in Links. Their past history from that account is imported once, the same way.</span></li>
          <li><b>Passwords</b><span>Added users have no password and can't sign in until you set one on their card.</span></li>
        </ul></div></div>
      </article>
    </div>`;
  renderIdle(root);
}

function bindEvents(root) {
  root.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-setup-action]") : null;
    if (!button) return;
    const action = button.getAttribute("data-setup-action");
    if (action === "load") loadPeople(root);
    else if (action === "cancel") {
      _people = null;
      _rows = [];
      renderIdle(root);
    } else if (action === "add") addUsers(root);
  });
  root.addEventListener("change", (event) => {
    if (event.target instanceof Element && event.target.matches("[data-setup-tick]")) updateSelection(root);
  });
  root.addEventListener("input", (event) => {
    if (event.target instanceof Element && event.target.matches("[data-setup-name]")) {
      event.target.removeAttribute("aria-invalid");
      updateSelection(root);
    }
  });
}

// Shows the panel for the install administrator only; called each time the
// Users list renders. Keeps an open selection across list refreshes.
export function renderUserSetupPanel() {
  const root = rootEl();
  if (!root) return;
  const allowed = isInstallAdminView();
  root.classList.toggle("hidden", !allowed);
  if (!allowed || root.querySelector("[data-user-setup-panel]")) return;
  renderShell(root);
  if (!_bound) {
    _bound = true;
    bindEvents(root);
  }
}

export function initUserSetupPanel({ authHeaders, onUsersAdded } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  if (typeof onUsersAdded === "function") _onUsersAdded = onUsersAdded;
}
