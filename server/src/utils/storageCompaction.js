import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import sharp from "sharp";
import { FULL_BACKUPS_DIR, MEDIA_DIR } from "../paths.js";
import { toCompressedJson, parseCompressedJson } from "./jsonCompression.js";
import { extractTmdbExternalTvdbId, extractTmdbSeasonPosters } from "./sharedMetadataStore.js";
import { ARTWORK_SIZES, ARTWORK_WEBP_EFFORT, writeArtworkFile } from "./posterCache.js";
import { freeBytesAt, readEncryptedEnvelope } from "./plektRestore.js";
import { ENCRYPTED_BACKUP_FORMAT, FULL_BACKUP_FILE_PATTERN } from "./backupNames.js";

import { LOOP_SLICE_MS, runToEnd, yieldToEventLoop } from "./eventLoop.js";

const pbkdf2 = promisify(crypto.pbkdf2);

const SHARED_COMPRESSED_COLUMNS = [
  { table: "tmdb_metadata_cache", dataCol: "details", backfillTmdb: true },
  { table: "tmdb_season_cache", dataCol: "details" },
  { table: "tmdb_search_cache", dataCol: "response" },
  { table: "tmdb_person_cache", dataCol: "details" },
  { table: "tvdb_metadata_cache", dataCol: "details" },
  { table: "tvdb_season_cache", dataCol: "details" },
  { table: "omdb_cache", dataCol: "data" },
  { table: "fanart_cache", dataCol: "data" },
  { table: "youtube_meta_cache", dataCol: "data" },
];

const USER_COMPRESSED_COLUMNS = [
  { table: "watch_audit_events", dataCol: "payload" },
  { table: "restore_reports", dataCol: "result_json" },
  { table: "restore_reports", dataCol: "log_json" },
];

const TRACKER_PLANS_SQL = "SELECT id, data FROM settings WHERE id LIKE 'tracker-full-sync-plan:%'";
// Rows looked at, and bytes held, before a pass writes and lets requests run.
const SCAN_ROWS = 5000;
const BATCH_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MIN_COMPRESS_BYTES = 512;
const DEFAULT_VACUUM_MIN_FREE_BYTES = 16 * 1024 * 1024;
const DEFAULT_VACUUM_MIN_FREE_RATIO = 0.15;
const VACUUM_DISK_MARGIN_BYTES = 64 * 1024 * 1024;
const FOLDER_TO_VARIANT = Object.freeze({
  posters: "poster",
  backdrops: "backdrop",
  profiles: "profile",
  logos: "logo",
});

function dbFileSize(database) {
  try {
    return database?.name && fs.existsSync(database.name) ? fs.statSync(database.name).size : 0;
  } catch {
    return 0;
  }
}

function readSpace(database) {
  const read = (name) => Number(database.pragma(name, { simple: true }) || 0);
  const pageSize = read("page_size") || 4096;
  const totalBytes = read("page_count") * pageSize;
  const freeBytes = read("freelist_count") * pageSize;
  return { totalBytes, freeBytes, freeRatio: totalBytes > 0 ? freeBytes / totalBytes : 0 };
}

function isLockError(error) {
  return String(error?.code || "").startsWith("SQLITE_BUSY") || String(error?.code || "").startsWith("SQLITE_LOCKED");
}

// A lock wait blocks every request in this process, so routine work gives up
// after `waitMs` instead of the connection's usual limit. `work` must be
// synchronous: the usual limit is back before anything else can run.
export function withLockWait(database, waitMs, work) {
  if (waitMs == null) return work();
  const usual = Number(database.pragma("busy_timeout", { simple: true }) || 0);
  database.pragma(`busy_timeout = ${Math.min(usual, waitMs)}`);
  try {
    return work();
  } finally {
    if (database.open) database.pragma(`busy_timeout = ${usual}`);
  }
}

