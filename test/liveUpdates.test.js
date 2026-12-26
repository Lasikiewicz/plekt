import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plembfin-live-updates-");

const { db, getDataVersion, getProgressVersion, bumpDataVersion, getUpNextVersion, bumpUpNextVersion } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { BACKGROUND_SYNC_PROGRESS_STALE_MS, SYNC_OPERATION_FORCE, claimSyncOperation, loadRuntimeState, releaseSyncOperation, setRuntimeState } = await import("../server/src/utils/configStore.js");
const { getOnboardingState, saveOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { enqueueManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");
const { appendBackgroundJobLog, enqueueBackgroundJob } = await import("../server/src/utils/backgroundJobs.js");
const { appendMediaForceSyncActivity, createMediaForceSyncActivity, finishMediaForceSyncActivity } = await import("../server/src/utils/mediaForceSyncActivity.js");
const { handleLiveUpdates } = await import("../server/src/routes/liveUpdates.js");
const { startLiveUpdates, stopLiveUpdates } = await import("../public/modules/live-updates.js");

function createMockReqRes({ method = "GET", headers = {}, cookies = {} } = {}) {
  const req = new http.IncomingMessage(null);
  req.method = method;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.cookies = cookies;
  req.get = (name) => req.headers[name.toLowerCase()] || "";

  let statusCode = 200;
  const responseHeaders = {};
  const chunks = [];
  const waiters = [];
  let isEnded = false;

  const getOutput = () => chunks.join("");
  const parseEvents = () => getOutput()
    .split("\n\n")
    .map((block) => block.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim())
    .filter(Boolean)
    .map((data) => JSON.parse(data));
  const notifyWaiters = () => {
    const out = getOutput();
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(out)) {
        const [w] = waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(out);
      }
    }
  };
  const waitFor = (predicate, timeoutMs = 4000) => {
    const current = getOutput();
    if (predicate(current)) return Promise.resolve(current);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE output; got:\n${getOutput()}`));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };

  const res = {
    statusCode: 200,
    status(code) {
      statusCode = code;
      this.statusCode = code;
      return this;
    },
    set(hdrs, val) {
      if (typeof hdrs === "string") {
        responseHeaders[hdrs] = val;
      } else if (hdrs && typeof hdrs === "object") {
        Object.assign(responseHeaders, hdrs);
      }
      return this;
    },
    setHeader(name, value) {
      responseHeaders[name] = value;
      return this;
    },
    getHeader(name) {
      return responseHeaders[name];
    },
    flushHeaders() {},
    send(body) {
      if (body) chunks.push(typeof body === "string" ? body : JSON.stringify(body));
      isEnded = true;
      res.writableEnded = true;
      return this;
    },
    json(body) {
      return this.send(body);
    },
    write(chunk) {
      chunks.push(chunk);
      notifyWaiters();
      return true;
    },
    end(chunk) {
      if (chunk) chunks.push(chunk);
      isEnded = true;
      res.writableEnded = true;
      notifyWaiters();
      return this;
    },
    writableEnded: false,
    destroyed: false,
    _listeners: {},
    once(event, listener) {
      this._listeners[event] = listener;
    },
    on(event, listener) {
      this._listeners[event] = listener;
    },
    close() {
      this.writableEnded = true;
      this.destroyed = true;
      if (this._listeners["close"]) this._listeners["close"]();
      if (req._listeners?.["close"]) req._listeners["close"]();
    },
  };

  req._listeners = {};
  req.once = (event, listener) => { req._listeners[event] = listener; };
  req.on = (event, listener) => { req._listeners[event] = listener; };

  return { req, res, getOutput, parseEvents, waitFor, getStatusCode: () => statusCode, getHeaders: () => responseHeaders };
}

async function waitUntil(predicate, timeoutMs = 4000, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

test("liveUpdates rejects unauthorized requests", async () => {
  const { req, res, getStatusCode } = createMockReqRes({
    headers: {},
  });

  await handleLiveUpdates(req, res);
  assert.equal(getStatusCode(), 401);
});

test("liveUpdates rejects non-GET methods", async () => {
  const { req, res, getStatusCode } = createMockReqRes({
    method: "POST",
    headers: { "x-api-key": AUTH.apiKey },
  });

  await handleLiveUpdates(req, res);
  assert.equal(getStatusCode(), 405);
});

test("liveUpdates establishes SSE stream and sends ready event", async () => {
  // The stream's version is deliberately broader than the derived-cache
  // generation: resume-position writes no longer invalidate any cache but an
  // open page still has to see them, so both generations are summed.
  const initialVersion = getDataVersion() + getProgressVersion();
  const { req, res, getOutput, getHeaders, getStatusCode } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  await handleLiveUpdates(req, res);

  assert.equal(getStatusCode(), 200);
  assert.equal(getHeaders()["Content-Type"], "text/event-stream; charset=utf-8");
  assert.equal(getHeaders()["Cache-Control"], "no-cache, no-transform");
  assert.equal(getHeaders()["Connection"], "keep-alive");

  const output = getOutput();
  assert.ok(output.includes(`"type":"ready"`));
  assert.ok(output.includes(`"version":${initialVersion}`));
  assert.ok(output.includes('"syncTotal":0'));
  assert.ok(output.includes('"syncCompleted":0'));
  assert.ok(output.includes('"upNextVersion":' + getUpNextVersion()));

  res.close();
});

test("liveUpdates shares one poll across connections and stops it after the last close", async (t) => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const polling = new Set();
  t.mock.method(globalThis, "setInterval", (callback, delay, ...args) => {
    const timer = realSetInterval(callback, delay, ...args);
    if (delay === 250) polling.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer) => {
    polling.delete(timer);
    return realClearInterval(timer);
  });
  const connect = () => createMockReqRes({ method: "GET", headers: { "x-api-key": AUTH.apiKey } });
  const first = connect();
  const second = connect();
  t.after(() => { first.res.close(); second.res.close(); });
  await Promise.all([handleLiveUpdates(first.req, first.res), handleLiveUpdates(second.req, second.res)]);
  assert.equal(polling.size, 1);
  assert.equal(first.getOutput(), second.getOutput());
  first.res.close();
  assert.equal(polling.size, 1);
  bumpDataVersion();
  await second.waitFor((out) => out.includes('"type":"history-version"'));
  assert.doesNotMatch(first.getOutput(), /"type":"history-version"/);
  assert.match(second.getOutput(), /"type":"history-version"/);
  second.res.close();
  assert.equal(polling.size, 0);
});

test("liveUpdates says when a restore or wipe changed everything, and not for one play", async () => {
  const { withoutHistoryRowTriggers } = await import("../server/src/utils/bulkHistoryWrite.js");
  const { req, res, parseEvents, waitFor } = createMockReqRes({ method: "GET", headers: { "x-api-key": AUTH.apiKey } });
  const flags = () => parseEvents().filter((event) => event.type === "history-version").map((event) => event.everything);
  try {
    await handleLiveUpdates(req, res);
    db.prepare("INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, media_key, sync_action, created_at, updated_at) VALUES ('sse-one', 'One', 'one', 'movie', '2026-09-06T12:00:00.000Z', 'test', 'movie:1', 'watched', 1, 1)").run();
    await waitFor(() => flags().length >= 1);
    assert.deepEqual(flags(), [false]);
    db.transaction(() => withoutHistoryRowTriggers(db, () => db.prepare("DELETE FROM watch_history").run())).immediate();
    await waitFor(() => flags().includes(true));
    assert.ok(flags().includes(true));
  } finally {
    res.close();
  }
});

test("liveUpdates includes the changed media item in history version events", async () => {
  const { req, res, parseEvents, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  const id = "live-sse-watch-row";
  const mediaKey = "episode:2:1:tvdb:404604";
  try {
    await handleLiveUpdates(req, res);
    db.prepare(`
      INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, season, episode, media_key, show_title, sync_action, created_at, updated_at)
      VALUES (?, ?, ?, 'episode', ?, 'test', 2, 1, ?, 'Ted', 'watched', ?, ?)
    `).run(id, "Ted - S02E01", "ted - s02e01", "2026-09-06T12:00:00.000Z", mediaKey, Date.now(), Date.now());

    await waitFor(() => parseEvents().some((event) => event.type === "history-version" && event.changes?.some((change) => change.mediaKey === mediaKey)));
    const events = parseEvents();
    const historyEvent = events.find((event) => event.type === "history-version" && event.changes?.some((change) => change.mediaKey === mediaKey));
    assert.ok(historyEvent);
    assert.deepEqual(historyEvent.changes.find((change) => change.mediaKey === mediaKey), {
      changeId: historyEvent.changes.find((change) => change.mediaKey === mediaKey).changeId,
      sourceTable: "watch_history",
      changeKind: "upsert",
      mediaKey,
      recordId: id,
      mediaType: "episode",
      title: "Ted - S02E01",
      showTitle: "Ted",
      season: 2,
      episode: 1,
      createdAt: historyEvent.changes.find((change) => change.mediaKey === mediaKey).createdAt,
    });
  } finally {
    res.close();
    db.prepare("DELETE FROM watch_history WHERE id = ?").run(id);
  }
});

test("liveUpdates includes manual watch review changes without coalescing watch history", async () => {
  const { req, res, parseEvents, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  let reviewId = "";
  try {
    await handleLiveUpdates(req, res);
    const queued = enqueueManualWatchReview({
      title: "Ted - S02E02",
      type: "episode",
      source: "plex",
      ids: { tvdb: "404604" },
      season: 2,
      episode: 2,
      showTitle: "Ted",
      episodeTitle: "The New Episode",
      itemId: "review-live-episode",
    }, {
      releaseDate: "2026-09-07",
      sourceFingerprint: "live-review-test",
    });
    reviewId = queued.review.id;

    await waitFor(() => parseEvents().some((event) => event.type === "history-version" && event.changes?.some(
      (change) => change.sourceTable === "manual_watch_reviews" && change.recordId === reviewId,
    )));
    const events = parseEvents();
    const historyEvent = events.find((event) => event.type === "history-version" && event.changes?.some(
      (change) => change.sourceTable === "manual_watch_reviews" && change.recordId === reviewId,
    ));
    assert.ok(historyEvent);
    const reviewChange = historyEvent.changes.find((change) => change.sourceTable === "manual_watch_reviews" && change.recordId === reviewId);
    assert.equal(reviewChange.mediaKey, "");
    assert.equal(reviewChange.changeKind, "upsert");
    assert.equal(reviewChange.title, "Ted - S02E02");
  } finally {
    res.close();
    if (reviewId) db.prepare("DELETE FROM manual_watch_reviews WHERE id = ?").run(reviewId);
    if (reviewId) db.prepare("DELETE FROM live_change_events WHERE source_table = 'manual_watch_reviews' AND record_id = ?").run(reviewId);
  }
});

test("liveUpdates broadcasts history version changes", async () => {
  const { req, res, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    const newVersion = bumpDataVersion();
    const output = await waitFor((out) => out.includes(`"type":"history-version"`));
    assert.ok(output.includes(`"type":"history-version"`));
    assert.ok(output.includes(`"version":${newVersion + getProgressVersion()}`));
  } finally {
    res.close();
  }
});

test("liveUpdates broadcasts Up Next cache version changes", async () => {
  const { req, res, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    const newVersion = bumpUpNextVersion();
    const output = await waitFor((out) => out.includes('"type":"up-next-version"'));
    assert.ok(output.includes('"type":"up-next-version"'));
    assert.ok(output.includes('"upNextVersion":' + newVersion));
  } finally {
    res.close();
  }
});

test("liveUpdates broadcasts background sync progress", async () => {
  const { req, res, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    await setRuntimeState({ backgroundSyncProgressOwners: null, backgroundSyncProgress: { total: 50, completed: 25, updatedAt: Date.now() } });
    const output = await waitFor((out) => out.includes(`"type":"sync-progress"`) && out.includes(`"completed":25`));
    assert.ok(output.includes(`"type":"sync-progress"`));
    assert.ok(output.includes(`"total":50`));
    assert.ok(output.includes(`"completed":25`));
  } finally {
    res.close();
  }
});

test("liveUpdates broadcasts retry-all background job progress", async () => {
  const job = enqueueBackgroundJob("retry_all_sync_activity", {}, Date.now());
  const { req, res, getOutput, parseEvents, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    assert.ok(getOutput().includes('"syncActive":true'));
    assert.ok(getOutput().includes('"syncLabel":"Retrying failed sync items"'));

    appendBackgroundJobLog(job.id, "Found 2 failed items to retry.");
    appendBackgroundJobLog(job.id, "[1/2] Reacher - S04E03: success [activityId=retry-sse-1]");
    await waitFor(() => parseEvents().some((event) => event.type === "sync-progress"
      && event.syncLabel === "Retrying failed sync items"
      && event.syncTotal === 2
      && event.syncCompleted === 1));
    assert.ok(parseEvents().some((event) => event.type === "sync-progress"
      && event.syncLabel === "Retrying failed sync items"
      && event.syncTotal === 2
      && event.syncCompleted === 1));
  } finally {
    res.close();
    db.prepare("DELETE FROM background_job_logs WHERE job_id = ?").run(job.id);
    db.prepare("DELETE FROM background_jobs WHERE id = ?").run(job.id);
  }
});

test("liveUpdates reports an active onboarding import even without dispatch counts", async () => {
  const originalOnboarding = getOnboardingState();
  await setRuntimeState({
    backgroundSyncProgressOwners: {},
    backgroundSyncProgress: { total: 0, completed: 0, updatedAt: Date.now() },
  });
  saveOnboardingState({
    backgroundImports: {
      servers: { emby: { enabled: true, status: "importing", itemCount: 3 } },
      trackers: originalOnboarding.backgroundImports.trackers,
    },
  });

  const { req, res, getOutput, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    const initialOutput = getOutput();
    assert.ok(initialOutput.includes('"syncActive":true'));
    assert.ok(initialOutput.includes('"syncLabel":"Importing"'));

    saveOnboardingState({
      backgroundImports: {
        servers: { emby: { enabled: true, status: "complete", itemCount: 3 } },
        trackers: originalOnboarding.backgroundImports.trackers,
      },
    });
    const output = await waitFor((out) => out.includes('"type":"sync-progress"') && out.includes('"active":false'));
    assert.ok(output.includes('"type":"sync-progress"'));
    assert.ok(output.includes('"active":false'));
  } finally {
    res.close();
    saveOnboardingState(originalOnboarding);
    await setRuntimeState({
      backgroundSyncProgressOwners: {},
      backgroundSyncProgress: { total: 0, completed: 0, updatedAt: Date.now() },
    });
  }
});

test("liveUpdates exposes a persisted restore blocker as sync attention", async () => {
  await setRuntimeState({
    backgroundSyncProgressOwners: {},
    backgroundSyncProgress: { total: 0, completed: 0, updatedAt: Date.now() },
    restoreSyncActive: true,
    restoreSyncRunId: "live-attention-restore",
    restoreSyncKind: "backup_restore",
    restoreSyncStartedAt: Date.now(),
    restoreSyncResult: {
      success: false,
      error: "Trakt rejected 1 restored play(s) after 3 retries (for example: Split Show - S01E01)",
    },
    syncAttentionSkips: {},
  });
  const { req, res, getOutput, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    assert.ok(getOutput().includes('"syncAttentionCount":1'));
    assert.ok(getOutput().includes('"syncAttentionStatus":"attention"'));

    await setRuntimeState({
      restoreSyncActive: false,
      restoreSyncRunId: "",
      restoreSyncKind: "",
      restoreSyncResult: { success: true, completedWithSkippedIssues: true },
      syncAttentionSkips: {},
    });
    const output = await waitFor((out) => out.includes('"syncAttentionStatus":"clear"'));
    assert.ok(output.includes('"syncAttentionStatus":"clear"'));
  } finally {
    res.close();
    await setRuntimeState({
      restoreSyncActive: false,
      restoreSyncRunId: "",
      restoreSyncKind: "",
      restoreSyncResult: null,
      syncAttentionSkips: {},
    });
  }
});

test("liveUpdates recovers and broadcasts idle after an interrupted sync heartbeat expires", async () => {
  await setRuntimeState({
    backgroundSyncProgressOwners: null,
    backgroundSyncProgress: {
      total: 37,
      completed: 31,
      ownerId: "all:old-process",
      heartbeatAt: Date.now() - BACKGROUND_SYNC_PROGRESS_STALE_MS - 1,
      updatedAt: Date.now() - BACKGROUND_SYNC_PROGRESS_STALE_MS - 1,
    },
  });
  const { req, res, getOutput } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    const output = getOutput();
    assert.ok(output.includes('"type":"ready"'));
    assert.ok(output.includes('"syncTotal":0'));
    assert.ok(output.includes('"syncCompleted":0'));
    const runtime = await loadRuntimeState();
    assert.equal(runtime.backgroundSyncProgress.total, 0);
    assert.equal(runtime.backgroundSyncProgress.completed, 0);
    assert.ok(runtime.backgroundSyncProgress.recoveredAt > 0);
  } finally {
    res.close();
  }
});

test("client live-updates parses SSE stream and invokes callbacks", async () => {
  let receivedVersion = null;
  let receivedChanges = null;
  let receivedProgress = null;

  const mockStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"ready","version":1,"syncTotal":0,"syncCompleted":0}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"type":"history-version","version":2,"changes":[{"mediaKey":"episode:2:1:tvdb:404604","sourceTable":"watch_history","changeKind":"upsert"}]}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"type":"sync-progress","total":10,"completed":4}\n\n'));
      controller.close();
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    body: mockStream,
  });

  try {
    startLiveUpdates({
      authHeaders: () => ({ Authorization: "Bearer test" }),
      onHistoryVersion: (ver, details) => { receivedVersion = ver; receivedChanges = details.changes; },
      onSyncProgress: (prog) => { receivedProgress = prog; },
    });

    await waitUntil(() => receivedVersion === 2 && receivedProgress?.completed === 4);

    assert.equal(receivedVersion, 2);
    assert.deepEqual(receivedChanges, [{ mediaKey: "episode:2:1:tvdb:404604", sourceTable: "watch_history", changeKind: "upsert" }]);
    assert.deepEqual(receivedProgress, { total: 10, completed: 4 });
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("client live-updates forwards active sync labels", async () => {
  let receivedProgress = null;
  const mockStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"ready","version":1,"syncTotal":0,"syncCompleted":0,"syncActive":true,"syncLabel":"Importing"}\n\n'));
      controller.close();
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, body: mockStream });

  try {
    startLiveUpdates({
      authHeaders: () => ({}),
      onSyncProgress: (progress) => { receivedProgress = progress; },
    });
    await waitUntil(() => receivedProgress !== null);
    assert.deepEqual(receivedProgress, { total: 0, completed: 0, active: true, label: "Importing" });
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("client live-updates forwards sync attention summaries", async () => {
  let receivedAttention = null;
  const mockStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"ready","version":1,"syncTotal":0,"syncCompleted":0,"syncAttentionCount":2,"syncAttentionStatus":"attention"}\n\n'));
      controller.close();
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, body: mockStream });

  try {
    startLiveUpdates({
      authHeaders: () => ({}),
      onSyncAttention: (attention) => { receivedAttention = attention; },
    });
    await waitUntil(() => receivedAttention !== null);
    assert.deepEqual(receivedAttention, { count: 2, status: "attention" });
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("client applies reconnect progress before reacting to its newer version", async () => {
  const calls = [];
  const mockStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"ready","version":1,"syncTotal":0,"syncCompleted":0}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"type":"ready","version":2,"syncTotal":12,"syncCompleted":4}\n\n'));
      controller.close();
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, body: mockStream });

  try {
    startLiveUpdates({
      authHeaders: () => ({}),
      onSyncProgress: (progress) => calls.push(`progress:${progress.completed}/${progress.total}`),
      onHistoryVersion: (version) => calls.push(`version:${version}`),
    });
    await waitUntil(() => calls.length === 3);
    assert.deepEqual(calls, ["progress:0/0", "progress:4/12", "version:2"]);
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("client live-updates separates standalone and history-paired Up Next changes", async () => {
  const upNextCalls = [];
  let historyCall = null;
  const mockStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"ready","version":1,"upNextVersion":2}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"type":"up-next-version","upNextVersion":3}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"type":"history-version","version":2,"upNextVersion":4}\n\n'));
      controller.close();
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, body: mockStream });

  try {
    startLiveUpdates({
      authHeaders: () => ({}),
      onUpNextVersion: (version, details) => upNextCalls.push({ version, ...details }),
      onHistoryVersion: (version) => { historyCall = version; },
    });
    await waitUntil(() => upNextCalls.length === 3 && historyCall === 2);
    assert.deepEqual(upNextCalls, [
      { version: 2, initial: true, pairedWithHistory: false },
      { version: 3, initial: false, pairedWithHistory: false },
      { version: 4, initial: false, pairedWithHistory: true },
    ]);
    assert.equal(historyCall, 2);
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("client live-updates does not occupy a connection while the tab is hidden", async () => {
  const originalFetch = globalThis.fetch;
  const originalVisibilityState = document.visibilityState;
  const originalAddEventListener = document.addEventListener;
  const originalRemoveEventListener = document.removeEventListener;
  let visibilityListener = null;
  let fetchCount = 0;

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  document.addEventListener = (type, listener) => {
    if (type === "visibilitychange") visibilityListener = listener;
  };
  document.removeEventListener = (type, listener) => {
    if (type === "visibilitychange" && visibilityListener === listener) visibilityListener = null;
  };
  // The stream must end when the request is aborted, as a real one does. With
  // Web Locks (navigator.locks, present in newer Node and every browser) a
  // stream that never ends keeps the cross-tab lock and blocks later tests.
  globalThis.fetch = async (_url, { signal } = {}) => {
    fetchCount += 1;
    return {
      ok: true,
      status: 200,
      body: openStream(signal),
    };
  };

  try {
    startLiveUpdates({ authHeaders: () => ({}) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetchCount, 0);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    visibilityListener();
    await waitUntil(() => fetchCount === 1);
    assert.equal(fetchCount, 1);
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
    document.addEventListener = originalAddEventListener;
    document.removeEventListener = originalRemoveEventListener;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: originalVisibilityState });
  }
});

// A fetch body that stays open until the request is aborted, like a real
// streaming response.
function openStream(signal, blocks = []) {
  return new ReadableStream({
    start(controller) {
      for (const block of blocks) controller.enqueue(new TextEncoder().encode(block));
      signal?.addEventListener("abort", () => {
        try { controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })); } catch { /* already closed */ }
      });
    },
  });
}

test("client live-updates marks a newer version on a reconnect ready event", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, { signal } = {}) => ({
    ok: true,
    status: 200,
    body: openStream(signal, [
      'data: {"type":"ready","version":1}\n\n',
      'data: {"type":"history-version","version":2,"changes":[{"sourceTable":"watch_history","mediaKey":"a"}]}\n\n',
      'data: {"type":"ready","version":3}\n\n',
    ]),
  });

  try {
    startLiveUpdates({
      authHeaders: () => ({}),
      onHistoryVersion: (version, { changes, reconnect }) => calls.push({ version, changes: changes.length, reconnect }),
    });
    await waitUntil(() => calls.length === 2);
    assert.deepEqual(calls, [
      { version: 2, changes: 1, reconnect: false },
      { version: 3, changes: 0, reconnect: true },
    ]);
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("client live-updates drops a silent stream and reconnects to catch up", async () => {
  const calls = [];
  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, { signal } = {}) => {
    fetchCount += 1;
    // First connection goes silent after `ready`, as a half-open socket does
    // after sleep. The second reports the version written meanwhile.
    const version = fetchCount === 1 ? 1 : 5;
    return { ok: true, status: 200, body: openStream(signal, [`data: {"type":"ready","version":${version}}\n\n`]) };
  };

  try {
    startLiveUpdates({
      authHeaders: () => ({}),
      stallMs: 50,
      stallCheckMs: 10,
      onHistoryVersion: (version, { reconnect }) => calls.push({ version, reconnect }),
    });
    await waitUntil(() => fetchCount >= 2 && calls.length >= 1);
    assert.equal(fetchCount >= 2, true);
    assert.deepEqual(calls[0], { version: 5, reconnect: true });
  } finally {
    stopLiveUpdates();
    globalThis.fetch = originalFetch;
  }
});

test("liveUpdates emits descriptive fields for active initial watch-state sync and forwards them on client", async () => {
  const activityId = createMediaForceSyncActivity({
    title: "Silo",
    type: "initial_sync",
    mode: "plekt_source_of_truth",
    target: "plex-silo",
  });
  const claim = await claimSyncOperation({
    kind: SYNC_OPERATION_FORCE,
    ownerId: activityId,
    activeField: "forceSyncActive",
  });
  assert.equal(claim.ok, true);

  const { req, res, parseEvents, waitFor } = createMockReqRes({
    method: "GET",
    headers: { "x-api-key": AUTH.apiKey },
  });

  try {
    await handleLiveUpdates(req, res);
    appendMediaForceSyncActivity(activityId, "Marked 12 movies watched on Silo");
    await waitFor(() => parseEvents().some((event) => event.type === "sync-progress" && event.syncOperationDetail === "Marked 12 movies watched on Silo"));

    finishMediaForceSyncActivity(activityId, { ok: true });
    await releaseSyncOperation({ kind: SYNC_OPERATION_FORCE, ownerId: activityId, activeField: "forceSyncActive" });
    await waitFor(() => parseEvents().some((event) => event.type === "sync-progress" && event.syncActive === false));

    const events = parseEvents();

    const ready = events.find((event) => event.type === "ready");
    assert.equal(ready?.syncActive, true);
    assert.equal(ready?.syncLabel, "Syncing");
    assert.equal(ready?.syncOperationTitle, "Sending Plekt watch state to Silo");
    assert.equal(ready?.syncOperationDetail, "Operation started.");
    assert.equal(ready?.syncTargetPath, "/settings/media-servers");
    assert.equal(ready?.syncTargetLabel, "View on Media Servers");

    const updated = events.find((event) => event.type === "sync-progress" && event.syncOperationDetail === "Marked 12 movies watched on Silo");
    assert.ok(updated);
    assert.equal(updated.syncOperationTitle, "Sending Plekt watch state to Silo");
    assert.equal(updated.syncTargetPath, "/settings/media-servers");
    assert.equal(updated.syncTargetLabel, "View on Media Servers");

    const cleared = events.find((event) => event.type === "sync-progress" && event.syncActive === false);
    assert.ok(cleared);
    assert.equal(cleared.syncOperationTitle, "");
    assert.equal(cleared.syncOperationDetail, "");
    assert.equal(cleared.syncTargetPath, "");
    assert.equal(cleared.syncTargetLabel, "");

    const received = [];
    const mockStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(ready)}\n\n`));
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(updated)}\n\n`));
        controller.close();
      },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, body: mockStream });
    try {
      startLiveUpdates({
        authHeaders: () => ({}),
        onSyncProgress: (progress) => received.push(progress),
      });
      await waitUntil(() => received.length >= 2);
      assert.equal(received[0]?.operationTitle, "Sending Plekt watch state to Silo");
      assert.equal(received[0]?.operationDetail, "Operation started.");
      assert.equal(received[0]?.targetPath, "/settings/media-servers");
      assert.equal(received[0]?.targetLabel, "View on Media Servers");
      assert.equal(received[1]?.operationDetail, "Marked 12 movies watched on Silo");
    } finally {
      stopLiveUpdates();
      globalThis.fetch = originalFetch;
    }
  } finally {
    finishMediaForceSyncActivity(activityId, { ok: true });
    await releaseSyncOperation({ kind: SYNC_OPERATION_FORCE, ownerId: activityId, activeField: "forceSyncActive" });
    res.close();
  }
});
