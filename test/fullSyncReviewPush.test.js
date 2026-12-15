import test from "node:test";
import assert from "node:assert/strict";

// The render modules pull in browser-only helpers; give them inert globals.
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { classList: { contains: () => false } }, addEventListener() {}, querySelector: () => null };
globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const render = await import("../public/modules/full-sync-wizard-render.js");
const reviewView = await import("../public/modules/full-sync-review-view.js");
const pushView = await import("../public/modules/full-sync-push-view.js");

const names = { plex: "Plex", emby: "Emby" };
const serverLabel = (id) => names[id] || id;
const reviewRun = { id: "run1", stage: "review", stageStatus: "awaiting_approval", active: true, actions: {} };
const preview = { id: "pp", stage: "push_out", status: "current", summary: { servers: [
  { connectionId: "plex", writes: 3, idWrites: 1, unwatches: 0 },
  { connectionId: "emby", writes: 0, idWrites: 0, unwatches: 2 },
  { connectionId: "jf", writes: 0, idWrites: 0, unwatches: 0 },
] } };
const items = [
  { id: 1, title: "Heat", kind: "push_watched", writeKind: "watched_mark", status: "pending", decision: "held", approved: false, connectionId: "plex" },
  { id: 2, title: "Sketch", kind: "push_ids", writeKind: "id_write", status: "pending", decision: "approved", approved: true, connectionId: "plex" },
  { id: 3, title: "Alien", kind: "push_watched", writeKind: "watched_mark", status: "pending", decision: "approved", approved: true, connectionId: "plex" },
  { id: 4, title: "Ghost", kind: "push_watched", writeKind: "watched_mark", status: "skipped", decision: "rejected", approved: null, connectionId: "plex" },
  { id: 5, title: "Brave", kind: "retry_reject", writeKind: "unwatch", status: "pending", decision: "approved", approved: true, connectionId: "emby" },
];
const list = { previewApproved: true, counts: { pending: 3, held: 1, rejected: 1 }, total: 5, items, servers: [{ connectionId: "plex", counts: { pending: 2, held: 1, rejected: 1 } }, { connectionId: "emby", counts: { pending: 1 } }] };

test("Review shows the push out writes with approve, hold and reject per row, per server and for all", () => {
  const html = reviewView.pushWritesHtml({ run: reviewRun, preview, list, serverLabel });
  assert.match(html, /data-fs-action="push-decide" data-decision="approved" data-ids="1" aria-pressed="false">Approve</);
  assert.match(html, /data-decision="rejected" data-ids="1" aria-pressed="false">Reject</);
  assert.match(html, /data-decision="held" data-ids="1" aria-pressed="true" disabled>Hold</);
  assert.match(html, /data-decision="held" data-ids="2" aria-pressed="false">Hold</);
  assert.match(html, /data-decision="approved" data-ids="4" aria-pressed="false">Approve</);
  assert.match(html, /data-decision="rejected" data-connection="plex">Reject all</);
  assert.match(html, /data-fs-action="push-decide" data-decision="held">Hold all</);
  assert.match(html, /On hold/);
  assert.match(html, /Rejected/);
});

test("the Continue button appears once Review is awaiting approval and opens the Review summary", () => {
  const ctx = { run: reviewRun, preview: { id: "p1", stage: "pull_in", summary: {} }, list: { counts: {}, items: [], servers: [], total: 0 }, filters: { status: "", connectionId: "", open: false }, selected: new Set(), serverLabel, review: { pending: 0, servers: [] }, decisionsRunning: false, pushWritesHtml: reviewView.pushWritesHtml({ run: reviewRun, preview, list, serverLabel }) };
  const html = render.pullInReviewPanelHtml(reviewRun, ctx);
  assert.match(html, /data-fs-action="review-summary" data-stage="push_out">Continue to Push out/);
  assert.match(html, /Server writes/);
  assert.ok(html.indexOf("Server writes") < html.indexOf("Continue to Push out"));
});

