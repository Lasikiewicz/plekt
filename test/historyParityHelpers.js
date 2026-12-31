// A small, messy watch history and random changes to it, from one seed. Used to
// compare what the warm history caches answer with a build from scratch.

export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const COLUMNS = ["id", "title", "title_lower", "media_type", "watched_at", "source", "imdb_id", "tmdb_id", "tvdb_id", "season", "episode",
  "poster_url", "sync_action", "sync_dispatch_telemetry", "watch_provenance", "media_key", "show_title", "show_title_lower", "episode_title", "created_at", "updated_at"];
const DAY = 86_400_000;
const START = Date.parse("2025-03-01T20:00:00.000Z");

// Same-title series with different ids, a show without ids, episode-level ids,
// ids in another case, and one show long enough to fill the preview on its own.
const SHOWS = [
  { title: "Scrubs", tmdb: "4556", tvdb: "76156", imdb: "tt0285403" },
  { title: "Scrubs", tmdb: "990001", tvdb: "990002", imdb: "tt9900001" },
  { title: "No Ids" },
  { title: "Ludwig (2024)", tvdb: "430001" },
  { title: "Ludwig", tmdb: "430002" },
  { title: "Long Binge", tmdb: "777", imdb: "tt0000777" },
  { title: "Episode Ids", episodeIds: true },
];
const MOVIES = [
  { title: "Film One", imdb: "tt0000001", tmdb: "11" }, { title: "Film One", imdb: "TT0000001" }, { title: "Film One" },
  { title: "Remake", tmdb: "21" }, { title: "Remake", tmdb: "22" }, { title: "Remake" }, { title: "Poster Only", poster: "https://image.example/p/one.jpg?w=1" },
];
const SOURCES = ["plex", "plex", "emby", "jellyfin", "manual", "trakt_import", "netflix_import", "companion_netflix"];

