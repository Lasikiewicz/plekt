import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { calendarFeedTokenMatches, createCalendarFeedToken, getCalendarFeed, getCalendarFeedSettings, isPublicCalendarOrigin, normalizeCalendarFeedTypes, regenerateCalendarFeedToken, resolveCalendarOrigin, serializeCalendarFeed } from "../server/src/utils/calendarFeed.js";

test("calendar feed tokens are high entropy and compared exactly", () => {
  const token = createCalendarFeedToken();
  assert.ok(token.length >= 40);
  assert.equal(calendarFeedTokenMatches(token, token), true);
  assert.equal(calendarFeedTokenMatches(token, `${token}x`), false);
  assert.equal(calendarFeedTokenMatches(token, ""), false);
});

test("calendar subscribe URLs are hidden for local origins and accepted for public origins", async () => {
  for (const localOrigin of [
    "http://localhost:5056",
    "http://plekt.local",
    "http://192.168.1.20:5056",
    "http://10.0.0.4",
    "http://[fd12::1]",
    "https://203.0.113.20",
  ]) {
    assert.equal(isPublicCalendarOrigin(localOrigin), false, localOrigin);
    assert.equal((await getCalendarFeedSettings(localOrigin)).url, "", localOrigin);
  }
  assert.equal(isPublicCalendarOrigin("https://calendar.example.net"), true);
});

test("calendar origin uses the browser address unless an explicit origin is configured", async () => {
  const origin = resolveCalendarOrigin("", "https://plekt.example.net");
  assert.equal((await getCalendarFeedSettings(origin)).ready, true);
  assert.equal((await getCalendarFeedSettings(resolveCalendarOrigin("", "http://localhost:5056"))).ready, false);
  assert.equal(resolveCalendarOrigin("https://configured.example.net", origin), "https://configured.example.net");
  assert.equal((await getCalendarFeedSettings(resolveCalendarOrigin("http://localhost:5056", origin))).ready, false);
});

test("regenerating the feed token immediately replaces the old subscription URL", async () => {
  const first = await regenerateCalendarFeedToken();
  const firstSettings = await getCalendarFeedSettings("https://plekt.example.net");
  assert.equal(new URL(firstSettings.url).searchParams.get("token"), first);
  assert.deepEqual(firstSettings.types, ["tv", "movies"]);
  const second = await regenerateCalendarFeedToken();
  const secondSettings = await getCalendarFeedSettings("https://plekt.example.net");
  assert.notEqual(second, first);
  assert.equal(new URL(secondSettings.url).searchParams.get("token"), second);
  assert.equal(calendarFeedTokenMatches(second, first), false);
});

test("a valid token returns only upcoming library episode and movie releases", async () => {
  const token = await regenerateCalendarFeedToken(["tv", "movies"]);
  const feed = await getCalendarFeed(token, {
    now: new Date("2026-10-25T12:00:00Z"),
    upcomingMonth: async (month) => ({ episodes: month === "2026-11" ? [
      { airDate: "2026-11-02", showTitle: "Library Show", season: 1, episode: 3, episodeTitle: "Next", tmdbId: "8" },
      { airDate: "2026-10-01", showTitle: "Library Show", season: 1, episode: 2, episodeTitle: "Past", tmdbId: "8" },
    ] : [] }),
    listMovies: async () => [
      { title: "Library Film", tmdb_id: "9", release_date: "2026-11-03" },
      { title: "Released Film", tmdb_id: "10", release_date: "2026-10-01" },
    ],
    cachedMovieDetails: () => null,
  });
  assert.deepEqual(feed.episodes.map((item) => item.episodeTitle), ["Next"]);
  assert.deepEqual(feed.movies.map((item) => item.title), ["Library Film"]);
});

test("calendar feed content follows the types saved when its URL is generated", async () => {
  let monthCalls = 0;
  let movieCalls = 0;
  const upcomingMonth = async (month) => {
    monthCalls += 1;
    return { episodes: month === "2026-11" ? [
      { airDate: "2026-11-02", showTitle: "Library Show", season: 1, episode: 3, tmdbId: "8" },
    ] : [] };
  };
  const listMovies = async () => {
    movieCalls += 1;
    return [{ title: "Library Film", tmdb_id: "9", release_date: "2026-11-03" }];
  };
  const now = new Date("2026-10-25T12:00:00Z");

  const tvToken = await regenerateCalendarFeedToken(["tv"]);
  const tvFeed = await getCalendarFeed(tvToken, { now, upcomingMonth, listMovies });
  assert.equal(tvFeed.episodes.length, 1);
  assert.deepEqual(tvFeed.movies, []);
  assert.equal(movieCalls, 0);
  assert.deepEqual((await getCalendarFeedSettings("https://plekt.example.net")).types, ["tv"]);

  monthCalls = 0;
  const movieToken = await regenerateCalendarFeedToken(["movies"]);
  const movieFeed = await getCalendarFeed(movieToken, { now, upcomingMonth, listMovies });
  assert.deepEqual(movieFeed.episodes, []);
  assert.equal(movieFeed.movies.length, 1);
  assert.equal(monthCalls, 0);
  assert.equal(movieCalls, 1);
  assert.deepEqual((await getCalendarFeedSettings("https://plekt.example.net")).types, ["movies"]);
});

