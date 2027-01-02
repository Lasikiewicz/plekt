import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { db } from "../db.js";
import { FULL_BACKUPS_DIR } from "../paths.js";
import { BACKUP_VERSION, BROWSER_BACKUP_COLLECTIONS, importCollectionBatch } from "./backup.js";
import { ENCRYPTED_BACKUP_FORMAT_FIELD_PATTERN, isBackupFormat, isEncryptedBackupFormat } from "./backupNames.js";
import { BackupStreamScanner } from "./backupStreamScanner.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";
import { pauseCronSync, resumeCronSync } from "./watchHistoryBackups.js";
import { interruptHeldMovesAfterRestore } from "./managedProfileHolding.js";
import { quarantineRewatchAfterRestore } from "./rewatchState.js";
import { closeTrackerWritesForRestore } from "./trackerWriteDiscard.js";
import { rekeyTitleKeys } from "./rekeyTitleKeys.js";

// Server-side restore of a full Plembfin backup file of any size. The file is
// read from disk in pieces: the base64 payload is decoded and decrypted as a
// stream and the backup document is scanned one collection document at a time.
// AES-GCM only authenticates at the end, so a first pass decrypts and checks the
// whole file (tag, format, every document) and nothing is written unless it
// passes; the second pass imports through importCollectionBatch, the same
// rules as the browser restore.

// Version 1 payloads are plain JSON; version 2 payloads are gzip (written by
// the server since full backups were compressed). Browser exports stay version 1.
const ENCRYPTED_VERSIONS = new Set([1, 2]);
const DEFAULT_ITERATIONS = 250000;
const HEADER_PEEK_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const BATCH_SIZE = 250;
const CRON_PAUSE_MS = 6 * 60 * 60 * 1000;
const UPLOAD_PREFIX = "plembfin-restore-upload-";
const UPLOAD_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
// Browser exports leave out the rewatch collections, but a full backup carries
// them and a full restore must bring them back (targets come back quarantined).
const RESTORED_COLLECTIONS = new Set([...BROWSER_BACKUP_COLLECTIONS, "rewatchRuns", "rewatchEpisodes", "rewatchTargets", "managedProfileMoves", "managedProfilePlays", "managedProfileImported", "managedProfileConnections"]);
const DECRYPT_ERROR = "Could not decrypt this Plekt backup. Check the passphrase and file.";
const DECOMPRESS_ERROR = "This Plekt backup decrypted but could not be decompressed. The file is damaged.";
const DATABASE_RECOVERY_OPTIONS = Object.freeze([
  "Cancel the restore and keep the current database files for recovery.",
  "Preserve the database file (plekt.db, or plembfin.db on an older install) and its -wal/-shm sidecars, start Plekt with a clean database, then retry this backup. The backup replaces its supported collections and may not include the newest changes.",
  "Recover data from the current database with SQLite recovery tools before restoring, if you need changes newer than the backup.",
]);
const pbkdf2 = promisify(crypto.pbkdf2);

// Kept in memory, not runtime_state: restoring the runtimeState collection
// replaces that table, progress row included.
let currentJob = null;

