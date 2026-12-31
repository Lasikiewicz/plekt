import test from "node:test";
import assert from "node:assert/strict";

import {
  appendRestInChunks,
  escapeHtml,
  escapeAttribute,
  formatDuration,
  formatPlaybackClock,
  computeProgress,
  normalizePlatformSource,
  platformSourceValues,
  platformIconUrl,
  platformIconMarkup,
  serviceIconMarkup,
  sourceBadgeHtml,
  platformName,
  showName,
  episodeCode,
  seasonLabel,
  formatSeasonTitle,
} from "../public/modules/utils.js";

test("frontend escaping utilities encode markup and attribute delimiters", () => {
  assert.equal(escapeHtml(`<a title="Tom & Jerry's">`), "&lt;a title=&quot;Tom &amp; Jerry&#39;s&quot;&gt;");
  assert.equal(escapeAttribute("value` onclick='x'"), "value&#96; onclick=&#39;x&#39;");
});

test("service icons cover OMDb via the IMDb artwork", () => {
  assert.match(serviceIconMarkup("omdb"), /\/icons\/imdb\.svg/);
  assert.match(serviceIconMarkup("tmdb"), /\/icons\/tmdb\.svg/);
  assert.equal(serviceIconMarkup("unknown-service"), "");
});

test("frontend playback formatting clamps progress and renders clocks", () => {
  assert.equal(computeProgress(45_000, 60_000), 75);
  assert.equal(computeProgress(90_000, 60_000), 100);
  assert.equal(computeProgress(-1_000, 60_000), 0);
  assert.equal(formatDuration(3_661_000), "01:01:01");
  assert.equal(formatPlaybackClock(65_000, 3_600_000), "00:01:05 / 01:00:00");
});

test("frontend platform and title helpers normalize user-facing labels", () => {
  assert.equal(normalizePlatformSource("Emby webhook"), "emby");
  assert.equal(normalizePlatformSource("Jellyfin_scheduler"), "jellyfin");
  assert.equal(normalizePlatformSource("silo"), "silo");
  const plektSource = normalizePlatformSource("manual");
  assert.equal(normalizePlatformSource("force_sync"), "plembfin");
  assert.equal(normalizePlatformSource("plembfin"), "plembfin");
  assert.equal(normalizePlatformSource("local"), plektSource);
  assert.equal(normalizePlatformSource("unknown"), "other");
  assert.equal(platformName("plektvr"), "PlektVR");
  assert.equal(normalizePlatformSource("plex_personal_media"), "plex");
  assert.equal(normalizePlatformSource(""), "plex");
  assert.equal(normalizePlatformSource("trakt_import"), "trakt");
  assert.equal(normalizePlatformSource("simkl"), "simkl");
  assert.equal(normalizePlatformSource("tautulli_import"), "tautulli");
  assert.equal(normalizePlatformSource("history_import"), "other");
  assert.deepEqual(
    platformSourceValues({ sources: ["local"] }),
    [plektSource],
  );
  assert.deepEqual(
    platformSourceValues({ sources: ["emby", "local"] }),
    ["emby"],
  );
  assert.deepEqual(
    platformSourceValues({ sources: ["jellyfin", "plex"], source: "manual", playHistory: [{ source: "plex_webhook" }] }),
    ["plembfin"],
  );
  assert.deepEqual(
    platformSourceValues({ sources: ["manual"], source: "force_sync", playHistory: [{ source: "plembfin" }] }),
    ["plembfin"],
  );
  assert.match(sourceBadgeHtml("plembfin"), /source-plembfin/);
  assert.match(platformIconMarkup("plembfin"), /source-badge-icon-set/);
  assert.match(platformIconMarkup("plembfin"), /plekt-light\.png\?v=[A-Za-z0-9._-]+/);
  assert.match(platformIconMarkup("plembfin"), /plekt\.png\?v=[A-Za-z0-9._-]+/);
  assert.match(sourceBadgeHtml("plembfin"), />Plekt<\/span>/);
  // The asset version tracks the build (see scripts/asset-versions.js), so it
  // changes on every alpha promotion. Assert that the icon is versioned, not
  // which version it happens to carry today.
  assert.match(platformIconUrl("manual"), /^\/icons\/plekt\.png\?v=.+$/);
  assert.match(platformIconUrl("silo"), /^\/icons\/silo\.svg\?v=.+$/);
  assert.match(platformIconMarkup("silo"), /<img\b/);
  assert.match(sourceBadgeHtml("silo"), /source-silo/);
  assert.match(sourceBadgeHtml("silo"), />Silo<\/span>/);
  assert.match(sourceBadgeHtml("silo"), /<img\b/);
  const iconOnlyEmby = sourceBadgeHtml("emby", { iconOnly: true });
  assert.match(iconOnlyEmby, /source-badge--icon-only/);
  assert.match(iconOnlyEmby, /title="Emby"/);
  assert.match(iconOnlyEmby, /aria-label="Emby"/);
  assert.match(iconOnlyEmby, /<img\b/);
  assert.doesNotMatch(iconOnlyEmby, />Emby<\/span>/);
  const iconOnlyCustomTitle = sourceBadgeHtml("emby", { iconOnly: true, title: "Living Room Emby" });
  assert.match(iconOnlyCustomTitle, /title="Living Room Emby"/);
  assert.match(iconOnlyCustomTitle, /aria-label="Living Room Emby"/);
  const iconOnlySilo = sourceBadgeHtml("silo", { iconOnly: true });
  assert.match(iconOnlySilo, /source-badge--icon-only/);
  assert.match(iconOnlySilo, /aria-label="Silo"/);
  assert.match(iconOnlySilo, /<img\b/);
  assert.equal(platformName("silo"), "Silo");
  assert.equal(platformName("jellyfin_webhook"), "Jellyfin");
  assert.equal(normalizePlatformSource("netflix_import"), "netflix");
  assert.equal(normalizePlatformSource("primevideo"), "primevideo");
  assert.equal(platformName("netflix"), "Netflix");
  assert.equal(platformName("primevideo"), "Prime Video");
  assert.match(platformIconUrl("netflix"), /^\/icons\/netflix\.svg\?v=.+$/);
  assert.match(platformIconUrl("primevideo"), /^\/icons\/primevideo\.svg\?v=.+$/);
  assert.deepEqual(
    platformSourceValues({ source: "companion", watch_provenance: { client: "Netflix" } }),
    ["netflix"],
  );
  assert.deepEqual(
    platformSourceValues({ source: "companion_history", sources: ["companion", "primevideo"], watch_provenance: { client: "Prime Video" } }),
    ["primevideo"],
  );
  assert.equal(showName("Harbor Nine - S02E03 - Low Tide"), "Harbor Nine");
  assert.equal(episodeCode(2, 3), "S02E03");
  assert.equal(seasonLabel(1), "Season 1");
});

