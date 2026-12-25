import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

// Item 76: marking a title watched again on a server must bring back its approved Manual Watch review.
makeTempDataDir("plekt-repeat-mark-review-");

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const connections = await import("../server/src/utils/mediaConnectionRepo.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { handlePlexLibraryItemChange, handlePlexLiveNotification } = await import("../server/src/scheduler.js");
const { insertWatchRecord, upsertPlaystateForMedia, getPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { enqueueManualWatchReview, queueUnwatchedImportReview, setManualWatchReviewStatus } = await import("../server/src/utils/manualWatchReview.js");
const { recordOutboundPlayedMarks } = await import("../server/src/utils/syncOrchestrator.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { providerWatchFingerprint } = await import("../server/src/utils/recentWatchImport.js");

const originalFetch = globalThis.fetch;
const ids = {};
for (const provider of ["emby", "jellyfin", "plex"]) {
  const device = provider === "plex" ? connections.getOrCreatePlexAuthDevice() : connections.getOrCreateAuthDevice(provider, { deviceName: provider });
  ids[provider] = connections.saveMediaConnection({
    provider, baseUrl: `https://${provider}.repeat.test`, serverId: `${provider}-srv`, serverName: provider, authDeviceId: device.id, serverOwned: true,
    remoteUserId: provider === "plex" ? "5000" : `${provider}-user`, remoteUsername: "Alice", authKind: provider === "plex" ? "plex_legacy" : `${provider}_user`, credential: "tok",
  }).id;
  saveProviderLibraryMonitoring(provider, { serverId: `${provider}-srv`, selectedIds: [`${provider}-lib`] });
}
await saveMediaConfig({ tuning: { watchImportMode: "review" } });

const plexItems = new Map();
const seasonEpisodes = () => [1, 2].map((number) => ({
  Id: `ep-${number}`, Type: "Episode", Name: `Part ${number}`, SeriesName: "Repeat Show", SeriesId: "show-1", ParentIndexNumber: 1, IndexNumber: number,
  ProviderIds: { Tvdb: `77000${number}` }, PremiereDate: "2015-01-01T00:00:00Z", UserData: { Played: seasonPlayed },
}));
let seasonPlayed = true;
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  const key = decodeURIComponent(url.pathname.match(/^\/library\/metadata\/([^/]+)/)?.[1] || "");
  if (url.hostname === "plex.repeat.test" && url.pathname === "/accounts") return Response.json({ MediaContainer: { Account: [{ id: 5000, name: "Alice" }] } });
  if (url.hostname === "plex.repeat.test" && key) {
    const own = plexItems.get(key);
    const list = /\/(children|allLeaves)$/.test(url.pathname) ? [...plexItems.values()].filter((item) => item.parentRatingKey === key) : own ? [own] : [];
    return Response.json({ MediaContainer: { Metadata: list } });
  }
  if (/\/(Episodes|Items)$/.test(url.pathname) && /season-1|show-1/.test(String(input))) return Response.json({ Items: seasonEpisodes(), TotalRecordCount: 2 });
  return Response.json({ Items: [], TotalRecordCount: 0, MediaContainer: { Metadata: [] } });
};
test.after(() => { globalThis.fetch = originalFetch; db.close(); });
test.beforeEach(() => {
  plexItems.clear(); seasonPlayed = true;
  for (const table of ["watch_history", "playstate", "loop_keys", "manual_watch_reviews", "deleted_watch_suppressions"]) {
    try { db.prepare(`DELETE FROM ${table}`).run(); } catch { /* not in this schema */ }
  }
});

async function webhook(body) {
  const headers = { "x-plekt-webhook-secret": AUTH.webhookSecret, "content-type": "application/json" };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handleWebhook({ method: "POST", query: {}, body, headers, get: (name) => headers[String(name).toLowerCase()] || "" }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
}
const context = (provider, itemId) => ({ Version: 1, ServerId: `${provider}-srv`, ItemId: itemId, LibraryId: `${provider}-lib`, ResolutionStatus: "resolved" });
const movieItem = (played) => ({ Id: "movie-1", Type: "Movie", Name: "Repeat Mark", ProviderIds: { Tmdb: "770100" }, PremiereDate: "2015-01-01T00:00:00Z", UserData: { Played: played } });
const seasonItem = (played) => ({ Id: "season-1", Type: "Season", Name: "Season 1", SeriesName: "Repeat Show", SeriesId: "show-1", IndexNumber: 1, ProviderIds: { Tvdb: "7700" }, UserData: { Played: played } });
// What each plugin sends when a person toggles the watched mark, and an ordinary save of the same flag.
const mark = (provider, item, { played = true, ordinary = false } = {}) => webhook(provider === "emby"
  ? { Event: ordinary ? "UserDataSaved" : played ? "item.markplayed" : "item.markunplayed", Server: { Id: "emby-srv" }, User: { Id: "emby-user", Name: "Alice" }, LibraryContext: context("emby", item.Id), Item: item, ...(ordinary ? { SaveReason: "UpdateUserData" } : {}) }
  : { NotificationType: "UserDataSaved", SaveReason: ordinary ? "UpdateUserData" : "TogglePlayed", Played: played, ServerId: "jellyfin-srv", UserId: "jellyfin-user", NotificationUsername: "Alice", LibraryContext: context("jellyfin", item.Id), Item: item });

const reviews = () => db.prepare("SELECT * FROM manual_watch_reviews ORDER BY media_key").all();
const statuses = () => reviews().map((row) => row.status);
const reviewMedia = (row) => ({ ...JSON.parse(row.media_json), isValid: true });
// The person confirms: the review is approved and the watch is stored, as the approve route does.
async function confirmAll() {
  for (const row of reviews()) {
    const media = reviewMedia(row);
    await insertWatchRecord({ title: media.title, media_type: media.type, season: media.season, episode: media.episode, imdb_id: media.ids?.imdb, tmdb_id: media.ids?.tmdb, tvdb_id: media.ids?.tvdb, watched_at: "2015-01-01T00:00:00.000Z", source: "manual", sync_action: "watched" }, { prefetch: false });
    await upsertPlaystateForMedia(media, "watched", "2015-01-01T00:00:00.000Z");
    setManualWatchReviewStatus(row.id, "approved", "release_day");
  }
}
async function unwatchInPlekt() {
  for (const row of reviews()) await upsertPlaystateForMedia({ ...reviewMedia(row), source: "manual" }, "unwatched", new Date().toISOString());
}
async function rememberOwnWrite(provider) {
  for (const row of reviews()) await recordOutboundPlayedMarks(reviewMedia(row), [provider], createLoopStore(), { connectionId: ids[provider] });
}

for (const provider of ["emby", "jellyfin"]) {
  test(`${provider}: mark, confirm, unmark, mark again shows a second review`, async () => {
    await mark(provider, movieItem(true));
    assert.deepEqual(statuses(), ["pending"]);
    await confirmAll();
    await rememberOwnWrite(provider);
    await mark(provider, movieItem(false), { played: false });
    assert.equal((await getPlaystateForMedia(reviewMedia(reviews()[0])))?.state, "unwatched");
    const body = await mark(provider, movieItem(true));
    assert.equal(body.queued, true, JSON.stringify(body));
    assert.deepEqual(statuses(), ["pending"]);
  });

  test(`${provider}: marking a whole season again brings back every episode`, async () => {
    await mark(provider, seasonItem(true));
    assert.deepEqual(statuses(), ["pending", "pending"]);
    await confirmAll();
    await rememberOwnWrite(provider);
    seasonPlayed = false;
    await mark(provider, seasonItem(false), { played: false });
    seasonPlayed = true;
    await mark(provider, seasonItem(true));
    assert.deepEqual(statuses(), ["pending", "pending"]);
  });

  test(`${provider}: an ordinary flag and Plekt's own write coming back do not`, async () => {
    for (const item of [movieItem(true), seasonItem(true)]) {
      db.prepare("DELETE FROM manual_watch_reviews").run();
      await mark(provider, item);
      await confirmAll();
      await unwatchInPlekt();
      const approved = statuses().map(() => "approved");
      await mark(provider, item, { ordinary: true });
      assert.deepEqual(statuses(), approved, `${item.Type}: ordinary flag`);
      await rememberOwnWrite(provider);
      await mark(provider, item);
      assert.deepEqual(statuses(), approved, `${item.Type}: own write`);
    }
  });

  // Item 104: closed by an unmark on the server, or dismissed in Plekt.
  test(`${provider}: marking again brings back a review closed by an unmark or dismissed, for a film and a whole season`, async () => {
    for (const item of [movieItem, seasonItem]) {
      for (const close of ["unmark", "dismiss"]) {
        for (const table of ["manual_watch_reviews", "playstate", "watch_history", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
        seasonPlayed = true;
        await mark(provider, item(true));
        const pending = statuses().map(() => "pending");
        const closed = pending.map(() => "dismissed");
        if (close === "unmark") {
          seasonPlayed = false;
          await mark(provider, item(false), { played: false });
          for (const row of reviews()) if (item === seasonItem) setManualWatchReviewStatus(row.id, "dismissed", "unwatched");
          seasonPlayed = true;
        } else for (const row of reviews()) setManualWatchReviewStatus(row.id, "dismissed");
        assert.deepEqual(statuses(), closed, `${item(true).Type}, ${close}: closed`);
        await rememberOwnWrite(provider);
        await mark(provider, item(true));
        assert.deepEqual(statuses(), closed, `${item(true).Type}, ${close}: Plekt's own write does not`);
        db.prepare("DELETE FROM loop_keys").run();
        await mark(provider, item(true));
        assert.deepEqual(statuses(), pending, `${item(true).Type}, ${close}: a new mark does`);
      }
    }
  });

  test(`${provider}: a rescan or an ordinary save of the same mark leaves a dismissed review closed`, async () => {
    await mark(provider, movieItem(true));
    const [row] = reviews();
    setManualWatchReviewStatus(row.id, "dismissed");
    const scan = (playedAt) => enqueueManualWatchReview(reviewMedia(row), {
      allowWhenUnwatched: true, observedWatchedAt: playedAt, sourceFingerprint: providerWatchFingerprint({ Id: "movie-1", UserData: { Played: true, PlayCount: 1, LastPlayedDate: playedAt } }, provider, "library"),
    });
    assert.equal(scan(new Date(Date.now() - 600_000).toISOString()).queued, false);
    assert.equal(scan(new Date(Date.now() - 600_000).toISOString()).queued, false);
    assert.deepEqual(statuses(), ["dismissed"]);
    assert.equal(scan(new Date(Date.now() + 5_000).toISOString()).queued, true, "a newer play date asks again");
  });

  test(`${provider}: a repeat mark of a title Plekt holds as watched stays approved`, async () => {
    await mark(provider, movieItem(true));
    await confirmAll();
    await mark(provider, movieItem(true));
    assert.deepEqual(statuses(), ["approved"]);
  });
}

const seconds = (offsetMs = 0) => Math.floor((Date.now() + offsetMs) / 1000);
const plexMovie = (state = {}) => ({ type: "movie", ratingKey: "rk-1", title: "Repeat Mark", librarySectionID: "plex-lib", Guid: [{ id: "tmdb://770100" }], originallyAvailableAt: "2015-01-01", year: 2015, viewCount: 1, ...state });
const plexContext = { connectionId: ids.plex };
const notify = (key = "rk-1") => handlePlexLiveNotification(key, plexContext);
const poll = (key = "rk-1") => handlePlexLibraryItemChange(key, plexItems.get(key), plexContext);

let firstMarks = 0;
// Each first mark has its own view time: identical ones within a minute are one event to Plekt.
async function approvedPlexMovie({ viewedAt = seconds(-3_600_000 - (firstMarks += 1) * 10_000) } = {}) {
  plexItems.set("rk-1", plexMovie({ lastViewedAt: viewedAt }));
  await notify();
  assert.deepEqual(statuses(), ["pending"]);
  await confirmAll();
}

test("plex: mark, confirm, unmark in Plex, mark again shows a second review", async () => {
  await approvedPlexMovie();
  await rememberOwnWrite("plex");
  plexItems.set("rk-1", plexMovie({ viewCount: 0 }));
  await notify();
  assert.equal((await getPlaystateForMedia(reviewMedia(reviews()[0])))?.state, "unwatched");
  plexItems.set("rk-1", plexMovie({ lastViewedAt: seconds(-5_000) }));
  await notify();
  assert.deepEqual(statuses(), ["pending"]);
});

test("plex: a second unwatch within a minute counts after a watched mark, a repeat of the same state does not", async () => {
  const state = async () => (await getPlaystateForMedia(reviewMedia(reviews()[0])))?.state;
  const send = async (values) => { plexItems.set("rk-2", plexMovie({ ratingKey: "rk-2", title: "Quick Changes", Guid: [{ id: "tmdb://770102" }], ...values })); await notify("rk-2"); };
  const watched = { lastViewedAt: seconds(-7_200_000) };
  await send(watched);
  assert.deepEqual(statuses(), ["pending"]);
  db.prepare("DELETE FROM manual_watch_reviews").run();
  await send(watched);
  assert.deepEqual(statuses(), [], "the same watched state again is a duplicate");

  await send({ lastViewedAt: seconds(-3_600_000) });
  await confirmAll();
  await send({ viewCount: 0 });
  assert.equal(await state(), "unwatched");
  await send({ lastViewedAt: seconds(-5_000) });
  assert.deepEqual(statuses(), ["pending"]);
  await confirmAll();
  assert.equal(await state(), "watched");
  await send({ viewCount: 0 });
  assert.equal(await state(), "unwatched", "the second unwatch is kept");

  await confirmAll();
  await send({ viewCount: 0 });
  assert.equal(await state(), "watched", "the same unwatched state again is a duplicate");
});

test("plex: a clock one minute behind and a mark in the same second as the unwatch still count", async () => {
  for (const offset of [-60_000, 0]) {
    db.prepare("DELETE FROM manual_watch_reviews").run(); db.prepare("DELETE FROM playstate").run(); db.prepare("DELETE FROM watch_history").run();
    await approvedPlexMovie();
    await unwatchInPlekt();
    plexItems.set("rk-1", plexMovie({ lastViewedAt: seconds(offset) }));
    await notify();
    assert.deepEqual(statuses(), ["pending"], `offset ${offset}`);
  }
});

test("plex: a second mark with the same view time counts when the view count differs", async () => {
  const viewedAt = seconds(-10_000);
  await approvedPlexMovie({ viewedAt });
  await unwatchInPlekt();
  plexItems.set("rk-1", plexMovie({ lastViewedAt: viewedAt, viewCount: 2 }));
  await notify();
  assert.deepEqual(statuses(), ["pending"]);
});

test("plex: the same evidence by poll does not reopen, the notification after it does", async () => {
  await approvedPlexMovie();
  await unwatchInPlekt();
  plexItems.set("rk-1", plexMovie({ lastViewedAt: seconds(), viewCount: 3 }));
  await poll();
  assert.deepEqual(statuses(), ["approved"]);
  await notify();
  assert.deepEqual(statuses(), ["pending"]);
});

test("plex: a poll and a notification that overlap still count as a notification", async () => {
  await approvedPlexMovie();
  await unwatchInPlekt();
  plexItems.set("rk-1", plexMovie({ lastViewedAt: seconds(), viewCount: 4 }));
  await Promise.all([poll(), notify(), poll()]);
  assert.deepEqual(statuses(), ["pending"]);
});

test("plex: unchanged evidence, an old view, no view time and Plekt's own write do not reopen", async () => {
  const viewedAt = seconds(-30_000);
  for (const [name, state, own] of [
    ["unchanged evidence", { lastViewedAt: viewedAt, viewCount: 1 }],
    ["old view", { lastViewedAt: seconds(-200_000), viewCount: 5 }],
    ["no view time", { viewCount: 6 }],
    ["own write", { lastViewedAt: seconds(), viewCount: 7 }, true],
  ]) {
    db.prepare("DELETE FROM manual_watch_reviews").run(); db.prepare("DELETE FROM playstate").run(); db.prepare("DELETE FROM watch_history").run();
    enqueueManualWatchReview({ title: "Repeat Mark", type: "movie", source: "plex", ids: { tmdb: "770100" }, itemId: "rk-1" }, {
      // Approved from a library scan: the path the evidence came by must not make it look new.
      sourceFingerprint: providerWatchFingerprint(plexMovie({ lastViewedAt: viewedAt }), "plex", "library"),
    });
    await confirmAll();
    await unwatchInPlekt();
    if (own) await rememberOwnWrite("plex");
    plexItems.set("rk-1", plexMovie(state));
    await notify();
    assert.deepEqual(statuses(), ["approved"], name);
  }
});

test("plex: marking a whole season again brings back every episode", async () => {
  const setSeason = (state) => {
    plexItems.set("season-1", { type: "season", ratingKey: "season-1", title: "Season 1", parentTitle: "Repeat Show", librarySectionID: "plex-lib", index: 1, ...state });
    for (const number of [1, 2]) plexItems.set(`rk-ep-${number}`, {
      type: "episode", ratingKey: `rk-ep-${number}`, parentRatingKey: "season-1", grandparentRatingKey: "show-1", grandparentTitle: "Repeat Show", title: `Part ${number}`,
      parentIndex: 1, index: number, librarySectionID: "plex-lib", Guid: [{ id: `tvdb://77000${number}` }], originallyAvailableAt: "2015-01-01", ...state,
    });
  };
  setSeason({ viewCount: 1, lastViewedAt: seconds(-3_600_000) });
  await notify("season-1");
  assert.deepEqual(statuses(), ["pending", "pending"]);
  await confirmAll();
  setSeason({ viewCount: 0 });
  await notify("season-1");
  setSeason({ viewCount: 1, lastViewedAt: seconds() });
  await notify("season-1");
  assert.deepEqual(statuses(), ["pending", "pending"]);
});

test("a scan or an import of an approved title does not reopen it", async () => {
  await approvedPlexMovie();
  await unwatchInPlekt();
  const media = reviewMedia(reviews()[0]);
  const scan = enqueueManualWatchReview(media, { allowWhenUnwatched: true, sourceFingerprint: providerWatchFingerprint(plexMovie({ lastViewedAt: seconds(), viewCount: 9 }), "plex", "library") });
  assert.equal(scan.queued, false);
  queueUnwatchedImportReview({ ...media, source: "trakt", watched_at: new Date().toISOString() });
  assert.deepEqual(statuses(), ["approved"]);
});