// SQLite reports a checkpoint that another connection held up as a normal
// result row with busy = 1, not as an error.
export function truncateWal(database, { lockWaitMs = null } = {}) {
  try {
    const [row] = withLockWait(database, lockWaitMs, () => database.pragma("wal_checkpoint(TRUNCATE)")) || [];
    return { busy: Number(row?.busy || 0) !== 0, log: Number(row?.log ?? 0), checkpointed: Number(row?.checkpointed ?? 0) };
  } catch (error) {
    if (isLockError(error)) return { busy: true, log: 0, checkpointed: 0 };
    throw error;
  }
}

// VACUUM writes the whole new file through the WAL before it can shrink the
// old one. Its working copy is in memory while temp_store is MEMORY, as every
// Plekt connection sets it, and a second copy on disk otherwise.
export function vacuumHeadroom(database, { freeDiskBytes = freeBytesAt } = {}) {
  if (!database?.name || database.name === ":memory:") return { ok: true };
  const { totalBytes, freeBytes } = readSpace(database);
  const copies = Number(database.pragma("temp_store", { simple: true })) === 2 ? 1 : 2;
  const neededBytes = (totalBytes - freeBytes) * copies + VACUUM_DISK_MARGIN_BYTES;
  const availableBytes = Number(freeDiskBytes(path.dirname(database.name)));
  if (!Number.isFinite(availableBytes)) return { ok: false, reason: "unknown-disk-space", neededBytes, availableBytes: null };
  return availableBytes < neededBytes
    ? { ok: false, reason: "low-disk-space", neededBytes, availableBytes }
    : { ok: true, neededBytes, availableBytes };
}

export function hasReclaimableFreelist(
  database,
  {
    minFreeBytes = DEFAULT_VACUUM_MIN_FREE_BYTES,
    minFreeRatio = DEFAULT_VACUUM_MIN_FREE_RATIO,
  } = {},
) {
  if (!database) return false;
  try {
    const { freeBytes, freeRatio } = readSpace(database);
    return freeBytes >= minFreeBytes && freeRatio >= minFreeRatio;
  } catch {
    return false;
  }
}

export function vacuumIfReclaimable(
  database,
  {
    minFreeBytes = DEFAULT_VACUUM_MIN_FREE_BYTES,
    minFreeRatio = DEFAULT_VACUUM_MIN_FREE_RATIO,
    force = false,
    lockWaitMs = null,
    freeDiskBytes = freeBytesAt,
  } = {},
) {
  if (!database) return { vacuumed: false, beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 };
  const { totalBytes, freeBytes, freeRatio } = readSpace(database);
  if (!force && (freeBytes < minFreeBytes || freeRatio < minFreeRatio)) {
    return { vacuumed: false, beforeBytes: totalBytes, afterBytes: totalBytes, reclaimedBytes: 0 };
  }

  const beforeBytes = dbFileSize(database) || totalBytes;
  const deferred = (details) => ({ vacuumed: false, ...details, beforeBytes, afterBytes: beforeBytes, reclaimedBytes: 0 });
  const headroom = vacuumHeadroom(database, { freeDiskBytes });
  if (!headroom.ok) {
    console.warn(`Database rewrite skipped for ${path.basename(database.name)}: ${headroom.reason}.`);
    return deferred(headroom);
  }
  // A reader that holds the WAL now would also stop the rewritten copy from
  // being moved into the file, leaving a WAL as large as the database.
  if (truncateWal(database, { lockWaitMs }).busy) return deferred({ busy: true, reason: "checkpoint-busy" });
  try {
    withLockWait(database, lockWaitMs, () => database.exec("VACUUM"));
  } catch (error) {
    if (isLockError(error)) return deferred({ busy: true, reason: "database-busy" });
    if (error?.code === "SQLITE_FULL") return deferred({ reason: "low-disk-space" });
    throw error;
  }
  const checkpointBusy = truncateWal(database, { lockWaitMs }).busy;
  // Until that checkpoint succeeds the file still has its old length.
  const afterBytes = (!checkpointBusy && dbFileSize(database)) || readSpace(database).totalBytes;
  return {
    vacuumed: true,
    ...(checkpointBusy ? { checkpointBusy } : {}),
    beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
  };
}

