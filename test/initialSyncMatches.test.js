import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDataDir, setTestEnv } from './helpers.js';

makeTempDataDir('plekt-initial-matches-');
setTestEnv({ PLEKT_DISABLE_METADATA_PREFETCH: '1' });
const { db } = await import('../server/src/db.js');
const { initialSyncMatchCandidates } = await import('../server/src/utils/initialSyncMatches.js');

const insert = db.prepare(`INSERT INTO watch_history
  (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id,season,episode,show_title,show_title_lower)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const episode = (id, show, season, number, ids, at) => insert.run(
  id, `${show} - S0${season}E0${number}`, `${show} - s0${season}e0${number}`.toLowerCase(), 'episode', at, 'simkl_import',
  ids.imdb, ids.tmdb, ids.tvdb, season, number, show, show.toLowerCase());

test('a title Plekt holds twice is listed as two candidate shows, each with its own anchor row and counts', () => {
  const old = { imdb: 'tt0285403', tmdb: '4556', tvdb: '76156' };
  const reboot = { imdb: 'tt40197357', tmdb: '295778', tvdb: '465690' };
  episode('old-1', 'Scrubs', 1, 1, old, '2001-10-02T11:00:00.000Z');
  episode('old-2', 'Scrubs', 1, 2, old, '2001-10-09T11:00:00.000Z');
  episode('new-1', 'Scrubs', 1, 1, reboot, '2026-04-06T15:04:02.000Z');
  const [match] = initialSyncMatchCandidates([{ title: 'Scrubs', season: 1, episode: 1, type: 'episode' }]);
  assert.equal(match.candidates.length, 2);
  assert.deepEqual(match.candidates.map((candidate) => candidate.rowId), ['old-1', 'new-1']);
  assert.deepEqual(match.candidates.map((candidate) => candidate.ids.tvdb), ['76156', '465690']);
  assert.deepEqual(match.candidates.map((candidate) => candidate.watchedEpisodes), [2, 1]);
  assert.equal(match.candidates[0].firstWatchedAt, '2001-10-02T11:00:00.000Z');
  assert.equal(match.candidates[0].episodeRanges, 'S1: E1-E2');
  assert.equal(match.candidates[0].showLastWatchedAt, '2001-10-09T11:00:00.000Z');
  assert.deepEqual(match.candidates[1].showSources, ['simkl_import']);
});

test('the lookup is case-insensitive, scoped to the season and episode, and read-only', () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM watch_history').get().n;
  const [hit, miss, blank] = initialSyncMatchCandidates([
    { title: 'SCRUBS ', season: '1', episode: '2', type: 'episode' },
    { title: 'Scrubs', season: 9, episode: 9, type: 'episode' },
    { title: '', season: 1, episode: 1, type: 'episode' },
  ]);
  assert.deepEqual(hit.candidates.map((candidate) => candidate.rowId), ['old-2']);
  assert.deepEqual(miss.candidates, []);
  assert.deepEqual(blank.candidates, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watch_history').get().n, before);
});

test('movies are found by exact title and the batch is capped', () => {
  db.prepare(`INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id)
    VALUES ('movie-1','Heat','heat','movie','2020-01-01T00:00:00.000Z','plex','tt0113277','949','')`).run();
  const [heat] = initialSyncMatchCandidates([{ title: 'Heat', type: 'movie' }]);
  assert.equal(heat.candidates.length, 1);
  assert.equal(heat.candidates[0].rowId, 'movie-1');
  assert.equal(heat.candidates[0].watchedEpisodes, null);
  assert.equal(initialSyncMatchCandidates(Array.from({ length: 100 }, () => ({ title: 'Heat', type: 'movie' }))).length, 60);
  assert.deepEqual(initialSyncMatchCandidates('nope'), []);
});

test('an unwatched marker is not a watch: it never makes a show a candidate', () => {
  const ids = { imdb: 'tt1', tmdb: '1', tvdb: '777001' };
  episode('marker-1', 'Markerish', 1, 1, ids, '2020-01-01T00:00:00.000Z');
  db.prepare("UPDATE watch_history SET sync_action='unwatched' WHERE id='marker-1'").run();
  const [match] = initialSyncMatchCandidates([{ title: 'Markerish', season: 1, episode: 1, type: 'episode' }]);
  assert.deepEqual(match.candidates, []);
});

test('a tracker title with punctuation still finds Plekt\'s row, for films and shows', () => {
  db.prepare(`INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id)
    VALUES ('fd-1','Final Destination Bloodlines','final destination bloodlines','movie','2025-07-15T21:42:17.000Z','simkl_import','tt9619824','574475','337970')`).run();
  episode('punct-1', "Gabriel's Show", 1, 1, { imdb: 'tt5', tmdb: '5', tvdb: '5005' }, '2020-01-01T00:00:00.000Z');
  const [film, show, none] = initialSyncMatchCandidates([
    { title: 'Final Destination: Bloodlines', type: 'movie' },
    { title: 'Gabriels Show', season: 1, episode: 1, type: 'episode' },
    { title: 'Final Destination: Nothing', type: 'movie' },
  ]);
  assert.deepEqual(film.candidates.map((candidate) => candidate.rowId), ['fd-1']);
  assert.deepEqual(show.candidates.map((candidate) => candidate.rowId), ['punct-1']);
  assert.equal(show.candidates[0].watchedEpisodes, 1, 'the show summary is found through the row\'s own stored title');
  assert.deepEqual(none.candidates, []);
});

test('rows that share an id are one film or show, even when only one row carries an extra id', () => {
  db.prepare(`INSERT INTO watch_history (id,title,title_lower,media_type,watched_at,source,imdb_id,tmdb_id,tvdb_id)
    VALUES ('fd-2','Final Destination Bloodlines','final destination bloodlines','movie','2026-12-07T13:03:36.000Z','silo_import','tt9619824','574475','')`).run();
  const [film] = initialSyncMatchCandidates([{ title: 'Final Destination Bloodlines', type: 'movie' }]);
  assert.equal(film.candidates.length, 1, 'one film, not two');
  assert.deepEqual(film.candidates[0].ids, { imdb: 'tt9619824', tmdb: '574475', tvdb: '337970' }, 'the ids of both rows are combined');
  assert.equal(film.candidates[0].plays, 2);
  assert.equal(film.candidates[0].firstWatchedAt, '2025-07-15T21:42:17.000Z');
  assert.deepEqual(film.candidates[0].sources, ['simkl_import', 'silo_import']);
});
