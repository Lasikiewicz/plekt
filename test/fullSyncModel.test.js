import test from "node:test";
import assert from "node:assert/strict";

const { buildScopeDraft, effectiveRun, isStageRunning, latestRunScope, scopePayloadFrom, setScopeServerChecked } = await import("../public/modules/full-sync-model.js");

const connections = [
  { connectionId: "plex", legacy: false, libraryIds: ["1", "2"] },
  { connectionId: "emby", legacy: false, libraryIds: ["a", "b"] },
  { connectionId: "legacy:x", legacy: true, libraryIds: ["9"] },
];

test("the very first run starts with every usable server, library and tracker ticked", () => {
  const draft = buildScopeDraft(connections, latestRunScope([]));
  assert.deepEqual(scopePayloadFrom(draft, connections), {
    servers: [{ connectionId: "plex", libraryIds: ["1", "2"] }, { connectionId: "emby", libraryIds: ["a", "b"] }],
    trackers: { trakt: true, simkl: true },
  });
});

test("a new run starts from the latest run's scope; removed servers and libraries are ignored", () => {
  const runs = [
    { id: "newest-discarded-no-scope", scope: {} },
    { id: "latest", scope: { servers: [{ connectionId: "emby", libraryIds: ["b", "gone"] }, { connectionId: "removed", libraryIds: ["1"] }], trackers: { trakt: false, simkl: true } } },
    { id: "older", scope: { servers: [{ connectionId: "plex", libraryIds: ["1"] }], trackers: { trakt: true, simkl: true } } },
  ];
  const draft = buildScopeDraft(connections, latestRunScope(runs));
  assert.deepEqual(scopePayloadFrom(draft, connections), { servers: [{ connectionId: "emby", libraryIds: ["b"] }], trackers: { trakt: false, simkl: true } });
  assert.equal(draft.servers.plex.checked, false, "a server outside the previous scope starts unticked");
  assert.equal(draft.servers.removed, undefined);
});

test("unticking a server drops its libraries from the submitted scope; ticking it again restores them", () => {
  const draft = buildScopeDraft(connections, null);
  setScopeServerChecked(draft, "plex", false, ["1", "2"]);
  assert.deepEqual(scopePayloadFrom(draft, connections).servers.map((server) => server.connectionId), ["emby"]);
  setScopeServerChecked(draft, "plex", true, ["1", "2"]);
  assert.deepEqual(scopePayloadFrom(draft, connections).servers[0], { connectionId: "plex", libraryIds: ["1", "2"] });
  // A server ticked with no library chosen gets all its libraries.
  const fresh = buildScopeDraft(connections, { servers: [{ connectionId: "emby", libraryIds: ["a"] }], trackers: {} });
  setScopeServerChecked(fresh, "plex", true, ["1", "2"]);
  assert.deepEqual([...fresh.servers.plex.libraries], ["1", "2"]);
});

test("a run marked running whose stage job already ended is not shown as running", () => {
  const run = { active: true, stage: "push_out", stageStatus: "running", updatedAt: 100 };
  assert.equal(isStageRunning(effectiveRun({ ...run, job: { status: "running" } })), true);
  assert.equal(isStageRunning(effectiveRun(run)), true, "no job info: the run state decides");
  assert.equal(effectiveRun({ ...run, job: { status: "failed", finishedAt: 200 } }).stageStatus, "failed");
  assert.equal(effectiveRun({ ...run, job: { status: "cancelled", finishedAt: 200 } }).stageStatus, "idle");
  assert.equal(effectiveRun({ ...run, job: { status: "succeeded", finishedAt: 200 } }).stageStatus, "idle");
  // The run moved after the old job ended: a new job is being queued, so the run is trusted.
  assert.equal(effectiveRun({ ...run, updatedAt: 300, job: { status: "succeeded", finishedAt: 200 } }).stageStatus, "running");
  assert.equal(effectiveRun({ ...run, stageStatus: "done", job: { status: "succeeded", finishedAt: 200 } }).stageStatus, "done");
});

const { fullSyncIndicatorState, cancelledRunToDiscard } = await import("../public/modules/full-sync-model.js");

test("the indicator names what is waiting: approval only with items to approve, else Review", () => {
  const run = (stage, stageStatus, extra = {}) => ({ active: true, stage, stageStatus, actions: {}, pendingReviews: 0, ...extra });
  assert.equal(fullSyncIndicatorState(run("pull_in", "awaiting_approval", { actions: { pull_in: { pending: 3 } }, pendingReviews: 19 })).text, "Full Sync - Pull in needs approval");
  assert.equal(fullSyncIndicatorState(run("pull_in", "awaiting_approval", { actions: { pull_in: { held: 1, succeeded: 2 } } })).text, "Full Sync - Pull in needs approval");
  const autoOnly = fullSyncIndicatorState(run("pull_in", "awaiting_approval", { actions: {}, pendingReviews: 19 }));
  assert.equal(autoOnly.text, "Full Sync - Review needs your decision");
  assert.equal(autoOnly.attention, true);
  assert.equal(fullSyncIndicatorState(run("pull_in", "awaiting_approval")).text, "Full Sync - Pull in ready to continue");
  assert.equal(fullSyncIndicatorState(run("review", "done", { pendingReviews: 4 })).text, "Full Sync - Review needs your decision");
  assert.equal(fullSyncIndicatorState(run("review", "done")).text, "Full Sync - Review complete");
  assert.equal(fullSyncIndicatorState(run("review", "idle")).text, "Full Sync - Waiting at Review");
  assert.equal(fullSyncIndicatorState(run("review", "awaiting_approval", { actions: { push_out: { held: 2 } } })).text, "Full Sync - Review needs approval");
  assert.equal(fullSyncIndicatorState(run("push_out", "awaiting_approval", { actions: { push_out: { pending: 37 } }, pendingReviews: 19 })).text, "Full Sync - Push out needs approval");
  assert.equal(fullSyncIndicatorState(run("trackers", "awaiting_approval", { actions: { trackers: { not_applied: 5 } } })).text, "Full Sync - Trackers ready to continue");
  assert.deepEqual(fullSyncIndicatorState(run("scan", "running")), { text: "Full Sync - Scan running", attention: false, active: true });
  assert.equal(fullSyncIndicatorState(run("push_out", "failed")).error, true);
  assert.equal(fullSyncIndicatorState(null), null);
});

