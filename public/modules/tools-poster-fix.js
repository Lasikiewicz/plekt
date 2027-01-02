// Settings -> Tools -> Fix missing posters. One button runs two separate server
// jobs: recent history rows (which also fills in missing media types), then
// imported Trakt watches. Each part reports its own result, and a failure in
// one never stops or hides the other.
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { state, elements } from "./state.js?v=2.8.0.0.12";
import { formatNumber } from "./utils.js?v=2.8.0.0.12";

const MAX_HISTORY_PASSES = 20;
// The most rows /api/admin-backfill-trakt accepts per request.
const TRAKT_BATCH_SIZE = 100;
const MAX_TRAKT_BATCHES = 2000;
const MAX_LIMIT_WAITS = 5;

let _loadHistory = async () => {};
let _clearDerivedUiCaches = () => {};
let _wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function initPosterFixTool(callbacks = {}) {
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.wait) _wait = callbacks.wait;
}

function setStatus(text, tone) {
  const status = elements.posterFixStatus;
  if (!status) return;
  status.textContent = text;
  status.className = `status-pill status-${tone}`;
}

function appendLog(text) {
  const log = elements.posterFixLog;
  if (!log) return;
  log.classList.remove("hidden");
  log.textContent = `${new Date().toISOString()} - ${text}\n${log.textContent}`;
}

// The server allows 15 of these requests a minute across several tools. A long
// run reaches that, so wait as long as the server asks and carry on.
async function requestJson(url, options = {}) {
  let response;
  for (let attempt = 1; ; attempt++) {
    response = await fetch(url, { ...options, headers: { ...buildAuthHeaders(state.token), ...options.headers } });
    if (response.status !== 429 || attempt >= MAX_LIMIT_WAITS) break;
    const seconds = Math.min(Math.max(Number(response.headers.get("Retry-After")) || 60, 1), 120);
    setStatus(`Waiting ${seconds}s, then continuing`, "warning");
    appendLog(`Request limit reached. Continuing in ${seconds} seconds.`);
    await _wait(seconds * 1000);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed with ${response.status}`);
  return body;
}

async function fixRecentHistory() {
  let posters = 0;
  let types = 0;
  for (let pass = 1; pass <= MAX_HISTORY_PASSES; pass++) {
    setStatus(`Recent history: pass ${pass}`, "warning");
    const body = await requestJson("/api/admin-fix-history", { method: "POST" });
    const found = Number(body.converted || 0) + Number(body.backfilled || 0);
    const retyped = Number(body.retyped || 0);
    posters += found;
    types += retyped;
    appendLog(`Recent history pass ${pass}: ${found} posters, ${retyped} media types${body.note ? ` (${body.note})` : ""}`);
    if (!found && !retyped) break;
    await _wait(700);
  }
  return `${formatNumber(posters)} posters and ${formatNumber(types)} media types filled in`;
}

async function fixTraktImports() {
  let posters = 0;
  let checked = 0;
  let previousRemaining = null;
  for (let batch = 1; batch <= MAX_TRAKT_BATCHES; batch++) {
    setStatus(`Imported Trakt watches: batch ${batch}`, "warning");
    const body = await requestJson("/api/admin-backfill-trakt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: TRAKT_BATCH_SIZE }),
    });
    const tried = Number(body.tried || 0);
    posters += Number(body.backfilled || 0);
    checked += tried;
    if (!tried) break;
    appendLog(`Imported Trakt batch ${batch}: checked ${tried}, found ${Number(body.backfilled || 0)}`);
    const { remaining } = await requestJson("/api/admin-backfill-status");
    // Every checked row leaves the queue, found or not, so an unchanged count
    // means no more progress is possible.
    if (!Number(remaining) || Number(remaining) === previousRemaining) break;
    previousRemaining = Number(remaining);
    await _wait(300);
  }
  return `${formatNumber(posters)} posters found for ${formatNumber(checked)} watches checked`;
}

const PARTS = [
  { label: "Recent history", run: fixRecentHistory },
  { label: "Imported Trakt watches", run: fixTraktImports },
];

export async function runPosterFix() {
  const button = elements.posterFixButton;
  if (!button || button.disabled) return null;
  const list = elements.posterFixResults;
  button.disabled = true;
  button.textContent = "Fixing posters...";
  if (list) { list.replaceChildren(); list.classList.add("hidden"); }
  if (elements.posterFixLog) elements.posterFixLog.textContent = "";

  const results = [];
  try {
    for (const part of PARTS) {
      let result;
      try {
        result = { label: part.label, ok: true, text: await part.run() };
      } catch (error) {
        result = { label: part.label, ok: false, text: `Failed: ${error?.message || String(error)}` };
        appendLog(`${part.label} failed: ${error?.message || String(error)}`);
      }
      results.push(result);
      if (list) {
        const item = document.createElement("li");
        item.textContent = `${result.label}: ${result.text}`;
        list.append(item);
        list.classList.remove("hidden");
      }
    }
    const failed = results.filter((result) => !result.ok);
    if (!failed.length) setStatus("Done", "ready");
    else setStatus(failed.length === results.length ? "Failed" : `${failed[0].label} failed`, "error");
    _clearDerivedUiCaches();
    await _loadHistory().catch(() => null);
  } finally {
    button.disabled = false;
    button.textContent = "Fix missing posters";
  }
  return results;
}
