import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { state, elements } = await import("../public/modules/state.js");
const { openMovieImmersiveModalByTmdbId } = await import("../public/modules/media-detail-movie.js");
const { openShowImmersiveModalByTmdbId, openShowImmersiveModalByTvdbId } = await import("../public/modules/media-detail-show.js");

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
    title: "Deep Link Show", tvdb_id: "94", episodes: [{ id: "watch", title: "Deep Link Show - S02E01", media_type: "episode", season: 2, episode: 1, source: "plex", watched_at: "2026-12-18T11:43:00.000Z",
      playHistory: [
        { id: "watch", watched_at: "2026-12-18T11:43:00.000Z", source: "plex" },
        { id: "unwatch", watched_at: "2025-01-01T12:00:00.000Z", sync_action: "unwatched" },
        { id: "original-watch", watched_at: "2024-10-25T12:42:00.000Z", source: "plex" },
      ],
    }],
  } }));
  await opening;
  assert.match(root.innerHTML, /data-show-watch-total>1 of 4 episodes watched[^<]*<\/span><span[^>]*data-rewatch-slot="header"[^>]*><\/span><\/span>\s*<span data-show-watch-completion>25% complete/);
  assert.match(root.innerHTML, /class="episode-card-menu"[\s\S]*?data-unwatch-id="watch"[\s\S]*?Edit watch date[\s\S]*?<\/details>/);
  assert.match(root.innerHTML, /data-season-accordion="2"[^>]*><span class="rewatch-slot" data-rewatch-slot="season-banner" data-season="2">/);
  assert.match(root.innerHTML, /class="episode-thumb-wrap">[\s\S]*?data-rewatch-slot="episode-banner"[\s\S]*?<details class="episode-card-menu"/);
  assert.match(root.innerHTML, /class="episode-personal-rating"[^>]*>Rate Episode<\/button>/);
  assert.match(root.innerHTML, /source-badge--icon-only[^>]*aria-label="Plex"/);
  assert.deepEqual(
    [...root.innerHTML.matchAll(/class="episode-watch-history-date">(Watched|Rewatched) - /g)].map((match) => match[1]),
    ["Rewatched", "Watched"],
  );
  assert.doesNotMatch(root.innerHTML, /episode-edit-date-btn/);
  assert.doesNotMatch(root.innerHTML, /Checking watch history/);
  imdb.resolve(Response.json({ imdbRating: "8.1" }));
  posters.resolve(Response.json({ seasons: { 2: "/media/saved-season.jpg" } }));
  await tick();
  assert.match(root.innerHTML, /IMDb/);
  assert.match(root.innerHTML, /saved-season\.jpg/);
});

test("a show whose only TVDB id belongs to an episode still opens from the library without provider metadata", async (t) => {
  const root = setup(t);
  const shows = state.showsRaw;
  t.after(() => { state.showsRaw = shows; });
  state.showsRaw = [{
    title: "Local Only Show", tmdb_id: "8112301", episode_count: 1,
    representative_episode: { title: "Local Only Show - S01E01", tvdb_id: "40112301", season: 1, episode: 1 },
  }];
  globalThis.fetch = async (input) => {
    const url = new URL(input, window.location.origin);
    if (url.pathname === "/api/show" && url.searchParams.get("tmdbId") === "8112301") {
      return Response.json({ show: {
        title: "Local Only Show", tmdb_id: "8112301",
        episodes: [{ id: "local-watch", title: "Local Only Show - S01E01", media_type: "episode", season: 1, episode: 1, watched_at: "2026-01-02T03:04:05.000Z" }],
      } });
    }
    return Response.json({}, { status: 404 });
  };
  await openShowImmersiveModalByTmdbId("8112301");
  assert.doesNotMatch(root.innerHTML, /Could not load TV show details/);
  assert.match(root.innerHTML, /Local Only Show/);
  assert.match(root.innerHTML, /local-watch/);
});