test("calendar feed selection accepts only movies, TV shows, or both", async () => {
  assert.deepEqual(normalizeCalendarFeedTypes(["movies", "tv", "movies", "other"]), ["tv", "movies"]);
  assert.deepEqual(normalizeCalendarFeedTypes([]), []);
  await assert.rejects(() => regenerateCalendarFeedToken([]), /Select movies, TV shows or both/);
});

test("calendar feed serializes upcoming episodes and movies as all-day events", () => {
  const ics = serializeCalendarFeed({
    episodes: [{ airDate: "2026-11-02", showTitle: "A, Show", season: 2, episode: 4, episodeTitle: "Part; One", tmdbId: "9" }],
    movies: [{ date: "2026-11-03", title: "Film\\Name", tmdbId: "10" }],
  }, { now: new Date("2026-10-25T12:00:00Z") });
  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261102/);
  assert.match(ics, /SUMMARY:A\\, Show S02E04 - Part\\; One/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261103/);
  assert.match(ics, /SUMMARY:Film\\\\Name/);
  assert.match(ics, /END:VCALENDAR/);
});

test("calendar feed reads stored cache without blocking on network rebuilds", async () => {
  const token = await regenerateCalendarFeedToken(["tv", "movies"]);
  const now = new Date("2026-10-25T12:00:00Z");
  const feed = await getCalendarFeed(token, {
    now,
    listMovies: async () => [{ title: "Stored Release", tmdb_id: "77", release_date: "2026-11-05" }],
    cachedMovieDetails: () => null,
  });
  assert.ok(Array.isArray(feed.episodes));
  assert.deepEqual(feed.movies.map((m) => m.title), ["Stored Release"]);
  const ics = serializeCalendarFeed(feed, { now });
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261105/);
  assert.match(ics, /\r\nEND:VCALENDAR\r\n$/);
});