export function createHistoryFixture(db, seed) {
  const random = seededRandom(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const chance = (part) => random() < part;
  const insert = db.prepare(`INSERT INTO watch_history (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((name) => `@${name}`).join(", ")})`);
  let next = 0;

  function row(overrides = {}) {
    next += 1;
    const isMovie = chance(0.3);
    const item = isMovie ? pick(MOVIES) : pick(SHOWS);
    const season = isMovie ? null : chance(0.03) ? null : 1 + Math.floor(random() * 2);
    const episode = isMovie ? null : 1 + Math.floor(random() * 8);
    const at = START + Math.floor(random() * 40) * (DAY / 4);
    const source = pick(SOURCES);
    const created = source.endsWith("_import") && chance(0.5) ? at + 1000 : START + 60 * DAY + next * 1000;
    // Many rows share a date exactly, some have none and some hold a word.
    const watchedAt = chance(0.03) ? null : chance(0.02) ? "unknown" : new Date(at).toISOString();
    const library = chance(0.08);
    return {
      id: `row-${String(next).padStart(5, "0")}`,
      title: isMovie ? item.title : `${item.title} - S0${season ?? 0}E0${episode}`,
      media_type: isMovie ? "movie" : "episode",
      watched_at: watchedAt, source,
      imdb_id: item.imdb && chance(0.8) ? item.imdb : null,
      tmdb_id: item.episodeIds ? `ep${season}${episode}` : item.tmdb && chance(0.8) ? item.tmdb : null,
      tvdb_id: item.tvdb && chance(0.7) ? item.tvdb : null,
      season, episode,
      poster_url: item.poster || (chance(0.2) ? `https://image.example/${next}.jpg` : null),
      sync_action: chance(0.12) ? "unwatched" : "watched",
      sync_dispatch_telemetry: library ? "Watch event fetched from Plex library history" : "Dispatch status: success",
      watch_provenance: JSON.stringify({
        version: 1, source, ingest_path: source.endsWith("_import") ? "historical_import" : "plex_webhook", confidence: "exact",
        event: library ? "library_history" : "media.scrobble", user: library && chance(0.5) ? "" : "viewer",
        source_timestamp: watchedAt || "", captured_at: new Date(created).toISOString(),
      }),
      media_key: `${isMovie ? "movie:none:none" : `episode:${season ?? "none"}:${episode}`}:title:${item.title.toLowerCase()}`,
      show_title: isMovie ? null : item.title,
      episode_title: isMovie ? null : `Episode ${episode}`,
      created_at: created, updated_at: created,
      ...overrides,
    };
  }
  const add = (overrides) => {
    const values = row(overrides);
    insert.run({ ...values, title_lower: values.title.toLowerCase(), show_title_lower: values.show_title?.toLowerCase() ?? null });
    return values;
  };
  const bingeDay = START + 30 * DAY;
  const binge = (count) => {
    const show = SHOWS[5];
    for (let index = 0; index < count; index += 1) {
      add({
        title: `${show.title} - S03E${String(index + 1).padStart(2, "0")}`, media_type: "episode", show_title: show.title, season: 3, episode: index + 1,
        tmdb_id: show.tmdb, imdb_id: show.imdb, tvdb_id: null, sync_action: "watched", sync_dispatch_telemetry: null,
        watched_at: new Date(bingeDay + index * 1_800_000).toISOString(),
      });
    }
  };
  const all = () => db.prepare("SELECT * FROM watch_history ORDER BY id").all();
  // Another copy of one viewing minutes later, and a second viewing days later.
  const again = (minutes) => {
    const candidates = all().filter((entry) => Date.parse(entry.watched_at));
    if (!candidates.length) return;
    const { id: _id, created_at: created, ...rest } = pick(candidates);
    next += 1;
    insert.run(Object.fromEntries(COLUMNS.map((name) => [name, ({
      ...rest, id: `row-${String(next).padStart(5, "0")}`, source: pick(SOURCES), created_at: created + next, watched_at: new Date(Date.parse(rest.watched_at) + minutes * 60_000).toISOString(),
    })[name] ?? null])));
  };

  const changes = {
    insert: () => add(),
    echo: () => again(3),
    replay: () => again(3 * 24 * 60),
    edit: () => db.prepare("UPDATE watch_history SET watched_at = ?, updated_at = updated_at + 1 WHERE id = ?").run(new Date(START + Math.floor(random() * 40) * (DAY / 4)).toISOString(), pick(all()).id),
    rematch: () => db.prepare("UPDATE watch_history SET tmdb_id = ?, poster_url = ?, updated_at = updated_at + 1 WHERE id = ?").run(pick(["11", "22", "777", null]), `https://image.example/new-${next}.jpg`, pick(all()).id),
    unwatch: () => db.prepare("UPDATE watch_history SET sync_action = 'unwatched', updated_at = updated_at + 1 WHERE id = ?").run(pick(all()).id),
    delete: () => db.prepare("DELETE FROM watch_history WHERE id = ?").run(pick(all()).id),
    binge: () => binge(30),
    vacuum: () => db.exec("VACUUM"),
    // What a restore does: every row goes and new ones come in one transaction.
    replace: () => db.transaction(() => { db.exec("DELETE FROM watch_history"); for (let index = 0; index < 60; index += 1) add(); })(),
  };
  return { fill: (rows) => { for (let index = 0; index < rows; index += 1) add(); }, changes, pick, random };
}

export function addActiveRewatch(db, show = { key: "tmdb:777", title: "Long Binge", titleKey: "long binge" }) {
  db.prepare(`INSERT INTO rewatch_runs (id, request_id, show_key, show_title, show_title_key, scope, include_specials, status, original_episode_count, started_at, revision, created_at, updated_at)
    VALUES ('run', 'request', @key, @title, @titleKey, 'show', 0, 'active', 1, ?, 1, 1, 1)`).run(START + 90 * DAY, show);
  db.prepare(`INSERT INTO rewatch_episodes (run_id, episode_key, show_key, show_title_key, title, season, episode, sort_order, status, created_at, updated_at)
    VALUES ('run', 's3e1', @key, @titleKey, @title, 3, 1, 1, 'pending', 1, 1)`).run(show);
  // Without a server to play it on, a run does not hide its show.
  db.prepare(`INSERT INTO rewatch_targets (id, run_id, episode_key, provider, connection_id, created_at, updated_at) VALUES ('target', 'run', 's3e1', 'plex', 'connection', 1, 1)`).run();
}

// Everything a page reads from the history caches, in the order it is shown.
export async function readHistorySurfaces(repo, { artworkIds = [] } = {}) {
  const pages = [];
  for (let after, page; !page || (page.hasMore && pages.length < 200);) {
    page = await repo.queryWatchHistory({ dedupe: false, limit: 26, page: after ? { after } : {} });
    pages.push(page.history);
    after = page.after;
  }
  return {
    rows: await repo.getCachedHistory(),
    preview: await repo.queryWatchHistoryPreview({ limit: 120 }),
    smallPreview: await repo.queryWatchHistoryPreview({ limit: 5 }),
    deduped: await repo.queryWatchHistory({ limit: 500 }),
    dedupedPage: await repo.queryWatchHistory({ limit: 7, offset: 9 }),
    dedupedMovies: await repo.queryWatchHistory({ limit: 7, mediaType: "movie" }),
    dedupedSearch: await repo.queryWatchHistory({ limit: 20, search: "scrubs" }),
    raw: await repo.queryWatchHistory({ dedupe: false, limit: 500 }),
    pages,
    artwork: artworkIds.length ? (await repo.queryHistoryArtwork(artworkIds)).historyArtwork : [],
    shows: await repo.getCachedShows(),
    scheduled: await repo.getCachedShows({ includeScheduledLibraryHistory: true }),
    movies: await repo.queryMovies({ limit: 240 }),
    stats: await repo.getWatchStats(),
    quality: repo.watchHistoryQualityCounts(),
  };
}
