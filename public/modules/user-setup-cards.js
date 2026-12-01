// Settings > Users card additions for users added from the server (install
// administrator only): watch count, history import status (polled while it
// runs), links per provider with Unlink, "No password yet" with Set password,
// and the Link Plex sign-in. Data comes from GET /api/users/setup-status; the
// Link Plex flow uses /api/users/:name/plex/link. settings-users.js renders an
// empty [data-user-setup-card] slot in each card and calls refreshUserSetupCards().

import { escapeAttribute, escapeHtml } from "./utils.js?v=2.4.0.0.10";
import { isInstallAdminView } from "./user-setup-panel.js?v=2.4.0.0.10";
import { PROVIDER_LABELS, captureSlotInputs, describeImport, plexRowState, restoreSlotInputs, setupErrorMessage } from "./user-setup-logic.js?v=2.4.0.0.10";

const IMPORT_POLL_MS = 4000;
const PLEX_POLL_MS = 2500;

let _authHeaders = () => ({ "Content-Type": "application/json" });
let _status = new Map();
let _importTimer = null;
const _plexFlows = new Map();
const _messages = new Map();

function slotFor(name) {
  return document.querySelector(`#usersList [data-user-setup-card="${CSS.escape(name)}"]`);
}

export function renderUserSetupSlot(user) {
  return `<div class="user-setup-card" data-user-setup-card="${escapeAttribute(user.name)}" hidden></div>`;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", headers: _authHeaders(), ...options });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

function linkRow(provider, link) {
  const label = PROVIDER_LABELS[provider];
  const remote = link ? escapeHtml(link.remoteUsername || link.remoteUserId) : "";
  return `
    <div class="link-row">
      <span class="link-provider">${label}</span>
      <span class="link-remote">${remote}</span>
      <button class="link-button" type="button" data-setup-unlink="${provider}">Unlink</button>
    </div>`;
}

function plexRow(name, link, plexSetup) {
  const flow = _plexFlows.get(name);
  const state = plexRowState(link, flow, plexSetup);
  const cancel = `<button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="cancel">Cancel</button>`;
  if (state.kind === "starting" || state.kind === "saving") {
    return `<div class="link-row"><span class="link-provider">Plex</span><span class="link-remote"><span class="status-pill status-warning">${state.kind === "saving" ? "Saving Plex link..." : "Starting Plex sign-in..."}</span></span>${cancel}</div>`;
  }
  if (state.kind === "waiting") {
    return `
      <div class="link-row">
        <span class="link-provider">Plex</span>
        <span class="link-remote"><span class="status-pill status-warning">Waiting for ${escapeHtml(name)} to sign in to Plex</span></span>
        ${cancel}
        <div class="link-pending">
          <span class="message">Open this link, or send it to them to sign in on their own device.</span>
          <div class="copy-field">
            <input class="field" type="text" readonly value="${escapeAttribute(flow.authUrl)}" aria-label="Plex sign-in link for ${escapeAttribute(name)}" data-setup-plex-url />
            <button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="copy">Copy</button>
            <a class="button-ghost button-small sync-action-btn" href="${escapeAttribute(flow.authUrl)}" target="_blank" rel="noopener noreferrer">Open</a>
          </div>
        </div>
      </div>`;
  }
  if (state.kind === "error") {
    return `<div class="link-row"><span class="link-provider">Plex</span><span class="link-remote"><span class="message" data-tone="error" role="alert">${escapeHtml(state.text)}</span></span><button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="start">Try again</button></div>`;
  }
  if (state.kind === "linked") {
    return `<div class="link-row"><span class="link-provider">Plex</span><span class="link-remote">${escapeHtml(state.text)} <span class="status-pill status-success">Signed in</span></span><button class="link-button" type="button" data-setup-unlink="plex">Unlink</button></div>`;
  }
  if (state.kind === "needs_relink") {
    return `<div class="link-row"><span class="link-provider">Plex</span><span class="link-remote">${escapeHtml(state.text)} <span class="status-pill status-warning">Needs Link Plex again</span></span><button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="start">Link Plex</button><button class="link-button" type="button" data-setup-unlink="plex">Unlink</button></div>`;
  }
  return `<div class="link-row"><span class="link-provider">Plex</span><span class="link-remote is-empty">Not linked</span><button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="start">Link Plex</button></div>`;
}

function renderSlot(slot, status) {
  const name = status.username;
  const links = Array.isArray(status.links) ? status.links : [];
  const byProvider = (provider) => links.find((link) => link.provider === provider) || null;
  const importLine = describeImport(status.historyImport, { running: status.importRunning });
  const message = _messages.get(name);
  const captured = captureSlotInputs(slot);
  slot.innerHTML = `
    <div class="user-stats">
      ${Number.isFinite(status.watchCount) ? `<span class="status-pill">${status.watchCount} watched</span>` : ""}
      ${importLine ? `<span class="import-line"><span class="message" data-tone="${importLine.tone}">${escapeHtml(importLine.text)}</span>${importLine.running ? `<span class="progress is-running" aria-hidden="true"><i></i></span>` : ""}</span>` : ""}
    </div>
    <div class="setup-group">
      <div class="setup-group-head"><b>Links</b><span>Plays on these accounts go to ${escapeHtml(name)}.</span></div>
      <div class="link-list">
        ${["emby", "jellyfin"].filter(byProvider).map((provider) => linkRow(provider, byProvider(provider))).join("")}
        ${plexRow(name, byProvider("plex"), status.plexSetup)}
      </div>
    </div>
    ${status.hasPassword ? "" : `
    <div class="user-options-grid">
      <form class="user-option user-option-card" data-setup-password-form autocomplete="off" data-lpignore="true" data-1p-ignore="true">
        <div class="user-option-copy">
          <b>Set password</b>
          <span>${escapeHtml(name)} can sign in once a password is set.</span>
        </div>
        <div class="user-option-actions">
          <input class="field" type="password" name="password" autocomplete="new-password" data-lpignore="true" data-1p-ignore="true" minlength="8" maxlength="256" placeholder="New password" aria-label="New password for ${escapeAttribute(name)}" required />
          <button class="button-primary is-ready sync-action-btn sync-tool-button" type="submit">Set password</button>
        </div>
      </form>
      <div class="user-option user-option-card">
        <div class="user-option-copy">
          <b>Rename, sessions, admin</b>
          <span>The other options stay in Options below.</span>
        </div>
        <div class="user-option-actions">
          <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-setup-open-options>Options</button>
        </div>
      </div>
    </div>`}
    <p class="message" role="status" aria-live="polite" data-tone="${message?.tone || "muted"}" data-setup-card-status>${escapeHtml(message?.text || "")}</p>`;
  restoreSlotInputs(slot, captured);
  slot.hidden = false;
  const title = slot.closest("[data-user-card]")?.querySelector(".sync-heading-title");
  title?.querySelector("[data-setup-no-password]")?.remove();
  if (title && !status.hasPassword) title.insertAdjacentHTML("beforeend", `<span class="status-pill status-warning" data-setup-no-password>No password yet</span>`);
}

function renderAll() {
  for (const status of _status.values()) {
    const slot = slotFor(status.username);
    if (slot) renderSlot(slot, status);
  }
}

function scheduleImportPoll() {
  clearTimeout(_importTimer);
  _importTimer = null;
  const running = [..._status.values()].some((status) => status.importRunning || status.historyImport?.status === "running");
  if (!running) return;
  _importTimer = setTimeout(() => {
    _importTimer = null;
    if (document.querySelector("#usersList [data-user-setup-card]")) refreshUserSetupCards();
  }, IMPORT_POLL_MS);
}

// Loads the setup status of every added user and fills their card slots.
export async function refreshUserSetupCards() {
  if (!isInstallAdminView() || !document.querySelector("#usersList [data-user-setup-card]")) return;
  renderAll();
  try {
    const { response, body } = await requestJson("/api/users/setup-status");
    if (!response.ok) return;
    _status = new Map((Array.isArray(body.users) ? body.users : []).map((status) => [status.username, status]));
    renderAll();
    scheduleImportPoll();
  } catch {
    // The cards keep their normal options when the status can't be read.
  }
}

function setMessage(name, text, tone = "muted") {
  if (text) _messages.set(name, { text, tone });
  else _messages.delete(name);
  const status = _status.get(name);
  const slot = slotFor(name);
  if (status && slot) renderSlot(slot, status);
}

function updateLinks(name, links) {
  const status = _status.get(name);
  if (status && Array.isArray(links)) _status.set(name, { ...status, links });
}

async function unlink(name, provider, button) {
  if (button.dataset.confirm !== "1") {
    button.dataset.confirm = "1";
    button.textContent = "Confirm unlink";
    setTimeout(() => {
      if (!button.isConnected) return;
      delete button.dataset.confirm;
      button.textContent = "Unlink";
    }, 5000);
    return;
  }
  const link = (_status.get(name)?.links || []).find((entry) => entry.provider === provider);
  if (!link) return;
  setMessage(name, `Unlinking ${PROVIDER_LABELS[provider]}...`);
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/links`, {
    method: "POST",
    body: JSON.stringify({ action: "remove", provider, serverId: link.serverId, remoteUserId: link.remoteUserId }),
  }).catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  if (!response.ok) return setMessage(name, setupErrorMessage(body, "Could not unlink."), "error");
  updateLinks(name, body.links);
  const plexNote = provider === "plex" ? " Their Plex sign-in is disabled so another user can link that account." : "";
  setMessage(name, `${PROVIDER_LABELS[provider]} unlinked.${plexNote} ${name}'s watch history is kept.`, "success");
}

function stopPlexFlow(name) {
  const flow = _plexFlows.get(name);
  if (flow?.timer) clearTimeout(flow.timer);
  _plexFlows.delete(name);
}

function plexFailed(name, body, fallback) {
  stopPlexFlow(name);
  const message = body?.code === "LINK_TAKEN"
    ? (body.linkedUser ? `This Plex account is already linked to the Plekt user ${body.linkedUser}.` : "This Plex account is already linked to another Plekt user.")
    : setupErrorMessage(body, fallback);
  _plexFlows.set(name, { status: "error", message });
  setMessage(name, "");
}

async function completePlexLink(name, flow) {
  _plexFlows.set(name, { ...flow, status: "saving" });
  setMessage(name, "");
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/plex/link/${encodeURIComponent(flow.flowId)}`, { method: "POST", body: "{}" })
    .catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  if (_plexFlows.get(name)?.flowId !== flow.flowId) return;
  if (!response.ok) return plexFailed(name, body, "Plex could not be linked.");
  stopPlexFlow(name);
  setMessage(name, `Plex linked for ${name}.`, "success");
  refreshUserSetupCards();
}

async function pollPlexFlow(name, flowId) {
  const flow = _plexFlows.get(name);
  if (!flow || flow.flowId !== flowId) return;
  if (!slotFor(name)) {
    stopPlexFlow(name);
    return;
  }
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/plex/link/${encodeURIComponent(flowId)}`)
    .catch(() => ({ response: { ok: true, status: 200 }, body: { status: "pending" } }));
  if (_plexFlows.get(name)?.flowId !== flowId) return;
  if (response.status === 410 || body.status === "expired") return plexFailed(name, { error: "The Plex sign-in link expired. Try again." });
  if (!response.ok) return plexFailed(name, body, "Plex sign-in failed.");
  if (body.status === "linked") {
    stopPlexFlow(name);
    return refreshUserSetupCards();
  }
  if (body.status === "authorised") {
    if (body.serverAccessible === false) return plexFailed(name, { code: "SERVER_NOT_SHARED" });
    return completePlexLink(name, flow);
  }
  flow.timer = setTimeout(() => pollPlexFlow(name, flowId), PLEX_POLL_MS);
}

