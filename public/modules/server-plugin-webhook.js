// Per-server "Plugin & webhook" section inside each Media Servers card editor
// (settings-servers.js). Emby and Jellyfin cards show, for that server only:
// the Plekt plugin status (or, when no webhook reaches Plekt, how its updates
// arrive: plugin feed, update needed, or polling, with a one-line hint), its update notice, a Recheck button, the webhook URL
// with the secret already in it, the shared webhook secret (show, copy, rotate),
// and the platform setup guide with its "configured" confirmation. The Plex
// card shows its automatic-notifications note in the same section style.
// Admin-linked connections show no section. A signed-in user sees the Emby or
// Jellyfin section only when they need their own webhook (user-role-settings.js).
import { state } from "./state.js?v=2.8.0.0.13";
import { WEBHOOK_SECRET_CHANGED_EVENT, buildAuthHeaders, getWebhookPath, getWebhookToken } from "./auth.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.13";
import { embyWebhookSetup, jellyfinWebhookSetup } from "./help-content.js?v=2.8.0.0.13";
import {
  PLUGIN_UPDATE_GUIDE_URL,
  onPluginStatusChange,
  serverDeliveryStatus,
  pluginRecheckMessage,
  pluginUpdateForServer,
  pluginUpdateNoticeText,
  recheckServerPlugin,
  serverPluginLabel,
} from "./plugin-update-notice.js?v=2.8.0.0.13";
import { ownWebhookSetupAllowed } from "./user-role-settings.js?v=2.8.0.0.13";
import { hasMultipleConnectionsForProvider, providerDisplayName } from "./server-disambiguation.js?v=2.8.0.0.13";

const CHEVRON_SVG = '<svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';
const SECRET_MASK = "••••••••••••••••";
const ACK_ATTR = "data-server-webhook-ack";
const WEBHOOK_PROVIDERS = ["emby", "jellyfin"];

const isLegacyId = (connectionId) => !connectionId || String(connectionId).startsWith("legacy:");

function documentClassList() {
  return typeof document !== "undefined" ? document.documentElement?.classList : null;
}

/** Whether this card gets a Plugin & webhook (or Plex notifications) section. */
export function serverPluginSectionVisible(conn, classList = documentClassList()) {
  if (!conn || conn.linkedViaAdmin) return false;
  if (conn.provider === "plex") return true;
  if (!WEBHOOK_PROVIDERS.includes(conn.provider)) return false;
  return ownWebhookSetupAllowed(classList);
}

/** The webhook URL for one server: the secret as ?token=, plus ?server= when 2+ servers share the platform. */
export function serverWebhookUrl(conn, config = state.savedConfig || {}, { origin = globalThis.window?.location?.origin || "" } = {}) {
  const token = getWebhookToken() || config?.webhookToken || "";
  const params = new URLSearchParams();
  if (token) params.set("token", token);
  if (hasMultipleConnectionsForProvider(config, conn.provider) && !isLegacyId(conn.connectionId)) {
    params.set("server", conn.connectionId);
  }
  const query = params.toString();
  return `${String(origin).replace(/\/+$/, "")}${getWebhookPath()}${query ? `?${query}` : ""}`;
}

// The setup confirmation is stored per server when 2+ servers share the
// platform, otherwise per platform (the same keys the setup wizard writes).
export function webhookAckKey(conn, config = state.savedConfig || {}) {
  return hasMultipleConnectionsForProvider(config, conn.provider) && !isLegacyId(conn.connectionId)
    ? conn.connectionId
    : conn.provider;
}

export function webhookAckFor(acks, conn, config = state.savedConfig || {}) {
  if (!acks || typeof acks !== "object") return null;
  if (conn.connectionId && acks[conn.connectionId]) return acks[conn.connectionId];
  return webhookAckKey(conn, config) === conn.provider ? acks[conn.provider] || null : null;
}

function ackLabel(ack) {
  if (ack?.method === "plugin") return "Plugin configured";
  if (ack?.method === "webhook") return "Webhook configured";
  return ack ? "Configured" : "Not confirmed";
}

let acksCache = null;
let acksFetchedAt = 0;

async function fetchWebhookAcknowledgements() {
  if (acksCache && Date.now() - acksFetchedAt < 5000) return acksCache;
  try {
    const response = await fetch("/api/setup/status", {
      headers: buildAuthHeaders(state.token),
      cache: "no-store",
      credentials: "same-origin",
    });
    const data = response.ok ? await response.json().catch(() => ({})) : {};
    acksCache = data?.onboarding?.acknowledgements?.webhooks || {};
  } catch {
    acksCache = {};
  }
  acksFetchedAt = Date.now();
  return acksCache;
}

