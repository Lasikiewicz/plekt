import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-setup-import-unwatch-");
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";

const { db, bumpDataVersion } = await import("../server/src/db.js");
const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { saveOnboardingState, getOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { startServerImport } = await import("../server/src/utils/onboardingImportCoordinator.js");
const { insertWatchRecord, mediaToWatchRecord, upsertPlaystateForMedia, getPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
const { listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");

const PLAYED = "2021-05-17T20:30:00.000Z";
const film = (n) => ({ type: "movie", title: `Movie ${n}`, ids: { tmdb: String(n) }, source: "manual", isValid: true });
const items = [1, 2, 3, 4].map((n) => ({ Id: `i${n}`, Type: "Movie", Name: `Movie ${n}`, ProviderIds: { Tmdb: String(n) }, ProductionYear: 2000, PremiereDate: "2000-03-03T00:00:00.000Z", UserData: { Played: true, LastPlayedDate: PLAYED } }));
const server = http.createServer((req, res) => {
  const list = new URL(req.url, "http://stub").searchParams.get("Filters") === "IsPlayed" ? items : [];
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ Items: list, TotalRecordCount: list.length }));
});
test.after(() => server.close());

async function runImportOf(title) {
  db.prepare("DELETE FROM watch_history WHERE title=?").run(title);
  bumpDataVersion();
  return runImport();
}
async function runImport() {
  assert.equal((await startServerImport("jellyfin")).started, true);
  const entry = () => getOnboardingState().backgroundImports.servers.jellyfin;
  for (let tries = 0; tries < 400 && entry().status === "importing"; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(entry().status, "complete", entry().error);
  return entry().counts;
}
const stateOf = async (n) => (await getPlaystateForMedia(film(n)))?.state || "";
const watchedRows = (n) => db.prepare("SELECT COUNT(*) n FROM watch_history WHERE title=? AND sync_action='watched'").get(`Movie ${n}`).n;
const pending = () => listPendingManualWatchReviews().map((review) => review.title).sort();

test("a setup import meeting a Plekt unwatch asks instead of marking it watched again", async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await saveMediaConfig({ plex: { disabled: true }, emby: { disabled: true }, jellyfin: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "fake", userId: "u" } });
  saveProviderLibraryMonitoring("jellyfin", { selectedIds: ["lib"], libraries: [{ id: "lib", name: "Films" }] });
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true });
  // 1: unwatched in Plekt. 2: unwatched after an older watch. 3: an unwatch only history remembers. 4: untouched.
  await upsertPlaystateForMedia(film(1), "unwatched", "2022-01-01T00:00:00.000Z");
  await insertWatchRecord(mediaToWatchRecord({ ...film(2), watched_at: PLAYED }, "manual"), { skipInvalidate: true });
  await insertWatchRecord(mediaToWatchRecord({ ...film(2), syncAction: "unwatched", watched_at: "2022-01-01T00:00:00.000Z" }, "manual"), { skipInvalidate: true });
  await upsertPlaystateForMedia(film(2), "unwatched", "2022-01-01T00:00:00.000Z");
  await insertWatchRecord(mediaToWatchRecord({ ...film(3), syncAction: "unwatched", watched_at: "2022-01-01T00:00:00.000Z" }, "manual"), { skipInvalidate: true });

  const counts = await runImport();
  assert.equal(await stateOf(1), "unwatched");
  assert.equal(await stateOf(2), "unwatched");
  assert.notEqual(await stateOf(3), "watched");
  assert.equal(await stateOf(4), "watched");
  assert.deepEqual([1, 2, 3, 4].map(watchedRows), [0, 1, 0, 1], "nothing was added for an unwatched title");
  assert.deepEqual(pending(), ["Movie 1", "Movie 2", "Movie 3"]);
  assert.deepEqual([counts.review, counts.imported, counts.existing, counts.errors, counts.processed], [3, 1, 0, 0, 4]);
  assert.equal(counts.scanned, counts.imported + counts.existing + counts.errors + counts.duplicates + counts.review + counts.skipped);

  // A retry neither imports them nor asks twice, and a dismissed one stays decided.
  const first = listPendingManualWatchReviews().find((review) => review.title === "Movie 1");
  db.prepare("UPDATE manual_watch_reviews SET status='dismissed' WHERE id=?").run(first.id);
  await runImport();
  assert.deepEqual(pending(), ["Movie 2", "Movie 3"]);
  assert.equal(await stateOf(1), "unwatched");
  assert.equal(await stateOf(2), "unwatched");
});

test("a setup tracker import meeting a Plekt unwatch asks as well", async (t) => {
  const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");
  const { startTrackerImport } = await import("../server/src/utils/onboardingImportCoordinator.js");
  const play = (n) => ({ id: n, plays: 1, watched_at: PLAYED, last_watched_at: PLAYED, last_updated_at: PLAYED, action: "watch", type: "movie", movie: { title: `Movie ${n}`, year: 2000, ids: { trakt: n, tmdb: n } } });
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.trakt.tv") return realFetch(input, options);
    if (url.pathname === "/sync/last_activities") return Response.json({ all: PLAYED, movies: { watched_at: PLAYED }, episodes: { watched_at: PLAYED } });
    const rows = /\/sync\/(watched|history)\/movies/.test(url.pathname) ? [play(5), play(6)] : [];
    return Response.json(rows, { headers: { "x-pagination-page": "1", "x-pagination-page-count": "1", "x-pagination-limit": "250" } });
  };
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true });
  saveTrackerConnection({ provider: "trakt", remoteUserId: "a", clientId: "c", accessToken: "x", refreshToken: "x", accessTokenExpiresAt: Date.now() + 3600000 });
  await upsertPlaystateForMedia(film(5), "unwatched", "2022-01-01T00:00:00.000Z");
  assert.equal((await startTrackerImport("trakt")).started, true);
  const entry = () => getOnboardingState().backgroundImports.trackers.trakt;
  for (let tries = 0; tries < 400 && entry().status === "importing"; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(entry().status, "complete", entry().error);
  assert.equal(await stateOf(5), "unwatched");
  assert.equal(await stateOf(6), "watched");
  assert.deepEqual([5, 6].map(watchedRows), [0, 1]);
  assert.ok(pending().includes("Movie 5"));
});

test("a setup import never writes a row the dispatcher could pick up, even if the app stops half way", async () => {
  const seen = [];
  db.function("seen_telemetry", (text) => { seen.push(/Dispatch status: (\w+)/.exec(text || "")?.[1] || ""); return 0; });
  db.exec("CREATE TEMP TRIGGER watch_first_write AFTER INSERT ON main.watch_history BEGIN SELECT seen_telemetry(new.sync_dispatch_telemetry); END");
  await runImportOf("Movie 4");
  assert.deepEqual(seen, ["success"]);
});
