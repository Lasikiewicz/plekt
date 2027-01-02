import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-activity-dismissal-");
process.env.API_KEY = "sync-activity-dismissal-test-key-1234567890";

const {
  appendSyncHistory,
  getSyncActivityGroupEvents,
  getSyncActivityGroupsPage,
  getSyncHistoryById,
  saveConnectionLibraryMonitoring,
} = await import("../server/src/utils/configStore.js");
const { insertWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveManualSiloWriteback } = await import("../server/src/utils/siloWriteback.js");
const { activityGroupKeyFor } = await import("../server/src/utils/syncActivityIdentity.js");
const { dismissSyncActivityEntry, handleRetrySyncHistory } = await import("../server/src/routes/sync.js");
const { currentWatchRecordForSyncActivity } = await import("../server/src/routes/syncActivity.js");

test("retries without a record id select the exact non-ASCII film or show", async () => {
  for (const [first,second] of [["Bão","Bảo"],["東京","京都"],["!!!","???"],["けいおん!","けいおん!!"]]) {
    for (const type of ["movie","episode"]) {
      const fields = type === "episode" ? {season:1,episode:1} : {};
      const name = value => type === "episode" ? value+" - S01E01" : value;
      const add = title => insertWatchRecord({title:name(title),media_type:type,...fields,watched_at:"2026-01-01T00:00:00.000Z",source:"plex"},{prefetch:false});
      const a = await add(first);
      const b = await add(second);
      assert.equal(currentWatchRecordForSyncActivity({mediaType:type,title:name(first)})?.id,a.id);
      assert.equal(currentWatchRecordForSyncActivity({mediaType:type,title:name(second)})?.id,b.id);
    }
  }
});

test("legacy movie retries keep punctuation-insensitive matching and action preference", async () => {
  const add = (title, action, date) => insertWatchRecord({
    title, media_type: "movie", sync_action: action, watched_at: date, source: "plex",
  });
  const watched = await add("… A.B.C.", "watched", "2026-01-01T00:00:00.000Z");
  await add("É A.B.C.", "watched", "2026-01-03T00:00:00.000Z");
  const unwatched = await add("A B-C", "unwatched", "2026-01-02T00:00:00.000Z");
  const entry = { mediaType: "movie", title: "ABC" };
  assert.equal(currentWatchRecordForSyncActivity({ ...entry, action: "watched" })?.id, watched.id);
  assert.equal(currentWatchRecordForSyncActivity({ ...entry, action: "unwatched" })?.id, unwatched.id);
});

function request(body) {
  return {
    method: "POST",
    body,
    get(name) {
      return String(name).toLowerCase() === "x-api-key" ? process.env.API_KEY : "";
    },
  };
}

function responseCapture() {
  const capture = { status: null, body: null };
  const response = {
    status(status) { capture.status = status; return response; },
    set() { return response; },
    send(body) { capture.body = JSON.parse(body); return response; },
  };
  return { capture, response };
}