function plexNotificationsSection(conn) {
  return `
    <div class="server-editor-box server-editor-box--plugin server-plex-notice" data-server-plugin-section="${escapeAttribute(conn.connectionId)}" data-provider="plex">
      <b>Notifications</b>
      <span class="status-dot status-ready">Automatic</span>
      <span class="server-plex-notice-text" title="Plekt watches this Plex server automatically, so no webhook setup is required. The Plex task &quot;Refresh library metadata periodically&quot; can quietly reset watched items to unwatched overnight, and Plekt would copy that to your other servers and Trakt.">No webhook setup required. Turn off "Refresh library metadata periodically" in Plex <b>Settings &rarr; Scheduled Tasks</b>.</span>
    </div>`;
}

/** Section markup for a server editor; empty when the card gets none. */
export function renderServerPluginSection(conn, config = state.savedConfig || {}) {
  if (!serverPluginSectionVisible(conn)) return "";
  if (conn.provider === "plex") return plexNotificationsSection(conn);
  const platform = providerDisplayName(conn.provider);
  const multi = hasMultipleConnectionsForProvider(config, conn.provider) && !isLegacyId(conn.connectionId);
  return `
    <details class="sync-tool-details user-options-details server-editor-box server-editor-box--plugin" data-server-plugin-section="${escapeAttribute(conn.connectionId)}" data-provider="${escapeAttribute(conn.provider)}">
      <summary class="accordion-header"><div class="sync-tool-summary-title">${CHEVRON_SVG}<b>Plugin &amp; webhook</b></div><span class="status-pill status-muted" data-server-plugin-pill></span></summary>
      <div class="server-plugin-webhook">
        <p class="plugin-update-recheck-result hidden" data-server-plugin-path role="status"></p>
        <div hidden data-server-plugin-parking>
          <span hidden data-server-plugin-status></span>
          <button type="button" class="button-ghost button-small server-plugin-recheck" data-server-plugin-recheck title="Ask this ${escapeAttribute(platform)} server which Plekt plugin version is installed">Recheck</button>
          <div class="server-plugin-notices" data-server-plugin-notices>
            <div class="plugin-update-notice hidden" data-server-plugin-update role="status"></div>
            <p class="plugin-update-recheck-result hidden" data-server-plugin-result role="status"></p>
          </div>
          <div class="server-webhook-fields" data-server-webhook-fields>
          <div class="server-editor-section server-editor-webhook settings-modal-field server-editor-field-box">
          <div class="settings-modal-field-label">
            <span class="settings-modal-field-title">Webhook URL</span>
            <span class="settings-field-help">Paste into this server's Plekt plugin or webhook settings. It already contains your webhook secret${multi ? `, and <code>?server=${escapeHtml(conn.connectionId)}</code> targets this specific ${escapeHtml(platform)} server` : ""}.</span>
          </div>
          <div class="copy-field">
            <input class="field" type="text" readonly value="" aria-label="Webhook URL for this ${escapeAttribute(platform)} server" data-server-webhook-url />
            <button type="button" class="button-ghost button-small" data-server-webhook-copy>Copy</button>
          </div>
        </div>

          <div class="server-editor-section server-webhook-secret settings-modal-field server-editor-field-box">
          <div class="settings-modal-field-label">
            <span class="settings-modal-field-title">Webhook secret</span>
            <span class="settings-field-help">This secret is shared by all your servers. Rotating it from any server changes the webhook URL for every server, so paste the new URL into each one afterwards. Automation clients can also send it in an <code>X-Plekt-Webhook-Secret</code> or <code>Authorization: Bearer</code> header.</span>
          </div>
          <div class="server-webhook-secret-controls">
            <code class="server-webhook-secret-value" data-webhook-secret-value>${SECRET_MASK}</code>
            <div class="server-webhook-secret-actions">
              <button type="button" class="button-ghost button-small" data-webhook-secret-toggle aria-pressed="false">Show</button>
              <button type="button" class="button-ghost button-small" data-webhook-secret-copy>Copy</button>
              <button type="button" class="button-ghost button-small" data-webhook-secret-rotate title="Generate a new webhook secret. Update the URL on every server after rotating.">Rotate secret</button>
            </div>
          </div>
        </div>

          </div>
        </div>

        <p class="message server-plugin-message" role="status" aria-live="polite" data-tone="muted" data-server-plugin-message></p>

        <div class="server-webhook-guide" data-server-webhook-guide></div>
      </div>
    </details>`;
}

function sectionConnection(section) {
  return { connectionId: section.dataset.serverPluginSection || "", provider: section.dataset.provider || "" };
}

function setSectionMessage(section, text, tone = "muted") {
  const element = section.querySelector("[data-server-plugin-message]");
  if (!element) return;
  element.textContent = text || "";
  element.dataset.tone = tone;
}

