// Settings > Users "Add from server" panel (install administrator only): lists
// the people on the administrator's connected Emby and Jellyfin servers and in
// their Tautulli, lets the administrator tick people and choose each one's
// Plekt username, combines ticked rows that share a username into one user,
// and creates them with POST /api/users/add-from-server. Payload and messages
// come from user-setup-logic.js. User card additions live in user-setup-cards.js.

import { siloAdminKeySteps } from "./help-content.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, isDemoMode, serviceIconMarkup } from "./utils.js?v=2.8.0.0.12";
import { buildServerColumns, addButtonLabel, buildAddPayload, groupPeopleByName, isManagedProfile, managedProfileWarnings, personKey, selectionFromRows, setupErrorMessage, SILO_PASTE_CODES, siloLinkResult } from "./user-setup-logic.js?v=2.8.0.0.12";

let _authHeaders = () => ({ "Content-Type": "application/json" });
let _onUsersAdded = async () => {};
let _people = null;
let _rows = [];
let _bound = false;
let _adding = false;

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
// The Plex column is keyed "tautulli", where its people come from.
function columnIcon(column) {
  return serviceIconMarkup(column.provider || (column.key === "tautulli" ? "plex" : column.key));
}

function renderCell(row, column) {
  const cell = row.cells[column.key];
  const label = `<span class="setup-cell-label">${columnIcon(column)}${escapeHtml(column.title)}</span>`;
  if (!cell) return `<span class="setup-cell is-absent"><span class="setup-cell-none" aria-label="Not on ${escapeAttribute(column.title)}">-</span></span>`;
  const { person, reason } = cell;
  if (reason) return `<span class="setup-cell is-blocked">${label}<small>${escapeHtml(cellReason(person, reason))}</small></span>`;
  const key = escapeAttribute(personKey(person));
  const account = escapeAttribute(person.remoteUsername || person.remoteUserId);
  const accountLabel = person.provider === "silo" && person.accountName
    ? `<small class="setup-account-label">${escapeHtml(person.accountName)}</small>` : "";
  const note = cellNote(person);
  return `
        <div class="setup-cell">
          <label class="setup-cell-tick" title="${escapeAttribute(column.title)}: ${account}">
          <input type="checkbox" data-setup-tick="${key}" aria-label="Add ${account} from ${escapeAttribute(column.title)}" />
          ${label}${accountLabel}${note ? `<small>${escapeHtml(note)}</small>` : ""}
          </label>${person.provider === "silo" ? `<details class="silo-paste-key hidden" data-setup-key-wrap="${key}"><summary>Paste a key instead</summary><label class="setup-profile-key">Their Silo API key<input class="field" type="password" data-setup-profile-key="${key}" autocomplete="off" data-lpignore="true" data-1p-ignore="true" aria-label="Silo API key for ${account}" /></label></details>` : ""}
        </div>`;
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
  return `<div class="setup-error" role="alert"><span class="card-status-text is-error">${columnIcon(column)}${escapeHtml(column.title)}</span><p>${escapeHtml(section.error.message || "Plekt could not list these users.")}</p></div>`;
}

function renderList(columns) {
  if (!columns.length) return "";
  if (!_rows.length) return `<p class="message setup-empty">No users found.</p>`;
  const plex = columns.find((column) => column.note);
  const head = columns.map((column) => `<span${column.note ? ` title="${escapeAttribute(column.note)}"` : ""}>${columnIcon(column)}${escapeHtml(column.title)}</span>`).join("");
  return `
    <p class="message">To combine server accounts into one Plekt user, tick the accounts and enter the same <b>Plekt username</b> on each row.</p>
    <div class="setup-list" style="--setup-cols: ${columns.length}">
      <div class="setup-row setup-list-head" aria-hidden="true"><span>Person</span><span class="setup-ticks">${head}</span><span>Plekt username</span></div>
      ${_rows.map((row) => renderRow(row, columns)).join("")}
    </div>
    ${plex ? `<p class="setup-list-note"><b>Plex:</b> ${escapeHtml(plex.note)}</p>` : ""}`;
}

function renderLoadAction(root, message, tone, label) {
  root.querySelector("[data-setup-body]").innerHTML = `
    <div class="user-options-footer setup-start">
      <p class="message" data-tone="${tone}">${escapeHtml(message)}</p>
      <button class="button-primary is-ready sync-action-btn sync-tool-button" type="button" data-setup-action="load">${label}</button>
    </div>`;
  root.querySelector("[data-setup-announcement]").textContent = message;
  root.querySelector("[data-setup-ticked]")?.classList.add("hidden");
}