test("retrySyncActivityEntry (via handleRetrySyncHistory) retries a library_force_sync Silo failure using currentWatchRecordForSyncActivity", async (t) => {
  const siloDev = getOrCreateAuthDevice("silo", { deviceName: "Silo Retry Test" });
  const silo = saveMediaConnection({
    provider: "silo",
    baseUrl: "http://192.0.2.50:8080",
    serverId: "silo-retry-server",
    serverName: "Silo Retry Test",
    authDeviceId: siloDev.id,
    accountId: "silo-acc",
    remoteUserId: "silo-profile",
    remoteUsername: "owner",
    authKind: "silo_api_key",
    credential: "silo-key",
    isPrimary: true,
  });
  saveManualSiloWriteback({ connectionId: silo.id, baseUrl: "http://192.0.2.50:8080" }, {
    webhookUrl: "http://192.0.2.50:8080/api/v2/webhook-sync/webhooks/test-hook",
    externalUserId: "plekt:silo",
  });
  saveConnectionLibraryMonitoring(silo.id, {
    serverId: "silo-retry-server",
    serverName: "Silo Retry Test",
    selectedIds: ["movies-1"],
  });

  await insertWatchRecord({
    title: "Silo Retry Film",
    type: "movie",
    source: "manual",
    ids: { tmdb: "9001" },
    watched_at: "2026-12-01T12:00:00.000Z",
  }, { id: "silo-retry-watch-1", prefetch: false });

  await appendSyncHistory({
    mediaType: "movie",
    title: "Silo Retry Film",
    source: "manual",
    status: "error",
    details: "Settings Force Sync: Silo failed (HTTP 503)",
    action: "watched",
    targetStates: [
      { target: "silo", provider: "silo", connectionId: silo.id, status: "error", detail: "HTTP 503" },
      { target: "silo", provider: "silo", connectionId: "other-account", status: "success", detail: "Already confirmed" },
    ],
    rawPayloadDebug: { event: "library_force_sync", phase: "completed", mode: "push" },
  });

  const retryGroup = await getSyncActivityGroupsPage({ search: "Silo Retry Film" });
  const entry = retryGroup.groups[0]?.latest;
  assert.ok(entry?.id);

  const originalFetch = globalThis.fetch;
  let webhookPosts = 0;
  const requestedPaths = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    requestedPaths.push(`${init.method || "GET"} ${parsed.pathname}${parsed.search}`);
    if (parsed.pathname === "/api/v2/user/libraries") {
      return Response.json({ items: [{ id: "movies-1", type: "movie" }] });
    }
    if (parsed.pathname === "/api/v2/catalog") {
      return Response.json({
        items: [{ content_id: "silo-movie-9001", type: "movie", title: "Silo Retry Film", tmdb_id: "9001", library_id: "movies-1" }],
      });
    }
    if (parsed.pathname === "/api/v2/catalog/items/silo-movie-9001") {
      return Response.json({ content_id: "silo-movie-9001", type: "movie", title: "Silo Retry Film", user_state: { played: webhookPosts > 0 } });
    }
    if (parsed.pathname === "/api/v2/progress") {
      return Response.json({ items: [] });
    }
    if (parsed.pathname === "/api/v2/webhook-sync/webhooks/test-hook" && init.method === "POST") {
      webhookPosts += 1;
      return Response.json({ ok: true });
    }
    if (parsed.pathname === "/api/v2/profile/export") {
      return Response.json({
        format: "silo-profile-export",
        version: 2,
        data: { watch_history: { history: webhookPosts > 0 ? [{ item: "silo-movie-9001", watched_at: "2026-12-01T12:00:00.000Z", completed: true }] : [] } },
      });
    }
    return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
  };

  const { capture, response } = responseCapture();
  await handleRetrySyncHistory(request({ id: entry.id }), response);
  assert.equal(capture.status, 200);
  assert.equal(capture.body.ok, true);
  const stored = await getSyncHistoryById(entry.id);
  assert.equal(stored.targetStates[1].detail, "Already confirmed");
  assert.equal(stored.targetStates[1].connectionId, "other-account");
  assert.equal(capture.body.status, "success", JSON.stringify({ body: capture.body, requestedPaths }));
  assert.equal(webhookPosts, 1);
  const updated = await getSyncHistoryById(entry.id);
  assert.equal(updated.status, "success");
  assert.equal(updated.targetStates[0].status, "success");
});

