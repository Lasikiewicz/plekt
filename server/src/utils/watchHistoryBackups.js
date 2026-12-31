import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { bumpDataVersion, db, parseJson, toJson } from "../db.js";
import { DATA_DIR, FULL_BACKUPS_DIR, WATCH_HISTORY_BACKUPS_DIR } from "../paths.js";
import { getActiveDataDir, isNonAdminTenantContext } from "./userContext.js";
import { decryptCredential, encryptCredential } from "./credentialVault.js";
import { sameServerUrl } from "./outbound.js";
import { createAdapter, DESTINATION_TYPES, destinationWithSubfolder } from "./backupDestinations/index.js";
import { backupFolderKey, inRootScope, isAdminBackupScope, loadUserBackupSchedule } from "./sharedBackupScope.js";
import { protectedSnapshotFiles } from "./syncPlans.js";
import { companionDeletionRows } from "./companion/backup.js";
import { backupSectionsStatus, collectPersonalSections, finishPersonalRestore } from "./personalBackupSections.js";
import { personalSectionCounts, validatePersonalSections } from "./personalSectionTables.js";
import { FORMAT, PERSONAL_VERSION, VERSION, checksum, readBackupDocument } from "./watchHistoryRestoreFile.js";
import { runRestoreWorker, whileReplacingHistory } from "./watchHistoryRestore.js";
import { scheduleShowProgressRebuild } from "./showProgressCache.js";
import {
  FULL_BACKUP_FILE_PATTERN,
  WATCH_HISTORY_FILE_PATTERN,
  backupFileStamp,
  isEncryptedBackupFormat,
  isWatchHistoryBackupFormat,
  watchHistoryBackupFilename,
} from "./backupNames.js";

const CONFIG_ID = "watchHistoryBackups";
const RUNTIME_ID = "watchHistoryBackups";
const DESTINATIONS_ID = "watchBackupDestinations";
// Secret fields that must never be returned to the browser, per destination type.
const SECRET_FIELDS = ["password", "secretAccessKey", "appSecret", "refreshToken"];
const FILE_PATTERN = WATCH_HISTORY_FILE_PATTERN;
const SAFETY_SNAPSHOT_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Remote destinations hold watch-history and encrypted full backups (see plembfinBackups.js)
// side by side, so remote listing/retention must be able to tell them apart.

const selectSetting = db.prepare("SELECT data FROM settings WHERE id = ?");
const upsertSetting = db.prepare(`
  INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
`);
const selectRuntime = db.prepare("SELECT data FROM runtime_state WHERE id = ?");
const upsertRuntime = db.prepare(`
  INSERT INTO runtime_state (id, data, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
`);

function validTime(value, fallback = "03:00") {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || "")) ? String(value) : fallback;
}

function safeConfig(value = {}) {
  return {
    enabled: Boolean(value.enabled),
    time: validTime(value.time),
    retention: Math.max(1, Math.min(Number(value.retention) || 7, 365)),
    remoteEnabled: Boolean(value.remoteEnabled),
    remoteTime: validTime(value.remoteTime),
    remoteRetention: Math.max(1, Math.min(Number(value.remoteRetention) || 7, 365)),
  };
}

// The schedule is the install administrator's and applies to every user.
export function loadWatchBackupConfig() {
  return inRootScope(() => safeConfig(parseJson(selectSetting.get(CONFIG_ID)?.data, {}) || {}));
}

export function saveWatchBackupConfig(value = {}) {
  const config = safeConfig(value);
  inRootScope(() => upsertSetting.run(CONFIG_ID, toJson(config), Date.now()));
  return config;
}

export function loadWatchBackupRuntime() {
  return parseJson(selectRuntime.get(RUNTIME_ID)?.data, {}) || {};
}

function saveRuntime(values = {}) {
  const current = loadWatchBackupRuntime();
  const next = { ...current, ...values, updatedAt: Date.now() };
  upsertRuntime.run(RUNTIME_ID, toJson(next), Date.now());
  return next;
}

function writeRuntime(data = {}) {
  upsertRuntime.run(RUNTIME_ID, toJson({ ...data, updatedAt: Date.now() }), Date.now());
}