function renderPeople(root) {
  const sectionOf = (column) => _people?.[column.key] || column.serverData;
  const allColumns = buildServerColumns(_people);
  const configured = allColumns.filter((column) => sectionOf(column)?.configured);
  const errors = configured.filter((column) => sectionOf(column).error).map((column) => renderSectionError(column, sectionOf(column))).join("");
  const columns = configured.filter((column) => !sectionOf(column).error);
  _rows = groupPeopleByName(_people, columns);
  const body = errors + renderList(columns);
  root.querySelector("[data-setup-body]").innerHTML = `
    ${body || `<p class="message">Connect Emby, Jellyfin, Silo or Tautulli in Settings first to add people from them.</p>`}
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
  return selectionFromRows(_rows, (key) => ticked.has(key), usernameOf).map((entry) => {
    if (entry.person.provider !== "silo") return entry;
    const key = personKey(entry.person);
    // Empty means Plekt creates the key in Silo.
    const profileApiKey = root.querySelector(`details[open] [data-setup-profile-key="${CSS.escape(key)}"]`)?.value.trim() || "";
    return { ...entry, person: { ...entry.person, profileApiKey } };
  });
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
      <span class="setup-summary-head">Plekt users to create</span>
      ${plan.groups.map((group) => `
        <div class="setup-summary-user"><b>${escapeHtml(group.username)}</b><span class="card-status-text is-muted">${group.sources.length} selected account${group.sources.length === 1 ? "" : "s"}</span></div>
        <ul>${group.sources.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`).join("")}
      ${plan.errors.map((error) => `<p class="message" data-tone="error">${escapeHtml(error.message)}</p>`).join("")}
      ${managedProfileWarnings(selection).map((warning) => `<p class="message" data-tone="warning" role="alert" data-setup-managed-warning><b>${escapeHtml(warning.name)}:</b> ${escapeHtml(warning.message)}</p>`).join("")}` : "";
  }
  const button = root.querySelector('[data-setup-action="add"]');
  if (button) {
    button.textContent = addButtonLabel(plan.users.length);
    button.disabled = _adding || !plan.users.length || plan.errors.length > 0;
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
  const message = "Looking for people on your servers...";
  root.querySelector("[data-setup-body]").innerHTML = `<p class="message">${message}</p>`;
  const announcement = root.querySelector("[data-setup-announcement]");
  announcement.textContent = message;
  try {
    const { response, body } = await requestJson("/api/users/server-people");
    announcement.textContent = "";
    if (response.status === 403) {
      root.classList.add("hidden");
      return;
    }
    if (!response.ok) {
      renderLoadAction(root, setupErrorMessage(body, "Could not list the people on your servers."), "error", "Try again");
      return;
    }
    _people = body;
    renderPeople(root);
  } catch (error) {
    renderLoadAction(root, error.message || "Could not list the people on your servers.", "error", "Try again");
  }
}

function describeResult(body) {
  const users = Array.isArray(body.users) ? body.users : [];
  const added = users.filter((user) => user.created).map((user) => user.username);
  const problems = users.filter((user) => !user.created || user.linkErrors)
    .map((user) => `${user.username}: ${user.error || user.linkErrors?.map((entry) => entry.error).join(" ") || "not added"}`);
  const parts = [];
  if (added.length) parts.push(`Added ${added.join(", ")}.${users.some((user) => user.historyImport?.queued) ? " Their past history is being imported." : ""}`);
  const siloLinks = users.flatMap((user) => (user.links || []).filter((link) => link.provider === "silo"));
  if (siloLinks.length) parts.push("Every Silo library they can see is selected. To change that, click Open on the user, then go to Settings → Media servers.");
  for (const user of users) {
    for (const link of (user.links || []).filter((entry) => entry.provider === "silo" && (entry.writeback?.configured === false || entry.librariesSelected === 0 || entry.keyWarning))) {
      parts.push(`${user.username}: ${siloLinkResult(user.username, link).text}`);
    }
  }
  if (problems.length) parts.push(problems.join(" "));
  return { text: parts.join(" ") || "Nothing was added.", tone: problems.length ? "error" : "success" };
}

async function addUsers(root) {
  if (_adding) return;
  const plan = updateSelection(root);
  if (!plan.users.length || plan.errors.length) return;
  const button = root.querySelector('[data-setup-action="add"]');
  const cancel = root.querySelector('[data-setup-action="cancel"]');
  const submittedKeys = [...root.querySelectorAll("[data-setup-profile-key]")].map((input) => input.value).filter(Boolean);
  const redact = (message) => submittedKeys.reduce((text, secret) => text.split(secret).join("[redacted]"), String(message || ""));
  _adding = true;
  if (button) button.disabled = true;
  if (cancel) cancel.disabled = true;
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
      if (SILO_PASTE_CODES.has(body.code)) root.querySelectorAll("[data-setup-key-wrap]:not(.hidden)").forEach((wrapper) => { wrapper.open = true; });
      setStatus(root, redact(setupErrorMessage(body, "Could not add these users.")), "error");
      return;
    }
    const result = describeResult(body);
    await _onUsersAdded();
    _people = null;
    _rows = [];
    renderLoadAction(root, redact(result.text), result.tone, "Refresh people");
  } catch (error) {
    setStatus(root, redact(error.message || "Could not add these users."), "error");
  } finally {
    clearProfileKeys(root);
    _adding = false;
    if (cancel) cancel.disabled = false;
    updateSelection(root);
  }
}

