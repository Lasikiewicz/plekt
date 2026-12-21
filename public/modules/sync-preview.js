import { buildAuthHeaders } from "./auth.js?v=2.6.0.4.4";
import { state } from "./state.js?v=2.6.0.4.4";
import { platformIconUrl } from "./utils.js?v=2.6.0.4.4";
import { listConfiguredConnections, formatServerLabel, formatServerTooltip } from "./server-disambiguation.js?v=2.6.0.4.4";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const esc = (value) => String(value ?? "").replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

function previewScopeConnections(config = state.savedConfig) {
  return listConfiguredConnections(config).filter((conn) => conn.forceSyncEnabled !== false);
}

export function renderSyncScopePicker(config = state.savedConfig, selectedIds = null) {
  const connections = previewScopeConnections(config);
  if (connections.length < 2) return "";
  const active = selectedIds instanceof Set ? selectedIds : new Set(connections.map((c) => c.connectionId));
  return `<div class="sync-preview-scope" data-sync-preview-scope style="display:flex;flex-wrap:wrap;align-items:center;gap:0.4rem;margin:0.5rem 0;">
    <span class="muted-copy" style="font-size:0.8rem;">Target servers:</span>
    <div class="pill-row" style="display:flex;flex-wrap:wrap;gap:0.35rem;">
      ${connections.map((conn) => {
        const label = formatServerLabel(config, conn, { peerTargets: connections });
        const tip = formatServerTooltip(config, conn);
        const checked = active.has(conn.connectionId);
        return `<label class="form-check plain-status" style="display:inline-flex;align-items:center;gap:0.3rem;cursor:pointer;" title="${esc(tip)}">
          <input type="checkbox" name="syncPreviewConnectionId" value="${esc(conn.connectionId)}"${checked ? " checked" : ""} />
          <img src="${esc(platformIconUrl(conn.provider))}" alt="" style="width:14px;height:14px;" loading="lazy" decoding="async" />
          <span>${esc(label)}</span>
        </label>`;
      }).join("")}
    </div>
  </div>`;
}

export function renderSyncPreviewSummaryByConnection(plan = {}, config = state.savedConfig) {
  const byConn = plan?.summary?.byConnection;
  if (!byConn || typeof byConn !== "object") return "";
  const entries = Object.entries(byConn).map(([connectionId, info]) => ({
    connectionId,
    ...(info && typeof info === "object" ? info : {}),
  }));
  if (!entries.length) return "";
  const peerList = [...entries, ...(Array.isArray(plan?.scannedConnections) ? plan.scannedConnections : [])];
  return `<div class="pill-row sync-preview-by-connection" style="display:flex;flex-wrap:wrap;gap:0.35rem;margin:0.4rem 0;">
    ${entries.map((entry) => {
      const label = formatServerLabel(config, entry, { peerTargets: peerList }) || entry.serverName || entry.connectionId;
      const tip = formatServerTooltip(config, entry) || label;
      const total = Number(entry.total ?? ((Number(entry.additive) || 0) + (Number(entry.destructive) || 0)));
      const parts = [];
      if (Number(entry.additive) > 0) parts.push(`+${entry.additive}`);
      if (Number(entry.destructive) > 0) parts.push(`-${entry.destructive}`);
      return `<span class="plain-status" title="${esc(tip)}">${esc(label)}: <b>${total}</b>${parts.length ? ` <small>(${esc(parts.join(" / "))})</small>` : ""}</span>`;
    }).join("")}
  </div>`;
}

export function renderSyncPreviewMarkup({ plan, actions } = {}, config = state.savedConfig) {
  const actionList = Array.isArray(actions?.actions) ? actions.actions : [];
  const scopeErrors = Array.isArray(plan?.summary?.scopeErrors) ? plan.summary.scopeErrors : [];
  return `<div class="sync-preview-heading"><div><strong>Force Sync preview</strong><span>${esc(plan?.summary?.scopeDescription || "All configured servers")}</span></div><button type="button" class="button-ghost sync-preview-close">Hide</button></div>
    <div class="sync-preview-metrics"><span><b>${plan?.summary?.totalActions ?? 0}</b> planned changes</span><span><b>${plan?.summary?.additive ?? 0}</b> additive</span><span><b>${plan?.summary?.destructive ?? 0}</b> destructive</span><span><b>${plan?.summary?.outboundWrites ?? 0}</b> outbound writes</span></div>
    ${renderSyncPreviewSummaryByConnection(plan, config)}
    ${scopeErrors.length ? `<p class="sync-preview-warning">Scope review required: ${esc(scopeErrors.map((item) => formatServerLabel(config, item) || item.server || item.connectionId).join(", "))}</p>` : ""}
    <details open><summary>First actions</summary><div class="sync-preview-actions">${actionList.map((action) => {
      const targetLabel = formatServerLabel(config, action, { peerTargets: actionList }) || action.target || "";
      const targetTip = formatServerTooltip(config, action) || targetLabel;
      const detail = targetLabel && action.reason ? `${targetLabel} · ${action.reason}` : (targetLabel || action.reason || "");
      return `<div class="sync-preview-action"><span class="sync-preview-risk ${esc(action.risk)}">${esc(action.risk)}</span><span>${esc(String(action.kind || "").replaceAll("_", " "))}</span><span>${esc(action.media?.title || "Unknown title")}</span><small title="${esc(targetTip)}">${esc(detail)}</small></div>`;
    }).join("") || "<p>No writes are planned.</p>"}</div></details>
    <div class="sync-preview-footer"><span>Plan expires ${new Date(plan.expiresAt).toLocaleTimeString()}</span><button type="button" class="button-primary sync-preview-confirm" ${["blocked_over_limit", "blocked_scan_error"].includes(plan.status) ? "disabled" : ""}>Confirm plan</button></div>`;
}

