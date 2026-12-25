// The last connection check for each set of saved details. Results are filed under a
// fingerprint of the address, key and user they tested, so changed details never show an
// old result, and details with no stored result (from before checks existed) show none.
import { randomBytes, scryptSync } from "node:crypto";
import { db, parseJson, toJson } from "../db.js";

const SETTINGS_ID = "connectionChecks";
const MAX_RESULTS = 20;
const SERVER_SECTIONS = ["plex", "emby", "jellyfin"];
export const CHECKED_SECTIONS = Object.freeze([...SERVER_SECTIONS, "seerr", "tautulli", "tmdb", "omdb", "youtube"]);

function readStore() {
  const stored = parseJson(db.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ID)?.data, {}) || {};
  return { salt: String(stored.salt || ""), results: Array.isArray(stored.results) ? stored.results : [] };
}

export function checkDetails(section, source = {}) {
  return {
    baseUrl: String(source?.baseUrl || "").trim().replace(/\/+$/, ""),
    key: String((section === "plex" ? source?.token : source?.apiKey) || source?.key || "").trim(),
    userId: section === "emby" || section === "jellyfin" ? String(source?.userId || "").trim() : "",
  };
}

// Settings pages ask for the same few fingerprints on every load, so they are kept in memory.
const fingerprints = new Map();
const MAX_FINGERPRINTS = 200;

function fingerprint(salt, section, details) {
  const { baseUrl, key, userId } = checkDetails(section, details);
  const input = JSON.stringify([salt, section, baseUrl, key, userId]);
  let id = fingerprints.get(input);
  if (!id) {
    // The details include a key, so a copied database must not make it cheap to guess.
    id = scryptSync(JSON.stringify([section, baseUrl, key, userId]), salt, 32, { N: 4096 }).toString("base64url");
    if (fingerprints.size >= MAX_FINGERPRINTS) fingerprints.clear();
    fingerprints.set(input, id);
  }
  return id;
}

export function recordConnectionCheck(section, details, result) {
  if (!CHECKED_SECTIONS.includes(section) || !checkDetails(section, details).key) return;
  db.transaction(() => {
    const store = readStore();
    const salt = store.salt || randomBytes(16).toString("base64url");
    const id = fingerprint(salt, section, details);
    const entry = {
      section, id, ok: Boolean(result.ok), checkedAt: Date.now(),
      ...(result.ok ? {} : { code: String(result.code || ""), error: String(result.error || "") }),
    };
    db.prepare(
      `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    ).run(SETTINGS_ID, toJson({ salt, results: [entry, ...store.results.filter((item) => item.id !== id)].slice(0, MAX_RESULTS) }), Date.now());
  }).immediate();
}

/** The stored result for exactly these details, or null when they were never checked. */
export function storedConnectionCheck(section, details) {
  if (!checkDetails(section, details).key) return null;
  const { salt, results } = readStore();
  if (!salt) return null;
  const id = fingerprint(salt, section, details);
  const { ok, code, error, checkedAt } = results.find((item) => item.id === id) || {};
  return ok === undefined ? null : { ok, checkedAt, ...(ok ? {} : { code, error }) };
}

/** Adds each stored result to the browser-facing config. Never adds details or the fingerprint. */
export function attachConnectionChecks(publicConfig, stored) {
  for (const section of CHECKED_SECTIONS) {
    const check = storedConnectionCheck(section, stored[section]);
    if (!check || !publicConfig[section]) continue;
    const connection = publicConfig.connections?.[`legacy:${section}`];
    if (connection) connection.check = check;
    // An account sign-in replaces the manual details, so their result says nothing about it.
    if (!SERVER_SECTIONS.includes(section) || !publicConfig[section].connection || stored[section].authMode === "manual") {
      publicConfig[section].check = check;
    }
  }
  return publicConfig;
}
