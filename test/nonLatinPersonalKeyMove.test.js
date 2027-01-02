import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";
import { fakeProvider } from "./playlistFakes.js";

// Moving stored ratings, watchlist, playlist, Up Next and artwork keys off the
// old a-to-z slug (bug 196): nothing is lost and nothing is sent again.
makeTempDataDir("non-latin-personal-move-");

const { db } = await import("../server/src/db.js");
const { rekeyTitleKeys, undoTitleKeys } = await import("../server/src/utils/rekeyTitleKeys.js");
const { personalMediaKey } = await import("../server/src/utils/personalMediaKey.js");
const watchlist = await import("../server/src/utils/personalWatchlistRepository.js");
const watchlistSync = await import("../server/src/utils/personalWatchlistSync.js");
const ratingSync = await import("../server/src/utils/personalRatingSync.js");
const { pushPlaylist } = await import("../server/src/utils/playlistPushEngine.js");
const { createUpNextDismissalFilter } = await import("../server/src/utils/upNextDismissals.js");
const { createDroppedTitleFilter } = await import("../server/src/utils/droppedTitles.js");

const originalFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = originalFetch;
  db.close();
});

const STORY = "東京物語";
const SAMURAI = "七人の侍";
const BALL = "ドラゴンボールZ";
const keyOf = (title, type = "movie") => personalMediaKey({ media_type: type, title });
const config = {
  plex: { baseUrl: "https://plex.example", accountToken: "token" },
  emby: { baseUrl: "https://emby.example", apiKey: "key", userId: "user" },
  watchlistSync: { enabled: true, providers: { plex: { enabled: true, representation: "native", writeEnabled: true, publishConfirmedAt: 1 } } },
  ratingSync: { enabled: true, providers: { emby: "bidirectional" } },
};

