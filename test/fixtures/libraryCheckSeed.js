// One example of each problem Check my library looks for, plus healthy rows that
// no repair may touch. Callers import the database first, after setting DATA_DIR.
import http from "node:http";

const DAY = "2025-03-0";
const SERIES = { imdb: "tt18699118", tmdb: "202308", tvdb: "420207" };
const SPLIT = { imdb: "tt9000001", tmdb: "9001", tvdb: "7001" };

export function seedLibraryCheck(db, mediaKeyFor) {
  const history = db.prepare(`INSERT INTO watch_history
    (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode, media_key, show_title, show_title_lower, episode_title, sync_action, sync_dispatch_telemetry, created_at, updated_at)
    VALUES (@id, @title, @title_lower, @type, @at, @source, @imdb, @tmdb, @tvdb, @season, @episode, @key, @show, @show_lower, @name, 'watched', 'Dispatch status: success', 1, 1)`);
  const playstate = db.prepare(`INSERT INTO playstate
    (media_key, title, title_lower, media_type, state, watched_at, last_source, sources, imdb_id, tmdb_id, tvdb_id, season, episode, updated_at)
    VALUES (@key, @title, @title_lower, @type, 'watched', @at, 'plex', '["plex"]', @imdb, @tmdb, @tvdb, @season, @episode, 1)`);
  const keyOf = (row) => row.key || mediaKeyFor({ media_type: row.type, title: row.title, season: row.season, episode: row.episode, imdb_id: row.imdb, tmdb_id: row.tmdb, tvdb_id: row.tvdb });
  const fill = (row) => {
    const full = { imdb: null, tmdb: null, tvdb: null, season: null, episode: null, show: null, name: null, source: "plex", ...row };
    return { ...full, title_lower: full.title.toLowerCase(), show_lower: full.show?.toLowerCase() || null, key: keyOf(full) };
  };
  const addHistory = (row) => { const { title_lower, ...full } = fill(row); history.run({ ...full, title_lower }); return full.key; };
  const addState = (row) => { const { id, show, show_lower, name, source, ...full } = fill(row); playstate.run(full); return full.key; };
  const film = (id, title, tmdb, at, extra = {}) => ({ id, title, type: "movie", tmdb, at, ...extra });
  const episode = (id, show, number, ids, at, extra = {}) => ({ id, title: `${show} - S01E0${number}`, show, type: "episode", season: 1, episode: number, name: `Part ${number}`, at, ...ids, ...extra });

  // Healthy.
  addHistory(film("healthy-film", "Arrival", "329865", `${DAY}1T10:00:00.000Z`));
  addHistory(episode("healthy-episode", "Slow Horses", 1, { tmdb: "95480" }, `${DAY}1T14:00:00.000Z`));

  // Suspicious: an exact copy of the same film at the same moment, and two
  // close but not identical events that are only for review.
  addHistory(film("suspicious-keep", "Heat", "949", `${DAY}2T10:00:00.000Z`));
  addHistory(film("suspicious-copy", "Heat", "949", `${DAY}2T10:00:00.000Z`));
  addHistory(film("review-first", "Solaris", "593", `${DAY}2T18:00:00.000Z`));
  addHistory(film("review-second", "Solaris", "593", `${DAY}2T18:05:00.000Z`, { source: "emby" }));

  // Duplicates: a film and an episode an app later marked as watched with no
  // playback, and a film imported twice, which may be a real rewatch.
  addHistory(film("repeat-film-old", "Stalker", "1398", `${DAY}3T20:00:00.000Z`, { source: "trakt_import" }));
  addHistory(film("repeat-film-new", "Stalker", "1398", "2025-06-05T20:00:00.000Z", { source: "trakt_import" }));
  addHistory(film("dup-film-old", "Alien", "348", `${DAY}3T10:00:00.000Z`));
  addHistory(film("dup-film-new", "Alien", "348", "2025-06-03T10:00:00.000Z"));
  addHistory(episode("dup-ep-old", "Severance", 1, { tmdb: "95396" }, `${DAY}3T14:00:00.000Z`));
  addHistory(episode("dup-ep-other", "Severance", 2, { tmdb: "95396" }, "2025-03-13T14:00:00.000Z"));
  addHistory(episode("dup-ep-new", "Severance", 1, { tmdb: "95396" }, "2025-06-04T14:00:00.000Z"));
  db.prepare("UPDATE watch_history SET watch_provenance = ? WHERE id IN ('dup-film-new', 'dup-ep-new')")
    .run(JSON.stringify({ source: "plex", ingest_path: "plex_notification", event: "notification.viewstate", played_flag: true }));

  // Missing name. A second watch of the episode elsewhere is not needed: another
  // row with the same identity would be a duplicate, so the lookup must supply it.
  addHistory(episode("nameless", "Dark", 2, { tmdb: "70523" }, `${DAY}4T14:00:00.000Z`, { name: "2" }));

  // Not linked: a title-only watch state for a show the history knows by ID (the
  // same IDs on two episodes prove they are the show's).
  addHistory(episode("alias-show-2", "Kinlike", 2, { imdb: "tt8000001", tmdb: "8001" }, "2025-03-12T14:00:00.000Z"));
  addHistory(episode("alias-show", "Kinlike", 1, { imdb: "tt8000001", tmdb: "8001" }, `${DAY}5T14:00:00.000Z`));
  const alias = addState({ title: "Kinlike - S01E03", type: "episode", season: 1, episode: 3, at: `${DAY}5T15:00:00.000Z`, key: "episode:1:3:title:kinlike---s01e03" });

  // Split: stored under the episode's own IDs.
  addHistory(episode("split", "Alert", 1, SPLIT, `${DAY}6T14:00:00.000Z`, { source: "emby" }));

  // Film stored without an ID, with one matching film that has one.
  addHistory(film("film-id", "Dune", null, `${DAY}7T10:00:00.000Z`, { imdb: "tt1160419" }));
  addState(film("", "Dune", null, `${DAY}7T10:00:00.000Z`, { imdb: "tt1160419" }));
  const filmShadow = addState(film("", "Dune", null, `${DAY}7T10:00:00.000Z`, { key: "movie:none:none:title:dune" }));
  return { alias, filmShadow };
}

