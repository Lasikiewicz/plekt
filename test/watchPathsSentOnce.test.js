// Webhook watches, progress completions, date edits and Retry Sync save their results by connection, so the pending sweep
// sends nothing again (bug 211). Manual marks are covered by manualMarksSentOnce.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-paths-once-");
process.env.WATCHED_PLAYED_SYNC_ENABLED = "true";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { loadMediaConfig, saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
const { createLoopStore } = await import("../server/src/utils/loopStore.js");
const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { syncPendingManualDispatches } = await import("../server/src/utils/syncDispatchQueue.js");
const { parseDispatchTelemetry, serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { handleWebhook } = await import("../server/src/routes/sync.js");
const { handlePlaybackProgressWatch } = await import("../server/src/routes/progressSync.js");
const { handleUpdateWatchDates, propagateWatchDateRemoval } = await import("../server/src/routes/media.js");
const { handleRetrySync, handleRetrySyncHistory } = await import("../server/src/routes/syncRetries.js");

test.after(() => db.close());

const AT = "2026-08-11T12:00:00.000Z";
const FILM = { Id: "item-film", Type: "Movie", Name: "Path Film", ProviderIds: { Tmdb: "9201" } };
const EPISODES = [1, 2, 3].map((n) => ({ Id: `item-e${n}`, Type: "Episode", Name: `Part ${n}`, SeriesName: "Path Show", SeriesId: "item-show", ParentIndexNumber: 1, IndexNumber: n, ProviderIds: { Tvdb: `930${n}` } }));
const SHOW = { Id: "item-show", Type: "Series", Name: "Path Show", ProviderIds: { Tvdb: "9300" } };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const connections = {};
const SERVERS = { jellyfin: "jellyfin", emby: "emby", attic: "emby" };
for (const [name, provider] of Object.entries(SERVERS)) {
  connections[name] = saveMediaConnection({
    provider, authDeviceId: getOrCreateAuthDevice(provider, { deviceName: "Paths once test" }).id, baseUrl: `http://${name}.test:8096`, serverId: `server-${name}`, serverName: `Home ${name}`,
    remoteUserId: "user", remoteUsername: "viewer", authKind: `${provider}_user`, credential: "key", status: "connected", isPrimary: name === provider,
  }).id;
  saveConnectionLibraryMonitoring(connections[name], {
    serverId: `server-${name}`, serverName: `Home ${name}`, selectedIds: ["1", "2"], selectedLibraries: [{ id: "1", name: "Films", type: "movie" }, { id: "2", name: "Shows", type: "tv" }],
  });
}

let marks = {};
let onMark = async () => {};
/** One Jellyfin and two Emby servers holding the film and the show. Counts the watched marks per server and item. */
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url || input));
  const name = url.hostname.split(".")[0];
  if (!connections[name]) return json({}, 404);
  const played = name === "jellyfin";
  const view = (item) => ({ ...item, UserData: { Played: played, PlaybackPositionTicks: 0, PlayCount: played ? 1 : 0 } });
  const marked = /PlayedItems\/(item-\w+)/.exec(url.pathname)?.[1];
  if (marked) {
    const key = `${name} ${marked}`;
    marks[key] = (marks[key] || 0) + 1;
    await onMark(marked);
    return json({ Played: true });
  }
  if (/Ancestors/.test(url.pathname)) return json([{ Id: /item-film/.test(url.pathname) ? "1" : "2", Type: "CollectionFolder" }]);
  if (/VirtualFolders|Views/.test(url.pathname)) return json({ Items: [{ Id: "1", Name: "Films", CollectionType: "movies" }, { Id: "2", Name: "Shows", CollectionType: "tvshows" }], TotalRecordCount: 2 });
  const all = [FILM, SHOW, ...EPISODES];
  const one = /\/Items\/(item-\w+)/.exec(url.pathname)?.[1];
  if (one) return json(view(all.find((item) => item.Id === one)));
  const types = url.searchParams.get("IncludeItemTypes") || "";
  const items = (/\/Episodes$/.test(url.pathname) ? EPISODES : all.filter((item) => !types || types.split(",").includes(item.Type))).map(view);
  return json({ Items: items, TotalRecordCount: items.length });
};

async function call(handler, body, headers = {}) {
  const all = { "content-type": "application/json", "x-api-key": AUTH.apiKey, "x-plekt-webhook-secret": AUTH.webhookSecret, ...headers };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, set() { return this; }, send(text) { this.body = JSON.parse(text); return this; } };
  await handler({ method: "POST", query: {}, body, headers: all, cookies: {}, get: (name) => all[String(name).toLowerCase()] || "" }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
}

async function sweep() {
  await repo.invalidateHistoryDerivedCaches("paths once test");
  await syncPendingManualDispatches(await loadMediaConfig(), createLoopStore(), () => {});
}

function reset() {
  for (const table of ["watch_history", "playstate", "playback_progress", "sync_history", "loop_keys"]) db.prepare(`DELETE FROM ${table}`).run();
  marks = {};
  onMark = async () => {};
}

/** Runs a sweep while the first mark of `item` (any, if left out) is still being sent. The limit is for a sweep that sends the same title and waits for it. */
function sweepDuringFirstMark(item) {
  let swept = null;
  onMark = async (marked) => {
    if (swept || (item && marked !== item)) return;
    swept = sweep();
    await Promise.race([swept, new Promise((resolve) => { setTimeout(resolve, 2000); })]);
  };
  return () => swept;
}