// Pages by rowid. Every table here is an ordinary rowid table, so the key is
// unique, never NULL (a TEXT primary key can be) and is the order rows are
// stored in. VACUUM may renumber the rowids of TEXT-keyed tables, so a position
// is only used within one run and every write checks the value it replaces.
//
// Yields { rows, savedBytes } after each committed batch and adds to `totals`.
function* compressColumnSteps(database, { table, dataCol, backfillTmdb = false }, totals, { batchSize, minBytes, sliceMs, lockWaitMs }) {
  const lastRow = database.prepare(`SELECT MAX(rowid) FROM ${table}`).pluck().get();
  const rangeEnd = database.prepare(`SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET ${SCAN_ROWS - 1}`).pluck();
  const selectRange = database.prepare(
    `SELECT rowid AS row_key, ${dataCol} AS raw_val
       FROM ${table}
      WHERE rowid > ? AND rowid <= ? AND typeof(${dataCol}) = 'text' AND LENGTH(${dataCol}) >= ?
      ORDER BY rowid LIMIT ?`,
  );
  const updateRow = backfillTmdb
    ? database.prepare(
      `UPDATE ${table}
          SET ${dataCol} = @val,
              tvdb_id = COALESCE(tvdb_id, @tvdb_id),
              season_posters = COALESCE(season_posters, @season_posters),
              original_language = COALESCE(original_language, @original_language),
              status = COALESCE(status, @status),
              poster_path = COALESCE(poster_path, @poster_path),
              cached_poster_url = COALESCE(cached_poster_url, @cached_poster_url),
              backdrop_path = COALESCE(backdrop_path, @backdrop_path),
              cached_backdrop_url = COALESCE(cached_backdrop_url, @cached_backdrop_url),
              tvdb_poster_url = COALESCE(tvdb_poster_url, @tvdb_poster_url)
        WHERE rowid = @key AND ${dataCol} = @raw`,
    )
    : database.prepare(`UPDATE ${table} SET ${dataCol} = @val WHERE rowid = @key AND ${dataCol} = @raw`);

  let after = Number.MIN_SAFE_INTEGER;
  while (lastRow != null && after < lastRow) {
    // Bounds the scan too: a table with nothing left to compress is still read in ranges.
    const end = Math.min(rangeEnd.get(after) ?? lastRow, lastRow);
    const deadline = performance.now() + sliceMs;
    const updates = [];
    let seen = 0;
    let heldBytes = 0;
    let position = end;
    for (const row of selectRange.iterate(after, end, minBytes, batchSize)) {
      seen += 1;
      const encoded = toCompressedJson(row.raw_val, { minBytes });
      if (Buffer.isBuffer(encoded)) {
        const rawBytes = Buffer.byteLength(row.raw_val, "utf8");
        updates.push({ rawBytes, params: { key: row.row_key, raw: row.raw_val, val: encoded, ...(backfillTmdb ? tmdbColumnsFrom(row.raw_val) : {}) } });
        heldBytes += rawBytes;
      } else {
        totals.skippedRows += 1;
      }
      if (seen >= batchSize || heldBytes >= BATCH_MAX_BYTES || performance.now() >= deadline) {
        position = row.row_key;
        break;
      }
    }

    const batch = { rows: 0, bytesBefore: 0, bytesAfter: 0, changed: 0 };
    if (updates.length) {
      withLockWait(database, lockWaitMs, () => database.transaction(() => {
        for (const { rawBytes, params } of updates) {
          // Another process may have saved a newer value since the read.
          if (!updateRow.run(params).changes) { batch.changed += 1; continue; }
          batch.rows += 1;
          batch.bytesBefore += rawBytes;
          batch.bytesAfter += params.val.length;
        }
      }).immediate());
    }
    totals.compressedRows += batch.rows;
    totals.bytesBefore += batch.bytesBefore;
    totals.bytesAfter += batch.bytesAfter;
    totals.changedRows += batch.changed;
    after = position;
    yield { rows: batch.rows, savedBytes: Math.max(0, batch.bytesBefore - batch.bytesAfter) };
  }
}