export function pauseCronSync(durationMs = 600000) {
  const pausedUntil = Date.now() + durationMs;
  saveRuntime({ cronSyncPausedUntil: pausedUntil });
  console.log(`Cron sync paused until ${new Date(pausedUntil).toISOString()}`);
  return { pausedUntil };
}

export function resumeCronSync() {
  const runtime = loadWatchBackupRuntime();
  delete runtime.cronSyncPausedUntil;
  writeRuntime(runtime);
  console.log("Cron sync resumed");
  return { resumed: true };
}

export function isCronSyncPaused() {
  const runtime = loadWatchBackupRuntime();
  if (!runtime.cronSyncPausedUntil) return false;
  if (Date.now() >= runtime.cronSyncPausedUntil) {
    resumeCronSync();
    return false;
  }
  return true;
}

// Stamp the restore watermark. The scheduled sync permanently skips any item whose
// app-side play timestamp is <= lastRestoreAt, so this MUST be set *after* the
// authoritative restore has finished pushing fresh state to the apps - otherwise the
// pushes (stamped "now" by the apps) would be re-imported as watched-today.
export function setLastRestoreAt(timestamp = Date.now()) {
  saveRuntime({ lastRestoreAt: timestamp });
  return { lastRestoreAt: timestamp };
}

// ---- Remote backup destinations --------------------------------------------

function parseOptionalRetention(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return null;
  return Math.max(1, Math.min(Math.trunc(parsed), 365));
}

export function destinationAcceptsBackupType(destination = {}, isFullBackup = false) {
  const settings = destination?.settings || {};
  return isFullBackup ? settings.backupFullPlekt !== false : settings.backupWatchHistory !== false;
}

export function destinationRetentionForBackupType(destination = {}, isFullBackup = false, fallbackRetention = 7) {
  const settings = destination?.settings || {};
  const override = parseOptionalRetention(isFullBackup ? settings.fullRetention : settings.watchRetention);
  if (override !== null) return override;
  if (isFullBackup && destination?.type === "dropbox") return 2;
  return Math.max(1, Math.min(Number(fallbackRetention) || 7, 365));
}

function safeDestination(value = {}) {
  if (!DESTINATION_TYPES.includes(value.type)) throw new Error(`Unsupported destination type: ${value.type}`);
  const settings = value.settings && typeof value.settings === "object" ? { ...value.settings } : {};
  if (settings.backupWatchHistory !== undefined) settings.backupWatchHistory = Boolean(settings.backupWatchHistory);
  if (settings.backupFullPlekt !== undefined) settings.backupFullPlekt = Boolean(settings.backupFullPlekt);
  for (const key of ["watchRetention", "fullRetention"]) {
    if (key in settings) {
      const parsed = parseOptionalRetention(settings[key]);
      if (parsed === null) delete settings[key];
      else settings[key] = parsed;
    }
  }
  return {
    id: String(value.id || crypto.randomUUID()),
    type: value.type,
    label: String(value.label || value.type).slice(0, 120),
    enabled: Boolean(value.enabled),
    settings,
    secrets: value.secrets && typeof value.secrets === "object" ? { ...value.secrets } : {},
  };
}

function envValue(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}

function envBackblazeDestination() {
  const bucket = envValue("BACKBLAZE_BUCKET", "B2_BUCKET");
  const region = envValue("BACKBLAZE_REGION", "B2_REGION");
  const accessKeyId = envValue("BACKBLAZE_KEY_ID", "BACKBLAZE_ACCESS_KEY_ID", "B2_KEY_ID");
  const secretAccessKey = envValue("BACKBLAZE_APPLICATION_KEY", "BACKBLAZE_SECRET_ACCESS_KEY", "B2_APPLICATION_KEY");
  if (!bucket && !region && !accessKeyId && !secretAccessKey) return null;

  return safeDestination({
    id: "env-backblaze",
    type: "backblaze",
    label: "Backblaze B2",
    enabled: false,
    settings: {
      region,
      bucket,
      accessKeyId,
      prefix: envValue("BACKBLAZE_PREFIX", "B2_PREFIX"),
    },
    secrets: {
      secretAccessKey,
    },
  });
}