function readHead(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(HEADER_PEEK_BYTES);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

// The encrypted envelope is small apart from its payload string, which both the
// server and browser writers put last. Returns null for a plain backup.
export function readEncryptedEnvelope(filePath) {
  const head = readHead(filePath);
  const text = head.toString("latin1");
  if (!ENCRYPTED_BACKUP_FORMAT_FIELD_PATTERN.test(text)) return null;
  const match = /"payload"\s*:\s*"/.exec(text);
  if (!match) throw new Error("This is not a supported encrypted Plekt backup file.");
  let envelope;
  try {
    envelope = JSON.parse(`${text.slice(0, match.index).replace(/[\s,]*$/, "")}}`);
  } catch {
    throw new Error("This is not a supported encrypted Plekt backup file.");
  }
  const encryption = envelope.encryption || {};
  const version = Number(envelope.version);
  if (!isEncryptedBackupFormat(envelope.format) || !ENCRYPTED_VERSIONS.has(version)) {
    throw new Error("This is not a supported encrypted Plekt backup file.");
  }
  const compression = envelope.compression ?? "";
  if (version === 1 ? compression !== "" : compression !== "gzip") {
    throw new Error("This encrypted backup uses an unsupported compression method.");
  }
  if (encryption.algorithm !== "AES-256-GCM" || encryption.kdf !== "PBKDF2" || (encryption.hash && encryption.hash !== "SHA-256")) {
    throw new Error("This encrypted backup uses an unsupported encryption method.");
  }
  const iterations = Number(encryption.iterations);
  return {
    payloadOffset: match.index + match[0].length,
    gzip: compression === "gzip",
    salt: Buffer.from(String(encryption.salt || ""), "base64"),
    iv: Buffer.from(String(encryption.iv || ""), "base64"),
    iterations: Number.isInteger(iterations) && iterations >= 10000 && iterations <= 10000000 ? iterations : DEFAULT_ITERATIONS,
  };
}

async function* plainChunks(filePath, onBytes) {
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: READ_CHUNK_BYTES })) {
    onBytes(chunk.length);
    yield chunk;
  }
}

// Decodes the base64 payload on 4-character boundaries and holds back the last
// 16 decoded bytes, which are the GCM tag. Throws DECRYPT_ERROR at the end when
// the passphrase is wrong or the file was changed.
async function* decryptedChunks(filePath, envelope, key, onBytes) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, envelope.iv);
  let carry = "";
  let held = Buffer.alloc(0);
  let ended = false;
  onBytes(envelope.payloadOffset);
  const feed = (text) => {
    const combined = carry + text;
    const usable = combined.length - (combined.length % 4);
    carry = combined.slice(usable);
    if (!usable) return null;
    const bytes = Buffer.concat([held, Buffer.from(combined.slice(0, usable), "base64")]);
    held = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 16)));
    const body = bytes.subarray(0, Math.max(0, bytes.length - 16));
    return body.length ? decipher.update(body) : null;
  };
  for await (const chunk of fs.createReadStream(filePath, { start: envelope.payloadOffset, highWaterMark: READ_CHUNK_BYTES })) {
    onBytes(chunk.length);
    if (ended) continue;
    const quote = chunk.indexOf(0x22);
    const text = (quote >= 0 ? chunk.subarray(0, quote) : chunk).toString("latin1");
    if (quote >= 0) ended = true;
    const plain = feed(text);
    if (plain?.length) yield plain;
  }
  // Both writers pad their base64, so a complete payload leaves no carry.
  if (!ended || carry || held.length !== 16) throw new Error(DECRYPT_ERROR);
  let last;
  try {
    decipher.setAuthTag(held);
    last = decipher.final();
  } catch {
    throw new Error(DECRYPT_ERROR);
  }
  if (last.length) yield last;
}

// Inflates a gzip payload as it is decrypted. If gunzip fails, the rest of the
// payload is still decrypted so a wrong passphrase or changed file reports the
// auth tag failure (DECRYPT_ERROR) rather than a gzip error.
async function* gunzipChunks(source) {
  const gunzip = zlib.createGunzip();
  let sourceError = null;
  let gunzipError = null;
  let stopped = false;
  gunzip.on("error", (error) => { if (!sourceError) gunzipError = error; });
  const feeding = (async () => {
    try {
      for await (const chunk of source) {
        if (stopped) break;
        if (gunzipError) continue;
        if (!gunzip.write(chunk) && !gunzipError) {
          await new Promise((resolve) => { gunzip.once("drain", resolve); gunzip.once("error", resolve); gunzip.once("close", resolve); });
        }
      }
      if (!gunzipError && !stopped) gunzip.end();
    } catch (error) {
      sourceError = error;
      gunzip.destroy();
    }
  })();
  try {
    try {
      for await (const plain of gunzip) yield plain;
    } catch { /* reported below */ }
    await feeding;
    if (sourceError) throw sourceError;
    if (gunzipError) throw new Error(DECOMPRESS_ERROR);
  } finally {
    stopped = true;
    gunzip.destroy();
    await feeding;
  }
}

