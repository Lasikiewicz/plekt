// Moves the title keys of ratings, watchlist, playlists, Up Next, dropped titles
// and artwork off the old a-to-z slug. Part of the title key move
// (titleKeyChanges.js), so it takes the same safety copy and change log.
//
// Only a key that the old rule made from the row's own title is moved. No row is
// ever dropped, no date or status changes, and nothing is queued. A row whose new
// key is taken stays where it is and is logged.
import { parseCompressedJson } from "./jsonCompression.js";
import { titleKeyPart } from "./mediaRecordIdentity.js";
import { personalTitlePart } from "./personalTitleKey.js";
import { personalTitleSlug } from "./personalMediaKey.js";
import { idsConflict, personalWatchlistMediaKey } from "./personalWatchlistIdentity.js";
import { recognisedTitleName } from "./titleMatch.js";
import { dismissalShowPart, dismissalShowSlug, upNextSlug } from "./upNextIdentity.js";
import { movableKeys } from "./titleKeyMoves.js";

const json = (value, fallback = {}) => parseCompressedJson(value, fallback) || fallback;
const clean = (value) => String(value ?? "").trim();
const withoutYears = (value) => clean(value).replace(/\(\d{4}\)/g, "");
const PERSONAL_KEY = /^((?:movie|tv):title:)([^:]*)$|^(episode:title:)([^:]*)(:s[^:]*e[^:]*)$/;
const ID_KEY = /^(movie|tv):(tmdb|tvdb|imdb):(.+)$/;

// The key `title` has now, when the old rule made `key` from it; otherwise null.
function movedKey(key, title, { episode = false } = {}) {
  const match = PERSONAL_KEY.exec(clean(key));
  if (!match) return null;
  const prefix = match[1] || match[3];
  const part = match[1] ? match[2] : match[4];
  const text = clean(title).slice(0, 300);
  // Episode ratings drop a trailing year from the show; playlists keep it.
  for (const source of episode ? [text, text.replace(/\s*\(\d{4}\)$/, "")] : [text]) {
    if (!source || personalTitleSlug(source) !== part) continue;
    const next = personalTitlePart(source, personalTitleSlug);
    return next === part ? null : prefix + next + (match[5] || "");
  }
  return null;
}

const titleOf = (media = {}) => (media.media_type === "episode" ? media.show_title || media.title : media.title);
const movedByMedia = (key, media) => movedKey(key, titleOf(media), { episode: media.media_type === "episode" });

function withMediaKey(row, key) {
  const media = json(row.media_json);
  if (!media.media_key && !media.mediaKey) return { media_key: key };
  const patch = {};
  if (media.media_key) patch.media_key = key;
  if (media.mediaKey) patch.mediaKey = key;
  return { media_key: key, media_json: JSON.stringify({ ...media, ...patch }) };
}

// An old key can still belong to another title here: "Z" owns the key that the
// old rule also made from "ドラゴンボールZ".
function ownedByAnotherTitle(db, key) {
  const titles = db.prepare("SELECT title FROM personal_watchlist WHERE media_key=?").pluck().all(key);
  for (const media of db.prepare("SELECT media_json FROM personal_watchlist_mutations WHERE media_key=?").pluck().all(key)) {
    titles.push(json(media).title);
  }
  return titles.some((title) => clean(title) && !movedKey(key, title));
}

// A merged backup from before the move must not list a title twice, write over
// the title that owns its old key, or leave a title on that key because its own
// key already has a history. When the current key is already listed, the newer
// row stays there.
export function mergeRestoredWatchlistRow(db, row) {
  const next = movedKey(row.media_key, row.title);
  if (!next) return row;
  const held = db.prepare("SELECT updated_at FROM personal_watchlist WHERE media_key=?").get(next);
  if (held) return held.updated_at >= row.updated_at ? null : { ...row, media_key: next };
  const recorded = db.prepare("SELECT 1 FROM personal_watchlist_mutations WHERE media_key=? LIMIT 1").get(next);
  return recorded || ownedByAnotherTitle(db, row.media_key) ? { ...row, media_key: next } : row;
}

// The same for what a backup recorded about a title: under a key that another
// title owns here, it would join that title or replace its row. A superseded
// record stays, so that it never becomes its title's newest.
export function mergeRestoredWatchlistRecord(db, row) {
  if (!row.media_json || row.superseded_at) return row;
  const next = movedKey(row.media_key, json(row.media_json).title);
  return next && ownedByAnotherTitle(db, row.media_key) ? { ...row, ...withMediaKey(row, next) } : row;
}