function mergeEnvBackupDestinations(list = []) {
  const envBackblaze = envBackblazeDestination();
  if (!envBackblaze) return list;

  const next = Array.isArray(list) ? [...list] : [];
  const index = next.findIndex((item) => item.type === "backblaze");
  if (index === -1) return [...next, envBackblaze];

  const existing = next[index];
  const settings = { ...envBackblaze.settings, ...(existing.settings || {}) };
  const secrets = { ...envBackblaze.secrets, ...(existing.secrets || {}) };
  for (const [key, value] of Object.entries(envBackblaze.settings || {})) {
    if (!String(settings[key] || "").trim() && String(value || "").trim()) settings[key] = value;
  }
  for (const [key, value] of Object.entries(envBackblaze.secrets || {})) {
    if (!String(secrets[key] || "").trim() && String(value || "").trim()) secrets[key] = value;
  }

  next[index] = {
    ...existing,
    settings,
    secrets,
  };
  return next;
}

function encryptDestinationSecrets(secrets = {}) {
  const out = {};
  for (const [key, value] of Object.entries(secrets || {})) {
    const plain = String(value ?? "");
    if (!plain) continue;
    out[key] = { __encrypted: true, ...encryptCredential(plain) };
  }
  return out;
}

function decryptDestinationSecrets(secrets = {}) {
  const out = {};
  for (const [key, value] of Object.entries(secrets || {})) {
    if (!value) continue;
    if (typeof value === "string") {
      out[key] = value;
    } else if (typeof value === "object" && value.__encrypted && value.ciphertext && value.iv && value.tag) {
      try { out[key] = decryptCredential(value); } catch { /* ignore corrupted secret */ }
    }
  }
  return out;
}

function destinationEndpointChanged(existing = {}, next = {}) {
  for (const field of ["url", "endpoint", "baseUrl"]) {
    const prev = String(existing?.settings?.[field] || "").trim();
    const curr = String(next?.settings?.[field] || "").trim();
    if (prev && curr && !sameServerUrl(prev, curr)) return true;
  }
  for (const field of ["clientId", "appKey"]) {
    const prev = String(existing?.settings?.[field] || "").trim();
    const curr = String(next?.settings?.[field] || "").trim();
    if (prev && curr && prev !== curr) return true;
  }
  return false;
}

// Destinations are shared: they always come from the install administrator's
// database, whichever user is active.
export function loadBackupDestinations() {
  return inRootScope(loadRootBackupDestinations);
}

function loadRootBackupDestinations() {
  const list = parseJson(selectSetting.get(DESTINATIONS_ID)?.data, []) || [];
  const stored = Array.isArray(list)
    ? list.map((item) => ({
      ...item,
      secrets: decryptDestinationSecrets(item.secrets || {}),
      settings: item.settings || {},
    }))
    : [];
  return mergeEnvBackupDestinations(stored);
}

function writeBackupDestinations(list) {
  inRootScope(() => {
    const encrypted = (Array.isArray(list) ? list : []).map((item) => ({
      ...item,
      secrets: encryptDestinationSecrets(item.secrets || {}),
    }));
    upsertSetting.run(DESTINATIONS_ID, toJson(encrypted), Date.now());
  });
}

// Replace secrets with "is-set" boolean flags so the UI never receives credentials.
function redactDestination(destination) {
  const secretFlags = {};
  for (const field of SECRET_FIELDS) {
    if (destination.secrets?.[field]) secretFlags[field] = true;
  }
  return {
    id: destination.id,
    type: destination.type,
    label: destination.label,
    enabled: destination.enabled,
    settings: destination.settings || {},
    secretFlags,
  };
}

export function loadBackupDestinationsRedacted() {
  return loadBackupDestinations().map(redactDestination);
}

export function getBackupDestination(id) {
  return loadBackupDestinations().find((item) => item.id === id) || null;
}

// Upsert a destination. Incoming secret fields overwrite when a non-empty value is
// supplied, are removed when explicitly null, and are otherwise preserved - so the
// UI can save settings without re-sending stored credentials.
export function saveBackupDestination(input = {}) {
  return inRootScope(() => saveRootBackupDestination(input));
}

