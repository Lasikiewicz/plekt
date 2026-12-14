import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-watch-date-plausibility-");

const { isImplausibleWatchDate, implausibleWatchDateReason } = await import("../server/src/utils/watchDatePlausibility.js");
const { resolveWatchImportDate } = await import("../server/src/utils/watchDates.js");
const { mapPlexWatchedItem, mapEmbyLikeWatchedItem } = await import("../server/src/utils/forceSyncPlanner.js");
const { remoteItemToMedia } = await import("../server/src/utils/mediaForceSync.js");
const { plannerMediaToSyncMedia } = await import("../server/src/utils/libraryForceSync.js");
const { routeImplausibleDatesToReview } = await import("../server/src/utils/forceSyncDateReview.js");
const { splitImplausibleImportRecords } = await import("../server/src/utils/importDateReview.js");

test("helper: release day, January 1 of the release year, before release and placeholders are implausible", () => {
  assert.equal(implausibleWatchDateReason("2020-06-15T00:00:00.000Z", "2020-06-15"), "release_day");
  assert.equal(implausibleWatchDateReason("2021-01-01T10:00:00Z", "2020-06-15", null), "");
  assert.equal(implausibleWatchDateReason("2020-01-01T10:00:00Z", "2020-06-15", 2020), "earlier_than_release");
  assert.equal(implausibleWatchDateReason("2020-01-01T10:00:00Z", "", 2020), "release_year_placeholder");
  assert.equal(implausibleWatchDateReason("2020-06-14T23:00:00Z", "2020-06-15"), "earlier_than_release");
  assert.equal(implausibleWatchDateReason("1999-01-01T00:00:00Z", "", 2005), "placeholder");
  assert.equal(implausibleWatchDateReason("1999-01-01", "", null), "placeholder");
  assert.equal(implausibleWatchDateReason("not a date", "2020-06-15"), "unparseable");
});

test("helper: a normal date is not flagged, and an observed play on release day is allowed", () => {
  assert.equal(isImplausibleWatchDate("2021-03-09T20:15:00Z", "2020-06-15", 2020), false);
  assert.equal(isImplausibleWatchDate("2021-03-09T20:15:00Z"), false);
  assert.equal(isImplausibleWatchDate("2020-06-15T21:30:00Z", "2020-06-15", null, { observed: true }), false);
  assert.equal(isImplausibleWatchDate("2020-06-15T00:00:00Z", "2020-06-15", null, { observed: true }), true);
});

test("webhook flag date: release_day mode and every other mode send an implausible date to review", () => {
  const base = { manualMark: true, releaseDate: "2020-06-15", now: Date.parse("2021-03-09T20:00:00Z") };
  for (const mode of ["release_day", "review"]) {
    const choice = resolveWatchImportDate({ ...base, mode });
    assert.equal(choice.requiresReview, true, mode);
  }
  assert.equal(resolveWatchImportDate({ ...base, mode: "now" }).requiresReview, false, "now mode on a later date is unchanged");
  const jan = resolveWatchImportDate({ ...base, mode: "now", releaseDate: "2021-06-01", media: { year: 2021 } });
  assert.equal(jan.requiresReview, true, "a now date before release is implausible");
  const real = resolveWatchImportDate({ ...base, mode: "release_day", manualMark: false, sourceTimestamp: "2021-03-01T18:30:00Z" });
  assert.equal(real.requiresReview, false);
  assert.equal(real.watchedAt, "2021-03-01T18:30:00.000Z");
});

test("force sync mappers flag release-inferred and placeholder dates and keep normal dates unflagged", () => {
  const inferred = mapPlexWatchedItem({ title: "Arrival", type: "movie", viewCount: 1, originallyAvailableAt: "2016-11-11" });
  assert.equal(inferred.needsDateReview, true);
  const real = mapPlexWatchedItem({ title: "Arrival", type: "movie", viewCount: 1, originallyAvailableAt: "2016-11-11", lastViewedAt: Date.parse("2020-02-02T20:00:00Z") / 1000 });
  assert.equal(real.needsDateReview, undefined);
  const emby = mapEmbyLikeWatchedItem({ Name: "Arrival", Type: "Movie", PremiereDate: "2016-11-11T00:00:00.000Z", UserData: { Played: true } });
  assert.equal(emby.needsDateReview, true);
  const embyReal = mapEmbyLikeWatchedItem({ Name: "Arrival", Type: "Movie", PremiereDate: "2016-11-11T00:00:00.000Z", UserData: { Played: true, LastPlayedDate: "2020-02-02T20:00:00Z" } });
  assert.equal(embyReal.needsDateReview, undefined);
});

test("detail force sync and library force sync route a flagged item to review and write nothing", () => {
  const item = { type: "episode", title: "Mean Ghouls", grandparentTitle: "School Spirits", parentIndex: 3, index: 2, ratingKey: "x", viewCount: 1, originallyAvailableAt: "2025-11-14" };
  const media = remoteItemToMedia(item, "plex", { title: "School Spirits", type: "show", ids: {} });
  assert.equal(media.needsDateReview, true);
  const queued = [];
  const enqueue = (m, options) => { queued.push({ m, options }); return { queued: true }; };
  const normal = { ...media, needsDateReview: undefined, title: "Normal", watched_at: "2026-01-02T20:00:00.000Z" };
  const writable = routeImplausibleDatesToReview([media, normal], { enqueue });
  assert.deepEqual(writable.map((m) => m.title), ["Normal"]);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].m.needsDateReview, undefined);
  assert.equal(queued[0].options.releaseDate, "2025-11-14T00:00:00.000Z");

  const library = plannerMediaToSyncMedia({ title: "Arrival", type: "movie", timestamp: new Date("2016-11-11T00:00:00Z"), timestampInferredFromRelease: true, needsDateReview: true, releaseDate: "2016-11-11T00:00:00.000Z" }, Date.now(), "plex");
  assert.equal(library.needsDateReview, true);
  assert.equal(routeImplausibleDatesToReview([library], { enqueue }).length, 0);
});

test("file import: an implausible watched_at is queued to review, a normal one is inserted as before", () => {
  const queued = [];
  const enqueue = (m) => { queued.push(m); return { queued: true, status: "queued" }; };
  const records = [
    { title: "Placeholder Film", media_type: "movie", watched_at: "1999-01-01T00:00:00Z", source: "trakt_import", tmdb_id: "1" },
    { title: "Release Day Film", media_type: "movie", watched_at: "2020-06-15T00:00:00Z", release_date: "2020-06-15", source: "trakt_import", tmdb_id: "2" },
    { title: "Normal Film", media_type: "movie", watched_at: "2021-03-09T20:15:00Z", release_date: "2020-06-15", source: "trakt_import", tmdb_id: "3" },
  ];
  const split = splitImplausibleImportRecords(records, { enqueue });
  assert.deepEqual(split.records.map((r) => r.title), ["Normal Film"]);
  assert.deepEqual(split.reviewed.map((r) => r.title), ["Placeholder Film", "Release Day Film"]);
  assert.equal(queued.length, 2);
});
