import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-wipe-tracker-writes-");
const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleWipeData } = await import("../server/src/routes/wipeData.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const writes = await import("../server/src/utils/trackerWriteIntents.js");
const { trackerIntentRequest } = await import("../server/src/utils/trackerIntentRequest.js");
const { syncPendingTrackerWriteIntents } = await import("../server/src/utils/trackerIntentWorker.js");
const { closeTrackerWritesForRestore } = await import("../server/src/utils/trackerWriteDiscard.js");
const { earlierRestoreSends } = await import("../server/src/utils/trackers/traktRestorePlan.js");

const realFetch = globalThis.fetch;
let requests = [];
globalThis.fetch = async (url) => { requests.push(String(url)); throw new Error("network blocked"); };
test.after(() => { globalThis.fetch = realFetch; db.close(); });

const LATER = Date.now() + 24 * 3600_000;
const connections = {};
const due = () => writes.listDueTrackerWriteIntents(LATER, 100, "", { includeLinked: true });
const read = (id) => db.prepare("SELECT * FROM tracker_write_intents WHERE id=?").get(id);

test.beforeEach(() => {
  requests = [];
  for (const table of ["tracker_write_intents", "tracker_item_state", "tracker_connections", "watch_history"]) db.prepare(`DELETE FROM ${table}`).run();
  for (const provider of ["trakt", "simkl"]) {
    saveTrackerConnection({ provider, status: "connected", clientId: "client", clientSecret: "secret", accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: LATER, remoteUserId: `${provider}-user` });
    connections[provider] = db.prepare("SELECT id, remote_user_id AS remoteUserId FROM tracker_connections WHERE provider=?").get(provider);
  }
});

function addRow(id) {
  db.prepare("INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,imdb_id,media_key,sync_action,sync_dispatch_telemetry,created_at,updated_at) VALUES (?,?,?,'movie','2024-01-05T20:00:00.000Z','plex','tt1',?,'watched','Dispatch status: pending',1,1)")
    .run(id, id, id, `movie:${id}`);
}
function queue(provider, { row = "", action = "watched", status = "pending", logicalKey = "", source = "plex" } = {}) {
  return writes.createTrackerWriteIntent({ provider, connection: connections[provider], action, status, logicalKey, watchRecordId: row, dueAt: 1,
    media: { type: "movie", title: "Movie", source, ids: { imdb: "tt1" }, watched_at: "2024-01-05T20:00:00.000Z" } });
}
async function wipe(body) {
  const headers = { "x-api-key": AUTH.apiKey, "content-type": "application/json" };
  let status = 200;
  const res = { status(value) { status = value; return res; }, set() { return res; }, setHeader() {}, clearCookie() { return res; }, send() { return res; } };
  await handleWipeData({ method: "POST", body: { ...body, confirm: "DELETE" }, headers, get: (name) => headers[name.toLowerCase()] || "", ip: "127.0.0.1", socket: {} }, res);
  assert.equal(status, 200);
}

const HISTORY_WIPES = [{ scope: "history" }, { scopes: ["history", "watchlist"] }, { scope: "all" }, { scope: "factory" }];
for (const body of HISTORY_WIPES) {
  test(`wiping ${JSON.stringify(body)} leaves no tracker write to send`, async () => {
    addRow("a");
    const ids = [];
    for (const provider of ["trakt", "simkl"]) {
      for (const status of ["pending", "retry", "uncertain", "review", "sending"]) ids.push(queue(provider, { row: "a", status, logicalKey: `${provider}:${status}` }).id);
      ids.push(queue(provider, { status: "retry" }).id);
      ids.push(queue(provider, { logicalKey: `wizard:${provider}:1` }).id);
    }
    ids.push(queue("trakt", { row: "a", action: "unwatched" }).id, queue("simkl", { logicalKey: "simkl-full-sync:run:1" }).id);
    const settled = queue("trakt", { status: "settled", logicalKey: "done" });
    await wipe(body);
    for (const id of ids) assert.equal(read(id).status, "cancelled", read(id).logical_key);
    assert.equal(read(settled.id).status, "settled");
    assert.match(read(ids[0]).last_error, /data wipe/);
    assert.deepEqual(due(), []);
    await syncPendingTrackerWriteIntents(() => {});
    assert.deepEqual(requests, []);
  });
}

for (const scope of ["watchlist", "logs"]) {
  test(`wiping only ${scope} cancels no watch-history write`, async () => {
    addRow("a");
    const intents = [queue("trakt", { row: "a" }), queue("simkl", { row: "a" })];
    await wipe({ scope });
    for (const intent of intents) assert.equal(read(intent.id).status, "pending");
  });
}

for (const outcome of ["success", "failure"]) {
  test(`a write in flight during the wipe stays closed after a late ${outcome}`, async () => {
    addRow("a");
    const connection = { ...connections.trakt };
    const intent = queue("trakt", { row: "a" });
    const media = { ...JSON.parse(intent.media_json), watchRecordId: "a", trackerWriteIntentId: intent.id };
    const send = async () => {
      assert.equal(read(intent.id).status, "sending");
      await wipe({ scope: "history" });
      if (outcome === "failure") throw new Error("timed out");
      return { added: { movies: 1 }, not_found: {} };
    };
    const request = trackerIntentRequest(connection, [media], "watched", send, async () => []);
    if (outcome === "failure") await assert.rejects(request, /timed out/);
    else await request;
    assert.equal(read(intent.id).status, "cancelled");
    assert.deepEqual(due(), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM watch_history").get().n, 0);
    await assert.rejects(trackerIntentRequest(connection, [media], "watched", async () => assert.fail("sent again"), async () => []), /wipe/);
  });
}

test("a watch recorded after the wipe is still sent, even when it reuses the old row id", async () => {
  addRow("a");
  queue("trakt", { row: "a" });
  await wipe({ scope: "history" });
  addRow("a");
  const [fresh] = writes.captureTrackerDestinations({ media_type: "movie", source: "plex", ids: { imdb: "tt1" }, watched_at: "2024-01-05T20:00:00.000Z", sync_action: "watched" }, "a").filter((item) => item.provider === "trakt");
  assert.equal(fresh.status, "pending");
  let sent = 0;
  await trackerIntentRequest(connections.trakt, [{ ...JSON.parse(fresh.media_json), trackerWriteIntentId: fresh.id }], "watched", async () => { sent += 1; return { not_found: {} }; }, async () => []);
  assert.equal(sent, 1);
  assert.equal(read(fresh.id).status, "settled");
});

test("deleting one watch still leaves its queued write due, as before", () => {
  addRow("a");
  const intent = queue("trakt", { row: "a" });
  assert.equal(writes.listDueTrackerWriteIntents(LATER).length, 0);
  db.prepare("DELETE FROM watch_history WHERE id='a'").run();
  assert.deepEqual(writes.listDueTrackerWriteIntents(LATER).map((item) => item.id), [intent.id]);
});

test("a restore closes writes for replaced rows and keeps those for restored rows", () => {
  addRow("kept");
  const kept = [queue("trakt", { row: "kept" }), queue("simkl", { row: "kept" }), queue("simkl", { logicalKey: "simkl-full-sync:run:1" })];
  const closed = [queue("trakt", { row: "replaced" }), queue("simkl", { row: "replaced" }), queue("trakt", { status: "retry" }), queue("trakt", { row: "kept", action: "unwatched", logicalKey: "gone" })];
  closeTrackerWritesForRestore(db);
  for (const intent of kept) assert.equal(read(intent.id).status, "pending");
  for (const intent of closed) assert.equal(read(intent.id).status, "cancelled");
});

test("a restore stopped by a lost response is still recognised after its writes are closed", async () => {
  const media = { type: "movie", title: "Movie", source: "restore_replay", ids: { imdb: "tt1" }, watched_at: "2024-01-05T20:00:00.000Z" };
  await assert.rejects(trackerIntentRequest(connections.trakt, [media], "watched", async () => { throw new Error("timed out"); }, async () => []));
  closeTrackerWritesForRestore(db);
  assert.deepEqual(due(), []);
  assert.deepEqual(earlierRestoreSends(connections.trakt).map((send) => send.accepted), [false]);
});
