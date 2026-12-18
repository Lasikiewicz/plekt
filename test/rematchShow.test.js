import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plembfin-rematch-show-");

const repo = await import("../server/src/utils/dataRepo.js");

async function insertEpisode(title, season, episode) {
  const result = await repo.insertWatchRecord({
    title,
    media_type: "episode",
    season,
    episode,
    watched_at: `2026-07-2${episode}T20:00:00.000Z`,
    source: "plex",
  });
  await result.assetPrefetch;
  return result.id;
}

test("Fix Match renames an unidentified show onto the matched series", async () => {
  const first = await insertEpisode("Unknown Show - S01E01", 1, 1);
  const second = await insertEpisode("Unknown Show - S01E02 - The Cheesecake", 1, 2);

  const result = await repo.rematchShowWatchRecords({
    id: first,
    tvdbId: "417909",
    newShowTitle: "Platonic",
  });

  assert.equal(result.ok, true);
  assert.equal(result.renamed, true, "a different show name counts as a rename");
  assert.equal(result.showTitle, "Platonic");
  assert.equal(result.previousShowTitle, "Unknown Show");
  assert.equal(result.updatedRows, 2, "every episode of the show is rematched, not just the anchor");

  const firstRow = await repo.getWatchRecordById(first);
  assert.equal(firstRow.show_title, "Platonic");
  assert.equal(firstRow.title, "Platonic - S01E01");
  assert.equal(firstRow.tvdb_id, "417909");

  // The episode name after the coordinates has to survive the swap.
  const secondRow = await repo.getWatchRecordById(second);
  assert.equal(secondRow.show_title, "Platonic");
  assert.equal(secondRow.title, "Platonic - S01E02 - The Cheesecake");

  // The show is keyed by its name, so the route key moves with the rename.
  assert.equal(repo.canonicalTitleKey(secondRow.show_title), repo.canonicalTitleKey("Platonic"));
});

test("Fix Match onto the same show corrects ids without renaming", async () => {
  const id = await insertEpisode("Silo - S03E04", 3, 4);

  const result = await repo.rematchShowWatchRecords({
    id,
    tvdbId: "362302",
    newShowTitle: "Silo",
  });

  assert.equal(result.ok, true);
  assert.equal(result.renamed, false);
  assert.equal(result.showTitle, "Silo");

  const row = await repo.getWatchRecordById(id);
  assert.equal(row.title, "Silo - S03E04", "an unchanged name leaves the title alone");
  assert.equal(row.show_title, "Silo");
  assert.equal(row.tvdb_id, "362302");
});

test("Fix Match absorbs same-coordinate title-only rows from an unqualified title", async () => {
  const matched = await insertEpisode("The Assembly (UK) - S01E04", 1, 4);
  const titleOnly = await insertEpisode("The Assembly - S01E04 - Gary Lineker", 1, 4);

  const seed = await repo.updateWatchRecord(matched, { tvdb_id: "452480" });
  assert.equal(seed.ok, true);

  const result = await repo.rematchShowWatchRecords({
    id: matched,
    tvdbId: "453869",
    newShowTitle: "The Assembly (UK)",
  });

  assert.equal(result.ok, true);
  assert.equal(result.updatedRows, 2);
  assert.equal(result.renamed, true);

  const repaired = await repo.getWatchRecordById(titleOnly);
  assert.equal(repaired.tvdb_id, "453869");
  assert.equal(repaired.show_title, "The Assembly (UK)");
  assert.match(repaired.title, /^The Assembly \(UK\) - S01E04/);
});

test("Fix Match without a new name still repoints the ids", async () => {
  const id = await insertEpisode("Mystery Show - S02E05", 2, 5);

  const result = await repo.rematchShowWatchRecords({ id, tvdbId: "999111" });

  assert.equal(result.ok, true);
  assert.equal(result.renamed, false);

  const row = await repo.getWatchRecordById(id);
  assert.equal(row.title, "Mystery Show - S02E05");
  assert.equal(row.tvdb_id, "999111");
});

test("Fix Match accepts selecting the show's existing TVDB identity", async () => {
  const result = await repo.insertWatchRecord({
    title: "Already Matched Show - S01E01",
    media_type: "episode",
    season: 1,
    episode: 1,
    tvdb_id: "123123",
    watched_at: "2026-07-25T20:00:00.000Z",
    source: "plex",
  });
  await result.assetPrefetch;

  const rematch = await repo.rematchShowWatchRecords({ id: result.id, tvdbId: "123123" });

  assert.equal(rematch.ok, true);
  assert.equal(rematch.updatedRows, 1);
  const row = await repo.getWatchRecordById(result.id);
  assert.equal(row.tvdb_id, "123123");
});

