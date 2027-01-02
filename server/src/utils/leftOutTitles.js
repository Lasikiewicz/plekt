import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { titleKey } from './initialSyncMatches.js';
import { namesDifferToRecognise } from "./mediaRecordIdentity.js";

// Titles the first sync held on a media server and the person chose to leave out so scheduled sync could resume
// (setup test fixes, step 2). Each record belongs to one connection. Nothing automatic writes such a title to that
// server, in either direction, until an approved write is confirmed there or the person takes the choice back.
// Read from the database every time: a choice applies to the very next event, in every process.

export const LEFT_OUT_TITLE_DETAIL = 'You left this title out of this server on the Initial sync page, so it is not sent there. Resolve it there, or pick it yourself in Force Sync or Full Sync.';
// On a payload: `true` when the person picked this very title, 'restore' to finish a rewatch that had already unmarked it.
export const LEFT_OUT_APPROVED_KEY = 'leftOutTitlesApproved';

const text = (value) => String(value ?? '').trim();
const coordinate = (value) => (value === null || value === undefined || value === '' || !Number.isInteger(Number(value)) ? null : Number(value));
const NAMESPACES = ['imdb', 'tmdb', 'tvdb'];
const anyRecord = db.prepare('SELECT 1 FROM left_out_titles LIMIT 1');
const alike = db.prepare('SELECT * FROM left_out_titles WHERE title_key=? OR imdb_id=? OR tmdb_id=? OR tvdb_id=?');
const byItem = db.prepare('SELECT * FROM left_out_titles WHERE provider=? AND instr(item_ids,?)>0');

function pickIds(...sources) {
  const ids = {};
  for (const name of NAMESPACES) {
    const value = sources.map((source) => text(source?.[name] ?? source?.[`${name}_id`])).find(Boolean);
    if (value) ids[name] = value.toLowerCase();
  }
  return ids;
}

// What a payload says it is. An episode is compared by its show's IDs plus season and episode, as Plekt's sync
// payloads carry them; IDs known to belong to the episode itself are not comparable with those.
function identityOf(media = {}) {
  const named = text(media.type || media.media_type || media.mediaType).toLowerCase();
  const type = named === 'episode' || (!named && coordinate(media.season) != null) ? 'episode' : 'movie';
  if (type === 'movie') {
    const ids = pickIds(media.ids, media);
    return { type, season: null, episode: null, ids, title: titleKey(media.title), media: { title: text(media.title) } };
  }
  const show = pickIds(media.showIds, media.show_ids, { imdb: media.show_imdb_id, tmdb: media.show_tmdb_id, tvdb: media.show_tvdb_id });
  const own = text(media.idScope).toLowerCase() === 'episode' ? {} : pickIds(media.ids, media);
  const code = /^(.*?)\s*(?:-\s*)?\bS(\d{1,3})E(\d{1,4})\b/i.exec(text(media.title));
  const name = text(media.showTitle || media.show_title || media.seriesTitle) || text(code?.[1]) || text(media.title);
  return {
    media: { title: name },
    type, season: coordinate(media.season) ?? coordinate(code?.[2]), episode: coordinate(media.episode) ?? coordinate(code?.[3]),
    ids: Object.keys(show).length ? show : own,
    title: titleKey(name),
  };
}

function targetOf(target) {
  if (!target || typeof target !== 'object') return { provider: text(target).toLowerCase(), connectionId: '', primary: true };
  return { provider: text(target.provider || target.target).toLowerCase(), connectionId: text(target.connectionId || target.connection_id),
    primary: target.isPrimary === true || target.isLegacy === true };
}

// A target without a connection ID is a single-server setup: any record of that app counts.
function onConnection(row, { provider, connectionId, primary }) {
  if (!connectionId || row.connection_id === connectionId) return true;
  return primary && row.connection_id === `legacy:${provider}`;
}

// By ID when both sides carry the same kind of ID. The title decides only when they have none in common.
function sameTitle(row, identity) {
  const ids = pickIds(row);
  const shared = NAMESPACES.filter((name) => ids[name] && identity.ids[name]);
  if (shared.length) return shared.some((name) => ids[name] === identity.ids[name]);
  return Boolean(identity.title) && row.title_key === identity.title && !namesDifferToRecognise(row, { ...identity.media, ids: identity.ids }, identity.type === "episode");
}

/** Whether two payloads or stored rows are the same film or episode, by the same rules. */
export function isSameTitle(one, other) {
  const [a, b] = [identityOf(one), identityOf(other)];
  const row = { ...a.media, ids: a.ids, ...a.ids, title_key: a.title };
  return a.type === b.type && a.season === b.season && a.episode === b.episode && sameTitle(row, b);
}

