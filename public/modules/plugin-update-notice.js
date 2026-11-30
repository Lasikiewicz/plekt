// Plekt Emby/Jellyfin plugin update notice.
//
// GET /api/plugin-updates lists plugin-connected providers whose plugin is older
// than the newest GitHub release. The sidebar shows a notice above the sync status
// that opens Settings > Webhooks; Settings > Webhooks and the Media Servers cards
// list each update with its release link and the plekt.net Plugin Update Guide. Opening Settings > Webhooks re-checks.
// Dismissing the sidebar notice hides those versions until a newer release exists.
import { buildAuthHeaders } from "./auth.js?v=2.4.0.0.0";
import { state } from "./state.js?v=2.4.0.0.0";

const POLL_MS = 60 * 60 * 1000;
const PLUGIN_UPDATE_GUIDE_URL = "https://plekt.net/docs/update-emby-jellyfin-plugin/";
let pollTimer = null;
let updates = [];

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id);
}

function notice(update) {
  return update.installedVersion
    ? `You have ${update.installedVersion}; version ${update.latestVersion} is available.`
    : `Version ${update.latestVersion} is available.`;
}

function fillNotice(container, update) {
  const text = document.createElement("span");
  text.textContent = `${update.title}. ${notice(update)}`;
  const link = document.createElement("a");
  link.href = update.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "View release";
  const guide = document.createElement("a");
  guide.href = PLUGIN_UPDATE_GUIDE_URL;
  guide.target = "_blank";
  guide.rel = "noopener noreferrer";
  guide.textContent = "Plugin Update Guide";
  container.append(text, link, guide);
}

function renderCard(provider) {
  const container = byId(`${provider}PluginUpdateNotice`);
  if (!container) return;
  const update = updates.find((item) => item.provider === provider);
  container.replaceChildren();
  container.classList.toggle("hidden", !update);
  if (update) fillNotice(container, update);
}

function renderWebhooksList() {
  const container = byId("webhooksPluginUpdateNotice");
  if (!container) return;
  container.replaceChildren();
  container.classList.toggle("hidden", !updates.length);
  for (const update of updates) {
    const row = document.createElement("div");
    row.className = "plugin-update-notice";
    fillNotice(row, update);
    container.append(row);
  }
}

// One pending update reads "Emby Plugin Update Available" (or Jellyfin); both read
// "Emby / Jellyfin Plugin Updates Available". Either opens Settings > Webhooks.
function renderSidebar() {
  const container = byId("sidebarPluginUpdate");
  const link = byId("sidebarPluginUpdateLink");
  if (!container || !link) return;
  const pending = updates.filter((item) => !item.dismissed);
  container.classList.toggle("hidden", !pending.length);
  if (!pending.length) return;
  link.textContent = pending.length === 1 ? pending[0].title : "Emby / Jellyfin Plugin Updates Available";
  link.href = "/settings/webhooks";
  link.removeAttribute("target");
  link.title = pending.map((update) => `${update.title}: ${notice(update)}`).join(" ");
  container.dataset.pending = JSON.stringify(pending.map(({ provider, latestVersion }) => ({ provider, version: latestVersion })));
}

function render() {
  renderSidebar();
  renderWebhooksList();
  renderCard("emby");
  renderCard("jellyfin");
}

export async function loadPluginUpdates({ refresh = false } = {}) {
  if (!state.token) {
    updates = [];
    render();
    return updates;
  }
  try {
    const response = await fetch(refresh ? "/api/plugin-updates?refresh=1" : "/api/plugin-updates", { headers: buildAuthHeaders(state.token), cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    updates = response.ok && Array.isArray(body.updates) ? body.updates : [];
  } catch {
    updates = [];
  }
  render();
  return updates;
}

async function dismissSidebarNotice() {
  const container = byId("sidebarPluginUpdate");
  let pending = [];
  try {
    pending = JSON.parse(container?.dataset.pending || "[]");
  } catch {
    pending = [];
  }
  if (!pending.length) return;
  const providers = new Set(pending.map((item) => item.provider));
  updates = updates.map((item) => (providers.has(item.provider) ? { ...item, dismissed: true } : item));
  render();
  await Promise.all(pending.map((item) => fetch("/api/plugin-updates/dismiss", {
    method: "POST",
    headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
    body: JSON.stringify(item),
  }).catch(() => null)));
}

// Re-check whenever Settings > Webhooks becomes visible.
let webhooksObserver = null;
let webhooksVisible = false;

function watchWebhooksPage() {
  const row = byId("webhooks");
  const pane = row?.closest(".settings-pane");
  if (!row || webhooksObserver || typeof MutationObserver === "undefined") return;
  const check = () => {
    const visible = row.getClientRects().length > 0;
    if (visible && !webhooksVisible && state.token) loadPluginUpdates({ refresh: true });
    webhooksVisible = visible;
  };
  webhooksObserver = new MutationObserver(check);
  for (const target of [row, pane, byId("settings-view")].filter(Boolean)) {
    webhooksObserver.observe(target, { attributes: true, attributeFilter: ["class", "hidden", "style"] });
  }
  check();
}

let dismissBound = false;

export function startPluginUpdateNotice() {
  if (!dismissBound) {
    byId("sidebarPluginUpdateDismiss")?.addEventListener("click", () => { dismissSidebarNotice(); });
    dismissBound = true;
  }
  loadPluginUpdates();
  watchWebhooksPage();
  if (pollTimer) return;
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden" || !state.token) return;
    loadPluginUpdates();
  }, POLL_MS);
}

export function stopPluginUpdateNotice() {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = null;
  updates = [];
  render();
}
