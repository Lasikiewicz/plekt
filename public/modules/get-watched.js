// Settings > Sync > Get watched from servers: read recent activity on the servers switched on
// here and record what Plekt missed. A server switched off is not read, but still receives
// plays found on the others. Rows are shared with Send watched (add-missing-watches.js).
import { bindToolSection, offSwitches, plural, redrawKeepingFocus, serverRowMarkup } from "./add-missing-watches.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { triggerCronSync } from "./sync.js?v=2.8.0.0.13";
import { escapeHtml } from "./utils.js?v=2.8.0.0.13";

const switches = offSwitches("plekt.getWatched.off");
const isOn = (server) => !server.reason && !server.off;

export function getWatchedText(server = {}) {
  if (server.reason) return { text: server.reason, tone: "muted" };
  if (server.off) return { text: "Off", tone: "muted" };
  if (server.status === "checking") return { text: "Checking...", tone: "muted" };
  if (server.status !== "done") return { text: "", tone: "muted" };
  if (server.error) return { text: `Could not finish. ${server.error}`, tone: "error" };
  return { text: server.found ? `${server.found} found` : "Up to date", tone: "ready" };
}

export function getWatchedMarkup(view) {
  const busy = view.loading || view.running;
  const checked = view.servers.some((server) => server.status === "done");
  const rows = view.servers.map((server) => {
    const done = isOn(server) && server.status === "done";
    const extra = [
      done && server.error && server.found ? `${server.found} found` : "",
      done && server.resumed ? `${plural(server.resumed, "resume position")} updated` : "",
      server.off ? "" : server.note,
    ].filter(Boolean).map((text) => `<small>${escapeHtml(text)}</small>`).join("");
    return serverRowMarkup(server, { choose: true, locked: busy, ...getWatchedText(server), extra });
  }).join("");
  const message = view.error || view.message
    || (view.loading && !view.servers.length ? "Loading your servers..." : "")
    || (!view.servers.length ? "Connect a server in Media servers first." : "");
  return `
    <div class="add-missing-head"><p>Checks recent activity only, not full libraries.</p></div>
    ${rows ? `<ul class="add-missing-rows">${rows}</ul>` : ""}
    <div class="add-missing-foot">
      <span class="add-missing-message" role="status" data-tone="${view.error ? "error" : "muted"}">${escapeHtml(message)}</span>
      <button type="button" class="${checked ? "button-ghost" : "button-primary"} sync-action-btn sync-tool-button" data-get-watched-check ${busy || (!view.servers.some(isOn) && !view.error) ? "disabled" : ""}>${view.running ? "Checking..." : checked ? "Check again" : view.servers.length === 1 ? "Check server" : "Check servers"}</button>
    </div>`;
}

function skippedMessage(reason) {
  if (reason === "sync-operation-active") return "Another sync is running. Try again when it has finished.";
  if (reason === "initial-sync-hold") return "Finish Initial sync first.";
  return "Nothing was checked because syncing is paused or busy. Try again shortly.";
}

async function fetchServers() {
  const response = await fetch("/api/cron-sync/servers", { headers: buildAuthHeaders(state.token), cache: "no-store" });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed with ${response.status}`);
  return payload.servers || [];
}

export function createGetWatchedPanel(host, { details = null, log = null } = {}) {
  const view = { servers: [], loading: false, running: false, error: "", message: "" };
  let shown = "";

  function render() {
    const html = getWatchedMarkup(view);
    if (html === shown) return;
    shown = html;
    redrawKeepingFocus(host, html, ["data-server-toggle", "data-get-watched-check"]);
  }

  async function guarded(step) {
    view.error = "";
    view.message = "";
    try {
      await step();
    } catch (error) {
      view.error = error.message || "Something went wrong.";
      view.message = "";
    } finally {
      view.loading = false;
      view.running = false;
      view.servers = view.servers.map((server) => (server.status === "checking" ? { ...server, status: "" } : server));
      render();
    }
  }

  // Results of the last check stay on servers that are still connected.
  async function list() {
    view.loading = true;
    render();
    const servers = await fetchServers();
    const off = switches.read();
    const known = new Map(view.servers.map((server) => [server.connectionId, server]));
    view.servers = servers.map((server) => ({ ...known.get(server.connectionId), ...server, off: !server.reason && off.has(server.connectionId) }));
    view.loading = false;
    render();
  }

  const busy = () => view.loading || view.running;
  const load = () => (busy() ? undefined : guarded(list));

  const check = () => (busy() ? undefined : guarded(async () => {
    await list();
    if (!view.servers.some(isOn)) return;
    view.running = true;
    view.message = "Waiting to start...";
    view.servers = view.servers.map((server) => ({ ...server, status: isOn(server) ? "checking" : "", found: 0, resumed: 0, error: "" }));
    if (log) log.textContent = "";
    details?.classList.add("hidden");
    render();
    const result = await triggerCronSync({
      excludedConnectionIds: view.servers.filter((server) => server.off).map((server) => server.connectionId),
      onLine(line) {
        if (log) {
          log.textContent += `${line}\n`;
          log.scrollTop = log.scrollHeight;
        }
        details?.classList.remove("hidden");
        // The first line only says the check is queued behind any sync already running.
        if (!line.startsWith("Cron Sync queued")) view.message = "Checking. You can leave this page; it keeps going.";
        render();
      },
    });
    if (result.skipped) throw new Error(skippedMessage(result.reason));
    const results = new Map((result.servers || []).map((server) => [server.connectionId, server]));
    view.servers = view.servers.map((server) => (results.has(server.connectionId) && isOn(server)
      ? { ...server, ...results.get(server.connectionId), status: "done" }
      : server));
    view.message = "";
  }));

  function toggle(id) {
    if (busy()) return;
    const off = !view.servers.find((server) => server.connectionId === id)?.off;
    switches.write(id, off);
    view.servers = view.servers.map((server) => (server.connectionId === id ? { ...server, off } : server));
    render();
  }

  host.addEventListener("click", (event) => {
    const input = event.target?.closest?.("[data-server-toggle]");
    if (input) toggle(input.getAttribute("data-server-toggle"));
    else if (event.target?.closest?.("[data-get-watched-check]:not(:disabled)")) void check();
  });
  render();
  return { view, load, check, toggle };
}

export function initGetWatched() {
  bindToolSection(document.getElementById("sync-tools-repair"), (host) => createGetWatchedPanel(host, {
    details: document.getElementById("getWatchedDetails"),
    log: document.getElementById("getWatchedLog"),
  }));
}

if (typeof document !== "undefined" && document.getElementById) initGetWatched();