function tmdbColumnsFrom(text) {
  const parsed = parseCompressedJson(text, null);
  const details = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  return {
    tvdb_id: extractTmdbExternalTvdbId(details),
    season_posters: extractTmdbSeasonPosters(details),
    original_language: typeof details.original_language === "string" && details.original_language
      ? details.original_language.toLowerCase()
      : null,
    status: details.status || null,
    poster_path: details.poster_path || null,
    cached_poster_url: details.cached_poster_url || details.cachedPosterUrl || null,
    backdrop_path: details.backdrop_path || null,
    cached_backdrop_url: details.cached_backdrop_url || details.cachedBackdropUrl || null,
    tvdb_poster_url: details.tvdb_poster_url || details.tvdbPosterUrl || null,
  };
}

const textBytes = (value) => (typeof value === "string" ? Buffer.byteLength(value, "utf8") : Buffer.isBuffer(value) ? value.length : 0);
const isExpiredPlan = (plan, now) => !plan || (Number(plan.expiresAt) > 0 && Number(plan.expiresAt) <= now);

// Prune expired tracker full-sync plans in settings and compress any active ones.
function* trackerPlanSteps(database, totals, { lockWaitMs }) {
  const now = Date.now();
  const changes = [];
  for (const row of database.prepare(TRACKER_PLANS_SQL).all()) {
    if (isExpiredPlan(parseCompressedJson(row.data, null), now)) {
      changes.push({ row });
    } else if (typeof row.data === "string" && textBytes(row.data) >= DEFAULT_MIN_COMPRESS_BYTES) {
      const encoded = toCompressedJson(row.data);
      if (Buffer.isBuffer(encoded)) changes.push({ row, encoded });
      else totals.skippedRows += 1;
    }
  }
  if (!changes.length) return;
  const deletePlan = database.prepare("DELETE FROM settings WHERE id = ? AND data IS ?");
  const updatePlan = database.prepare("UPDATE settings SET data = ? WHERE id = ? AND data IS ?");
  const batch = { rows: 0, savedBytes: 0, pruned: 0, compressed: 0, bytesBefore: 0, bytesAfter: 0, changed: 0 };
  withLockWait(database, lockWaitMs, () => database.transaction(() => {
    for (const { row, encoded } of changes) {
      const rawBytes = textBytes(row.data);
      const written = encoded ? updatePlan.run(encoded, row.id, row.data) : deletePlan.run(row.id, row.data);
      if (!written.changes) { batch.changed += 1; continue; }
      batch.rows += 1;
      batch.savedBytes += Math.max(0, rawBytes - (encoded?.length || 0));
      if (!encoded) { batch.pruned += 1; continue; }
      batch.compressed += 1;
      batch.bytesBefore += rawBytes;
      batch.bytesAfter += encoded.length;
    }
  }).immediate());
  totals.prunedPlans += batch.pruned;
  totals.compressedRows += batch.compressed;
  totals.bytesBefore += batch.bytesBefore;
  totals.bytesAfter += batch.bytesAfter;
  totals.changedRows += batch.changed;
  yield { rows: batch.rows, savedBytes: batch.savedBytes };
}

// One pass over every compressible column. Rows that gzip cannot shrink are
// counted and passed over; the next pass looks at them again. `complete` stays
// false when a table failed or the pass was stopped.
function* compactionSteps(database, specs, totals, options) {
  const settings = { batchSize: 200, minBytes: DEFAULT_MIN_COMPRESS_BYTES, sliceMs: Infinity, lockWaitMs: null, ...options };
  const jobs = specs.map((spec) => [`${spec.table}.${spec.dataCol}`, () => compressColumnSteps(database, spec, totals, settings)]);
  if (specs === USER_COMPRESSED_COLUMNS) jobs.push(["tracker full-sync plans", () => trackerPlanSteps(database, totals, settings)]);
  let failed = false;
  for (const [label, steps] of jobs) {
    try {
      yield* steps();
    } catch (error) {
      failed = true;
      console.warn(`Database compaction skipped ${label}:`, error?.message || error);
      // The other tables share the lock; waiting for it again on each one adds up.
      if (isLockError(error)) break;
    }
  }
  totals.complete = !failed;
}

