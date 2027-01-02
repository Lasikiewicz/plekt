// Settings > Sync > Send watched to servers: check every connected server side by side, see
// what each one is missing, then send it to one server or to all of them. Add only; the
// server fixes the mode (server/src/routes/userSendHistory.js, handleAddMissingWatches).
//
// The same rows appear on the Media servers page after a server is connected, for the
// new server only (offerAddMissingWatches).
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { state } from "./state.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, serviceIconMarkup } from "./utils.js?v=2.8.0.0.12";

const POLL_MS = 1200;
const STARTING = "starting"; // the server has not given the transfer an id yet
const REVIEW_LINK = `<a href="/settings/sync#sync-tools-full-sync">Review them in Full Sync</a>`;

// Servers switched off here are left out of the check and of Send all. Kept in this browser.
export function offSwitches(key) {
  const read = () => {
    try {
      const ids = JSON.parse(localStorage.getItem(key) || "[]");
      return new Set(Array.isArray(ids) ? ids : []);
    } catch { return new Set(); }
  };
  return {
    read,
    write(id, off) {
      const ids = read();
      if (off) ids.add(id); else ids.delete(id);
      try { localStorage.setItem(key, JSON.stringify([...ids])); } catch { /* storage unavailable */ }
    },
  };
}
const switches = offSwitches("plekt.sendWatched.off");

export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// "Plex · Den · Anna" is shown as the Plex icon, "Den" and "Anna".
export function serverNameParts(label = "") {
  const parts = String(label).split(" · ").filter(Boolean);
  const [name = "Connected server", ...rest] = parts.length > 1 ? parts.slice(1) : parts;
  return { name, account: rest.join(" · ") };
}

export function missingWatchesText(server = {}) {
  if (server.reason) return { text: server.reason, tone: "muted" };
  if (server.off && !["waiting", "running"].includes(server.status)) return { text: "Off", tone: "muted" };
  switch (server.status) {
    case "checking": return { text: "Checking...", tone: "muted" };
    case "ready": return server.missing
      ? { text: `${server.missing} missing`, tone: "warning" }
      : { text: server.held || server.leftOut ? "Nothing to send" : "Up to date", tone: server.held || server.leftOut ? "muted" : "ready" };
    case "waiting": return { text: "Waiting", tone: "muted" };
    case "running": return { text: server.total ? `Sending ${server.done || 0} of ${server.total}` : "Checking again before sending", tone: "muted" };
    case "completed": return { text: `${server.confirmed} sent`, tone: "ready" };
    case "cancelled": return { text: server.confirmed ? `Stopped after sending ${server.confirmed}` : "Stopped. Nothing was sent", tone: "muted" };
    case "error": return { text: `${server.error || "Could not finish."}${server.confirmed ? ` ${server.confirmed} sent before it stopped.` : ""}`, tone: "error" };
    default: return { text: "", tone: "muted" };
  }
}

export const canAdd = (server = {}) => !server.reason && !server.off && server.status === "ready" && server.missing > 0;

// One server: switch, app icon, name, state and button. Also used by get-watched.js.
export function serverRowMarkup(server, { choose = false, locked = false, text = "", tone = "muted", extra = "", action = "" } = {}) {
  const { name, account } = serverNameParts(server.label);
  return `
      <li class="add-missing-row${choose ? " add-missing-row--choose" : ""}">
        ${choose ? `<label class="checkbox-label add-missing-switch">${server.reason ? "" : `<input type="checkbox" role="switch" data-server-toggle="${escapeAttribute(server.connectionId)}" aria-label="Include ${escapeAttribute(name)}" ${server.off ? "" : "checked"} ${locked ? "disabled" : ""} />`}</label>` : ""}
        ${serviceIconMarkup(server.provider)}
        <span class="add-missing-copy">
          <b>${escapeHtml(name)}</b>
          ${account ? `<small>${escapeHtml(account)}</small>` : ""}
        </span>
        <span class="add-missing-state" data-tone="${tone}">
          ${escapeHtml(text)}
          ${server.reason ? `<a href="/settings/media-servers">Open Media servers</a>` : ""}
          ${extra}
        </span>
        <span class="add-missing-action">${action}</span>
      </li>`;
}

// Redraws replace the controls, so keyboard focus is put back on the same one.
export function redrawKeepingFocus(host, html, attributes) {
  const focused = host.contains?.(document.activeElement) ? document.activeElement : null;
  const key = focused && attributes.find((name) => focused.hasAttribute(name));
  const value = key ? focused.getAttribute(key) : "";
  host.innerHTML = html;
  if (key) {
    const same = [...host.querySelectorAll(`[${key}]`)].find((control) => control.getAttribute(key) === value && !control.disabled);
    (same || host.querySelector("button:not(:disabled)"))?.focus();
  }
}

