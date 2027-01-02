// Settings > Connections > Plekt Companion: name, connect and revoke the
// browsers that may send watches with the Companion extension. A new token is
// shown once, straight after it is made. Also the "Sign out all sessions" box on
// General > Account, which leaves those browsers connected.
import { getWebhookPath } from "./auth.js?v=2.8.0.0.12";
import { settingsViewer } from "./user-role-settings.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, isDemoMode, openConfirmDialog } from "./utils.js?v=2.8.0.0.12";

let bound = false;
let copy = async () => {};
let latestLoad = 0;
let shown = false;
let newBrowser = "";
let newBrowserTimer = 0;

const byId = (id) => document.getElementById(id);

async function request(url, { method = "GET", body } = {}) {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

/** The address the extension needs: this Plekt, plus the user's own path when they are not the administrator. */
export function companionAddress(origin, webhookPath) {
  return `${origin}${String(webhookPath || "").replace(/\/api\/webhook.*$/, "")}`;
}

const dateTime = (value) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function companionBrowserHtml(browser) {
  const details = [
    browser.lastUsedAt ? `Last used ${dateTime(browser.lastUsedAt)}` : "Not used yet",
    browser.extensionVersion ? `Companion ${browser.extensionVersion}` : "",
    `Added ${dateTime(browser.createdAt)}`,
    `Token ${browser.prefix}...`,
  ].filter(Boolean);
  return `<li class="companion-browser">
    <div class="companion-browser-copy"><b>${escapeHtml(browser.label)}</b><span>${details.map(escapeHtml).join(" &middot; ")}</span></div>
    <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-companion-revoke="${escapeAttribute(browser.id)}" data-companion-label="${escapeAttribute(browser.label)}" aria-label="Revoke ${escapeAttribute(browser.label)}">Revoke</button>
  </li>`;
}

const SERVICES = [
  ["netflix", "Netflix", `<img class="settings-service-icon" src="/icons/netflix.svg?v=2.8.0.0.12" alt="" />`],
  ["primevideo", "Prime Video", `<svg class="settings-service-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M10 9l5 3-5 3z" fill="currentColor"/></svg>`],
];

/** One row for each service: what it brought, and what still needs an answer. */
export function companionServicesHtml(services = []) {
  return SERVICES.map(([id, name, icon]) => {
    const row = services.find((entry) => entry.service === id);
    const count = (value) => value.toLocaleString();
    const [text, tone] = !row ? ["Nothing received", "muted"] : row.importing ? ["Importing", "muted"]
      : row.waiting ? [`${count(row.waiting)} to check`, "warning"]
        : row.checking ? ["Matching titles", "muted"]
          : row.unfinished ? ["Maybe not finished", "muted"] : ["Up to date", "success"];
    const details = row ? [
      `${count(row.added)} added to your history`,
      row.already ? `${count(row.already)} already there` : "",
      row.checking ? `${count(row.checking)} being matched` : "",
      `Last new entry ${dateTime(row.lastReceivedAt)}`,
    ].filter(Boolean).join(" &middot; ") : `Turn on ${name} in the extension to bring in what you watched`;
    return `<li class="companion-service">
      <div class="companion-browser-copy"><b class="companion-service-name">${icon}${name}</b><span>${details}</span></div>
      <span class="status-pill status-${tone}">${text}</span>
      ${row?.importing || row?.waiting || row?.unfinished ? `<a class="button-ghost sync-action-btn sync-tool-button" href="/companion-review?service=${id}" aria-label="${row.importing ? `${name}: see the import` : `Review ${name}`}">${row.importing ? "See import" : "Review"}</a>` : ""}
    </li>`;
  }).join("");
}

function showMessage(text, tone = "muted") {
  const message = byId("companionMessage");
  if (!message) return;
  message.textContent = text;
  message.dataset.tone = tone;
  message.hidden = !text;
}

function render({ browsers = [], services = [] }) {
  const pill = byId("companionStatus");
  pill.textContent = `${browsers.length} connected`;
  pill.className = "status-pill status-success";
  byId("companionBrowsers").innerHTML = browsers.map(companionBrowserHtml).join("");
  byId("companionBrowsersPanel").hidden = !browsers.length;
  byId("companionConnectTitle").textContent = browsers.length ? "Connect another browser" : "Connect a browser";
  // With nothing connected, the steps are what this card is for.
  if (!browsers.length && !shown) byId("companionConnectPanel").open = true;
  shown = true;
  byId("companionServices").innerHTML = browsers.length || services.length ? companionServicesHtml(services) : "";
  const connected = browsers.find((browser) => browser.id === newBrowser && browser.lastUsedAt);
  if (connected) {
    hideNewToken();
    byId("companionConnectPanel").open = false;
    showMessage(`${connected.label} is connected.`, "success");
  }
}

async function load() {
  if (document.body.classList.contains("auth-locked")) return;
  if (isDemoMode()) {
    byId("companionConnectPanel").open = true;
    showMessage("Not available in the demo.");
    byId("companionForm").querySelectorAll("input, button").forEach((control) => { control.disabled = true; });
    return;
  }
  const current = ++latestLoad;
  try {
    const data = await request("/api/companion-tokens");
    if (current === latestLoad) render(data);
  } catch (error) {
    if (current === latestLoad) showMessage(`Could not load your browsers: ${error.message}`, "error");
  }
}

// The token is kept only in this input and is removed when the box is closed or another page is opened.
function hideNewToken() {
  clearInterval(newBrowserTimer);
  newBrowser = "";
  const box = byId("companionNewToken");
  if (!box || box.hidden) return;
  box.hidden = true;
  byId("companionTokenValue").value = "";
}

async function createToken(event) {
  event.preventDefault();
  const label = byId("companionLabel");
  const button = byId("companionCreate");
  button.disabled = true;
  showMessage("");
  hideNewToken();
  try {
    const { token, browser } = await request("/api/companion-tokens", { method: "POST", body: { label: label.value } });
    byId("companionNewLabel").textContent = browser.label;
    byId("companionAddressValue").value = companionAddress(location.origin, getWebhookPath());
    byId("companionTokenValue").value = token;
    byId("companionNewToken").hidden = false;
    label.value = "";
    byId("companionTokenValue").focus();
    // The box closes by itself once the extension has used the token.
    newBrowser = browser.id;
    newBrowserTimer = setInterval(load, 5000);
    await load();
  } catch (error) {
    showMessage(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function revokeToken(button) {
  const label = button.dataset.companionLabel;
  const confirmed = await openConfirmDialog({
    title: `Revoke ${label}?`,
    body: "The extension in that browser stops sending watches to Plekt. What it already sent is kept.",
    confirmLabel: "Revoke",
    danger: true,
  });
  if (!confirmed) return;
  button.disabled = true;
  try {
    await request(`/api/companion-tokens/${encodeURIComponent(button.dataset.companionRevoke)}`, { method: "DELETE" });
    hideNewToken();
    showMessage(`${label} can no longer send watches.`, "success");
  } catch (error) {
    showMessage(error.message, "error");
  }
  await load();
}

// An administrator viewing another user's data manages that user's sessions in Settings > Users instead.
function refreshSessionsBox() {
  const viewer = settingsViewer(document.documentElement.classList);
  byId("accountSessions").hidden = viewer === "supervised";
  byId("accountSessionsScope").textContent = viewer === "admin" && !document.documentElement.classList.contains("elevated-admin")
    ? "Signs out every browser for you and every other user. This browser stays signed in."
    : "Signs out your account everywhere else. This browser stays signed in.";
}

async function signOutSessions() {
  const status = byId("accountSessionsStatus");
  const button = byId("accountSessionsButton");
  const show = (text, tone) => { status.textContent = text; status.dataset.tone = tone; };
  if (isDemoMode()) { show("Demo settings are read-only.", "muted"); return; }
  refreshSessionsBox();
  const confirmed = await openConfirmDialog({
    title: "Sign out all sessions?",
    body: byId("accountSessionsScope").textContent,
    note: "Browsers connected with Plekt Companion stay connected.",
    confirmLabel: "Sign out all sessions",
    danger: true,
  });
  if (!confirmed) return;
  button.disabled = true;
  try {
    await request("/api/auth/sessions/revoke-all", { method: "POST" });
    show("All other sessions have been signed out.", "success");
  } catch (error) {
    show(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

function onVisible(element, callback) {
  if (!element || !("IntersectionObserver" in window)) return;
  new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) callback();
  }).observe(element);
}

export function initCompanionSettings({ copyToClipboard } = {}) {
  if (typeof copyToClipboard === "function") copy = copyToClipboard;
  if (bound || !byId("companionForm")) return;
  bound = true;
  byId("companionForm").addEventListener("submit", createToken);
  byId("companionBrowsers").addEventListener("click", (event) => {
    const button = event.target.closest("[data-companion-revoke]");
    if (button) revokeToken(button);
  });
  byId("companionNewToken").addEventListener("click", (event) => {
    const button = event.target.closest("[data-companion-copy]");
    if (button) copy(byId(button.dataset.companionCopy).value, button);
  });
  byId("companionTokenDone").addEventListener("click", () => { hideNewToken(); byId("companionLabel").focus(); });
  byId("accountSessionsButton").addEventListener("click", signOutSessions);
  // Settings panels are shown and hidden without a page entry, so load when each one appears.
  onVisible(byId("companion"), load);
  // The card loses its size when another page opens, wherever this one was scrolled to.
  if ("ResizeObserver" in window) new ResizeObserver(() => { if (!byId("companion").offsetHeight) hideNewToken(); }).observe(byId("companion"));
  onVisible(byId("accountContent"), refreshSessionsBox);
}
