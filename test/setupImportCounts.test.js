import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-setup-import-counts-");
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";

const { saveMediaConfig, saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { saveOnboardingState, getOnboardingState } = await import("../server/src/utils/onboardingStore.js");
const { startServerImport } = await import("../server/src/utils/onboardingImportCoordinator.js");
const { forceSyncLibraryState } = await import("../server/src/utils/libraryForceSync.js");
const { insertWatchRecord, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { serverImportText } = await import("../public/modules/onboarding-sections.js");

const watched = (id, tmdb, extra = {}) => ({
  Id: id, Type: "Movie", Name: `Movie ${tmdb}`, ProviderIds: { Tmdb: String(tmdb) }, ProductionYear: 2000,
  PremiereDate: "2000-03-03T00:00:00.000Z", UserData: { Played: true, LastPlayedDate: "2021-05-17T20:30:00.000Z" }, ...extra,
});

// Six watched entries on the server: two copies of one film, one film Plekt
// already holds, one with no usable date and one dated on its release day.
const items = [
  watched("a", 1),
  watched("a-4k", 1),
  watched("b", 2),
  watched("c", 3, { PremiereDate: undefined, ProductionYear: undefined, UserData: { Played: true } }),
  watched("d", 4),
  watched("e", 5, { UserData: { Played: true, LastPlayedDate: "2000-03-03T00:00:00.000Z" } }),
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://stub");
  const start = Number(url.searchParams.get("StartIndex") || 0);
  const list = url.searchParams.get("Filters") === "IsPlayed" ? items : [];
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ Items: list.slice(start), TotalRecordCount: list.length }));
});

test("a server import counts titles and reconciles with what was scanned", async (t) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  await saveMediaConfig({
    plex: { disabled: true }, emby: { disabled: true },
    jellyfin: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "fake", userId: "u" },
  });
  saveProviderLibraryMonitoring("jellyfin", { selectedIds: ["lib"], libraries: [{ id: "lib", name: "Films" }] });
  const earlier = { type: "movie", title: "Movie 4", ids: { tmdb: "4" }, watched_at: "2021-05-17T20:30:00.000Z", isValid: true };
  await insertWatchRecord(mediaToWatchRecord(earlier, "manual"), { skipInvalidate: true });
  saveOnboardingState({ accountClaimed: true, runState: "in_progress", initialSyncEligible: true });

  assert.equal((await startServerImport("jellyfin")).started, true);
  const entry = () => getOnboardingState().backgroundImports.servers.jellyfin;
  for (let tries = 0; tries < 200 && entry().status === "importing"; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(entry().status, "complete", entry().error);
  const counts = entry().counts;
  assert.deepEqual(counts, {
    scanned: 6, duplicates: 1, review: 1, skipped: 1, skippedUndated: 1, skippedUnusable: 0,
    total: 3, processed: 3, imported: 2, existing: 1, errors: 0,
  });
  assert.equal(counts.scanned, counts.imported + counts.existing + counts.errors + counts.duplicates + counts.review + counts.skipped);
  assert.equal(entry().itemCount, 3, "the headline count is titles checked");
  assert.equal(serverImportText(entry()),
    "6 scanned · 2 imported · 1 already in Plekt · 1 duplicate · 1 for review · 1 without a play date");
  assert.equal(
    serverImportText(entry(), { includeReview: false }),
    "6 scanned · 2 imported · 1 already in Plekt · 1 duplicate · 1 already matched · 1 without a play date",
  );

  assert.match(serverImportText({ ...entry(), counts: { ...counts, skipped: 3, skippedUnclear: 2 } }), /1 without a play date · 2 that could be either of two titles with one name$/);

  // The live figure advances once per title, however many lines the pull logs.
  const snapshots = [];
  let lines = 0;
  await forceSyncLibraryState({ mode: "pull", source: "jellyfin" }, { logger: () => { lines += 1; }, onProgress: (value) => snapshots.push(value) });
  assert.deepEqual(snapshots.map((value) => value.processed), [0, 1, 2, 3]);
  assert.ok(lines > 3);
  assert.equal(serverImportText({ status: "importing", counts: snapshots[2] }), "2 of 3 checked · 0 imported");
});