function saveRootBackupDestination(input = {}) {
  const list = loadBackupDestinations();
  const index = list.findIndex((item) => item.id === input.id);
  const existing = index >= 0 ? list[index] : null;
  const next = safeDestination({ ...input, id: existing?.id || input.id });

  const endpointChanged = Boolean(existing && destinationEndpointChanged(existing, next));
  next.secrets = endpointChanged ? {} : { ...(existing?.secrets || {}) };
  if (input.secrets && typeof input.secrets === "object") {
    for (const [key, value] of Object.entries(input.secrets)) {
      if (value === null) delete next.secrets[key];
      else if (value !== undefined && value !== "") next.secrets[key] = value;
    }
  }

  if (index >= 0) list[index] = next;
  else list.push(next);
  writeBackupDestinations(list);
  return redactDestination(next);
}

export function removeBackupDestination(id) {
  const list = loadBackupDestinations().filter((item) => item.id !== id);
  writeBackupDestinations(list);
  const runtime = loadWatchBackupRuntime();
  if (runtime.destinations?.[id]) {
    const destinations = { ...runtime.destinations };
    delete destinations[id];
    saveRuntime({ destinations });
  }
  return { ok: true };
}

// Merge rotated OAuth refresh tokens (or any secret) back into storage.
export function updateDestinationSecrets(id, partial = {}) {
  inRootScope(() => {
    const list = loadBackupDestinations();
    const index = list.findIndex((item) => item.id === id);
    if (index < 0) return;
    list[index].secrets = { ...(list[index].secrets || {}), ...partial };
    writeBackupDestinations(list);
  });
}

function adapterFor(destination) {
  return createAdapter(destination, {
    persistSecrets: (partial) => updateDestinationSecrets(destination.id, partial),
  });
}

export async function testBackupDestination(destination) {
  return adapterFor(destination).testConnection();
}

// Where the active user's backups live on a shared destination: their own
// subfolder, plus (for the install administrator only) the files left at the
// top of the folder by builds before per-user subfolders ("earlier" backups).
function remoteSources(destination, { assign = false } = {}) {
  const folderKey = backupFolderKey({ assign });
  const sources = [];
  if (folderKey) sources.push({ adapter: adapterFor(destinationWithSubfolder(destination, folderKey)), earlier: false });
  if (isAdminBackupScope()) sources.push({ adapter: adapterFor(destination), earlier: true });
  return sources;
}

async function listRemoteSources(sources, pattern) {
  const seen = new Set();
  const files = [];
  for (const source of sources) {
    for (const file of await source.adapter.list()) {
      if (!pattern.test(file.name) || seen.has(file.name)) continue;
      seen.add(file.name);
      files.push({ ...file, ...(source.earlier ? { earlier: true } : {}), source });
    }
  }
  return files;
}

const publicRemoteFile = ({ source, ...file }) => file;

async function locateRemoteFile(id, filename, pattern) {
  const destination = getBackupDestination(id);
  if (!destination) throw new Error("Destination not found");
  const name = path.basename(String(filename || ""));
  if (!pattern.test(name)) throw new Error("Invalid backup filename");
  const file = (await listRemoteSources(remoteSources(destination), pattern)).find((item) => item.name === name);
  if (!file) throw new Error("Backup not found on this destination");
  return { name, adapter: file.source.adapter };
}

export async function listRemoteBackups(id) {
  const destination = getBackupDestination(id);
  if (!destination) throw new Error("Destination not found");
  // Remote destinations also hold encrypted full Plembfin backups; this listing feeds the
  // watch-history restore flow, so only watch-history files belong here.
  const files = await listRemoteSources(remoteSources(destination), FILE_PATTERN);
  return files.map(publicRemoteFile);
}

export async function deleteRemoteBackup(id, filename) {
  const { name, adapter } = await locateRemoteFile(id, filename, FILE_PATTERN);
  await adapter.delete(name);
  return { deleted: name };
}

// Streams one of the active user's remote watch-history backups for download.
export async function downloadRemoteBackup(id, filename) {
  const { name, adapter } = await locateRemoteFile(id, filename, FILE_PATTERN);
  return { name, buffer: await adapter.download(name) };
}

