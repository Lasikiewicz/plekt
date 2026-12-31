import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR, FULL_BACKUPS_DIR, migrateLegacyFullBackupsDir } from "../paths.js";
import { forgetUserFolder } from "./userFolders.js";

// Multi-user registry, path helpers, and account management for a single Node process.
// users.json with at least one non-admin user turns multi-user mode on.
// The admin's data stays at DATA_DIR; other users live under DATA_DIR/users/<name>/.

export const USERS_REGISTRY_FILE = "users.json";
export const USERS_SUBDIR = "users";
export const ADMIN_ROLE = "admin";
export const ADMINISTRATOR_ROLE = "administrator";
export const USER_ROLE = "user";
export const ADMIN_KEY = "admin";
const MIN_PASSWORD_LENGTH = 8;

// The one check every new password goes through, for the administrator and for
// added users. Returns null when it is fine. Only for new passwords: sign-in
// never uses it, so existing passwords keep working.
export function validateNewPassword(password, { tooShort = `Use at least ${MIN_PASSWORD_LENGTH} characters for the password.` } = {}) {
  const value = String(password || "");
  if (value.length < MIN_PASSWORD_LENGTH) return { error: tooShort, code: "PASSWORD_TOO_SHORT" };
  if (!value.trim()) return { error: "A password cannot be only spaces.", code: "PASSWORD_BLANK" };
  return null;
}

// Lowercase, starts with a letter or digit, then letters/digits/_/-, max 32.
// Rejects path separators, dots-only, and Windows reserved device names.
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Adding/renaming accounts from the UI requires 2-32 chars (matching the UI help).
export const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const INVALID_NAME_MESSAGE = "Use 2 to 32 letters, numbers, dashes, or underscores, starting with a letter or number.";

const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

const FULL_BACKUPS_SUBDIR = path.basename(FULL_BACKUPS_DIR);

export function hashUserPassword(plain, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = crypto.scryptSync(String(plain), salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyUserPasswordHash(plain, storedHash = "") {
  const [scheme, salt, hash] = String(storedHash || "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  try {
    const candidate = crypto.scryptSync(String(plain), salt, 64).toString("hex");
    const a = Buffer.from(candidate, "hex");
    const b = Buffer.from(hash, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function usersRegistryPath(rootDataDir = DATA_DIR) {
  return path.join(rootDataDir, USERS_REGISTRY_FILE);
}

export function normalizeUserName(name) {
  return String(name || "").trim().toLowerCase();
}

export function validateUserName(name) {
  const normalized = normalizeUserName(name);
  if (!NAME_RE.test(normalized)) {
    return { ok: false, error: "User name must be 1-32 characters: letters, digits, _ or -" };
  }
  if (WINDOWS_RESERVED.has(normalized)) {
    return { ok: false, error: "That user name is reserved" };
  }
  return { ok: true, name: normalized };
}

export function validateAccountUserName(name) {
  const normalized = normalizeUserName(name);
  if (!ACCOUNT_NAME_PATTERN.test(normalized) || WINDOWS_RESERVED.has(normalized)) {
    return { ok: false, error: INVALID_NAME_MESSAGE };
  }
  return { ok: true, name: normalized };
}

function emptyRegistry() {
  return { version: 1, users: [] };
}

// The registry and config.json are consulted on every database statement in a
// user context (to tell the admin from other users), so reading and parsing
// them each time held the event loop for seconds during scheduled work. Parsed
// results are reused while the file's identity, mtime and size are unchanged;
// any rewrite (saveUsersRegistry renames a new file into place, so the inode
// changes too) is picked up on the next read, in this or another process.
// Even the stat cost over a second per scheduled pass at thousands of
// statements, so a checked result is reused for FRESH_CHECK_MS; writes made by
// this process drop it at once (forgetParsedFile), so only another process's
// edit can be that late.
const parsedFileMemo = new Map();
const FRESH_CHECK_MS = 1000;

export function forgetParsedFile(filePath) {
  parsedFileMemo.delete(path.resolve(filePath));
}

function readParsedFile(rawPath, parse) {
  const filePath = path.resolve(rawPath);
  const now = Date.now();
  const recent = parsedFileMemo.get(filePath);
  if (recent && recent.parse === parse && now - recent.checkedAt < FRESH_CHECK_MS) return recent.value;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    parsedFileMemo.set(filePath, { signature: null, parse, value: undefined, checkedAt: now });
    return undefined;
  }
  const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  const memo = parsedFileMemo.get(filePath);
  if (memo && memo.signature === signature && memo.parse === parse) {
    memo.checkedAt = now;
    return memo.value;
  }
  let value;
  try {
    value = parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    value = null;
  }
  parsedFileMemo.set(filePath, { signature, parse, value, checkedAt: now });
  return value;
}

function copyRegistry(registry) {
  return { version: registry.version, users: registry.users.map((user) => ({ ...user })) };
}

export function loadUsersRegistry(rootDataDir = DATA_DIR) {
  const parsed = readParsedFile(usersRegistryPath(rootDataDir), parseUsersRegistry);
  // Callers edit and save what they load, so each gets its own copy.
  return parsed ? copyRegistry(parsed) : emptyRegistry();
}

// A malformed file throws here and loadUsersRegistry falls back to empty.
function parseUsersRegistry(text) {
  const parsed = JSON.parse(text);
  const users = Array.isArray(parsed?.users) ? parsed.users : [];
  return {
    version: Number(parsed?.version) || 1,
    users: users
      .map((entry) => {
        const name = normalizeUserName(entry?.name);
        if (!name) return null;
        const role = [ADMIN_ROLE, ADMINISTRATOR_ROLE].includes(entry?.role) ? entry.role : USER_ROLE;
        return {
          name,
          role,
          ...(typeof entry?.id === "string" && entry.id ? { id: entry.id } : {}),
          disabled: Boolean(entry?.disabled),
          stopped: Boolean(entry?.stopped),
          sessionsValidAfter: Number(entry?.sessionsValidAfter) || 0,
          passwordHash: typeof entry?.passwordHash === "string" ? entry.passwordHash : null,
        };
      })
      .filter(Boolean),
  };
}

function parseConfigAdminName(text) {
  const config = JSON.parse(text);
  return normalizeUserName(config?.username || config?.ADMIN_USERNAME || config?.adminUsername) || "";
}

// Windows refuses a rename while a virus scanner or the search indexer holds a file for a moment. Try again briefly
// (at most about half a second in all) before reporting it; any other error is thrown at once.
const RENAME_WAITS_MS = [20, 40, 80, 160, 200];
export function renameWithRetry(from, to, { rename = fs.renameSync } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return rename(from, to); } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error?.code) || attempt >= RENAME_WAITS_MS.length) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAITS_MS[attempt]);
    }
  }
}

