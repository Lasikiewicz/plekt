// Pure with respect to the application: the caller owns the SQLite connection
// and its transaction. Collect before writing so references see the same keys.
import { canonicalShowTitleKey, initialTitleKey, rekeyMediaTitle, showTitleFrom } from "./mediaRecordIdentity.js";
import { parseCompressedJson } from "./jsonCompression.js";
import { activityKeyChanges } from "./syncActivityIdentity.js";
import { movableKeys } from "./titleKeyMoves.js";
import { personalKeyChanges } from "./personalKeyChanges.js";

const moved = /:title:u\.[a-f0-9]{32}$/;
const watchFormat = /^(movie|episode|tv):[^:|]*:[^:|]*:title:/;
const oldTitle = (key) => watchFormat.test(key) && !moved.test(key);
const newKey = (key, title) => rekeyMediaTitle(key, title);
const ref = (...values) => JSON.stringify(values);
const json = (value) => parseCompressedJson(value, {}) || {};

// Decompressing every activity payload took seconds at each database open. A
// row's activity keys are only set when it is inserted, so once the newest
// compressed row has been checked, nothing up to it needs reading again. The
// mark also holds that row's creation time, so a row number that has since been
// filled by another row is read again.
const ACTIVITY_MARK = "titleKeyActivityMark";

export function readActivityMark(db) {
  const saved = json(db.prepare("SELECT data FROM runtime_state WHERE id=?").get(ACTIVITY_MARK)?.data);
  if (!saved.rowid) return 0;
  const row = db.prepare("SELECT created_at FROM sync_history WHERE rowid=?").get(saved.rowid);
  return row && row.created_at === saved.createdAt ? saved.rowid : 0;
}

export function writeActivityMark(db) {
  const row = db.prepare("SELECT rowid AS rid,created_at FROM sync_history WHERE typeof(raw_payload_debug)='blob' ORDER BY rowid DESC LIMIT 1").get();
  if (!row || readActivityMark(db) === row.rid) return;
  db.prepare("INSERT INTO runtime_state (id,data,updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at")
    .run(ACTIVITY_MARK, JSON.stringify({ rowid: row.rid, createdAt: row.created_at }), Date.now());
}

export function clearActivityMark(db) {
  db.prepare("DELETE FROM runtime_state WHERE id=?").run(ACTIVITY_MARK);
}

export function patchedMedia(row, key, episode) {
  const data = json(row.media_json);
  const changes = {};
  for (const field of ["media_key", "mediaKey"]) {
    if (key && data[field] && data[field] === row.media_key.split("|")[0]) changes[field] = key.split("|")[0];
  }
  if (episode && data.rewatchEpisodeKey === row.rewatch_episode_key) changes.rewatchEpisodeKey = episode;
  return Object.keys(changes).length ? { media_json: JSON.stringify({ ...data, ...changes }) } : {};
}