// Connects the fake server below and sets the passphrase the repairs' backups need.
export async function connectLibraryCheckServices(baseUrl) {
  const { getOrCreateAuthDevice, saveMediaConnection } = await import("../../server/src/utils/mediaConnectionRepo.js");
  const { savePlektBackupConfig } = await import("../../server/src/utils/plektBackups.js");
  const device = getOrCreateAuthDevice("emby", { deviceName: "Plekt" });
  const connection = saveMediaConnection({
    provider: "emby", baseUrl, serverId: "fake-emby", serverName: "Test Emby", authDeviceId: device.id,
    remoteUserId: "user-1", remoteUsername: "tester", authKind: "emby_user", credential: "test-key",
  });
  const { saveConnectionLibraryMonitoring } = await import("../../server/src/utils/librarySelection.js");
  saveConnectionLibraryMonitoring(connection.id, { serverId: "fake-emby", serverName: "Test Emby", selectedIds: ["tv"] });
  savePlektBackupConfig({ passphrase: "library-check-test", rememberPassphrase: true });
}

// Enough of Emby for the split-show check: one watched episode and its series.
export async function startFakeEmby(port = 0) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://emby.test");
    requests.push({ method: req.method, path: url.pathname });
    res.setHeader("Content-Type", "application/json");
    if (server.offline) { res.statusCode = 503; return res.end("{}"); }
    const provider = ({ imdb, tmdb, tvdb }) => ({ Imdb: imdb, Tmdb: tmdb, Tvdb: tvdb });
    if (url.pathname.endsWith("/Items/series-1")) return res.end(JSON.stringify({ Id: "series-1", Name: "Alert", Type: "Series", ProviderIds: provider(SERIES) }));
    if (url.pathname.endsWith("/Items") && /IsPlayed/.test(url.searchParams.get("Filters") || "")) {
      const item = { Id: "ep-1", Name: "Pilot", Type: "Episode", SeriesName: "Alert", SeriesId: "series-1", ParentIndexNumber: 1, IndexNumber: 1, ProviderIds: provider(SPLIT), UserData: { Played: true, LastPlayedDate: `${DAY}6T14:00:00.000Z` } };
      const first = Number(url.searchParams.get("StartIndex") || 0) === 0;
      return res.end(JSON.stringify({ Items: first ? [item] : [], TotalRecordCount: 1 }));
    }
    return res.end(JSON.stringify({ Items: [], TotalRecordCount: 0 }));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
