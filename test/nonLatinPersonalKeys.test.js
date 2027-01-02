import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

import { makeTempDataDir } from "./helpers.js";

// Bugs 196 and 202: ratings, watchlist, playlists and Up Next built title keys
// that dropped non-Latin letters, and the watchlist matched titles by name even
// when both carried provider ids.
makeTempDataDir("non-latin-personal-");

const { db } = await import("../server/src/db.js");
const watchlist = await import("../server/src/utils/personalWatchlistRepository.js");
const { personalWatchlistMediaKey } = await import("../server/src/utils/personalWatchlistIdentity.js");
const ratings = await import("../server/src/utils/personalRatingRepository.js");
const { personalRatingMediaKey } = await import("../server/src/utils/personalRatingIdentity.js");
const { personalMediaKey } = await import("../server/src/utils/personalMediaKey.js");
const { canonicalUpNextKey, mergeUpNextCandidates, normalizeUpNextCandidate } = await import("../server/src/utils/upNextIdentity.js");
const dismissals = await import("../server/src/utils/upNextDismissals.js");
const manual = await import("../server/src/utils/upNextManual.js");
const dropped = await import("../server/src/utils/droppedTitles.js");
const artwork = await import("../server/src/utils/mediaArtwork.js");
const { titleAndYearMatch } = await import("../server/src/utils/watchlistAdapterUtils.js");

test.after(() => db.close());

const story = { type: "movie", title: "東京物語", tmdb_id: "18148", year: 1953 };
const samurai = { type: "movie", title: "七人の侍", tmdb_id: "346", year: 1954 };
const oldThing = { type: "movie", title: "The Thing", tmdb_id: "1091", year: 1982 };
const newThing = { type: "movie", title: "The Thing", tmdb_id: "60935", year: 2011 };

const titles = () => watchlist.listCanonicalWatchlist().map((row) => `${row.title}|${row.tmdb_id}`).sort();
const clearWatchlist = () => db.exec("DELETE FROM personal_watchlist; DELETE FROM personal_watchlist_mutations;");

test("ordinary ASCII personal keys are byte for byte unchanged", () => {
  for (const [title, slug] of [["The Thing", "the-thing"], ["Mission: Impossible", "mission-impossible"], ["  Se7en  ", "se7en"], ["Richmond’s Got Talent", "richmond-s-got-talent"], ["Ludwig (2024)", "ludwig-2024"]]) {
    assert.equal(personalWatchlistMediaKey({ type: "movie", title }), `movie:title:${slug}`);
    assert.equal(personalMediaKey({ media_type: "movie", title }), `movie:title:${slug}`);
    assert.equal(personalRatingMediaKey({ media_type: "movie", title }), `movie:title:${slug}`);
  }
  assert.equal(manual.manualUpNextShowKey({ title: "Ludwig (2024)" }), "title:ludwig");
  assert.equal(canonicalUpNextKey({ media_type: "movie", title: "Heat", year: 1995 }), "movie|title:heat|year:1995");
});

test("titles outside a to z keep their own key in every personal store", () => {
  for (const [left, right] of [["東京物語", "七人の侍"], ["ドラゴンボールZ", "デジモンZ"], ["Сталкер", "Солярис"], ["기생충", "올드보이"], ["Pokémon", "Pok Mon"]]) {
    for (const key of [
      (title) => personalWatchlistMediaKey({ type: "movie", title }),
      (title) => personalMediaKey({ media_type: "movie", title }),
      (title) => personalMediaKey({ media_type: "episode", show_title: title, season: 1, episode: 1 }),
      (title) => personalRatingMediaKey({ media_type: "movie", title }),
      (title) => personalRatingMediaKey({ media_type: "episode", show_title: title, season: 1, episode: 1 }),
      (title) => manual.manualUpNextShowKey({ title }),
      (title) => canonicalUpNextKey({ media_type: "episode", show_title: title, season: 1, episode: 1 }),
      (title) => canonicalUpNextKey({ media_type: "movie", title, year: 1990 }),
    ]) {
      assert.notEqual(key(left), key(right), `${left} and ${right}`);
    }
  }
});

