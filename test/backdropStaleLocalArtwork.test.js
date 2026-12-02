import assert from "node:assert/strict";
import test from "node:test";
import { makeTempDataDir } from "./helpers.js";

// Backdrop and logo files are shared, but only some user's poster_cache row keeps
// them from the orphan sweep. The install-wide TMDB details cache kept naming a
// swept file, so the Dashboard requested /media/backdrops/<hash>.webp and got 404s.
makeTempDataDir("plekt-backdrop-stale-local-");

const { db, toJson, parseJson } = await import("../server/src/db.js");
const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
const { cacheBackdropFromUrl, localArtworkExists } = await import("../server/src/utils/posterCache.js");
const { getTmdbDetails, queueTmdbMetadataWarmup } = await import("../server/src/utils/tmdbGateway.js");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const DEAD_BACKDROP = `/media/backdrops/${"d".repeat(64)}.webp`;

function seedMovie(tmdbId, fields = {}) {
  const details = { id: Number(tmdbId), title: `Movie ${tmdbId}`, status: "Released", poster_path: `/p${tmdbId}.jpg`, images: { logos: [{ file_path: "/l.png" }] }, ...fields };
  db.prepare(
    `INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details, status, poster_path, cached_backdrop_url, schema_version, updated_at_ms)
     VALUES (?, ?, 'movie', ?, ?, 'Released', ?, ?, 99, ?)`,
  ).run(`movie_${tmdbId}`, String(tmdbId), details.title, toJson(details), details.poster_path, details.cached_backdrop_url || null, Date.now());
}

function storedDetails(tmdbId) {
  return parseJson(db.prepare("SELECT details FROM tmdb_metadata_cache WHERE id = ?").get(`movie_${tmdbId}`).details);
}

// Answers TMDB and its image host; counts the details requests.
function mockTmdb(t, tmdbId) {
  const png = Buffer.from(PNG.split(",")[1], "base64");
  const calls = { details: 0 };
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "api.themoviedb.org") {
      calls.details += 1;
      return new Response(JSON.stringify({
        id: Number(tmdbId), title: `Movie ${tmdbId}`, status: "Released", poster_path: `/p${tmdbId}.jpg`, backdrop_path: `/b${tmdbId}.jpg`,
        images: { logos: [{ file_path: "/l.png" }], backdrops: [], posters: [] },
      }), { headers: { "Content-Type": "application/json" } });
    }
    if (url.hostname === "image.tmdb.org") return new Response(png, { headers: { "Content-Type": "image/png" } });
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  };
  return calls;
}

test("a cached backdrop whose file is gone is dropped and downloaded again by a full read", async (t) => {
  await saveMediaConfig({ tmdb: { apiKey: "test-key" } });
  seedMovie("9201", { backdrop_path: "/b9201.jpg", cached_backdrop_url: DEAD_BACKDROP });
  const calls = mockTmdb(t, "9201");

  const details = await getTmdbDetails({ mediaType: "movie", tmdbId: "9201" });
  assert.equal(calls.details, 1, "the dead path makes the cache hit unusable");
  assert.notEqual(details.cached_backdrop_url, DEAD_BACKDROP);
  assert.ok(localArtworkExists(details.cached_backdrop_url));
  assert.equal(storedDetails("9201").cached_backdrop_url, details.cached_backdrop_url);

  await getTmdbDetails({ mediaType: "movie", tmdbId: "9201" });
  assert.equal(calls.details, 1, "the restored record is served from the cache");
});

test("a light read drops a dead backdrop without refetching and queues the full refetch", async (t) => {
  await saveMediaConfig({ tmdb: { apiKey: "test-key" } });
  seedMovie("9202", { backdrop_path: "/b9202.jpg", cached_backdrop_url: DEAD_BACKDROP });
  const calls = mockTmdb(t, "9202");

  const details = await getTmdbDetails({ mediaType: "movie", tmdbId: "9202", light: true });
  assert.equal(calls.details, 0);
  assert.equal(details.cached_backdrop_url, undefined);
  assert.equal(details.backdrop_path, "/b9202.jpg");
  // Already queued by the light read, so it is not queued a second time.
  assert.equal(queueTmdbMetadataWarmup([{ mediaType: "movie", tmdbId: "9202" }]).queued, 0);
});

test("a live shared backdrop is served from the cache and recorded for this user", async (t) => {
  await saveMediaConfig({ tmdb: { apiKey: "test-key" } });
  const shared = await cacheBackdropFromUrl("another-user:movie", PNG, "tmdb");
  db.prepare("DELETE FROM poster_cache WHERE media_key = ?").run("another-user:movie");
  seedMovie("9203", { backdrop_path: "/b9203.jpg", cached_backdrop_url: shared.url });
  const calls = mockTmdb(t, "9203");

  const details = await getTmdbDetails({ mediaType: "movie", tmdbId: "9203" });
  assert.equal(calls.details, 0);
  assert.equal(details.cached_backdrop_url, shared.url);
  const row = db.prepare("SELECT status, storage_path FROM poster_cache WHERE media_key = ? AND variant = 'backdrop'").get("tmdb:movie:9203");
  assert.equal(row?.status, "cached");
  assert.equal(`/media/${row.storage_path}`, shared.url);
});

test("an item TMDB has no backdrop for is served from the cache on every read", async (t) => {
  await saveMediaConfig({ tmdb: { apiKey: "test-key" } });
  seedMovie("9204", { backdrop_path: null, cached_backdrop_url: null });
  const calls = mockTmdb(t, "9204");
  await getTmdbDetails({ mediaType: "movie", tmdbId: "9204" });
  await getTmdbDetails({ mediaType: "movie", tmdbId: "9204", light: true });
  await getTmdbDetails({ mediaType: "movie", tmdbId: "9204" });
  assert.equal(calls.details, 0);
  assert.equal(queueTmdbMetadataWarmup([{ mediaType: "movie", tmdbId: "9204" }]).queued, 0);
});

test("the metadata warm-up skips a cached record only while its backdrop file exists", async () => {
  const live = await cacheBackdropFromUrl("warmup:live", PNG, "tmdb");
  seedMovie("9205", { backdrop_path: "/b9205.jpg", cached_backdrop_url: live.url });
  seedMovie("9206", { backdrop_path: "/b9206.jpg", cached_backdrop_url: DEAD_BACKDROP });
  assert.equal(queueTmdbMetadataWarmup([{ mediaType: "movie", tmdbId: "9205" }]).queued, 0);
  assert.equal(queueTmdbMetadataWarmup([{ mediaType: "movie", tmdbId: "9206" }]).queued, 1);
});