function insert(table, row) {
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((name) => `@${name}`).join(",")})`).run(row);
}

const media = (title, type = "movie", extra = {}) => JSON.stringify({ media_key: extra.media_key, media_type: type, title, ...extra });

function watchlistScope() {
  const scope = watchlist.watchlistProviderScope("plex", config, config.watchlistSync.providers.plex);
  return { provider: "plex", connection_id: scope.connectionId, remote_scope_key: scope.remoteScopeKey, representation: scope.representation };
}

// The rows version 2.8.0 stored: every fully non-Latin film under one key, and a
// mixed title under the scrap of it that the slug kept.
function seed() {
  const scope = watchlistScope();
  const row = { media_type: "movie", created_at: 100, updated_at: 200 };
  insert("personal_watchlist", { ...row, media_key: "movie:title:", title: SAMURAI });
  insert("personal_watchlist", { ...row, media_key: "movie:title:heat", title: "Heat" });
  for (const [id, key, title, revision, superseded] of [
    ["m1", "movie:title:", STORY, 1, 150], ["m2", "movie:title:", SAMURAI, 2, null], ["m3", "movie:title:heat", "Heat", 3, null],
  ]) {
    insert("personal_watchlist_mutations", { id, media_key: key, media_json: media(title, "movie", { media_key: key }), desired_state: "present", origin: "local", reason: "manual_add", canonical_revision: revision, created_at: revision, superseded_at: superseded, tombstone: 0 });
  }
  db.prepare("UPDATE personal_watchlist_meta SET revision = 3 WHERE id = 1").run();
  for (const [key, title, item, revision] of [["movie:title:", SAMURAI, "plex-samurai", 2], ["movie:title:heat", "Heat", "plex-heat", 3]]) {
    insert("personal_watchlist_provider_items", { ...scope, media_key: key, media_json: media(title, "movie", { media_key: key }), provider_item_id: item, remote_state: "present", managed_by_plembfin: 1, sync_status: "synced", updated_at: 200 });
    insert("personal_watchlist_sync_queue", { ...scope, media_key: key, media_json: media(title, "movie", { media_key: key }), desired_state: "present", operation: "add", intent_id: `intent-${item}`, canonical_revision: revision, status: "succeeded", created_at: 100, updated_at: 200 });
  }
  insert("personal_watchlist_provider_items", { ...scope, media_key: "movie:title:", media_json: media(STORY, "movie", { media_key: "movie:title:" }), provider_item_id: "plex-story", remote_state: "present", managed_by_plembfin: 1, sync_status: "synced", updated_at: 150 });

  const rating = { media_type: "movie", rating: 8, created_at: 100, updated_at: 200 };
  insert("personal_ratings", { ...rating, media_key: "movie:title:z", title: BALL });
  insert("personal_ratings", { ...rating, media_key: "movie:title:", title: SAMURAI });
  insert("personal_ratings", { ...rating, media_key: "movie:title:heat", title: "Heat" });
  for (const [key, title] of [["movie:title:z", BALL], ["movie:title:", SAMURAI], ["movie:title:heat", "Heat"]]) {
    insert("personal_rating_sources", { provider: "emby", connection_id: "", media_key: key, media_json: media(title, "movie", { media_key: key }), remote_rating: 8, remote_state: "rated", sync_status: "synced" });
  }
  // A push that has not gone yet, and an observation of a title whose rating was
  // saved over.
  insert("personal_rating_sync_queue", { provider: "trakt", connection_id: "", media_key: "movie:title:z", media_json: media(BALL, "movie", { media_key: "movie:title:z" }), desired_state: "rated", desired_rating: 8, source: "manual", intent_id: "rate-ball", status: "pending", created_at: 100, updated_at: 200 });
  insert("personal_rating_sources", { provider: "trakt", connection_id: "", media_key: "movie:title:", media_json: media(STORY, "movie", { media_key: "movie:title:" }), remote_rating: 10, remote_state: "rated", sync_status: "synced" });

  insert("personal_lists", { id: "list", name: "List", created_at: 100, updated_at: 100 });
  insert("personal_list_targets", { list_id: "list", provider: "emby", created_at: 100, updated_at: 100 });
  [["movie:title:", STORY], ["movie:title:z", BALL], ["movie:title:heat", "Heat"]].forEach(([key, title], position) => {
    insert("personal_list_items", { list_id: "list", media_key: key, media_type: "movie", title, position, created_at: 100, updated_at: 100 });
  });
  insert("personal_lists", { id: "shows", name: "Shows", created_at: 100, updated_at: 100 });
  insert("personal_list_items", { list_id: "shows", media_key: "tv:title:", media_type: "tv", title: SAMURAI, position: 0, created_at: 100, updated_at: 100 });
  insert("personal_list_item_exclusions", { list_id: "shows", media_key: "tv:title:", season: 1, episode: 2, origin: "manual", excluded_at: 100 });

  insert("up_next_dismissals", { id: "d1", media_type: "episode", title: `${BALL} - S01E02`, show_title: BALL, season: 1, episode: 2, dismissed_at: 100, media_key: "episode:1:2:title:-z-s01e02",
    aliases_json: JSON.stringify(["episode|title:z|s:1|e:2", "show:title:z", "coordinate:z:s1:e2", "legacy:episode:1:2:title:-z-s01e02", "native:plex:99"]) });
  insert("up_next_dismissals", { id: "d2", media_type: "episode", show_title: "Heat", season: 1, episode: 1, dismissed_at: 100, aliases_json: JSON.stringify(["show:title:heat", "coordinate:heat:s1:e1", "episode|title:heat|s:1|e:1"]) });
  insert("up_next_manual_shows", { id: "title:z", title: BALL, added_at: 100, updated_at: 100 });
  insert("dropped_titles", { id: "gone", media_type: "show", title: BALL, aliases_json: JSON.stringify(["show:title:z"]), dropped_at: 100, updated_at: 100 });
  insert("media_artwork", { identity_key: "movie:title:z", media_type: "movie", title: BALL, poster_url: "/api/tmdb-poster?path=z", updated_at: 100 });
  insert("season_artwork", { identity_key: "movie:title:z", season_number: 1, poster_url: "/api/tmdb-poster?path=s", updated_at: 100 });
}

const TABLES = ["personal_ratings", "personal_rating_sources", "personal_rating_sync_queue", "personal_watchlist", "personal_watchlist_mutations", "personal_watchlist_provider_items", "personal_watchlist_sync_queue", "personal_watchlist_activity", "personal_lists", "personal_list_targets", "personal_list_items", "personal_list_item_exclusions", "personal_list_item_availability", "personal_list_entry_ledger", "up_next_dismissals", "up_next_manual_shows", "dropped_titles", "media_artwork", "season_artwork"];
const KEY_COLUMNS = ["media_key", "media_json", "aliases_json", "identity_key", "remote_state"];
const dump = () => Object.fromEntries(TABLES.map((table) => [table, db.prepare(`SELECT rowid AS rid,* FROM ${table} ORDER BY rowid`).all()]));
const withoutKeys = (snapshot) => Object.fromEntries(Object.entries(snapshot).map(([table, rows]) => [table, rows.map((row) => Object.fromEntries(
  Object.entries(row).filter(([name]) => !KEY_COLUMNS.includes(name) && !(table === "up_next_manual_shows" && name === "id"))))]));
const column = (table, name, where = "1") => db.prepare(`SELECT ${name} FROM ${table} WHERE ${where} ORDER BY rowid`).pluck().all();

function clear() {
  for (const table of [...TABLES].reverse()) db.exec(`DELETE FROM ${table}`);
  db.exec("DROP TABLE IF EXISTS title_key_log");
}

// One playlist app that remembers what it was asked to change.
const emby = fakeProvider("emby");
const ids = { [STORY]: "emby-story", [BALL]: "emby-ball", Heat: "emby-heat", [SAMURAI]: "emby-samurai" };
const deps = { client: () => emby.client, resolveItemId: async (_provider, _config, row) => ids[row.title] || "" };

test("the move keeps every row, follows child rows and sends nothing again", async () => {
  clear();
  seed();
  await pushPlaylist("list", { config, deps });
  const before = dump();
  const sent = emby.state.calls.length;

  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET" });
    const body = String(url).includes("emby")
      ? { Items: [BALL, SAMURAI, "Heat"].map((Name, at) => ({ Id: `e${at}`, Name, Type: "Movie", ProviderIds: {}, UserData: { Rating: 8 } })), TotalRecordCount: 3 }
      : { MediaContainer: { totalSize: 2, Metadata: [["plex-samurai", SAMURAI], ["plex-heat", "Heat"]].map(([ratingKey, title]) => ({ type: "movie", ratingKey, title, guid: `plex://movie/${ratingKey}` })) } };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  assert.ok(rekeyTitleKeys(db).changed > 0);
  assert.equal(calls.length, 0, "the move is plain SQL");

  assert.deepEqual(withoutKeys(dump()), withoutKeys(before), "no row, date, status or rating changed");
  assert.deepEqual(column("personal_watchlist", "media_key"), [keyOf(SAMURAI), "movie:title:heat"]);
  // One old key, one history: it all follows the listed film, so no older record is sent.
  assert.deepEqual(column("personal_watchlist_mutations", "media_key"), [keyOf(SAMURAI), keyOf(SAMURAI), "movie:title:heat"]);
  assert.deepEqual(column("personal_watchlist_provider_items", "media_key"), [keyOf(SAMURAI), "movie:title:heat", keyOf(STORY)]);
  assert.deepEqual(column("personal_watchlist_sync_queue", "media_key"), [keyOf(SAMURAI), "movie:title:heat"]);
  assert.equal(JSON.parse(column("personal_watchlist_sync_queue", "media_json")[0]).media_key, keyOf(SAMURAI));
  assert.deepEqual(column("personal_ratings", "media_key"), [keyOf(BALL), keyOf(SAMURAI), "movie:title:heat"]);
  assert.deepEqual(column("personal_rating_sources", "media_key"), [keyOf(BALL), keyOf(SAMURAI), "movie:title:heat", keyOf(STORY)]);
  // The rating that was saved over is read as new at the next check.
  assert.deepEqual(column("personal_rating_sources", "remote_state"), ["rated", "rated", "rated", "unknown"]);
  assert.deepEqual(column("personal_list_items", "media_key"), [keyOf(STORY), keyOf(BALL), "movie:title:heat", keyOf(SAMURAI, "tv")]);
  assert.deepEqual(column("personal_list_item_exclusions", "media_key"), [keyOf(SAMURAI, "tv")]);
  for (const table of ["personal_list_item_availability", "personal_list_entry_ledger"]) {
    assert.deepEqual(column(table, "media_key").sort(), column("personal_list_items", "media_key", "list_id='list'").sort(), table);
  }
  assert.deepEqual(db.pragma("foreign_key_check"), []);

  const filter = createUpNextDismissalFilter();
  const card = (show_title, season = 1, episode = 2) => ({ media_type: "episode", show_title, title: `${show_title} - S01E02`, season, episode });
  assert.equal(filter.isDismissed(card(BALL)), true);
  assert.equal(filter.isDismissed(card("デジモンZ")), false, "a card hidden by the shared key comes back");
  assert.ok(JSON.parse(column("up_next_dismissals", "aliases_json", "id='d1'")[0]).includes("native:plex:99"));
  assert.equal(column("up_next_dismissals", "aliases_json", "id='d2'")[0], before.up_next_dismissals[1].aliases_json);
  const droppedFilter = createDroppedTitleFilter();
  assert.equal(droppedFilter.isDropped({ media_type: "show", title: BALL }), true);
  assert.equal(droppedFilter.isDropped({ media_type: "show", title: "デジモンZ" }), false);
  assert.match(column("up_next_manual_shows", "id")[0], /^title:u\./);
  assert.match(column("media_artwork", "identity_key")[0], /^movie:title:u\./);
  assert.equal(column("season_artwork", "identity_key")[0], column("media_artwork", "identity_key")[0]);

  // A full cycle with the stubbed servers: nothing is written to any of them.
  watchlist.reconcileWatchlistQueueForConfig(config);
  assert.deepEqual(column("personal_watchlist_sync_queue", "status"), ["succeeded", "succeeded"]);
  await watchlistSync.runWatchlistSync({ mode: "reconcile", config });
  await watchlistSync.processWatchlistQueue({ config, provider: "plex" });
  await ratingSync.runRatingSync({ providers: ["emby"], config, drain: false });
  await pushPlaylist("list", { config, deps });
  assert.deepEqual(calls.filter((call) => call.method !== "GET"), []);
  assert.deepEqual(column("personal_watchlist_sync_queue", "status"), ["succeeded", "succeeded"]);
  assert.deepEqual(column("personal_rating_sync_queue", "intent_id"), ["rate-ball"], "only the write that was already waiting");
  assert.equal(column("personal_ratings", "rating").length, 3);
  assert.deepEqual(emby.state.calls.slice(sent).filter(([name]) => !name.startsWith("fetch")), []);

  assert.equal(rekeyTitleKeys(db).changed, 0, "a second run changes nothing");
});