// Download a backup from a remote destination, verify it is an intact Plembfin
// backup, and place it in the local store so the normal restore flow can use it.
// This is what makes "restore from either local or cloud" work end to end.
export async function pullRemoteBackupToLocal(id, filename) {
  const { name, adapter } = await locateRemoteFile(id, filename, FILE_PATTERN);
  const buffer = await adapter.download(name);
  let document;
  try {
    document = JSON.parse(zlib.gunzipSync(buffer).toString("utf8"));
  } catch {
    throw new Error("Downloaded file is not a valid gzip backup");
  }
  if (!isWatchHistoryBackupFormat(document?.format) || ![VERSION, PERSONAL_VERSION].includes(Number(document?.version))) {
    throw new Error("Downloaded file is not a Plekt watch-history backup");
  }

  const dir = activeWatchHistoryBackupsDir();
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = backupPath(name);
  const temporary = `${finalPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, buffer, { mode: 0o600 });
  fs.renameSync(temporary, finalPath);
  try { fs.chmodSync(finalPath, 0o600); } catch { /* non-POSIX FS */ }
  return { name, sizeBytes: buffer.length };
}

export async function listRemotePlektBackups(id) {
  const destination = getBackupDestination(id);
  if (!destination) throw new Error("Destination not found");
  const files = await listRemoteSources(remoteSources(destination), FULL_BACKUP_FILE_PATTERN);
  return files.map(publicRemoteFile);
}

// Download an encrypted full Plembfin backup from a remote destination and place it in
// the local store, so the existing local-file restore flow (decrypt in the browser with
// the passphrase, then import) can use it without any changes.
export async function pullRemotePlektBackupToLocal(id, filename) {
  const { name, adapter } = await locateRemoteFile(id, filename, FULL_BACKUP_FILE_PATTERN);
  const buffer = await adapter.download(name);
  let document;
  try {
    document = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("Downloaded file is not a valid Plekt backup");
  }
  if (!isEncryptedBackupFormat(document?.format) || Number(document?.version) !== 1) {
    throw new Error("Downloaded file is not an encrypted Plekt backup");
  }

  fs.mkdirSync(FULL_BACKUPS_DIR, { recursive: true });
  const finalPath = path.join(FULL_BACKUPS_DIR, name);
  const temporary = `${finalPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, buffer, { mode: 0o600 });
  fs.renameSync(temporary, finalPath);
  try { fs.chmodSync(finalPath, 0o600); } catch { /* non-POSIX FS */ }
  return { name, sizeBytes: buffer.length };
}