// With drainOnError, a scan error still reads the rest of the stream, so a wrong
// passphrase (garbage plaintext) is reported by the auth tag check rather than
// as invalid JSON.
async function scan(chunks, handlers, { drainOnError = false } = {}) {
  const scanner = new BackupStreamScanner(handlers);
  const decoder = new StringDecoder("utf8");
  let failure = null;
  for await (const chunk of chunks) {
    if (failure) continue;
    try {
      const text = decoder.write(chunk);
      if (text) scanner.write(text);
    } catch (error) {
      if (!drainOnError) throw error;
      failure = error;
    }
  }
  if (failure) throw failure;
  const rest = decoder.end();
  if (rest) scanner.write(rest);
  scanner.end();
}

// Older Plekt versions could store a tracker_item_state row with an empty media
// key (a tracker write for an item with no ids) and exported it. That row is a
// derived cache with no usable identity, so restore drops it instead of failing
// the whole backup. Every other empty id still stops the restore.
function droppableDocument(name, document) {
  return name === "trackerItemState" && document?.id === ""
    && typeof document.data === "object" && document.data !== null;
}

function validDocument(document) {
  return Boolean(document) && typeof document.id === "string" && document.id !== ""
    && typeof document.data === "object" && document.data !== null;
}

async function verifyBackup(open, restores) {
  const header = {};
  const counts = new Map();
  const skipped = new Map();
  await scan(open(), {
    onField: (key, value) => { header[key] = value; },
    wantsDocuments: restores,
    onCollectionStart: (name) => { if (restores(name)) counts.set(name, 0); },
    onDocument: (name, document) => {
      if (droppableDocument(name, document)) { skipped.set(name, (skipped.get(name) || 0) + 1); return; }
      if (!validDocument(document)) throw new Error(`${name} contains an invalid document.`);
      counts.set(name, counts.get(name) + 1);
    },
  }, { drainOnError: true });
  if (!isBackupFormat(header.format) || Number(header.version) !== BACKUP_VERSION) {
    throw new Error("This is not a supported Plekt backup file.");
  }
  if (!counts.size) throw new Error("The backup contains no supported collections.");
  return { portable: header.portable === true, counts, skipped };
}

async function importBackup(open, { portable, job, restores }) {
  const fullRestore = new Map();
  let batch = [];
  let firstBatch = true;
  const flush = (name) => {
    importCollectionBatch(name, batch, { reset: firstBatch, portable, seerrMatches: restores(name), fullRestore });
    job.imported += batch.length;
    job.collectionImported += batch.length;
    firstBatch = false;
    batch = [];
  };
  await scan(open(), {
    wantsDocuments: restores,
    onCollectionStart: (name) => {
      if (!restores(name)) return;
      firstBatch = true;
      batch = [];
      job.collection = name;
      job.collectionImported = 0;
      job.collectionTotal = job.counts[name] || 0;
    },
    onDocument: (name, document) => {
      if (droppableDocument(name, document)) return;
      batch.push(document);
      if (batch.length >= BATCH_SIZE) flush(name);
    },
    onCollectionEnd: (name) => {
      if (!restores(name)) return;
      if (batch.length || firstBatch) flush(name);
      job.collectionsDone += 1;
      // Restoring runtimeState replaces the row that holds the cron pause.
      if (name === "runtimeState") pauseCronSync(CRON_PAUSE_MS);
    },
  });
}

function publicJob(job) {
  if (!job) return null;
  const { passphrase: _passphrase, filePath: _filePath, ...rest } = job;
  return { ...rest };
}

export function getPlektRestoreJob() {
  return publicJob(currentJob);
}

export function uploadedBackupPath(uploadId) {
  const id = String(uploadId || "").trim();
  if (!UPLOAD_PATTERN.test(id)) throw new Error("Invalid upload id");
  return path.join(FULL_BACKUPS_DIR, `${UPLOAD_PREFIX}${id}.json`);
}