function rewatchChanges({ db, update, skip, fullRestore }) {
  const episodes = new Map();
  const runs = db.prepare("SELECT rowid AS rid,* FROM rewatch_runs").all();
  const wanted = [];
  for (const run of runs) {
    run.normalized = run.show_title && canonicalShowTitleKey(showTitleFrom(run.show_title));
    if (run.status !== "active" || !run.normalized || run.normalized === run.show_title_key) continue;
    if (run.show_key === "title:" + run.show_title_key) wanted.push([run.rid, "title:" + run.normalized]);
  }
  const showKeys = movableKeys(wanted, runs.filter((run) => run.status === "active").map((run) => ({ rid: run.rid, key: run.show_key })));
  const stored = db.prepare("SELECT rowid AS rid,* FROM rewatch_episodes WHERE run_id=?");
  const targeted = db.prepare("SELECT DISTINCT episode_key FROM rewatch_targets WHERE run_id=?").pluck();
  for (const run of runs) {
    const title = run.normalized;
    const show = {};
    if (title && title !== run.show_title_key) {
      show.show_title_key = title;
      if (run.show_key === "title:" + run.show_title_key) {
        if (run.status === "active" && !showKeys.has(run.rid)) skip("rewatch_runs", run, run.show_key);
        else show.show_key = "title:" + title;
      }
      update("rewatch_runs", run, show);
    }
    const entries = stored.all(run.id);
    const keys = new Map(entries.map((e) => [e.rid, newKey(e.episode_key, e.title)]));
    const held = entries.map((e) => ({ rid: e.rid, key: e.episode_key }));
    // A target left without its episode still holds its key in the targets table.
    const present = new Set(entries.map((e) => e.episode_key));
    for (const key of targeted.all(run.id)) if (!present.has(key)) held.push({ rid: null, key });
    const moves = movableKeys(
      entries.filter((e) => keys.get(e.rid) !== e.episode_key).map((e) => [e.rid, keys.get(e.rid)]),
      held
    );
    for (const e of entries) {
      const patch = { ...show };
      // A full restore imports the run and its episodes in separate batches.
      if (title) patch.show_title_key = title;
      if (e.show_key === "title:" + e.show_title_key && run.show_key === "title:" + title) patch.show_key = run.show_key;
      if (moves.has(e.rid)) {
        patch.episode_key = moves.get(e.rid);
        episodes.set(ref(run.id, e.episode_key), patch.episode_key);
        fullRestore?.set(ref(run.id, e.episode_key), patch.episode_key);
      } else if (keys.get(e.rid) !== e.episode_key) skip("rewatch_episodes", e, e.episode_key);
      update("rewatch_episodes", e, patch);
    }
  }
  if (episodes.size) {
    for (const row of db.prepare("SELECT rowid AS rid,run_id,episode_key FROM rewatch_targets").iterate()) {
      const key = episodes.get(ref(row.run_id, row.episode_key));
      if (key) update("rewatch_targets", row, { episode_key: key });
    }
  }
  return episodes;
}

function siloChanges({ db, update, skip }) {
  const matches = new Map();
  const content = (r) => ref(r.connection_id, r.silo_server_id, r.profile_id, r.content_id || r.media_item_id);
  const remember = (row, key) => {
    if (!(row.content_id || row.media_item_id)) return;
    const id = content(row);
    if (!matches.has(id)) matches.set(id, new Set());
    matches.get(id).add(key);
  };
  // Neither a native ID from another account nor a shared old key is evidence.
  for (const row of db
    .prepare(
      "SELECT r.rowid AS rid,r.*,w.title FROM silo_playback_receipts r LEFT JOIN watch_history w ON w.id=r.watch_history_id WHERE r.media_key LIKE '%:title:%'"
    )
    .iterate()) {
    const key = newKey(row.media_key, row.title);
    if (row.title) remember(row, key);
    if (key !== row.media_key) update("silo_playback_receipts", row, { media_key: key });
    else if (oldTitle(key) && !row.title) skip("silo_playback_receipts", row, key);
  }
  const pending = [];
  for (const row of db.prepare("SELECT rowid AS rid,* FROM silo_writeback_deliveries WHERE media_key LIKE '%:title:%'").iterate()) {
    const title = json(row.payload_json).media?.title;
    if (!title) {
      if (oldTitle(row.media_key)) pending.push(["silo_writeback_deliveries", row]);
      continue;
    }
    const key = newKey(row.media_key, title);
    remember(row, key);
    update("silo_writeback_deliveries", row, { media_key: key });
  }
  for (const row of db.prepare("SELECT rowid AS rid,* FROM silo_state_observations WHERE media_key LIKE '%:title:%'").iterate()) {
    if (oldTitle(row.media_key)) pending.push(["silo_state_observations", row]);
  }
  for (const [table, row] of pending) {
    const keys = matches.get(content(row));
    const key = keys?.size === 1 ? [...keys][0] : null;
    if (key && key.split(":title:")[0] === row.media_key.split(":title:")[0]) update(table, row, { media_key: key });
    else skip(table, row, row.media_key);
  }
}

