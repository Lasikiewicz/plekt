import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { mediaKeyFor } from "../server/src/utils/mediaRecordIdentity.js";

makeTempDataDir("plekt-title-matching-");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { leaveOutTitles, leftOutTitleReason, isSameTitle } = await import("../server/src/utils/leftOutTitles.js");
const { targetCacheKeys } = await import("../server/src/utils/syncConnectionRouting.js");
const { recordOutboundPlayedMarks, isRecentOutboundPlayedEcho } = await import("../server/src/utils/syncOrchestrator.js");
const trackers = await import("../server/src/utils/trackerConnectionRepo.js");
const { applyUnwatchedTransition, applyWatchedTransition } = await import("../server/src/utils/watchStateTransitions.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleDuplicateWatchCleanup } = await import("../server/src/routes/repeatWatches.js");
const { restoreHistoryRowForIssue } = await import("../server/src/routes/syncAttention.js");
const { createRewatchRun } = await import("../server/src/utils/rewatchState.js");
const { rewatchEpisodesFor, rewatchShowTitleKey } = await import("../server/src/utils/rewatchShield.js");

// One title as two servers punctuate it.
const SAME = [
  ["君の名は。", "君の名は"],
  ["けいおん!", "けいおん!!"],
];
// Different titles.
const APART = [
  ["東京物語", "七人の侍"],
  ["Bão", "Bảo"],
  ["!!!", "???"],
];
const at = (minutes) => new Date(Date.UTC(2026, 9, 1, 12, minutes)).toISOString();
const movie = (title) => ({ type: "movie", media_type: "movie", title });
const episode = (show) => ({ type: "episode", media_type: "episode", title: show + " - S01E01", showTitle: show, show_title: show, season: 1, episode: 1 });

const TABLES = ["watch_history", "playstate", "left_out_titles", "rewatch_runs", "loop_keys", "tracker_write_intents", "tracker_item_state", "tracker_play_history", "tracker_connections", "show_merge_history"];
function clear() {
  for (const table of TABLES) db.prepare("DELETE FROM " + table).run();
  bumpDataVersion();
}

function watched(id, media, minutes = 0, ids = {}) {
  const show = media.show_title || null;
  db.prepare(
    `INSERT INTO watch_history (id,title,title_lower,media_type,media_key,watched_at,source,sync_action,show_title,show_title_lower,season,episode,imdb_id,tmdb_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,'manual','watched',?,?,?,?,?,?,1,1)`
  ).run(id, media.title, media.title.toLowerCase(), media.media_type, mediaKeyFor({ ...media, ...ids }), at(minutes),
    show, show?.toLowerCase() ?? null, media.season ?? null, media.episode ?? null, ids.imdb_id ?? null, ids.tmdb_id ?? null);
  bumpDataVersion();
}

const rows = () => db.prepare("SELECT * FROM watch_history ORDER BY id").all();
const listed = async () => (await repo.listRecentTrackedWatchRows()).map((row) => row.id).sort();

const KINDS = [["film", movie], ["episode", episode]];
const provider = { provider: "emby", connectionId: "c" };
const sharedKeys = (a, b) => targetCacheKeys(a, provider).filter((key) => targetCacheKeys(b, provider).includes(key));
const row = (id) => db.prepare("SELECT * FROM watch_history WHERE id = ?").get(id);

for (const [kind, make] of KINDS) {
  for (const [first, second] of SAME) {
    const label = kind + " " + first + " and " + second;

    test(label + ": recognised as one title", async () => {
      clear();
      watched("a", make(first), 0);
      assert.equal(repo.findWatchedByAnyMediaKeySync(make(second))?.id, "a");
      watched("b", make(second), 5);
      assert.equal((await listed()).length, 1);
      assert.deepEqual(repo.sameEventDuplicateIds(), ["b"]);
      assert.equal(repo.dispatchGroupsForRows(rows()).length, 1);
      assert.notDeepEqual(sharedKeys(make(first), make(second)), []);
      const shelf = kind === "film" ? await repo.queryMovies() : await repo.getCachedShows();
      assert.equal(shelf.length, 1);
    });
  }

  for (const [first, second] of APART) {
    const label = kind + " " + first + " and " + second;

    test(label + ": kept apart", async () => {
      clear();
      watched("a", make(first), 0);
      assert.equal(repo.findWatchedByAnyMediaKeySync(make(first))?.id, "a");
      assert.equal(repo.findWatchedByAnyMediaKeySync(make(second)), null);
      watched("b", make(second), 5);
      assert.deepEqual(await listed(), ["a", "b"]);
      assert.deepEqual(repo.sameEventDuplicateIds(), []);
      assert.equal(repo.dispatchGroupsForRows(rows()).length, 2);
      assert.deepEqual(sharedKeys(make(first), make(second)), []);
      assert.notDeepEqual(sharedKeys({ ...make(first), ids: { tmdb: "1" } }, make(first)), []);
      const shelf = kind === "film" ? await repo.queryMovies() : await repo.getCachedShows();
      assert.equal(shelf.length, 2);
    });
  }

  for (const [first, second] of SAME) {
    test(kind + " " + first + ": arriving from two servers is stored once, sent once and its echo is dropped", async () => {
      clear();
      const realFetch = globalThis.fetch;
      globalThis.fetch = async () => { throw new Error("offline test"); };
      try {
        trackers.saveTrackerConnection({ provider: "trakt", remoteUserId: "account-a", accessToken: "test", refreshToken: "test", accessTokenExpiresAt: Date.now() + 3600000 });
        const config = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
        const arrive = (title, source) => ({ ...make(title), mediaType: make(title).type, ids: {}, isValid: true, source, watched_at: at(0) });
        const one = await applyWatchedTransition(arrive(first, "emby"), config, createLoopStore(), { trackDispatch: false });
        assert.equal(one.inserted, true);
        const two = await applyWatchedTransition(arrive(second, "jellyfin"), config, createLoopStore(), { trackDispatch: false });
        assert.equal(two.inserted, false);
        assert.equal(two.alreadyWatched, true);
        assert.equal(rows().length, 1);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tracker_write_intents WHERE action = 'watched'").get().n, 1);

        const loopStore = createLoopStore();
        await recordOutboundPlayedMarks(arrive(first, "emby"), ["jellyfin"], loopStore);
        assert.equal(await isRecentOutboundPlayedEcho(arrive(second, "jellyfin"), "jellyfin", loopStore), true);
        assert.equal(await isRecentOutboundPlayedEcho(arrive("七人の侍", "jellyfin"), "jellyfin", loopStore), false);
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    test(kind + " " + first + ": unwatching it leaves the stored " + second + " as it is", async () => {
      clear();
      watched("a", make(first), 0);
      watched("b", make(second), 60);
      const before = row("b");
      const config = { plex: { disabled: true }, emby: { disabled: true }, jellyfin: { disabled: true } };
      await applyUnwatchedTransition({ ...make(first), mediaType: make(first).type, ids: {}, isValid: true, source: "emby" }, config, createLoopStore(), { trackDispatch: false });
      assert.deepEqual(row("b"), before);
    });
  }
}

test("a second watch of the same punctuation-only title is still one event", async () => {
  clear();
  watched("a", movie("!!!"), 0);
  watched("b", movie("!!!"), 5);
  assert.equal((await listed()).length, 1);
  assert.deepEqual(repo.sameEventDuplicateIds(), ["b"]);
});

test("ASCII titles that differ only in punctuation are matched as before", async () => {
  clear();
  watched("a", movie("A!"), 0);
  watched("b", movie("A"), 5);
  assert.equal((await listed()).length, 1);
  assert.equal(repo.findWatchedByAnyMediaKeySync(movie("A?"))?.media_type, "movie");
});

test("deleting the listed watch date leaves the other punctuation stored", async () => {
  clear();
  watched("a", movie("けいおん!"), 0);
  watched("b", movie("けいおん!!"), 5);
  await repo.deleteWatchDate("a");
  assert.deepEqual(rows().map((entry) => entry.id), ["b"]);
});

test("a same-named film with an ID does not pull the other title into one film's watch dates or deletion", async () => {
  clear();
  watched("a", movie("けいおん!"), 0);
  watched("b", movie("けいおん!!"), 60);
  watched("c", movie("けいおん!!"), 120, { tmdb_id: "7" });
  assert.deepEqual(repo.siblingWatchRowsFor(row("a")).map((entry) => entry.id).filter((id) => id === "b"), []);
  await repo.deleteMovieByWatchId("a");
  assert.deepEqual(rows().map((entry) => entry.id).filter((id) => id === "b"), ["b"]);
});

test("deleting a show leaves the other punctuation's episodes", async () => {
  clear();
  watched("a", episode("けいおん!"), 0);
  watched("b", episode("けいおん!!"), 60);
  await repo.deleteShowByWatchId("a");
  assert.deepEqual(rows().map((entry) => entry.id), ["b"]);
});

test("merging a show does not move the other punctuation's episodes", async () => {
  clear();
  watched("a", episode("けいおん!"), 0);
  watched("b", episode("けいおん!!"), 60);
  // Rows without a show title are found by name, not by the exact lookup.
  db.prepare("UPDATE watch_history SET show_title = NULL, show_title_lower = NULL").run();
  const before = row("b");
  const merged = await repo.mergeShows("けいおん!", "Other Show");
  assert.equal(merged.merged, 1);
  assert.equal(row("a").show_title, "Other Show");
  assert.deepEqual(row("b"), before);
});

test("mapping a season does not rewrite the other punctuation's episodes", async () => {
  clear();
  watched("a", episode("けいおん!"), 0);
  watched("b", episode("けいおん!!"), 60);
  const before = row("b");
  const result = await repo.setTraktEpisodeMatch({ showTitle: "けいおん!", traktTmdbId: "1", sourceSeason: 1, targetSeason: 2 });
  assert.equal(result.updatedRows, 1);
  assert.deepEqual(row("b"), before);
});

test("the split unwatch repair does not delete an unwatch of the other punctuation", async () => {
  clear();
  watched("a", episode("けいおん!!"), 0);
  watched("b", episode("けいおん!"), 60);
  db.prepare("UPDATE watch_history SET sync_action = 'unwatched', updated_at = 2 WHERE id = 'b'").run();
  assert.equal((await repo.repairSplitIdentityUnwatches()).repaired, 0);
  assert.ok(row("b"));

  // Control: the same name under two keys is still repaired.
  clear();
  watched("a", episode("けいおん!"), 0, { tmdb_id: "9" });
  watched("b", episode("けいおん!"), 60);
  db.prepare("UPDATE watch_history SET sync_action = 'unwatched', updated_at = 2 WHERE id = 'b'").run();
  assert.equal((await repo.repairSplitIdentityUnwatches()).repaired, 1);
});

test("a Sync Activity retry picks the row with its own title", () => {
  clear();
  watched("a", movie("けいおん!"), 0);
  assert.equal(restoreHistoryRowForIssue({ type: "movie", sourceTitle: "けいおん!!" }), null);
  watched("b", movie("けいおん!!"), 60);
  assert.equal(restoreHistoryRowForIssue({ type: "movie", sourceTitle: "けいおん!!" })?.id, "b");
});

test("repeat watch cleanup does not remove the other punctuation", async () => {
  const flag = { source: "plex", ingest_path: "plex_notification", event: "notification.viewstate", played_flag: true };
  const play = { source: "plex", ingest_path: "live_session", event: "playback.complete" };
  const film = async (title, watchedAt, provenance) => (await repo.insertWatchRecord({ title, media_type: "movie", watched_at: watchedAt, source: "plex", watch_provenance: provenance })).id;
  const cleanup = async () => {
    const headers = { "x-api-key": AUTH.apiKey, "content-type": "application/json" };
    const res = { status() { return res; }, set() { return res; }, setHeader() { return res; }, send() {}, json() {}, end() {} };
    await handleDuplicateWatchCleanup({ method: "POST", headers, get: (name) => headers[name.toLowerCase()] || "", query: {}, body: Buffer.from(JSON.stringify({ mediaType: "movie" })) }, res);
  };
  clear();
  await film("けいおん!", "2024-01-01T20:00:00.000Z", play);
  const other = await film("けいおん!!", "2024-02-01T00:00:00.000Z", flag);
  const own = await film("けいおん!", "2024-03-01T00:00:00.000Z", flag);
  await cleanup();
  assert.ok(row(other), "the other punctuation stays");
  assert.ok(!row(own), "the same title's false repeat is still removed");
});

test("the metadata refresh list keeps the stored titles apart", async () => {
  for (const [first, second] of [...SAME, ...APART]) {
    clear();
    watched("a", movie(first), 0);
    watched("b", movie(second), 5);
    watched("c", episode(first), 10);
    watched("d", episode(second), 15);
    const items = await repo.listLibraryItemsForRefresh();
    assert.deepEqual(items.map((item) => item.mediaType).sort(), ["movie", "movie", "tv", "tv"], first);
  }
});

test("leaving a title out of a server covers its other punctuation, not another title", () => {
  // A title without letters is never left out by name, only by server item.
  for (const [first, second] of [...SAME, ...APART.slice(0, 2)]) {
    const same = SAME.some((pair) => pair[0] === first);
    clear();
    leaveOutTitles([{ ...provider, ...movie(first) }]);
    assert.ok(leftOutTitleReason(movie(first), provider), first);
    assert.equal(Boolean(leftOutTitleReason(movie(second), provider)), same, second);
    assert.equal(isSameTitle(movie(first), movie(second)), same, second);
  }
});

test("a rewatch claims its show under other punctuation, not another show", () => {
  for (const [first, second] of [...SAME, ...APART]) {
    clear();
    createRewatchRun({
      requestId: "shield",
      scope: "show",
      show: { key: "title:" + first, title: first, titleKey: rewatchShowTitleKey(first) },
      episodes: [{ key: mediaKeyFor(episode(first)), title: first + " - S01E01", season: 1, episode: 1 }],
      targets: [],
    });
    assert.equal(rewatchEpisodesFor(episode(first)).length, 1, first);
    assert.equal(rewatchEpisodesFor(episode(second)).length, SAME.some((pair) => pair[0] === first) ? 1 : 0, second);
  }
});

test("an import on the same day is a duplicate under other punctuation only", async () => {
  const { tautulliRecordHistoryContext } = await import("../server/src/utils/tautulliImport.js");
  const record = (title) => ({ ...movie(title), watched_at: at(1), sync_action: "watched" });
  for (const [first, second] of [...SAME, ...APART]) {
    const history = [{ ...record(first), id: "a" }];
    // A title without letters is never matched by name here, as before.
    if (first !== "!!!") assert.ok(tautulliRecordHistoryContext(record(first), history).nearest, first);
    assert.equal(Boolean(tautulliRecordHistoryContext(record(second), history).nearest), SAME.some((pair) => pair[0] === first), second);
  }
});

test("a review finds the progress of a show cached under its recognised name", async () => {
  clear();
  const { rebuildShowProgressCache } = await import("../server/src/utils/showProgressCache.js");
  const reviews = await import("../server/src/utils/manualWatchReview.js");
  const show = "東京 物語";
  watched("a", episode(show), 0);
  await rebuildShowProgressCache();
  reviews.enqueueManualWatchReview({ ...episode(show), title: show + " - S01E02", episode: 2, source: "emby", ids: {} }, { observedWatchedAt: at(5) });
  const [review] = reviews.listPendingManualWatchReviews();
  assert.equal(review.watch_context?.show?.watched_count, 1, JSON.stringify(review.watch_context?.show));
});
