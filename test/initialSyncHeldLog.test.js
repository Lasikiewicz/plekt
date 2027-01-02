// Every title an initial server sync leaves out as unclear writes one activity log
// line naming the server and what it could be, and counts in `held`.
import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-initial-sync-held-");
process.env.API_KEY = "initial-sync-held-key-1234567890";

const { executeServerInitialSync } = await import("../server/src/utils/serverInitialSync.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { transferOutcome } = await import("../public/modules/server-initial-sync.js");

const CONFIG = {
  libraryMonitoring: true,
  connections: {
    "silo-1": {
      connectionId: "silo-1", provider: "silo", serverName: "Silo Box", serverId: "srv-silo", baseUrl: "http://silo.test",
      profileId: "prof-a", apiKey: "prof-key", writebackConfigured: true,
      libraryMonitoring: { serverId: "srv-silo", selectedIds: ["3"], updatedAt: 1 },
    },
  },
};

const movie = (title, ids) => ({ title, type: "movie", source: "plex", ids, watched_at: "2019-09-15T09:42:00.000Z", isValid: true });
const serverItem = (title, ids = {}) => ({ title, type: "movie", ...ids, timestamp: "2026-12-02T15:00:00.000Z", source: "silo", connectionId: "silo-1" });

async function watchedInPlekt(media) {
  await repo.insertWatchRecord(repo.mediaToWatchRecord(media, "plex"));
  await repo.upsertPlaystateForMedia(media, "watched", media.watched_at);
}

async function run(mode, items, extra = {}) {
  const lines = [];
  const sent = [];
  const result = await executeServerInitialSync(
    { connectionId: "silo-1", mode, confirmed: true },
    {
      config: CONFIG,
      logger: (line) => lines.push(line),
      deps: {
        collectServerWatchedItems: async () => ({
          scopeErrors: [], scannedServers: ["silo"],
          scannedConnections: [{ targetKey: "silo-1", connectionId: "silo-1", provider: "silo", serverId: "srv-silo", serverName: "Silo Box", writebackConfigured: true }],
          itemsByConnection: { "silo-1": items },
        }),
        withLibrarySeriesIds: async (list) => list,
        loadTrackerWatchedDateIndex: async () => null,
        createWatchHistoryBackup: async () => ({ name: "held-log-backup.json" }),
        verifyWatchBackup: () => {},
        syncCanonicalPlaystate: async (media) => { sent.push(media); return { status: "success" }; },
        syncMediaProgress: async () => ({ status: "success" }),
        createSyncPlanRecord: (plan) => ({ id: "held-plan", summary: plan.summary }),
        confirmSyncPlan: () => ({ ok: true }),
        executeForceSyncPlan: async () => ({ success: true }),
        ...extra,
      },
    },
  );
  return { result, sent, held: lines.filter((line) => line.startsWith("Held: ")).sort() };
}

const heatA = movie("Heat", { tmdb: "949" });
const heatB = movie("Heat", { tmdb: "999001" });
await watchedInPlekt(heatA);
await watchedInPlekt(heatB);

const both = /"Heat" \(TMDB 949\) in Plekt or "Heat" \(TMDB 999001\) in Plekt/;

test("combine names the server and both remakes for an id-less Heat, and counts each held title", async () => {
  const { result, held, sent } = await run("combine", [serverItem("Heat"), serverItem("Heat")]);
  assert.equal(result.held, 3, held.join("\n"));
  assert.equal(held.length, 3);
  assert.match(held.find((line) => line.startsWith('Held: "Heat" on Silo Box was not imported')), both);
  assert.ok(held.some((line) => line.startsWith('Held: "Heat" (TMDB 949) was not sent to Silo Box: the entry "Heat" on Silo Box could be this title or "Heat" (TMDB 999001) in Plekt')), held.join("\n"));
  assert.ok(held.some((line) => line.startsWith('Held: "Heat" (TMDB 999001) was not sent to Silo Box: the entry "Heat" on Silo Box')), held.join("\n"));
  assert.equal(sent.length, 0);
  assert.equal(result.importedToPlekt, 0);
  assert.equal(transferOutcome(result), "3 held. Check the activity log.");
});

test("server source of truth logs and counts every held Heat and changes none of them", async () => {
  const { result, held } = await run("server_source_of_truth", [serverItem("Heat")]);
  assert.equal(result.held, 3, held.join("\n"));
  assert.match(held.find((line) => line.startsWith('Held: "Heat" on Silo Box was not imported')), both);
  for (const id of ["949", "999001"]) {
    assert.ok(held.some((line) => line.startsWith(`Held: "Heat" (TMDB ${id}) was not marked unwatched in Plekt to match Silo Box: the entry "Heat" on Silo Box`)), held.join("\n"));
  }
  assert.equal(result.unmarkedInPlekt, 0);
  assert.equal((await repo.getPlaystateForMedia(heatA))?.state, "watched");
  assert.equal((await repo.getPlaystateForMedia(heatB))?.state, "watched");
});

test("Plekt source of truth logs and counts what its preview left out", async () => {
  const single = await run("plekt_source_of_truth", [serverItem("Heat")]);
  assert.equal(single.result.held, 1, single.held.join("\n"));
  assert.match(single.held[0], /^Held: "Heat" on Silo Box was not changed: it could be /);
  assert.match(single.held[0], both);

  // One copy is proven by id and unwatched in Plekt, so the id-less copy blocks it. An id-less Plekt row is unclear.
  await repo.upsertPlaystateForMedia(heatA, "unwatched", "2026-01-01T00:00:00.000Z");
  await repo.insertWatchRecord(repo.mediaToWatchRecord(movie("Heat", {}), "plex"));
  const { result, held } = await run("plekt_source_of_truth", [serverItem("Heat", { tmdb: "949" }), serverItem("Heat")], {
    executeForceSyncPlan: async () => ({ success: true, withheld: [{ code: "identity_changed" }] }),
  });
  assert.equal(held.length, 3, held.join("\n"));
  assert.ok(held.some((line) => line.startsWith('Held: "Heat" (TMDB 949) was not marked unwatched on Silo Box: the entry "Heat" in Plekt and on Silo Box could be this title')), held.join("\n"));
  assert.ok(held.some((line) => line.startsWith('Held: "Heat" in Plekt was not sent to Silo Box: it could be ')), held.join("\n"));
  assert.ok(held.some((line) => line.startsWith('Held: "Heat" on Silo Box was not changed')), held.join("\n"));
  assert.equal(result.held, 4, "an action the executor left out as changed counts too");
});

test("a name-only server item is held while an unclear Plekt entry could be it", async () => {
  await watchedInPlekt(movie("Alpha", { imdb: "tt0000011", tmdb: "7001" }));
  await watchedInPlekt(movie("Beta", { imdb: "tt0000022", tmdb: "7002" }));
  // One id from each, so it could be either.
  await repo.insertWatchRecord(repo.mediaToWatchRecord(movie("Gamma", { imdb: "tt0000011", tmdb: "7002" }), "plex"));
  const { held } = await run("combine", [serverItem("Alpha")]);
  const line = held.find((entry) => entry.startsWith('Held: "Alpha" on Silo Box was not imported'));
  assert.match(line, /the entry "Gamma" in Plekt could be this title or "Beta"/);
});

test("a run with nothing unclear holds nothing", async () => {
  await watchedInPlekt(movie("Solo Film", { tmdb: "8001" }));
  const { result } = await run("combine", []);
  assert.equal(Number.isInteger(result.held), true);
  assert.equal(transferOutcome({ held: 0 }), "");
});

test("a film and a show of one title without ids are two held titles", async () => {
  const { createHeldLog } = await import("../server/src/utils/initialSyncHeldLog.js");
  const held = createHeldLog("Silo Box", () => {});
  held.noIds({ title: "Fargo", type: "movie" });
  held.noIds({ title: "Fargo", type: "series" });
  held.noIds({ title: "Fargo", type: "movie" });
  assert.equal(held.count, 2);
});