test("only a cancelled newest run that is not the one shown can be discarded from the Last completed view", () => {
  const completed = { id: "done", stage: "completed", active: false };
  const cancelled = { id: "c1", stage: "cancelled", active: false, createdAt: 5 };
  assert.equal(cancelledRunToDiscard([cancelled, completed], completed), cancelled);
  assert.equal(cancelledRunToDiscard([completed, cancelled], completed), null, "only the newest run");
  assert.equal(cancelledRunToDiscard([{ ...cancelled, stage: "discarded" }, completed], completed), null);
  assert.equal(cancelledRunToDiscard([cancelled], cancelled), null, "never the run being shown");
  assert.equal(cancelledRunToDiscard([], completed), null);
});

const { groupItemsByShow, couldntMatchInfo, pushDecisionBody, shouldKeepStagePolling, mergeLockedInItems } = await import("../public/modules/full-sync-model.js");

test("couldn't match falls back to items for older previews and hides the truncation line", () => {
  assert.deepEqual(couldntMatchInfo(242, { unresolvedCount: 242 }, null), { unit: "items", detailsKept: false, truncated: false });
  assert.equal(couldntMatchInfo(1, { unresolvedCount: 1 }).unit, "item");
  assert.equal(couldntMatchInfo(3, { unresolvedTitleCount: 3, unresolvedTitlesStored: 0 }).detailsKept, false);
  assert.deepEqual(couldntMatchInfo(1500, { unresolvedTitleCount: 1500, unresolvedTitlesStored: 1000 }, 1000), { unit: "titles", detailsKept: true, truncated: true });
  assert.equal(couldntMatchInfo(5, { unresolvedTitleCount: 5, unresolvedTitlesStored: 5 }, 5).truncated, false);
  assert.equal(couldntMatchInfo(5, { unresolvedTitleCount: 5, unresolvedTitlesStored: 5 }, 0).truncated, false, "never say first 0 titles");
});

test("pushDecisionBody, shouldKeepStagePolling and mergeLockedInItems handle Step 1 wizard state rules", () => {
  assert.deepEqual(pushDecisionBody("pv1", "approved", { all: true }), { previewId: "pv1", decision: "approved", all: true });
  assert.deepEqual(pushDecisionBody("pv1", "held", { connection: "plex", all: true }), { previewId: "pv1", decision: "held", connectionIds: ["plex"] });
  assert.deepEqual(pushDecisionBody("pv1", "rejected", {}), { previewId: "pv1", decision: "rejected" });

  const now = 100000;
  assert.equal(shouldKeepStagePolling({ active: true, stageStatus: "awaiting_approval" }, { queuedJob: { id: "j1", at: now - 1000 }, now }), true);
  assert.equal(shouldKeepStagePolling({ active: true, stageStatus: "awaiting_approval", job: { id: "j1", status: "completed" } }, { queuedJob: { id: "j1", at: now - 1000 }, now }), false);
  assert.equal(shouldKeepStagePolling({ active: true, stageStatus: "awaiting_approval" }, { queuedJob: { id: "j1", at: now - 20000 }, now }), false);

  const merged = mergeLockedInItems(
    [{ id: 1, title: "Eden", lockedIn: true, matchedTo: "Eden (2024)" }],
    [{ id: 1, title: "Eden", lockedIn: true }, { id: 2, title: "Other", lockedIn: true }, { id: 3, title: "Import", lockedIn: false }],
  );
  assert.deepEqual(merged.map((item) => item.id), [1, 2]);
});

test("episodes of one show on one server group on one line, movies stay single", () => {
  const eps = Array.from({ length: 12 }, (_, i) => ({ title: `Futurama - S01E${String(i + 1).padStart(2, "0")}`, connectionId: "silo" }));
  const grouped = groupItemsByShow([{ title: "Some Movie", connectionId: "silo" }, ...eps, { title: "Lone Show - S02E01", connectionId: "silo" }]);
  assert.equal(grouped.length, 3);
  assert.deepEqual([grouped[0].type, grouped[1].type, grouped[1].show, grouped[1].count, grouped[2].type], ["item", "show", "Futurama", 12, "item"]);
});