test("two emulated calendar apps subscribe, refresh updates, and lose access when token rotates", async (t) => {
  const { handleCalendarFeed } = await import("../server/src/routes/calendarFeed.js");
  const { getActiveDataDir } = await import("../server/src/utils/userContext.js");
  const { getStoredHistoryVersion, insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
  const { db } = await import("../server/src/db.js");

  const future = new Date(Date.now() + 14 * 86400_000);
  const futureDate = future.toISOString().slice(0, 10);
  const futureDateCompact = futureDate.replaceAll("-", "");
  const futureMonth = futureDate.slice(0, 7);

  await insertWatchRecord(mediaToWatchRecord({
    type: "movie", title: "Alpha, Premiere; Film", ids: { tmdb: "99001" }, watched_at: new Date().toISOString(),
  }, "plekt"), { skipInvalidate: true });
  db.prepare(`INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details, updated_at_ms)
    VALUES (?, ?, 'movie', ?, ?, ?)`)
    .run("movie_99001", "99001", "Alpha, Premiere; Film", JSON.stringify({ id: 99001, title: "Alpha, Premiere; Film", release_date: futureDate }), Date.now());

  let cacheBump = 1;
  const writeUpcomingCache = (episodes) => {
    const cacheFile = path.join(getActiveDataDir(), "upcoming-calendar-cache.json");
    fs.writeFileSync(cacheFile, JSON.stringify({
      version: 2,
      updatedAt: Date.now(),
      months: {
        [futureMonth]: {
          historyVersion: getStoredHistoryVersion(),
          builtAt: Date.now(),
          payload: { month: futureMonth, episodes },
        },
      },
    }));
    const stamp = new Date(Date.now() + (cacheBump += 1) * 5000);
    fs.utimesSync(cacheFile, stamp, stamp);
  };

  writeUpcomingCache([
    { airDate: futureDate, showTitle: "Subscribed Show", season: 3, episode: 2, episodeTitle: "Episode; Two", tmdbId: "88001" },
  ]);

  const token = await regenerateCalendarFeedToken(["tv", "movies"]);
  const settings = await getCalendarFeedSettings("https://plekt.lasikie.co.uk");
  assert.equal(settings.ready, true);
  assert.match(settings.url, /^https:\/\/plekt\.lasikie\.co\.uk\/api\/calendar-feed\.ics\?token=/);

  const server = http.createServer(async (nodeReq, nodeRes) => {
    const parsed = new URL(nodeReq.url, "http://127.0.0.1");
    if (parsed.pathname !== "/api/calendar-feed.ics") {
      nodeRes.writeHead(404);
      nodeRes.end("Not found");
      return;
    }
    const req = { method: nodeReq.method, query: Object.fromEntries(parsed.searchParams) };
    const headers = {};
    let statusCode = 200;
    const res = {
      status(code) { statusCode = code; return this; },
      set(name, value) { headers[name] = value; return this; },
      type(value) { headers["Content-Type"] = value; return this; },
      send(body) {
        nodeRes.writeHead(statusCode, headers);
        nodeRes.end(body);
        return this;
      },
    };
    await handleCalendarFeed(req, res);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); db.close(); });

  const { port } = server.address();
  const subscribePath = `${new URL(settings.url).pathname}${new URL(settings.url).search}`;
  const localUrl = `http://127.0.0.1:${port}${subscribePath}`;

  const parseIcsEvents = (ics) => {
    assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("\r\nEND:VCALENDAR\r\n"), "RFC-5545 CRLF envelope");
    return [...ics.matchAll(/BEGIN:VEVENT\r\n([\s\S]*?)END:VEVENT\r\n/g)].map((match) => {
      const props = {};
      for (const line of match[1].trim().split("\r\n")) {
        const idx = line.indexOf(":");
        if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1);
      }
      return props;
    });
  };

  // Two distinct calendar clients subscribe independently to the generated URL.
  const apple = await fetch(localUrl, { headers: { "User-Agent": "CalendarStore/1.0 CFNetwork/1496" } });
  const thunderbird = await fetch(localUrl, { headers: { "User-Agent": "Mozilla/5.0 Thunderbird/128.0 Calendar" } });
  for (const res of [apple, thunderbird]) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /^text\/calendar; charset=utf-8/i);
    assert.match(res.headers.get("cache-control") || "", /no-store/i);
  }
  const appleEvents = parseIcsEvents(await apple.text());
  const tbEvents = parseIcsEvents(await thunderbird.text());
  assert.equal(appleEvents.length, 2);
  // DTSTAMP is when each feed was written, so two downloads can differ by a second.
  const withoutStamp = (events) => events.map(({ DTSTAMP, ...event }) => event);
  assert.ok([...tbEvents, ...appleEvents].every((event) => /^\d{8}T\d{6}Z$/.test(event.DTSTAMP)));
  assert.deepEqual(withoutStamp(tbEvents), withoutStamp(appleEvents));
  assert.ok(appleEvents.some((e) => e["DTSTART;VALUE=DATE"] === futureDateCompact && e.SUMMARY === "Subscribed Show S03E02 - Episode\\; Two"));
  assert.ok(appleEvents.some((e) => e["DTSTART;VALUE=DATE"] === futureDateCompact && e.SUMMARY === "Alpha\\, Premiere\\; Film"));

  // Both clients re-poll after an episode is added and receive the update cleanly.
  writeUpcomingCache([
    { airDate: futureDate, showTitle: "Subscribed Show", season: 3, episode: 2, episodeTitle: "Episode; Two", tmdbId: "88001" },
    { airDate: futureDate, showTitle: "Subscribed Show", season: 3, episode: 3, episodeTitle: "Episode Three", tmdbId: "88001" },
  ]);
  for (const ua of ["CalendarStore/1.0 CFNetwork/1496", "Mozilla/5.0 Thunderbird/128.0 Calendar"]) {
    const refresh = await fetch(localUrl, { headers: { "User-Agent": ua } });
    assert.equal(refresh.status, 200);
    const refreshedEvents = parseIcsEvents(await refresh.text());
    assert.equal(refreshedEvents.length, 3);
    assert.equal(new Set(refreshedEvents.map((e) => e.UID)).size, 3, "every event has a distinct UID");
  }

  // Rotating the token revokes the old URL for both clients and restricts the new URL to movies only.
  const nextToken = await regenerateCalendarFeedToken(["movies"]);
  assert.notEqual(nextToken, token);
  assert.equal((await fetch(localUrl)).status, 404);
  const rotatedRes = await fetch(`http://127.0.0.1:${port}/api/calendar-feed.ics?token=${encodeURIComponent(nextToken)}`);
  assert.equal(rotatedRes.status, 200);
  const rotatedEvents = parseIcsEvents(await rotatedRes.text());
  assert.equal(rotatedEvents.length, 1);
  assert.equal(rotatedEvents[0].SUMMARY, "Alpha\\, Premiere\\; Film");
});
