// Settings > Users card additions for users added from the server (install
// administrator only): history import status (polled while it runs), links
// per provider with Unlink (Plex states as a small coloured dot and plain text),
// Link Emby / Link Jellyfin for a connected server the user has no link for (an
// inline picker of that server's people who can be linked, from
// GET /api/users/server-people; linking starts their one-time history import), "No password yet" with Set password,
// and the Link Plex sign-in. Data comes from GET /api/users/setup-status; the
// Link Plex flow uses /api/users/:name/plex/link. settings-users.js renders an
// empty [data-user-setup-card] slot in each card and calls refreshUserSetupCards().

import { siloAdminKeySteps } from "./help-content.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, platformIconMarkup, serviceIconMarkup } from "./utils.js?v=2.8.0.0.12";
import { isInstallAdminView } from "./user-setup-panel.js?v=2.8.0.0.12";
import { PROVIDER_LABELS, captureSlotInputs, describeImport, linkServerLabel, SERVER_ICON_ORDER, serverIcons, linkablePeople, personKey, plexRowState, restoreSlotInputs, setupErrorMessage, SILO_PASTE_CODES, siloLinkResult } from "./user-setup-logic.js?v=2.8.0.0.12";

const IMPORT_POLL_MS = 4000;
const PLEX_POLL_MS = 2500;

let _authHeaders = () => ({ "Content-Type": "application/json" });
let _status = new Map();
let _servers = {};
let _serverAddresses = {};
let _adminServerList = [];
let _adminServers = [];
const _useConfirm = new Set();
const _pickers = new Map();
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

// personal: the user's own connection for this provider ("none", "same_server"
// or "other_server"); it overrides the link until Use link replaces it.
function linkRow(name, provider, link, personal = "none") {
  const label = PROVIDER_LABELS[provider];
  const remote = link ? escapeHtml(link.remoteUsername || link.remoteUserId) : "";
  const accountLabel = provider === "silo" && link?.accountName ? `<span class="link-server">${escapeHtml(link.accountName)}</span>` : "";
  const serverIdAttr = link?.serverId ? ` data-setup-server-id="${escapeAttribute(link.serverId)}"` : "";
  const overridden = personal === "same_server" || personal === "other_server";
  const state = overridden ? ` <span class="status-dot is-warning">${personal === "other_server" ? "Overridden by their own connection to another server" : "Overridden by their own connection"}</span>` : "";
  const confirmKey = link?.serverId ? `${name}:${provider}:${link.serverId}` : `${name}:${provider}`;
  const confirming = _useConfirm.has(confirmKey) || _useConfirm.has(`${name}:${provider}`);
  const remoteIdAttr = link?.remoteUserId ? ` data-setup-remote-user-id="${escapeAttribute(link.remoteUserId)}"` : "";
  const remoteAccountAttr = link?.remoteAccountId ? ` data-setup-remote-account-id="${escapeAttribute(link.remoteAccountId)}"` : "";
  const useLink = personal === "same_server" ? `<button class="button-ghost button-small sync-action-btn" type="button"${serverIdAttr} data-setup-use-link="${provider}">${confirming ? "Replace their connection" : "Use link"}</button>` : "";
  return `
    <div class="link-row">
      <span class="link-provider">${serviceIconMarkup(provider)}${label}</span>
      <span class="link-remote">${remote}${accountLabel}${state}</span>
      <span class="link-actions">${useLink}<button class="link-button" type="button" data-setup-unlink="${provider}"${serverIdAttr}${remoteIdAttr}${remoteAccountAttr}>Unlink</button></span>
    </div>`;
}

