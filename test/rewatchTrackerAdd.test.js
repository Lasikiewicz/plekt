// Show rewatch: a rewatch play reaches Trakt as a new play only. It is never a
// remove-then-add canonical replay, so earlier Trakt plays are kept. Ordinary
// manual watched writes keep their remove-then-add behavior.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-tracker-add-");
const { db } = await import("../server/src/db.js");
const trackerConnectionRepo = await import("../server/src/utils/trackerConnectionRepo.js");
const { dispatchTrackerWatchState, dispatchTraktWatchStateBatch } = await import("../server/src/utils/trackerDispatcher.js");
const { REWATCH_INTENT_MARKER } = await import("../server/src/utils/rewatchState.js");

function reset() {
  for (const table of ["tracker_item_state", "tracker_play_history", "tracker_connections", "tracker_write_intents", "watch_history", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  trackerConnectionRepo.saveTrackerConnection({
    provider: "trakt", status: "connected", remoteUserId: "user-1", remoteUsername: "tester", clientId: "client", clientSecret: "secret",
    accessToken: "access", refreshToken: "refresh", accessTokenExpiresAt: Date.now() + 3_600_000, initialSyncMode: "baseline", baselineComplete: true, lastValidatedAt: Date.now(),
  });
}

const episode = (n, extra = {}) => ({
  isValid: true, source: "manual", type: "episode", mediaType: "episode", title: `Silo - S03E${String(n).padStart(2, "0")}`, showTitle: "Silo",
  season: 3, episode: n, ids: { imdb: "tt14688458", tmdb: "125988" }, watched_at: "2026-12-10T20:00:00.000Z", ...extra,
});

function mockTrakt() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    if (href === "https://api.trakt.tv/sync/history/remove") {
      calls.push({ kind: "remove", body });
      return new Response(JSON.stringify({ deleted: { episodes: 1 }, not_found: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (href === "https://api.trakt.tv/sync/history") {
      calls.push({ kind: "add", body });
      return new Response(JSON.stringify({ added: { episodes: 1 }, not_found: {} }), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`Unexpected fetch during test: ${href}`);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("a rewatch play is only added to Trakt; nothing is removed", async () => {
  reset();
  const mock = mockTrakt();
  try {
    const [result] = await dispatchTrackerWatchState(episode(1, { [REWATCH_INTENT_MARKER]: "run-1" }), "watched");
    assert.equal(result.status, "success", result.detail);
    assert.deepEqual(mock.calls.map((call) => call.kind), ["add"]);
    assert.doesNotMatch(result.detail, /cleared/);
  } finally { mock.restore(); }
});

test("an ordinary manual watched write still clears then adds (unchanged)", async () => {
  reset();
  const mock = mockTrakt();
  try {
    const [result] = await dispatchTrackerWatchState(episode(2), "watched");
    assert.equal(result.status, "success", result.detail);
    assert.deepEqual(mock.calls.map((call) => call.kind), ["remove", "add"]);
    assert.match(result.detail, /cleared 1 existing play/);
  } finally { mock.restore(); }
});

test("a batch removes only the ordinary items; the rewatch play is just added", async () => {
  reset();
  const mock = mockTrakt();
  try {
    const summary = await dispatchTraktWatchStateBatch([episode(3), episode(4, { [REWATCH_INTENT_MARKER]: "run-1" })], "watched");
    const removes = mock.calls.filter((call) => call.kind === "remove");
    const adds = mock.calls.filter((call) => call.kind === "add");
    assert.equal(removes.length, 1);
    assert.doesNotMatch(JSON.stringify(removes[0].body), /"episodes":\[[^\]]*"number":4[,}]/, "the rewatch episode is never removed");
    assert.match(JSON.stringify(removes[0].body), /"episodes":\[[^\]]*"number":3[,}]/);
    const added = JSON.stringify(adds.map((call) => call.body));
    assert.match(added, /"episodes":\[[^\]]*"number":4[,}]/, "the rewatch play is added");
    assert.match(added, /"episodes":\[[^\]]*"number":3[,}]/, "the ordinary play is added again");
    assert.ok(summary);
  } finally { mock.restore(); }
});