function renderPluginStatus(section) {
  const config = state.savedConfig || {};
  const { connectionId, provider } = sectionConnection(section);
  const single = !hasMultipleConnectionsForProvider(config, provider);
  const label = serverPluginLabel(connectionId);
  const delivery = serverDeliveryStatus(connectionId);
  const update = pluginUpdateForServer(provider, connectionId, { singleForProvider: single });
  const pill = section.querySelector("[data-server-plugin-pill]");
  if (pill) {
    pill.textContent = update ? "Update available" : label;
    const tone = update ? "warning" : delivery ? delivery.tone : /^Plugin v|connected$/.test(label) ? "ready" : "muted";
    pill.className = `status-pill status-${tone}`;
  }
  const path = section.querySelector("[data-server-plugin-path]");
  if (path) {
    path.textContent = delivery?.hint || "";
    path.classList.toggle("hidden", !delivery?.hint);
  }
  const status = section.querySelector("[data-server-plugin-status]");
  if (status) status.textContent = label;

  const notice = section.querySelector("[data-server-plugin-update]");
  if (notice) {
    notice.replaceChildren();
    notice.classList.toggle("hidden", !update);
    if (update) {
      const text = document.createElement("span");
      text.textContent = pluginUpdateNoticeText(update);
      const release = document.createElement("a");
      release.href = update.url;
      release.target = "_blank";
      release.rel = "noopener noreferrer";
      release.textContent = "View release";
      const guide = document.createElement("a");
      guide.href = PLUGIN_UPDATE_GUIDE_URL;
      guide.target = "_blank";
      guide.rel = "noopener noreferrer";
      guide.textContent = "Plugin Update Guide";
      notice.append(text, release, guide);
    }
  }

  const result = section.querySelector("[data-server-plugin-result]");
  const message = pluginRecheckMessage(connectionId);
  if (result) {
    result.textContent = message?.text || "";
    result.classList.toggle("hidden", !message);
    result.classList.toggle("is-error", Boolean(message?.error));
  }
}

function renderSecret(section) {
  const conn = sectionConnection(section);
  const url = section.querySelector("[data-server-webhook-url]");
  if (url) url.value = serverWebhookUrl(conn);
  const value = section.querySelector("[data-webhook-secret-value]");
  const toggle = section.querySelector("[data-webhook-secret-toggle]");
  if (value) {
    const shown = toggle?.getAttribute("aria-pressed") === "true";
    const token = getWebhookToken();
    value.textContent = !token ? "Not available" : shown ? token : SECRET_MASK;
  }
}

// Recheck sits in the Plugin box header with the update notice at the top of
// that box; the webhook URL and secret sit at the top of the Webhook box. The
// guide HTML is rebuilt on refresh, so the parts return to a hidden holder first.
function guideParts(section) {
  return {
    parking: section.querySelector("[data-server-plugin-parking]"),
    recheck: section.querySelector("[data-server-plugin-recheck]"),
    notices: section.querySelector("[data-server-plugin-notices]"),
    fields: section.querySelector("[data-server-webhook-fields]"),
  };
}

function parkGuideParts(section) {
  const { parking, recheck, notices, fields } = guideParts(section);
  if (!parking) return;
  for (const part of [recheck, notices, fields]) if (part) parking.append(part);
}

function placeGuideParts(section) {
  const { recheck, notices, fields } = guideParts(section);
  const boxes = [...section.querySelectorAll("[data-server-webhook-guide] .webhook-guide-content > details")];
  const [pluginBox, webhookBox] = boxes;
  const body = (box) => box?.querySelector(":scope > .tool-item-row > .webhook-plugin-setup");
  if (pluginBox && recheck) {
    const summary = pluginBox.querySelector(":scope > summary");
    const actions = document.createElement("span");
    actions.className = "server-plugin-summary-actions";
    actions.append(recheck);
    summary?.append(actions);
  }
  if (notices) body(pluginBox)?.prepend(notices);
  if (fields) body(webhookBox)?.prepend(fields);
}

async function renderGuide(section, { refreshAcks = false } = {}) {
  const host = section.querySelector("[data-server-webhook-guide]");
  if (!host) return;
  const config = state.savedConfig || {};
  const conn = sectionConnection(section);
  if (refreshAcks) acksFetchedAt = 0;
  const acks = await fetchWebhookAcknowledgements();
  if (!host.isConnected) return;
  const ack = webhookAckFor(acks, conn, config);
  const options = {
    ack,
    url: serverWebhookUrl(conn, config),
    confirmationAttr: ACK_ATTR,
    namePrefix: `server-${conn.connectionId}-`,
    pluginTitle: "Plugin (Recommended)",
    webhookTitle: "Webhook",
  };
  parkGuideParts(section);
  host.innerHTML = conn.provider === "emby" ? embyWebhookSetup(options) : jellyfinWebhookSetup(options);
  placeGuideParts(section);
  setAckPill(section, ack);
}

