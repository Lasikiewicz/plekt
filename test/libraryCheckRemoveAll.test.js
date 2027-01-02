// Remove all in Check my library: the server judges every named watch again,
// skips kept and no-longer-listed ones, and reports what it did.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTempDataDir } from "./helpers.js";

process.env.PLEKT_CREDENTIAL_KEY = "55".repeat(32);
process.env.ADMIN_PASSWORD = "admin-test-password-123";
const dataDir = makeTempDataDir("plekt-library-remove-all-");
const { AUTH } = await import("../server/src/appConfig.js");
const { bumpDataVersion, db } = await import("../server/src/db.js");
const auth = await import("../server/src/utils/auth.js");
const { dispatch } = await import("../server/src/index.js");

let cookieName = "";
auth.setSessionCookie({ cookie: (name) => { cookieName = name; } }, "probe");
const cookie = auth.signSession(AUTH.username, { role: "admin" });

test.after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(path, body, status = 200) {
  const [route, search = ""] = path.split("?");
  const headers = { host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
  const req = {
    method: body ? "POST" : "GET", path: `/api/${route}`, originalUrl: `/api/${path}`, url: `/api/${path}`,
    query: Object.fromEntries(new URLSearchParams(search)), body: body || null, headers, cookies: { [cookieName]: cookie },
    ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" }, get: (name) => headers[String(name).toLowerCase()] || "",
  };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await dispatch(req, res);
  assert.equal(res.statusCode, status, `${path}: ${JSON.stringify(res.body)}`);
  return res.body;
}

const add = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, tmdb_id, season, episode, media_key, show_title, show_title_lower, watch_provenance, sync_action, sync_dispatch_telemetry, created_at, updated_at)
  VALUES (@id, @title, @lower, @type, @at, @source, @tmdb, @season, @episode, @key, @show, @showLower, @provenance, 'watched', 'Dispatch status: success', 1, 1)`);
const FLAG = JSON.stringify({ source: "plex", ingest_path: "plex_notification", event: "notification.viewstate", played_flag: true });

function film(id, title, tmdb, at, { source = "plex", provenance = null } = {}) {
  add.run({ id, title, lower: title.toLowerCase(), type: "movie", at, source, tmdb, season: null, episode: null, key: `movie:tmdb:${tmdb}`, show: null, showLower: null, provenance });
}
function episode(id, at, { provenance = null } = {}) {
  add.run({ id, title: "Severance - S01E01", lower: "severance - s01e01", type: "episode", at, source: "plex", tmdb: "95396", season: 1, episode: 1, key: "episode:1:1:tmdb:95396", show: "Severance", showLower: "severance", provenance });
}
const has = (id) => Boolean(db.prepare("SELECT 1 FROM watch_history WHERE id = ?").get(id));

test("suspicious Remove all removes only the named rows still listed, keeps kept ones and reports counts", async () => {
  film("heat-first", "Heat", "949", "2025-03-02T10:00:00.000Z");
  film("heat-copy", "Heat", "949", "2025-03-02T10:00:00.000Z");
  film("solaris-first", "Solaris", "593", "2025-03-02T18:00:00.000Z");
  film("solaris-hand", "Solaris", "593", "2025-03-02T18:05:00.000Z", { source: "manual" });
  film("alien-first", "Alien", "348", "2025-03-03T18:00:00.000Z");
  film("alien-close", "Alien", "348", "2025-03-03T18:05:00.000Z", { source: "emby" });
  bumpDataVersion();

  const preview = await call("phantom-watch-remove-all", { preview: true });
  const listed = preview.rows.map((row) => row.id).sort();
  assert.equal(listed.length, 3, JSON.stringify(preview.rows));
  assert.ok(listed.includes("solaris-hand") && listed.includes("alien-close"), listed.join());
  assert.equal(preview.rows.find((row) => row.id === "solaris-hand").kind, "hand");
  assert.deepEqual(preview.unwatched, []);

  await call("phantom-watch-keep", { id: "alien-close", keep: true });
  const result = await call("phantom-watch-remove-all", { ids: [...listed, "gone", "solaris-first"], unwatched: [] });
  assert.deepEqual([result.removed, result.unwatched, result.skipped], [2, 0, 3]);
  assert.ok(has("alien-close") && has("alien-first") && has("solaris-first"), "kept and unlisted watches stay");
  assert.ok(!has("solaris-hand"));
  assert.equal(["heat-first", "heat-copy"].filter(has).length, 1);

  const again = await call("phantom-watch-remove-all", { ids: listed, unwatched: [] });
  assert.deepEqual([again.removed, again.skipped], [0, 3]);
});

test("suspicious Remove all needs the ids the question named", async () => {
  await call("phantom-watch-remove-all", { ids: "all" }, 400);
  await call("phantom-watch-remove-all", {}, 400);
});

test("duplicate Remove all judges each repeat again, for TV and films", async () => {
  db.prepare("DELETE FROM watch_history").run();
  film("up-old", "Up", "14160", "2025-03-01T10:00:00.000Z", { source: "trakt_import" });
  film("up-flag", "Up", "14160", "2025-04-01T10:00:00.000Z", { provenance: FLAG });
  film("up-maybe", "Up", "14160", "2025-05-01T10:00:00.000Z", { source: "trakt_import" });
  film("up-kept", "Up", "14160", "2025-06-01T10:00:00.000Z", { source: "trakt_import" });
  film("up-hand", "Up", "14160", "2025-07-01T10:00:00.000Z", { source: "manual" });
  episode("ep-old", "2025-03-01T14:00:00.000Z");
  episode("ep-flag", "2025-04-01T14:00:00.000Z", { provenance: FLAG });
  bumpDataVersion();
  await call("duplicate-watch-keep", { mediaType: "movie", id: "up-kept", keep: true });

  await call("duplicate-watch-cleanup", { mediaType: "movie", listed: "all" }, 400);
  const films = await call("duplicate-watch-cleanup", { mediaType: "movie", listed: "all", ids: ["up-old", "up-flag", "up-maybe", "up-kept", "up-hand", "gone"] });
  assert.deepEqual([films.removed, films.skipped], [2, 4]);
  assert.deepEqual(["up-old", "up-flag", "up-maybe", "up-kept", "up-hand"].filter(has), ["up-old", "up-kept", "up-hand"]);
  assert.ok(has("ep-flag"), "TV is a separate request");

  const tv = await call("duplicate-watch-cleanup", { mediaType: "episode", listed: "all", ids: ["ep-flag"] });
  assert.deepEqual([tv.removed, tv.skipped], [1, 0]);
  assert.ok(has("ep-old") && !has("ep-flag"));
});
