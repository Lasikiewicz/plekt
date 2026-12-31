import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { tvShowBaseHrefFromEpisode, tvShowHrefFromEpisode, sourceClass } = await import("../public/modules/utils.js");
const { mediaCardHref } = await import("../public/modules/media-card.js");
const { renderDashboardHistoryPageCard, renderDashboardUpNextCard } = await import("../public/modules/dashboard.js");
const { tmdbLookupIdsFromShow } = await import("../public/modules/explorer.js");

const episodeWithLeafIds = {
  id: "up-next-episode",
  media_type: "episode",
  title: "The War Between the Land and the Sea - S01E05",
  show_title: "The War Between the Land and the Sea",
  tmdb_id: "6278773",
  tvdb_id: "10652667",
  imdb_id: "tt38807772",
  season: 1,
  episode: 5,
  queue_kind: "next_up",
  source: "emby",
};

test("episode links never promote leaf provider ids into a TV show route", () => {
  const expected = "/tvshow/the-war-between-the-land-and-the-sea/season/1/episode/5";
  assert.equal(tvShowHrefFromEpisode(episodeWithLeafIds), expected);
  assert.equal(mediaCardHref(episodeWithLeafIds), expected);

  const html = renderDashboardHistoryPageCard(episodeWithLeafIds, { upNext: true });
  assert.match(html, /data-media-card-href="\/tvshow\/the-war-between-the-land-and-the-sea#season1ep5"/);
  assert.doesNotMatch(html, /\/season\/1\/episode\/5/);
  assert.doesNotMatch(html, /tvshow\/(?:tmdb\/6278773|tvdb\/10652667)/);
  assert.doesNotMatch(html, /data-prefetch-tmdb="6278773"/);
});

test("Up Next cards render icon-only App Used / Apps Used from item sources instead of Watch now", () => {
  const singleHtml = renderDashboardHistoryPageCard(episodeWithLeafIds, { upNext: true });
  assert.doesNotMatch(singleHtml, /Watch now/);
  assert.doesNotMatch(singleHtml, /up-next-app-links/);
  assert.match(singleHtml, /<div class="history-card-footer">[\s\S]*?<span class="meta-label">App Used:<\/span>[\s\S]*?<span class="history-card-apps">[\s\S]*?source-badge--icon-only[\s\S]*?source-emby[\s\S]*?title="Emby"[\s\S]*?aria-label="Emby"/);
  assert.doesNotMatch(singleHtml, />Emby<\/span>/);

  const plektClass = sourceClass("manual");
  const localOnlyHtml = renderDashboardUpNextCard({
    ...episodeWithLeafIds,
    source: undefined,
    sources: ["local"],
  });
  assert.doesNotMatch(localOnlyHtml, /Watch now/);
  assert.match(localOnlyHtml, new RegExp(`<span class="meta-label">App Used:</span>[\\s\\S]*?source-badge--icon-only[\\s\\S]*?${plektClass}[\\s\\S]*?title="Plekt"`));
  assert.doesNotMatch(localOnlyHtml, />Plekt<\/span>/);
  assert.doesNotMatch(localOnlyHtml, />Plex<\/span>/);

  const mixedLocalHtml = renderDashboardUpNextCard({
    ...episodeWithLeafIds,
    source: undefined,
    sources: ["emby", "local"],
  });
  assert.match(mixedLocalHtml, /<span class="meta-label">App Used:<\/span>[\s\S]*?source-badge--icon-only[\s\S]*?source-emby[\s\S]*?title="Emby"/);
  assert.doesNotMatch(mixedLocalHtml, />Emby<\/span>/);
  assert.doesNotMatch(mixedLocalHtml, new RegExp(plektClass));

  const multiHtml = renderDashboardUpNextCard({
    ...episodeWithLeafIds,
    source: undefined,
    sources: ["emby", "jellyfin"],
  });
  assert.match(multiHtml, /<span class="meta-label">Apps Used:<\/span>[\s\S]*?source-emby[\s\S]*?title="Emby"[\s\S]*?source-jellyfin[\s\S]*?title="Jellyfin"/);
  assert.doesNotMatch(multiHtml, />Emby<\/span>/);
  assert.doesNotMatch(multiHtml, />Jellyfin<\/span>/);

  const noneHtml = renderDashboardUpNextCard({
    ...episodeWithLeafIds,
    source: undefined,
    sources: [],
  });
  assert.match(noneHtml, /<span class="meta-label">App Used:<\/span>\s*<span class="history-card-apps">None<\/span>/);
});