test("formatSeasonTitle preserves season numbers even when custom season titles exist", () => {
  assert.equal(formatSeasonTitle(1, "Fantasy High"), "Season 1 - Fantasy High");
  assert.equal(formatSeasonTitle(2, "Escape from the Bloodkeep"), "Season 2 - Escape from the Bloodkeep");
  assert.equal(formatSeasonTitle(7, "Fantasy High 2: Sophomore Year"), "Season 7 - Fantasy High 2: Sophomore Year");
  assert.equal(formatSeasonTitle(28, "City Council of Darkness"), "Season 28 - City Council of Darkness");
  assert.equal(formatSeasonTitle(29, "Season 29"), "Season 29");
  assert.equal(formatSeasonTitle(1, "Season 1"), "Season 1");
  assert.equal(formatSeasonTitle(1, ""), "Season 1");
  assert.equal(formatSeasonTitle(0, "Specials"), "Specials");
  assert.equal(formatSeasonTitle(0, "Trailers & Extras"), "Specials - Trailers & Extras");
  assert.equal(formatSeasonTitle(3, "Season 3: The Unsleeping City"), "Season 3 - The Unsleeping City");
});

function manualScheduler() {
  const queue = [];
  return { schedule: (step) => queue.push(step), runNext: () => queue.shift()?.(), pending: () => queue.length };
}

test("appendRestInChunks appends the rest in order, one chunk per idle step, then completes once", () => {
  const scheduler = manualScheduler();
  const appended = [];
  let completed = 0;
  appendRestInChunks("list", [1, 2, 3, 4, 5], {
    chunkSize: 2,
    schedule: scheduler.schedule,
    append: (items) => { appended.push(items); },
    onComplete: () => { completed += 1; },
  });
  assert.deepEqual(appended, [], "nothing is appended in the same task as the first paint");
  while (scheduler.pending()) scheduler.runNext();
  assert.deepEqual(appended, [[1, 2], [3, 4], [5]]);
  assert.equal(completed, 1);
});

test("appendRestInChunks completes immediately when nothing is left", () => {
  let completed = 0;
  appendRestInChunks("empty", [], { append: () => assert.fail("no append"), onComplete: () => { completed += 1; } });
  assert.equal(completed, 1);
});

test("appendRestInChunks: a newer run for the same key cancels the older one", () => {
  const scheduler = manualScheduler();
  const appended = [];
  let completed = 0;
  const options = { chunkSize: 1, schedule: scheduler.schedule, append: (items) => { appended.push(...items); }, onComplete: () => { completed += 1; } };
  appendRestInChunks("panel", ["old-1", "old-2"], options);
  scheduler.runNext();
  appendRestInChunks("panel", [], options);
  while (scheduler.pending()) scheduler.runNext();
  assert.deepEqual(appended, ["old-1"], "the stale run adds nothing after the re-render");
  assert.equal(completed, 1, "only the newer run completes");
});

test("appendRestInChunks stops without completing when the list has gone", () => {
  const scheduler = manualScheduler();
  let calls = 0;
  let completed = 0;
  appendRestInChunks("gone", [1, 2, 3], { chunkSize: 1, schedule: scheduler.schedule, append: () => { calls += 1; return false; }, onComplete: () => { completed += 1; } });
  while (scheduler.pending()) scheduler.runNext();
  assert.equal(calls, 1);
  assert.equal(completed, 0);
});