function removeStaleUploads(now = Date.now()) {
  if (!fs.existsSync(FULL_BACKUPS_DIR)) return;
  for (const name of fs.readdirSync(FULL_BACKUPS_DIR)) {
    if (!name.startsWith(UPLOAD_PREFIX)) continue;
    const absolute = path.join(FULL_BACKUPS_DIR, name);
    try {
      if (now - fs.statSync(absolute).mtimeMs >= STALE_UPLOAD_MS) fs.unlinkSync(absolute);
    } catch (error) {
      console.error(`Failed to delete old restore upload ${name}:`, error);
    }
  }
}

// Upload limits (user decision, 5 November 2026: 4 GB, about eight times a
// real encrypted full backup of ~490 MB). The upload also has to leave this
// much free on the backups disk, so a large upload cannot fill it.
export const MAX_UPLOAD_BYTES = 4 * 1024 ** 3;
export const UPLOAD_FREE_SPACE_MARGIN_BYTES = 512 * 1024 ** 2;

function uploadError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export function freeBytesAt(dir) {
  try {
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    // Some filesystems do not report free space; the size cap still applies.
    return Infinity;
  }
}

// Streams an uploaded backup to disk. The file is kept (a day at most) so a
// wrong passphrase can be retried without uploading again.
export async function saveUploadedBackup(readable, {
  declaredBytes = null,
  maxBytes = MAX_UPLOAD_BYTES,
  freeSpaceMarginBytes = UPLOAD_FREE_SPACE_MARGIN_BYTES,
  freeBytes = freeBytesAt,
} = {}) {
  const declared = declaredBytes == null || declaredBytes === "" ? null : Number(declaredBytes);
  const tooLarge = () => uploadError(`The backup is larger than the ${Math.round(maxBytes / 1024 ** 3)} GB upload limit.`, 413, "UPLOAD_TOO_LARGE");
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  removeStaleUploads();
  // Without a declared size, assume the largest allowed upload could arrive.
  const needed = (Number.isFinite(declared) && declared >= 0 ? declared : maxBytes) + freeSpaceMarginBytes;
  if (freeBytes(FULL_BACKUPS_DIR) < needed) {
    throw uploadError("Not enough free disk space to receive this backup.", 507, "UPLOAD_NO_SPACE");
  }
  const uploadId = crypto.randomUUID();
  const destination = uploadedBackupPath(uploadId);
  let received = 0;
  async function* capped(source) {
    for await (const chunk of source) {
      received += chunk.length;
      if (received > maxBytes) throw tooLarge();
      yield chunk;
    }
  }
  try {
    await pipeline(readable, capped, fs.createWriteStream(destination, { mode: 0o600 }));
    try { fs.chmodSync(destination, 0o600); } catch { /* non-POSIX FS */ }
  } catch (error) {
    fs.rmSync(destination, { force: true });
    throw error;
  }
  return { uploadId, sizeBytes: fs.statSync(destination).size };
}

// Runs the whole restore and resolves when it has finished (or failed); the
// route starts it without awaiting and the Restore page polls the job.
function assertCanStart(filePath) {
  if (currentJob && ["verifying", "importing"].includes(currentJob.status)) {
    throw Object.assign(new Error("A Plekt restore is already running."), { status: 409 });
  }
  if (isAuthoritativeRestoreActive()) {
    throw Object.assign(new Error("An authoritative watch-history restore is active; backup imports are paused until it completes."), { status: 409 });
  }
  if (!fs.existsSync(filePath)) throw Object.assign(new Error("Backup file not found"), { status: 404 });
  let check;
  try {
    check = db.pragma("quick_check");
  } catch {
    check = null;
  }
  if (!Array.isArray(check) || check.length !== 1 || check[0]?.quick_check !== "ok") {
    throw Object.assign(new Error("The current Plekt database failed its SQLite integrity check. The restore was not started and no data was changed."), {
      status: 409,
      code: "DATABASE_CORRUPT",
      recoveryOptions: DATABASE_RECOVERY_OPTIONS,
    });
  }
}

