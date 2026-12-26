import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

class FakeClassList {
  constructor(node) { this.node = node; this.names = new Set(); }
  toggle(name, force) {
    const on = force == null ? !this.names.has(name) : Boolean(force);
    if (on) this.names.add(name);
    else this.names.delete(name);
    this.node.className = [...this.names].join(" ");
    return on;
  }
  add(name) { this.toggle(name, true); }
  remove(name) { this.toggle(name, false); }
  contains(name) { return this.names.has(name); }
}

class FakeEl {
  constructor(tag = "div", id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.disabled = false;
    this.hidden = false;
    this.textContent = "";
    this.className = "";
    this.value = "";
    this.style = { display: "", width: "" };
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this.children = [];
    this.parent = null;
    this.classList = new FakeClassList(this);
    this._html = "";
  }
  get innerHTML() { return this._html; }
  set innerHTML(value) {
    this._html = String(value || "");
    this.children = [];
    if (this.id === "tautulliReviewList") this.#rebuildReviewRows();
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  getAttribute(name) { return this.attrs[name]; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  click() {
    const event = { target: this };
    for (const fn of this.listeners.click || []) fn(event);
    if (this.parent) this.parent.dispatchFrom(event);
  }
  dispatchFrom(event) {
    for (const fn of this.listeners.click || []) fn(event);
  }
  closest(selector) {
    if (selector === "[data-tautulli-review]" && this.dataset.tautulliReview) return this;
    if (selector === "[data-tautulli-review-bulk]" && this.dataset.tautulliReviewBulk) return this;
    return this.parent?.closest?.(selector) || null;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    if (selector === "[data-tautulli-review]") return this.children.flatMap((child) => child.querySelectorAll(selector).concat(child.dataset.tautulliReview ? [child] : []));
    if (selector === "[data-tautulli-review-bulk]") return this.children.filter((child) => child.dataset.tautulliReviewBulk);
    if (selector === ".muted-copy") return this.children.filter((child) => child.className.includes("muted-copy"));
    const row = selector.match(/^\[data-review-row="(.+)"\]$/);
    if (row) {
      const key = row[1].replace(/\\(.)/g, "$1");
      return this.children.filter((child) => child.dataset.reviewRow === key);
    }
    return [];
  }
  #rebuildReviewRows() {
    const articleRe = /<article([^>]*)>([\s\S]*?)<\/article>/g;
    let article;
    while ((article = articleRe.exec(this._html))) {
      const row = new FakeEl("article");
      row.parent = this;
      const key = article[1].match(/data-review-row="([^"]*)"/)?.[1] || "";
      row.dataset.reviewRow = key.replace(/&quot;/g, '"');
      const buttonRe = /<button([^>]*)>/g;
      let buttonMatch;
      while ((buttonMatch = buttonRe.exec(article[2]))) {
        const button = new FakeEl("button");
        button.parent = row;
        const attrs = buttonMatch[1];
        const review = attrs.match(/data-tautulli-review="([^"]*)"/)?.[1];
        const reviewKey = attrs.match(/data-review-key="([^"]*)"/)?.[1];
        const matchedId = attrs.match(/data-matched-id="([^"]*)"/)?.[1];
        if (review) button.dataset.tautulliReview = review;
        if (reviewKey) button.dataset.reviewKey = reviewKey.replace(/&quot;/g, '"');
        if (matchedId != null) button.dataset.matchedId = matchedId;
        if (/\bis-chosen\b/.test(attrs)) button.classList.add("is-chosen");
        row.children.push(button);
      }
      this.children.push(row);
    }
  }
}

const IDS = [
  "tautulliConfigMessage", "tautulliPreviewMessage", "tautulliImportStatus", "tautulliPlexNotice",
  "tautulliLoadUsersButton", "tautulliPreviewButton", "tautulliBackupButton", "tautulliSkipBackupButton",
  "tautulliImportButton", "tautulliPreviewProgress", "tautulliPreviewProgressBar", "tautulliPreviewProgressText",
  "tautulliPreviewSummary", "tautulliBackupProgress", "tautulliBackupProgressBar", "tautulliBackupProgressText",
  "tautulliImportProgress", "tautulliImportProgressBar", "tautulliImportProgressText", "tautulliBackupStatus",
  "tautulliReviewPanel", "tautulliReviewList", "tautulliReviewCount", "tautulliReviewBulk", "tautulliReviewBulkNote",
  "tautulliUserId", "tautulliBaseUrl", "tautulliApiKey", "tautulliApiKeyHint", "tautulliStatus",
  "tautulliImportConnectionStatus", "tautulliLastBackupStatus", "tautulliFromDate", "tautulliConfigForm",
  "tautulliTestButton", "tautulliPolicyNote", "tautulliImportSummary",
];