function renderShell(root) {
  root.innerHTML = `
    <div class="settings-row-main">
      <article class="glass-panel p-section settings-card tool-section-card" data-user-setup-panel>
        <div class="section-heading sync-heading sync-static-heading">
          <div class="sync-heading-title"><p style="margin: 0;">Add from server</p></div>
          <span>Create accounts and import their watch history</span>
        </div>
        <div>
          <details class="sync-tool-details" data-setup-details>
            <summary class="accordion-header">
              <div class="sync-tool-summary-title">
                <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <b>Show people on your servers</b>
              </div>
              <span>Choose server accounts and set their Plekt usernames</span>
              <span class="status-pill status-success hidden" data-setup-ticked></span>
            </summary>
            <div class="tool-item-row setup-body" data-setup-body></div>
          </details>
          <p class="sr-only" role="status" data-setup-announcement></p>
        </div>
      </article>
    </div>
    <div class="settings-row-help">
      <article class="glass-panel p-section settings-card">
        <div class="section-heading"><p>Add from server - Help</p></div>
        <div class="settings-help-content"><div><ul>
          <li><b>Who is listed</b><span>The users on your connected Emby and Jellyfin servers, pre-created profiles on Silo, and the Plex users in your Tautulli. People already linked to a Plekt user can't be ticked again.</span></li>
          <li><b>One row per person</b><span>Accounts with the same name on Emby, Jellyfin and Plex share a row, with a tick for each server. Silo profiles stay separate and show their account label. Tick the accounts to bring in and check the Plekt username. A dash means they aren't on that server; a short note means that account can't be added. Rows with the same Plekt username still become one user with every link.</span></li>
          <li><b>Silo keys</b><span>Plekt creates a Full access key for each person's Silo account and stores it encrypted. Unlinking or removing the person deletes that key from Silo. This needs your own Silo server connected in Plekt with a Full access key from a Silo admin account. Otherwise, click Paste a key instead:</span>${siloAdminKeySteps()}<span>Plekt never deletes a key you pasted.</span></li>
          <li><b>Silo libraries</b><span>Every library the person can see is selected when you link them. To change that, click Open on the user and go to Settings &rarr; Media servers. Libraries added to Silo later are not selected for them.</span></li>
          <li><b>Past history</b><span>Plekt backs up the new user, then imports their watched history from Emby or Jellyfin, and their Plex history from Tautulli. Nothing is sent on to Trakt, Simkl or other servers.</span></li>
          <li><b>New plays</b><span>Your webhook receives plays for linked Emby and Jellyfin users. Leave those people out of Additional users in the plugin. For Plex, choose Link Plex on their card and send them the sign-in link. Their Plex account needs access to your server.</span></li>
          <li><b>Existing users</b><span>Open the user's card and choose Link Emby, Link Jellyfin or Link Silo. For Silo, you can import past plays from that user's Media servers settings.</span></li>
          <li><b>Passwords</b><span>Added users have no password and can't sign in until you set one on their card.</span></li>
        </ul></div></div>
      </article>
    </div>`;
}

function bindEvents(root) {
  const details = root.querySelector("[data-setup-details]");
  const body = root.querySelector("[data-setup-body]");
  details.addEventListener("toggle", () => {
    if (details.open && !body.hasChildNodes()) loadPeople(root);
    if (!details.open) clearProfileKeys(root);
  });
  root.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-setup-action]") : null;
    if (!button) return;
    const action = button.getAttribute("data-setup-action");
    if (action === "load") loadPeople(root);
    else if (action === "cancel") {
      clearProfileKeys(root);
      _people = null;
      _rows = [];
      root.querySelector("[data-setup-ticked]")?.classList.add("hidden");
      details.open = false;
      body.replaceChildren();
      details.querySelector("summary").focus();
    } else if (action === "add") addUsers(root);
  });
  root.addEventListener("change", (event) => {
    if (event.target instanceof Element && event.target.matches("[data-setup-tick]")) {
      const key = event.target.getAttribute("data-setup-tick");
      const wrapper = root.querySelector(`[data-setup-key-wrap="${CSS.escape(key)}"]`);
      const input = wrapper?.querySelector("[data-setup-profile-key]");
      if (wrapper) wrapper.classList.toggle("hidden", !event.target.checked);
      if (!event.target.checked && input) input.value = "";
      updateSelection(root);
    }
  });
  root.addEventListener("input", (event) => {
    if (event.target instanceof Element && event.target.matches("[data-setup-profile-key]")) updateSelection(root);
  });
  root.addEventListener("input", (event) => {
    if (event.target instanceof Element && event.target.matches("[data-setup-name]")) {
      event.target.removeAttribute("aria-invalid");
      updateSelection(root);
    }
  });
}

function clearProfileKeys(root) {
  root.querySelectorAll("[data-setup-profile-key]").forEach((input) => { input.value = ""; });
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
