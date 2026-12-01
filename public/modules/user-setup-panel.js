// Settings > Users "Add from server" panel (install administrator only): lists
// the people on the administrator's connected Emby and Jellyfin servers and in
// their Tautulli, lets the administrator tick people and choose each one's
// Plekt username, combines ticked rows that share a username into one user,
// and creates them with POST /api/users/add-from-server. Payload and messages
// come from user-setup-logic.js. User card additions live in user-setup-cards.js.

import { escapeAttribute, escapeHtml, isDemoMode } from "./utils.js?v=2.4.0.0.10";
import { addButtonLabel, buildAddPayload, isManagedProfile, managedProfileWarnings, personBlockReason, personKey, setupErrorMessage, suggestUsername } from "./user-setup-logic.js?v=2.4.0.0.10";

const GROUPS = [
  { key: "emby", title: "Emby" },
  { key: "jellyfin", title: "Jellyfin" },
  { key: "tautulli", title: "Plex via Tautulli", note: "Brings in their past Plex history. Use Link Plex on their card for new plays." },
];

let _authHeaders = () => ({ "Content-Type": "application/json" });
let _onUsersAdded = async () => {};
let _people = null;
let _bound = false;

export const isInstallAdminView = () => !document.documentElement.classList.contains("backup-status-only") && !isDemoMode();

function rootEl() {
  return document.querySelector("#userSetupPanel");
}

function existingUserNames() {
  return [...document.querySelectorAll("#usersList [data-user-card]")].map((card) => card.getAttribute("data-user-card") || "");
}

function blockedNote(person, reason) {
  if (reason === "linked") return `<span class="status-pill status-muted">Linked to ${escapeHtml(person.linkedUser)}</span>`;
  if (reason === "own") return "<small>Plekt signs in as this account</small>";
  if (reason === "owner") return "<small>Server owner (you)</small>";
  if (reason === "unknown") return "<small>Server ID unknown</small>";
  if (isManagedProfile(person)) return '<small>Managed Plex Home profile</small>';
  return person.disabled ? "<small>Disabled on the server</small>" : "";
}

function renderRow(person) {
  const reason = personBlockReason(person);
  const key = escapeAttribute(personKey(person));
  const label = escapeAttribute(person.remoteUsername || person.remoteUserId);
  const value = reason === "linked" ? person.linkedUser : reason ? "" : suggestUsername(person.remoteUsername);
  return `
    <label class="setup-row${reason ? " is-disabled" : ""}" data-setup-row="${key}">
      <input type="checkbox" data-setup-tick="${key}" ${reason ? "disabled" : ""} aria-label="Add ${label}" />
      <span class="setup-row-name"><b>${escapeHtml(person.remoteUsername || person.remoteUserId)}</b>${blockedNote(person, reason)}</span>
      <input class="field" type="text" data-setup-name="${key}" value="${escapeAttribute(value)}" maxlength="32" autocomplete="off" data-lpignore="true" data-1p-ignore="true" ${reason ? `disabled placeholder="Can't be added"` : ""} aria-label="Plekt username for ${label}" />
    </label>`;
}

function renderGroup(group, section) {
  if (!section?.configured) return "";
  const subtitle = group.note || section.serverName || "";
  const head = `<div class="setup-group-head"><b>${escapeHtml(group.title)}</b>${subtitle ? `<span>${escapeHtml(subtitle)}</span>` : ""}</div>`;
  if (section.error) {
    return `<div class="setup-group">${head}<div class="setup-error" role="alert"><span class="status-pill status-error">${escapeHtml(group.title)}</span><p>${escapeHtml(section.error.message || "Plekt could not list these users.")}</p></div></div>`;
  }
  const people = Array.isArray(section.people) ? section.people : [];
  const rows = people.length ? people.map(renderRow).join("") : `<p class="message setup-empty">No users found.</p>`;
  return `<div class="setup-group">${head}<div class="setup-rows">${rows}</div></div>`;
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
  const groups = GROUPS.map((group) => renderGroup(group, _people?.[group.key])).join("");
  root.querySelector("[data-setup-body]").innerHTML = `
    ${groups || `<p class="message">Connect Emby, Jellyfin or Tautulli in Settings first to add people from them.</p>`}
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

function allPeople() {
  return GROUPS.flatMap((group) => (Array.isArray(_people?.[group.key]?.people) ? _people[group.key].people : []));
}

function currentSelection(root) {
  const byKey = new Map(allPeople().map((person) => [personKey(person), person]));
  return [...root.querySelectorAll("[data-setup-tick]:checked")].map((tick) => {
    const key = tick.getAttribute("data-setup-tick");
    const input = root.querySelector(`[data-setup-name="${CSS.escape(key)}"]`);
    return { person: byKey.get(key), username: input?.value || "" };
  }).filter((entry) => entry.person);
}

function updateSelection(root) {
  const selection = currentSelection(root);
  const plan = buildAddPayload(selection, { existingNames: existingUserNames() });
  root.querySelectorAll("[data-setup-row]").forEach((row) => {
    row.classList.toggle("is-ticked", Boolean(row.querySelector("[data-setup-tick]")?.checked));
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
        <div class="setup-summary-user"><b>${escapeHtml(group.username)}</b><span class="status-pill">${group.sources.length} source${group.sources.length === 1 ? "" : "s"}</span></div>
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
          <li><b>One person, several servers</b><span>Give their rows the same Plekt username and they become one user with every link.</span></li>
          <li><b>Past history</b><span>Plekt backs up the new user, then imports their watched history from Emby or Jellyfin, and their Plex history from Tautulli. Nothing is sent on to Trakt, Simkl or other servers.</span></li>
          <li><b>New plays</b><span>Your webhook receives plays for linked Emby and Jellyfin users. Leave those people out of Additional users in the plugin. For Plex, choose Link Plex on their card and send them the sign-in link. Their Plex account needs access to your server.</span></li>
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
