// Titles written outside ASCII have punctuation in their stored key. Reading without ids must still recognise a
// punctuation variant, and changing must not.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-title-lookups-");
const repo = await import("../server/src/utils/dataRepo.js");
const { namesDifferToChange } = await import("../server/src/utils/mediaRecordIdentity.js");
const { outboundStateLeaseIdentity } = await import("../server/src/utils/syncOrchestrator.js");

const AT = "2026-05-17T20:30:00.000Z";
const movie = (title, ids = {}) => ({ type: "movie", media_type: "movie", title, ids });
const episode = (show, ids = {}) => ({ type: "episode", media_type: "episode", title: `${show} - S01E01`, showTitle: show, show_title: show, season: 1, episode: 1, ids });
const store = async (media, state = "watched") => {
  const { ids, ...record } = media;
  if (state === "watched") repo.insertWatchRecordSync({ ...record, tmdb_id: ids.tmdb, watched_at: AT, source: "manual", sync_action: "watched", sync_dispatch_telemetry: "Dispatch status: settled" }, { plektOnly: true });
  await repo.upsertPlaystateForMedia({ ...media, source: "manual", isValid: true }, state, AT, { skipInvalidate: true });
};

test("a film and an episode are found by a name that differs only in punctuation", async () => {
  await store(movie("東京!物語"));
  await store(episode("とある!番組"));
  for (const media of [movie("東京物語"), episode("とある番組")]) {
    assert.equal(repo.getPlaystateForMediaSync(media)?.state, "watched", media.title);
    assert.ok(await repo.findWatchedByAnyMediaKey(media), media.title);
    assert.equal(await repo.findWatchedByAnyMediaKey(media, namesDifferToChange), null, `${media.title} is not changed`);
  }
});

test("an unwatched state is read only by its exact name, and other ids stay apart", async () => {
  await store(movie("大阪!物語"), "unwatched");
  assert.equal(repo.getPlaystateForMediaSync(movie("大阪物語")), null);
  assert.equal(repo.getPlaystateForMediaSync(movie("大阪!物語"))?.state, "unwatched");
  await store(movie("京都!物語", { tmdb: "1" }));
  assert.equal(repo.getPlaystateForMediaSync(movie("京都物語", { tmdb: "2" })), null);
  assert.equal(await repo.findWatchedByAnyMediaKey(movie("京都物語", { tmdb: "2" })), null);
});

test("two punctuation spellings of one name share an outbound lease; ascii and year handling stay", () => {
  for (const [left, right] of [[movie("東京!物語"), movie("東京物語 (1953)")], [episode("とある!番組"), episode("とある番組")]]) {
    assert.equal(outboundStateLeaseIdentity(left), outboundStateLeaseIdentity(right));
  }
  assert.equal(outboundStateLeaseIdentity(movie("Spider-Man (2002)")), "movie:title:spider-man");
  assert.equal(outboundStateLeaseIdentity(episode("Show: Name (2024)")), "episode:title:show-name:s:1:e:1");
  assert.notEqual(outboundStateLeaseIdentity(movie("!")), outboundStateLeaseIdentity(movie("?")));
});

test("history repair consolidates only rows proven to be one title, and keeps ascii as before", async () => {
  const row = (show, tmdb, source, day) => repo.insertWatchRecordSync({ media_type: "episode", title: `${show} - S01E01`, show_title: show, season: 1, episode: 1,
    ...(tmdb ? { tmdb_id: tmdb } : {}), source, sync_action: "unwatched", watched_at: `2026-03-0${day}T10:00:00.000Z`, sync_dispatch_telemetry: "Dispatch status: settled" }, { plektOnly: true });
  row("ある番組", "401", "emby", 1);
  row("ある番組", "402", "jellyfin", 2);
  row("Plain Show", "501", "emby", 3);
  row("Plain Show", "502", "jellyfin", 4);
  await repo.repairLikelyFalseUnwatches();
  const watched = async (show) => (await repo.getCachedHistory()).filter((entry) => entry.show_title === show && entry.sync_action === "watched")
    .map((entry) => [entry.tmdb_id, entry.watched_at]).sort();
  assert.deepEqual(await watched("ある番組"), [["401", "2026-03-01T10:00:00.000Z"], ["402", "2026-03-02T10:00:00.000Z"]]);
  assert.deepEqual(await watched("Plain Show"), [["501", "2026-03-03T10:00:00.000Z"]]);
});

test("a removed title is not imported again from a Plex copy that differs only in punctuation", async () => {
  const watchlist = await import("../server/src/utils/personalWatchlistRepository.js");
  const { processWatchlistQueue, runWatchlistSync } = await import("../server/src/utils/personalWatchlistSync.js");
  const config = {
    plex: { baseUrl: "https://plex.example", accountToken: "token" },
    watchlistSync: { enabled: true, providers: { plex: { enabled: true, representation: "native", writeEnabled: true, publishConfirmedAt: 1 } } },
  };
  const originalFetch = globalThis.fetch;
  const writes = [];
  let items = [];
  globalThis.fetch = async (url, options = {}) => {
    if (options.method && options.method !== "GET") writes.push(String(url));
    return new Response(JSON.stringify({ MediaContainer: { Metadata: items, totalSize: items.length } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const plex = (ratingKey, title) => ({ type: "movie", ratingKey, title, year: 2016 });
  const listed = () => watchlist.listCanonicalWatchlist().map((media) => media.title).sort();
  const read = async () => {
    assert.equal((await runWatchlistSync({ mode: "reconcile", config })).ok, true);
    await processWatchlistQueue({ config, provider: "plex" });
  };
  const local = { type: "movie", title: "君の名は。", year: 2016 };

  try {
    watchlist.applyWatchlistMutation(local, "present", { config: {}, origin: "local" });
    items = [plex("jp-1", "君の名は")];
    await read();
    assert.deepEqual(listed(), ["君の名は。"]);

    watchlist.applyWatchlistMutation(local, "absent", { config, origin: "local" });
    for (let pass = 0; pass < 3; pass += 1) await read();
    assert.deepEqual(listed(), []);
    assert.deepEqual(writes, [], "Plex's differently spelled copy is not changed");

    // Taken off Plex and added there again, it is a new addition.
    items = [plex("other", "Other")];
    await read();
    items = [plex("other", "Other"), plex("jp-1", "君の名は")];
    await read();
    assert.deepEqual(listed(), ["Other", "君の名は"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
