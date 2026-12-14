import test from "node:test";
import assert from "node:assert/strict";

// The render module pulls in browser-only helpers; give them inert globals.
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { classList: { contains: () => false } }, addEventListener() {}, querySelector: () => null };
globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const render = await import("../public/modules/full-sync-wizard-render.js");

const pullIn = {
  id: "run1", stage: "pull_in", stageStatus: "done", active: true,
  sentToReview: { sent: 0 }, actions: { review: { pending: 0 } },
  previews: [{ id: "p1", stage: "pull_in", summary: {} }],
};
const base = { serverLabel: () => "Plex", titles: null, titleView: null, unresolved: null, unresolvedView: null, filters: { status: "", connectionId: "", open: false }, selected: new Set(), review: { pending: 0, servers: [] } };
const matchItem = (extra) => ({
  id: 9, kind: "match_server", connectionId: "plex", title: "Obsession", status: "pending", approved: null, lockIn: true, fixable: true,
  searchTitle: "Obsession", year: 2026, explain: ["Plex's copy is \"Obsession (2026)\"."], ...extra,
});

test("a locked-in match row says Manually matched, names the film, and has no fix or send buttons", () => {
  const list = { counts: { succeeded: 1 }, total: 1, items: [matchItem({ status: "succeeded", lockedIn: true, matchedTo: "Obsession (2026)" })], servers: [{ connectionId: "plex", counts: { succeeded: 1 } }] };
  const html = render.previewPanelHtml("pull_in", { ...base, serverLabel: () => "Plex", run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], list });
  assert.match(html, /Manually matched/);
  assert.match(html, /Manually matched as Obsession \(2026\)/);
  assert.doesNotMatch(html, /Wrong match detected/);
  assert.doesNotMatch(html, /data-fs-action="fix-match-open"/);
  assert.doesNotMatch(html, /data-fs-action="send-review" data-ids="9"/);
});

test("an undecided match row still shows Wrong match detected with its Fix match button", () => {
  const list = { counts: { pending: 1 }, total: 1, items: [matchItem({})], servers: [{ connectionId: "plex", counts: { pending: 1 } }] };
  const html = render.previewPanelHtml("pull_in", { ...base, run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], list });
  assert.match(html, /Wrong match detected/);
  assert.match(html, /data-fs-action="fix-match-open"/);
  assert.doesNotMatch(html, /Manually matched/);
});

test("the Decided in this run card lists locked-in matches and merges and counts Manual Review decisions", () => {
  const html = render.decidedSummaryHtml([
    { id: 1, kind: "match_server", title: "Sketch", status: "succeeded", lockedIn: true, matchedTo: "Sketch (2025)", lockIn: true },
    { id: 2, kind: "merge_identity", title: "Dead City", status: "succeeded", lockedIn: true, lockIn: true },
    { id: 3, kind: "match_server", title: "Open", status: "pending", lockIn: true },
  ], { decisions: { succeeded: 1 } });
  assert.match(html, /Decided in this run/);
  assert.match(html, /Sketch<\/b>: matched as Sketch \(2025\) in Plekt/);
  assert.match(html, /Dead City<\/b>: merged in Plekt/);
  assert.doesNotMatch(html, /Open/);
  assert.match(html, /1 title decided in Manual Watch review/);
});

test("no decided card when nothing is decided yet", () => {
  assert.equal(render.decidedSummaryHtml([{ id: 3, kind: "match_server", title: "Open", status: "pending", lockIn: true }], { decisions: {} }), "");
});
