import crypto from "node:crypto";
import fs from "node:fs";
import { db } from "../../db.js";
import { resolveDbPath } from "../../paths.js";
import { runWithUserContext } from "../userContext.js";
import { CompanionError, invalid } from "./errors.js";

// Companion tokens: one named token per browser, in the user's own database.
// Only a SHA-256 hash is stored. The token itself exists in the create response
// and nowhere else.
const TOKEN_PREFIX = "plkc_";
const SHOWN_PREFIX_LENGTH = TOKEN_PREFIX.length + 6;
const MAX_LABEL_LENGTH = 60;
export const MAX_COMPANION_TOKENS = 25;

const insertToken = db.prepare("INSERT INTO companion_tokens (id, label, prefix, token_hash, created_at) VALUES (@id, @label, @prefix, @token_hash, @created_at)");
const listTokens = db.prepare("SELECT id, label, prefix, client_version, client_browser, created_at, last_used_at FROM companion_tokens ORDER BY created_at DESC, id");
const selectHashes = db.prepare("SELECT id, label, token_hash FROM companion_tokens");
const countTokens = db.prepare("SELECT COUNT(*) AS count FROM companion_tokens");
const deleteToken = db.prepare("DELETE FROM companion_tokens WHERE id = ? RETURNING id, label, prefix");
const deleteAllTokens = db.prepare("DELETE FROM companion_tokens");
const touchToken = db.prepare(`UPDATE companion_tokens SET last_used_at = @now,
  client_version = CASE WHEN @version <> '' THEN @version ELSE client_version END,
  client_browser = CASE WHEN @browser <> '' THEN @browser ELSE client_browser END
  WHERE id = @id`);

const hashToken = (token) => crypto.createHash("sha256").update(token).digest();

function publicToken(row) {
  return {
    id: row.id,
    label: row.label,
    prefix: row.prefix,
    extensionVersion: row.client_version || "",
    browser: row.client_browser || "",
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
  };
}

export function listCompanionTokens() {
  return listTokens.all().map(publicToken);
}

const insertWithinLimit = db.transaction((row) => {
  if (countTokens.get().count >= MAX_COMPANION_TOKENS) {
    throw new CompanionError(409, "COMPANION_TOKEN_LIMIT", `You can connect up to ${MAX_COMPANION_TOKENS} browsers. Revoke one you no longer use first.`);
  }
  insertToken.run(row);
});

export function createCompanionToken(rawLabel, now = Date.now()) {
  const label = typeof rawLabel === "string" ? rawLabel.replace(/\s+/g, " ").trim() : "";
  if (!label) throw invalid("Enter a name for this browser");
  if (label.length > MAX_LABEL_LENGTH) throw invalid(`The name must be ${MAX_LABEL_LENGTH} characters or fewer`);
  const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
  const row = { id: crypto.randomUUID(), label, prefix: token.slice(0, SHOWN_PREFIX_LENGTH), token_hash: hashToken(token).toString("hex"), created_at: now };
  insertWithinLimit.immediate(row);
  return { token, browser: publicToken(row) };
}

export function revokeCompanionToken(id) {
  return deleteToken.get(String(id || "")) || null;
}

// Reads the Authorization header only: never a cookie, a query value or X-Api-Key.
export function bearerToken(req) {
  return /^Bearer\s+(\S+)\s*$/i.exec(String(req.get("authorization") || ""))?.[1] || "";
}

/** Returns { id, label } for a valid token of the active user, or null. Compares every hash in constant time. */
export function findCompanionToken(token) {
  if (!token) return null;
  const presented = hashToken(token);
  let found = null;
  for (const row of selectHashes.all()) {
    if (crypto.timingSafeEqual(presented, Buffer.from(row.token_hash, "hex"))) found = { id: row.id, label: row.label };
  }
  return found;
}

/** Records a use. Returns false when the token was revoked meanwhile, so callers run it inside their write. */
export function touchCompanionToken(id, { version = "", browser = "" } = {}, now = Date.now()) {
  return touchToken.run({ id, version, browser, now }).changes === 1;
}

// Used when a user is removed. Their folder may be kept, and a new user of the
// same name gets it back, so an old browser must not work again.
export function deleteCompanionTokensInFolder(name, dataDir) {
  if (!fs.existsSync(resolveDbPath(dataDir))) return;
  runWithUserContext({ name, dataDir, role: "user" }, () => deleteAllTokens.run());
}