const newTotals = () => ({ compressedRows: 0, prunedPlans: 0, skippedRows: 0, changedRows: 0, bytesBefore: 0, bytesAfter: 0, complete: false });

function compact(database, specs, { vacuum, ...options }) {
  const totals = newTotals();
  if (!database) return { ...totals, vacuum: null };
  runToEnd(compactionSteps(database, specs, totals, options));
  return { ...totals, vacuum: vacuum ? vacuumIfReclaimable(database, { force: totals.compressedRows > 0 || totals.prunedPlans > 0 }) : null };
}

async function compactAsync(database, specs, { vacuum, onBatch, shouldStop, pause = yieldToEventLoop, ...options }) {
  const totals = newTotals();
  if (!database) return { ...totals, vacuum: null };
  // The user can be removed, which closes this handle, while a pause runs.
  const stopping = () => !database.open || Boolean(shouldStop?.());
  if (!stopping()) {
    for (const batch of compactionSteps(database, specs, totals, { sliceMs: LOOP_SLICE_MS, ...options })) {
      if (batch.rows > 0) onBatch?.(batch);
      await pause();
      if (stopping()) break;
    }
  }
  return {
    ...totals,
    vacuum: vacuum && !stopping() ? vacuumIfReclaimable(database, { force: totals.compressedRows > 0 || totals.prunedPlans > 0 }) : null,
  };
}

export function compactSharedMetadataStore(sharedDb, { vacuum = true, batchSize = 200 } = {}) {
  return compact(sharedDb, SHARED_COMPRESSED_COLUMNS, { vacuum, batchSize });
}

export function compactUserDatabase(database, { vacuum = true, batchSize = 500 } = {}) {
  return compact(database, USER_COMPRESSED_COLUMNS, { vacuum, batchSize });
}

export function compactSharedMetadataStoreAsync(sharedDb, { vacuum = true, batchSize = 150, ...options } = {}) {
  return compactAsync(sharedDb, SHARED_COMPRESSED_COLUMNS, { vacuum, batchSize, ...options });
}

export function compactUserDatabaseAsync(database, { vacuum = true, batchSize = 400, ...options } = {}) {
  return compactAsync(database, USER_COMPRESSED_COLUMNS, { vacuum, batchSize, ...options });
}

function countUncompactedColumns(database, specs, minBytes) {
  let total = 0;
  for (const { table, dataCol } of specs) {
    try {
      total += Number(database
        .prepare(`SELECT COUNT(*) FROM ${table} WHERE typeof(${dataCol}) = 'text' AND LENGTH(${dataCol}) >= ?`)
        .pluck()
        .get(minBytes) || 0);
    } catch { /* table missing */ }
  }
  return total;
}

export function countUncompactedSharedRows(sharedDb, { minBytes = DEFAULT_MIN_COMPRESS_BYTES } = {}) {
  return sharedDb ? countUncompactedColumns(sharedDb, SHARED_COMPRESSED_COLUMNS, minBytes) : 0;
}

export function countUncompactedUserRows(database, { minBytes = DEFAULT_MIN_COMPRESS_BYTES } = {}) {
  if (!database) return 0;
  let total = countUncompactedColumns(database, USER_COMPRESSED_COLUMNS, minBytes);
  try {
    const now = Date.now();
    for (const row of database.prepare(TRACKER_PLANS_SQL).all()) {
      if (isExpiredPlan(parseCompressedJson(row.data, null), now) || (typeof row.data === "string" && textBytes(row.data) >= minBytes)) total += 1;
    }
  } catch { /* ignore */ }
  return total;
}

