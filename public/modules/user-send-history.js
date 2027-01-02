// Settings > Users: the install administrator adds a user's missing watches to that
// user's own connected servers. Add only; the server fixes the mode and refuses
// everyone else (server/src/routes/userSendHistory.js). It lives on the user's card
// because Open view hides Sync tools.
import { escapeAttribute, escapeHtml, serviceIconMarkup, trapDialogKey } from "./utils.js?v=2.8.0.0.12";
import { sendHistoryServerText, sendHistorySummary } from "./user-setup-logic.js?v=2.8.0.0.12";
import { isInstallAdminView } from "./user-setup-panel.js?v=2.8.0.0.12";

const POLL_MS = 1200;
let _authHeaders = () => ({});

export function renderSendHistoryOption(user) {
  if (!isInstallAdminView()) return "";
  const attr = escapeAttribute(user.name);
  const running = (user.instance?.state || "stopped") === "running" && !user.disabled;
  return `
                  <div class="user-option user-option-card">
                    <div class="user-option-copy">
                      <b>Send history to their servers</b>
                      <span>${running ? "Add watches that are in this user's Plekt history but missing on their servers. Nothing is removed." : "Start this user and enable sign-in to send their history."}</span>
                    </div>
                    <div class="user-option-actions">
                      <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-send-history="${attr}" ${running ? "" : "disabled"}>Check servers</button>
                    </div>
                  </div>`;
}

async function request(name, { query = "", body, signal } = {}) {
  const response = await fetch(`/api/users/${encodeURIComponent(name)}/send-history${query}`, {
    method: body ? "POST" : "GET",
    headers: { ..._authHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) },
    credentials: "same-origin",
    cache: "no-store",
    signal,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error || `Request failed with ${response.status}`), { status: response.status });
  return payload;
}

