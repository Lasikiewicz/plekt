import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// The narrowed reads of titleCandidates.js and sourceMismatch.js against the full
// reads they replaced, which stay here as the reference: after the caller's own
// comparison both must give the same rows in the same order.
makeTempDataDir("plekt-title-candidates-");
const { db } = await import("../server/src/db.js");
const { canonicalTitleKey, canonicalShowTitleKey, showTitleFrom } = await import("../server/src/utils/mediaRecordIdentity.js");
const candidates = await import("../server/src/utils/titleCandidates.js");
const { episodeRowsAtCoordinate } = await import("../server/src/utils/historyTargetedReads.js");
const { newestShowWatches, checkIncomingEpisodeSourceMismatch, sourceMismatchRunCount } = await import("../server/src/utils/sourceMismatch.js");
const { setShowSeasonSource } = await import("../server/src/utils/seasonSource.js");
const { storedTitle } = await import("../server/src/utils/companion/titleRows.js");
const repo = await import("../server/src/utils/dataRepo.js");
test.after(() => db.close());

let seed = 7;
const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) / 2 ** 24; };
const pick = (list) => list[Math.floor(random() * list.length)];

const ADVERSARIAL = [
  "The Office", "The Office (US)", "The Office (2005)", "the  office", "THE-OFFICE", "The Office!", "The\u00a0Office", "\u00a0The Office", "“The Office”", "...The Office", "The Offices", "Office", "Of The Office",
  "Moana", "&#77;oana", "&#x4d;oana", "&#X4D;oana", "&#38;#x4d;oana", "&amp;#77;oana", "&ap&#111;s;Moana", "&quot;Moana&quot;", "&apos;Moana", "& Moana", "&Moana", "&amp; Moana", "Moana&", "M&#111;ana", "\u0000Moana", "Moa\u0000na",
  "Tom & Jerry", "Tom &amp; Jerry", "Tom and Jerry", "Tom: Jerry", "Tom:\u00a0Jerry", "Tom\nJerry", "Tom_Jerry", "Tom%Jerry",
  "Pokémon", "Pokemon", "Poke\u0301mon", "&#80;okémon", "Élite", "&#201;lite", "élite", "\u212aevin", "Kevin", "İstanbul", "istanbul", "ΑΣ", "ας", "東京", "東京 (2020)",
  "1984", "1984 (1984)", "(2024)", "&#50;4", "24", "24 (2001)", "", " ", "!!!", "&amp;", "&#33;", "Unknown Show", "S01E01", "Season", "Ludwig", "Ludwig (2024)", "Ludwig (2024) ", "Ludwig (2024) (2025)", "Ludwig(2024)", "X".repeat(60_000),
  "Mission Impossible Part One", "Mission Impossible Part 1", "Mission Impossible - Part I", "Part One", "Part 1", "Pt Two", "Pt. 2",
];
const WORDS = ["The", "the", "Office", "A", "Moon", "moon", "24", "é", "&amp;", "&#77;", "&", "-", " - ", ":", "'", "&apos;s", "\u00a0", "(2024)", "(1999)", "Part", "One", "S01E01", "Season 1", "!", "東", "K", "\u212a", "_", "%", "."];
const randomTitle = () => Array.from({ length: 1 + Math.floor(random() * 5) }, () => pick(WORDS)).join(pick(["", " ", " "]));
const TITLES = [...ADVERSARIAL, ...Array.from({ length: 1200 }, randomTitle)];
const EPISODE_PARTS = ["", " - S01E01", " - S01E01 - The One", "  -  s1e1", " - Season 1 - Pilot", " - Pilot", " (2024) - S01E01"];
const ID = [null, "", "1", "2", "3"];
const IMDB = [null, "", "tt1", "TT1", "Tt2", "tT3", "tt4", "1"];