export function saveUsersRegistry(registry, rootDataDir = DATA_DIR) {
  const filePath = usersRegistryPath(rootDataDir);
  const payload = {
    version: Number(registry?.version) || 1,
    users: Array.isArray(registry?.users) ? registry.users : [],
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameWithRetry(tmp, filePath);
  forgetParsedFile(filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* non-POSIX */ }
  return payload;
}

export function listNonAdminUsers(rootDataDir = DATA_DIR) {
  return loadUsersRegistry(rootDataDir).users.filter((user) => user.role !== ADMIN_ROLE);
}

export function listActiveTenants(rootDataDir = DATA_DIR) {
  return listNonAdminUsers(rootDataDir)
    .filter((user) => !user.disabled && !user.stopped)
    .map((user) => ({
      name: user.name,
      role: USER_ROLE,
      dataDir: tenantDataDir(user.name, rootDataDir),
      stopped: false,
      disabled: false,
      sessionsValidAfter: Number(user.sessionsValidAfter) || 0,
    }));
}

export function multiUserEnabled(rootDataDir = DATA_DIR) {
  return listNonAdminUsers(rootDataDir).length > 0;
}

export function findUser(name, rootDataDir = DATA_DIR) {
  const normalized = normalizeUserName(name);
  return loadUsersRegistry(rootDataDir).users.find((user) => user.name === normalized) || null;
}

export function resolveAdminUserName(rootDataDir = DATA_DIR) {
  const listed = loadUsersRegistry(rootDataDir).users.find((user) => user.role === ADMIN_ROLE);
  if (listed?.name) return listed.name;
  return readParsedFile(path.join(rootDataDir, "config.json"), parseConfigAdminName) || "admin";
}

export function isAdminUserName(name, rootDataDir = DATA_DIR) {
  const normalized = normalizeUserName(name);
  return normalized === ADMIN_KEY || normalized === resolveAdminUserName(rootDataDir);
}

// When multi-user mode is on, map a URL user segment (or session activeUser) to
// that user's data folder. Returns null when multi-user is off, the name is
// invalid, unknown, disabled, or stopped (unless allowStopped is true).
export function resolveActiveTenant(name, rootDataDir = DATA_DIR, { allowStopped = false } = {}) {
  if (!multiUserEnabled(rootDataDir)) return null;
  const validated = validateUserName(name);
  if (!validated.ok) return null;
  const adminName = resolveAdminUserName(rootDataDir);
  if (validated.name === adminName || validated.name === ADMIN_KEY) {
    return { name: adminName, role: ADMIN_ROLE, dataDir: rootDataDir, stopped: false, disabled: false };
  }
  const user = findUser(validated.name, rootDataDir);
  if (!user || user.role === ADMIN_ROLE || user.disabled) return null;
  if (user.stopped && !allowStopped) return null;
  return {
    name: user.name,
    role: USER_ROLE,
    dataDir: tenantDataDir(user.name, rootDataDir),
    stopped: Boolean(user.stopped),
    disabled: Boolean(user.disabled),
    sessionsValidAfter: Number(user.sessionsValidAfter) || 0,
  };
}

export function tenantDataDir(name, rootDataDir = DATA_DIR) {
  const normalized = normalizeUserName(name);
  if (!normalized) return rootDataDir;
  if (normalized === ADMIN_KEY || normalized === resolveAdminUserName(rootDataDir)) return rootDataDir;
  const listed = findUser(normalized, rootDataDir);
  if (listed?.role === ADMIN_ROLE) return rootDataDir;
  return path.join(rootDataDir, USERS_SUBDIR, normalized);
}

export function ensureTenantDataDir(name, rootDataDir = DATA_DIR) {
  const dir = tenantDataDir(name, rootDataDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, "backups", "watch-history"), { recursive: true });
  migrateLegacyFullBackupsDir(path.join(dir, "backups"));
  fs.mkdirSync(path.join(dir, "backups", FULL_BACKUPS_SUBDIR), { recursive: true });
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  return dir;
}