// Mark the confirmed option box (Plugin or Webhook) with a "Configured" pill.
function setAckPill(section, ack) {
  const host = section.querySelector("[data-server-webhook-guide]");
  if (!host) return;
  host.querySelectorAll("details > summary .status-pill").forEach((pill) => pill.remove());
  const method = ack?.method;
  if (method !== "plugin" && method !== "webhook") return;
  const input = host.querySelector(`[${ACK_ATTR}][data-webhook-method="${method}"]`);
  const summary = input?.closest("details")?.querySelector(":scope > summary");
  if (!summary) return;
  const target = summary.querySelector(".server-plugin-summary-actions") || summary;
  target.insertAdjacentHTML("afterbegin", `<span class="status-pill status-ready">${escapeHtml(ackLabel(ack))}</span>`);
}

async function copyText(section, text, { done, fallback, onFail }) {
  try {
    await navigator.clipboard.writeText(text);
    setSectionMessage(section, done, "success");
  } catch {
    onFail?.();
    setSectionMessage(section, fallback, "muted");
  }
}

function bindSection(section) {
  const conn = sectionConnection(section);
  section.querySelector("[data-server-plugin-recheck]")?.addEventListener("click", async (event) => {
    event.preventDefault(); // The button sits in the Plugin box header; do not toggle the box.
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = "Checking...";
    try {
      const single = !hasMultipleConnectionsForProvider(state.savedConfig || {}, conn.provider);
      await recheckServerPlugin(conn.provider, conn.connectionId, { singleForProvider: single });
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = "Recheck";
      }
    }
  });

  section.querySelector("[data-server-webhook-copy]")?.addEventListener("click", () => {
    const input = section.querySelector("[data-server-webhook-url]");
    if (!input) return;
    void copyText(section, input.value, { done: "Webhook URL copied.", fallback: "Select the webhook URL and copy it.", onFail: () => input.select() });
  });

  section.querySelector("[data-webhook-secret-toggle]")?.addEventListener("click", (event) => {
    const toggle = event.currentTarget;
    const shown = toggle.getAttribute("aria-pressed") === "true";
    toggle.setAttribute("aria-pressed", shown ? "false" : "true");
    toggle.textContent = shown ? "Show" : "Hide";
    renderSecret(section);
  });

  section.querySelector("[data-webhook-secret-copy]")?.addEventListener("click", () => {
    const token = getWebhookToken();
    if (!token) {
      setSectionMessage(section, "The webhook secret is not available.", "error");
      return;
    }
    void copyText(section, token, { done: "Webhook secret copied.", fallback: "Select Show, then copy the secret." });
  });

  // Rotate secret is confirmed and handled by settings-events.js (a document-level
  // listener on [data-webhook-secret-rotate]); every card refreshes afterwards.

  section.addEventListener("change", async (event) => {
    const input = event.target instanceof Element ? event.target.closest(`[${ACK_ATTR}]`) : null;
    if (!input?.checked) return;
    const method = input.dataset.webhookMethod || "";
    const key = webhookAckKey(conn, state.savedConfig || {});
    try {
      const response = await fetch("/api/setup/step", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buildAuthHeaders(state.token) },
        credentials: "same-origin",
        body: JSON.stringify({ webhookAck: { provider: key, method } }),
      });
      if (!response.ok) throw new Error("Could not save webhook confirmation");
      const ack = { method, acknowledgedAt: Date.now() };
      acksCache = { ...(acksCache || {}), [key]: ack };
      setAckPill(section, ack);
    } catch {
      input.checked = false;
      setSectionMessage(section, "Could not save the setup confirmation. Try again.", "error");
    }
  });
}

let listenersBound = false;

function mountedSections() {
  return typeof document === "undefined"
    ? []
    : [...document.querySelectorAll("[data-server-plugin-section]:not([data-provider=\"plex\"])")];
}

function bindGlobalListeners() {
  if (listenersBound || typeof document === "undefined") return;
  listenersBound = true;
  onPluginStatusChange(() => mountedSections().forEach(renderPluginStatus));
  document.addEventListener(WEBHOOK_SECRET_CHANGED_EVENT, () => {
    for (const section of mountedSections()) {
      renderSecret(section);
      void renderGuide(section);
      setSectionMessage(section, "Webhook secret rotated. Paste the new URL into every server's plugin or webhook settings.", "success");
    }
  });
}

/** Fills and binds the section rendered by renderServerPluginSection() inside `root`. */
export function mountServerPluginSection(root) {
  const section = root?.querySelector?.("[data-server-plugin-section]");
  if (!section || section.dataset.provider === "plex") return;
  bindGlobalListeners();
  renderPluginStatus(section);
  renderSecret(section);
  bindSection(section);
  void renderGuide(section, { refreshAcks: true });
}