test("watchlist: two Japanese films with their own ids stay two entries", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation(story, "present");
  watchlist.applyWatchlistMutation(samurai, "present");
  assert.deepEqual(titles(), ["七人の侍|346", "東京物語|18148"]);
});

test("watchlist: watching or removing one film never removes another", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation(story, "present");
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch(samurai).removed, false);
  assert.equal(watchlist.recordCompletedWatchRemoval({ media_type: "movie", ...samurai, watched_at: new Date().toISOString() }), null);
  assert.equal(watchlist.recordProviderWatchlistRemoval(samurai, { provider: "plex" }).removed, false);
  watchlist.applyWatchlistMutation(samurai, "absent");
  assert.deepEqual(titles(), ["東京物語|18148"]);
});

test("watchlist: two English films of one name with different ids stay apart", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation(oldThing, "present");
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch(newThing).removed, false);
  assert.equal(watchlist.getCanonicalWatchlist(newThing), null);
  watchlist.applyWatchlistMutation(newThing, "present");
  assert.deepEqual(titles(), ["The Thing|1091", "The Thing|60935"]);
  // A record without ids could be either film, so it removes neither.
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ type: "movie", title: "The Thing" }).removed, false);
  assert.equal(titles().length, 2);
  watchlist.applyWatchlistMutation(newThing, "absent");
  assert.deepEqual(titles(), ["The Thing|1091"]);
});

test("watchlist: a name alone still matches as it did for English titles", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation({ type: "movie", title: "Mission: Impossible", tmdb_id: "954" }, "present");
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ type: "movie", title: "Mission Impossible" }).removed, true);
});

test("watchlist: punctuation is recognised but only the exact stored name is removed", () => {
  clearWatchlist();
  watchlist.applyWatchlistMutation({ type: "movie", title: "君の名は。" }, "present");
  assert.ok(watchlist.getCanonicalWatchlist({ type: "movie", title: "君の名は" }));
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ type: "movie", title: "君の名は" }).removed, false);
  const again = watchlist.applyWatchlistMutation({ type: "movie", title: "君の名は" }, "present", { origin: "plex" });
  assert.equal(again.duplicate, true);
  assert.deepEqual(titles(), ["君の名は。|"]);
  assert.equal(watchlist.removeWatchlistAfterCompletedWatch({ type: "movie", title: "君の名は。" }).removed, true);
});

test("a server item filed under another film's record is never removed by it", async () => {
  clearWatchlist();
  const { processWatchlistQueue } = await import("../server/src/utils/personalWatchlistSync.js");
  const config = {
    plex: { baseUrl: "https://plex.example", accountToken: "token" },
    watchlistSync: { enabled: true, providers: { plex: { enabled: true, representation: "native", writeEnabled: true, publishConfirmedAt: 1 } } },
  };
  watchlist.applyWatchlistMutation(samurai, "present", { config });
  const scope = watchlist.watchlistProviderScope("plex", config, config.watchlistSync.providers.plex);
  db.exec("DELETE FROM personal_watchlist_provider_items; DELETE FROM personal_watchlist_sync_queue;");
  watchlist.upsertProviderWatchlistItem({ ...scope, media: { ...samurai, media_key: "movie:tmdb:346" }, providerItemId: "plex-story", providerIds: { tmdb: "18148" } });
  watchlist.applyWatchlistMutation(samurai, "absent", { config });
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); return new Response(null, { status: 204 }); };
  try {
    await processWatchlistQueue({ config, provider: "plex" });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls.filter((url) => url.includes("removeFromWatchlist")), []);
});

