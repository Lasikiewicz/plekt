// Silo Media Server outbound writeback settings modal (Step 4).
// Lazy-loaded from the Silo server editor via loadRouteModule("silo-writeback-settings").
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, trapDialogKey } from "./utils.js?v=2.8.0.0.13";

const WRITEBACK_ENDPOINT = "/api/media-auth/silo/writeback";

function formatTimestamp(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function normalizeWriteback(wb, fallbackConn = null) {
  if (wb && typeof wb === "object") return wb;
  const raw = fallbackConn && typeof fallbackConn === "object" ? fallbackConn : {};
  return {
    configured: Boolean(raw.writebackConfigured),
    mode: raw.writebackMode,
    webhookConnectionId: raw.writebackWebhookConnectionId,
    externalUserId: raw.writebackExternalUserId,
    provisionedAt: raw.writebackProvisionedAt,
    lastVerifiedAt: raw.writebackLastVerifiedAt,
    lastError: raw.writebackLastError,
  };
}

export function formatSiloWritebackStatus(writeback = {}) {
  if (writeback.configured && writeback.mode === "auto") return { label: "Auto-configured", tone: "status-ready" };
  if (writeback.configured && writeback.mode === "manual") return { label: "Manual webhook configured", tone: "status-ready" };
  return { label: "Not configured (read-only)", tone: "status-muted" };
}

export function openSiloWritebackSettingsModal({
  connectionId = "", connectionLabel = "", profileName = "", serverUrl = "", writeback = null, onSaved = null,
} = {}) {
  const connId = String(connectionId || "").trim();
  if (!connId) return null;

  document.querySelectorAll(".silo-writeback-overlay").forEach((el) => {
    if (typeof el._settingsClose === "function") el._settingsClose();
    else el.remove();
  });

  const opener = document.activeElement;
  const savedConn = state.savedConfig?.connections?.[connId] || null;
  const resolvedLabel = String(connectionLabel || savedConn?.serverName || "Silo").trim();
  const resolvedProfile = String(profileName || savedConn?.profileName || savedConn?.remoteUsername || "").trim();
  const resolvedUrl = String(serverUrl || savedConn?.baseUrl || "").trim();
  const defaultExternalUserId = `plekt:${connId}`;

  let currentWb = normalizeWriteback(writeback, savedConn);
  let closed = false;

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay silo-writeback-overlay";
  overlay.dataset.siloWritebackModal = connId;
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal silo-writeback-modal" role="dialog" aria-modal="true" aria-label="Outbound Writeback for ${escapeAttribute(resolvedLabel)}" style="width:min(680px,96vw);">
      <header class="settings-modal-head">
        <h3>Outbound Writeback: ${escapeHtml(resolvedLabel)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body" style="display:grid;gap:var(--space-3);overflow-y:auto;">
        <p class="message" data-silo-wb-feedback role="status" aria-live="polite" hidden style="margin:0;"></p>
        <section class="setup-group" data-silo-wb-summary>
          <div class="link-list" data-silo-wb-status-rows></div>
        </section>
        <section class="setup-group" data-silo-wb-auto-section>
          <div class="setup-group-head"><b>Automatic Configuration</b></div>
          <p class="settings-field-help" style="margin:0 0 var(--space-2);">Creates the Silo webhook and maps this profile for you. The connected key must have Full access.</p>
          <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;align-items:center;">
            <button type="button" class="button-primary sync-action-btn sync-tool-button" data-silo-wb-auto>Auto-configure Writeback</button>
          </div>
          <div class="tautulli-plex-notice" data-silo-wb-fallback-notice hidden style="margin-top:var(--space-2);max-width:none;">
            <b>Manual setup required for this Silo profile</b>
            <p data-silo-wb-fallback-text style="margin:4px 0 0;"></p>
          </div>
        </section>
        <form class="setup-group" data-silo-wb-manual-form autocomplete="off">
          <div class="setup-group-head"><b>Manual webhook</b></div>
          <p class="settings-field-help" style="margin:0 0 var(--space-2);">1. In Silo, open <b>Settings &rarr; Webhook Sync</b>, set <b>Provider</b> to <b>Jellyfin</b>, enter <b>Plekt</b> as the <b>Connection name</b>, choose the profile and click <b>Create connection</b>.<br />2. Paste its webhook URL below and click <b>Save Manual Webhook</b>.<br />3. Back in Silo, open the same webhook, choose the profile next to the <b>Plekt</b> user under <b>Profile mapping</b> and click <b>Save mappings</b>. Until then, Silo ignores what Plekt sends.</p>
          <label class="settings-modal-field">
            <span class="settings-modal-field-label">
              <span class="settings-modal-field-title">Silo Webhook URL</span>
              <span class="settings-field-help" data-silo-wb-url-help>Paste the webhook URL from Silo Settings &rarr; Webhook Sync (stored secrets are never shown).</span>
            </span>
            <span class="settings-modal-field-control">
              <input class="field" type="password" data-silo-wb-url autocomplete="off" data-lpignore="true" data-1p-ignore="true" placeholder="https://&lt;silo&gt;/api/v2/webhook-sync/webhooks/..." />
            </span>
          </label>
          <label class="settings-modal-field">
            <span class="settings-modal-field-label">
              <span class="settings-modal-field-title">External User ID</span>
              <span class="settings-field-help">Leave this as it is. Silo lists it under Profile mapping after you save.</span>
            </span>
            <span class="settings-modal-field-control">
              <input class="field" type="text" data-silo-wb-external-id value="${escapeAttribute(currentWb.externalUserId || defaultExternalUserId)}" placeholder="${escapeAttribute(defaultExternalUserId)}" autocomplete="off" />
            </span>
          </label>
          <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;justify-content:flex-end;margin-top:var(--space-2);">
            <button type="submit" class="button-ghost sync-action-btn sync-tool-button" data-silo-wb-save-manual>Save Manual Webhook</button>
          </div>
        </form>
        <div class="tautulli-plex-notice" data-silo-wb-disclosure style="max-width:none;">
          <b>Why outbound writeback uses a webhook</b>
          <p style="margin:4px 0 0;">Reading from Silo works with your API key alone. Writing watches and progress back to Silo uses its Webhook Sync endpoint because it preserves original watch dates and rewatches (Silo's regular API stamps the current server time). Same-second duplicate plays collapse to one row.</p>
        </div>
      </div>
      <footer class="settings-modal-foot">
        <button type="button" class="button-danger sync-action-btn sync-tool-button" data-silo-wb-clear hidden>Clear Writeback</button>
        <div class="settings-modal-actions">
          <button type="button" class="button-ghost sync-action-btn sync-tool-button settings-modal-cancel">Close</button>
        </div>
      </footer>
    </div>`;

  const [feedbackEl, statusRowsEl, autoBtn, fallbackNotice, fallbackText, manualForm, urlInput, urlHelp, extIdInput, saveManualBtn, clearBtn] = [
    "[data-silo-wb-feedback]", "[data-silo-wb-status-rows]", "[data-silo-wb-auto]", "[data-silo-wb-fallback-notice]",
    "[data-silo-wb-fallback-text]", "[data-silo-wb-manual-form]", "[data-silo-wb-url]", "[data-silo-wb-url-help]",
    "[data-silo-wb-external-id]", "[data-silo-wb-save-manual]", "[data-silo-wb-clear]",
  ].map((sel) => overlay.querySelector(sel));

  function setFeedback(text, tone = "muted") {
    feedbackEl.hidden = !text;
    feedbackEl.textContent = text || "";
    if (!text) return;
    feedbackEl.dataset.tone = tone;
    feedbackEl.className = `message ${tone === "error" ? "error" : tone === "success" ? "success" : "muted"}`;
  }

  function setBusy(busy) {
    [autoBtn, saveManualBtn, clearBtn].forEach((btn) => { if (btn) btn.disabled = Boolean(busy); });
  }

  function renderStatus() {
    const status = formatSiloWritebackStatus(currentWb);
    const extId = currentWb.externalUserId || defaultExternalUserId;
    const rows = [
      ["Connection", `${escapeHtml(resolvedLabel)}${resolvedUrl ? `<span class="link-server">${escapeHtml(resolvedUrl)}</span>` : ""}`],
      ["Silo profile", escapeHtml(resolvedProfile || "Bound Silo profile")],
      ["Status", `<span class="status-dot ${status.tone}">${escapeHtml(status.label)}</span>`],
      ["External user ID", `<code>${escapeHtml(extId)}</code>`],
    ];
    if (currentWb.webhookConnectionId) rows.push(["Webhook ID", `<code>${escapeHtml(currentWb.webhookConnectionId)}</code>`]);
    const verified = formatTimestamp(currentWb.lastVerifiedAt || currentWb.provisionedAt);
    if (verified) rows.push([currentWb.lastVerifiedAt ? "Last verified" : "Provisioned", escapeHtml(verified)]);
    if (currentWb.lastError) rows.push(["Last error", `<span class="status-dot status-error">${escapeHtml(currentWb.lastError)}</span>`]);
    statusRowsEl.innerHTML = rows.map(([label, html]) => `<div class="link-row"><span class="link-provider">${escapeHtml(label)}</span><span class="link-remote">${html}</span></div>`).join("");
    const isManual = currentWb.configured && currentWb.mode === "manual";
    autoBtn.textContent = currentWb.configured && currentWb.mode === "auto" ? "Re-provision Auto Writeback" : "Auto-configure Writeback";
    clearBtn.hidden = !currentWb.configured;
    urlInput.placeholder = isManual ? "Webhook saved. Paste a new URL to replace it" : "https://<silo>/api/v2/webhook-sync/webhooks/...";
    urlHelp.textContent = isManual
      ? "A manual webhook URL is saved (never displayed). Paste a new URL to replace it."
      : "Paste the webhook URL from Silo Settings → Webhook Sync (stored secrets are never shown).";
    if (!extIdInput.value.trim() || extIdInput.dataset.userEdited !== "true") extIdInput.value = extId;
  }

  async function callWriteback(action, extra = {}) {
    const response = await fetch(WRITEBACK_ENDPOINT, {
      method: "POST",
      headers: { ...buildAuthHeaders(state.token), "Content-Type": "application/json" },
      body: JSON.stringify({ connectionId: connId, action, ...extra }),
    });
    const body = await response.json().catch(() => ({}));
    if (closed) return null;
    if (body.writeback) {
      currentWb = body.writeback;
      renderStatus();
    }
    return { ok: response.ok && Boolean(body.ok), status: response.status, body };
  }

  async function runAction({ action, extra = {}, pendingText, successText, failText, clearUrl = false }) {
    setBusy(true);
    if (action === "auto_provision") fallbackNotice.hidden = true;
    setFeedback(pendingText, "muted");
    try {
      const res = await callWriteback(action, extra);
      if (!res) return;
      if (res.ok) {
        if (clearUrl) urlInput.value = "";
        fallbackNotice.hidden = true;
        setFeedback(successText, "success");
        await onSaved?.(res.body);
        return;
      }
      if (action === "auto_provision" && (res.body.fallbackToManual || res.status === 403)) {
        fallbackText.textContent = res.body.error
          || "This Silo key cannot create a webhook automatically. Create a Jellyfin connection in Silo Settings → Webhook Sync and paste its URL below.";
        fallbackNotice.hidden = false;
        setFeedback("This key can't create the webhook. Use a Full access key, or add a webhook below.", "error");
        urlInput.focus();
        return;
      }
      setFeedback(res.body.error || failText, "error");
    } catch (error) {
      if (!closed) setFeedback(error?.message || failText, "error");
    } finally {
      if (!closed) setBusy(false);
    }
  }

  const onKeydown = (event) => trapDialogKey(event, overlay, close);
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    if (opener?.isConnected) opener.focus?.();
  }

  overlay._settingsClose = close;
  overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
  document.addEventListener("keydown", onKeydown, true);
  overlay.querySelector(".settings-modal-close")?.addEventListener("click", close);
  overlay.querySelector(".settings-modal-cancel")?.addEventListener("click", close);
  extIdInput.addEventListener("input", () => { extIdInput.dataset.userEdited = "true"; });
  autoBtn.addEventListener("click", () => void runAction({
    action: "auto_provision",
    pendingText: "Configuring Silo outbound writeback automatically…",
    successText: "Silo outbound writeback auto-configured.",
    failText: "Could not auto-configure Silo writeback.",
  }));
  manualForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const webhookUrl = String(urlInput.value || "").trim();
    if (!webhookUrl) { setFeedback("Paste your Silo Webhook Sync URL first.", "error"); urlInput.focus(); return; }
    void runAction({
      action: "save_manual",
      extra: { webhookUrl, externalUserId: String(extIdInput.value || "").trim() || defaultExternalUserId },
      pendingText: "Saving manual Silo writeback webhook…",
      successText: "Webhook saved. Now choose the profile next to the Plekt user under Profile mapping in Silo, and click Save mappings.",
      failText: "Could not save manual Silo webhook.",
      clearUrl: true,
    });
  });
  clearBtn.addEventListener("click", () => void runAction({
    action: "clear",
    pendingText: "Clearing Silo outbound writeback…",
    successText: "Silo outbound writeback cleared. This connection is now read-only for Silo.",
    failText: "Could not clear Silo writeback.",
    clearUrl: true,
  }));

  renderStatus();
  document.body.appendChild(overlay);
  overlay.querySelector(".settings-modal-close")?.focus({ preventScroll: true });
  setBusy(true);
  void callWriteback("status").then((response) => {
    if (response && !response.ok) setFeedback(response.body.error || "Could not load Silo writeback status.", "error");
  }).catch(() => {
    if (!closed) setFeedback("Could not load Silo writeback status.", "error");
  }).finally(() => {
    if (!closed) setBusy(false);
  });
  return { close };
}