test("a failed move rolls back, and the newest move can be undone", () => {
  clear();
  seed();
  const before = dump();
  db.exec("CREATE TEMP TRIGGER stop_move BEFORE UPDATE ON up_next_manual_shows BEGIN SELECT RAISE(ABORT, 'stopped'); END");
  assert.throws(() => rekeyTitleKeys(db), /Changes rolled back/);
  db.exec("DROP TRIGGER temp.stop_move");
  assert.deepEqual(dump(), before);
  assert.ok(rekeyTitleKeys(db).changed > 0);
  undoTitleKeys(db);
  assert.deepEqual(dump(), before);
});

test("a row whose new key is taken stays, with the history under it", () => {
  clear();
  const row = { media_type: "movie", created_at: 100, updated_at: 200 };
  for (const key of ["movie:title:", keyOf(STORY)]) {
    insert("personal_watchlist", { ...row, media_key: key, title: STORY });
    insert("personal_ratings", { ...row, media_key: key, title: STORY, rating: 5 });
  }
  insert("personal_watchlist_mutations", { id: "m1", media_key: "movie:title:", media_json: media(STORY), desired_state: "present", origin: "local", reason: "manual_add", canonical_revision: 1, created_at: 1, tombstone: 0 });
  const before = dump();
  rekeyTitleKeys(db);
  assert.deepEqual(dump(), before);
});