test("Fix Match can map one TVDB season to a separate Trakt series", async () => {
  const first = await repo.insertWatchRecord({
    title: "The Grand Tour - S07E01",
    media_type: "episode",
    show_title: "The Grand Tour",
    season: 7,
    episode: 1,
    tvdb_id: "314087",
    watched_at: "2026-09-04T20:00:00.000Z",
    source: "plex",
  });
  const second = await repo.insertWatchRecord({
    title: "The Grand Tour - S07E02",
    media_type: "episode",
    show_title: "The Grand Tour",
    season: 7,
    episode: 2,
    tvdb_id: "314087",
    watched_at: "2026-09-04T20:01:00.000Z",
    source: "plex",
  });
  await first.assetPrefetch;
  await second.assetPrefetch;

  const result = await repo.setTraktEpisodeMatch({
    showTitle: "The Grand Tour",
    traktTmdbId: "329471",
    sourceSeason: 7,
    targetSeason: 1,
  });

  assert.equal(result.ok, true);
  assert.equal(result.updatedRows, 2);
  const row = await repo.getWatchRecordById(first.id);
  assert.equal(row.tvdb_id, "314087");
  assert.equal(row.season, 7);
  assert.deepEqual(row.provider_overrides, { trakt: { tmdb_id: "329471", season: 1, episode: 1 } });
  const other = await repo.getWatchRecordById(second.id);
  assert.deepEqual(other.provider_overrides, { trakt: { tmdb_id: "329471", season: 1, episode: 2 } });

  const cleared = await repo.clearTraktProviderOverrides([row, other]);
  assert.equal(cleared.updatedRows, 2);
  const canonical = await repo.getWatchRecordById(first.id);
  assert.equal(canonical.provider_overrides, null);
  assert.equal(canonical.tvdb_id, "314087");
  assert.equal(canonical.season, 7);
  assert.match(canonical.sync_dispatch_telemetry, /Pending outbound sync/);
});

test("Fix Match rebuilds the media key and moves playstate with it", async () => {
  const id = await insertEpisode("Mis-Matched Show - S01E01", 1, 1);

  const before = await repo.getWatchRecordById(id);
  await repo.upsertPlaystateForMedia(
    {
      title: before.title,
      type: "episode",
      season: 1,
      episode: 1,
      ids: { tvdb: before.tvdb_id || undefined },
      isValid: true,
    },
    "watched",
    before.watched_at,
  );
  const beforeKey = before.media_key;

  await repo.rematchShowWatchRecords({ id, tvdbId: "424242", newShowTitle: "Correct Show" });

  const after = await repo.getWatchRecordById(id);
  assert.notEqual(after.media_key, beforeKey, "the key must follow the new identity");
  assert.match(after.media_key, /tvdb:424242/, "the rebuilt key uses the show that was picked");
  assert.equal(after.tmdb_id || "", "", "ids from the wrong match are cleared");
  assert.equal(after.imdb_id || "", "");

  // The watched state has to be findable under the new key, not stranded on the old one.
  const playstate = await repo.getPlaystateForMedia({
    title: after.title,
    type: "episode",
    season: 1,
    episode: 1,
    ids: { tvdb: "424242" },
  });
  assert.equal(playstate?.state, "watched", "playstate follows the key migration");
});

async function insertIdentified(title, season, episode, ids) {
  const result = await repo.insertWatchRecord({
    title: `${title} - S0${season}E0${episode}`,
    show_title: title,
    media_type: "episode",
    season,
    episode,
    watched_at: `2026-07-2${episode}T20:00:00.000Z`,
    source: "plex",
    ...ids,
  });
  await result.assetPrefetch;
  return result.id;
}

test("Fix Match leaves a same-named show with its own ids alone", async () => {
  const old1 = await insertIdentified("Scrubby", 1, 1, { tvdb_id: "76156", tmdb_id: "4556", imdb_id: "tt0285403" });
  const old2 = await insertIdentified("Scrubby", 1, 2, { tvdb_id: "76156", tmdb_id: "4556", imdb_id: "tt0285403" });
  const reboot = await insertIdentified("Scrubby", 1, 1, { tvdb_id: "465690", tmdb_id: "295778", imdb_id: "tt40197357" });

  const result = await repo.rematchShowWatchRecords({ id: reboot, tvdbId: "999001", newShowTitle: "Scrubby" });
  assert.equal(result.ok, true);
  assert.equal(result.updatedRows, 1, "only the anchor's own show is rematched");
  assert.equal(result.leftAloneRows, 2);
  assert.equal((await repo.getWatchRecordById(reboot)).tvdb_id, "999001");
  assert.equal((await repo.getWatchRecordById(old1)).tvdb_id, "76156");
  assert.equal((await repo.getWatchRecordById(old2)).tvdb_id, "76156");
});

