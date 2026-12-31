#!/usr/bin/env node
// Redacted size report for Plekt's SQLite files.
//
// Says where the bytes are (which file, table and index, and how much is free
// space) without saying anything about the library: the output holds schema
// object names and numbers only. No paths, account names, titles, ids or stored
// values, so it is safe to attach to an issue.
//
// A script and not a route on purpose: the per-table sizes come from dbstat,
// which reads every page of the file and would block the server for seconds.
// Files are opened read-only and nothing is migrated or repaired.
//
// Usage:
//   node scripts/database-size-report.js --data-dir <path> [--output <file>] [--limit 60]
//
// --data-dir falls back to the DATA_DIR environment variable.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { resolveDbPath, SHARED_METADATA_DB_FILE } from "../server/src/paths.js";

const DEFAULT_OBJECT_LIMIT = 60;
const MAX_OBJECT_LIMIT = 500;
const MAX_USER_FILES = 200;
const SAFE_OBJECT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const safeName = (name) => (SAFE_OBJECT_NAME.test(String(name)) ? String(name) : "(unrecognised name)");
const fileBytes = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
// SQLite's own message can quote a path or a value; its code cannot.
const errorCode = (error) => (/^[A-Z_]{3,60}$/.test(String(error?.code || "")) ? error.code : "ERROR");

/** Bytes per table and index, or null when this SQLite build has no dbstat. */
function objectSizes(database) {
  try {
    return database.prepare("SELECT name, pageno AS pages, pgsize AS bytes, unused AS unusedBytes FROM dbstat WHERE aggregate = TRUE").all();
  } catch {
    return null;
  }
}

function rowCount(database, table) {
  try {
    return database.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
  } catch {
    return null;
  }
}

/** The report for one open database. `file` is only used to size it and its WAL. */
export function describeDatabase(database, { label, file, limit = DEFAULT_OBJECT_LIMIT }) {
  const pragma = (name) => Number(database.pragma(name, { simple: true }));
  const pageSize = pragma("page_size");
  const pageCount = pragma("page_count");
  const freelistPages = pragma("freelist_count");
  const schema = database.prepare("SELECT type, name, tbl_name AS tableName FROM sqlite_master WHERE type IN ('table', 'index')").all();
  const sizes = objectSizes(database);
  const sizeByName = new Map((sizes || []).map((entry) => [entry.name, entry]));

  const objects = schema.map((entry) => {
    const size = sizeByName.get(entry.name);
    return {
      type: entry.type,
      name: safeName(entry.name),
      ...(entry.type === "index" ? { table: safeName(entry.tableName) } : {}),
      bytes: size ? size.bytes : null,
      unusedBytes: size ? size.unusedBytes : null,
      // Only names that need no quoting are counted; the rest is not Plekt's schema.
      rows: entry.type === "table" && SAFE_OBJECT_NAME.test(entry.name) ? rowCount(database, entry.name) : null,
    };
  }).sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0)
    || (right.rows ?? 0) - (left.rows ?? 0) || left.name.localeCompare(right.name));
  const rest = objects.slice(limit);

  return {
    database: label,
    pageSize,
    pageCount,
    freelistPages,
    freelistRatio: pageCount ? Math.round((freelistPages / pageCount) * 10_000) / 10_000 : 0,
    fileBytes: fileBytes(file),
    walBytes: fileBytes(`${file}-wal`),
    // A setting of each connection, not of the file: this is SQLite's default as
    // seen here. The running server sets its own, so judge it by walBytes.
    connectionJournalSizeLimit: pragma("journal_size_limit"),
    dbstat: sizes ? "available" : "unavailable",
    objects: objects.slice(0, limit),
    omitted: rest.length ? { objects: rest.length, bytes: sizes ? rest.reduce((sum, entry) => sum + (entry.bytes || 0), 0) : null } : null,
  };
}

function databaseFiles(dataDir) {
  const userDb = (dir) => [resolveDbPath(dir)].find((file) => fs.existsSync(file));
  const files = [{ label: "admin", file: userDb(dataDir) }];
  let folders = [];
  try {
    folders = fs.readdirSync(path.join(dataDir, "users"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch { /* a single-user install has no users folder */ }
  const users = folders.map((name) => userDb(path.join(dataDir, "users", name))).filter(Boolean);
  users.slice(0, MAX_USER_FILES).forEach((file, index) => files.push({ label: `user-${index + 1}`, file }));
  const shared = path.join(dataDir, SHARED_METADATA_DB_FILE);
  files.push({ label: "shared-metadata", file: fs.existsSync(shared) ? shared : null });
  return { files: files.filter((entry) => entry.file), omittedUserFiles: Math.max(0, users.length - MAX_USER_FILES) };
}

export function buildSizeReport(dataDir, { limit = DEFAULT_OBJECT_LIMIT } = {}) {
  const objectLimit = Math.min(Math.max(Math.floor(Number(limit)) || DEFAULT_OBJECT_LIMIT, 1), MAX_OBJECT_LIMIT);
  const { files, omittedUserFiles } = databaseFiles(path.resolve(dataDir));
  let sqliteVersion = null;
  const databases = files.map(({ label, file }) => {
    let database;
    try {
      database = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      sqliteVersion ||= database.prepare("SELECT sqlite_version() AS version").get().version;
      return describeDatabase(database, { label, file, limit: objectLimit });
    } catch (error) {
      return { database: label, fileBytes: fileBytes(file), walBytes: fileBytes(`${file}-wal`), error: errorCode(error) };
    } finally {
      database?.close();
    }
  });
  return { version: 1, node: process.version, sqlite: sqliteVersion, omittedUserFiles, databases };
}

function main(argv) {
  const option = (name) => {
    const index = argv.indexOf(`--${name}`);
    const value = index === -1 ? undefined : argv[index + 1];
    return value === undefined || value.startsWith("--") ? undefined : value;
  };
  const dataDir = option("data-dir") || String(process.env.DATA_DIR || "").trim();
  if (!dataDir) {
    console.error("--data-dir <path> (or DATA_DIR) is required.");
    return 1;
  }
  const report = buildSizeReport(dataDir, { limit: option("limit") });
  if (!report.databases.length) {
    console.error("No Plekt database was found in that folder.");
    return 1;
  }
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (option("output")) fs.writeFileSync(path.resolve(option("output")), text);
  else process.stdout.write(text);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
