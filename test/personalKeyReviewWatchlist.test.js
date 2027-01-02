import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

// Review of items 196 and 202, findings 3 to 5: same-named titles on the watchlist.
makeTempDataDir("plekt-review-watchlist-");

const { db } = await import("../server/src/db.js");
const watchlist = await import("../server/src/utils/personalWatchlistRepository.js");
const { runWatchlistSync, processWatchlistQueue } = await import("../server/src/utils/personalWatchlistSync.js");

test.after(() => db.close());

const config = {
  plex: { baseUrl: "https://plex.example", accountToken: "token" },
  watchlistSync: { enabled: true, providers: { plex: { enabled: true, representation: "native", writeEnabled: true, publishConfirmedAt: 1 } } },
};
const clear = () => db.exec("DELETE FROM personal_watchlist; DELETE FROM personal_watchlist_mutations; DELETE FROM personal_watchlist_sync_queue; DELETE FROM personal_watchlist_provider_items;");
const listed = () => watchlist.listCanonicalWatchlist().map((row) => `${row.title}|${row.tmdb_id || row.imdb_id}`).sort();
const queuedRemovals = () => db.prepare("SELECT media_key FROM personal_watchlist_sync_queue WHERE desired_state='absent'").pluck().all();

test("a removal without ids removes neither same-named film, also when one kept its title key", () => {
  for (const title of ["東京物語", "The Thing"]) {
    clear();
    const bare = { type: "movie", title };
    watchlist.applyWatchlistMutation(bare, "present", { config });
    watchlist.applyWatchlistMutation({ ...bare, tmdb_id: "18148" }, "present", { config });
    watchlist.applyWatchlistMutation({ ...bare, tmdb_id: "99999" }, "present", { config });
    const both = [`${title}|18148`, `${title}|99999`];
    assert.deepEqual(listed(), both);

    assert.equal(watchlist.removeWatchlistAfterCompletedWatch(bare, { config }).removed, false);
    assert.equal(watchlist.recordProviderWatchlistRemoval(bare, { provider: "plex", config }).removed, false);
    watchlist.applyWatchlistMutation(bare, "absent", { config });
    watchlist.applyWatchlistMutation(bare, "present", { config });
    assert.deepEqual(listed(), both);
    assert.deepEqual(queuedRemovals(), []);

    // The film's own id still names it.
    assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ ...bare, tmdb_id: "18148" }, { config }).removed, true);
    assert.deepEqual(listed(), [`${title}|99999`]);
  }
});

test("one film that kept its title key after it got an id is still removed by name", () => {
  clear();
  watchlist.applyWatchlistMutation({ type: "movie", title: "東京物語" }, "present");
  watchlist.applyWatchlistMutation({ type: "movie", title: "東京物語", tmdb_id: "18148" }, "present");
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ type: "movie", title: "東京物語" }).removed, true);
  assert.deepEqual(listed(), []);
});

const suspiria1977 = { type: "movie", title: "Suspiria", tmdb_id: "11906", year: 1977, release_date: "1977-02-01" };
const suspiria2018 = { type: "movie", title: "Suspiria", imdb_id: "tt1034415", year: 2018, release_date: "2018-10-26" };

test("films of one name, years apart, stay apart when their ids are of different kinds", () => {
  clear();
  watchlist.applyWatchlistMutation(suspiria1977, "present", { config });
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch(suspiria2018, { config }).removed, false);
  assert.equal(watchlist.recordProviderWatchlistRemoval(suspiria2018, { provider: "plex", config }).removed, false);
  assert.equal(watchlist.getCanonicalWatchlist(suspiria2018), null);
  assert.deepEqual(queuedRemovals(), []);
  watchlist.applyWatchlistMutation(suspiria2018, "present", { config });
  const both = ["Suspiria|11906", "Suspiria|tt1034415"];
  assert.deepEqual(listed(), both);

  // Without an id or a year it could be either film.
  const bare = { type: "movie", title: "Suspiria" };
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch(bare, { config }).removed, false);
  watchlist.applyWatchlistMutation(bare, "absent", { config });
  assert.deepEqual(listed(), both);
  // Its year names one of them.
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ ...bare, year: 2018 }, { config }).removed, true);
  assert.deepEqual(listed(), ["Suspiria|11906"]);
});

test("release dates a year apart are still one film", () => {
  clear();
  watchlist.applyWatchlistMutation({ type: "movie", title: "Heat", tmdb_id: "949", release_date: "1995-12-15" }, "present");
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ type: "movie", title: "Heat", imdb_id: "tt0113277", release_date: "1996-02-02" }).removed, true);
});

test("a completed show is removed by name whatever year its last episode aired", () => {
  clear();
  watchlist.applyWatchlistMutation({ type: "tv", title: "Severance", tmdb_id: "95396", release_date: "2022-02-17" }, "present");
  const finished = { type: "episode", show_title: "Severance", season: 2, episode: 10, release_date: "2025-03-20", showCompleted: true };
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch(finished).removed, true);
});

// A Plex account watchlist holding `titles`; every write it is asked for is kept.
async function plexCycle(titles) {
  const writes = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || "GET";
    if (method !== "GET") { writes.push(`${method} ${new URL(url).pathname}`); return new Response(null, { status: 204 }); }
    const Metadata = titles.map(([ratingKey, title]) => ({ type: "movie", ratingKey, title, guid: `plex://movie/${ratingKey}` }));
    return new Response(JSON.stringify({ MediaContainer: { totalSize: Metadata.length, Metadata } }), { headers: { "content-type": "application/json" } });
  };
  try {
    await runWatchlistSync({ mode: "reconcile", config });
    await processWatchlistQueue({ config, provider: "plex" });
  } finally {
    globalThis.fetch = originalFetch;
  }
  return writes;
}

test("a title Plex spells with other punctuation is not added again and its removal there removes nothing", async () => {
  clear();
  db.exec("DELETE FROM personal_watchlist_sync_runs");
  watchlist.applyWatchlistMutation({ type: "movie", title: "君の名は。" }, "present", { config });
  const heat = ["plex-heat", "Heat"];
  assert.deepEqual(await plexCycle([heat, ["plex-kimi", "君の名は"]]), []);
  assert.deepEqual(db.prepare("SELECT status FROM personal_watchlist_sync_queue WHERE media_key LIKE 'movie:title:u.%'").pluck().all(), ["succeeded"]);
  for (let read = 0; read < 2; read += 1) await plexCycle([heat]);
  assert.deepEqual(watchlist.listCanonicalWatchlist().map((row) => row.title).sort(), ["Heat", "君の名は。"]);
});

test("a Plex item that is another listed title's does not stand for its punctuation variant", async () => {
  clear();
  db.exec("DELETE FROM personal_watchlist_sync_runs");
  watchlist.applyWatchlistMutation({ type: "movie", title: "けいおん!" }, "present");
  await plexCycle([["plex-one", "けいおん!"]]);
  watchlist.applyWatchlistMutation({ type: "movie", title: "けいおん!!" }, "present", { config });
  await plexCycle([["plex-one", "けいおん!"]]);
  const status = db.prepare("SELECT status, media_json FROM personal_watchlist_sync_queue").all()
    .filter((row) => JSON.parse(row.media_json).title === "けいおん!!").map((row) => row.status);
  const added = db.prepare("SELECT COUNT(*) FROM personal_watchlist_activity WHERE details LIKE '%already present%' AND media_json LIKE '%けいおん!!%'").pluck().get();
  assert.equal(added, 0, `not treated as already on Plex (${status.join(",")})`);
});
