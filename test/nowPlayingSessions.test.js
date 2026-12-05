import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-now-playing-sessions-");
const { listActiveSessions, upsertActiveSession, deleteActiveSession } = await import("../server/src/utils/activeSessions.js");
const { mergeNowPlayingSessions } = await import("../server/src/routes/nowPlayingSessions.js");

const emby = {
  source: "emby",
  connectionId: "emby-one",
  type: "movie",
  itemId: "arrival",
  title: "Arrival",
  sessionId: "session-a",
  device: "Living room",
  deviceId: "device-a",
  user: "Alice",
  progress: 20,
  offsetMs: 720_000,
  durationMs: 3_600_000,
};

function cacheRow(updatedAt, overrides = {}) {
  const session = {
    mediaId: emby.itemId,
    mediaType: "movie",
    durationMs: emby.durationMs,
    offsetMs: emby.offsetMs,
    paused: false,
    client: { deviceName: emby.device, userName: emby.user },
    raw: { Id: emby.sessionId, DeviceId: emby.deviceId },
    ...overrides,
  };
  return {
    source_platform: "emby",
    connection_id: "emby-one",
    session_id: `emby:emby-one:${session.raw.Id}`,
    title: emby.title,
    last_progress: emby.progress,
    updated_at: updatedAt,
    payload_json: JSON.stringify(session),
  };
}

async function activeRows() {
  return listActiveSessions({ includePauseTransitions: true });
}

test("Emby feed-only sessions retain pause through progress and clear it on resume", async () => {
  await upsertActiveSession({ ...emby, event: "playback.start" });
  assert.equal(mergeNowPlayingSessions([], await activeRows())[0].paused, undefined);

  await upsertActiveSession({ ...emby, event: "playback.pause" });
  const [paused] = await activeRows();
  assert.equal(mergeNowPlayingSessions([], [paused])[0].playbackState, "paused");
  await upsertActiveSession({ ...emby, event: "playback.progress" });
  const [progress] = await activeRows();
  assert.equal(progress.event, "playback.progress");
  assert.deepEqual(progress.embyPauseTransition, paused.embyPauseTransition);
  assert.equal(mergeNowPlayingSessions([], [progress])[0].paused, true);
  assert.equal((await listActiveSessions())[0].embyPauseTransition, undefined);

  await upsertActiveSession({ ...emby, event: "playback.unpause" });
  const [resumed] = mergeNowPlayingSessions([], await activeRows());
  assert.equal(resumed.playbackState, "playing");
  assert.equal(resumed.client.embyPauseTransition, undefined);
  await deleteActiveSession(emby);
  assert.deepEqual(mergeNowPlayingSessions([], await activeRows()), []);
});

test("Emby pause and start overlay the matching older poll result without overriding a newer observation", async () => {
  await upsertActiveSession({ ...emby, event: "playback.pause" });
  const [paused] = await activeRows();
  const timestamp = paused.embyPauseTransition.observedAt;
  const older = cacheRow(timestamp - 1);
  const [matched] = mergeNowPlayingSessions([older], [paused]);
  assert.equal(matched.sessionId, older.session_id);
  assert.equal(matched.paused, true);
  assert.equal(mergeNowPlayingSessions([cacheRow(timestamp + 1)], [paused])[0].paused, false);

  await upsertActiveSession({ ...emby, event: "playback.start" });
  const [started] = await activeRows();
  const stalePaused = cacheRow(started.embyPauseTransition.observedAt - 1, { paused: true });
  assert.equal(mergeNowPlayingSessions([stalePaused], [started])[0].playbackState, "playing");
  await deleteActiveSession(emby);
});

test("Emby pause does not modify another connection or an ambiguous same-title client", async () => {
  await upsertActiveSession({ ...emby, event: "playback.pause" });
  const [paused] = await activeRows();
  const older = paused.embyPauseTransition.observedAt - 1;
  const otherClient = cacheRow(older, { raw: { Id: "session-b", DeviceId: "device-b" } });
  const sessions = mergeNowPlayingSessions([otherClient, cacheRow(older)], [paused]);
  assert.equal(sessions.find((row) => row.sessionId === otherClient.session_id).paused, false);
  assert.equal(sessions.find((row) => row.sessionId.endsWith("session-a")).paused, true);

  const unknownClient = cacheRow(older, { raw: {}, client: { userName: emby.user } });
  const ambiguous = mergeNowPlayingSessions([
    unknownClient,
    { ...cacheRow(older, { raw: {}, client: {} }), session_id: "another-cached-session" },
  ], [paused]);
  assert.deepEqual(ambiguous.map((row) => row.paused), [false, false]);

  const otherConnection = { ...cacheRow(older), connection_id: "emby-two" };
  const separate = mergeNowPlayingSessions([otherConnection], [paused]);
  assert.equal(separate.find((row) => row.connectionId === "emby-two").paused, false);
  assert.equal(separate.find((row) => row.connectionId === "emby-one").paused, true);

  await upsertActiveSession({ ...emby, event: "playback.progress", sessionId: "session-b", deviceId: "device-b" });
  assert.equal((await activeRows())[0].embyPauseTransition, undefined);
  await deleteActiveSession(emby);
});

test("Emby feed pauses and resumes are exposed by the Now Playing endpoint", async () => {
  const { handleNowPlaying, handleWebhook } = await import("../server/src/routes/sync.js");
  const { feedWebhookRequest } = await import("../server/src/utils/pluginEventFeed.js");
  const { AUTH } = await import("../server/src/appConfig.js");
  const { saveConnectionLibraryMonitoring } = await import("../server/src/utils/configStore.js");
  const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
  const device = getOrCreateAuthDevice("emby", { deviceName: "Emby pause feed test" });
  const serverId = "emby-pause-feed";
  const conn = saveMediaConnection({
    provider: "emby", serverId, baseUrl: "http://emby-pause-feed.test",
    authDeviceId: device.id, remoteUserId: "alice", remoteUsername: "Alice",
    authKind: "emby_user", credential: "test-credential",
  });
  saveConnectionLibraryMonitoring(conn.id, { serverId, selectedIds: ["movies"] });
  const response = () => ({
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    send(body) { this.body = JSON.parse(body); return this; },
  });

  for (const [kind, paused] of [["pause", true], ["progress", true], ["unpause", false]]) {
    const eventResponse = response();
    await handleWebhook(feedWebhookRequest({
      Event: `playback.${kind}`,
      ServerId: serverId,
      User: { Id: "alice", Name: "Alice" },
      Item: { Id: "arrival", Name: "Arrival", Type: "Movie", RunTimeTicks: 36_000_000_000 },
      Session: { Id: "session-a", DeviceId: "device-a", DeviceName: "Living room" },
      PlaybackPositionTicks: 7_200_000_000,
      LibraryContext: { Version: 1, ServerId: serverId, ItemId: "arrival", LibraryId: "movies", ResolutionStatus: "resolved" },
    }, conn.id), eventResponse);
    assert.equal(eventResponse.body.active, true, JSON.stringify(eventResponse.body));

    const nowPlayingResponse = response();
    await handleNowPlaying({
      method: "GET", query: {}, headers: {}, get: (name) => name === "x-api-key" ? AUTH.apiKey : "",
    }, nowPlayingResponse);
    assert.equal(nowPlayingResponse.statusCode, 200);
    assert.equal(nowPlayingResponse.body.length, 1);
    assert.equal(nowPlayingResponse.body[0].paused, paused);
  }
});