export async function runPlektRestore({ filePath, passphrase = "", label = "", removeAfter = false, seerrMatches = false }, { prechecked = false } = {}) {
  if (!prechecked) assertCanStart(filePath);
  const stat = fs.statSync(filePath);
  const job = {
    id: crypto.randomUUID(),
    label,
    status: "verifying",
    startedAt: Date.now(),
    finishedAt: null,
    totalBytes: stat.size,
    bytesRead: 0,
    encrypted: false,
    counts: {},
    skipped: {},
    totalDocuments: 0,
    imported: 0,
    collection: "",
    collectionImported: 0,
    collectionTotal: 0,
    collectionsDone: 0,
    collectionsTotal: 0,
    safetySnapshotPath: "",
    error: "",
  };
  currentJob = job;
  let cronPaused = false;
  try {
    const envelope = readEncryptedEnvelope(filePath);
    job.encrypted = Boolean(envelope);
    let key = null;
    if (envelope) {
      if (!passphrase) throw new Error("Enter the passphrase used when this Plekt backup was exported.");
      key = await pbkdf2(passphrase, envelope.salt, envelope.iterations, 32, "sha256");
    }
    const open = () => {
      job.bytesRead = 0;
      const onBytes = (count) => { job.bytesRead += count; };
      if (!envelope) return plainChunks(filePath, onBytes);
      const decrypted = decryptedChunks(filePath, envelope, key, onBytes);
      return envelope.gzip ? gunzipChunks(decrypted) : decrypted;
    };

    // A browser export never holds Seerr matches, so one that does was put together by hand.
    let restores = (name) => RESTORED_COLLECTIONS.has(name) || (seerrMatches && name === "seerrMatches");
    const { portable, counts, skipped } = await verifyBackup(open, restores);
    if (portable && counts.delete("seerrMatches")) restores = (name) => RESTORED_COLLECTIONS.has(name);
    job.counts = Object.fromEntries(counts);
    job.skipped = Object.fromEntries(skipped);
    for (const [name, count] of skipped) console.warn(`Plekt restore: skipped ${count} ${name} document(s) with an empty id.`);
    job.totalDocuments = [...counts.values()].reduce((sum, count) => sum + count, 0);
    job.collectionsTotal = counts.size;

    const now = fs.statSync(filePath);
    if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) {
      throw new Error("The backup file changed while it was being checked. Nothing was restored.");
    }
    job.status = "importing";
    pauseCronSync(CRON_PAUSE_MS);
    cronPaused = true;
    fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
    const snapshotPath = path.join(FULL_BACKUPS_DIR, `plekt-pre-restore-${job.id}.sqlite`);
    db.prepare("VACUUM INTO ?").run(snapshotPath);
    try { fs.chmodSync(snapshotPath, 0o600); } catch { /* non-POSIX */ }
    job.safetySnapshotPath = snapshotPath;
    try {
      await importBackup(open, { portable, job, restores });
      rekeyTitleKeys(db, {covered:true});
      // Rewatch rows kept from before the restore (an older backup has none) are
      // quarantined too: the servers did not roll back with the database.
      quarantineRewatchAfterRestore();
      interruptHeldMovesAfterRestore();
      closeTrackerWritesForRestore(db, { queued: false });
    } catch (error) {
      throw new Error(`The restore stopped part way through and your data is incomplete: ${error.message}. The database before this restore is preserved at ${job.safetySnapshotPath}`);
    }
    job.status = "complete";
    if (removeAfter) fs.rmSync(filePath, { force: true });
  } catch (error) {
    job.status = "failed";
    job.error = error.message || String(error);
  } finally {
    if (cronPaused) resumeCronSync();
    job.finishedAt = Date.now();
  }
  return publicJob(job);
}

// Checks synchronously (so the route can answer 404/409), then leaves the
// restore running and returns its initial job status.
export function startPlektRestore(options) {
  assertCanStart(options.filePath);
  const running = runPlektRestore(options, { prechecked: true });
  running.catch((error) => console.error("Plekt restore failed to start:", error.message));
  return publicJob(currentJob);
}