test("episode links prefer explicit series identities", () => {
  assert.equal(
    tvShowHrefFromEpisode({ ...episodeWithLeafIds, show_tmdb_id: "259886" }),
    "/tvshow/tmdb/259886-the-war-between-the-land-and-the-sea/season/1/episode/5",
  );
  assert.equal(
    tvShowHrefFromEpisode({
      ...episodeWithLeafIds,
      show_tmdb_id: "259886",
      show_tvdb_id: "444613",
    }),
    "/tvshow/tvdb/444613-the-war-between-the-land-and-the-sea/season/1/episode/5",
  );
  assert.equal(
    tvShowBaseHrefFromEpisode({ ...episodeWithLeafIds, show_tvdb_id: "444613" }),
    "/tvshow/tvdb/444613-the-war-between-the-land-and-the-sea",
  );
});

test("episode links recover the show title when payloads omit show_title", () => {
  assert.equal(
    mediaCardHref({ ...episodeWithLeafIds, show_title: undefined }),
    "/tvshow/the-war-between-the-land-and-the-sea/season/1/episode/5",
  );
});

test("TV metadata lookup can resolve a title from a representative episode TVDB id", () => {
  const ids = tmdbLookupIdsFromShow({
    title: "Scrubs",
    imdb_id: "tt0696547",
    representative_episode: {
      media_type: "episode",
      season: 1,
      episode: 3,
      tvdb_id: "184604",
    },
  });

  assert.equal(ids.imdbId, "tt0696547");
  assert.equal(ids.tvdbId, "184604");
  assert.equal(
    tmdbLookupIdsFromShow({
      title: "Scrubs",
      tvdb_id: "76156",
      representative_episode: { tvdb_id: "184604" },
    }).tvdbId,
    "76156",
  );
});

test("Library show cards carry no Season/Ep label; dashboard episode cards keep it", () => {
  const history = { ...episodeWithLeafIds, id: "watch-1", queue_kind: undefined, watched_at: "2026-09-01T20:00:00Z" };
  const libraryHtml = renderDashboardHistoryPageCard(history, { explorer: true, explorerSummary: "" });
  assert.doesNotMatch(libraryHtml, /Season\/Ep/);
  assert.doesNotMatch(libraryHtml, />\s*S01E05\s*</);
  assert.match(libraryHtml, />Emby<\/span>/);
  assert.doesNotMatch(libraryHtml, /source-badge--icon-only/);

  const dashboardHistoryHtml = renderDashboardHistoryPageCard(history);
  assert.match(dashboardHistoryHtml, /Season\/Ep:[\s\S]*S01E05/);
  assert.match(dashboardHistoryHtml, /source-badge--icon-only[\s\S]*?title="Emby"/);
  assert.doesNotMatch(dashboardHistoryHtml, />Emby<\/span>/);
  assert.match(renderDashboardHistoryPageCard(episodeWithLeafIds, { upNext: true }), /Season\/Ep:[\s\S]*S01E05/);
});

test("resume cards align a red Clear action with the watch percentage", () => {
  const html = renderDashboardHistoryPageCard({
    ...episodeWithLeafIds,
    queue_kind: "resume",
    position_ms: 120_000,
    duration_ms: 600_000,
  }, { upNext: true });

  assert.match(html, /<div class="up-next-progress-row">[\s\S]*<span class="part-watched-progress-text">20% watched<\/span>[\s\S]*data-up-next-clear="[^"]+">Clear<\/button>/);
  assert.doesNotMatch(html, /data-up-next-clear="[^"]+">&times;<\/button>/);
});