test("Fix Match refuses to move a show onto the id of its same-named twin", async () => {
  const a = await insertIdentified("Kinish", 1, 5, { tvdb_id: "386533", tmdb_id: "131012", imdb_id: "tt12422990" });
  const b = await insertIdentified("Kinish", 1, 5, { tvdb_id: "403485", tmdb_id: "112693", imdb_id: "tt13444408" });
  const result = await repo.rematchShowWatchRecords({ id: a, tvdbId: "403485", newShowTitle: "Kinish" });
  assert.equal(result.ok, false);
  assert.match(result.error, /different show called Kinish/);
  assert.equal((await repo.getWatchRecordById(a)).tvdb_id, "386533");
  assert.equal((await repo.getWatchRecordById(b)).tvdb_id, "403485");
});

test("Fix Match by title alone refuses when two shows share the name", async () => {
  await insertIdentified("Bayish", 1, 1, { tvdb_id: "331129", tmdb_id: "40440" });
  await insertIdentified("Bayish", 1, 1, { tvdb_id: "360336", tmdb_id: "87773" });
  const result = await repo.rematchShowWatchRecords({ showTitle: "Bayish", tvdbId: "5" });
  assert.equal(result.ok, false);
  assert.match(result.error, /more than one show/);
});

test("Fix Match still repairs every episode when only the ids are wrong and no episode repeats", async () => {
  const a = await insertIdentified("Midwivesish", 1, 1, { tvdb_id: "111" });
  await insertIdentified("Midwivesish", 1, 2, { tvdb_id: "222" });
  await insertIdentified("Midwivesish", 1, 3, { tvdb_id: "333" });
  const result = await repo.rematchShowWatchRecords({ id: a, tvdbId: "456845", newShowTitle: "Midwivesish" });
  assert.equal(result.ok, true);
  assert.equal(result.updatedRows, 3);
  assert.equal(result.leftAloneRows, 0);
});

test("Never watched scope is the anchor's own show only, and only for a genuine twin", async () => {
  const swamp90a = await insertIdentified("Swampish", 1, 1, { tvdb_id: "76215", tmdb_id: "3099", imdb_id: "tt0098936" });
  const swamp90b = await insertIdentified("Swampish", 1, 2, { tvdb_id: "76215", tmdb_id: "3099", imdb_id: "tt0098936" });
  const swamp19a = await insertIdentified("Swampish", 1, 1, { tvdb_id: "361735", tmdb_id: "82856", imdb_id: "tt7425236" });
  const swamp19b = await insertIdentified("Swampish", 1, 3, { tvdb_id: "361735", tmdb_id: "82856", imdb_id: "tt7425236" });
  const titleOnly = await insertEpisode("Swampish - S01E04", 1, 4);

  const scope = repo.neverWatchedScopeForAnchor(swamp19a);
  assert.equal(scope.ok, true);
  assert.equal(scope.title, "Swampish");
  assert.deepEqual(scope.rows.map((row) => row.id).sort(), [swamp19a, swamp19b].sort(), "only the 2019 show's rows");
  assert.deepEqual(scope.twins.map((rows) => rows.map((row) => row.id).sort()), [[swamp90a, swamp90b].sort()]);
  assert.ok(![...scope.rows, ...scope.twins.flat()].some((row) => row.id === titleOnly), "a row with no ids is never swept in");

  // The other twin gets the mirror-image scope.
  assert.deepEqual(repo.neverWatchedScopeForAnchor(swamp90b).rows.map((row) => row.id).sort(), [swamp90a, swamp90b].sort());
});

test("Never watched scope refuses a show with no same-named twin, a row without ids, and a film", async () => {
  const solo = await insertIdentified("Soloish", 1, 1, { tvdb_id: "9001" });
  const noIds = await insertEpisode("Idlessish - S01E01", 1, 1);
  const refusedSolo = repo.neverWatchedScopeForAnchor(solo);
  assert.equal(refusedSolo.ok, false);
  assert.match(refusedSolo.error, /not a twin show/);
  assert.equal(repo.neverWatchedScopeForAnchor(noIds).ok, false);
  assert.equal(repo.neverWatchedScopeForAnchor("missing-id").ok, false);
  const movie = await repo.insertWatchRecord({ title: "Heatish", media_type: "movie", watched_at: "2026-07-21T20:00:00.000Z", source: "plex", tmdb_id: "949" });
  assert.equal(repo.neverWatchedScopeForAnchor(movie.id).ok, false);
});