test("the Plex lookup never picks a film with other ids or other letters", () => {
  assert.equal(titleAndYearMatch({ title: "किताब" }, { title: "कताब" }), false);
  assert.equal(titleAndYearMatch({ title: "!!!" }, { title: "???" }), false);
  assert.equal(titleAndYearMatch({ title: "Mission: Impossible" }, { title: "Mission Impossible" }), true);
  assert.equal(titleAndYearMatch({ title: "The Thing", tmdb_id: "1091" }, { title: "The Thing", tmdb_id: "60935" }), false);
});

test("ratings without ids, and episode ratings of two shows, stay separate", () => {
  db.exec("DELETE FROM personal_ratings");
  ratings.upsertCanonicalPersonalRating({ media_type: "movie", title: "東京物語" }, 9);
  ratings.upsertCanonicalPersonalRating({ media_type: "movie", title: "七人の侍" }, 5);
  assert.equal(ratings.findCanonicalPersonalRating({ media_type: "movie", title: "東京物語" }).rating, 9);
  const episode = (show_title, extra = {}) => ({ media_type: "episode", title: "E1", show_title, season: 1, episode: 1, ...extra });
  ratings.upsertCanonicalPersonalRating(episode("ドラゴンボールZ"), 8);
  assert.equal(ratings.findCanonicalPersonalRating(episode("デジモンZ")), null);
  ratings.upsertCanonicalPersonalRating(episode("Doctor Who", { show_tmdb_id: "121" }), 7);
  assert.equal(ratings.findCanonicalPersonalRating(episode("Doctor Who", { show_tmdb_id: "57243" })), null);
  assert.ok(ratings.findCanonicalPersonalRating(episode("Doctor Who")));
});

test("rating one episode does not delete the same-named other show's rating", () => {
  db.exec("DELETE FROM personal_ratings");
  const episode = (id) => ({ media_type: "episode", title: "E1", show_title: "Doctor Who", show_tmdb_id: id, season: 1, episode: 1 });
  ratings.upsertCanonicalPersonalRating(episode("121"), 7);
  ratings.deleteEpisodeRatingAliases({ ...episode("57243"), tmdb_id: "57243" });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_ratings").get().c, 1);
  ratings.deleteEpisodeRatingAliases({ ...episode("121"), tmdb_id: "121" });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM personal_ratings").get().c, 0);
});

test("a write is never aimed at another show's rating source", () => {
  db.exec("DELETE FROM personal_rating_sources");
  const media = (id) => ({ media_type: "episode", title: "E1", show_title: "Doctor Who", show_tmdb_id: id, tmdb_id: id, season: 1, episode: 1 });
  ratings.upsertRatingSourceObservation({ provider: "plex", media: media("121"), providerItemId: "old-show", remoteRating: 6, remoteState: "rated" });
  const find = ratings.createTraktEpisodeSourceLookup();
  assert.equal(find("plex", { ...media("57243"), media_key: "episode:tmdb:57243:s1e1" }), null);
});

test("Up Next: removing one title-only show leaves the other, and two titles never share a card", () => {
  db.exec("DELETE FROM up_next_dismissals");
  const card = (show_title) => ({ media_type: "episode", show_title, title: `${show_title} - S01E01`, season: 1, episode: 1 });
  dismissals.recordUpNextDismissal(card("ドラゴンボールZ"), { queueAutoSync: false });
  const filter = dismissals.createUpNextDismissalFilter();
  assert.equal(filter.isDismissed(card("ドラゴンボールZ")), true);
  assert.equal(filter.isDismissed(card("デジモンZ")), false);
  const merged = mergeUpNextCandidates([card("ドラゴンボールZ"), card("デジモンZ")].map((item) => normalizeUpNextCandidate({ ...item, source: "plex" })));
  assert.equal(merged.length, 2);
});

test("Up Next: names that differ only in punctuation are one card", () => {
  const row = (source, show_title) => ({ source, queue_kind: "next_up", media_type: "episode", show_title, title: `${show_title} - S01E01`, season: 1, episode: 1 });
  assert.equal(mergeUpNextCandidates([row("plex", "けいおん。"), row("emby", "けいおん")]).length, 1);
});