export function missingWatchesMarkup(view) {
  const checking = view.servers.some((server) => server.status === "checking");
  const busy = view.loading || checking || view.running;
  const ready = view.servers.filter(canAdd);
  const total = ready.reduce((sum, server) => sum + server.missing, 0);
  const checked = view.servers.some((server) => server.status && !server.off);
  const checkable = view.servers.some((server) => !server.reason && !server.off);
  const rows = view.servers.map((server) => {
    const { text, tone } = missingWatchesText(server);
    const { name } = serverNameParts(server.label);
    return serverRowMarkup(server, {
      choose: view.choose,
      locked: busy,
      text,
      tone,
      extra: server.off || !["ready", "completed"].includes(server.status) ? "" : [
        server.held ? `<small>${plural(server.held, "title")} left out because the match or watch date is uncertain. ${REVIEW_LINK}</small>` : "",
        server.leftOut ? `<small>${plural(server.leftOut, "title")} not sent because you left ${server.leftOut === 1 ? "it" : "them"} out on the <a href="/initial-sync">Initial sync</a> page.</small>` : "",
        server.keptPositions ? `<small>${plural(server.keptPositions, "title")} not marked watched because ${server.keptPositions === 1 ? "it is" : "they are"} part watched there, so the position was kept.</small>` : "",
      ].join(""),
      action: canAdd(server)
        ? `<button type="button" class="button-primary sync-action-btn sync-tool-button" data-add-missing="${escapeAttribute(server.connectionId)}" aria-label="Send ${server.missing} to ${escapeAttribute(name)}" ${view.running ? "disabled" : ""}>Send ${server.missing}</button>`
        : "",
    });
  }).join("");
  const message = view.error
    || (view.loading && !view.servers.length ? "Loading your servers..." : "")
    || (!view.servers.length ? "Connect a server in Media servers first." : "")
    || (view.running ? "Sending watched titles. You can leave this page; it keeps going." : "")
    || (checking ? "Large libraries can take several minutes." : "");
  return `
    <div class="add-missing-head">
      <p>${view.dismissable ? "<b>Send watched to servers</b>" : ""}${view.notice ? `${escapeHtml(view.notice)} ` : ""}Nothing is ever marked unwatched. Plex and Silo may date sent titles today.</p>
    </div>
    ${rows ? `<ul class="add-missing-rows">${rows}</ul>` : ""}
    <div class="add-missing-foot">
      <span class="add-missing-message" role="status" data-tone="${view.error ? "error" : "muted"}">${escapeHtml(message)}</span>
      ${view.running ? `<button type="button" class="button-ghost sync-action-btn sync-tool-button" data-add-missing-stop ${view.stopping || view.running === STARTING ? "disabled" : ""}>${view.stopping ? "Stopping..." : "Stop"}</button>` : ""}
      ${view.dismissable ? `<button type="button" class="button-ghost sync-action-btn sync-tool-button" data-add-missing-close>${view.running || checked ? "Close" : "Not now"}</button>` : ""}
      <button type="button" class="${checked ? "button-ghost" : "button-primary"} sync-action-btn sync-tool-button" data-add-missing-check ${busy || (!checkable && !view.error) ? "disabled" : ""}>${checking ? "Checking..." : checked ? "Check again" : view.servers.length === 1 ? "Check server" : "Check servers"}</button>
      ${ready.length > 1 && !view.running ? `<button type="button" class="button-primary sync-action-btn sync-tool-button" data-add-missing="*">Send all ${total}</button>` : ""}
    </div>`;
}