const nodes = new Map(IDS.map((id) => [id, new FakeEl(id.endsWith("Button") || id === "tautulliUserId" ? "button" : "div", id)]));
nodes.get("tautulliUserId").tagName = "SELECT";
const bulk = nodes.get("tautulliReviewBulk");
const bulkNote = nodes.get("tautulliReviewBulkNote");
bulkNote.className = "muted-copy";
bulkNote.parent = bulk;
bulk.children = [
  bulkNote,
  Object.assign(new FakeEl("button"), { dataset: { tautulliReviewBulk: "import" }, parent: bulk }),
  Object.assign(new FakeEl("button"), { dataset: { tautulliReviewBulk: "merge" }, parent: bulk }),
];

const originalDoc = {
  getElementById: document.getElementById,
  querySelector: document.querySelector,
  querySelectorAll: document.querySelectorAll,
  addEventListener: document.addEventListener,
};
const originalWin = {
  setTimeout: window.setTimeout,
  setInterval: window.setInterval,
  clearInterval: window.clearInterval,
};
const originalCss = globalThis.CSS;
const originalFetch = globalThis.fetch;

document.getElementById = (id) => nodes.get(id) || null;
document.querySelector = (selector) => nodes.get("tautulliReviewList").querySelector(selector);
document.querySelectorAll = () => [];
document.addEventListener = () => {};
globalThis.CSS = { escape: (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`) };
window.setTimeout = (fn) => { fn(); return 1; };
window.setInterval = () => 1;
window.clearInterval = () => {};

test.after(() => {
  globalThis.fetch = originalFetch;
  globalThis.CSS = originalCss;
  Object.assign(document, originalDoc);
  Object.assign(window, originalWin);
});

let previewResult = null;
let lastConfirm = null;
let lastImportBody = null;
test.beforeEach(() => {
  previewResult = null;
  lastConfirm = null;
  lastImportBody = null;
});

function jsonResponse(body, ok = true) {
  return { ok, json: async () => body };
}

globalThis.fetch = async (url, options = {}) => {
  const path = String(url);
  if (path === "/api/tautulli/status") return jsonResponse({ ok: true, latestBackup: null });
  if (path === "/api/tautulli/import/preview/start") return jsonResponse({ ok: true, jobId: "job-1", phase: "starting", progress: {} });
  if (path.startsWith("/api/tautulli/import/preview/status")) return jsonResponse({ ok: true, status: "complete", result: previewResult });
  if (path === "/api/tautulli/backup") return jsonResponse({ ok: true, backup: { name: "pre-import.db" } });
  if (path === "/api/tautulli/import") {
    lastImportBody = JSON.parse(options.body || "{}");
    return jsonResponse({
      ok: true,
      inserted: lastImportBody.reviewDecisions ? Object.values(lastImportBody.reviewDecisions).filter((entry) => entry.action === "import").length : 0,
      merged: 0,
      skipped_incomplete: 0,
      skipped_newer_unwatch: 0,
      reviewed_merged: 0,
      reviewed_imported: 0,
      reviewed_skipped: 0,
      needs_review: 0,
      unresolved: 0,
      rejectedRows: 0,
      targetPlan: previewResult?.targetPlan || [],
      reviews: [],
    });
  }
  throw new Error(`Unexpected fetch ${path}`);
};

const { state } = await import("../public/modules/state.js");
const { initTautulliImport } = await import("../public/modules/tautulli-import.js");

state.token = "session";
state.savedConfig = { tautulli: { configured: true, userId: "7" } };
nodes.get("tautulliUserId").value = "7";

initTautulliImport({
  openConfirmDialog: async (options) => {
    lastConfirm = options;
    return false;
  },
});

function review(key, reason, title) {
  return {
    reviewKey: key,
    reason,
    title,
    media_type: "movie",
    watched_at: "2025-09-15T02:33:20.000Z",
    candidates: [{ id: `${key}-existing`, watched_at: "2025-08-28T21:47:13.000Z", source: "manual", title }],
    candidateCount: 1,
    gapDays: 17.2,
  };
}

function basePreview(overrides = {}) {
  return {
    total: 40,
    new: 33,
    merged: 5,
    skipped_incomplete: 0,
    skipped_newer_unwatch: 0,
    needs_review: 2,
    unresolved: 0,
    reviewed_merged: 0,
    reviewed_imported: 0,
    reviewed_skipped: 0,
    targetPlan: [{ target: "emby", decision: "send" }],
    reviews: [
      review("rewatch-a", "possible_rewatch", "Film A"),
      review("rewatch-b", "possible_rewatch", "Film B"),
    ],
    ...overrides,
  };
}

function click(id) {
  const node = nodes.get(id);
  for (const fn of node.listeners.click || []) fn({ target: node });
}

function clickReview(key, action) {
  const row = nodes.get("tautulliReviewList").children.find((entry) => entry.dataset.reviewRow === key);
  const button = row.children.find((entry) => entry.dataset.tautulliReview === action);
  nodes.get("tautulliReviewList").dispatchFrom({ target: button });
}

function clickBulk(action) {
  const button = bulk.children.find((entry) => entry.dataset.tautulliReviewBulk === action);
  bulk.dispatchFrom({ target: button });
}

async function preview(result) {
  previewResult = result;
  lastConfirm = null;
  lastImportBody = null;
  click("tautulliPreviewButton");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function openConfirm() {
  click("tautulliSkipBackupButton");
  click("tautulliImportButton");
  await new Promise((resolve) => setImmediate(resolve));
}

async function clearDecisions() {
  for (const row of nodes.get("tautulliReviewList").children) {
    const chosen = row.children.find((button) => button.classList.contains("is-chosen"));
    if (chosen) nodes.get("tautulliReviewList").dispatchFrom({ target: chosen });
  }
}

test.beforeEach(async () => {
  await preview(basePreview());
  await clearDecisions();
});

test("bulk-deciding possible rewatches updates the confirmation counts", async () => {
  clickBulk("import");
  assert.equal(nodes.get("tautulliPreviewSummary").textContent.includes("35 plays are ready to import"), true);
  assert.match(nodes.get("tautulliPreviewMessage").textContent, /All possible matches decided/);
  assert.equal(bulk.children.find((entry) => entry.dataset.tautulliReviewBulk === "import").disabled, true);
  await openConfirm();
  assert.match(lastConfirm.body, /Import 35 new Tautulli watch record\(s\)\?/);
  assert.doesNotMatch(lastConfirm.body, /have no decision yet/);
});

test("individual row decisions are reflected in the confirmation dialog", async () => {
  clickReview("rewatch-a", "import");
  clickReview("rewatch-b", "skip");
  assert.match(nodes.get("tautulliPreviewSummary").textContent, /34 plays are ready to import/);
  assert.match(nodes.get("tautulliPreviewSummary").textContent, /0 have more than one possible match/);
  await openConfirm();
  assert.match(lastConfirm.body, /Import 34 new Tautulli watch record\(s\)\?/);
  assert.doesNotMatch(lastConfirm.body, /have no decision yet/);
});

test("backup and import enable when preview new is 0 and a review row is marked import", async () => {
  await preview(basePreview({ new: 0, needs_review: 2, total: 2 }));
  assert.equal(nodes.get("tautulliBackupButton").disabled, true);
  assert.equal(nodes.get("tautulliSkipBackupButton").disabled, true);
  clickReview("rewatch-a", "import");
  assert.equal(nodes.get("tautulliBackupButton").disabled, false);
  assert.equal(nodes.get("tautulliSkipBackupButton").disabled, false);
  await openConfirm();
  assert.match(lastConfirm.body, /Import 1 new Tautulli watch record\(s\)\?/);
  assert.match(lastConfirm.body, /1 play\(s\) with more than one possible match have no decision yet/);
});

test("bulk rewatch buttons skip Possible match rows and say so", async () => {
  await preview(basePreview({
    new: 4,
    needs_review: 3,
    reviews: [
      review("rewatch-a", "possible_rewatch", "Film A"),
      review("rewatch-b", "possible_rewatch", "Film B"),
      review("match-a", "ambiguous_identity", "Film C"),
    ],
  }));
  clickBulk("import");
  assert.match(nodes.get("tautulliPreviewMessage").textContent, /1 Possible match play still needs a decision; bulk rewatch buttons skip those/);
  assert.equal(bulkNote.textContent, "No undecided possible rewatches remain. Possible match rows are skipped by these bulk buttons.");
  assert.equal(bulk.children.find((entry) => entry.dataset.tautulliReviewBulk === "import").disabled, true);
  await openConfirm();
  assert.match(lastConfirm.body, /Import 6 new Tautulli watch record\(s\)\?/);
  assert.match(lastConfirm.body, /1 play\(s\) with more than one possible match have no decision yet/);

  await preview(basePreview({
    new: 4,
    needs_review: 2,
    reviews: [
      review("match-a", "ambiguous_identity", "Film C"),
      review("match-b", "ambiguous_identity", "Film D"),
    ],
  }));
  assert.equal(bulk.hidden, true);
  clickBulk("import");
  await openConfirm();
  assert.match(lastConfirm.body, /Import 4 new Tautulli watch record\(s\)\?/);
  assert.match(lastConfirm.body, /2 play\(s\) with more than one possible match have no decision yet/);
});