// A poster from before the move must not replace the poster of the title that
// owns its old key, or a newer one already on its own key.
export function mergeRestoredArtwork(db, row) {
  const next = movedKey(row.identity_key, row.title);
  if (!next) return row;
  const held = db.prepare("SELECT updated_at FROM media_artwork WHERE identity_key=?").get(next);
  if (held) return held.updated_at >= row.updated_at ? null : { ...row, identity_key: next };
  const other = db.prepare("SELECT title FROM media_artwork WHERE identity_key=?").get(row.identity_key);
  return other && !movedKey(row.identity_key, other.title) ? { ...row, identity_key: next } : row;
}

// A season poster has no title: it follows the show poster that has already left
// its old key. When another title owns that key too, it may be either's, so it
// replaces nothing. A newer poster under the row's own key always stays.
export function mergeRestoredSeasonArtwork(db, row) {
  const match = PERSONAL_KEY.exec(clean(row.identity_key));
  if (!match?.[1]) return row;
  const left = db.prepare("SELECT identity_key,title FROM media_artwork WHERE identity_key LIKE ?").all(`${match[1]}u.%`)
    .filter((poster) => movedKey(row.identity_key, poster.title) === poster.identity_key);
  const season = db.prepare("SELECT updated_at FROM season_artwork WHERE identity_key=? AND season_number=?");
  const own = season.get(row.identity_key, row.season_number);
  const kept = own && own.updated_at > row.updated_at ? null : row;
  if (!left.length) return kept;
  const owner = db.prepare("SELECT title FROM media_artwork WHERE identity_key=?").get(row.identity_key);
  if (owner) return own ? null : row;
  if (left.length > 1) return kept;
  const held = season.get(left[0].identity_key, row.season_number);
  return held && held.updated_at >= row.updated_at ? null : { ...row, identity_key: left[0].identity_key };
}

// `wanted` maps row number to new key. `scope` is the rest of the unique key.
function applyMoves(ctx, table, rows, wanted, { field = "media_key", scope = () => [], patch = (row, key) => ({ [field]: key }) } = {}) {
  const composite = (row, key) => JSON.stringify([...scope(row), key]);
  const byRid = new Map(rows.map((row) => [row.rid, row]));
  const moves = movableKeys(
    [...wanted].map(([rid, key]) => [rid, composite(byRid.get(rid), key)]),
    rows.map((row) => ({ rid: row.rid, key: composite(row, row[field]) })),
  );
  for (const [rid, key] of wanted) {
    const row = byRid.get(rid);
    if (moves.has(rid)) ctx.update(table, row, patch(row, key));
    else ctx.skip(table, row, row[field]);
  }
  return moves;
}

const wantedFrom = (rows, next) => new Map(rows.map((row) => [row.rid, next(row)]).filter(([, key]) => key));
const recognised = (title) => recognisedTitleName(title, personalTitleSlug);

function ratingChanges(ctx) {
  const { db, update } = ctx;
  const ratings = ctx.rows("personal_ratings");
  const moves = applyMoves(ctx, "personal_ratings", ratings, wantedFrom(ratings, (row) => movedByMedia(row.media_key, row)));
  const byKey = new Map(ratings.map((row) => [row.media_key, { row, next: moves.has(row.rid) ? movedByMedia(row.media_key, row) : row.media_key }]));
  const held = new Set([...byKey.values()].map((entry) => entry.next));
  for (const table of ["personal_rating_sources", "personal_rating_sync_queue"]) {
    const rows = ctx.rows(table);
    const lost = new Set();
    const wanted = wantedFrom(rows, (row) => {
      const media = json(row.media_json);
      const own = movedByMedia(row.media_key, media);
      if (!own) return null;
      const shared = byKey.get(row.media_key);
      // Another spelling of the rated title goes with it.
      if (shared && recognised(titleOf(media)) === recognised(titleOf(shared.row)) && !idsConflict(media, shared.row)) {
        return shared.next === row.media_key ? null : shared.next;
      }
      if (shared && !held.has(own)) lost.add(row.rid);
      return own;
    });
    const moved = applyMoves(ctx, table, rows, wanted, { scope: (row) => [row.provider, row.connection_id], patch: withMediaKey });
    // Another title's rating was saved over this one. Its server still has it, so
    // the next check must read it as new instead of as unchanged.
    if (table !== "personal_rating_sources") continue;
    for (const row of rows) {
      if (moved.has(row.rid) && lost.has(row.rid) && row.remote_state === "rated") update(table, row, { remote_state: "unknown" });
    }
  }
}

// A key naming one title's id can hold another title: name matching once
// overwrote it.
function repairedIdKey(row) {
  const match = ID_KEY.exec(row.media_key);
  const id = match && clean(row[`${match[2]}_id`]);
  if (!id || id.toLowerCase() === match[3].toLowerCase()) return null;
  return personalWatchlistMediaKey({ media_type: row.media_type, tmdb_id: row.tmdb_id, tvdb_id: row.tvdb_id, imdb_id: row.imdb_id, title: row.title });
}