// Identifies the values a finished pass could not shrink, whatever row they are
// in. The startup check compares it so that unchanged values do not start the
// upgrade again, while a changed or new value does.
export function digestUncompactedValues(database, { shared = false, minBytes = DEFAULT_MIN_COMPRESS_BYTES } = {}) {
  const hashes = [];
  const add = (label, value) => hashes.push(crypto.createHash("sha256").update(`${label}\0`).update(value).digest("hex"));
  for (const { table, dataCol } of shared ? SHARED_COMPRESSED_COLUMNS : USER_COMPRESSED_COLUMNS) {
    try {
      const values = database.prepare(`SELECT ${dataCol} FROM ${table} WHERE typeof(${dataCol}) = 'text' AND LENGTH(${dataCol}) >= ?`).pluck();
      for (const value of values.iterate(minBytes)) add(`${table}.${dataCol}`, value);
    } catch { /* table missing */ }
  }
  if (!shared) {
    for (const row of database.prepare(TRACKER_PLANS_SQL).all()) {
      if (typeof row.data === "string" && textBytes(row.data) >= minBytes) add(row.id, row.data);
    }
  }
  return crypto.createHash("sha256").update(hashes.sort().join("\n")).digest("hex");
}

export async function reoptimizeCachedArtwork({
  mediaDir = MEDIA_DIR,
  databases = [],
  minSavingsRatio = 0.05,
  throttleMs = 0,
  onProgress = null,
  shouldStop = null,
} = {}) {
  let scanned = 0;
  let optimized = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let totalFiles = 0;

  const worklist = [];
  for (const [folder, variant] of Object.entries(FOLDER_TO_VARIANT)) {
    const directory = path.join(mediaDir, folder);
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{32,64}\.webp$/i.test(entry.name)) continue;
      worklist.push({ folder, variant, name: entry.name, absolutePath: path.join(directory, entry.name) });
    }
  }
  totalFiles = worklist.length;

  const updateSizeStmts = (Array.isArray(databases) ? databases : [])
    .filter(Boolean)
    .map((database) => database.prepare("UPDATE poster_cache SET size_bytes = ? WHERE storage_path = ?"));

  for (const item of worklist) {
    if (shouldStop?.()) break;
    const { width, quality } = ARTWORK_SIZES[item.variant];
    const storagePath = `${item.folder}/${item.name}`;
    scanned += 1;
    let raw;
    try {
      raw = await fsp.readFile(item.absolutePath);
    } catch {
      continue;
    }
    if (!raw.length) continue;
    bytesBefore += raw.length;

    let candidate;
    try {
      candidate = await sharp(raw)
        .resize({ width, withoutEnlargement: true })
        .webp({ quality, effort: ARTWORK_WEBP_EFFORT })
        .toBuffer();
    } catch {
      bytesAfter += raw.length;
      continue;
    }

    if (candidate.length < raw.length * (1 - minSavingsRatio)) {
      try {
        await writeArtworkFile(item.absolutePath, candidate);
        for (const stmt of updateSizeStmts) {
          try { stmt.run(candidate.length, storagePath); } catch { /* ignore */ }
        }
        bytesAfter += candidate.length;
        optimized += 1;
      } catch {
        bytesAfter += raw.length;
      }
    } else {
      bytesAfter += raw.length;
    }

    onProgress?.({
      scanned,
      total: totalFiles,
      optimized,
      savedBytes: Math.max(0, bytesBefore - bytesAfter),
    });

    if (throttleMs > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, throttleMs);
        timer.unref?.();
      });
    } else if (scanned % 10 === 0) {
      await yieldToEventLoop();
    }
  }

  return {
    scanned,
    total: totalFiles,
    optimized,
    bytesBefore,
    bytesAfter,
    savedBytes: Math.max(0, bytesBefore - bytesAfter),
    stopped: Boolean(shouldStop?.()),
  };
}