function markerChanges({ db, insert, skip }) {
  const markers = db.prepare("SELECT rowid AS rid,* FROM deleted_watch_suppressions WHERE identity_key LIKE 'media:%:title:%'").all();
  if (!markers.length) return;
  const index = new Map();
  const byDate = (source, key, date) => ref(source, key, date);
  for (const row of db
    .prepare("SELECT media_key,source,payload FROM watch_audit_events WHERE event_type='history_deleted' AND media_key LIKE '%:title:%'")
    .iterate()) {
    const record = json(row.payload).record;
    if (!record?.title || !record.watched_at || record.media_key !== row.media_key) continue;
    const stamp = new Date(record.watched_at);
    if (!Number.isFinite(stamp.getTime())) continue;
    const id = byDate(String(record.source || row.source).toLowerCase(), "media:" + row.media_key, stamp.toISOString());
    if (!index.has(id)) index.set(id, new Set());
    index.get(id).add("media:" + newKey(row.media_key, record.title));
  }
  const existing = new Set(markers.map((r) => byDate(r.source, r.identity_key, r.watched_at)));
  for (const row of markers) {
    if (!oldTitle(row.identity_key.slice(6))) continue;
    const keys = index.get(byDate(row.source, row.identity_key, row.watched_at));
    if (keys?.size !== 1) {
      skip("deleted_watch_suppressions", row, row.identity_key);
      continue;
    }
    const [identity_key] = keys;
    const id = byDate(row.source, identity_key, row.watched_at);
    if (existing.has(id)) continue;
    existing.add(id);
    insert("deleted_watch_suppressions", { source: row.source, identity_key, watched_at: row.watched_at, deleted_at: row.deleted_at });
  }
}

function otherChanges(ctx) {
  const { db, update, skip } = ctx;
  const episodes = rewatchChanges(ctx);
  const exists = db.prepare("SELECT 1 FROM rewatch_episodes WHERE run_id=? AND episode_key=?");
  // A review can arrive after its episode has already moved. Its title can be
  // worded differently, so the run's own episode titles are tried as well.
  const runEpisodes = db.prepare("SELECT episode_key,title FROM rewatch_episodes WHERE run_id=?");
  const movedEpisode = (row) => {
    const old = row.rewatch_episode_key || "";
    const key = newKey(old, row.title);
    if (key === old) return undefined;
    if (exists.get(row.rewatch_run_id, key)) return key;
    return runEpisodes.all(row.rewatch_run_id).find((episode) => episode.episode_key !== old && newKey(old, episode.title) === episode.episode_key)?.episode_key;
  };
  for (const row of db
    .prepare("SELECT rowid AS rid,* FROM manual_watch_reviews WHERE media_key LIKE '%:title:%' OR rewatch_episode_key LIKE '%:title:%'")
    .iterate()) {
    const media_key = newKey(row.media_key, row.title);
    const episode = episodes.get(ref(row.rewatch_run_id, row.rewatch_episode_key)) || movedEpisode(row);
    const changes = { ...patchedMedia(row, media_key, episode), media_key };
    if (episode) changes.rewatch_episode_key = episode;
    update("manual_watch_reviews", row, changes);
  }
  for (const row of db.prepare("SELECT rowid AS rid,media_type,title,show_title,title_key FROM left_out_titles").iterate()) {
    const show = row.show_title || row.title.match(/^(.*?)\s*(?:-\s*)?\bS\d{1,3}E\d{1,4}\b/i)?.[1];
    const title = row.media_type === "episode" ? show || row.title : row.title;
    if (title) update("left_out_titles", row, { title_key: initialTitleKey(title) });
  }
  for (const row of db
    .prepare("SELECT rowid AS rid,media_key,media_json FROM up_next_removal_jobs WHERE media_key LIKE '%:title:%'")
    .iterate()) {
    if (!oldTitle(row.media_key)) continue;
    const title = json(row.media_json).title;
    if (!title) skip("up_next_removal_jobs", row, row.media_key);
    else {
      const media_key = newKey(row.media_key, title);
      update("up_next_removal_jobs", row, { media_key, ...patchedMedia(row, media_key) });
    }
  }
  // Snapshots store native item IDs and a hashed account/library scope only.
  siloChanges(ctx);
  markerChanges(ctx);
  personalKeyChanges(ctx);
  // Do not parse a lifetime of plain ASCII payloads on every boot. A show
  // may be provided separately, and its episode code can be the only word. A
  // compressed payload cannot be examined here, so those are read, once each:
  // see the activity mark above.
  const candidates = db.prepare(`SELECT rowid AS rid,media_type,title,raw_payload_debug,activity_group_key,activity_item_key
    FROM sync_history WHERE title<>'' AND (
      octet_length(title)<>length(title) OR title NOT GLOB '*[a-zA-Z0-9]*'
      OR (lower(media_type) IN ('episode','show','series','tv','season') AND (
        (instr(title,'-')>0 AND title GLOB '*[sS][0-9]*' AND substr(title,1,instr(title,'-')-1) NOT GLOB '*[a-zA-Z0-9]*')
        OR (typeof(raw_payload_debug)='blob' AND rowid>?)
        OR octet_length(raw_payload_debug)<>length(raw_payload_debug)
        OR CASE WHEN typeof(raw_payload_debug)='text' AND json_valid(raw_payload_debug) THEN
             coalesce(json_extract(raw_payload_debug,'$.showTitle'),json_extract(raw_payload_debug,'$.show_title'),'x') NOT GLOB '*[a-zA-Z0-9]*'
           END)))`);
  for (const row of candidates.iterate(ctx.activityMark || 0)) {
    const rawPayloadDebug = json(row.raw_payload_debug);
    update("sync_history", row, activityKeyChanges({ ...row, rawPayloadDebug }));
  }
}