export function importWatchHistoryBackupFile({ filename = "", buffer }) {
  const compressed = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  if (!compressed.length) throw new Error("Backup file is empty");

  let document;
  try {
    document = JSON.parse(zlib.gunzipSync(compressed).toString("utf8"));
  } catch {
    throw new Error("Uploaded file is not a valid gzip backup");
  }
  if (!isWatchHistoryBackupFormat(document?.format) || ![VERSION, PERSONAL_VERSION].includes(Number(document?.version))) {
    throw new Error("Uploaded file is not a Plekt watch-history backup");
  }
  for (const key of ["watchHistory", "playstate", "playbackProgress"]) {
    if (!Array.isArray(document.data?.[key])) throw new Error(`Uploaded backup is missing ${key}`);
  }
  const actualChecksum = checksum(Buffer.from(JSON.stringify(document.data), "utf8"));
  if (!document.dataChecksum || document.dataChecksum !== actualChecksum) {
    throw new Error("Uploaded backup data checksum verification failed");
  }
  validatePersonalSections(document.data.personal);

  const dir = activeWatchHistoryBackupsDir();
  fs.mkdirSync(dir, { recursive: true });
  const uploadedName = path.basename(String(filename || ""));
  let name = FILE_PATTERN.test(uploadedName) ? uploadedName : timestampName(new Date());
  let collisionOffset = 1;
  while (fs.existsSync(path.join(dir, name))) {
    name = timestampName(new Date(Date.now() + collisionOffset * 1000));
    collisionOffset += 1;
  }

  const finalPath = backupPath(name);
  const temporary = `${finalPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, compressed, { mode: 0o600 });
  fs.renameSync(temporary, finalPath);
  try { fs.chmodSync(finalPath, 0o600); } catch { /* non-POSIX FS */ }
  const stat = fs.statSync(finalPath);
  return {
    name,
    sizeBytes: stat.size,
    createdAt: stat.mtime.toISOString(),
  };
}

async function applyRemoteRetention(sources, retention, pattern) {
  // Retention only counts and deletes files of the same backup type as the one just
  // uploaded - watch-history and full Plembfin backups keep independent retention.
  // It sees only the active user's subfolder; the install administrator's run also
  // counts the earlier top-level files, so they age out as new backups arrive.
  const files = await listRemoteSources(sources, pattern);
  // Order by the name's embedded UTC timestamp, not remote-reported mtimes, so this
  // is newest-first regardless of how the remote reports dates. The stamp alone is
  // compared: by whole name, every older-prefixed file would sort as the newest.
  const newestFirst = [...files].sort((a, b) => backupFileStamp(b.name).localeCompare(backupFileStamp(a.name)));
  for (const file of newestFirst.slice(Math.max(1, retention))) {
    await file.source.adapter.delete(file.name);
  }
}

// Mirror a freshly written local backup to every enabled remote configured for this
// backup type (or a single explicitly targeted destinationId for on-demand runs).
// A remote failure is recorded per-destination but never invalidates or deletes the local backup.
export async function pushBackupToRemotes(localAbsolutePath, filename, retention, { destinationId = "" } = {}) {
  const isFullBackup = FULL_BACKUP_FILE_PATTERN.test(filename);
  const targetId = String(destinationId || "").trim();
  const all = loadBackupDestinations();
  const destinations = targetId
    ? all.filter((item) => item.id === targetId)
    : all.filter((item) => item.enabled && destinationAcceptsBackupType(item, isFullBackup));
  if (!destinations.length) return [];

  const retentionPattern = isFullBackup ? FULL_BACKUP_FILE_PATTERN : FILE_PATTERN;
  const typeKey = isFullBackup ? "fullBackup" : "watchHistory";
  const statuses = [];
  for (const destination of destinations) {
    const lastAttemptAt = Date.now();
    try {
      const sources = remoteSources(destination, { assign: true });
      const { bytes, durationMs } = await sources[0].adapter.upload(localAbsolutePath, filename);
      const targetRetention = destinationRetentionForBackupType(destination, isFullBackup, retention);
      await applyRemoteRetention(sources, targetRetention, retentionPattern).catch(() => null);
      statuses.push({ id: destination.id, status: "success", lastAttemptAt, lastSuccessAt: Date.now(), lastError: "", bytes, durationMs });
    } catch (error) {
      statuses.push({ id: destination.id, status: "error", lastAttemptAt, lastError: error.message || String(error) });
    }
  }

  const runtime = loadWatchBackupRuntime();
  const map = { ...(runtime.destinations || {}) };
  for (const { id, ...rest } of statuses) {
    const prev = map[id] || {};
    map[id] = {
      ...prev,
      ...rest,
      [typeKey]: { ...(prev[typeKey] || {}), ...rest },
    };
  }
  saveRuntime({ destinations: map });
  return statuses;
}

function essentialWatchHistory() {
  return db.prepare(`
    SELECT id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id,
      tvdb_id, season, episode, sync_action, sync_dispatch_telemetry, sync_match_ignored_at, watch_provenance, media_key, show_title,
      show_title_lower, episode_title, episode_title_status, episode_title_checked_at,
      episode_title_resolution_error, created_at, updated_at
    FROM watch_history ORDER BY id
  `).all();
}

function essentialPlaystate() {
  return db.prepare(`
    SELECT media_key, title, title_lower, media_type, state, watched_at, last_source,
      sources, imdb_id, tmdb_id, tvdb_id, season, episode, updated_at
    FROM playstate ORDER BY media_key
  `).all();
}

function essentialProgress() {
  return db.prepare(`
    SELECT media_key, title, media_type, source, imdb_id, tmdb_id, tvdb_id, season,
      episode, position_ms, duration_ms, progress, updated_at, episode_order
    FROM playback_progress ORDER BY media_key
  `).all();
}

function timestampName(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return watchHistoryBackupFilename(stamp);
}

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function backupDocument() {
  const watchHistory = essentialWatchHistory();
  const playstate = essentialPlaystate();
  const playbackProgress = essentialProgress();
  const personal = collectPersonalSections();
  const sections = Object.keys(personal);
  const data = { watchHistory, playstate, playbackProgress, companionDeletions: companionDeletionRows(), ...(sections.length ? { personal } : {}) };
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

function activeWatchHistoryBackupsDir() {
  return isNonAdminTenantContext(DATA_DIR)
    ? path.join(getActiveDataDir(DATA_DIR), "backups", "watch-history")
    : WATCH_HISTORY_BACKUPS_DIR;
}

function backupPath(filename) {
  const raw = String(filename || "");
  if (raw.includes("/") || raw.includes("\\")) throw new Error("Invalid watch-history backup filename");
  const name = path.basename(raw);
  if (!FILE_PATTERN.test(name)) throw new Error("Invalid watch-history backup filename");
  return path.join(activeWatchHistoryBackupsDir(), name);
}

export function listWatchBackups() {
  const dir = activeWatchHistoryBackupsDir();
  fs.mkdirSync(dir, { recursive: true });
  return fs.readdirSync(dir)
    .filter((name) => FILE_PATTERN.test(name))
    .map((name) => {
      const absolute = backupPath(name);
      const stat = fs.statSync(absolute);
      return { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => backupFileStamp(b.name).localeCompare(backupFileStamp(a.name)));
}

function applyRetention(retention) {
  // Pre-force-sync recovery snapshots referenced by recent sync plans must
  // survive normal retention while their run is still recent (M2).
  let protectedFiles = new Set();
  try {
    protectedFiles = protectedSnapshotFiles();
  } catch {
    protectedFiles = new Set();
  }
  const files = listWatchBackups();
  const ordinaryFiles = files.filter((file) => {
    if (protectedFiles.has(file.name)) return false;
    const marker = `${backupPath(file.name)}.safety`;
    return !fs.existsSync(marker) || Date.now() - fs.statSync(marker).mtimeMs >= SAFETY_SNAPSHOT_MIN_AGE_MS;
  });
  for (const file of ordinaryFiles.slice(Math.max(1, retention))) {
    try {
      fs.unlinkSync(backupPath(file.name));
      fs.rmSync(`${backupPath(file.name)}.safety`, { force: true });
    } catch (error) {
      console.warn(`Watch-history retention could not remove ${file.name}: ${error.message}`);
    }
  }
}

// Keeps the newest `keep` safety snapshots made for one reason, and any named in `inUse`.
export function limitSafetyBackups(reason, keep, inUse = []) {
  const kept = new Set(inUse);
  const own = listWatchBackups().filter(({ name }) => {
    try { return fs.readFileSync(`${backupPath(name)}.safety`, "utf8") === reason; } catch { return false; }
  }).sort((a, b) => b.name.localeCompare(a.name));
  for (const { name } of own.slice(keep)) if (!kept.has(name)) deleteWatchBackup(name);
}

export async function createWatchHistoryBackup({ reason = "manual", mirrorRemote = false, destinationId = "" } = {}) {
  const dir = activeWatchHistoryBackupsDir();
  fs.mkdirSync(dir, { recursive: true });
  const document = backupDocument();
  const json = Buffer.from(`${JSON.stringify(document)}\n`, "utf8");
  const compressed = zlib.gzipSync(json, { level: 9 });
  let createdAt = new Date();
  let filename = timestampName(createdAt);
  while (fs.existsSync(path.join(dir, filename))) {
    createdAt = new Date(createdAt.getTime() + 1000);
    filename = timestampName(createdAt);
  }
  const destination = backupPath(filename);
  const temporary = `${destination}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, compressed, { mode: 0o600 });
  fs.renameSync(temporary, destination);
  try { fs.chmodSync(destination, 0o600); } catch { /* non-POSIX FS */ }
  if (/^pre[-_]/.test(reason)) fs.writeFileSync(`${destination}.safety`, String(reason), { mode: 0o600 });
  const config = loadWatchBackupConfig();
  applyRetention(config.retention);
  const result = {
    name: filename,
    sizeBytes: compressed.length,
    checksum: checksum(compressed),
    createdAt: document.createdAt,
    counts: document.counts,
    reason,
  };
  saveRuntime({ lastSuccessAt: Date.now(), lastError: "", lastBackup: result, lastRunDate: localDateKey() });
  // Mirroring runs on its own schedule (or on-demand via the remote Back Up Now), with its
  // own retention count on the remote. Local backup is verified and durable; remote
  // mirroring is best-effort and must not throw back into the caller.
  if (mirrorRemote || destinationId) {
    result.remotes = await pushBackupToRemotes(destination, filename, config.remoteRetention, { destinationId }).catch(() => []);
  }
  return result;
}