const insertHistory = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, sync_action, media_key, show_title, show_title_lower, episode_title, created_at, updated_at)
  VALUES (@id, @title, @title_lower, @media_type, @watched_at, 'plex', @imdb, @tmdb, @tvdb, @season, @episode, @sync_action, @id, @show_title, @show_title_lower, @episode_title, 1, 1)`);
const insertPlaystate = db.prepare(`INSERT INTO playstate (media_key, title, title_lower, media_type, state, imdb_id, tmdb_id, tvdb_id, season, episode, updated_at)
  VALUES (@id, @title, @title_lower, 'episode', 'watched', @imdb, @tmdb, @tvdb, 1, 1, @updated_at)`);
const lower = (value) => (value === null ? null : value.toLowerCase());
let next = 0;
function add(values = {}) {
  next += 1;
  const row = {
    id: `row-${next}`, media_type: "movie", title: null, show_title: null, episode_title: null, season: null, episode: null, imdb: pick(IMDB), tmdb: pick(ID), tvdb: pick(ID),
    sync_action: random() < 0.85 ? "watched" : "unwatched", watched_at: pick([null, "", "2024-01-01T00:00:00.000Z", "2024-01-02T00:00:00.000Z", "2023-05-05T00:00:00.000Z"]), ...values,
  };
  // An old or restored row can hold a lower-case title that does not match its title.
  insertHistory.run({ title_lower: random() < 0.9 ? lower(row.title) : pick([null, "stale"]), show_title_lower: lower(row.show_title), ...row });
  return row.id;
}
db.transaction(() => {
  for (const title of [null, ...TITLES]) {
    add({ title });
    const part = pick(EPISODE_PARTS);
    const episodeTitle = title === null ? null : title + part;
    add({ media_type: "episode", title: episodeTitle, show_title: pick([null, "", title, title]), season: 1, episode: 1 });
    add({ media_type: "episode", title: episodeTitle, show_title: pick([null, title]), season: pick([0, null]), episode: 1 });
    insertPlaystate.run({ id: `state-${next}`, title: episodeTitle, title_lower: lower(episodeTitle), imdb: pick(IMDB), tmdb: pick(ID), tvdb: pick(ID), updated_at: pick([1, 2, null]) });
  }
})();

const all = (sql, ...args) => db.prepare(sql).all(...args);
const rowId = (row) => row.id ?? row.media_key;
const same = (narrowed, full, label) => assert.deepEqual(narrowed.map(rowId), full.map(rowId), label);
const LOOKUPS = [...new Set([...ADVERSARIAL, ...TITLES.slice(-300)])];
const movies = all("SELECT * FROM watch_history WHERE media_type = 'movie'");

test("a movie title finds the rows the full movie read finds, in its order", () => {
  let found = 0;
  for (const title of LOOKUPS) {
    const key = canonicalTitleKey(title);
    if (!key) continue;
    const match = (row) => canonicalTitleKey(row.title) === key;
    const full = movies.filter(match);
    found += full.length;
    same(candidates.movieRowsForTitleKey(key).filter(match), full, JSON.stringify(title.slice(0, 80)));
  }
  assert.ok(found > 500);
});

test("a movie title with a spelled-out part number keeps every spelling", () => {
  for (const title of ["Mission Impossible Part One", "Part One", "Pt Two", "Moana"]) {
    const anchor = { id: "none", media_type: "movie", type: "movie", title, ids: {} };
    const words = canonicalTitleKey(title).replace("one", "1").replace("two", "2");
    const spelled = (row) => canonicalTitleKey(row.title).replace(/\bone$|\bi$/, "1").replace(/\btwo$/, "2") === words;
    same(candidates.movieRowsForTitleKey(words, { rewordedKey: true }).filter(spelled), movies.filter(spelled), title);
    assert.ok(repo.findLatestWatchedByAnyMediaKeySync(anchor) === null || spelled(repo.findLatestWatchedByAnyMediaKeySync(anchor)));
  }
});

test("a movie looked up by title or id finds the rows the full movie read finds", () => {
  let fallbacks = 0;
  for (const title of LOOKUPS) {
    const ids = { imdb: pick([...IMDB, "tt", "nm1"]), tmdb: pick([...ID, 2, "abc"]), tvdb: pick(ID) };
    const key = canonicalShowTitleKey(title);
    const sharesId = (row) => ["imdb", "tmdb", "tvdb"].some((name) => ids[name] && String(row[`${name}_id`] ?? "").toLowerCase() === String(ids[name]).toLowerCase());
    const match = (row) => sharesId(row) || canonicalShowTitleKey(row.title) === key;
    const narrowed = candidates.movieRowsForTitleKeyOrIds(key, ids);
    if (narrowed === null) { fallbacks += 1; continue; }
    same(narrowed.filter(match), movies.filter(match), JSON.stringify([title.slice(0, 80), ids]));
  }
  assert.ok(fallbacks > 0 && fallbacks < LOOKUPS.length / 2);
  assert.equal(candidates.movieRowsForTitleKeyOrIds("", { tmdb: "1" }), null);
  assert.ok(storedTitle({ type: "movie", title: "No Such Film", ids: { imdb: "TT4" } }).watches.length > 0);
});

test("an episode number finds the rows of a show that the full read finds, in its order", () => {
  const watched = all("SELECT * FROM watch_history WHERE media_type = 'episode' AND season = 1 AND episode = 1 AND sync_action = 'watched'");
  const every = all("SELECT * FROM watch_history WHERE media_type = 'episode' AND season = 1 AND episode = 1");
  const states = all("SELECT * FROM playstate WHERE media_type = 'episode' AND season = 1 AND episode = 1");
  const special = episodeRowsAtCoordinate(0, 1);
  assert.ok(special.some((row) => row.season === null));
  for (const title of LOOKUPS) {
    const key = canonicalShowTitleKey(title);
    const byShow = (row) => canonicalShowTitleKey(row.show_title) === key;
    same(candidates.watchedEpisodeRowsForShowKey(1, 1, key).filter(byShow), watched.filter(byShow), title.slice(0, 80));
    const shownKey = canonicalShowTitleKey(showTitleFrom(title));
    const byTitle = (row) => canonicalShowTitleKey(showTitleFrom(row.show_title || row.title || "")) === shownKey;
    same(candidates.episodeRowsForShowKey(1, 1, shownKey).filter(byTitle), every.filter(byTitle), title.slice(0, 80));
    same(episodeRowsAtCoordinate(0, 1, shownKey).filter(byTitle), special.filter(byTitle), title.slice(0, 80));
    const ids = { imdb_id: pick(IMDB), tmdb_id: pick(ID), tvdb_id: pick(ID) };
    const byTitleOrId = (row) => Object.keys(ids).some((name) => ids[name] && row[name] === ids[name]) || canonicalShowTitleKey(showTitleFrom(row.title)) === shownKey;
    same(candidates.playstateRowsForShowKey(1, 1, shownKey, ids).filter(byTitleOrId), states.filter(byTitleOrId), title.slice(0, 80));
  }
});

test("a title lookup reads its own initial, also in a table SQLite has statistics for", () => {
  const plan = () => all(`EXPLAIN QUERY PLAN ${candidates.MOVIES_FOR_TITLE_KEY_SQL}`, { initial: "m", pattern: "%moana%" }).map((step) => step.detail).filter((detail) => /SEARCH|SCAN/.test(detail));
  for (const statistics of [false, true]) {
    if (statistics) db.exec("ANALYZE");
    assert.deepEqual(plan().filter((detail) => !/idx_watch_history_movie_retry_title|INTEGER PRIMARY KEY/.test(detail)), []);
  }
  db.exec("DROP TABLE sqlite_stat1; CREATE TABLE IF NOT EXISTS stat_reset (id); DROP TABLE stat_reset");
});

test("a new watch is found by the next lookup, and one renamed before an unwatch is judged by the newest row", () => {
  assert.equal(repo.findWatchedByAnyMediaKeySync({ type: "movie", title: "Read-After Write", ids: {} }), null);
  const id = add({ title: "Read:\u00a0After Write", sync_action: "watched", imdb: null, tmdb: null, tvdb: null });
  assert.equal(repo.findWatchedByAnyMediaKeySync({ type: "movie", title: "Read-After Write", ids: {} }).id, id);
  const show = { type: "episode", season: 8, episode: 8, ids: {} };
  add({ media_type: "episode", title: "Renamed - S08E08", show_title: "Renamed", season: 8, episode: 8, sync_action: "watched", watched_at: "2024-01-01T00:00:00.000Z" });
  assert.equal(repo.historyShowsWatchedSync({ ...show, showTitle: "Renamed (2024)" }), true);
  const unwatch = add({ media_type: "episode", title: "Renamed (2024) - S08E08", show_title: null, season: 8, episode: 8, sync_action: "unwatched", watched_at: "2024-02-01T00:00:00.000Z" });
  db.prepare("UPDATE watch_history SET created_at = 5, updated_at = 5 WHERE id = ?").run(unwatch);
  assert.equal(repo.historyShowsWatchedSync({ ...show, showTitle: "Renamed" }), false);
});

test("the newest 500 watches of a show are the same rows in the same order", () => {
  const reference = db.prepare(`SELECT id FROM watch_history WHERE media_type='episode' AND sync_action='watched'
    AND ((@tmdb <> '' AND tmdb_id=@tmdb) OR (@tvdb <> '' AND tvdb_id=@tvdb)) ORDER BY watched_at DESC LIMIT 500`);
  for (const tmdb of ["", "1", "2", "3", "none"]) for (const tvdb of ["", "1", "2", "3", "none"]) {
    same(newestShowWatches({ tmdb, tvdb }), reference.all({ tmdb, tvdb }), `${tmdb}:${tvdb}`);
  }
  assert.equal(newestShowWatches({ tmdb: "1", tvdb: "2" }).length, 500);
});

test("a run asks another source once per show, and a finished run is forgotten", async (t) => {
  add({ media_type: "episode", title: "Numbered - S01E52 - Showdown", show_title: "Numbered", episode_title: "Showdown", season: 1, episode: 52, tmdb: "900", tvdb: "901", sync_action: "watched" });
  setShowSeasonSource("901", "tmdb", { rowNumbering: "tmdb" });
  let lookups = 0;
  const check = (runKey, values = {}) => checkIncomingEpisodeSourceMismatch({ type: "episode", season: 1, episode: 35, episodeTitle: "Showdown", ids: { tmdb: "900", tvdb: "901" }, ...values }, {
    runKey, loadTvdbSeasonEpisodes: async () => { lookups += 1; return { episodes: [] }; },
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const before = sourceMismatchRunCount();
  const first = await check("run-1");
  assert.deepEqual(first, { status: "no_match" });
  assert.equal(await check("run-1", { episodeTitle: "" }), first, "a decided show answers before the title is looked at");
  for (let index = 0; index < 20; index += 1) await check(`other-${index}`);
  assert.equal(lookups, 21);
  for (let minutes = 0; minutes < 180; minutes += 50) { t.mock.timers.tick(50 * 60_000); await check("run-1"); }
  assert.equal(lookups, 21, "a run in use keeps its answer however long it takes");
  await check("run-2");
  assert.equal(sourceMismatchRunCount(), 2);
  assert.ok(before <= 1);
});
