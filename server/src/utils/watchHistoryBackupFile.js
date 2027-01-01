// Writing a watch-history backup file. Database-free (it opens its own
// connection): the backup worker runs this away from the main thread
// (watchHistoryBackupWorker.js).
import fs from "node:fs";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { DELETION_COLUMNS } from "./companion/historyTables.js";
import { SECTION_TABLES, personalSectionCounts, tableExists } from "./personalSectionTables.js";
import { FORMAT, PERSONAL_VERSION, VERSION, checksum, readBackupDocument } from "./watchHistoryRestoreFile.js";

const WATCH_HISTORY_SQL = `
  SELECT id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id,
    tvdb_id, season, episode, sync_action, sync_dispatch_telemetry, sync_match_ignored_at, watch_provenance, media_key, show_title,
    show_title_lower, episode_title, episode_title_status, episode_title_checked_at,
    episode_title_resolution_error, created_at, updated_at
  FROM watch_history ORDER BY id`;
const PLAYSTATE_SQL = `
  SELECT media_key, title, title_lower, media_type, state, watched_at, last_source,
    sources, imdb_id, tmdb_id, tvdb_id, season, episode, updated_at
  FROM playstate ORDER BY media_key`;
const PROGRESS_SQL = `
  SELECT media_key, title, media_type, source, imdb_id, tmdb_id, tvdb_id, season,
    episode, position_ms, duration_ms, progress, updated_at, episode_order
  FROM playback_progress ORDER BY media_key`;

function personalSections(database, sections) {
  return Object.fromEntries(sections.map((section) => [section, Object.fromEntries(SECTION_TABLES[section].map((table) => [
    table, tableExists(database, table) ? database.prepare(`SELECT * FROM ${table}`).all() : [],
  ]))]));
}

function backupDocument(database, sections) {
  const rows = (sql) => database.prepare(sql).all();
  const watchHistory = rows(WATCH_HISTORY_SQL);
  const playstate = rows(PLAYSTATE_SQL);
  const playbackProgress = rows(PROGRESS_SQL);
  const personal = personalSections(database, sections);
  const data = {
    watchHistory, playstate, playbackProgress,
    companionDeletions: rows(`SELECT id, ${DELETION_COLUMNS.join(", ")} FROM companion_deletions ORDER BY id`),
    ...(sections.length ? { personal } : {}),
  };
  return {
    format: FORMAT,
    version: sections.length ? PERSONAL_VERSION : VERSION,
    createdAt: new Date().toISOString(),
    ...(sections.length ? { sections } : {}),
    counts: {
      watchHistory: watchHistory.length,
      playstate: playstate.length,
      playbackProgress: playbackProgress.length,
      ...personalSectionCounts(personal),
    },
    dataChecksum: checksum(Buffer.from(JSON.stringify(data), "utf8")),
    data,
  };
}

// Everything is read in one transaction, so the file is one moment of the
// database whatever is written meanwhile. `verify` reads the finished file back.
export function writeBackupFile({ dbPath, file, sections = [], verify = false }) {
  const database = new Database(dbPath, { readonly: true, fileMustExist: true });
  let document;
  try {
    database.pragma("busy_timeout = 60000");
    document = database.transaction(() => backupDocument(database, sections))();
  } finally {
    database.close();
  }
  const compressed = zlib.gzipSync(Buffer.from(`${JSON.stringify(document)}\n`, "utf8"), { level: 9 });
  const { createdAt, counts } = document;
  document = null;
  fs.writeFileSync(file, compressed, { mode: 0o600 });
  if (verify) readBackupDocument(file);
  return { sizeBytes: compressed.length, checksum: checksum(compressed), createdAt, counts };
}