// A connected Emby/Jellyfin server the user has no link for: "Not linked" with
// Link <server>, or the open picker of that server's linkable people.
function unlinkedRow(name, provider, personal = "none", serverInfo = null, emptyLabel = "Not linked") {
  const label = PROVIDER_LABELS[provider];
  const picker = _pickers.get(name);
  const serverId = String(serverInfo?.serverId || "");
  const serverIdAttr = serverId ? ` data-setup-server-id="${escapeAttribute(serverId)}"` : "";
  const otherServer = personal === "other_server";
  const warning = personal === "same_server"
    ? `<span class="message" data-tone="warning" role="alert">${escapeHtml(name)} has their own ${label} connection; linking replaces it.</span>`
    : otherServer ? `<span class="message" data-tone="muted" role="status">${escapeHtml(name)} also has their own ${label} connection to another server; both stay active side-by-side.</span>` : "";
  const pickerMatches = picker?.provider === provider && (!serverId || !picker.serverId || picker.serverId === serverId);
  if (!pickerMatches) {
    return `<div class="link-row"><span class="link-provider">${serviceIconMarkup(provider)}${label}</span><span class="link-remote is-empty">${emptyLabel}</span><button class="button-ghost button-small sync-action-btn" type="button"${serverIdAttr} data-setup-link="${provider}">Link ${label}</button></div>`;
  }
  let body;
  if (picker.status === "loading") body = `<span class="message" role="status">Looking for people on your ${label} server...</span>`;
  else if (picker.status === "error" && !picker.people) body = `<span class="message" data-tone="error" role="alert">${escapeHtml(picker.message)}</span>`;
  else if (!picker.people.length) body = `<span class="message">No one on your ${label} server can be linked. People already linked to a Plekt user and the account Plekt signs in as aren't listed.</span>`;
  else {
    const options = picker.people.map((person) => {
      const value = provider === "silo" ? personKey(person) : person.remoteUserId;
      const account = person.accountName ? ` (${person.accountName})` : "";
      return `<option value="${escapeAttribute(value)}"${value === picker.selected ? " selected" : ""}>${escapeHtml(person.remoteUsername || person.remoteUserId)}${escapeHtml(account)}${person.disabled ? " (disabled on the server)" : ""}</option>`;
    }).join("");
    const siloKey = provider === "silo" ? `<details class="silo-paste-key" data-setup-silo-paste${picker.pasteOpen ? " open" : ""}><summary>Paste a key instead</summary>${siloStepsFor(picker)}<label class="link-profile-key">Their Silo API key<input class="field" type="password" data-setup-silo-profile-key autocomplete="off" data-lpignore="true" data-1p-ignore="true" aria-label="Silo API key for ${escapeAttribute(name)}" /></label></details>` : "";
    body = `
          <span class="message">${provider === "silo" ? `Choose their Silo profile. Plekt creates a key for their Silo account and selects every library they can see. Their new Silo plays then go to ${escapeHtml(name)}.` : `Choose their ${label} account. Linking imports their past ${label} history once (after a backup) and sends their new ${label} plays to ${escapeHtml(name)}.`}</span>
          ${warning}
          <div class="link-picker-controls">
            <select class="field" data-setup-link-person aria-label="${label} account for ${escapeAttribute(name)}" ${picker.status === "saving" ? "disabled" : ""}>${options}</select>
            <button class="button-primary is-ready button-small sync-action-btn" type="button" data-setup-link-confirm ${picker.status === "saving" ? "disabled" : ""}>${picker.status === "saving" ? "Linking..." : `Link ${label}`}</button>
          </div>
          ${picker.status === "error" ? `<span class="message" data-tone="error" role="alert">${escapeHtml(picker.message)}</span>` : ""}
          ${siloKey}`;
  }
  return `
      <div class="link-row">
        <span class="link-provider">${serviceIconMarkup(provider)}${label}</span>
        <span class="link-remote is-empty">${emptyLabel}</span>
        <button class="button-ghost button-small sync-action-btn" type="button" data-setup-link-cancel>Cancel</button>
        <div class="link-pending link-picker">${body}
        </div>
      </div>`;
}

