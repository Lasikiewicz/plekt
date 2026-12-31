// Reads the history rows that could share a title key, instead of every movie or
// every show at an episode number. The caller still compares canonicalTitleKey,
// sameFilmAs and sameShowAs on what comes back, so a row too many costs nothing
// and a row too few would be a lost match.
//
// Why no match is lost. A key is the title with entities decoded, lower-cased and
// split into words at everything that is not a letter or number; a show title may
// first be cut at its year or episode part, never inside a word. For a stored
// title of plain ASCII without "&", decoding changes nothing and LIKE ignores case
// as toLowerCase() does, so the key's words stand in the stored title in the same
// order. Every other title (an entity, an accent, a non-breaking space, a NUL) is
// always read.
import { db } from "../db.js";
import { MOVIE_RETRY_TITLE_INITIAL } from "./watchHistorySyncQueries.js";

const EVERY_TITLE = "%";
const NO_PLAIN_TITLE = "";
// SQLite refuses a very long pattern. The start of a key is enough.
const MAX_KEY_LENGTH = 200;

// The LIKE pattern a plain title must match to have this key. `rewordedKey` is for
// a key that also rewrites later words ("Part One" as "part 1"): only its first
// word is certain to stand in the title.
function titleKeyPattern(key, { rewordedKey = false } = {}) {
  // showTitleFrom answers "Unknown Show" for a row with no usable title.
  if (!key || key === "unknown-show") return EVERY_TITLE;
  if (!/^[a-z0-9-]+$/.test(key)) return NO_PLAIN_TITLE;
  const words = key.slice(0, MAX_KEY_LENGTH).split("-");
  return `%${(rewordedKey ? words.slice(0, 1) : words).join("%")}%`;
}

// True for every row whose title can have the key behind the bound @pattern.
function mayHaveTitleKeySql(title) {
  const text = `COALESCE(${title}, '')`;
  return `(${text} LIKE @pattern OR octet_length(${text}) <> length(${text}) OR instr(${text}, '&') > 0)`;
}

// The index on a movie's first letter or digit finds the same rows. An entity in
// front of it leaves a digit ("&#77;"), x ("&#x4d;"), a ("&amp;", "&apos;") or
// q ("&quot;") there. Title order is the order of the full read this replaces,
// which decides between equal matches.
const INITIAL = MOVIE_RETRY_TITLE_INITIAL;
const moviesWhere = (condition) => `SELECT rowid FROM watch_history WHERE media_type = 'movie' AND ${condition}`;
// One search per initial, and two ranges marked unlikely: joined by OR, or left to
// its own estimate of a range, SQLite reads every movie instead of this index.
const MOVIE_ROWIDS_SQL = [`${INITIAL} = @initial`, ...[..."0123456789aqx"].map((initial) => `${INITIAL} = '${initial}'`),
  `likelihood(${INITIAL} >= char(128), 0.000001)`, `likelihood(${INITIAL} < '0', 0.000001)`].map(moviesWhere).join("\n  UNION ALL ");
export const MOVIES_FOR_TITLE_KEY_SQL = `SELECT * FROM watch_history WHERE rowid IN (${MOVIE_ROWIDS_SQL})
  AND ${mayHaveTitleKeySql("title")} ORDER BY +title_lower, rowid`;
const moviesStmt = db.prepare(MOVIES_FOR_TITLE_KEY_SQL);
export function movieRowsForTitleKey(key, options) {
  if (!key) return [];
  return moviesStmt.all({ initial: key[0], pattern: titleKeyPattern(key, options) });
}

// The same with every movie that holds one of these ids, in any case, whatever its
// title. Null when a key or id is not of a form whose stored spellings are known.
const IDS_SQL = "(imdb_id IN (@imdb1, @imdb2, @imdb3, @imdb4) OR tmdb_id = @tmdb OR tvdb_id = @tvdb)";
const moviesByIdStmt = db.prepare(`SELECT id, title, imdb_id, tmdb_id, tvdb_id FROM watch_history
  WHERE rowid IN (${MOVIE_ROWIDS_SQL}
  UNION ALL SELECT rowid FROM watch_history WHERE +media_type = 'movie' AND ${IDS_SQL})
  AND (${IDS_SQL} OR ${mayHaveTitleKeySql("title")}) ORDER BY +title_lower, rowid`);
export function movieRowsForTitleKeyOrIds(key, { imdb, tmdb, tvdb } = {}) {
  if (!key || (imdb && !/^(tt)?\d+$/i.test(imdb)) || [tmdb, tvdb].some((id) => id && !/^\d+$/.test(id))) return null;
  const digits = String(imdb || "").replace(/^tt/i, "");
  const prefixes = String(imdb || "") === digits ? ["", "", "", ""] : ["tt", "TT", "Tt", "tT"];
  const [imdb1, imdb2, imdb3, imdb4] = prefixes.map((prefix) => (digits ? prefix + digits : null));
  return moviesByIdStmt.all({ initial: key[0], pattern: titleKeyPattern(key), imdb1, imdb2, imdb3, imdb4, tmdb: tmdb ? String(tmdb) : null, tvdb: tvdb ? String(tvdb) : null });
}

const watchedByShowTitleStmt = db.prepare(`SELECT * FROM watch_history WHERE media_type = 'episode' AND season = @season AND episode = @episode
  AND sync_action = 'watched' AND ${mayHaveTitleKeySql("show_title")}`);
export function watchedEpisodeRowsForShowKey(season, episode, key) {
  return watchedByShowTitleStmt.all({ season, episode, pattern: titleKeyPattern(key) });
}

const episodesByTitleStmt = db.prepare(`SELECT * FROM watch_history WHERE media_type = 'episode' AND season IS @season AND episode IS @episode
  AND ${mayHaveTitleKeySql("NULLIF(show_title, ''), title")}`);
export function episodeRowsForShowKey(season, episode, key) {
  return episodesByTitleStmt.all({ season, episode, pattern: titleKeyPattern(key) });
}

// `ids` adds the rows that hold one of these ids under any title. The unary plus
// signs keep the read, and so the order of its rows, on the coordinate index.
const playstateEpisodesStmt = db.prepare(`SELECT * FROM playstate WHERE +media_type = 'episode' AND season = @season AND episode = @episode
  AND (+imdb_id = @imdb OR +tmdb_id = @tmdb OR +tvdb_id = @tvdb OR ${mayHaveTitleKeySql("title")})`);
export function playstateRowsForShowKey(season, episode, key, ids = {}) {
  const [imdb, tmdb, tvdb] = [ids.imdb_id, ids.tmdb_id, ids.tvdb_id].map((id) => (id ? String(id) : null));
  return playstateEpisodesStmt.all({ season, episode, pattern: titleKeyPattern(key), imdb, tmdb, tvdb });
}