test("dismissing a Silo/server target failure clears issue counts while keeping audit history and non-failed targets", async () => {
  await appendSyncHistory({
    mediaType: "movie",
    title: "Dismissible Silo Failure",
    source: "plex",
    status: "partial",
    details: "Synced to Plex; failed Silo",
    action: "watched",
    targetStates: [
      { target: "plex", status: "success", detail: "200 OK" },
      { target: "silo", status: "error", detail: "Silo HTTP 503" },
    ],
    rawPayloadDebug: { ids: { tmdb: "9002" } },
  });

  const beforeSummary = await getSyncActivityGroupsPage({ search: "Dismissible Silo Failure" });
  assert.equal(beforeSummary.currentIssueCount, 1);
  assert.equal(beforeSummary.groups[0].problemCount, 1);

  const entryId = beforeSummary.groups[0].latest.id;
  const dismissed = await dismissSyncActivityEntry(entryId);
  assert.equal(dismissed.status, "partial");
  assert.equal(dismissed.dismissedTarget, "silo");
  assert.equal(dismissed.details, "Issue dismissed by user.");

  const stored = await getSyncHistoryById(entryId);
  assert.equal(stored.status, "partial");
  assert.deepEqual(stored.targetStates, [
    { target: "plex", status: "success", detail: "200 OK" },
    { target: "silo", status: "skipped", detail: "Dismissed by user" },
  ]);
  assert.equal(stored.rawPayloadDebug.retryHistory.at(-1).previousStatus, "partial");
  assert.equal(stored.rawPayloadDebug.dismissalHistory.at(-1).target, "silo");
  assert.equal(stored.rawPayloadDebug.dismissalHistory.at(-1).reason, "user_dismissed");

  const afterSummary = await getSyncActivityGroupsPage({ search: "Dismissible Silo Failure" });
  assert.equal(afterSummary.currentIssueCount, 0);
  assert.equal(afterSummary.currentIssueGroupCount, 0);
  assert.equal(afterSummary.groups[0].problemCount, 0);
});

test("dismissing a pre-dispatch mapping error with empty targetStates clears issue counts and sets status skipped", async () => {
  await appendSyncHistory({
    mediaType: "episode",
    title: "Mapping Warning Show - S01E03",
    source: "plex",
    status: "error",
    details: "DVD order mapping warning: could not find episode mapping",
    action: "mapping",
    targetStates: [],
    rawPayloadDebug: { showTitle: "Mapping Warning Show", season: 1, episode: 3 },
  });

  const beforeSummary = await getSyncActivityGroupsPage({ search: "Mapping Warning Show" });
  assert.equal(beforeSummary.currentIssueCount, 1);
  assert.equal(beforeSummary.groups[0].problemCount, 1);

  const entryId = beforeSummary.groups[0].latest.id;
  const dismissed = await dismissSyncActivityEntry(entryId);
  assert.equal(dismissed.status, "skipped");
  assert.equal(dismissed.dismissedTarget, "issue");

  const stored = await getSyncHistoryById(entryId);
  assert.equal(stored.status, "skipped");
  assert.equal(stored.action, "mapping");
  assert.deepEqual(stored.targetStates, []);
  assert.equal(stored.rawPayloadDebug.retryHistory.at(-1).previousStatus, "error");
  assert.equal(stored.rawPayloadDebug.dismissalHistory.at(-1).reason, "user_dismissed");

  const afterSummary = await getSyncActivityGroupsPage({ search: "Mapping Warning Show" });
  assert.equal(afterSummary.currentIssueCount, 0);
  assert.equal(afterSummary.groups[0].problemCount, 0);
});