async function verifyEncryptedV2File(filePath, passphrase) {
  const envelope = readEncryptedEnvelope(filePath);
  if (!envelope || !envelope.gzip) throw new Error("Recompressed backup envelope is not gzipped v2");
  const key = await pbkdf2(passphrase, envelope.salt, envelope.iterations, 32, "sha256");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, envelope.iv);
  const gunzip = zlib.createGunzip();

  let carry = "";
  let held = Buffer.alloc(0);
  let ended = false;
  let decompressedBytes = 0;

  const gunzipDone = new Promise((resolve, reject) => {
    gunzip.on("data", (chunk) => { decompressedBytes += chunk.length; });
    gunzip.on("end", resolve);
    gunzip.on("error", reject);
  });

  const feedBase64 = (text) => {
    const combined = carry + text;
    const usable = combined.length - (combined.length % 4);
    carry = combined.slice(usable);
    if (!usable) return;
    const bytes = Buffer.concat([held, Buffer.from(combined.slice(0, usable), "base64")]);
    held = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 16)));
    const body = bytes.subarray(0, Math.max(0, bytes.length - 16));
    if (body.length) {
      const plain = decipher.update(body);
      if (plain.length) gunzip.write(plain);
    }
  };

  for await (const chunk of fs.createReadStream(filePath, { start: envelope.payloadOffset, highWaterMark: 1024 * 1024 })) {
    if (ended) continue;
    const quote = chunk.indexOf(0x22);
    const text = (quote >= 0 ? chunk.subarray(0, quote) : chunk).toString("latin1");
    if (quote >= 0) ended = true;
    feedBase64(text);
  }
  if (!ended || carry || held.length !== 16) throw new Error("Recompressed backup payload is incomplete");
  decipher.setAuthTag(held);
  const finalPlain = decipher.final();
  if (finalPlain.length) gunzip.write(finalPlain);
  gunzip.end();
  await gunzipDone;
  if (decompressedBytes <= 0) throw new Error("Recompressed backup decompressed to empty output");
  return decompressedBytes;
}