export function collectTitleChanges(db, { table, rowids, fullRestore, activityMark } = {}) {
  const operations = [];
  const shared = new Set();
  function update(table, row, patch) {
    const fields = Object.keys(patch).filter((field) => row[field] !== patch[field]);
    if (!fields.length) return;
    const pick = (source) => Object.fromEntries(fields.map((field) => [field, source[field]]));
    operations.push({ table, rid: row.rid, before: pick(row), after: pick(patch) });
    if (fields.includes("media_key")) shared.add(row.media_key);
  }
  const insert = (table, after) => operations.push({ table, after });
  const skip = (table, row, key) => operations.push({ table, rid: row.rid, unresolved: key });
  const base = ["watch_history", "playstate", "playback_progress", "companion_deletions"];
  for (const name of base) {
    if (table && name !== table) continue;
    // Narrow on the covering index before fetching titles from history. Do
    // not reject ordinary titles starting with u. (for example U.N.C.L.E.).
    const filter = rowids?.length
      ? "rowid IN (" + rowids.map(() => "?").join(",") + ")"
      : name === "watch_history"
        ? "rowid IN (SELECT rowid FROM watch_history INDEXED BY idx_watch_history_media_key WHERE media_key LIKE '%:title:%' AND media_key NOT GLOB '*:title:u." +
          "[0-9a-f]".repeat(32) +
          "')"
        : "media_key LIKE '%:title:%'";
    const rows = db.prepare("SELECT rowid AS rid,media_key,title FROM " + name + " WHERE " + filter);
    for (const row of rows.iterate(...(rowids || []))) {
      if (!oldTitle(row.media_key)) continue;
      if (!row.title?.trim()) skip(name, row, row.media_key);
      else update(name, row, { media_key: newKey(row.media_key, row.title) });
    }
  }
  if (!table || !base.includes(table)) otherChanges({ db, update, insert, skip, fullRestore, activityMark });
  if (shared.size || table === "poster_cache") {
    for (const row of db.prepare("SELECT rowid AS rid,* FROM poster_cache WHERE media_key LIKE '%:title:%'").iterate()) {
      if (!shared.has(row.media_key)) continue;
      const { rid, ...before } = row;
      operations.push({ table: "poster_cache", rid, before });
    }
  }
  return operations;
}
