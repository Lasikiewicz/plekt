import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

// Item 86: a Silo review whose preview is gone is rebuilt once, and never in a loop.
function fakeElement() {
  const found = new Map();
  const classes = new Set();
  const element = {
    innerHTML: "", textContent: "", hidden: true, disabled: false, checked: false, dataset: {}, style: {}, listeners: {},
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), toggle() {}, contains: (name) => classes.has(name) },
    querySelector(selector) { if (!found.has(selector)) found.set(selector, fakeElement()); return found.get(selector); },
    querySelectorAll: () => [], addEventListener(type, handler) { element.listeners[type] = handler; },
    setAttribute() {}, removeAttribute() {}, focus() {}, remove() {}, appendChild() {},
  };
  return element;
}
const originalDocument = {
  createElement: document.createElement,
  querySelectorAll: document.querySelectorAll,
  body: document.body,
};
const originalWindow = {
  setTimeout: window.setTimeout,
  dispatchEvent: window.dispatchEvent,
};
const originalFetch = globalThis.fetch;

let overlay = null;
document.createElement = () => (overlay = fakeElement());
document.querySelectorAll = () => [];
document.body = { appendChild() {} };
const realTimeout = globalThis.setTimeout;
let scheduledTimers = [];
window.setTimeout = (fn) => {
  const entry = { fn, cleared: false };
  scheduledTimers.push(entry);
  return entry;
};
const originalClearTimeout = window.clearTimeout;
window.clearTimeout = (entry) => {
  if (entry && typeof entry === "object") entry.cleared = true;
  else originalClearTimeout?.(entry);
};
window.dispatchEvent = () => true;
globalThis.CustomEvent ||= class { constructor(type) { this.type = type; } };

test.after(() => {
  globalThis.fetch = originalFetch;
  document.createElement = originalDocument.createElement;
  document.querySelectorAll = originalDocument.querySelectorAll;
  document.body = originalDocument.body;
  window.setTimeout = originalWindow.setTimeout;
  window.clearTimeout = originalClearTimeout;
  window.dispatchEvent = originalWindow.dispatchEvent;
});

const { openSiloHistoryImportModal } = await import("../public/modules/silo-history-import.js");
const settle = async () => {
  for (let pass = 0; pass < 6; pass += 1) {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    const pending = scheduledTimers.splice(0);
    for (const entry of pending) {
      if (!entry.cleared) entry.fn();
    }
  }
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
const gone = { status: 404, body: { ok: false, code: "SILO_PREVIEW_NOT_FOUND", error: "Silo preview job not found or expired." } };
const ready = { status: 200, body: { ok: true, status: "complete", summary: { new: 2, totalRows: 2 }, reviewItems: [] } };

let requests = [];
function server(answers) {
  requests = [];
  scheduledTimers = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url).replace("/api/silo/history/", "");
    requests.push({ path, body: options.body ? JSON.parse(options.body) : null });
    const { status, body } = path === "preview-start" ? (answers.start || { status: 202, body: { ok: true, jobId: "new" } })
      : path.startsWith("preview-status") ? answers.status(path) : path === "import" ? answers.import() : { status: 200, body: { ok: true } };
    return { ok: status < 400, status, json: async () => body };
  };
}
const starts = () => requests.filter((request) => request.path === "preview-start").length;
const part = (name) => overlay.querySelector(`[data-silo-${name}]`);
const open = () => openSiloHistoryImportModal({ connectionId: "s1", resumeJobId: "old", setup: true });

test("an expired preview is rebuilt by itself, for the same connection", async () => {
  server({ status: (path) => (path.endsWith("=old") ? gone : ready) });
  open();
  await settle();
  assert.deepEqual(requests.find((request) => request.path === "preview-start").body, { connectionId: "s1", setup: true });
  assert.equal(part("error-panel").hidden, true);
  assert.equal(part("preview-panel").hidden, false);
});

test("a second failure shows the error with Retry and does not loop", async () => {
  server({ status: () => gone });
  open();
  await settle();
  assert.equal(starts(), 1);
  assert.equal(part("error-panel").hidden, false);
  assert.equal(part("error-title").textContent, "Preview expired");
  assert.equal(part("retry-preview").hidden, false);
  part("retry-preview").listeners.click();
  await settle();
  assert.equal(starts(), 2, "Retry still works, once per press");
});

test("other errors are not rebuilt", async () => {
  server({ status: () => ({ status: 404, body: { ok: false, code: "SILO_CONNECTION_NOT_FOUND", error: "Active Silo connection not found." } }) });
  open();
  await settle();
  assert.equal(starts(), 0);
  assert.equal(part("error-panel").hidden, false);
});

test("expired on import: a new preview and a note, and nothing is imported by itself", async () => {
  server({ status: () => ready, import: () => gone });
  open();
  await settle();
  part("import-submit").listeners.click();
  await settle();
  assert.equal(starts(), 1);
  assert.equal(requests.filter((request) => request.path === "import").length, 1);
  assert.equal(part("rebuilt-note").hidden, false);
  assert.equal(part("preview-panel").hidden, false);
});

test("closing the review while it loads keeps the preview setup made", async () => {
  server({ status: () => ({ status: 200, body: { ok: true, status: "running" } }) });
  const dialog = open();
  await settle();
  dialog.close();
  await settle();
  assert.equal(requests.some((request) => request.path === "preview-cancel"), false);
});