export async function recompressLegacyPlektBackups({
  backupsDir = FULL_BACKUPS_DIR,
  passphrase = "",
  verify = true,
  onProgress = null,
} = {}) {
  if (!passphrase || !fs.existsSync(backupsDir)) {
    return { scanned: 0, recompressed: 0, skipped: 0, bytesBefore: 0, bytesAfter: 0, savedBytes: 0, errors: [] };
  }

  let scanned = 0;
  let recompressed = 0;
  let skipped = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  const errors = [];

  const names = fs.readdirSync(backupsDir).filter((name) => FULL_BACKUP_FILE_PATTERN.test(name)).sort();
  const legacyNames = [];
  for (const name of names) {
    try {
      const env = readEncryptedEnvelope(path.join(backupsDir, name));
      if (env && !env.gzip) legacyNames.push(name);
    } catch { /* handled below */ }
  }
  const totalLegacy = legacyNames.length;
  let legacyIndex = 0;

  for (const name of names) {
    scanned += 1;
    const filePath = path.join(backupsDir, name);
    const stat = fs.statSync(filePath);
    bytesBefore += stat.size;

    let envelope;
    try {
      envelope = readEncryptedEnvelope(filePath);
    } catch (error) {
      skipped += 1;
      bytesAfter += stat.size;
      errors.push({ name, error: error.message });
      continue;
    }

    if (!envelope || envelope.gzip) {
      skipped += 1;
      bytesAfter += stat.size;
      continue;
    }

    legacyIndex += 1;
    const emitProgress = (currentPercent = 0) => {
      onProgress?.({
        index: legacyIndex,
        totalLegacy,
        currentFile: name,
        currentPercent,
        scanned,
        recompressed,
        skipped,
        savedBytes: Math.max(0, bytesBefore - stat.size - bytesAfter),
      });
    };
    emitProgress(0);

    const tempPath = `${filePath}.recompress-${process.pid}.tmp`;
    let fd = null;
    try {
      const readKey = await pbkdf2(passphrase, envelope.salt, envelope.iterations, 32, "sha256");
      const decipher = crypto.createDecipheriv("aes-256-gcm", readKey, envelope.iv);

      const newSalt = crypto.randomBytes(16);
      const newIv = crypto.randomBytes(12);
      const writeKey = await pbkdf2(passphrase, newSalt, 100000, 32, "sha256");
      const cipher = crypto.createCipheriv("aes-256-gcm", writeKey, newIv);

      const outEnvelope = JSON.stringify({
        format: ENCRYPTED_BACKUP_FORMAT,
        version: 2,
        compression: "gzip",
        encryptedAt: stat.mtime.toISOString(),
        encryption: {
          algorithm: "AES-256-GCM",
          kdf: "PBKDF2",
          hash: "SHA-256",
          iterations: 100000,
          salt: newSalt.toString("base64"),
          iv: newIv.toString("base64"),
        },
        payload: "",
      }, null, 2);
      const payloadAt = outEnvelope.lastIndexOf('"payload": ""') + '"payload": "'.length;

      fd = fs.openSync(tempPath, "w", 0o600);
      let outCarry = Buffer.alloc(0);
      const writeText = (txt) => fs.writeSync(fd, txt, null, "utf8");
      const writeEncrypted = (bytes) => {
        const combined = outCarry.length ? Buffer.concat([outCarry, bytes]) : bytes;
        const usable = combined.length - (combined.length % 3);
        if (usable) writeText(combined.subarray(0, usable).toString("base64"));
        outCarry = Buffer.from(combined.subarray(usable));
      };

      writeText(outEnvelope.slice(0, payloadAt));

      let inCarry = "";
      let held = Buffer.alloc(0);
      let ended = false;
      let pendingBufs = [];
      let pendingBytes = 0;

      const flushPlain = () => {
        if (!pendingBytes) return;
        const joined = pendingBufs.length === 1 ? pendingBufs[0] : Buffer.concat(pendingBufs, pendingBytes);
        writeEncrypted(cipher.update(zlib.gzipSync(joined, { level: 6 })));
        pendingBufs = [];
        pendingBytes = 0;
      };

      const feedBase64 = (text) => {
        const combined = inCarry + text;
        const usable = combined.length - (combined.length % 4);
        inCarry = combined.slice(usable);
        if (!usable) return;
        const bytes = Buffer.concat([held, Buffer.from(combined.slice(0, usable), "base64")]);
        held = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 16)));
        const body = bytes.subarray(0, Math.max(0, bytes.length - 16));
        if (body.length) {
          const plain = decipher.update(body);
          if (plain.length) {
            pendingBufs.push(plain);
            pendingBytes += plain.length;
            if (pendingBytes >= 1024 * 1024) flushPlain();
          }
        }
      };

      let readBytes = envelope.payloadOffset;
      let chunkCounter = 0;
      for await (const chunk of fs.createReadStream(filePath, { start: envelope.payloadOffset, highWaterMark: 1024 * 1024 })) {
        readBytes += chunk.length;
        if (ended) continue;
        const quote = chunk.indexOf(0x22);
        const text = (quote >= 0 ? chunk.subarray(0, quote) : chunk).toString("latin1");
        if (quote >= 0) ended = true;
        feedBase64(text);
        chunkCounter += 1;
        if (chunkCounter % 8 === 0) {
          emitProgress(Math.min(90, Math.round((readBytes / Math.max(1, stat.size)) * 90)));
          await yieldToEventLoop();
        }
      }
      if (!ended || inCarry || held.length !== 16) {
        throw new Error("Could not decrypt legacy backup payload");
      }
      decipher.setAuthTag(held);
      const lastPlain = decipher.final();
      if (lastPlain.length) {
        pendingBufs.push(lastPlain);
        pendingBytes += lastPlain.length;
      }
      flushPlain();

      writeEncrypted(cipher.final());
      writeEncrypted(cipher.getAuthTag());
      if (outCarry.length) writeText(outCarry.toString("base64"));
      writeText(outEnvelope.slice(payloadAt));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      if (verify) {
        emitProgress(95);
        await verifyEncryptedV2File(tempPath, passphrase);
      }

      fs.utimesSync(tempPath, stat.atime, stat.mtime);
      fs.renameSync(tempPath, filePath);
      const newSize = fs.statSync(filePath).size;
      bytesAfter += newSize;
      recompressed += 1;
      onProgress?.({
        index: legacyIndex,
        totalLegacy,
        currentFile: name,
        currentPercent: 100,
        scanned,
        recompressed,
        skipped,
        savedBytes: Math.max(0, bytesBefore - bytesAfter),
      });
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      bytesAfter += stat.size;
      errors.push({ name, error: error.message || String(error) });
    }
  }

  return {
    scanned,
    recompressed,
    skipped,
    bytesBefore,
    bytesAfter,
    savedBytes: Math.max(0, bytesBefore - bytesAfter),
    errors,
  };
}