function plexRow(name, link, plexSetup) {
  const flow = _plexFlows.get(name);
  const state = plexRowState(link, flow, plexSetup);
  const cancel = `<button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="cancel">Cancel</button>`;
  if (state.kind === "starting" || state.kind === "saving") {
    return `<div class="link-row"><span class="link-provider">${serviceIconMarkup("plex")}Plex</span><span class="link-remote"><span class="status-dot is-warning">${state.kind === "saving" ? "Saving Plex link..." : "Starting Plex sign-in..."}</span></span>${cancel}</div>`;
  }
  if (state.kind === "waiting") {
    return `
      <div class="link-row">
        <span class="link-provider">${serviceIconMarkup("plex")}Plex</span>
        <span class="link-remote"><span class="status-dot is-warning">Waiting for ${escapeHtml(name)} to sign in to Plex</span></span>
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
    return `<div class="link-row"><span class="link-provider">${serviceIconMarkup("plex")}Plex</span><span class="link-remote"><span class="message" data-tone="error" role="alert">${escapeHtml(state.text)}</span></span><button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="start">Try again</button></div>`;
  }
  if (state.kind === "linked") {
    return `<div class="link-row"><span class="link-provider">${serviceIconMarkup("plex")}Plex</span><span class="link-remote">${escapeHtml(state.text)} <span class="status-dot is-ok">Signed in</span></span><button class="link-button" type="button" data-setup-unlink="plex">Unlink</button></div>`;
  }
  if (state.kind === "needs_relink") {
    return `<div class="link-row"><span class="link-provider">${serviceIconMarkup("plex")}Plex</span><span class="link-remote">${escapeHtml(state.text)} <span class="status-dot is-warning">Needs Link Plex again</span></span><button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="start">Link Plex</button><button class="link-button" type="button" data-setup-unlink="plex">Unlink</button></div>`;
  }
  return `<div class="link-row"><span class="link-provider">${serviceIconMarkup("plex")}Plex</span><span class="link-remote is-empty">Not linked</span><button class="button-ghost button-small sync-action-btn" type="button" data-setup-plex="start">Link Plex</button></div>`;
}

// The row's server address as a muted line under the account name: inserted at
// the end of the row's link-remote cell.
function withServerLine(html, label) {
  if (!label) return html;
  const start = html.indexOf('class="link-remote');
  if (start < 0) return html;
  const pattern = /<span\b|<\/span>/g;
  pattern.lastIndex = html.indexOf(">", start) + 1;
  let depth = 1;
  let match;
  while ((match = pattern.exec(html))) {
    depth += match[0] === "</span>" ? -1 : 1;
    if (!depth) {
      const line = `<span class="link-server">${escapeHtml(label)}</span>`;
      return `${html.slice(0, match.index)}${line}${html.slice(match.index)}`;
    }
  }
  return html;
}

// A link-specific notice as a full-width line inside its row (before the row's
// closing tag).
function withRowNote(html, message) {
  const at = html.lastIndexOf("</div>");
  const note = `<p class="message link-row-message" role="status" aria-live="polite" data-tone="${message.tone || "muted"}">${escapeHtml(message.text)}</p>`;
  return `${html.slice(0, at)}${note}${html.slice(at)}`;
}

function renderPlexMultiServerBreakdown(plexLinks = [], plexSetup = {}, adminPlexServers = []) {
  if (adminPlexServers.length <= 1 && plexLinks.length <= 1) return "";
  const statusByServerId = new Map((Array.isArray(plexSetup?.links) ? plexSetup.links : []).map((entry) => [entry.serverId, entry]));
  const linkByServerId = new Map(plexLinks.map((entry) => [entry.serverId, entry]));
  const entries = [];
  const seen = new Set();
  for (const srv of adminPlexServers) {
    if (srv.serverId) seen.add(srv.serverId);
    const link = linkByServerId.get(srv.serverId) || null;
    const st = statusByServerId.get(srv.serverId);
    entries.push({ serverId: srv.serverId, name: srv.serverName || srv.address || "Plex", link, linked: st?.state === "linked" });
  }
  for (const link of plexLinks) {
    if (link.serverId && seen.has(link.serverId)) continue;
    const st = statusByServerId.get(link.serverId);
    entries.push({ serverId: link.serverId, name: "Unknown Plex server", link, linked: st?.state === "linked" });
  }
  if (!entries.length) return "";
  return `<div class="plex-multi-server-list">${entries.map((entry) => {
    const dot = entry.link
      ? (entry.linked ? `<span class="status-dot is-ok">Signed in</span>` : `<span class="status-dot is-warning">Needs Link Plex</span>`)
      : `<span class="status-dot">Not linked</span>`;
    const unlinkBtn = entry.link
      ? `<button class="link-button" type="button" data-setup-unlink="plex" data-setup-server-id="${escapeAttribute(entry.serverId)}">Unlink</button>`
      : "";
    return `<div class="plex-multi-server-item"><span>${escapeHtml(entry.name)}</span><span class="plex-multi-server-item-status">${dot}${unlinkBtn}</span></div>`;
  }).join("")}</div>`;
}

function renderPersonalConnectionsGroup(name, connections = []) {
  const personal = (Array.isArray(connections) ? connections : []).filter((entry) => entry && !entry.linkedViaAdmin);
  if (!personal.length) return "";
  const providerCounts = new Map();
  for (const entry of personal) {
    providerCounts.set(entry.provider, (providerCounts.get(entry.provider) || 0) + 1);
  }
  return `
    <div class="user-setup-links">
      <div class="setup-group">
        <div class="setup-group-head"><b>Personal &amp; friend servers</b><span>Added by ${escapeHtml(name)} alongside your linked servers.</span></div>
        <div class="link-list">
          ${personal.map((entry) => {
            const providerLabel = PROVIDER_LABELS[entry.provider] || entry.provider;
            const serverLabel = entry.serverName || entry.address || providerLabel;
            const ownership = entry.serverOwned === false ? "Shared server" : "Personal server";
            const account = entry.account ? `${entry.account} (${ownership})` : ownership;
            const hostLine = entry.address && entry.address !== serverLabel ? `${serverLabel} (${entry.address})` : serverLabel;
            return `<div class="link-row">
              <span class="link-provider">${serviceIconMarkup(entry.provider)}${escapeHtml(providerLabel)}</span>
              <span class="link-remote">${escapeHtml(account)}<span class="link-server">${escapeHtml(hostLine)}</span></span>
              <span class="status-dot is-ok">Active</span>
            </div>`;
          }).join("")}
        </div>
      </div>
    </div>`;
}

function renderSlot(slot, status) {
  const name = status.username;
  const links = Array.isArray(status.links) ? status.links : [];
  const byProvider = (provider) => links.find((link) => link.provider === provider) || null;
  const overridden = ["emby", "jellyfin"].filter((provider) => byProvider(provider) && ["same_server", "other_server"].includes(status.personal?.[provider]));
  const importLine = describeImport(status.historyImport, { running: status.importRunning, overridden });
  const message = _messages.get(name);
  const embyLikeRows = ["emby", "jellyfin"].flatMap((provider) => {
    const adminList = _adminServerList.filter((srv) => srv.provider === provider);
    const providerLinks = links.filter((link) => link.provider === provider);
    if (adminList.length <= 1 && providerLinks.length <= 1) {
      const link = byProvider(provider);
      const html = link ? linkRow(name, provider, link, status.personal?.[provider]) : _servers[provider] ? unlinkedRow(name, provider, status.personal?.[provider]) : "";
      return html ? [[provider, html, null]] : [];
    }
    const items = [];
    const seenIds = new Set();
    for (const srv of adminList) {
      const matched = providerLinks.find((entry) => !srv.serverId || entry.serverId === srv.serverId) || null;
      if (matched?.serverId) seenIds.add(matched.serverId);
      const html = matched
        ? linkRow(name, provider, matched, status.personal?.[provider])
        : unlinkedRow(name, provider, status.personal?.[provider], srv);
      items.push([provider, html, matched || { serverId: srv.serverId }]);
    }
    for (const link of providerLinks) {
      if (link.serverId && seenIds.has(link.serverId)) continue;
      items.push([provider, linkRow(name, provider, link, status.personal?.[provider]), link]);
    }
    return items;
  });
  const plexSetup = status.plexSetupDetails || status.plexSetup;
  const adminPlexServers = _adminServerList.filter((srv) => srv.provider === "plex");
  const plexLinks = links.filter((link) => link.provider === "plex");
  const plexBreakdown = renderPlexMultiServerBreakdown(plexLinks, plexSetup, adminPlexServers);
  const plexBaseHtml = plexRow(name, byProvider("plex"), plexSetup);
  const plexHtml = plexBreakdown
    ? plexBaseHtml.replace(/<\/div>\s*$/, `${plexBreakdown}</div>`)
    : plexBaseHtml;
  const rows = [
    ...embyLikeRows,
    ["plex", plexHtml, null],
  ].filter(([, html]) => html);
  const siloLinks = links.filter((link) => link.provider === "silo");
  const siloRows = siloLinks.map((link) => ["silo", linkRow(name, "silo", link), link]);
  if (_servers.silo) siloRows.push(["silo", unlinkedRow(name, "silo", "none", null, siloLinks.length ? "Add another profile" : undefined), null]);
  rows.push(...siloRows);
  // A notice about one link goes under that row; anything else (or a row that
  // is no longer shown) goes at the end of the Links box.
  const rowMessage = message?.provider && rows.some(([provider]) => provider === message.provider) ? message : null;
  const cardMessage = rowMessage ? null : message;
  const captured = captureSlotInputs(slot);
  let rowMessagePlaced = false;
  slot.innerHTML = `
    <div class="user-setup-links">
      ${importLine ? `<div class="import-line"><span class="message" data-tone="${importLine.tone}">${escapeHtml(importLine.text)}</span>${importLine.running ? `<span class="progress is-running" aria-hidden="true"><i></i></span>` : ""}${importLine.note ? `<span class="message" data-tone="${importLine.note.tone}">${escapeHtml(importLine.note.text)}</span>` : ""}</div>` : ""}
      <div class="setup-group">
        <div class="setup-group-head"><b>Links</b><span>Plays on these accounts go to ${escapeHtml(name)}.</span></div>
        <div class="link-list">
      ${rows.map(([provider, html, targetLink]) => {
            if (!targetLink) {
              const row = withServerLine(html, linkServerLabel(provider, byProvider(provider), _serverAddresses));
              return rowMessage?.provider === provider && !rowMessagePlaced ? withRowNote(row, rowMessage) : row;
            }
            const row = withServerLine(html, linkServerLabel(provider, targetLink, _serverAddresses, _adminServerList));
            const matchesMsg = rowMessage?.provider === provider
              && !rowMessagePlaced
              && (!rowMessage.serverId || !targetLink?.serverId || rowMessage.serverId === targetLink.serverId);
            if (matchesMsg) rowMessagePlaced = true;
            return matchesMsg ? withRowNote(row, rowMessage) : row;
          }).join("")}
        </div>
      </div>
      <p class="message" role="status" aria-live="polite" data-tone="${cardMessage?.tone || "muted"}" data-setup-card-status>${escapeHtml(cardMessage?.text || "")}</p>
    </div>
    ${renderPersonalConnectionsGroup(name, status.connections)}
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
    </div>`}`;
  restoreSlotInputs(slot, captured);
  slot.hidden = false;
  const title = slot.closest("[data-user-card]")?.querySelector(".sync-heading-title");
  title?.querySelector("[data-setup-no-password]")?.remove();
  if (title && !status.hasPassword) title.insertAdjacentHTML("beforeend", `<span class="card-status-text is-warning" data-setup-no-password>No password yet</span>`);
}

// The media server icons in each card heading (the install administrator's
// card uses their own connections). Platform icons only, no pills.
function renderHeaderServers() {
  for (const card of document.querySelectorAll("#usersList [data-user-card]")) {
    const cell = card.querySelector("[data-user-card-servers]");
    if (!cell) continue;
    const userStatus = _status.get(card.getAttribute("data-user-card") || "");
    const servers = card.hasAttribute("data-install-admin") ? _adminServers : (userStatus?.connections?.length ? userStatus.connections : userStatus?.mediaServers);
    // Four fixed slots (Plex, Emby, Jellyfin, Silo), empty ones kept, so a server
    // sits at the same place on every card.
    const icons = serverIcons(servers);
    cell.innerHTML = SERVER_ICON_ORDER.map((provider) => {
      const icon = icons.find((entry) => entry.provider === provider);
      return icon
        ? `<span class="user-card-server" data-server="${provider}" role="img" aria-label="${escapeAttribute(icon.label)}" title="${escapeAttribute(icon.label)}">${platformIconMarkup(icon.provider, "user-card-server-icon")}</span>`
        : `<span class="user-card-server is-empty" data-server="${provider}" aria-hidden="true"></span>`;
    }).join("");
  }
}

function renderAll() {
  for (const status of _status.values()) {
    const slot = slotFor(status.username);
    if (slot) renderSlot(slot, status);
  }
  renderHeaderServers();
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

function clearFinishedImportNotices() {
  for (const [name, message] of [..._messages]) {
    const status = _status.get(name);
    if (message.untilImportDone && status && !status.importRunning && status.historyImport?.status !== "running") _messages.delete(name);
  }
}

// Loads the setup status of every added user and fills their card slots.
export async function refreshUserSetupCards() {
  if (!isInstallAdminView() || !document.querySelector("#usersList [data-user-card]")) return;
  renderAll();
  try {
    const { response, body } = await requestJson("/api/users/setup-status");
    if (!response.ok) return;
    _status = new Map((Array.isArray(body.users) ? body.users : []).map((status) => [status.username, status]));
    _servers = body.servers && typeof body.servers === "object" ? body.servers : {};
    _serverAddresses = body.serverAddresses && typeof body.serverAddresses === "object" ? body.serverAddresses : {};
    _adminServerList = Array.isArray(body.adminServers) ? body.adminServers : [];
    _adminServers = Array.isArray(body.admin?.connections) && body.admin.connections.length
      ? body.admin.connections
      : (Array.isArray(body.admin?.mediaServers) ? body.admin.mediaServers : []);
    clearFinishedImportNotices();
    renderAll();
    scheduleImportPoll();
  } catch {
    // The cards keep their normal options when the status can't be read.
  }
}

// provider: the link row the notice belongs to ("" for the card).
function setMessage(name, text, tone = "muted", provider = "", serverId = "") {
  if (text) _messages.set(name, { text, tone, provider, serverId });
  else _messages.delete(name);
  const status = _status.get(name);
  const slot = slotFor(name);
  if (status && slot) renderSlot(slot, status);
}

function updateLinks(name, links) {
  const status = _status.get(name);
  if (status && Array.isArray(links)) _status.set(name, { ...status, links });
}

async function unlink(name, provider, button, serverId = "") {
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
  const remoteUserId = button.getAttribute("data-setup-remote-user-id") || "";
  const remoteAccountId = button.getAttribute("data-setup-remote-account-id") || "";
  const link = (_status.get(name)?.links || []).find((entry) => entry.provider === provider && (!serverId || entry.serverId === serverId) && (!remoteUserId || entry.remoteUserId === remoteUserId) && (!remoteAccountId || entry.remoteAccountId === remoteAccountId));
  if (!link) return;
  setMessage(name, `Unlinking ${PROVIDER_LABELS[provider]}...`, "muted", provider, link.serverId);
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/links`, {
    method: "POST",
    body: JSON.stringify({ action: "remove", provider, serverId: link.serverId, remoteUserId: link.remoteUserId, ...(provider === "silo" ? { remoteAccountId: link.remoteAccountId } : {}) }),
  }).catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  if (!response.ok) return setMessage(name, setupErrorMessage(body, "Could not unlink."), "error", provider, link.serverId);
  updateLinks(name, body.links);
  const plexNote = provider === "plex" ? " Their Plex sign-in is disabled so another user can link that account." : "";
  const keyNote = body.keyWarning ? ` ${body.keyWarning}` : body.keyDeleted ? " The key Plekt created in Silo is deleted." : "";
  setMessage(name, `${PROVIDER_LABELS[provider]} unlinked.${plexNote}${keyNote} ${name}'s watch history is kept.`, body.keyWarning ? "warning" : "success", provider);
  if (link.serverId && _messages.has(name)) _messages.get(name).serverId = link.serverId;
  refreshUserSetupCards();
}

async function openLinkPicker(name, provider, serverId = "") {
  _pickers.set(name, { provider, serverId, status: "loading" });
  setMessage(name, "");
  const { response, body } = await requestJson("/api/users/server-people")
    .catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  const active = _pickers.get(name);
  if (active?.provider !== provider || (serverId && active?.serverId !== serverId)) return;
  const serverList = Array.isArray(body?.servers)
    ? body.servers.filter((entry) => entry?.provider === provider)
    : (Array.isArray(body?.[provider]?.servers) ? body[provider].servers : []);
  const section = (serverId && serverList.find((entry) => entry.serverId === serverId)) || body?.[provider];
  let picker;
  if (!response.ok) picker = { provider, serverId, status: "error", message: setupErrorMessage(body, "Could not list the people on your server.") };
  else if (section?.error) picker = { provider, serverId, status: "error", message: section.error.message || "Plekt could not list these users." };
  else {
    const people = linkablePeople(section);
    picker = { provider, serverId, status: "ready", people, selected: people[0] ? (provider === "silo" ? personKey(people[0]) : people[0].remoteUserId) : "" };
  }
  _pickers.set(name, picker);
  setMessage(name, "");
}

async function confirmLink(name) {
  const picker = _pickers.get(name);
  const person = picker?.people?.find((entry) => (picker.provider === "silo" ? personKey(entry) : entry.remoteUserId) === picker.selected);
  if (!person || picker.status === "saving") return;
  // Without a pasted key, Plekt creates one in Silo.
  const profileApiKey = picker.provider === "silo" ? String(slotFor(name)?.querySelector("details[open] [data-setup-silo-profile-key]")?.value || "").trim() : "";
  const label = PROVIDER_LABELS[picker.provider];
  _pickers.set(name, { ...picker, status: "saving" });
  setMessage(name, "");
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/links`, {
    method: "POST",
    body: JSON.stringify({ action: "add", provider: person.provider, serverId: person.serverId, remoteUserId: person.remoteUserId, remoteUsername: person.remoteUsername || "", ...(person.provider === "silo" ? { remoteAccountId: person.remoteAccountId, profileApiKey } : {}), replacePersonal: _status.get(name)?.personal?.[person.provider] === "same_server" }),
  }).catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  const keyInput = slotFor(name)?.querySelector("[data-setup-silo-profile-key]");
  if (keyInput) keyInput.value = "";
  const redact = (message) => profileApiKey ? String(message || "").split(profileApiKey).join("[redacted]") : String(message || "");
  if (!response.ok) {
    _pickers.set(name, { ...picker, pasteOpen: picker.pasteOpen || SILO_PASTE_CODES.has(body?.code), status: "error", message: redact(setupErrorMessage(body, `Could not link ${label}.`)) });
    return setMessage(name, "");
  }
  _pickers.delete(name);
  linked(name, picker.provider, body, person.serverId);
}

// The steps name the Silo account the key must belong to, so they follow the picked person.
export function siloStepsFor(picker) {
  return siloAdminKeySteps(picker.people.find((person) => personKey(person) === picker.selected)?.accountName);
}

function linked(name, provider, body, serverId = "") {
  const label = PROVIDER_LABELS[provider];
  updateLinks(name, body.links);
  const replaced = body.replacedPersonal ? ` Their own ${label} connection was disconnected.` : "";
  const imported = body.historyImport?.queued ? ` Their past ${label} history is being imported.` : "";
  const silo = provider === "silo" ? siloLinkResult(name, body) : null;
  setMessage(name, silo?.text || `${label} linked.${replaced}${imported} New ${label} plays go to ${name}.`, silo?.tone || "success", provider);
  if (serverId && _messages.has(name)) _messages.get(name).serverId = serverId;
  // "...is being imported" is cleared once the import finishes; the import line then has the result.
  if (body.historyImport?.queued && _messages.has(name)) _messages.get(name).untilImportDone = true;
  refreshUserSetupCards();
}

// "Use link" on a link their own connection overrides: asks once, then replaces
// the connection with the link and imports, the same request as Link.
async function useLink(name, provider, serverId = "") {
  const label = PROVIDER_LABELS[provider];
  const key = serverId ? `${name}:${provider}:${serverId}` : `${name}:${provider}`;
  if (!_useConfirm.has(key)) {
    _useConfirm.add(key);
    setMessage(name, `${name} has their own ${label} connection; using the link replaces it and imports their ${label} history. Click Replace their connection to confirm.`, "warning", provider);
    if (serverId && _messages.has(name)) _messages.get(name).serverId = serverId;
    return;
  }
  _useConfirm.delete(key);
  const link = (_status.get(name)?.links || []).find((entry) => entry.provider === provider && (!serverId || entry.serverId === serverId));
  if (!link) return;
  setMessage(name, `Replacing ${name}'s own ${label} connection...`, "muted", provider, link.serverId);
  const { response, body } = await requestJson(`/api/users/${encodeURIComponent(name)}/links`, {
    method: "POST",
    body: JSON.stringify({ action: "add", provider, serverId: link.serverId, remoteUserId: link.remoteUserId, remoteUsername: link.remoteUsername || "", replacePersonal: true }),
  }).catch((error) => ({ response: { ok: false }, body: { error: error.message } }));
  if (!response.ok) return setMessage(name, setupErrorMessage(body, `Could not use the ${label} link.`), "error", provider, link.serverId);
  linked(name, provider, body, link.serverId);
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
  setMessage(name, `Plex linked for ${name}.`, "success", "plex");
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
    setMessage(name, "Sign-in link copied.", "success", "plex");
  } catch {
    input.select();
    setMessage(name, "Select the link and copy it.", "muted", "plex");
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

// Clears pending Use link confirmations (and their notice) when the
// administrator clicks anywhere else, including Unlink.
function cancelUseConfirm(event) {
  if (!_useConfirm.size) return;
  const target = event.target instanceof Element ? event.target : null;
  const button = target?.closest("[data-setup-use-link]");
  const slotName = button?.closest("[data-user-setup-card]")?.getAttribute("data-user-setup-card") || "";
  const provider = button?.getAttribute("data-setup-use-link") || "";
  const serverId = button?.getAttribute("data-setup-server-id") || "";
  const keep = button ? (serverId ? `${slotName}:${provider}:${serverId}` : `${slotName}:${provider}`) : "";
  for (const key of [..._useConfirm]) {
    if (key === keep) continue;
    _useConfirm.delete(key);
    const name = key.split(":")[0] || "";
    if (_messages.get(name)?.tone === "warning") setMessage(name, "");
    else setMessage(name, _messages.get(name)?.text || "", _messages.get(name)?.tone, _messages.get(name)?.provider, _messages.get(name)?.serverId);
  }
}

export function bindUserSetupCards(list, { authHeaders } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  document.addEventListener("click", cancelUseConfirm, true);
  list.addEventListener("toggle", (event) => {
    const paste = event.target instanceof Element && event.target.matches("[data-setup-silo-paste]") ? event.target : null;
    if (paste) {
      const pasteName = paste.closest("[data-user-setup-card]")?.getAttribute("data-user-setup-card") || "";
      if (_pickers.has(pasteName)) _pickers.get(pasteName).pasteOpen = paste.open;
      return;
    }
    const details = event.target instanceof Element && event.target.matches("details.user-card-details") ? event.target : null;
    if (!details || details.open) return;
    const slot = details.querySelector("[data-user-setup-card]");
    if (!slot) return;
    slot.querySelectorAll("[data-setup-silo-profile-key]").forEach((input) => { input.value = ""; });
    const name = slot.getAttribute("data-user-setup-card") || "";
    _pickers.delete(name);
    const status = _status.get(name);
    if (status) renderSlot(slot, status);
  }, true);
  list.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const slot = target?.closest("[data-user-setup-card]");
    if (!slot) return;
    const name = slot.getAttribute("data-user-setup-card") || "";
    const linkButton = target.closest("[data-setup-link]");
    if (linkButton) return void openLinkPicker(name, linkButton.getAttribute("data-setup-link"), linkButton.getAttribute("data-setup-server-id") || "");
    if (target.closest("[data-setup-link-confirm]")) return void confirmLink(name);
    if (target.closest("[data-setup-link-cancel]")) {
      slot.querySelectorAll("[data-setup-silo-profile-key]").forEach((input) => { input.value = ""; });
      _pickers.delete(name);
      return void setMessage(name, "");
    }
    const useButton = target.closest("[data-setup-use-link]");
    if (useButton) return void useLink(name, useButton.getAttribute("data-setup-use-link"), useButton.getAttribute("data-setup-server-id") || "");
    const unlinkButton = target.closest("[data-setup-unlink]");
    if (unlinkButton) return void unlink(name, unlinkButton.getAttribute("data-setup-unlink"), unlinkButton, unlinkButton.getAttribute("data-setup-server-id") || "");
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
  list.addEventListener("change", (event) => {
    const select = event.target instanceof Element && event.target.matches("[data-setup-link-person]") ? event.target : null;
    const name = select?.closest("[data-user-setup-card]")?.getAttribute("data-user-setup-card") || "";
    const picker = name ? _pickers.get(name) : null;
    if (picker) {
      if (picker.selected !== select.value) {
        const keyInput = select.closest("[data-user-setup-card]")?.querySelector("[data-setup-silo-profile-key]");
        if (keyInput) keyInput.value = "";
      }
      const next = { ...picker, selected: select.value };
      _pickers.set(name, next);
      const steps = select.closest("[data-user-setup-card]")?.querySelector(".silo-key-steps");
      if (steps) steps.outerHTML = siloStepsFor(next);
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
