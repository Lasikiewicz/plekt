import { db } from '../db.js';

// Read-only lookup behind the Initial sync page's in-page fixes. For one held title it lists the
// distinct shows (or films) Plekt holds under that name, each with the history row Fix Match and the
// watch-date dialog need as their anchor. Nothing is written here.
const MAX_ITEMS = 60;
const clean = (value) => String(value ?? '').trim();
const lower = (value) => clean(value).toLowerCase().replace(/\s+/g, ' ');
const intOrNull = (value) => {
  const number = Number(value);
  return value !== '' && value != null && Number.isInteger(number) ? number : null;
};

// "S1: E1-E4, E6; S2: E1-E3" from a show's watched episodes, plus the dates and sources behind them.
function showSummary(rows = []) {
  const seasons = new Map();
  const sources = new Set();
  let first = '';
  let last = '';
  for (const row of rows) {
    if (row.season == null || row.episode == null) continue;
    (seasons.get(row.season) || seasons.set(row.season, new Set()).get(row.season)).add(Number(row.episode));
    if (row.source) sources.add(row.source);
    if (row.watched_at && (!first || row.watched_at < first)) first = row.watched_at;
    if (row.watched_at && row.watched_at > last) last = row.watched_at;
  }
  const ranges = (set) => {
    const list = [...set].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < list.length;) {
      let j = i;
      while (list[j + 1] === list[j] + 1) j += 1;
      out.push(j > i ? `E${list[i]}-E${list[j]}` : `E${list[i]}`);
      i = j + 1;
    }
    return out.join(', ');
  };
  const episodeRanges = [...seasons.entries()].sort((a, b) => a[0] - b[0]).map(([season, set]) => `S${season}: ${ranges(set)}`).join('; ');
  return { watchedEpisodes: [...seasons.values()].reduce((sum, set) => sum + set.size, 0), episodeRanges, showFirstWatchedAt: first, showLastWatchedAt: last, showSources: [...sources].slice(0, 4) };
}

// A tracker writes "Final Destination: Bloodlines" where Plekt stored "Final Destination Bloodlines". Titles are
// compared without punctuation, case or spacing so the held title still finds Plekt's own row.
export const titleKey = (value) => String(value ?? '').toLowerCase().replace(/['\u2019`]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Watched rows (never unwatched markers) for one held title: a film by its title, an episode by its show title
// and coordinates. SQL narrows by the title's longest word; the exact comparison is done on the title key.
export function watchRowsForTitle({ title, season, episode, type }, columns = 'id,title,season,episode,imdb_id,tmdb_id,tvdb_id,watched_at,source,show_title_lower') {
  const key = titleKey(title);
  if (!key) return [];
  const word = key.split(' ').sort((a, b) => b.length - a.length)[0];
  const isMovie = clean(type).toLowerCase() === 'movie';
  const unwatched = "COALESCE(sync_action,'watched') NOT IN ('unwatched','unplayed')";
  // Apostrophes are dropped from the key, so they are dropped from the stored title too before the LIKE.
  const plain = (column) => `REPLACE(REPLACE(${column}, '''', ''), char(8217), '')`;
  const candidates = isMovie
    ? db.prepare(`SELECT ${columns},title_lower AS name_lower FROM watch_history
        WHERE media_type='movie' AND ${plain('title_lower')} LIKE ? AND ${unwatched} ORDER BY watched_at`).all(`%${word}%`)
    : db.prepare(`SELECT ${columns},show_title_lower AS name_lower FROM watch_history
        WHERE media_type='episode' AND ${plain('show_title_lower')} LIKE ? AND season IS ? AND episode IS ? AND ${unwatched} ORDER BY watched_at`)
      .all(`%${word}%`, season, episode);
  return candidates.filter((row) => titleKey(row.name_lower) === key);
}

// Rows that share any TVDB, TMDB or IMDb id are one show (or film), even when one row carries an id the other
// lacks. Rows with no id at all form one group of their own.
const idTokens = (row) => [['tvdb', row.tvdb_id], ['tmdb', row.tmdb_id], ['imdb', row.imdb_id]].map(([kind, value]) => [kind, clean(value)]).filter(([, value]) => value).map(([kind, value]) => `${kind}:${value}`);

function groupRowsByIdentity(rows = []) {
  const parent = rows.map((_, index) => index);
  const find = (index) => { let at = index; while (parent[at] !== at) { parent[at] = parent[parent[at]]; at = parent[at]; } return at; };
  const owner = new Map();
  rows.forEach((row, index) => {
    for (const token of idTokens(row)) {
      if (owner.has(token)) parent[find(index)] = find(owner.get(token));
      else owner.set(token, index);
    }
  });
  const groups = new Map();
  rows.forEach((row, index) => {
    const key = idTokens(row).length ? `id:${find(index)}` : 'none';
    (groups.get(key) || groups.set(key, []).get(key)).push(row);
  });
  return [...groups.values()];
}

function candidatesFor({ title, season, episode, type }) {
  const name = lower(title);
  if (!name) return [];
  const isMovie = clean(type).toLowerCase() === 'movie';
  const rows = watchRowsForTitle({ title, season, episode, type }).slice(0, 50);
  const showRows = isMovie ? null : db.prepare(
    `SELECT season,episode,watched_at,source,imdb_id,tmdb_id,tvdb_id FROM watch_history
      WHERE media_type='episode' AND show_title_lower=? AND COALESCE(sync_action,'watched') NOT IN ('unwatched','unplayed')`);
  return groupRowsByIdentity(rows).map((members) => {
    const first = members[0];
    const ids = { imdb: '', tmdb: '', tvdb: '' };
    for (const row of members) for (const kind of ['imdb', 'tmdb', 'tvdb']) if (!ids[kind]) ids[kind] = clean(row[`${kind}_id`]);
    const times = members.map((row) => row.watched_at).filter(Boolean).sort();
    const sources = [];
    for (const row of members) if (row.source && !sources.includes(row.source)) sources.push(row.source);
    const group = { rowId: first.id, ids, firstWatchedAt: times[0] || '', lastWatchedAt: times.at(-1) || '', plays: members.length, sources };
    if (!showRows) return { ...group, watchedEpisodes: null };
    // The whole show: this show's rows that share an id with the group (or, for the id-less group, that have none).
    const tokens = new Set(members.flatMap(idTokens));
    const own = showRows.all(first.show_title_lower || name).filter((row) => {
      const found = idTokens(row);
      return tokens.size ? found.some((token) => tokens.has(token)) : !found.length;
    });
    return { ...group, ...showSummary(own) };
  }).sort((a, b) => String(a.firstWatchedAt).localeCompare(String(b.firstWatchedAt)));
}

/** items: [{ title, season, episode, type }] -> [{ key, candidates }] in the same order. */
export function initialSyncMatchCandidates(items = []) {
  const list = Array.isArray(items) ? items.slice(0, MAX_ITEMS) : [];
  return list.map((item) => {
    const query = { title: clean(item?.title), season: intOrNull(item?.season), episode: intOrNull(item?.episode), type: clean(item?.type) };
    return { title: query.title, season: query.season, episode: query.episode, type: query.type, candidates: candidatesFor(query) };
  });
}