test("non-problem, superseded, and queued entries still reject with 409 on dismiss", async () => {
  await assert.rejects(
    dismissSyncActivityEntry("queued:99"),
    (error) => error.status === 409,
  );

  await appendSyncHistory({
    mediaType: "movie",
    title: "Clean Success Movie",
    source: "plex",
    status: "success",
    details: "Synced to Plex",
    action: "watched",
    targetStates: [{ target: "plex", status: "success", detail: "200 OK" }],
    rawPayloadDebug: { ids: { tmdb: "9003" } },
  });
  const successGroup = await getSyncActivityGroupsPage({ search: "Clean Success Movie" });
  await assert.rejects(
    dismissSyncActivityEntry(successGroup.groups[0].latest.id),
    (error) => error.status === 409,
  );

  await appendSyncHistory({
    mediaType: "movie",
    title: "Already Skipped Movie",
    source: "plex",
    status: "skipped",
    details: "Skipped",
    action: "watched",
    targetStates: [{ target: "plex", status: "skipped", detail: "No matching item found" }],
    rawPayloadDebug: { ids: { tmdb: "9004" } },
  });
  const skippedGroup = await getSyncActivityGroupsPage({ search: "Already Skipped Movie" });
  await assert.rejects(
    dismissSyncActivityEntry(skippedGroup.groups[0].latest.id),
    (error) => error.status === 409,
  );

  const itemDebug = { ids: { tmdb: "9005" } };
  await appendSyncHistory({
    mediaType: "movie",
    title: "Superseded Movie",
    source: "plex",
    status: "error",
    details: "Old failure",
    action: "watched",
    targetStates: [{ target: "silo", status: "error", detail: "Timeout" }],
    rawPayloadDebug: itemDebug,
  });
  const firstEvents = await getSyncActivityGroupEvents({
    groupKey: activityGroupKeyFor({ mediaType: "movie", title: "Superseded Movie", rawPayloadDebug: itemDebug }),
    limit: 10,
  });
  const olderId = firstEvents.events[0].id;
  await appendSyncHistory({
    mediaType: "movie",
    title: "Superseded Movie",
    source: "plex",
    status: "error",
    details: "Newer failure",
    action: "watched",
    targetStates: [{ target: "silo", status: "error", detail: "Timeout" }],
    rawPayloadDebug: itemDebug,
  });
  await assert.rejects(
    dismissSyncActivityEntry(olderId),
    (error) => error.status === 409,
  );
});

test("a stale retry selection cannot expand to other failures or replay a progress event as watched", async () => {
  const { runRetryAllSyncActivityJob } = await import("../server/src/routes/sync.js");
  for (const action of ["progress", "watched"]) {
    await appendSyncHistory({
      title: "Scoped " + action, mediaType: "movie", source: "manual", action, status: "error",
      targetStates: [{ target: "emby", status: "error", detail: "offline" }],
    });
  }
  const page = await getSyncActivityGroupsPage({ search: "Scoped progress" });
  assert.equal(page.retryableCount, 0);
  const selectedIds = [page.groups[0].latest.id, "no-longer-current"];
  const result = await runRetryAllSyncActivityJob(() => {}, { selectedIds });
  assert.equal(result.total, 0);
  const watched = await getSyncActivityGroupsPage({ search: "Scoped watched" });
  assert.equal(watched.retryableCount, 1);
  const cancelled = await runRetryAllSyncActivityJob(() => {}, {
    selectedIds: [watched.groups[0].latest.id], isCancelled: async () => true,
  });
  assert.equal(cancelled.total, 1);
  assert.equal(cancelled.processed, 0);
});

test("the authenticated inbox is independent of history search and reads active retry state", async () => {
  const { handleSyncActivity } = await import("../server/src/routes/sync.js");
  const { updateWatchTelemetry, updateWatchSyncRetry } = await import("../server/src/utils/dataRepo.js");
  const id = "scheduled-work-watch";
  await insertWatchRecord({ title: "Scheduled update", type: "movie", source: "manual",
    ids: { tmdb: "9095" }, watched_at: "2026-12-01T12:00:00.000Z" }, { id, prefetch: false });
  const due = Date.now() + 60000;
  await updateWatchSyncRetry(id, 1, due);
  await appendSyncHistory({ title: "Scheduled update", mediaType: "movie", source: "manual",
    status: "error", action: "watched", targetStates: [{ target: "plex", status: "error" }],
    rawPayloadDebug: { watchRecordId: id, ids: { tmdb: "9095" } } });
  for (const exhausted of [false, true]) {
    await updateWatchTelemetry(id, { text: "Retry scheduled", json: JSON.stringify({ retry: { count: 1, exhausted } }) });
    const { response, capture } = responseCapture();
    await handleSyncActivity({ ...request({}), method: "GET", query: { search: "unrelated query", work: "1" } }, response);
    assert.equal(capture.status, 200);
    assert.deepEqual(capture.body.groups, []);
    const item = capture.body.work.find(row => row.title === "Scheduled update");
    assert.equal(item.retryAt, exhausted ? undefined : due);
  }
});