function watchlistChanges(ctx) {
  const canonical = ctx.rows("personal_watchlist");
  const mutations = ctx.rows("personal_watchlist_mutations");
  const recorded = new Set(mutations.map((row) => row.media_key));
  const newest = new Map();
  for (const row of [...mutations].sort((a, b) => Number(a.canonical_revision) - Number(b.canonical_revision))) newest.set(row.media_key, row);

  // One old key has one history. All of it follows the title listed under that
  // key, or the title named by its newest record, so that no older record comes
  // to the front and is sent again.
  const chain = new Map();
  const wanted = wantedFrom(canonical, (row) => movedKey(row.media_key, row.title) || repairedIdKey(row));
  for (const row of canonical) {
    if (wanted.has(row.rid) && recorded.has(wanted.get(row.rid))) {
      ctx.skip("personal_watchlist", row, row.media_key);
      wanted.delete(row.rid);
    }
  }
  const moves = applyMoves(ctx, "personal_watchlist", canonical, wanted);
  for (const row of canonical) if (moves.has(row.rid)) chain.set(row.media_key, wanted.get(row.rid));
  const listed = new Set(canonical.map((row) => row.media_key));
  // A history with no listed row follows its newest record. The same title may
  // already have records under the new key, after a restore brought older ones:
  // joining them is safe, because the newest revision still decides.
  for (const [key, row] of newest) {
    if (listed.has(key)) continue;
    const next = movedKey(key, json(row.media_json).title);
    if (next) chain.set(key, next);
  }
  for (const row of mutations) {
    const next = chain.get(row.media_key);
    if (next) ctx.update("personal_watchlist_mutations", row, withMediaKey(row, next));
  }

  const scope = (row) => [row.provider, row.connection_id, row.remote_scope_key, row.representation];
  const queue = ctx.rows("personal_watchlist_sync_queue");
  applyMoves(ctx, "personal_watchlist_sync_queue", queue,
    wantedFrom(queue, (row) => chain.get(row.media_key) || (listed.has(row.media_key) || recorded.has(row.media_key) ? null : movedKey(row.media_key, json(row.media_json).title))),
    { scope, patch: withMediaKey });

  // What a server holds belongs to the title its own record names.
  const ownKey = (row) => {
    const media = json(row.media_json);
    // The server's ids name another title than the record: leave it unattached.
    if (row.provider_ids_json && idsConflict(media, json(row.provider_ids_json))) return null;
    const next = movedKey(row.media_key, media.title)
      || (chain.has(row.media_key) && ID_KEY.test(row.media_key) ? repairedIdKey({ ...media, media_key: row.media_key, media_type: media.media_type }) : null);
    const title = canonical.find((entry) => entry.media_key === row.media_key);
    if (title && chain.has(row.media_key) && recognised(media.title) === recognised(title.title) && !idsConflict(media, title)) return chain.get(row.media_key);
    return next;
  };
  const items = ctx.rows("personal_watchlist_provider_items");
  applyMoves(ctx, "personal_watchlist_provider_items", items, wantedFrom(items, ownKey),
    { scope: (row) => [...scope(row), row.provider_item_id], patch: withMediaKey });
  for (const row of ctx.rows("personal_watchlist_activity")) {
    const next = movedKey(row.media_key, json(row.media_json).title);
    if (next) ctx.update("personal_watchlist_activity", row, withMediaKey(row, next));
  }
}

function playlistChanges(ctx) {
  const items = ctx.rows("personal_list_items");
  const wanted = wantedFrom(items, (row) => movedKey(row.media_key, titleOf(row), { episode: row.media_type === "episode" }));
  const moves = applyMoves(ctx, "personal_list_items", items, wanted, { scope: (row) => [row.list_id] });
  const renamed = new Map(items.filter((row) => moves.has(row.rid)).map((row) => [JSON.stringify([row.list_id, row.media_key]), wanted.get(row.rid)]));
  if (!renamed.size) return;
  for (const table of ["personal_list_item_exclusions", "personal_list_item_availability", "personal_list_entry_ledger"]) {
    for (const row of ctx.rows(table)) {
      const next = renamed.get(JSON.stringify([row.list_id, row.media_key]));
      if (next) ctx.update(table, row, { media_key: next });
    }
  }
}