test("a film's row that took another film's data gets the key its ids name", () => {
  clear();
  const row = { media_type: "movie", created_at: 100, updated_at: 200 };
  insert("personal_watchlist", { ...row, media_key: "movie:tmdb:18148", title: SAMURAI, tmdb_id: "346" });
  insert("personal_watchlist_mutations", { id: "m1", media_key: "movie:tmdb:18148", media_json: media(SAMURAI, "movie", { media_key: "movie:tmdb:18148", tmdb_id: "346" }), desired_state: "present", origin: "local", reason: "manual_add", canonical_revision: 1, created_at: 1, tombstone: 0 });
  rekeyTitleKeys(db);
  assert.deepEqual(column("personal_watchlist", "media_key"), ["movie:tmdb:346"]);
  assert.deepEqual(column("personal_watchlist_mutations", "media_key"), ["movie:tmdb:346"]);
});

test("a backup from before the move, merged in afterwards, lists a title once and keeps one history", async () => {
  const { importCollectionBatch } = await import("../server/src/utils/backup.js");
  clear();
  const listed = { media_type: "movie", title: STORY, created_at: 100 };
  const mutation = { media_json: media(STORY), desired_state: "present", origin: "local", reason: "manual_add", canonical_revision: 1, created_at: 1, tombstone: 0 };
  insert("personal_watchlist", { ...listed, media_key: keyOf(STORY), updated_at: 300 });
  insert("personal_watchlist_mutations", { id: "m1", media_key: keyOf(STORY), ...mutation });
  importCollectionBatch("personalWatchlist", [{ id: "movie:title:", data: { ...listed, updated_at: 200 } }]);
  importCollectionBatch("personalWatchlistMutations", [{ id: "m1", data: { ...mutation, media_key: "movie:title:" } }]);
  assert.deepEqual(column("personal_watchlist", "media_key"), [keyOf(STORY)]);
  assert.deepEqual(column("personal_watchlist", "updated_at"), [300], "the newer row stays");
  assert.deepEqual([...new Set(column("personal_watchlist_mutations", "media_key"))], [keyOf(STORY)]);

  // The other way round: the backup's row is the newer one.
  importCollectionBatch("personalWatchlist", [{ id: "movie:title:", data: { ...listed, updated_at: 400 } }]);
  assert.deepEqual(column("personal_watchlist", "media_key"), [keyOf(STORY)]);
  assert.deepEqual(column("personal_watchlist", "updated_at"), [400]);

  // A removal the backup remembers under the old key joins the listed title,
  // which stays listed: the restore never turns it into a removal.
  importCollectionBatch("personalWatchlistMutations", [{ id: "old-removal", data: { ...mutation, media_key: "movie:title:", desired_state: "absent", canonical_revision: 1, tombstone: 1 } }]);
  assert.deepEqual([...new Set(column("personal_watchlist_mutations", "media_key"))], [keyOf(STORY)]);
  assert.deepEqual(watchlist.listLatestWatchlistMutations().map((row) => row.desired_state), ["present"]);

  // A whole restore from before the move ends on the current keys.
  importCollectionBatch("personalWatchlist", [{ id: "movie:title:", data: { ...listed, updated_at: 200 } }], { reset: true });
  assert.deepEqual(column("personal_watchlist", "media_key"), [keyOf(STORY)]);
  importCollectionBatch("personalWatchlistMutations", [{ id: "m1", data: { ...mutation, media_key: "movie:title:" } }], { reset: true });
  assert.deepEqual([...new Set(column("personal_watchlist_mutations", "media_key"))], [keyOf(STORY)]);
  assert.deepEqual(watchlist.listLatestWatchlistMutations().map((row) => row.desired_state), ["present"]);
});