export function deleteWatchBackup(filename) {
  const absolute = backupPath(filename);
  if (!fs.existsSync(absolute)) throw new Error("Backup file not found");
  fs.unlinkSync(absolute);
  fs.rmSync(`${absolute}.safety`, { force: true });
  return { deleted: path.basename(absolute) };
}

export function readWatchBackupFile(filename) {
  const absolute = backupPath(filename);
  const compressed = fs.readFileSync(absolute);
  return { absolute, compressed, checksum: checksum(compressed) };
}

export function verifyWatchBackup(filename) {
  const document = readBackupDocument(backupPath(filename));
  return { name: filename, checksum: readWatchBackupFile(filename).checksum, counts: document.counts, createdAt: document.createdAt };
}

// `ownerId` is the restore's sync claim: the restore stops, changing nothing, if
// the claim is gone by the time the file is loaded, and tracker writes still
// waiting for the replaced history are closed with it.
export async function restoreWatchHistoryBackup(filename, { mode = "merge", dryRun = false, ownerId = "", onHeartbeat = null } = {}) {
  if (!["merge", "replace"].includes(mode)) throw new Error("Restore mode must be merge or replace");
  const job = { file: backupPath(filename), mode, dryRun, ownerId };
  if (dryRun) return { ...(await runRestoreWorker(job)).summary, dryRun: true };
  return whileReplacingHistory(async () => {
    const { summary, personalRestored } = await runRestoreWorker(job, { onHeartbeat });
    finishPersonalRestore(personalRestored);
    bumpDataVersion();
    scheduleShowProgressRebuild("watch history restore");
    // NOTE: lastRestoreAt is intentionally NOT set here. The authoritative restore job
    // (handleWatchBackups in index.js) stamps it via setLastRestoreAt() only *after* it has
    // finished pushing the restored state to the connected apps. See setLastRestoreAt above.
    saveRuntime({ lastRestore: { filename, ...summary } });
    return { ...summary, dryRun: false };
  });
}