export function initSyncPreview({ button, panel, token, onToast = () => {}, onExecute = null } = {}) {
  if (!button || !panel) return;
  const headers = () => buildAuthHeaders(token?.() || "");
  const setPanel = (html) => { panel.innerHTML = html; panel.classList.remove("hidden"); };

  let scopeHost = panel.parentElement?.querySelector?.("[data-sync-preview-scope-host]") || null;
  if (!scopeHost && panel.parentElement && typeof document !== "undefined") {
    scopeHost = document.createElement("div");
    scopeHost.dataset.syncPreviewScopeHost = "1";
    panel.parentElement.insertBefore(scopeHost, panel);
  }
  const syncScopeBar = () => {
    if (!scopeHost) return;
    const previewHidden = Boolean(button.closest?.(".hidden") || button.classList?.contains?.("hidden"));
    if (previewHidden) {
      scopeHost.innerHTML = "";
      scopeHost.classList?.add?.("hidden");
      return;
    }
    scopeHost.classList?.remove?.("hidden");
    const prevChecked = scopeHost.querySelectorAll?.("input[name=syncPreviewConnectionId]")?.length
      ? new Set([...scopeHost.querySelectorAll("input[name=syncPreviewConnectionId]:checked")].map((el) => el.value))
      : null;
    scopeHost.innerHTML = renderSyncScopePicker(state.savedConfig, prevChecked);
  };
  syncScopeBar();
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("plembfin:config-changed", syncScopeBar);
  }

  function selectedScope() {
    const connections = previewScopeConnections(state.savedConfig);
    if (connections.length < 2 || !scopeHost) return {};
    const boxes = [...scopeHost.querySelectorAll("input[name=syncPreviewConnectionId]")];
    if (!boxes.length) return {};
    const checked = boxes.filter((box) => box.checked).map((box) => box.value).filter(Boolean);
    if (!checked.length) throw new Error("Select at least one target server before running Force Sync preview.");
    return checked.length < connections.length ? { connectionIds: checked } : {};
  }

  async function pollJob(jobId) {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const response = await fetch(`/api/force-sync/plan?jobId=${encodeURIComponent(jobId)}`, { headers: headers(), cache: "no-store" });
      const job = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(job.error || "Could not check preview status");
      if (["succeeded", "failed", "cancelled"].includes(job.status)) return job;
      await wait(500);
    }
    throw new Error("Preview timed out while waiting for the background worker.");
  }

  button.addEventListener("click", async () => {
    syncScopeBar();
    let scope;
    try {
      scope = selectedScope();
    } catch (error) {
      onToast(error.message, "error");
      return;
    }
    button.disabled = true;
    setPanel('<div class="sync-preview-state">Preparing a read-only Force Sync preview…</div>');
    try {
      const start = await fetch("/api/force-sync/plan", { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ scope }) });
      const startBody = await start.json().catch(() => ({}));
      if (!start.ok) throw new Error(startBody.error || "Could not start preview");
      const job = await pollJob(startBody.jobId);
      const planId = job?.result?.planId;
      if (!planId) throw new Error(job?.error || "Preview did not produce a plan");
      const planResponse = await fetch(`/api/force-sync/plan/${encodeURIComponent(planId)}?pageSize=20`, { headers: headers(), cache: "no-store" });
      const planBody = await planResponse.json().catch(() => ({}));
      if (!planResponse.ok) throw new Error(planBody.error || "Could not load preview");
      setPanel(renderSyncPreviewMarkup(planBody, state.savedConfig));
      panel.querySelector(".sync-preview-close")?.addEventListener("click", () => panel.classList.add("hidden"));
      const confirmButton = panel.querySelector(".sync-preview-confirm");
      confirmButton?.addEventListener("click", async () => {
        if (confirmButton.disabled) return;
        const originalLabel = confirmButton.textContent;
        confirmButton.disabled = true;
        confirmButton.textContent = "Confirming…";
        try {
          const confirm = await fetch(`/api/force-sync/plan/${encodeURIComponent(planId)}`, { method: "POST", headers: headers() });
          const body = await confirm.json().catch(() => ({}));
          if (!confirm.ok) throw new Error(body.error || "Could not confirm plan");
          panel.classList.add("hidden");
          if (typeof onExecute === "function") {
            await onExecute(planId);
          } else {
            const execute = await fetch("/api/force-sync", { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ planId }) });
            if (!execute.ok) throw new Error((await execute.json().catch(() => ({}))).error || "Could not execute plan");
            onToast("Force Sync plan confirmed and queued.", "success");
          }
        } catch (error) {
          onToast(error?.message || "Could not confirm plan.", "error");
        } finally {
          confirmButton.disabled = false;
          confirmButton.textContent = originalLabel;
        }
      });
    } catch (error) {
      setPanel(`<div class="sync-preview-state error">${esc(error.message)}</div>`);
      onToast(error.message, "error");
    } finally { button.disabled = false; }
  });
}
