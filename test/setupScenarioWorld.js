// Fake media servers and a fake Trakt account behind globalThis.fetch, plus a clock the scenario moves by hand.
// Used by setupScenarios.test.js. Nothing here knows what Plekt should do: it answers requests, remembers every
// write, and can refuse a date, fail, or stop answering as a dead process would see it.

export const HOUR = 3_600_000;

// Same numbers every run for one seed (mulberry32).
export function seededRandom(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rnd = { next, chance: (p) => next() < p, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
  rnd.shuffle = (list) => { const out = [...list]; for (let i = out.length - 1; i > 0; i -= 1) { const j = rnd.int(i + 1); [out[i], out[j]] = [out[j], out[i]]; } return out; };
  return rnd;
}

// Timers of a second or more wait for advance(). Shorter pauses are skipped: the clock jumps to them after a few turns
// of the event loop. Date.now moves with the clock.
export function installClock() {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  let offset = 0;
  const queue = new Set();
  Date.now = () => real.now() + offset;
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    if (!(ms >= 5)) return real.setTimeout(fn, ms, ...args);
    const timer = { at: Date.now() + ms, run: () => fn(...args), unref() { return timer; }, ref() { return timer; }, hasRef: () => false, [Symbol.toPrimitive]: () => 0 };
    queue.add(timer);
    if (ms < 1000) setImmediate(() => setImmediate(() => setImmediate(() => { if (queue.has(timer)) advance(Math.max(0, timer.at - Date.now())); })));
    return timer;
  };
  globalThis.clearTimeout = (timer) => { if (!queue.delete(timer)) real.clearTimeout(timer); };
  function advance(ms) {
    offset += ms;
    for (const timer of [...queue].sort((a, b) => a.at - b.at)) if (timer.at <= Date.now() && queue.delete(timer)) timer.run();
  }
  return {
    advance,
    clear() { queue.clear(); },
    sleep: (ms) => new Promise((resolve) => real.setTimeout(resolve, ms)),
    restore() { globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout; Date.now = real.now; },
  };
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const lower = (value) => String(value || "").toLowerCase();

// One Emby or Jellyfin server. `titles` are { key, type, title, season, episode, library, ids, show, premiere }.
export function mediaServer({ id, provider, titles, nativeIds, refusesDates = false }) {
  const items = new Map();
  const series = new Map();
  for (const entry of titles) {
    const nativeId = nativeIds(entry.key);
    let seriesId;
    if (entry.show) {
      seriesId = nativeIds(`show:${entry.show.key}`);
      series.set(seriesId, { Id: seriesId, Type: "Series", Name: entry.show.title, ProviderIds: entry.show.ids, library: entry.library });
    }
    items.set(nativeId, { entry, seriesId, played: false, date: "", dateBy: "" });
  }
  const view = (nativeId) => {
    const item = items.get(nativeId);
    if (!item) return series.get(nativeId) ? { ...series.get(nativeId) } : null;
    const { entry } = item;
    return {
      Id: nativeId, Name: entry.type === "movie" ? entry.title : entry.episodeTitle, Type: entry.type === "movie" ? "Movie" : "Episode", MediaType: "Video",
      ProviderIds: entry.ids, PremiereDate: entry.premiere, ProductionYear: Number(entry.premiere.slice(0, 4)), ParentId: entry.library,
      ...(entry.show ? { SeriesId: item.seriesId, SeriesName: entry.show.title, ParentIndexNumber: entry.season, IndexNumber: entry.episode, SeasonId: `${item.seriesId}-s${entry.season}` } : {}),
      UserData: { Played: item.played, PlayCount: item.played && !item.appMarked ? 1 : 0, PlaybackPositionTicks: 0, ...(item.date ? { LastPlayedDate: item.date } : {}) },
    };
  };
  const list = (query) => {
    const get = (name) => query.get(name) ?? query.get(name[0].toLowerCase() + name.slice(1)) ?? "";
    let rows = [...items].map(([nativeId, item]) => ({ nativeId, item }));
    const ids = get("Ids").split(",").filter(Boolean);
    if (ids.length) return ids.map(view).filter(Boolean);
    const parent = get("ParentId");
    if (parent) rows = rows.filter(({ item }) => item.entry.library === parent || item.seriesId === parent || `${item.seriesId}-s${item.entry.season}` === parent);
    const types = lower(get("IncludeItemTypes"));
    if (types === "series") return [...series.values()].filter((show) => !parent || show.library === parent).map(({ library, ...show }) => show);
    if (types) rows = rows.filter(({ item }) => types.includes(item.entry.type));
    const filters = lower(get("Filters"));
    if (/isplayed/.test(filters) || lower(get("IsPlayed")) === "true") rows = rows.filter(({ item }) => item.played);
    if (/isunplayed/.test(filters) || lower(get("IsPlayed")) === "false") rows = rows.filter(({ item }) => !item.played);
    if (/isresumable/.test(filters)) rows = [];
    const wanted = lower(get("AnyProviderIdEquals")).split(",").filter(Boolean);
    if (wanted.length) rows = rows.filter(({ item }) => Object.entries(item.entry.ids).some(([key, value]) => wanted.includes(`${lower(key)}.${lower(value)}`)));
    const term = lower(get("SearchTerm"));
    if (term) rows = rows.filter(({ item }) => lower(item.entry.title).includes(term));
    return rows.map(({ nativeId }) => view(nativeId));
  };
  const server = {
    id, provider, items, refusesDates, failing: false, requests: 0,
    host: `${id}.example`,
    byKey: (key) => [...items].find(([, item]) => item.entry.key === key)?.[1] || null,
    watch(key, date, { appMarked = false } = {}) { const item = server.byKey(key); if (item) Object.assign(item, { played: true, date, dateBy: "person", appMarked }); },
    unwatch(key) { const item = server.byKey(key); if (item) Object.assign(item, { played: false, date: "", dateBy: "" }); },
    answer(url, options, world) {
      const method = options.method || "GET";
      const path = url.pathname;
      if (server.failing) return json({}, 503);
      const played = /\/(?:User)?PlayedItems\/([^/]+)$/.exec(path);
      if (played && method !== "GET") {
        const item = items.get(played[1]);
        if (!item) return json({}, 404);
        const date = url.searchParams.get("DatePlayed") || url.searchParams.get("datePlayed") || "";
        const watched = method === "POST";
        if (watched && date && server.refusesDates) return json({}, 400);
        world.wrote({ target: id, kind: "server", watched, title: item.entry, date });
        Object.assign(item, { appMarked: false }, watched ? { played: true, date: date || new Date(Date.now()).toISOString(), dateBy: date ? "plekt" : "server" } : { played: false, date: "", dateBy: "" });
        return json({ Played: watched });
      }
      if (/\/UserData$/.test(path) && method === "POST") { world.unknown.add(`${method} ${path}`); return json({}); }
      if (/\/Ancestors$/.test(path)) { const item = view(path.split("/").at(-2)); return json(item ? [{ Id: item.ParentId || item.library, Type: "CollectionFolder", Name: item.ParentId || item.library }] : []); }
      if (/\/(?:Views|UserViews|VirtualFolders|MediaFolders|SelectableMediaFolders)$/i.test(path)) {
        const libs = [["films", "movies"], ["shows", "tvshows"], ["other", "movies"]].map(([lib, kind]) => ({ Id: lib, ItemId: lib, Guid: lib, Name: lib, CollectionType: kind, Type: "CollectionFolder" }));
        return json(/VirtualFolders|SelectableMediaFolders/i.test(path) ? libs : { Items: libs, TotalRecordCount: libs.length });
      }
      if (/\/Sessions$/.test(path)) return json([]);
      if (/\/System\/Info/.test(path)) return json({ Id: `srv-${id}`, ServerName: "Home", Version: "10.10.0" });
      if (/\/(?:Resume|NextUp|Latest)$/.test(path)) return json({ Items: [], TotalRecordCount: 0 });
      if (/\/Items$/.test(path)) {
        const rows = list(url.searchParams);
        const start = Number(url.searchParams.get("StartIndex") || url.searchParams.get("startIndex") || 0);
        const limit = Number(url.searchParams.get("Limit") || url.searchParams.get("limit") || 0) || rows.length;
        return json({ Items: rows.slice(start, start + limit), TotalRecordCount: rows.length, StartIndex: start });
      }
      const one = /\/Items\/([^/]+)$/.exec(path);
      if (one) { const item = view(one[1]); return item ? json(item) : json({}, 404); }
      world.unknown.add(`${method} ${path}`);
      return json({}, 404);
    },
  };
  return server;
}

// A Trakt account. Plays are { title, ids, showIds, watchedAt }; ids as Trakt spells them.
export function traktAccount({ user = "account-a" } = {}) {
  const plays = [];
  let nextId = 1;
  const entry = (play) => play.title.type === "movie"
    ? { id: play.id, watched_at: play.watchedAt, action: "watch", type: "movie", movie: { title: play.title.title, year: 2010, ids: play.ids } }
    : { id: play.id, watched_at: play.watchedAt, action: "watch", type: "episode", episode: { season: play.title.season, number: play.title.episode, title: play.title.episodeTitle, ids: play.ids }, show: { title: play.title.show.title, year: 2010, ids: play.showIds } };
  const page = (rows, url) => {
    const limit = Number(url.searchParams.get("limit") || 250);
    const at = Number(url.searchParams.get("page") || 1);
    return json(rows.slice((at - 1) * limit, at * limit), 200, { "x-pagination-page": String(at), "x-pagination-page-count": String(Math.max(1, Math.ceil(rows.length / limit))), "x-pagination-limit": String(limit), "x-pagination-item-count": String(rows.length) });
  };
  const account = {
    id: "trakt", user, plays, failing: false, slow: false,
    add(title, watchedAt, { ids, showIds } = {}) {
      const native = (raw) => Object.fromEntries(Object.entries(raw || {}).map(([key, value]) => [key.toLowerCase(), key === "Imdb" ? value : Number(value)]));
      plays.push({ id: nextId, title, watchedAt, ids: ids || { trakt: 1000 + nextId, ...native(title.ids) }, showIds: showIds || { trakt: 5000 + Number(title.show?.ids.Tvdb || 0), ...native(title.show?.ids) } });
      nextId += 1;
    },
    has: (key) => plays.some((play) => play.title.key === key),
    answer(url, options, world) {
      const method = options.method || "GET";
      const path = url.pathname;
      if (account.failing) return json({ error: "down" }, 503);
      if (path === "/users/settings") return json({ user: { username: "me", ids: { slug: account.user } } });
      if (path === "/sync/last_activities") {
        const last = plays.map((play) => play.watchedAt).sort().at(-1) || "2015-01-01T00:00:00.000Z";
        return json({ all: `${last}#${plays.length}`, movies: { watched_at: last }, episodes: { watched_at: last }, shows: {}, seasons: {} });
      }
      const of = (type) => plays.filter((play) => (type === "movies") === (play.title.type === "movie")).map(entry);
      if (path === "/sync/watched/movies") {
        return page(of("movies").map((play) => ({ plays: 1, last_watched_at: play.watched_at, last_updated_at: play.watched_at, movie: play.movie })), url);
      }
      if (path === "/sync/watched/shows") {
        const shows = new Map();
        for (const play of of("shows")) {
          const show = shows.get(play.show.title) || { plays: 0, last_watched_at: play.watched_at, last_updated_at: play.watched_at, show: play.show, seasons: new Map() };
          show.plays += 1;
          const season = show.seasons.get(play.episode.season) || [];
          season.push({ number: play.episode.number, plays: 1, last_watched_at: play.watched_at });
          show.seasons.set(play.episode.season, season);
          shows.set(play.show.title, show);
        }
        return page([...shows.values()].map((show) => ({ ...show, seasons: [...show.seasons].map(([number, episodes]) => ({ number, episodes })) })), url);
      }
      if (/^\/sync\/history\/(movies|episodes|shows)/.test(path) && method === "GET") return page(of(path.split("/")[3] === "movies" ? "movies" : "episodes"), url);
      if (path === "/sync/history" && method === "GET") return page(plays.map(entry), url);
      if (path === "/sync/history" && method === "POST") {
        const body = JSON.parse(options.body || "{}");
        let movies = 0;
        let episodes = 0;
        const add = (title, watchedAt) => {
          world.wrote({ target: "trakt", kind: "tracker", watched: true, title, date: watchedAt || "" });
          account.add(title, watchedAt || new Date(Date.now()).toISOString());
        };
        const missing = { movies: [], shows: [], seasons: [], episodes: [] };
        for (const movie of body.movies || []) {
          const title = world.byIds("movie", movie.ids);
          if (title) { add(title, movie.watched_at); movies += 1; } else missing.movies.push(movie);
        }
        for (const raw of body.episodes || []) {
          const title = world.byIds("episode", raw.ids);
          if (title) { add(title, raw.watched_at); episodes += 1; } else missing.episodes.push(raw);
        }
        for (const show of body.shows || []) for (const season of show.seasons || []) for (const episode of season.episodes || []) {
          const title = world.byIds("episode", show.ids, season.number, episode.number);
          if (title) { add(title, episode.watched_at); episodes += 1; } else missing.shows.push(show);
        }
        return json({ added: { movies, episodes }, existing: { movies: 0, episodes: 0 }, not_found: missing }, 201);
      }
      if (path === "/sync/history/remove") {
        world.wrote({ target: "trakt", kind: "tracker", watched: false, title: null, date: "" });
        return json({ deleted: { movies: 0, episodes: 0 }, not_found: { movies: [], shows: [], seasons: [], episodes: [], ids: [] } });
      }
      if (/\/hidden\/|\/ratings|\/watchlist|\/lists|\/playback/.test(path)) return page([], url);
      const lookup = /^\/search\/(\w+)\/(\w+)$/.exec(path);
      if (lookup) {
        const type = url.searchParams.get("type") || "";
        const title = world.titles.find((entry) => [entry.ids, entry.show?.ids || {}].some((ids) => Object.entries(ids).some(([key, value]) => lower(key) === lookup[1] && String(value) === lookup[2])));
        if (!title) return json([]);
        return json([title.type === "movie" ? { type: "movie", movie: { title: title.title, ids: { trakt: 1, tmdb: Number(title.ids.Tmdb) } } }
          : { type: type || "show", show: { title: title.show.title, ids: { trakt: 5000 + Number(title.show.ids.Tvdb), tvdb: Number(title.show.ids.Tvdb) } } }]);
      }
      world.unknown.add(`trakt ${method} ${path}`);
      return json([], 200);
    },
  };
  return account;
}

export function createWorld({ titles }) {
  const realFetch = globalThis.fetch;
  const world = {
    titles, servers: [], trakt: null, writes: [], unknown: new Set(), dead: false, onWrite: null, held: null,
    byIds(type, ids = {}, season = null, episode = null) {
      const hit = (own = {}) => Object.entries(own).some(([key, value]) => ids[lower(key)] != null && String(ids[lower(key)]) === String(value));
      return titles.find((title) => title.type === type && (season == null ? hit(title.ids) : hit(title.show?.ids) && title.season === Number(season) && title.episode === Number(episode)));
    },
    wrote(write) { world.writes.push(write); world.onWrite?.(write); },
    server: (id) => world.servers.find((server) => server.id === id),
    restore() { globalThis.fetch = realFetch; },
  };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url || String(input));
    if (world.dead) throw new Error("this process has stopped");
    if (url.hostname === "api.trakt.tv" && world.trakt) {
      if (world.held) await world.held;
      return world.trakt.answer(url, options, world);
    }
    const server = world.servers.find((entry) => entry.host === url.hostname || entry.alias === url.hostname);
    if (server) { server.requests += 1; const answer = server.answer(url, options, world); await world.afterServer?.(server, url, options); if (world.dead) throw new Error("this process has stopped"); return answer; }
    // Episode data is not part of this test; an empty answer avoids the client's retries.
    if (url.hostname === "api4.thetvdb.com") return json({ data: url.pathname.endsWith("/login") ? { token: "t" } : { episodes: [] }, links: { next: null } });
    world.unknown.add(url.hostname);
    return json({}, 404);
  };
  return world;
}
