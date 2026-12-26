import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

makeTempDataDir("plekt-search-auth-");
setTestEnv({ TMDB_API_KEY: "test-key" });

const { db } = await import("../server/src/db.js");
const { signSession, sessionCookieName } = await import("../server/src/utils/auth.js");
const { handleMediaSearch, handleTmdbSearch } = await import("../server/src/routes/metadata.js");

async function request(handler, cookies = {}) {
  const result = {};
  const res = {
    status(code) { result.status = code; return this; },
    set(headers) { result.headers = headers; return this; },
    send(text) { result.body = JSON.parse(text); },
  };
  await handler({ method: "GET", query: { q: "Search Auth Film" }, cookies, get: () => undefined, headers: {} }, res);
  return result;
}

test("TMDB credential rejection preserves local search and is distinct from Plekt sign-in", async (t) => {
  db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, tmdb_id, watched_at, source, sync_action)
    VALUES ('search-movie', 'Search Auth Film', 'search auth film', 'movie', '42', '2026-12-01T12:00:00Z', 'manual', 'watched')`).run();
  const cookies = { [sessionCookieName()]: signSession("admin") };
  let tmdbStatus = 401;
  const fetchMock = t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname === "api.themoviedb.org") {
      return tmdbStatus === 200 ? Response.json({ results: [{ id: 43, media_type: "movie" }] }) : new Response("", { status: tmdbStatus });
    }
    if (url.pathname.endsWith("/login")) return Response.json({ data: { token: "test-token" } });
    return Response.json({ data: [{ tvdb_id: "44", name: "Search Auth Film", type: "series" }] });
  });

  assert.equal((await request(handleMediaSearch)).status, 401);
  assert.equal(fetchMock.mock.callCount(), 0);

  const media = await request(handleMediaSearch, cookies);
  assert.equal(media.status, 200);
  assert.equal(media.headers["Cache-Control"], "no-store");
  assert.equal(media.body.local.movies[0].title, "Search Auth Film");
  assert.equal(media.body.tvdb.shows[0].tvdb_id, "44");
  assert.deepEqual(media.body.discovery.results, []);
  assert.match(media.body.tmdbError, /TMDB rejected/);

  const provider = await request(handleTmdbSearch, cookies);
  assert.equal(provider.status, 400);
  assert.match(provider.body.error, /TMDB rejected/);

  tmdbStatus = 200;
  const recovered = await request(handleMediaSearch, cookies);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.tmdbError, undefined);
  assert.equal(recovered.body.discovery.results[0].id, 43);
});