export function openSendHistoryDialog(name) {
  const opener = document.activeElement;
  const controller = new AbortController();
  const view = { phase: "loading", servers: [], operationId: "", error: "", cancelling: false };
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay";
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal settings-modal--initial-sync" role="dialog" aria-modal="true" aria-label="Send history to ${escapeAttribute(name)}'s servers">
      <header class="settings-modal-head">
        <h3>Send history: ${escapeHtml(name)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close" data-send-close>&times;</button>
      </header>
      <div class="settings-modal-body initial-sync-modal-body">
        <p class="muted-copy initial-sync-intro">Adds watches from this user's Plekt history that are missing on their servers. Nothing is removed and watches already there keep their dates. Plex and Silo may date added watches today.</p>
        <div class="initial-sync-modal-body" data-send-servers></div>
        <p class="settings-modal-status message" role="status" aria-live="polite" data-send-status></p>
      </div>
      <footer class="settings-modal-foot">
        <div class="settings-modal-actions">
          <button class="button-ghost" type="button" data-send-close>Close</button>
          <button class="button-ghost" type="button" data-send-stop>Stop</button>
          <button class="button-primary" type="button" data-send-run></button>
        </div>
      </footer>
    </div>`;
  const find = (selector) => overlay.querySelector(selector);
  const stopButton = find("[data-send-stop]");
  const runButton = find("[data-send-run]");

  const close = () => {
    controller.abort();
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    if (opener && opener.isConnected !== false) opener.focus?.();
  };
  const onKeydown = (event) => trapDialogKey(event, overlay, close);

  function render() {
    find("[data-send-servers]").innerHTML = view.servers.map((server) => `
      <div class="user-option user-option-card">
        <div class="user-option-copy">
          <b>${serviceIconMarkup(server.provider)} ${escapeHtml(server.label)}</b>
          ${server.libraries?.length ? `<span>${escapeHtml(server.libraries.join(", "))}</span>` : ""}
          <span>${escapeHtml(sendHistoryServerText(server))}</span>
        </div>
      </div>`).join("");
    const status = find("[data-send-status]");
    const text = view.error || sendHistorySummary(view);
    if (status.textContent !== text) status.textContent = text;
    const failed = view.error || (view.phase === "done" && view.servers.some((server) => server.status === "error"));
    status.dataset.tone = failed ? "error" : view.phase === "done" ? "success" : "muted";
    const busy = ["loading", "checking", "running"].includes(view.phase);
    stopButton.classList.toggle("hidden", view.phase !== "running");
    stopButton.disabled = view.cancelling;
    stopButton.textContent = view.cancelling ? "Stopping..." : "Stop";
    const canSend = view.phase === "ready" && view.servers.some((server) => server.status === "ready" && server.missing > 0);
    runButton.textContent = canSend || busy ? "Send watched to servers" : "Check again";
    runButton.disabled = busy;
    runButton.dataset.does = canSend ? "send" : "check";
  }

  async function follow() {
    while (!controller.signal.aborted) {
      const activity = await request(name, { query: `?id=${encodeURIComponent(view.operationId)}`, signal: controller.signal });
      const known = new Map(view.servers.map((server) => [server.connectionId, server]));
      view.servers = (activity.meta?.servers || []).map((server) => ({ libraries: known.get(server.connectionId)?.libraries, ...server }));
      view.cancelling = activity.cancellationRequested;
      if (activity.status !== "running") {
        view.phase = "done";
        view.error = activity.error || "";
        view.cancelling = false;
        return render();
      }
      render();
      await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
    }
    return undefined;
  }

  // Every step stops quietly when the window closes; a transfer that has started keeps running on the server.
  async function run(step) {
    try {
      view.error = "";
      await step();
    } catch (error) {
      if (controller.signal.aborted) return;
      view.phase = "done";
      view.error = error.message || "Something went wrong.";
      render();
    }
  }

  const check = () => run(async () => {
    Object.assign(view, { phase: "loading", servers: [], operationId: "" });
    render();
    const { servers, activity } = await request(name, { signal: controller.signal });
    view.servers = servers;
    if (activity) {
      Object.assign(view, { phase: "running", operationId: activity.id });
      return follow();
    }
    view.phase = "checking";
    render();
    // Side by side: one large library must not hold up the other servers.
    await Promise.all(view.servers.filter((server) => !server.reason).map(async (server) => {
      server.status = "checking";
      try {
        const { revision, missing, already, held, leftOut = 0 } = await request(name, { body: { action: "preview", connectionId: server.connectionId }, signal: controller.signal });
        Object.assign(server, { status: "ready", revision, missing, already, held, leftOut });
      } catch (error) {
        if (!controller.signal.aborted) server.checkError = error.message;
      }
      render();
    }));
    if (controller.signal.aborted) return undefined;
    view.phase = "ready";
    return render();
  });

  const send = () => run(async () => {
    const servers = view.servers.filter((server) => server.status === "ready" && server.missing > 0)
      .map(({ connectionId, revision }) => ({ connectionId, revision }));
    view.phase = "running";
    view.servers = view.servers.filter((server) => servers.some((entry) => entry.connectionId === server.connectionId))
      .map((server) => ({ ...server, status: "waiting" }));
    render();
    view.operationId = (await request(name, { body: { action: "start", servers } })).operationId;
    return follow();
  });

  overlay.addEventListener("click", (event) => {
    if (event.target.closest("[data-send-close]")) close();
    else if (event.target.closest("[data-send-run]")) void (runButton.dataset.does === "send" ? send() : check());
    else if (event.target.closest("[data-send-stop]")) {
      view.cancelling = true;
      render();
      request(name, { body: { action: "cancel", id: view.operationId } }).catch((error) => {
        view.cancelling = false;
        view.error = error.message;
        render();
      });
    }
  });
  document.addEventListener("keydown", onKeydown, true);
  document.body.append(overlay);
  void check();
  find(".settings-modal-close").focus();
}

export function bindSendHistory(list, { authHeaders } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  list.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-send-history]") : null;
    if (button) openSendHistoryDialog(button.dataset.sendHistory);
  });
}
