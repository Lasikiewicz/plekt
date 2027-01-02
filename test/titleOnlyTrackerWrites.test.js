// A watch without IMDb, TMDB or TVDB ids has no identity on Trakt or Simkl.
// Two such watches must not settle, cancel, hold or block each other.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-title-only-tracker-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
const ledger = await import("../server/src/utils/trackerWriteIntents.js");
const { dispatchTrackerWatchState, replayTraktWatchHistory } = await import("../server/src/utils/trackerDispatcher.js");
const { syncPendingTrackerWriteIntents } = await import("../server/src/utils/trackerIntentWorker.js");
const { getTrackerAdapter } = await import("../server/src/utils/trackers/registry.js");

test.after(() => db.close());

const WATCHED_AT = "2026-12-01T20:00:00.000Z";
const PENDING = "Origin: plex\nAction: watched\nDispatch status: pending";
const intents = (provider) => db.prepare("SELECT * FROM tracker_write_intents WHERE provider=? ORDER BY created_at,id").all(provider);
const reset = () => {
  for (const table of ["tracker_write_intents", "tracker_item_state", "tracker_play_history", "tracker_connections", "watch_history", "playstate"]) db.prepare(`DELETE FROM ${table}`).run();
};
const connect = (provider) => saveTrackerConnection({
  provider, status: "connected", remoteUserId: `${provider}-user`, clientId: "client", clientSecret: "secret", accessToken: "access", refreshToken: "refresh",
  accessTokenExpiresAt: Date.now() + 3_600_000, initialSyncMode: "baseline", baselineComplete: true, lastValidatedAt: Date.now(),
});
async function watch(title, extra = {}) {
  const media = { title, type: "movie", source: "plex", ids: {}, watched_at: WATCHED_AT, isValid: true, ...extra };
  const result = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, "plex"), sync_dispatch_telemetry: PENDING });
  await result.assetPrefetch?.catch?.(() => null);
  return { ...media, watchRecordId: result.id };
}

test("two films without ids are captured apart, and neither reaches Trakt or Simkl", async (t) => {
  reset();
  connect("trakt");
  connect("simkl");
  const tracker = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (/trakt\.tv|simkl\.com/.test(url.hostname)) tracker.push(`${options.method || "GET"} ${url.pathname}`);
    return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  // Different times: until stored keys are changed, the same second would be refused as a repeat.
  const first = await watch("東京物語");
  const second = await watch("七人の侍", { watched_at: "2026-12-02T20:00:00.000Z" });
  for (const provider of ["trakt", "simkl"]) {
    assert.deepEqual(intents(provider).map((row) => row.watch_record_id).sort(), [first.watchRecordId, second.watchRecordId].sort());
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tracker_item_state").get().n, 0, "no tracker state is shared by titles without ids");

  await dispatchTrackerWatchState(first, "watched");
  const statusOf = (provider, media) => intents(provider).find((row) => row.watch_record_id === media.watchRecordId).status;
  assert.equal(statusOf("trakt", first), "rejected");
  assert.equal(statusOf("simkl", first), "review");
  assert.equal(statusOf("trakt", second), "pending", "the other film is untouched");
  assert.equal(statusOf("simkl", second), "pending", "the other film is untouched");
  await dispatchTrackerWatchState(second, "watched");
  assert.equal(statusOf("trakt", second), "rejected");
  assert.equal(statusOf("simkl", second), "review");
  await syncPendingTrackerWriteIntents();
  assert.deepEqual(tracker.filter((call) => call.startsWith("POST")), [], "nothing is sent to a tracker");
});

test("a write without ids never takes over, confirms or matches another title's write", () => {
  reset();
  const connection = connect("trakt");
  const media = (title, extra = {}) => ({ type: "movie", title, ids: {}, source: "plex", watched_at: WATCHED_AT, ...extra });
  const create = (item, id) => ledger.createTrackerWriteIntent({ provider: "trakt", connection, media: item, action: "watched", watchRecordId: id });
  for (const shape of [{}, { type: "episode", season: 1, episode: 1 }]) {
    db.prepare("DELETE FROM tracker_write_intents").run();
    const first = create(media("東京物語", shape), "first");
    // Same moment, no row id: must not reuse the first film's unsent write.
    const second = ledger.trackerIntentForDispatch("trakt", connection, media("七人の侍", shape), "watched");
    assert.notEqual(second.id, first.id);
    // One is settled; the other, held, must not read as confirmed on Trakt.
    ledger.finishTrackerWriteIntent(first.id, "settled");
    ledger.finishTrackerWriteIntent(second.id, "review", "Interrupted");
    const [held] = ledger.trackerWriteAttentionItems().filter((item) => item.intentId === second.id);
    assert.equal(held.confirmedOnTracker, false);
  }
  const { matches } = getTrackerAdapter("trakt").identity;
  assert.equal(matches(media("東京物語"), media("七人の侍")), false);
  // With ids the unsent write is still reused, as before.
  const known = create(media("Arrival", { ids: { tmdb: "329865" } }), "known");
  assert.equal(ledger.trackerIntentForDispatch("trakt", connection, media("Arrival", { ids: { tmdb: "329865" } }), "watched").id, known.id);
});

test("Trakt echoes match a show by its full name only", () => {
  const { matches } = getTrackerAdapter("trakt").identity;
  const episode = (show, tmdb) => ({ type: "episode", title: `${show} - S01E01`, showTitle: show, season: 1, episode: 1, ids: { tmdb } });
  assert.equal(matches(episode("銀魂", "1"), episode("ワンピース", "2")), false);
  assert.equal(matches(episode("Bão", "1"), episode("Bảo", "2")), false);
  assert.equal(matches(episode("銀魂2", "1"), episode("ワンピース2", "2")), false);
  assert.equal(matches(episode("銀魂", "1"), episode("銀魂", "2")), true);
  assert.equal(matches(episode("Scrubs", "1"), episode("Scrubs (2001)", "2")), true);
});

test("a restore to Trakt sends each show under its own ids", async (t) => {
  reset();
  connect("trakt");
  const sent = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (options.method === "POST" && url.pathname === "/sync/history") {
      for (const show of JSON.parse(options.body).shows || []) sent.push(String(show.ids.tmdb));
      return new Response(JSON.stringify({ added: { episodes: 1 }, not_found: {} }), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  const shows = { 101: "銀魂", 202: "ワンピース", 303: "Bão", 404: "Bảo" };
  const detailsResolver = async ({ tmdbId }) => (shows[tmdbId] ? { id: Number(tmdbId), name: shows[tmdbId], external_ids: {} } : null);
  const rows = Object.entries(shows).map(([tmdb, show]) => ({
    id: `row-${tmdb}`, media_type: "episode", title: `${show} - S01E01`, show_title: show, season: 1, episode: 1, tmdb_id: tmdb, watched_at: WATCHED_AT, sync_action: "watched",
  }));
  await replayTraktWatchHistory(rows, { detailsResolver });
  assert.deepEqual(sent.sort(), ["101", "202", "303", "404"]);
});