async function startPlexLink(name) {
  stopPlexFlow(name);
  _plexFlows.set(name, { status: "starting" });
  setMessage(name, "");
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/plex/link`, { method: "POST", body: "{}" })
    .catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  if (_plexFlows.get(name)?.status !== "starting") return;
  if (!response.ok || !body.flowId || !body.authUrl) return plexFailed(name, body, "Plex sign-in could not start.");
  const flow = { status: "waiting", flowId: body.flowId, authUrl: body.authUrl };
  _plexFlows.set(name, flow);
  setMessage(name, "");
  flow.timer = setTimeout(() => pollPlexFlow(name, flow.flowId), PLEX_POLL_MS);
}

async function copyPlexUrl(slot, name) {
  const input = slot.querySelector("[data-setup-plex-url]");
  if (!input) return;
  try {
    await navigator.clipboard.writeText(input.value);
    setMessage(name, "Sign-in link copied.", "success");
  } catch {
    input.select();
    setMessage(name, "Select the link and copy it.", "muted");
  }
}

async function setPassword(form, name) {
  const input = form.querySelector('input[name="password"]');
  setMessage(name, "Setting password...");
  const { response, body } = await requestJson("/api/users/password", { method: "POST", body: JSON.stringify({ name, password: String(input?.value || "") }) })
    .catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  if (!response.ok) return setMessage(name, body.error || "Could not set password.", "error");
  const status = _status.get(name);
  if (status) _status.set(name, { ...status, hasPassword: true });
  setMessage(name, `Password set. ${name} can sign in now.`, "success");
}

export function bindUserSetupCards(list, { authHeaders } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  list.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const slot = target?.closest("[data-user-setup-card]");
    if (!slot) return;
    const name = slot.getAttribute("data-user-setup-card") || "";
    const unlinkButton = target.closest("[data-setup-unlink]");
    if (unlinkButton) return void unlink(name, unlinkButton.getAttribute("data-setup-unlink"), unlinkButton);
    const plexButton = target.closest("[data-setup-plex]");
    if (plexButton) {
      const action = plexButton.getAttribute("data-setup-plex");
      if (action === "start") startPlexLink(name);
      else if (action === "copy") copyPlexUrl(slot, name);
      else if (action === "cancel") {
        stopPlexFlow(name);
        setMessage(name, "");
      }
      return;
    }
    if (target.closest("[data-setup-open-options]")) {
      const details = slot.closest("[data-user-card]")?.querySelector("details.user-options-details");
      if (details) {
        details.open = true;
        details.querySelector("summary")?.focus();
      }
    }
  });
  list.addEventListener("submit", (event) => {
    const form = event.target instanceof HTMLFormElement && event.target.matches("[data-setup-password-form]") ? event.target : null;
    if (!form) return;
    event.preventDefault();
    const name = form.closest("[data-user-setup-card]")?.getAttribute("data-user-setup-card") || "";
    if (name) setPassword(form, name);
  });
}