// A stored dismissal alias, moved when the old rule made it from this title.
function movedAlias(alias, names) {
  const show = withoutYears(names.show);
  const showPart = () => [upNextSlug(show), personalTitlePart(show, upNextSlug)];
  let match = /^(coordinate:)([^:]*)(:s.*)$/.exec(alias);
  if (match) {
    const title = clean(names.show);
    return match[2] && title && match[2] === dismissalShowSlug(title) ? match[1] + dismissalShowPart(title) + match[3] : alias;
  }
  match = /^((?:show|season):title:)([^:]*)(:s-?\d+)?$/.exec(alias);
  if (match) {
    const [old, next] = showPart();
    return show && match[2] === old ? match[1] + next + (match[3] || "") : alias;
  }
  match = /^(episode\|)(title|unknown):([^|]*)(\|.*)?$/.exec(alias);
  if (match) {
    const [old, next] = showPart();
    const same = match[3] === (old || "item") && next !== old && show;
    return same ? `${match[1]}title:${next}${match[4] || ""}` : alias;
  }
  match = /^(movie\|title:)([^|]*)(\|.*)?$/.exec(alias);
  if (match) {
    const title = withoutYears(names.title);
    const old = upNextSlug(title);
    const next = personalTitlePart(title, upNextSlug);
    return title && next !== old && match[2] === (old || "item") ? match[1] + next + (match[3] || "") : alias;
  }
  // A stored canonical key, as its own alias would be.
  match = /^((?:legacy|key):)((?:movie|episode)\|.*)$/.exec(alias);
  if (match) return match[1] + movedAlias(match[2], names);
  match = /^((?:legacy|key):)((?:movie|episode|tv):.*:title:.*)$/.exec(alias);
  if (match && /^u\./.test(titleKeyPart(names.title))) return match[1] + movedWatchKey(match[2], names.title);
  return alias;
}

function movedWatchKey(key, title) {
  const match = /^((?:movie|episode|tv):[^:|]*:[^:|]*:title:)([^|]*)$/.exec(key);
  if (!match || /^u\.[a-f0-9]{32}$/.test(match[2])) return key;
  const part = titleKeyPart(title);
  return /^u\./.test(part) ? match[1] + part : key;
}

function upNextChanges(ctx) {
  for (const row of ctx.rows("up_next_dismissals")) {
    const snapshot = json(row.snapshot_json);
    const episode = clean(row.media_type || snapshot.media_type).toLowerCase() === "episode";
    const names = {
      show: row.show_title || snapshot.show_title || snapshot.showTitle || "",
      title: row.title || snapshot.title || (episode ? "" : snapshot.name) || "",
    };
    const aliases = json(row.aliases_json, []);
    if (!Array.isArray(aliases)) continue;
    const next = [...new Set(aliases.map((alias) => movedAlias(clean(alias), names)))];
    if (next.some((alias, at) => alias !== aliases[at])) ctx.update("up_next_dismissals", row, { aliases_json: JSON.stringify(next) });
  }
  for (const row of ctx.rows("dropped_titles")) {
    const title = withoutYears(row.title);
    const old = upNextSlug(title);
    const part = personalTitlePart(title, upNextSlug);
    const aliases = json(row.aliases_json, []);
    if (!old || part === old || !Array.isArray(aliases)) continue;
    const next = aliases.map((alias) => (alias === `${row.media_type}:title:${old}` ? `${row.media_type}:title:${part}` : alias));
    if (next.some((alias, at) => alias !== aliases[at])) ctx.update("dropped_titles", row, { aliases_json: JSON.stringify(next) });
  }
  const manual = ctx.rows("up_next_manual_shows");
  applyMoves(ctx, "up_next_manual_shows", manual, wantedFrom(manual, (row) => {
    const title = withoutYears(row.title);
    const part = personalTitlePart(title, upNextSlug);
    return title && row.id === `title:${upNextSlug(title)}` && part !== upNextSlug(title) ? `title:${part}` : null;
  }), { field: "id" });
}

function artworkChanges(ctx) {
  const posters = ctx.rows("media_artwork");
  const next = (row, title) => movedKey(row.identity_key, title);
  applyMoves(ctx, "media_artwork", posters, wantedFrom(posters, (row) => next(row, row.title)), { field: "identity_key" });
  // A season poster has no title of its own: the show poster under its key does.
  const titles = new Map(posters.map((row) => [row.identity_key, row.title]));
  const seasons = ctx.rows("season_artwork");
  applyMoves(ctx, "season_artwork", seasons, wantedFrom(seasons, (row) => next(row, titles.get(row.identity_key))),
    { field: "identity_key", scope: (row) => [row.season_number] });
}

export function personalKeyChanges({ db, update, skip }) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all());
  const rows = (table) => (tables.has(table) ? db.prepare(`SELECT rowid AS rid,* FROM ${table}`).all() : []);
  const ctx = { db, update, skip, rows };
  ratingChanges(ctx);
  watchlistChanges(ctx);
  playlistChanges(ctx);
  upNextChanges(ctx);
  artworkChanges(ctx);
}