test("personal sections restored from a backup from before the move come back on the current keys", async () => {
  const { replacePersonalSections } = await import("../server/src/utils/personalSectionTables.js");
  clear();
  seed();
  const rows = (table) => db.prepare(`SELECT * FROM ${table}`).all();
  const personal = {
    ratings: { personal_ratings: rows("personal_ratings") },
    watchlist: { personal_watchlist: rows("personal_watchlist"), personal_watchlist_mutations: rows("personal_watchlist_mutations") },
    lists: { personal_lists: rows("personal_lists"), personal_list_items: rows("personal_list_items"), personal_list_item_exclusions: rows("personal_list_item_exclusions") },
    upNext: { up_next_dismissals: rows("up_next_dismissals"), up_next_manual_shows: rows("up_next_manual_shows") },
  };
  clear();
  db.transaction(() => {
    replacePersonalSections(db, personal);
    rekeyTitleKeys(db, { bulk: true });
  })();
  assert.deepEqual(column("personal_ratings", "media_key"), [keyOf(BALL), keyOf(SAMURAI), "movie:title:heat"]);
  assert.deepEqual(column("personal_watchlist", "media_key"), [keyOf(SAMURAI), "movie:title:heat"]);
  assert.deepEqual(column("personal_watchlist_mutations", "media_key"), [keyOf(SAMURAI), keyOf(SAMURAI), "movie:title:heat"]);
  assert.deepEqual(column("personal_list_item_exclusions", "media_key"), [keyOf(SAMURAI, "tv")]);
  assert.match(column("up_next_manual_shows", "id")[0], /^title:u\./);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});