// --- User account management helpers (Step 7) ------------------------------

function isNameTaken(rootDataDir, registry, name) {
  const normalized = normalizeUserName(name);
  if (normalized === ADMIN_KEY || normalized === resolveAdminUserName(rootDataDir)) return true;
  return registry.users.some((user) => user.name === normalized);
}

function safeUserFolder(rootDataDir, name) {
  const validated = validateAccountUserName(name);
  if (!validated.ok || validated.name === ADMIN_KEY) return null;
  const folder = path.resolve(rootDataDir, USERS_SUBDIR, validated.name);
  return path.dirname(folder) === path.resolve(rootDataDir, USERS_SUBDIR) ? folder : null;
}

export function listUserAccounts(rootDataDir = DATA_DIR) {
  const adminLabel = resolveAdminUserName(rootDataDir);
  const others = listNonAdminUsers(rootDataDir).map((user) => ({
    name: user.name,
    key: user.name,
    role: user.role,
    isAdmin: user.role === ADMINISTRATOR_ROLE,
    isInstallAdmin: false,
    disabled: Boolean(user.disabled),
    stopped: Boolean(user.stopped),
  }));
  return [
    { name: adminLabel, key: ADMIN_KEY, role: ADMIN_ROLE, isAdmin: true, isInstallAdmin: true, disabled: false, stopped: false },
    ...others,
  ];
}

// `withoutPassword: true` creates the user with no password (passwordHash null):
// they can't sign in until the administrator sets one.
export function addUserAccount({ dataDir = DATA_DIR, name: rawName, password, withoutPassword = false }) {
  const validated = validateAccountUserName(rawName);
  if (!validated.ok) {
    return { status: 400, body: { error: validated.error, code: "INVALID_NAME" } };
  }
  const name = validated.name;
  const passwordProblem = withoutPassword
    ? null
    : validateNewPassword(password, { tooShort: `Use at least ${MIN_PASSWORD_LENGTH} characters for the starting password.` });
  if (passwordProblem) return { status: 400, body: passwordProblem };
  const registry = loadUsersRegistry(dataDir);
  if (isNameTaken(dataDir, registry, name)) {
    return { status: 409, body: { error: "That user name is already taken.", code: "NAME_TAKEN" } };
  }

  // Create the folder first: if it fails, users.json is left untouched. A
  // folder kept from a removed user of the same name is reused as-is.
  forgetUserFolder(tenantDataDir(name, dataDir));
  ensureTenantDataDir(name, dataDir);
  registry.users.push({
    name,
    id: crypto.randomUUID(),
    role: USER_ROLE,
    disabled: false,
    stopped: false,
    sessionsValidAfter: Date.now(),
    passwordHash: withoutPassword ? null : hashUserPassword(password),
  });
  saveUsersRegistry(registry, dataDir);
  return { status: 201, body: { ok: true, user: { name }, restartRequired: false } };
}

