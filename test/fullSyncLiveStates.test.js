import test from "node:test";
import assert from "node:assert/strict";

// The render module pulls in browser-only helpers; give them inert globals.
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { classList: { contains: () => false } }, addEventListener() {}, querySelector: () => null };
globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const render = await import("../public/modules/full-sync-wizard-render.js");

const serverLabel = (id) => `Server ${id}`;
const libraryLabel = () => "Movies";
const units = [
  { connectionId: "a", libraryId: "1", itemCount: 0, status: "running", attempts: 1 },
  { connectionId: "b", libraryId: "2", itemCount: 0, status: "pending", attempts: 0 },
  { connectionId: "c", libraryId: "3", itemCount: 4, status: "complete", attempts: 1 },
];

test("a running scan shows a pulsing running row and a pending row, and a live bar that sweeps", () => {
  const run = { id: "r", stage: "scan", stageStatus: "running", active: true, scan: { units } };
  const html = render.scanPanelHtml(run, { serverLabel, libraryLabel });
  assert.match(html, /card-status-text is-warning full-sync-live"><span class="full-sync-live-dot"[^>]*><\/span>Running/);
  assert.match(html, /full-sync-live"><span class="full-sync-live-dot"[^>]*><\/span>Pending/);
  assert.match(html, /full-sync-progress-bar is-live/);
  assert.match(html, /sync-progress-sweep/);
  assert.match(html, /Scanning/);
});

test("a finished scan has no live rows, no sweep and no pulse", () => {
  const done = units.map((unit) => ({ ...unit, status: "complete" }));
  const run = { id: "r", stage: "scan", stageStatus: "done", active: true, scan: { units: done } };
  const html = render.scanPanelHtml(run, { serverLabel, libraryLabel });
  assert.doesNotMatch(html, /full-sync-live-dot/);
  assert.doesNotMatch(html, /sync-progress-sweep/);
});

test("Push out shows a live row for a write in progress and a live server row, and no approval controls", async () => {
  const push = await import("../public/modules/full-sync-push-view.js");
  const run = { id: "r", stage: "push_out", stageStatus: "running", active: true };
  const list = { counts: {}, servers: [{ connectionId: "a", counts: { in_flight: 1, pending: 1, succeeded: 1 } }], total: 3, items: [] };
  const active = { items: [{ id: 1, title: "Waiting", kind: "push_watched", status: "in_flight", connectionId: "a" }] };
  const html = push.pushProgressHtml({ run, preview: { id: "p", summary: { servers: [{ connectionId: "a" }] } }, list, active, serverLabel });
  assert.match(html, /full-sync-live"><span class="full-sync-live-dot"[^>]*><\/span>Writing/);
  assert.match(html, /full-sync-live"><span class="full-sync-live-dot"[^>]*><\/span>In progress/);
  assert.match(html, /data-fs-action="cancel-run"/);
  assert.doesNotMatch(html, /data-fs-action="approve/);
  assert.doesNotMatch(html, /data-fs-select/);
});

test("scan rows show the server icon, app, server name and address above the library line", () => {
  const identity = (id) => (id === "a" ? { icon: "/icons/emby.svg?v=1", app: "Emby", server: "Test Server", address: "https://emby.example.test" } : null);
  const run = { id: "r", stage: "scan", stageStatus: "running", active: true, scan: { units: [units[0]] } };
  const html = render.scanPanelHtml(run, { serverLabel, libraryLabel, serverIdentity: identity });
  assert.match(html, /<img class="full-sync-server-icon" src="\/icons\/emby\.svg\?v=1"/);
  assert.match(html, /<strong>Emby<\/strong><span class="muted-copy"> · Test Server · https:\/\/emby\.example\.test<\/span>/);
  assert.match(html, /<small>Movies · 0 items<\/small>/);
});

test("a building preview shows a moving bar and a fixed plain summary, and a finished one does not", () => {
  const ctx = { preview: null, list: null, filters: { status: "", connectionId: "", open: false }, selected: new Set(), serverLabel, unresolvedView: null, titles: null, titleView: null, unresolved: null };
  const html = render.previewPanelHtml("pull_in", { ...ctx, run: { id: "r", stage: "pull_in", stageStatus: "running", active: true } });
  assert.match(html, /Building the preview\.\.\./);
  assert.match(html, /full-sync-building-bar/);
  assert.match(html, /Reading each server(&#39;|')s watched items\./);
  assert.match(html, /Comparing them with Plekt\./);
  assert.match(html, /Listing the matches that need a decision\./);
  const idle = render.previewPanelHtml("pull_in", { ...ctx, run: { id: "r", stage: "pull_in", stageStatus: "idle", active: true } });
  assert.doesNotMatch(idle, /full-sync-building/);
});
