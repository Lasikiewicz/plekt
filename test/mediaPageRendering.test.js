import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { state, elements } = await import("../public/modules/state.js");
const { openMovieImmersiveModalByTmdbId } = await import("../public/modules/media-detail-movie.js");
const { openShowImmersiveModalByTvdbId } = await import("../public/modules/media-detail-show.js");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(t) {
  const originalFetch = globalThis.fetch;
  const root = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  document.getElementById = () => null;
  document.querySelector = () => null;
  window.location.pathname = "/explorer";
  elements.explorerPanel = root;
  state.mediaDetailInline = true;
  state.activeShowModalSeason = null;
  state.activeShowRenderContext = null;
  state.savedConfig = { tmdb: { configured: true }, omdb: { configured: true } };
  t.after(() => { globalThis.fetch = originalFetch; });
  return root;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("movie card paints pending history and an old authoritative watch appears before provider metadata", async (t) => {
  const root = setup(t);
  const local = deferred();
  const provider = deferred();
  state.searchResults = [{ mediaType: "movie", id: "57", title: "Card Movie", overview: "Card synopsis" }];
  const requests = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input, window.location.origin);
    requests.push(url.pathname);
    if (url.pathname === "/api/media-detail-core") return url.searchParams.has("provider") ? provider.promise : local.promise;
    return Response.json({}, { status: 404 });
  };

  const opening = openMovieImmersiveModalByTmdbId("57");
  assert.match(root.innerHTML, /Card synopsis/);
  assert.match(root.innerHTML, /Checking watch history/);
  assert.doesNotMatch(root.innerHTML, /Unwatched \(local archive\)|data-movie-mark-watched/);
  const movie = { media_type: "movie", id: "watched-long-ago", title: "Card Movie", tmdb_id: "57", watched_at: "2010-01-08T01:00:00.000Z" };
  local.resolve(Response.json({ details: null, movie, watchPending: false }));
  await tick();
  assert.match(root.innerHTML, /Watched on/);
  assert.equal(state.activeMovieModalId, movie.id);
  provider.resolve(Response.json({ details: null, movie, watchPending: false }));
  await opening;
  assert.equal(requests.filter((pathname) => pathname === "/api/media-detail-core").length, 2);
  assert.ok(!requests.includes("/api/movies"));
});

test("direct show fetches its linked season and applies watch history before delayed IMDb and saved posters", async (t) => {
  const root = setup(t);
  const local = deferred();
  const metadata = deferred();
  const imdb = deferred();
  const posters = deferred();
  state.activeShowModalSeason = 2;
  const seasonRequests = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input, window.location.origin);
    if (url.pathname === "/api/show") return local.promise;
    if (url.pathname === "/api/media-detail-core") return metadata.promise;
    if (url.pathname === "/api/omdb-rating") return imdb.promise;
    if (url.pathname === "/api/season-posters") return posters.promise;
    if (url.pathname === "/api/tmdb-season") {
      seasonRequests.push(url.searchParams.get("seasonNumber"));
      return Response.json({ episodes: [] });
    }
    return Response.json({}, { status: 404 });
  };
  const opening = openShowImmersiveModalByTvdbId("94");
  metadata.resolve(Response.json({ details: {
    name: "Deep Link Show", overview: "Provider synopsis", external_ids: { tvdb_id: "94", imdb_id: "tt94" },
    seasons: [{ season_number: 0, episode_count: 1 }, { season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 2 }],
  } }));
  await tick();
  assert.match(root.innerHTML, /Provider synopsis/);
  assert.match(root.innerHTML, /Checking watch history/);
  assert.deepEqual(seasonRequests, ["2"]);
  local.resolve(Response.json({ show: {
    title: "Deep Link Show", tvdb_id: "94", episodes: [{ id: "watch", title: "Deep Link Show - S02E01", media_type: "episode", season: 2, episode: 1, watched_at: "2011-01-01T00:00:00.000Z" }],
  } }));
  await opening;
  assert.match(root.innerHTML, /1 of 4 episodes watched/);
  assert.doesNotMatch(root.innerHTML, /Checking watch history/);
  imdb.resolve(Response.json({ imdbRating: "8.1" }));
  posters.resolve(Response.json({ seasons: { 2: "/media/saved-season.jpg" } }));
  await tick();
  assert.match(root.innerHTML, /IMDb/);
  assert.match(root.innerHTML, /saved-season\.jpg/);
});