export function setUserPasswordAccount({ dataDir = DATA_DIR, name: rawName, password }) {
  const passwordProblem = validateNewPassword(password);
  if (passwordProblem) return { status: 400, body: passwordProblem };
  const registry = loadUsersRegistry(dataDir);
  const normalized = normalizeUserName(rawName);
  const user = registry.users.find((entry) => entry.name === normalized && entry.role !== ADMIN_ROLE);
  if (!user) return { status: 404, body: { error: "No such user.", code: "NO_SUCH_USER" } };
  user.passwordHash = hashUserPassword(password);
  user.sessionsValidAfter = Date.now();
  saveUsersRegistry(registry, dataDir);
  return { status: 200, body: { ok: true, user: { name: user.name } } };
}

// A user's lasting ID. It stays through a rename and is never reused, unlike the
// name and folder, which a new user can take over after a removal. The install
// administrator cannot be removed, so that account has a fixed one.
export const INSTALL_ADMIN_ID = "install-admin";

export function resolveUserAccount(name, rootDataDir = DATA_DIR) {
  const normalized = normalizeUserName(name);
  if (!normalized) return null;
  if (isAdminUserName(normalized, rootDataDir)) {
    return { id: INSTALL_ADMIN_ID, name: resolveAdminUserName(rootDataDir), role: ADMIN_ROLE, dataDir: rootDataDir, disabled: false, stopped: false };
  }
  const user = findUser(normalized, rootDataDir);
  return user ? { id: user.id || "", name: user.name, role: USER_ROLE, dataDir: tenantDataDir(user.name, rootDataDir), disabled: user.disabled, stopped: user.stopped } : null;
}

export function userAccountId(name, rootDataDir = DATA_DIR) {
  return resolveUserAccount(name, rootDataDir)?.id || "";
}

// Users added before lasting IDs existed get one the first time it is needed.
export function ensureUserAccountId(name, rootDataDir = DATA_DIR) {
  const user = resolveUserAccount(name, rootDataDir);
  if (!user || user.id) return user?.id || "";
  const id = crypto.randomUUID();
  const result = updateUserEntry(rootDataDir, user.name, (entry) => { entry.id = id; });
  return result.status === 200 ? id : "";
}

export function findUserByAccountId(id, rootDataDir = DATA_DIR) {
  if (!id) return null;
  if (id === INSTALL_ADMIN_ID) return resolveUserAccount(ADMIN_KEY, rootDataDir);
  const user = loadUsersRegistry(rootDataDir).users.find((entry) => entry.id === id);
  return user ? resolveUserAccount(user.name, rootDataDir) : null;
}

function updateUserEntry(dataDir, rawName, mutator) {
  const registry = loadUsersRegistry(dataDir);
  const normalized = normalizeUserName(rawName);
  const user = registry.users.find((entry) => entry.name === normalized && entry.role !== ADMIN_ROLE);
  if (!user) return { status: 404, body: { error: "No such user.", code: "NO_SUCH_USER" } };
  mutator(user);
  saveUsersRegistry(registry, dataDir);
  return { status: 200, body: { ok: true, user: { name: user.name } } };
}

export function signOutUser({ dataDir = DATA_DIR, name }) {
  return updateUserEntry(dataDir, name, (user) => {
    user.sessionsValidAfter = Date.now();
  });
}

export function setUserDisabled({ dataDir = DATA_DIR, name, disabled }) {
  return updateUserEntry(dataDir, name, (user) => {
    user.disabled = Boolean(disabled);
    if (user.disabled) user.sessionsValidAfter = Date.now();
  });
}

export function setUserStopped({ dataDir = DATA_DIR, name, stopped }) {
  return updateUserEntry(dataDir, name, (user) => {
    user.stopped = Boolean(stopped);
  });
}

export function setUserAdministrator({ dataDir = DATA_DIR, name, administrator }) {
  return updateUserEntry(dataDir, name, (user) => {
    user.role = administrator ? ADMINISTRATOR_ROLE : USER_ROLE;
    user.sessionsValidAfter = Date.now();
  });
}