export function watchBackupStatus() {
  return {
    config: loadWatchBackupConfig(),
    runtime: loadWatchBackupRuntime(),
    files: listWatchBackups(),
    destinations: loadBackupDestinationsRedacted(),
    backupsDir: activeWatchHistoryBackupsDir(),
    folderKey: backupFolderKey(),
    adminScope: isAdminBackupScope(),
    schedule: loadUserBackupSchedule(),
    sections: backupSectionsStatus(),
  };
}

export async function runScheduledWatchBackup() {
  const config = loadWatchBackupConfig();
  if (!config.enabled || loadUserBackupSchedule().excluded) return null;
  const now = new Date();
  const today = localDateKey(now);
  const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const runtime = loadWatchBackupRuntime();
  if (runtime.lastRunDate === today || currentTime < config.time) return null;
  try {
    return await createWatchHistoryBackup({ reason: "scheduled" });
  } catch (error) {
    saveRuntime({ lastError: error.message || String(error), lastFailureAt: Date.now(), lastRunDate: today });
    throw error;
  }
}

// Independent daily schedule for remote mirroring: creates a fresh backup and uploads it
// to every enabled destination, applying the remote retention count on the remote side.
export async function runScheduledRemoteWatchBackup() {
  const config = loadWatchBackupConfig();
  if (!config.remoteEnabled || loadUserBackupSchedule().excluded) return null;
  const now = new Date();
  const today = localDateKey(now);
  const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const runtime = loadWatchBackupRuntime();
  if (runtime.lastRemoteRunDate === today || currentTime < config.remoteTime) return null;
  try {
    const result = await createWatchHistoryBackup({ reason: "scheduled-remote", mirrorRemote: true });
    saveRuntime({ lastRemoteRunDate: today });
    return result;
  } catch (error) {
    saveRuntime({ lastError: error.message || String(error), lastFailureAt: Date.now(), lastRemoteRunDate: today });
    throw error;
  }
}

export function clearRestoreStatus() {
  const runtime = loadWatchBackupRuntime();
  delete runtime.lastRestore;
  delete runtime.lastRestoreAt;
  writeRuntime(runtime);
  return { cleared: true };
}