function matching(media, target, { itemIds = [] } = {}) {
  if (!anyRecord.get()) return [];
  const wanted = targetOf(target);
  if (!wanted.provider) return [];
  const identity = identityOf(media || {});
  const found = new Map();
  // NULL never equals anything, so a missing ID or title finds nothing.
  for (const row of alike.all(identity.title || null, identity.ids.imdb || null, identity.ids.tmdb || null, identity.ids.tvdb || null)) {
    if (row.provider === wanted.provider && row.media_type === identity.type && row.season === identity.season && row.episode === identity.episode
      && onConnection(row, wanted) && sameTitle(row, identity)) found.set(row.id, row);
  }
  if (!found.size) {
    for (const id of new Set(itemIds.map(text).filter(Boolean))) {
      for (const row of byItem.all(wanted.provider, JSON.stringify(id))) if (onConnection(row, wanted)) found.set(row.id, row);
    }
  }
  return [...found.values()];
}

export const hasLeftOutTitles = () => Boolean(anyRecord.get());

/** Why this title must not be written to this server, or an empty string. `itemIds` are that server's own item IDs. */
export function leftOutTitleReason(media, target, options = {}) {
  if ([true, 'restore'].includes(media?.[LEFT_OUT_APPROVED_KEY])) return '';
  return matching(media, target, options).length ? LEFT_OUT_TITLE_DETAIL : '';
}

/** Splits targets into those still allowed and policy skips for those the title was left out of. */
export function partitionLeftOutTargets(media, targets = [], decision = 'skipped_by_policy') {
  const allowed = [];
  const skipped = [];
  for (const target of targets) {
    const detail = leftOutTitleReason(media, target);
    if (detail) skipped.push({ ...(typeof target === 'object' ? target : { provider: target, target }), decision, detail, leftOutTitle: true });
    else allowed.push(target);
  }
  return { allowed, skipped };
}

/** An approved write was confirmed on this server: the title is resolved there. Returns how many records went. */
export function clearLeftOutTitle(media, target, options = {}) {
  const rows = matching(media, target, options);
  for (const row of rows) db.prepare('DELETE FROM left_out_titles WHERE id=?').run(row.id);
  return rows.length;
}

/** Stores the choice for held rows of the first sync. Every row must name its connection. */
export function leaveOutTitles(rows = []) {
  const insert = db.prepare(`INSERT OR REPLACE INTO left_out_titles(id,connection_id,provider,media_type,title,show_title,title_key,season,episode,imdb_id,tmdb_id,tvdb_id,item_ids,reason,detail,created_at)
    VALUES(@id,@connection_id,@provider,@media_type,@title,@show_title,@title_key,@season,@episode,@imdb_id,@tmdb_id,@tvdb_id,@item_ids,@reason,@detail,@created_at)`);
  db.transaction(() => {
    for (const row of rows) {
      const identity = identityOf(row);
      const itemIds = (row.itemIds || []).map(String);
      insert.run({
        id: createHash('sha256').update(JSON.stringify([row.connectionId, identity, itemIds])).digest('hex'),
        connection_id: row.connectionId, provider: row.provider, media_type: identity.type, title: row.title || '', show_title: row.showTitle || '', title_key: identity.title || '',
        season: identity.season, episode: identity.episode, imdb_id: identity.ids.imdb || '', tmdb_id: identity.ids.tmdb || '', tvdb_id: identity.ids.tvdb || '',
        item_ids: JSON.stringify(itemIds), reason: row.reason || '', detail: row.detail || '', created_at: Date.now(),
      });
    }
  }).immediate();
  return rows.length;
}

export function listLeftOutTitles(connectionId) {
  return db.prepare('SELECT * FROM left_out_titles WHERE connection_id=? ORDER BY show_title,title,season,episode').all(connectionId)
    .map((row) => ({ id: row.id, connectionId: row.connection_id, provider: row.provider, type: row.media_type, title: row.title, showTitle: row.show_title,
      season: row.season, episode: row.episode, ids: pickIds(row), itemIds: JSON.parse(row.item_ids || '[]'), reason: row.reason, detail: row.detail }));
}

export function takeBackLeftOutTitles(connectionId) {
  return db.prepare('DELETE FROM left_out_titles WHERE connection_id=?').run(connectionId).changes;
}

// ---- Force Sync plans. They have no per-title choice, so a left-out title is taken out of the plan and listed as skipped.
export function leftOutActionReason(action = {}) {
  return ['mark_played', 'mark_unplayed'].includes(action.kind)
    ? leftOutTitleReason(action.media, { provider: action.target, connectionId: action.connectionId, isPrimary: !action.connectionId }) : '';
}

export function withoutLeftOutWrites(actions = [], skipped = []) {
  if (!hasLeftOutTitles()) return actions;
  return actions.filter((action) => {
    const reason = leftOutActionReason(action);
    if (reason) skipped.push({ code: "left_out", kind: "withheld", side: action.connectionId || action.target, mediaKey: action.mediaKey, title: action.media?.title, target: action.target, ...(action.connectionId ? { connectionId: action.connectionId } : {}), reason });
    return !reason;
  });
}