test("the Review summary counts only approved writes per server and kind, with held and rejected beside them", () => {
  const html = reviewView.reviewSummaryHtml({ run: reviewRun, all: { items, total: 5 }, serverLabel });
  assert.match(html, /Review summary/);
  assert.match(html, /<b>watched mark<\/b>: 1 approved, 1 on hold, 1 rejected/);
  assert.match(html, /<b>ID write<\/b>: 1 approved/);
  assert.match(html, /<b>unwatch<\/b>: 1 approved/);
  const none = reviewView.reviewSummaryHtml({ run: reviewRun, all: { items: [{ ...items[0], connectionId: "silo" }], total: 1 }, serverLabel });
  assert.match(none, /<b>watched mark<\/b>: 0 approved, 1 on hold/);
  assert.match(html, /Push out writes to all of your media servers/);
  assert.match(html, /data-fs-action="review-back">Back</);
  assert.match(html, /data-fs-action="stage" data-stage="push_out">Push out</);
  assert.doesNotMatch(html, /data-fs-action="(approve|decide|push-decide)/);
});

test("the Summary lists each issue with its fix, and offers Retry failed writes only when one is safe", async () => {
  const issues = await import("../public/modules/full-sync-issues-view.js");
  const data = { counts: { retry: 2, app_side: 1, decide: 1, total: 3 }, issues: [
    { id: "a", type: "t1", fix: "retry", fixLabel: "Retry", message: "Two writes failed", error: "timeout", count: 2, actionIds: [1, 2] },
    { id: "b", type: "t2", fix: "app_side", fixLabel: "Fix in Plex", message: "Plex refused it", count: 1, actionIds: [3] },
    { id: "c", type: "t3", fix: "decide", fixLabel: "Decide on Review", message: "Needs a choice", count: 1, actionIds: [4] },
  ] };
  const html = issues.summaryIssuesHtml(data);
  assert.match(html, /data-fs-action="issue-retry">Retry</);
  assert.match(html, /data-fs-action="issue-decide">Decide on Review</);
  assert.equal((html.match(/>Retry</g) || []).length, 1, "Retry pill does not duplicate Retry button");
  assert.equal((html.match(/>Decide on Review</g) || []).length, 1, "Decide pill does not duplicate button");
  assert.match(html, /Fix in Plex/);
  assert.equal((html.match(/data-fs-action="issue-/g) || []).length, 2);
  assert.match(html, /data-fs-action="retry-failed">Retry failed writes \(2\)/);
  assert.match(html, /class="full-sync-row-actions"/);
  assert.doesNotMatch(issues.summaryIssuesHtml({ ...data, counts: { ...data.counts, retry: 0 } }), /retry-failed/);
  assert.equal(issues.summaryIssuesHtml({ issues: [], counts: {} }), "");

  const appSideOnly = issues.summaryIssuesHtml({
    counts: { retry: 0, app_side: 1, decide: 0, total: 1 },
    issues: [{
      id: "eden-1", type: "write_failed", fix: "app_side", fixLabel: "Fix in Plex",
      title: "Eden", provider: "plex", connectionId: "plex",
      message: "Plex found no matching candidate with the chosen IDs. Fix the match in Plex.",
      error: "no_agreeing_candidate", count: 1, actionIds: [9],
    }],
  }, { serverLabel });
  assert.match(appSideOnly, /Eden \(Plex\)/);
  assert.match(appSideOnly, /Fix the match in Plex\./);
  assert.doesNotMatch(appSideOnly, /no_agreeing_candidate|Retry failed writes|issue-retry/);
  assert.equal((appSideOnly.match(/Fix in Plex/g) || []).length, 1, "Fix in Plex badge is not duplicated");
});

test("Push out shows one progress row per server and no approval controls", () => {
  const run = { id: "run1", stage: "push_out", stageStatus: "running", active: true };
  const pushList = { counts: {}, total: 5, items: [], servers: [{ connectionId: "plex", counts: { succeeded: 3, failed: 1 } }, { connectionId: "emby", counts: { in_flight: 1 } }] };
  const html = pushView.pushProgressHtml({ run, preview, list: pushList, failed: { items: [{ id: 9, title: "Heat", kind: "push_ids", status: "failed", error: "no_agreeing_candidate", connectionId: "plex" }] }, serverLabel });
  assert.equal((html.match(/full-sync-server-row/g) || []).length, 3);
  assert.match(html, /4 of 4 processed/);
  assert.match(html, /1 failed/);
  assert.match(html, /data-status="stopped"/);
  assert.doesNotMatch(html, /data-status="complete"[\s\S]*4 of 4 processed/);
  assert.match(html, /No matching candidate found on server/);
  assert.match(html, /Write the approved IDs to Plex<\/small>/);
  assert.doesNotMatch(html, /to Plex · Plex/);
  const allFailed = pushView.pushProgressHtml({
    run: { ...run, stageStatus: "done" }, preview, serverLabel,
    list: { counts: {}, total: 1, items: [], servers: [{ connectionId: "plex", counts: { failed: 1 } }] },
  });
  assert.match(allFailed, /1 of 1 processed/);
  assert.match(allFailed, /aria-label="Push out progress"[^>]*data-status="error"/);
  assert.match(allFailed, /aria-label="Plex progress"[^>]*data-status="error"/);
  assert.doesNotMatch(allFailed, /1 of 1 written/);
  assert.match(html, /data-fs-action="cancel-run"[^>]*>Cancel the whole run</);
  assert.doesNotMatch(html, /data-fs-action="(approve|decide|push-decide)|data-fs-select/);
  const done = pushView.pushProgressHtml({ run: { ...run, stageStatus: "done" }, preview, list: pushList, serverLabel });
  assert.match(done, /data-stage="summary">Show Summary/);
  assert.doesNotMatch(done, /cancel-run/);
});

test("Pull in and Review are separate steps and Trackers stays hidden", () => {
  assert.equal(render.TRACKERS_ENABLED, false);
  assert.equal(render.WIZARD_STEPS.includes("trackers"), false);
  const html = render.stepIndicatorHtml("review", reviewRun);
  assert.equal((html.match(/class="full-sync-step"/g) || []).length, 6);
  assert.match(html, />Review</);
  assert.doesNotMatch(html, /Pull in and Review/);
});
