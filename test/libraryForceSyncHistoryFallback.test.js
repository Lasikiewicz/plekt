import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-force-sync-history-fallback-");
const repo = await import("../server/src/utils/dataRepo.js");
const { listCanonicalWatchedItems } = await import("../server/src/utils/libraryForceSync.js");

test("library push includes legacy history once and respects newer playstate aliases", async () => {
  const media = (title, tmdb) => ({ title, type: "movie", source: "plex", ids: { tmdb }, watched_at: "2019-09-15T09:42:00.000Z", isValid: true });
  const historyOnly = media("History Only", "101");
  const unwatched = media("Explicitly Unwatched", "102");
  const watched = media("Already In Playstate", "103");
  const legacyUnwatched = media("Legacy Unwatched Alias", "104");
  for (const item of [historyOnly, unwatched, watched, legacyUnwatched]) {
    await repo.insertWatchRecord(repo.mediaToWatchRecord(item, "plex"));
  }
  const alias = { ...historyOnly, ids: { imdb: "tt5555555", tmdb: "101" }, watched_at: "2020-01-01T00:00:00.000Z" };
  await repo.insertWatchRecord(repo.mediaToWatchRecord(alias, "jellyfin"));
  await repo.upsertPlaystateForMedia({ ...unwatched, ids: { imdb: "tt1234567", tmdb: "102" } }, "unwatched", "2026-01-01T00:00:00.000Z");
  await repo.upsertPlaystateForMedia(watched, "watched", watched.watched_at);
  await repo.insertWatchRecord(repo.mediaToWatchRecord({ ...legacyUnwatched, ids: { tmdb: "104", imdb: "tt5555104" }, syncAction: "unwatched", watched_at: "2026-01-01T00:00:00.000Z" }, "manual"));

  const result = await listCanonicalWatchedItems();
  assert.deepEqual(result.map((item) => item.title).sort(), ["Already In Playstate", "History Only"]);
  assert.equal(result.find((item) => item.title === "History Only").timestamp.toISOString(), alias.watched_at);
});

test("library collection respects async cancellation", async () => {
  assert.deepEqual(await listCanonicalWatchedItems(() => {}, async () => true), []);
});

test("library push keeps episode coordinates distinct and honors unwatched aliases and history", async () => {
  const episode = (number, ids = { tmdb: "28801" }) => ({
    title: "Legacy Series", type: "episode", season: 2, episode: number,
    source: "plex", ids, watched_at: "2019-09-15T09:42:00.000Z", isValid: true,
  });
  for (const number of [1, 2, 3, 4]) {
    await repo.insertWatchRecord(repo.mediaToWatchRecord(episode(number), "plex"));
  }
  await repo.insertWatchRecord(repo.mediaToWatchRecord({
    ...episode(1, { tmdb: "28801", tvdb: "38801" }), watched_at: "2020-01-01T00:00:00.000Z",
  }, "jellyfin"));
  await repo.upsertPlaystateForMedia(episode(3, { tmdb: "28801", imdb: "tt0288010" }), "unwatched", "2026-01-01T00:00:00.000Z");
  await repo.insertWatchRecord(repo.mediaToWatchRecord({
    ...episode(4), syncAction: "unwatched", watched_at: "2026-01-01T00:00:00.000Z",
  }, "manual"));

  const result = (await listCanonicalWatchedItems()).filter((item) => item.title.startsWith("Legacy Series"));
  assert.deepEqual(result.map((item) => [item.season, item.episode]).sort(), [[2, 1], [2, 2]]);
  assert.equal(result.find((item) => item.episode === 1).timestamp.toISOString(), "2020-01-01T00:00:00.000Z");
});
