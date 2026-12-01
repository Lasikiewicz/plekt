import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDataDir } from "./helpers.js";

// A Tautulli import stored install-wide metadata-cache posters (/media/posters/<hash>)
// on rows with no provider ids. When another user's cache row owned the file and it
// went away, the row kept a dead URL, and /api/poster served it back unchecked.
makeTempDataDir("plekt-poster-stale-local-");

const { AUTH } = await import("../server/src/appConfig.js");
const { db, toJson } = await import("../server/src/db.js");
const { MEDIA_DIR } = await import("../server/src/paths.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { batchInsertWatchRecords, getWatchRecordByIdLight } = await import("../server/src/utils/dataRepo.js");
const { cachePosterFromUrl, localArtworkExists, markPosterMissing } = await import("../server/src/utils/posterCache.js");
const { getTmdbPosterUrl } = await import("../server/src/utils/tmdbGateway.js");
const { tautulliPlexItem } = await import("../server/src/utils/tautulliImport.js");
const { handlePoster } = await import("../server/src/routes/metadata.js");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const DEAD = `/media/posters/${"c".repeat(64)}.webp`;

function seedMovieMetadata(tmdbId, cachedPosterUrl) {
  const details = { id: Number(tmdbId), title: `Movie ${tmdbId}`, status: "Released", poster_path: `/p${tmdbId}.jpg`, cached_poster_url: cachedPosterUrl };
  db.prepare(
    `INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details, status, poster_path, cached_poster_url, schema_version, updated_at_ms)
     VALUES (?, ?, 'movie', ?, ?, 'Released', ?, ?, 99, ?)`,
  ).run(`movie_${tmdbId}`, String(tmdbId), details.title, toJson(details), details.poster_path, cachedPosterUrl, Date.now());
}

async function insertMovie(title, fields = {}) {
  await batchInsertWatchRecords([{
    title,
    media_type: "movie",
    watched_at: "2026-11-01T20:00:00.000Z",
    source: "tautulli_import",
    watch_provenance: { event: "history_import", phase: "tautulli", source: "tautulli_import", item_id: "11046" },
    ...fields,
  }], { source: "tautulli_import", prefetch: false });
  const { id } = db.prepare("SELECT id FROM watch_history WHERE title = ?").get(title);
  return getWatchRecordByIdLight(id);
}

function posterRequest(id, format = "", extra = {}) {
  return {
    method: "GET",
    query: { id, ...(format ? { format } : {}), ...extra },
    cookies: {},
    get(name) { return String(name || "").toLowerCase() === "x-api-key" ? AUTH.apiKey : ""; },
  };
}

function capture() {
  const result = { body: null, status: 200, redirect: null };
  return {
    result,
    status(code) { result.status = code; return this; },
    set() { return this; },
    send(body) { result.body = body; return this; },
    redirect(status, location) { result.status = status; result.redirect = location; return this; },
  };
}

test("localArtworkExists only accepts a /media artwork path whose file is on disk", async () => {
  const cached = await cachePosterFromUrl("stale-local:exists", PNG, "test");
  assert.equal(localArtworkExists(cached.url), true);
  assert.equal(localArtworkExists(DEAD), false);
  assert.equal(localArtworkExists("/media/../secrets.db"), false);
  assert.equal(localArtworkExists("https://image.tmdb.org/t/p/w500/x.jpg"), false);
});

test("the TMDB poster lookup skips a metadata-cache path whose file is gone", async () => {
  seedMovieMetadata("9101", DEAD);
  assert.equal(await getTmdbPosterUrl({ mediaType: "movie", tmdbId: "9101" }), "https://image.tmdb.org/t/p/w500/p9101.jpg");
});

test("the TMDB poster lookup records this user's cache row for a shared metadata-cache file", async () => {
  const shared = await cachePosterFromUrl("another-user:movie", PNG, "tmdb");
  db.prepare("DELETE FROM poster_cache WHERE media_key = ?").run("another-user:movie");
  seedMovieMetadata("9102", shared.url);
  assert.equal(await getTmdbPosterUrl({ mediaType: "movie", tmdbId: "9102" }), shared.url);
  const row = db.prepare("SELECT status, storage_path FROM poster_cache WHERE media_key = ?").get("tmdb:movie:9102");
  assert.equal(row?.status, "cached");
  assert.equal(`/media/${row.storage_path}`, shared.url);
});

test("a stored poster whose file is gone is re-resolved past a negative entry, not served", async () => {
  await saveMediaConfig({ tmdb: { apiKey: "test-key" } });
  const replacement = await cachePosterFromUrl("replacement:movie", PNG, "tmdb");
  db.prepare("DELETE FROM poster_cache WHERE media_key = ?").run("replacement:movie");
  seedMovieMetadata("9103", replacement.url);
  const row = await insertMovie("Stale Poster Movie", { tmdb_id: "9103", poster_url: DEAD });
  assert.equal(row.poster_url, DEAD);
  await markPosterMissing(row.media_key, "poster", "No usable poster candidate");

  const json = capture();
  await handlePoster(posterRequest(row.id), json);
  assert.equal(JSON.parse(json.result.body).url, replacement.url);

  // The image error handler's fallback lookup skips the canonical poster and
  // walks the candidates, so it persists the result and this user's cache row.
  const fallback = capture();
  await handlePoster(posterRequest(row.id, "", { fallback: "1" }), fallback);
  assert.equal(JSON.parse(fallback.result.body).url, replacement.url);
  assert.equal((await getWatchRecordByIdLight(row.id)).poster_url, replacement.url);
  const cacheRow = db.prepare("SELECT status, storage_path FROM poster_cache WHERE media_key = ?").get(row.media_key);
  assert.equal(cacheRow?.status, "cached");
  assert.equal(`/media/${cacheRow.storage_path}`, replacement.url);
});

test("a dead stored poster with nothing to resolve answers missing, never the dead URL", async () => {
  await saveMediaConfig({ tmdb: { apiKey: "" } });
  const row = await insertMovie("Dead Poster Only", { poster_url: DEAD });
  const json = capture();
  await handlePoster(posterRequest(row.id), json);
  assert.equal(JSON.parse(json.result.body).url, null);
  const image = capture();
  await handlePoster(posterRequest(row.id, "image"), image);
  assert.equal(image.result.redirect, null);
  assert.equal(image.result.status, 404);
  assert.equal(fs.existsSync(path.join(MEDIA_DIR, DEAD.slice("/media/".length))), false);
});

const plex = { baseUrl: "http://plex.test:32400", token: "token" };
const tautulliMovie = { id: "w1", title: "Rio", media_type: "movie", source: "tautulli_import", watch_provenance: { item_id: "11046" } };

test("a Tautulli row uses the Plex item its provenance names when that item matches", async () => {
  const calls = [];
  const item = await tautulliPlexItem(tautulliMovie, plex, {
    fetchItem: async (_config, key) => { calls.push(key); return { type: "movie", title: "Rio", thumb: "/library/metadata/11046/thumb/1" }; },
  });
  assert.equal(item?.thumb, "/library/metadata/11046/thumb/1");
  assert.deepEqual(calls, ["11046"]);
});

test("a Tautulli item id that names another title is not used", async () => {
  const item = await tautulliPlexItem(tautulliMovie, plex, { fetchItem: async () => ({ type: "movie", title: "The Lion King", thumb: "/wrong" }) });
  assert.equal(item, null);
});

test("a Tautulli episode uses the provenance item only for the same show, season and episode", async () => {
  const episode = { id: "w2", title: "Example Show - S01E02", show_title: "Example Show", media_type: "episode", season: 1, episode: 2, source: "tautulli_import", watch_provenance: { item_id: "201" } };
  const same = { type: "episode", grandparentTitle: "Example Show", parentIndex: 1, index: 2, grandparentThumb: "/show" };
  assert.equal((await tautulliPlexItem(episode, plex, { fetchItem: async () => same }))?.grandparentThumb, "/show");
  assert.equal(await tautulliPlexItem(episode, plex, { fetchItem: async () => ({ ...same, index: 3 }) }), null);
});

test("the Tautulli Plex item lookup needs a Tautulli row, a numeric id and a Plex connection", async () => {
  const fetchItem = async () => { throw new Error("no lookup"); };
  assert.equal(await tautulliPlexItem(tautulliMovie, {}, { fetchItem }), null);
  assert.equal(await tautulliPlexItem({ ...tautulliMovie, source: "plex" }, plex, { fetchItem }), null);
  assert.equal(await tautulliPlexItem({ ...tautulliMovie, watch_provenance: { item_id: "abc" } }, plex, { fetchItem }), null);
});

test("the poster route asks Plex for a Tautulli row with no provider ids", async (t) => {
  await saveMediaConfig({ tmdb: { apiKey: "" }, plex: { ...plex, authMode: "manual" } });
  const row = await insertMovie("Rio", { poster_url: DEAD });
  const png = Buffer.from(PNG.split(",")[1], "base64");
  const requested = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    if (url.pathname === "/library/metadata/11046") {
      return new Response(JSON.stringify({ MediaContainer: { Metadata: [{ ratingKey: "11046", type: "movie", title: "Rio", thumb: "/library/metadata/11046/thumb/7" }] } }), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/library/metadata/11046/thumb/7") return new Response(png, { headers: { "Content-Type": "image/png" } });
    return new Response(JSON.stringify({ MediaContainer: {} }), { status: 404, headers: { "Content-Type": "application/json" } });
  };
  const json = capture();
  await handlePoster(posterRequest(row.id, "", { fallback: "1" }), json);
  const body = JSON.parse(json.result.body);
  assert.equal(body.source, "plex");
  assert.ok(localArtworkExists(body.url));
  assert.ok(requested.includes("/library/metadata/11046"));
  assert.equal((await getWatchRecordByIdLight(row.id)).tmdb_id, null);
});

test("a Tautulli row tries its stored Plex rating key before the Tautulli row id", async () => {
  const row = { ...tautulliMovie, watch_provenance: { item_id: "9001", plex_rating_key: "11046" } };
  const calls = [];
  const item = await tautulliPlexItem(row, plex, {
    fetchItem: async (_config, key) => { calls.push(key); return key === "11046" ? { type: "movie", title: "Rio", thumb: "/rio" } : null; },
  });
  assert.equal(item?.thumb, "/rio");
  assert.deepEqual(calls, ["11046"]);
});

test("a stored Plex rating key that now names another item falls back to the item id, then to nothing", async () => {
  const row = { ...tautulliMovie, watch_provenance: { item_id: "9001", plex_rating_key: "11046" } };
  const calls = [];
  const items = { 11046: { type: "movie", title: "The Lion King", thumb: "/wrong" }, 9001: { type: "movie", title: "Rio", thumb: "/rio" } };
  const item = await tautulliPlexItem(row, plex, { fetchItem: async (_config, key) => { calls.push(key); return items[key] || null; } });
  assert.equal(item?.thumb, "/rio");
  assert.deepEqual(calls, ["11046", "9001"]);
  assert.equal(await tautulliPlexItem(row, plex, { fetchItem: async () => items[11046] }), null);
});

test("an imported Tautulli row keeps its Plex rating key and the poster route reads that item", async (t) => {
  await saveMediaConfig({ tmdb: { apiKey: "" }, plex: { ...plex, authMode: "manual" } });
  const row = await insertMovie("Rio Two", {
    watch_provenance: { event: "history_import", phase: "tautulli", source: "tautulli_import", item_id: "9001", plex_rating_key: "22001" },
  });
  assert.equal(row.watch_provenance.plex_rating_key, "22001");
  assert.equal(row.watch_provenance.item_id, "9001");
  const png = Buffer.from(PNG.split(",")[1], "base64");
  const requested = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    if (url.pathname === "/library/metadata/22001") {
      return new Response(JSON.stringify({ MediaContainer: { Metadata: [{ ratingKey: "22001", type: "movie", title: "Rio Two", thumb: "/library/metadata/22001/thumb/3" }] } }), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/library/metadata/22001/thumb/3") return new Response(png, { headers: { "Content-Type": "image/png" } });
    return new Response(JSON.stringify({ MediaContainer: {} }), { status: 404, headers: { "Content-Type": "application/json" } });
  };
  const json = capture();
  await handlePoster(posterRequest(row.id, "", { fallback: "1" }), json);
  const body = JSON.parse(json.result.body);
  assert.equal(body.source, "plex");
  assert.ok(requested.includes("/library/metadata/22001"));
  assert.equal(requested.includes("/library/metadata/9001"), false);
});
