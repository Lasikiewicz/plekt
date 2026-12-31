// Which Seerr account each Plekt user is matched to on the administrator's Seerr. Rows live only in
// the administrator's database (adminDb), whatever user is active. They are keyed by the lasting Plekt
// account ID, so a rename keeps the match and a new user with an old name never gets it.
import crypto from "node:crypto";
import { adminDb } from "../db.js";
import { findUserByAccountId } from "./tenancy.js";

/** One spelling per Seerr address, so a change of address is noticed and a trailing slash is not. */
export function seerrServerKey(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return trimmed;
  }
}

const readRow = (row) => (row ? {
  accountId: row.account_id,
  serverKey: row.server_url,
  seerrUserId: row.seerr_user_id,
  name: row.seerr_name,
  proof: { createdAt: row.seerr_created_at, userType: row.user_type, plexId: row.plex_id, mediaUserId: row.media_user_id },
  state: row.state,
  revision: row.revision,
} : null);

/** The proof that a Seerr number is still the account that was confirmed. An empty linked ID is valid. */
export const isSameSeerrAccount = (proof, account) => ["createdAt", "userType", "plexId", "mediaUserId"].every((field) => proof[field] === account[field]);

export const findSeerrMatch = (accountId) => readRow(adminDb.prepare("SELECT * FROM seerr_matches WHERE account_id=?").get(String(accountId || "")));

export const listSeerrMatches = () => adminDb.prepare("SELECT * FROM seerr_matches").all().map(readRow);

/** Saves a confirmed match. Returns the Plekt account ID that already has this Seerr account, or "" when it was saved. */
export function saveSeerrMatch(accountId, baseUrl, account) {
  if (!accountId || !(account.id > 1)) throw new Error("A Seerr match needs a Plekt user and a Seerr account other than user 1.");
  const serverKey = seerrServerKey(baseUrl);
  let takenBy = "";
  adminDb.transaction(() => {
    const holder = readRow(adminDb.prepare("SELECT * FROM seerr_matches WHERE server_url=? AND seerr_user_id=?").get(serverKey, account.id));
    if (holder && holder.accountId !== accountId) {
      // A broken match is not in use, and a user who is gone cannot hold one.
      if (holder.state === "confirmed" && findUserByAccountId(holder.accountId)) {
        takenBy = holder.accountId;
        return;
      }
      removeSeerrMatch(holder.accountId);
    }
    adminDb.prepare(`INSERT OR REPLACE INTO seerr_matches
      (account_id,server_url,seerr_user_id,seerr_name,seerr_created_at,user_type,plex_id,media_user_id,state,revision,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'confirmed',?,?)`).run(accountId, serverKey, account.id, account.name, account.createdAt, account.userType,
      account.plexId, account.mediaUserId, crypto.randomUUID(), Date.now());
  }).immediate();
  return takenBy;
}

/** Marks one match broken, unless it was changed since `match` was read. */
export const breakSeerrMatch = (match) => adminDb.prepare("UPDATE seerr_matches SET state='broken', revision=?, updated_at=? WHERE account_id=? AND revision=?")
  .run(crypto.randomUUID(), Date.now(), match.accountId, match.revision).changes > 0;

export const removeSeerrMatch = (accountId) => adminDb.prepare("DELETE FROM seerr_matches WHERE account_id=?").run(String(accountId || "")).changes > 0;

// ── A proxy that drops X-API-User ──────────────────────────────────────────
// `stopped` means a request went out under the wrong account, so nothing more is sent for matched
// users until the connection is tested again. Otherwise the drop was seen before anything was sent.

export function readSeerrProxyProblem(baseUrl) {
  const row = adminDb.prepare("SELECT * FROM seerr_proxy_problem WHERE id=1").get();
  return row && row.server_url === seerrServerKey(baseUrl) ? { stopped: Boolean(row.stopped), at: row.created_at } : null;
}

export function noteSeerrProxyProblem(baseUrl, { stopped = false } = {}) {
  const keep = readSeerrProxyProblem(baseUrl)?.stopped;
  adminDb.prepare("INSERT OR REPLACE INTO seerr_proxy_problem (id,server_url,stopped,created_at) VALUES (1,?,?,?)")
    .run(seerrServerKey(baseUrl), stopped || keep ? 1 : 0, Date.now());
}

/** Called when somebody tests or saves the shared connection, and, for a drop that sent nothing, when the header arrives again. */
export function clearSeerrProxyProblem(baseUrl, { evenStopped = false } = {}) {
  adminDb.prepare(`DELETE FROM seerr_proxy_problem WHERE server_url=?${evenStopped ? "" : " AND stopped=0"}`).run(seerrServerKey(baseUrl));
}

// ── Backup ─────────────────────────────────────────────────────────────────

const COLUMNS = ["server_url", "seerr_user_id", "seerr_name", "seerr_created_at", "user_type", "plex_id", "media_user_id", "state", "updated_at"];

export function seerrMatchBackupCollection(rawCollection) {
  const raw = rawCollection("seerr_matches", "account_id", [...COLUMNS, "revision"]);
  return {
    ...raw,
    rowToData: (row) => Object.fromEntries(COLUMNS.map((column) => [column, row[column]])),
    // A new revision, so nothing remembered about the match from before the restore is used.
    dataToRow: (id, data) => ({ ...raw.dataToRow(id, data), revision: crypto.randomUUID() }),
    insert: { run: (row) => {
      const usable = findUserByAccountId(row.account_id) && Number.isInteger(row.seerr_user_id) && row.seerr_user_id > 1 && row.server_url
        && ["confirmed", "broken"].includes(row.state) && COLUMNS.every((column) => row[column] !== null);
      if (usable) raw.insert.run(row);
    } },
  };
}
