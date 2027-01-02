import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Item 209 (docs/decisions.md entry 102): a play Plex itself marked watched in the credits, below
// Plekt's 90% threshold, is finished. The same session's later stop must not undo it.
makeTempDataDir("plekt-plex-session-completion-");
const { db } = await import("../server/src/db.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const connectionRepo = await import("../server/src/utils/mediaConnectionRepo.js");
const { loadMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { refreshLiveSessions } = await import("../server/src/utils/liveSessionCompletion.js");
const { recordOutboundWizardPlayedMarks } = await import("../server/src/utils/wizardEchoMarks.js");
const { getPlaybackProgressForMedia, getPlaystateForMedia, insertWatchRecord, upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");

const DURATION = 3_000_000;
const CREDITS = 2_550_000; // 85%
const device = connectionRepo.getOrCreatePlexAuthDevice();
const connection = connectionRepo.saveMediaConnection({ provider: "plex", baseUrl: "https://plex.credits.test:32400", serverId: "plex-credits", serverName: "Plex", authDeviceId: device.id, remoteUserId: "5000", remoteUsername: "admin", authKind: "plex_legacy", credential: "tok" });
saveProviderLibraryMonitoring("plex", { serverId: "plex-credits", selectedIds: ["1"] });

// A stand-in Plex server: what is playing now, and the item's view count.
const plex = { playing: null, viewCount: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname === "/status/sessions") {
    const video = plex.playing ? `<Video type="movie" title="${plex.playing.title}" ratingKey="${plex.playing.key}" librarySectionID="1" viewOffset="${plex.playing.offset}" duration="${DURATION}" guid="tmdb://${plex.playing.tmdb}"><User id="1" title="admin"/><Player machineIdentifier="player-1" title="TV" state="playing"/></Video>` : "";
    return new Response(`<MediaContainer size="${plex.playing ? 1 : 0}">${video}</MediaContainer>`, { status: 200, headers: { "content-type": "application/xml" } });
  }
  if (url.pathname.startsWith("/library/metadata/")) {
    return new Response(JSON.stringify({ MediaContainer: { Metadata: [{ type: "movie", ratingKey: url.pathname.split("/").pop(), librarySectionID: 1, duration: DURATION, viewCount: plex.viewCount }] } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
};
test.after(() => { globalThis.fetch = realFetch; db.close(); });
test.beforeEach(() => {
  for (const table of ["watch_history", "playstate", "playback_progress", "loop_keys", "live_tracking_cache", "active_sessions", "manual_watch_reviews"]) db.prepare(`DELETE FROM ${table}`).run();
  plex.playing = null;
  plex.viewCount = 0;
});

const movie = (tmdb) => ({ key: `rk-${tmdb}`, tmdb, title: `Credits ${tmdb}` });
const mediaOf = (item) => ({ type: "movie", title: item.title, source: "plex", ids: { tmdb: item.tmdb }, isValid: true });
const state = async (item) => (await getPlaystateForMedia(mediaOf(item)))?.state || null;
const position = async (item) => (await getPlaybackProgressForMedia(mediaOf(item)))?.position_ms || 0;
const watches = () => db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE sync_action = 'watched'").get().n;
const poll = async () => refreshLiveSessions(await loadMediaConfig(), createLoopStore());
const play = async (item, offset) => { plex.playing = { ...item, offset }; await poll(); };
const end = async () => { plex.playing = null; await poll(); await poll(); };

async function hook(event, item, offset, player = "player-1") {
  const headers = { "x-plekt-webhook-secret": AUTH.webhookSecret, "content-type": "application/x-www-form-urlencoded" };
  const payload = {
    event, Account: { title: "admin" }, Server: { uuid: "plex-credits", title: "Plex" }, Player: { title: "TV", uuid: player },
    Metadata: { type: "movie", title: item.title, ratingKey: item.key, librarySectionID: 1, viewOffset: offset, duration: DURATION, Guid: [{ id: `tmdb://${item.tmdb}` }] },
  };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(body) { this.body = JSON.parse(body); return this; } };
  await handleWebhook({ method: "POST", query: {}, rawBody: Buffer.from(new URLSearchParams({ payload: JSON.stringify(payload) }).toString()), headers, get: (name) => headers[String(name).toLowerCase()] || "" }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
}
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

async function seedWatched(item, source, watchedAt) {
  await insertWatchRecord({ title: item.title, media_type: "movie", source, tmdb_id: item.tmdb, watched_at: watchedAt, sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: success" });
  await upsertPlaystateForMedia({ ...mediaOf(item), source }, "watched", watchedAt);
  await later();
}

test("path A: no webhook, Plex marked the play watched during the session, so an 85% end is a watch", async () => {
  const item = movie("209001");
  await play(item, 600_000);
  plex.viewCount = 1;
  await play(item, CREDITS);
  await end();
  assert.equal(await state(item), "watched");
  assert.equal(watches(), 1);
  assert.equal(await position(item), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM manual_watch_reviews").get().n, 0);
});

test("path A: without a watched signal an 85% end stays partly watched", async () => {
  const item = movie("209002");
  await play(item, 600_000);
  await play(item, CREDITS);
  await end();
  assert.notEqual(await state(item), "watched");
  assert.equal(watches(), 0);
  assert.equal(await position(item), CREDITS);
});

test("path A: a view count from before the session is not a completion", async () => {
  const item = movie("209003");
  plex.viewCount = 3;
  await play(item, 600_000);
  await play(item, CREDITS);
  await end();
  assert.equal(watches(), 0);
  assert.equal(await position(item), CREDITS);
});

test("path A: Plekt's own played write during the session is not a completion", async () => {
  const item = movie("209004");
  await play(item, 600_000);
  await recordOutboundWizardPlayedMarks({ ...mediaOf(item), itemId: item.key }, [{ provider: "plex", connectionId: connection.id, serverId: "", serverName: "" }], createLoopStore());
  plex.viewCount = 1;
  await end();
  assert.equal(watches(), 0);
  assert.equal(await position(item), 600_000);
});

test("path B: a stop below 90% after the session's scrobble keeps the watch, also when the poller sees it end", async () => {
  const item = movie("209005");
  await hook("media.play", item, 0);
  await play(item, 2_400_000);
  await hook("media.scrobble", item, CREDITS);
  assert.equal(await state(item), "watched");
  await later();
  const stop = await hook("media.stop", item, CREDITS + 30_000);
  assert.match(stop.reason, /already/i);
  assert.equal(await state(item), "watched");
  await play(item, CREDITS + 30_000);
  await end();
  assert.equal(await state(item), "watched");
  assert.equal(watches(), 1);
  assert.equal(await position(item), 0);
});

test("path B: a stop long after the scrobble is not a second watch", async () => {
  const item = movie("209006");
  await hook("media.scrobble", item, CREDITS);
  const yesterday = new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString();
  db.prepare("UPDATE watch_history SET watched_at = ?").run(yesterday);
  db.prepare("UPDATE playstate SET watched_at = ?").run(yesterday);
  await later();
  await hook("media.stop", item, CREDITS);
  assert.equal(watches(), 1);
  assert.equal(await state(item), "watched");
});

test("unchanged: a stop below 90% with no scrobble in its session still replaces an older watch", async () => {
  const item = movie("209007");
  await seedWatched(item, "jellyfin", "2026-12-01T10:00:00.000Z");
  await hook("media.play", item, 0);
  await hook("media.stop", item, CREDITS);
  assert.equal(await state(item), "unwatched");
  assert.equal(await position(item), CREDITS);
});

test("unchanged: a new play after the scrobbled session is judged on its own", async () => {
  const item = movie("209008");
  await hook("media.scrobble", item, CREDITS);
  await hook("media.stop", item, CREDITS);
  assert.equal(await state(item), "watched");
  await later();
  await hook("media.play", item, 0);
  await hook("media.stop", item, 900_000);
  assert.equal(await state(item), "unwatched");
  assert.equal(await position(item), 900_000);
});

test("unchanged: a stop on another player is not covered by the scrobble", async () => {
  const item = movie("209009");
  await hook("media.scrobble", item, CREDITS);
  await later();
  await hook("media.stop", item, 900_000, "player-2");
  assert.equal(await state(item), "unwatched");
});

test("an unwatch made after the scrobble wins over it", async () => {
  const item = movie("209010");
  await hook("media.scrobble", item, CREDITS);
  db.prepare("DELETE FROM watch_history").run();
  await later();
  await upsertPlaystateForMedia({ ...mediaOf(item), source: "manual" }, "unwatched", new Date().toISOString());
  await later();
  await hook("media.stop", item, CREDITS);
  assert.notEqual(await state(item), "watched");
  assert.equal(watches(), 0);
  assert.equal(await position(item), CREDITS);
});