async function request({ query = "", body } = {}) {
  const response = await fetch(`/api/add-missing-watches${query}`, {
    method: body ? "POST" : "GET",
    headers: { ...buildAuthHeaders(state.token), ...(body ? { "Content-Type": "application/json" } : {}) },
    cache: "no-store",
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed with ${response.status}`);
  return payload;
}

export function createAddMissingPanel(host, { only = null, notice = "", onClose = null, pollMs = POLL_MS } = {}) {
  const view = { servers: [], loading: false, running: "", stopping: false, error: "", notice, dismissable: Boolean(onClose), choose: !only };
  let shown = "";
  let closed = false;

  function render() {
    if (closed) return;
    const html = missingWatchesMarkup(view);
    if (html === shown) return;
    shown = html;
    redrawKeepingFocus(host, html, ["data-server-toggle", "data-add-missing", "data-add-missing-check", "data-add-missing-stop", "data-add-missing-close"]);
  }

  async function follow(id) {
    view.running = id;
    view.stopping = false;
    render();
    try {
      while (!closed) {
        const activity = await request({ query: `?id=${encodeURIComponent(id)}` });
        const progress = new Map((activity.meta?.servers || []).map((server) => [server.connectionId, server]));
        view.servers = view.servers.map((server) => (progress.has(server.connectionId) ? { ...server, ...progress.get(server.connectionId) } : server));
        view.stopping = Boolean(activity.cancellationRequested);
        if (activity.status !== "running") {
          view.error = activity.error || "";
          break;
        }
        render();
        await new Promise((resolve) => { setTimeout(resolve, pollMs); });
      }
    } finally {
      view.running = "";
      view.stopping = false;
      render();
    }
  }

  async function guarded(step) {
    view.error = "";
    try {
      await step();
    } catch (error) {
      view.error = error.message || "Something went wrong.";
    } finally {
      view.loading = false;
      render();
    }
  }

  // Lists the servers. Counts from an earlier check stay for servers that can still receive.
  // Returns false when a transfer is already running, which it follows instead.
  async function list() {
    view.loading = true;
    render();
    const { servers = [], activity = null } = await request();
    const off = only ? new Set() : switches.read();
    const known = new Map(view.servers.map((server) => [server.connectionId, server]));
    view.servers = servers
      .filter((server) => !only || only.has(server.connectionId))
      .map((server) => (server.reason ? server : { ...known.get(server.connectionId), ...server, off: off.has(server.connectionId) }));
    view.loading = false;
    render();
    if (!activity) return true;
    await follow(activity.id);
    return false;
  }

  const busy = () => view.loading || view.running || view.servers.some((server) => server.status === "checking");
  const load = () => (busy() ? undefined : guarded(list));

  const check = () => (busy() ? undefined : guarded(async () => {
    if (!(await list())) return;
    // Side by side: one large library must not hold up the other servers.
    await Promise.all(view.servers.filter((server) => !server.reason && !server.off).map(async ({ connectionId }) => {
      const update = (values) => {
        view.servers = view.servers.map((server) => (server.connectionId === connectionId ? { ...server, ...values } : server));
        render();
      };
      update({ status: "checking", missing: 0, held: 0, leftOut: 0, keptPositions: 0, confirmed: 0, done: 0, total: 0, error: "" });
      try {
        const { revision, missing, held, leftOut = 0 } = await request({ body: { action: "preview", connectionId } });
        update({ status: "ready", revision, missing, held, leftOut });
      } catch (error) {
        update({ status: "error", error: error.message });
      }
    }));
  }));

  const add = (id) => (view.running ? undefined : guarded(async () => {
    const chosen = view.servers.filter((server) => canAdd(server) && (id === "*" || server.connectionId === id));
    if (!chosen.length) return;
    view.running = STARTING;
    render();
    try {
      const { operationId } = await request({ body: { action: "start", servers: chosen.map(({ connectionId, revision }) => ({ connectionId, revision })) } });
      await follow(operationId);
    } finally {
      view.running = "";
    }
  }));

  async function stop() {
    if (!view.running || view.running === STARTING || view.stopping) return;
    view.stopping = true;
    render();
    try {
      await request({ body: { action: "cancel", id: view.running } });
    } catch (error) {
      view.stopping = false;
      view.error = error.message;
      render();
    }
  }

  function toggle(id) {
    if (busy()) return;
    const off = !view.servers.find((server) => server.connectionId === id)?.off;
    switches.write(id, off);
    view.servers = view.servers.map((server) => (server.connectionId === id ? { ...server, off } : server));
    render();
  }

  function onClick(event) {
    const input = event.target?.closest?.("[data-server-toggle]");
    if (input) { toggle(input.getAttribute("data-server-toggle")); return; }
    const button = event.target?.closest?.("button");
    if (!button || button.disabled) return;
    if (button.hasAttribute("data-add-missing-check")) void check();
    else if (button.hasAttribute("data-add-missing-stop")) void stop();
    else if (button.hasAttribute("data-add-missing-close")) { close(); onClose?.(); }
    else if (button.hasAttribute("data-add-missing")) void add(button.getAttribute("data-add-missing"));
  }

  // A started transfer keeps running on the server.
  function close() {
    closed = true;
    host.removeEventListener("click", onClick);
    host.innerHTML = "";
  }

  host.addEventListener("click", onClick);
  render();
  return { view, load, check, add, stop, toggle, close };
}

let offered = null;

export function offerAddMissingWatches(connections = [], notice = "") {
  const host = document.getElementById("addMissingNewServers");
  const ids = new Set(connections.map((connection) => connection?.connectionId).filter(Boolean));
  if (!host || !ids.size) return null;
  offered?.close();
  host.classList.remove("hidden");
  offered = createAddMissingPanel(host, { only: ids, notice, onClose: () => { offered = null; host.classList.add("hidden"); } });
  void offered.load();
  host.scrollIntoView?.({ block: "nearest" });
  return offered;
}

// Loads a Sync Tools panel when its section opens, and again when the servers change.
export function bindToolSection(host, createPanel) {
  const section = host?.closest("details");
  if (!section || host.dataset.bound) return;
  host.dataset.bound = "1";
  const panel = createPanel(host);
  section.addEventListener("toggle", (event) => { if (event.target === section && section.open) void panel.load(); });
  document.addEventListener("plembfin:config-changed", () => { if (section.open) void panel.load(); });
  if (section.open) void panel.load();
}

export function initAddMissingWatches() {
  bindToolSection(document.getElementById("addMissingWatchesPanel"), (host) => createAddMissingPanel(host));
}

if (typeof document !== "undefined" && document.getElementById) initAddMissingWatches();
