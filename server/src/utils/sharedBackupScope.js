// Shared backup destinations with per-user subfolders.
//
// The install administrator sets up remote destinations and the backup schedule
// once, in the root database. Every user backs up into their own subfolder of
// each destination. Each user's folder name is fixed at their first remote
// backup and kept across renames; a root registry of every name handed out
// stops a new user from inheriting a removed or renamed user's folder.
import { db, parseJson, toJson } from "../db.js";
import { DATA_DIR } from "../paths.js";
import { getActiveUserName, isNonAdminTenantContext, runAsAdmin } from "./userContext.js";
import { BACKUP_FOLDER_KEY_PATTERN } from "./backupDestinations/index.js";

const USER_FOLDER_KEY_ID = "watchBackupFolderKey";
const FOLDER_KEY_REGISTRY_ID = "watchBackupFolderKeys";
const USER_SCHEDULE_ID = "watchBackupUserSchedule";

const selectSetting = db.prepare("SELECT data FROM settings WHERE id = ?");
const upsertSetting = db.prepare(`
  INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
`);

// Runs fn against the install administrator's database. Destination secrets are
// encrypted with the root credential key, so they must be read and written there.
export function inRootScope(fn) {
  return isNonAdminTenantContext(DATA_DIR) ? runAsAdmin(fn) : fn();
}

export function isAdminBackupScope() {
  return !isNonAdminTenantContext(DATA_DIR);
}

function folderKeyBase(name) {
  const cleaned = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 56);
  return BACKUP_FOLDER_KEY_PATTERN.test(cleaned) ? cleaned : "user";
}

function storedFolderKey() {
  const key = parseJson(selectSetting.get(USER_FOLDER_KEY_ID)?.data, null)?.key;
  return BACKUP_FOLDER_KEY_PATTERN.test(String(key || "")) ? String(key) : "";
}

// The active user's folder name, or "" before their first remote backup.
// assign: hand one out now (an upload is about to happen).
export function backupFolderKey({ assign = false } = {}) {
  const existing = storedFolderKey();
  if (existing || !assign) return existing;
  const base = folderKeyBase(getActiveUserName());
  const key = inRootScope(() => {
    const registry = parseJson(selectSetting.get(FOLDER_KEY_REGISTRY_ID)?.data, {}) || {};
    const taken = new Set(Array.isArray(registry.keys) ? registry.keys : []);
    let candidate = base;
    for (let suffix = 2; taken.has(candidate); suffix += 1) candidate = `${base}-${suffix}`;
    taken.add(candidate);
    upsertSetting.run(FOLDER_KEY_REGISTRY_ID, toJson({ keys: [...taken] }), Date.now());
    return candidate;
  });
  upsertSetting.run(USER_FOLDER_KEY_ID, toJson({ key, assignedAt: Date.now() }), Date.now());
  return key;
}

// Per-user opt-out of the shared daily schedule, set by the install administrator.
export function loadUserBackupSchedule() {
  const stored = parseJson(selectSetting.get(USER_SCHEDULE_ID)?.data, {}) || {};
  return { excluded: stored.excluded === true };
}

export function saveUserBackupSchedule({ excluded = false } = {}) {
  const value = { excluded: excluded === true };
  upsertSetting.run(USER_SCHEDULE_ID, toJson(value), Date.now());
  return value;
}