export function checkRename({ dataDir = DATA_DIR, name: rawName, newName: rawNewName }) {
  const name = normalizeUserName(rawName);
  const newName = normalizeUserName(rawNewName);
  const registry = loadUsersRegistry(dataDir);
  const existing = registry.users.find((entry) => entry.name === name && entry.role !== ADMIN_ROLE);
  if (!existing) return { status: 404, body: { error: "No such user.", code: "NO_SUCH_USER" } };
  const validated = validateAccountUserName(newName);
  if (!validated.ok) return { status: 400, body: { error: validated.error, code: "INVALID_NAME" } };
  if (newName === name) return { status: 400, body: { error: "That is already this user's name.", code: "SAME_NAME" } };
  if (isNameTaken(dataDir, registry, newName)) {
    return { status: 409, body: { error: "That user name is already taken.", code: "NAME_TAKEN" } };
  }
  const target = safeUserFolder(dataDir, newName);
  if (!target || fs.existsSync(target)) {
    return {
      status: 409,
      body: { error: `A folder named data/users/${newName} already exists. Remove it or choose another name.`, code: "FOLDER_EXISTS" },
    };
  }
  return null;
}

export function renameUserAccount({ dataDir = DATA_DIR, name: rawName, newName: rawNewName, beforeFolderMove = null, saveRegistry = saveUsersRegistry }) {
  const refused = checkRename({ dataDir, name: rawName, newName: rawNewName });
  if (refused) return refused;
  const name = normalizeUserName(rawName);
  const newName = normalizeUserName(rawNewName);
  const source = safeUserFolder(dataDir, name);
  const target = safeUserFolder(dataDir, newName);
  if (typeof beforeFolderMove === "function" && source) {
    try { beforeFolderMove(source); } catch { /* ignore */ }
  }
  const moved = Boolean(source && fs.existsSync(source));
  try {
    if (moved) renameWithRetry(source, target);
    else ensureTenantDataDir(newName, dataDir);
  } catch (error) {
    return {
      status: 500,
      body: { error: `The user's folder could not be moved (${error.code || error.message}). Nothing was changed.`, code: "FOLDER_MOVE_FAILED" },
    };
  }
  try {
    const registry = loadUsersRegistry(dataDir);
    const user = registry.users.find((entry) => entry.name === name && entry.role !== ADMIN_ROLE);
    user.name = newName;
    user.sessionsValidAfter = Date.now();
    saveRegistry(registry, dataDir);
  } catch (error) {
    // The folder has already moved: put it back, or the old name would point at nothing.
    const reason = error.code || error.message;
    try {
      if (moved) renameWithRetry(target, source);
      else fs.rmSync(target, { recursive: true, force: true });
    } catch (undoError) {
      return {
        status: 500,
        body: { error: `The new name could not be saved (${reason}), and the user's folder could not be moved back (${undoError.code || undoError.message}). Rename data/users/${newName} back to ${name}.`, code: "RENAME_INCOMPLETE" },
      };
    }
    return { status: 500, body: { error: `The new name could not be saved (${reason}). Nothing was changed.`, code: "RENAME_NOT_SAVED" } };
  }
  // Only now: after a failed rename the user keeps their running work.
  if (source) forgetUserFolder(source);
  forgetUserFolder(target);
  return { status: 200, body: { ok: true, user: { name: newName }, previousName: name } };
}

export function removeUserAccount({ dataDir = DATA_DIR, name: rawName, deleteData = false, beforeFolderRemove = null }) {
  const name = normalizeUserName(rawName);
  const registry = loadUsersRegistry(dataDir);
  const existing = registry.users.find((entry) => entry.name === name && entry.role !== ADMIN_ROLE);
  if (!existing) return { status: 404, body: { error: "No such user.", code: "NO_SUCH_USER" } };
  registry.users = registry.users.filter((entry) => !(entry.role !== ADMIN_ROLE && entry.name === name));
  saveUsersRegistry(registry, dataDir);
  const folder = safeUserFolder(dataDir, name);
  if (typeof beforeFolderRemove === "function" && folder) {
    try { beforeFolderRemove(folder); } catch { /* ignore */ }
  }
  if (folder) forgetUserFolder(folder);
  const body = { ok: true, user: { name }, dataDeleted: false };
  if (deleteData === true) {
    try {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
      body.dataDeleted = Boolean(folder);
    } catch (error) {
      body.warning = `The user was removed, but their folder could not be deleted (${error.code || error.message}).`;
    }
  }
  return { status: 200, body };
}