test("Up Next: a show outside a to z without ids can be added by hand", () => {
  db.exec("DELETE FROM up_next_manual_shows");
  assert.ok(manual.upsertManualUpNextShow({ title: "孤独のグルメ" }));
  assert.ok(manual.upsertManualUpNextShow({ title: "深夜食堂" }));
  assert.equal(manual.listManualUpNextShows().length, 2);
});

test("dropping one title leaves the other", () => {
  db.exec("DELETE FROM dropped_titles");
  dropped.dropTitle({ media_type: "show", title: "ドラゴンボールZ" }, { sync: false });
  const filter = dropped.createDroppedTitleFilter();
  assert.equal(filter.isDropped({ media_type: "show", title: "ドラゴンボールZ" }), true);
  assert.equal(filter.isDropped({ media_type: "show", title: "デジモンZ" }), false);
});

test("a poster saved for one title is not shown for another", () => {
  db.exec("DELETE FROM media_artwork; DELETE FROM season_artwork;");
  artwork.saveCanonicalPoster({ media_type: "movie", title: "ドラゴンボールZ" }, "/api/tmdb-poster?path=z.jpg");
  artwork.saveCanonicalSeasonPoster({ media_type: "tv", title: "ドラゴンボールZ" }, 1, "/api/tmdb-poster?path=s1.jpg");
  assert.equal(artwork.getCanonicalPosterUrl({ media_type: "movie", title: "デジモンZ" }), "");
  assert.equal(artwork.getSavedSeasonPosterUrls({ media_type: "tv", title: "デジモンZ" }).size, 0);
});

test("the browser compares names the way the server keys them", async () => {
  const { exactTitleName, recognisedTitleName } = await import("../public/modules/title-match.js");
  const slug = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const names = ["東京物語", "七人の侍", "君の名は。", "君の名は", "Pokémon", "Pokemon", "ＡＢＣ", "ABC", "けいおん!", "けいおん!!", "$", "!!!", "Mission: Impossible", "Mission Impossible", ""];
  for (const left of names) {
    for (const right of names) {
      assert.equal(
        exactTitleName(left, slug) === exactTitleName(right, slug),
        personalMediaKey({ media_type: "movie", title: left }) === personalMediaKey({ media_type: "movie", title: right }),
        `${left} / ${right}`,
      );
    }
  }
  assert.equal(recognisedTitleName("君の名は。", slug), recognisedTitleName("君の名は", slug));

  const { upNextCoordinateDismissalKey, manualShowMatches } = await import("../public/modules/up-next-shared.js");
  const card = (show_title) => ({ media_type: "episode", show_title, season: 1, episode: 1 });
  assert.notEqual(upNextCoordinateDismissalKey(card("ドラゴンボールZ")), upNextCoordinateDismissalKey(card("デジモンZ")));
  assert.equal(manualShowMatches({ title: "ドラゴンボールZ" }, { title: "デジモンZ" }), false);

  const { episodesInPlaylist } = await import("../public/modules/playlist-episode-picker.js");
  const list = { items: [{ media_type: "episode", show_title: "ドラゴンボールZ", season: 1, episode: 1 }] };
  assert.equal(episodesInPlaylist(list, { title: "デジモンZ" }).size, 0);
  assert.equal(episodesInPlaylist(list, { title: "ドラゴンボールZ" }).size, 1);

  const { samePersonalEntry } = await import("../public/modules/personal-media.js");
  const entry = { media_key: "movie:title:u.0123456789abcdef0123456789abcdef", media_type: "movie", title: "東京物語" };
  assert.equal(samePersonalEntry(entry, { media_type: "movie", title: "東京物語" }), true);
  assert.equal(samePersonalEntry(entry, { media_type: "movie", title: "七人の侍" }), false);
});