const settled = async (ready) => {
  for (let turn = 0; turn < 250 && !ready(); turn += 1) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.ok(ready(), "the results were saved");
};
const rows = () => db.prepare("SELECT * FROM watch_history ORDER BY episode").all();
const sentIds = (row) => parseDispatchTelemetry(row).targets.map((entry) => entry.connectionId).filter(Boolean).sort();
const sent = (names, items = [FILM]) => ({
  marks: Object.fromEntries(names.flatMap((name) => items.map((item) => [`${name} ${item.Id}`, 1]))),
});
const ids = (names) => names.map((name) => connections[name]).sort();
const ALL = Object.keys(SERVERS);
const EMBYS = ["emby", "attic"];

/** One stored watch of the film, whose lines say what each server answered last time. */
async function storeFilm(status, { source = "manual", dispatch = "partial" } = {}) {
  const media = { title: FILM.Name, type: "movie", ids: { tmdb: FILM.ProviderIds.Tmdb }, source, isValid: true, watched_at: AT };
  const saved = await repo.insertWatchRecord({ ...repo.mediaToWatchRecord(media, source), sync_action: "watched" });
  await saved.assetPrefetch?.catch(() => null);
  await repo.upsertPlaystateForMedia(media, "watched", AT);
  const targets = Object.entries(status).map(([name, state]) => ({ target: SERVERS[name], connectionId: connections[name], serverName: `Home ${name}`, status: state }));
  await repo.updateWatchTelemetry(saved.id, serializeDispatchTelemetry({ origin: source, action: "watched", media: FILM.Name, status: dispatch, targets }));
  return saved.id;
}

const webhook = (Item, extra = {}) => ({
  ServerId: "server-jellyfin", NotificationType: "PlaybackStop", PlayedToCompletion: true, UserId: "user",
  LibraryContext: { Version: 1, ServerId: "server-jellyfin", ItemId: Item.Id, LibraryId: Item.Type === "Movie" ? "1" : "2", ResolutionStatus: "resolved" }, Item, ...extra,
});

const PATHS = {
  "a webhook watch": { send: () => call(handleWebhook, webhook(FILM)), ...sent(EMBYS), ids: ids(EMBYS) },
  "a webhook for a file with three episodes": {
    send: () => call(handleWebhook, webhook({ ...EPISODES[0], IndexNumberEnd: 3 })),
    sweepAt: "item-e2",
    ...sent(EMBYS, EPISODES), ids: ids(EMBYS),
  },
  "a webhook for a whole show": {
    send: () => call(handleWebhook, webhook(SHOW)),
    ...sent(EMBYS, EPISODES), ids: ids(EMBYS),
  },
  "a progress completion": {
    send: () => {
      db.prepare("INSERT INTO playback_progress (media_key, title, media_type, source, tmdb_id, position_ms, duration_ms, progress, updated_at) VALUES ('movie:tmdb:9201', ?, 'movie', 'jellyfin', '9201', 120000, 600000, 20, ?)").run(FILM.Name, Date.now());
      return call(handlePlaybackProgressWatch, { media_key: "movie:tmdb:9201" });
    },
    ...sent(ALL), ids: ids(ALL),
  },
  "a date edit": {
    before: () => storeFilm({ jellyfin: "error", emby: "error", attic: "error" }),
    send: async (id) => {
      const previous = rows()[0].sync_dispatch_json;
      await call(handleUpdateWatchDates, { updates: [{ id, watched_at: "2026-08-12T12:00:00.000Z" }] });
      await settled(() => rows()[0].sync_dispatch_json !== previous);
    },
    ...sent(ALL), ids: ids(ALL),
  },
  "a watch date removal": {
    before: () => storeFilm({}, { dispatch: "pending" }),
    send: async () => { const [row] = rows(); await propagateWatchDateRemoval(row, { ...row, id: "removed", watched_at: "2026-08-10T12:00:00.000Z" }); },
    ...sent(ALL), ids: ids(ALL),
  },
  "Retry Sync": {
    before: () => storeFilm({ jellyfin: "error", emby: "error", attic: "error" }),
    send: (id) => call(handleRetrySync, { id }),
    ...sent(ALL), ids: ids(ALL),
  },
  "Retry Sync on a queued watch": {
    before: () => storeFilm({ jellyfin: "success", emby: "error", attic: "error" }),
    send: (id) => call(handleRetrySyncHistory, { id: `queued:${id}` }),
    ...sent(EMBYS), ids: ids(ALL),
  },
};

for (const [name, path] of Object.entries(PATHS)) {
  test(`${name} is not sent again by the next sweep`, async () => {
    reset();
    const id = await path.before?.();
    await path.send(id);
    assert.deepEqual(marks, path.marks);
    for (const row of rows()) assert.match(row.sync_dispatch_telemetry, /Emby \[Home emby\] status: success/);
    await sweep();
    assert.deepEqual(marks, path.marks, "the sweep sends nothing again");
    for (const row of rows()) assert.deepEqual(sentIds(row), path.ids);
  });

  test(`${name} is left alone by a sweep that runs while it is being sent`, async () => {
    reset();
    const id = await path.before?.();
    const swept = sweepDuringFirstMark(path.sweepAt);
    await path.send(id);
    await swept();
    assert.deepEqual(marks, path.marks);
  });
}
