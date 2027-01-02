// A watch from one server that a second server of the same type refused is retried there, and nowhere else (bug 214).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-same-type-retry-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { appendSyncHistory, loadMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { getOrCreateAuthDevice, getOrCreatePlexAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { parseDispatchTelemetry, serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { handleRetrySync, handleRetrySyncHistory } = await import("../server/src/routes/syncRetries.js");

test.after(() => db.close());

const AT = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
const TITLE = "Two Server Film";
const TMDB = "9501";
const TYPES = ["emby", "jellyfin", "plex"];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const connections = {};
for (const type of TYPES) {
  for (const place of ["home", "attic"]) {
    const name = `${type}-${place}`;
    const device = type === "plex" ? getOrCreatePlexAuthDevice({ deviceName: "Same type test" }) : getOrCreateAuthDevice(type, { deviceName: "Same type test" });
    connections[name] = saveMediaConnection({
      provider: type, authDeviceId: device.id, baseUrl: `http://${name}.test:8096`, serverId: `server-${name}`, serverName: name, remoteUserId: "user", remoteUsername: "", status: "connected", isPrimary: place === "home",
      ...(type === "plex" ? { authKind: "plex_legacy", credential: "token", serverCredential: "token", serverOwned: true } : { authKind: `${type}_user`, credential: "key" }),
    }).id;
    saveConnectionLibraryMonitoring(connections[name], { serverId: `server-${name}`, serverName: name, selectedIds: ["1"], selectedLibraries: [{ id: "1", name: "Films", type: "movie" }] });
  }
}
const nameOf = (id) => Object.keys(connections).find((name) => connections[name] === id);
const itemOn = (name) => String(700 + Object.keys(connections).indexOf(name));

let marks = [];
/** Every server holds the film under an item ID of its own, and answers nothing about the IDs of the others. */
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  const name = url.hostname.split(".")[0];
  if (!connections[name]) return json({}, 404);
  const id = itemOn(name);
  if (name.startsWith("plex")) {
    if (/scrobble/.test(url.pathname)) { marks.push(name); return new Response("", { status: 200 }); }
    const film = { type: "movie", title: TITLE, ratingKey: id, librarySectionID: "1", viewCount: 0, duration: 600_000, Guid: [{ id: `tmdb://${TMDB}` }] };
    if (/\/library\/sections$/.test(url.pathname)) return json({ MediaContainer: { Directory: [{ key: "1", type: "movie", title: "Films" }] } });
    const other = /metadata\/(\d+)/.exec(url.pathname)?.[1];
    return other && other !== id ? json({}, 404) : json({ MediaContainer: { machineIdentifier: `server-${name}`, librarySectionID: "1", Metadata: [film] } });
  }
  const other = /\/Items\/(\d+)/.exec(url.pathname)?.[1];
  if (other && other !== id) return json({}, 404);
  if (/PlayedItems/.test(url.pathname)) { marks.push(name); return json({ Played: true }); }
  if (/Ancestors/.test(url.pathname)) return json([{ Id: "1", Type: "CollectionFolder" }]);
  if (/VirtualFolders|Views/.test(url.pathname)) return json({ Items: [{ Id: "1", Name: "Films", CollectionType: "movies" }], TotalRecordCount: 1 });
  const film = { Id: id, Type: "Movie", Name: TITLE, ProviderIds: { Tmdb: TMDB }, UserData: { Played: false, PlaybackPositionTicks: 0, PlayCount: 0 } };
  return json(other ? film : { Items: [film], TotalRecordCount: 1 });
};

const sweep = async () => {
  await repo.invalidateHistoryDerivedCaches("same type test");
  await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), () => {});
};
const row = () => db.prepare("SELECT * FROM watch_history").get();
const statuses = () => Object.fromEntries(parseDispatchTelemetry(row()).targets.map((entry) => [nameOf(entry.connectionId), entry.status]));

