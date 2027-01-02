// The safety copies taken before stored title keys move. Database-free like
// rekeyTitleKeys.js: the restore worker uses it on its own connection.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

const PREFIX = "plekt-before-title-keys-";
const COPY = /^plekt-before-title-keys-[0-9a-f-]{36}\.sqlite$/;
// The first copy is the state before this database ever moved, so it stays.
const NEWEST_KEPT = 2;
// Browser restores arrive in batches with no start or end. Batches closer
// together than this belong to one restore and share one copy.
const BROWSER_RESTORE_IDLE_MS = 60 * 60 * 1000;

const copyFolder = (db) => path.join(path.dirname(db.name), "backups");

export function removeTitleKeyCopy(file) {
  try {
    if (file) fs.rmSync(file, { force: true });
  } catch (error) {
    console.warn("Could not remove a title key safety copy:", error.message);
  }
}

// Call only after the change that needed the new copy has committed: a failed
// one removes its copy, and must not have cost an older one.
export function pruneTitleKeyCopies(copy) {
  if (!copy) return;
  try {
    const dir = path.dirname(copy);
    const copies = fs
      .readdirSync(dir)
      .filter((name) => COPY.test(name))
      .map((name) => ({ file: path.join(dir, name), at: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => a.at - b.at);
    for (const { file } of copies.slice(1, -NEWEST_KEPT)) removeTitleKeyCopy(file);
  } catch (error) {
    console.warn("Could not clear old title key safety copies:", error.message);
  }
}

// Returns the copy's path, or null when there is none.
export function saveTitleKeyCopy(db, dir) {
  if (db.memory || !db.name) return null;
  const folder = dir || copyFolder(db);
  let reader;
  let file = null;
  try {
    fs.mkdirSync(folder, { recursive: true });
    file = path.join(folder, PREFIX + randomUUID() + ".sqlite");
    // VACUUM cannot run inside a writer transaction. A separate connection sees
    // the committed state, which holds nothing the caller has not committed.
    reader = new Database(db.name, { readonly: true, fileMustExist: true });
    reader.prepare("VACUUM INTO ?").run(file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* non-POSIX volume */
    }
    return file;
  } catch (error) {
    console.warn("Could not save the title key safety copy. Retaining undo log:", error.message);
    // A full disk can leave a partial file behind.
    removeTitleKeyCopy(file);
    return null;
  } finally {
    reader?.close();
  }
}

// Call before a browser restore batch changes anything. The first batch of a
// restore takes the copy, whether or not it holds an old key: a later one may.
export function copyBeforeBrowserRestore(db, now = Date.now()) {
  db.exec("CREATE TABLE IF NOT EXISTS title_key_restore (id INTEGER PRIMARY KEY CHECK (id = 1), last_batch_at INTEGER NOT NULL)");
  const last = db.prepare("SELECT last_batch_at FROM title_key_restore WHERE id = 1").pluck().get();
  const copy = last == null || Math.abs(now - last) > BROWSER_RESTORE_IDLE_MS ? saveTitleKeyCopy(db) : null;
  db.prepare(
    "INSERT INTO title_key_restore (id, last_batch_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_batch_at = excluded.last_batch_at"
  ).run(now);
  return copy;
}