/** A watch that came from `source`, with what each other server answered. `answers` of null: the send never finished. */
async function storeWatch(source, answers, extraTargets = []) {
  for (const table of ["watch_history", "playstate", "sync_history", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  marks = [];
  const type = source.split("-")[0];
  const media = {
    title: TITLE, type: "movie", ids: { tmdb: TMDB }, source: type, isValid: true, watched_at: AT, sourceConnectionId: connections[source], sourceServerId: `server-${source}`,
    watchProvenance: { source: type, item_id: itemOn(source), ingest_path: "webhook" },
  };
  const saved = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, type), sync_action: "watched" });
  await saved.assetPrefetch?.catch(() => null);
  await repo.upsertPlaystateForMedia(media, "watched", AT);
  const targets = Object.entries(answers || {}).map(([name, status]) => ({ target: name.split("-")[0], connectionId: connections[name], serverId: `server-${name}`, serverName: name, status }));
  targets.push(...extraTargets);
  await repo.updateWatchTelemetry(saved.id, serializeDispatchTelemetry({ origin: type, action: "watched", media: TITLE, status: answers ? "partial" : "pending", targets }));
  await appendSyncHistory({ mediaType: "movie", title: TITLE, source: type, status: "partial", details: "", action: "watched", targetStates: targets, rawPayloadDebug: { watchRecordId: saved.id, ids: { tmdb: TMDB } } });
  return saved.id;
}

async function call(handler, body) {
  const headers = { "content-type": "application/json", "x-api-key": AUTH.apiKey };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handler({ method: "POST", query: {}, body, headers, cookies: {}, get: (key) => headers[String(key).toLowerCase()] || "" }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
}

const answersFrom = (source, refused) => Object.fromEntries(Object.keys(connections).filter((name) => name !== source).map((name) => [name, name === refused ? "error" : "success"]));

for (const type of TYPES) {
  for (const [source, refused] of [[`${type}-home`, `${type}-attic`], [`${type}-attic`, `${type}-home`]]) {
    test(`a watch from ${source} that ${refused} refused is sent again to ${refused} only`, async () => {
      await storeWatch(source, answersFrom(source, refused));
      await sweep();
      assert.deepEqual(marks, [refused]);
      assert.equal(statuses()[refused], "success");
      await sweep();
      assert.deepEqual(marks, [refused], "the next sweep sends nothing");
    });
  }

  test(`a watch from ${type}-home whose send never finished reaches ${type}-attic too`, async () => {
    await storeWatch(`${type}-home`, null);
    await sweep();
    assert.deepEqual(marks.toSorted(), Object.keys(connections).filter((name) => name !== `${type}-home`).toSorted());
  });

  test(`a watch from ${type}-home with no result for ${type}-attic is not sent there`, async () => {
    const answers = answersFrom(`${type}-home`);
    delete answers[`${type}-attic`];
    await storeWatch(`${type}-home`, answers);
    await sweep();
    assert.deepEqual(marks, []);
  });
}

test("a watch from a second server that a server of another type refused is sent again", async () => {
  await storeWatch("emby-attic", answersFrom("emby-attic", "jellyfin-home"));
  await sweep();
  assert.deepEqual(marks, ["jellyfin-home"]);
});

test("Sync Activity's Retry sends the watch to the refused server of the same type", async () => {
  await storeWatch("emby-home", answersFrom("emby-home", "emby-attic"));
  await call(handleRetrySyncHistory, { id: String(db.prepare("SELECT id FROM sync_history").get().id) });
  assert.deepEqual(marks, ["emby-attic"]);
  assert.equal(statuses()["emby-attic"], "success");
});

test("Retry Sync sends the watch to the other server of the same type, not back to its source", async () => {
  const id = await storeWatch("emby-home", answersFrom("emby-home", "emby-attic"));
  await call(handleRetrySync, { id });
  assert.deepEqual(marks.toSorted(), Object.keys(connections).filter((name) => name !== "emby-home").toSorted());
});

const SIMKL_SKIP = { target: "simkl", status: "skipped", decision: "skipped_by_policy", dismissed: true, detail: "Simkl is Import only" };
const activity = () => db.prepare("SELECT status FROM sync_history ORDER BY id").get().status;

test("a retry that reaches the last refused server ends as success when the only other line is an intentional skip", async () => {
  await storeWatch("plex-home", answersFrom("plex-home", "plex-attic"), [SIMKL_SKIP]);
  await call(handleRetrySyncHistory, { id: String(db.prepare("SELECT id FROM sync_history").get().id) });
  assert.deepEqual(marks, ["plex-attic"]);
  assert.equal(activity(), "success");
  assert.equal(parseDispatchTelemetry(row()).status, "success");
});

test("the scheduled retry ends as success too, and nothing is sent again", async () => {
  await storeWatch("plex-home", answersFrom("plex-home", "plex-attic"), [SIMKL_SKIP]);
  await sweep();
  assert.equal(parseDispatchTelemetry(row()).status, "success");
  await sweep();
  assert.deepEqual(marks, ["plex-attic"]);
});
