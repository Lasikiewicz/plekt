import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-manual-watch-review-multi-plex-");

const { db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const mediaConnRepo = await import("../server/src/utils/mediaConnectionRepo.js");
const configStore = await import("../server/src/utils/configStore.js");
const { invalidateLibraryMembershipCache } = await import("../server/src/utils/librarySelection.js");
const { attachNativeProviderItemId } = await import("../server/src/utils/providerItemIds.js");
const {
  enqueueManualWatchReview,
  getManualWatchReview,
  manualWatchReviewMedia,
} = await import("../server/src/utils/manualWatchReview.js");
const { handleManualWatchReview } = await import("../server/src/routes/manualWatchReview.js");

test.after(() => db.close());

const PLEX_A_URL = "http://plex-owned.test:32400";
const PLEX_B_URL = "http://plex-shared.test:32400";

function setupTwoPlexConnections() {
  db.prepare("DELETE FROM manual_watch_reviews").run();
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM playstate").run();
  db.prepare("DELETE FROM media_connections").run();
  invalidateLibraryMembershipCache();

  const device = mediaConnRepo.getOrCreatePlexAuthDevice({ deviceName: "Multi Plex Review Test" });
  const plexA = mediaConnRepo.saveMediaConnection({
    provider: "plex",
    baseUrl: PLEX_A_URL,
    serverId: "srv-home",
    serverName: "Home Plex",
    authDeviceId: device.id,
    remoteUserId: "plex-user-1",
    remoteUsername: "Owner",
    authKind: "plex_legacy",
    credential: "token-a",
    serverCredential: "token-a",
    serverOwned: true,
    isPrimary: true,
  });
  const plexB = mediaConnRepo.saveMediaConnection({
    provider: "plex",
    baseUrl: PLEX_B_URL,
    serverId: "srv-lasikie",
    serverName: "Lasikie",
    authDeviceId: device.id,
    remoteUserId: "plex-user-1",
    remoteUsername: "Owner",
    authKind: "plex_legacy",
    credential: "token-b",
    serverCredential: "token-b",
    serverOwned: false,
    isPrimary: false,
  });

  configStore.saveConnectionLibraryMonitoring(plexA.id, {
    serverId: "srv-home",
    serverName: "Home Plex",
    selectedIds: ["1"],
    selectedLibraries: [{ id: "1", name: "Movies", type: "movie" }],
  });
  configStore.saveConnectionLibraryMonitoring(plexB.id, {
    serverId: "srv-lasikie",
    serverName: "Lasikie",
    selectedIds: ["14"],
    selectedLibraries: [{ id: "14", name: "Shared Movies", type: "movie" }],
  });

  return { plexA, plexB };
}

async function postReviewAction(id, action, payload = {}) {
  const rawBody = JSON.stringify(payload);
  const req = {
    method: "POST",
    headers: { "x-api-key": AUTH.apiKey, "content-type": "application/json" },
    cookies: {},
    get(name) { return this.headers[String(name).toLowerCase()] || ""; },
    async *[Symbol.asyncIterator]() { yield Buffer.from(rawBody); },
  };
  const reply = { statusCode: 200, body: null };
  const res = {
    status(code) { reply.statusCode = code; return this; },
    set() { return this; },
    send(text) { reply.body = JSON.parse(text); return this; },
  };
  await handleManualWatchReview(req, res, `manual-watch-review/${encodeURIComponent(id)}/${action}`);
  return reply;
}

function makePlexFetchMock() {
  const calls = [];
  const fetchFn = async (input, init = {}) => {
    const url = new URL(String(input));
    const host = `${url.protocol}//${url.host}`;
    const path = url.pathname;
    calls.push({ host, path, search: url.search, method: init.method || "GET" });

    // Metadata lookups by ratingKey
    if (path === "/library/metadata/7375" && host === PLEX_A_URL) {
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{
            ratingKey: "7375",
            title: "2 Fast 2 Furious",
            type: "movie",
            year: 2003,
            librarySectionID: "1",
            Guid: [{ id: "imdb://tt0322259" }, { id: "tmdb://584" }],
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/library/metadata/47665" && host === PLEX_B_URL) {
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{
            ratingKey: "47665",
            title: "2 Fast 2 Furious",
            type: "movie",
            year: 2003,
            librarySectionID: "14",
            Guid: [{ id: "imdb://tt0322259" }, { id: "tmdb://584" }],
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path.startsWith("/library/metadata/")) {
      return new Response(JSON.stringify({ MediaContainer: { Metadata: [] } }), { status: 404 });
    }

    // Library sections
    if (path === "/library/sections") {
      const key = host === PLEX_A_URL ? "1" : "14";
      return new Response(JSON.stringify({
        MediaContainer: { Directory: [{ key, type: "movie", title: "Movies" }] },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }

    // Library/section guid lookup
    if ((path === "/library/all" || path === "/library/sections/1/all") && host === PLEX_A_URL) {
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{
            ratingKey: "7375",
            title: "2 Fast 2 Furious",
            type: "movie",
            year: 2003,
            librarySectionID: "1",
            viewCount: 0,
            Guid: [{ id: "imdb://tt0322259" }, { id: "tmdb://584" }],
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if ((path === "/library/all" || path === "/library/sections/14/all") && host === PLEX_B_URL) {
      return new Response(JSON.stringify({
        MediaContainer: {
          Metadata: [{
            ratingKey: "47665",
            title: "2 Fast 2 Furious",
            type: "movie",
            year: 2003,
            librarySectionID: "14",
            viewCount: 0,
            Guid: [{ id: "imdb://tt0322259" }, { id: "tmdb://584" }],
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }

    // Scrobble / unscrobble
    if (path === "/:/scrobble" || path === "/:/unscrobble") {
      return new Response("", { status: 200 });
    }

    return new Response(JSON.stringify({ MediaContainer: {} }), { status: 200 });
  };
  return { calls, fetchFn };
}

test("queuing a manual watch review from a non-default shared Plex preserves its connectionId and serverId", () => {
  const { plexA, plexB } = setupTwoPlexConnections();

  const media = attachNativeProviderItemId(
    {
      title: "2 Fast 2 Furious",
      type: "movie",
      source: "plex",
      itemId: "47665",
      librarySectionId: "14",
      sourceConnectionId: plexB.id,
      sourceServerId: "srv-lasikie",
      ids: { imdb: "tt0322259", tmdb: "584" },
      isValid: true,
    },
    "plex",
    "47665",
    { connectionId: plexB.id, serverId: "srv-lasikie" },
  );

  const queued = enqueueManualWatchReview(media, {
    sourceFingerprint: "plex:47665:lasikie",
    reason: "Plex reported a watched library flag without playback evidence.",
    allowWhenUnwatched: true,
  });

  assert.equal(queued.queued, true);
  assert.equal(queued.review.connectionId, plexB.id);
  assert.notEqual(queued.review.connectionId, plexA.id);
  assert.equal(queued.review.serverId, "srv-lasikie");
  assert.equal(queued.review.media.connectionId, plexB.id);
  assert.equal(queued.review.media.sourceConnectionId, plexB.id);
  assert.equal(queued.review.media.serverId, "srv-lasikie");
  assert.equal(queued.review.media.sourceServerId, "srv-lasikie");

  const reconstructed = manualWatchReviewMedia(getManualWatchReview(queued.review.id));
  assert.equal(reconstructed.connectionId, plexB.id);
  assert.equal(reconstructed.sourceConnectionId, plexB.id);
  assert.equal(reconstructed.serverId, "srv-lasikie");
  assert.equal(reconstructed.sourceServerId, "srv-lasikie");
});

test("approving a manual watch review from Plex A records source_connection_id and dispatches to sibling Plex B without echoing to Plex A", async () => {
  const { plexA, plexB } = setupTwoPlexConnections();
  const { calls, fetchFn } = makePlexFetchMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchFn;

  try {
    const media = attachNativeProviderItemId(
      {
        title: "2 Fast 2 Furious",
        type: "movie",
        source: "plex",
        itemId: "7375",
        librarySectionId: "1",
        sourceConnectionId: plexA.id,
        sourceServerId: "srv-home",
        ids: { imdb: "tt0322259", tmdb: "584" },
        isValid: true,
      },
      "plex",
      "7375",
      { connectionId: plexA.id, serverId: "srv-home" },
    );
    const queued = enqueueManualWatchReview(media, {
      sourceFingerprint: "plex:7375:home",
      allowWhenUnwatched: true,
    });

    // Simulate a pre-fix pending row whose media_json lacked connectionId/serverId
    // while row.connection_id / row.server_id held Plex A's identity.
    const rawMedia = JSON.parse(db.prepare("SELECT media_json FROM manual_watch_reviews WHERE id = ?").get(queued.review.id).media_json);
    delete rawMedia.connectionId;
    delete rawMedia.sourceConnectionId;
    delete rawMedia.serverId;
    delete rawMedia.sourceServerId;
    db.prepare("UPDATE manual_watch_reviews SET media_json = ? WHERE id = ?").run(JSON.stringify(rawMedia), queued.review.id);

    const reply = await postReviewAction(queued.review.id, "approve", { mode: "now" });
    assert.equal(reply.statusCode, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.status, "approved");

    const row = db.prepare("SELECT source_connection_id, source_server_id, sync_dispatch_json FROM watch_history WHERE id = ?").get(reply.body.watchRecordId);
    assert.equal(row.source_connection_id, plexA.id);
    assert.equal(row.source_server_id, "srv-home");

    const scrobbleCalls = calls.filter((c) => c.path === "/:/scrobble");
    assert.equal(scrobbleCalls.length, 1, `expected 1 scrobble to Plex B, got ${JSON.stringify(scrobbleCalls)}`);
    assert.equal(scrobbleCalls[0].host, PLEX_B_URL);
    assert.match(scrobbleCalls[0].search, /key=47665/);

    const dispatch = JSON.parse(row.sync_dispatch_json);
    assert.equal(dispatch.originConnectionId, plexA.id);
    const plexTargets = dispatch.targets.filter((t) => t.target === "plex");
    assert.equal(plexTargets.length, 1);
    assert.equal(plexTargets[0].connectionId, plexB.id);
    assert.equal(plexTargets[0].status, "success");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("approving a manual watch review from shared Plex B resolves library membership against Plex B (no 409) and dispatches to Plex A", async () => {
  const { plexA, plexB } = setupTwoPlexConnections();
  const { calls, fetchFn } = makePlexFetchMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchFn;

  try {
    // Omit librarySectionId so resolveItemLibraryMembership must fetch metadata
    // from Plex B (47665 only exists on Plex B, returns 404 on Plex A).
    const media = attachNativeProviderItemId(
      {
        title: "2 Fast 2 Furious",
        type: "movie",
        source: "plex",
        itemId: "47665",
        sourceConnectionId: plexB.id,
        sourceServerId: "srv-lasikie",
        ids: { imdb: "tt0322259", tmdb: "584" },
        isValid: true,
      },
      "plex",
      "47665",
      { connectionId: plexB.id, serverId: "srv-lasikie" },
    );
    const queued = enqueueManualWatchReview(media, {
      sourceFingerprint: "plex:47665:lasikie-approve",
      allowWhenUnwatched: true,
    });
    assert.equal(queued.review.connectionId, plexB.id);

    const reply = await postReviewAction(queued.review.id, "approve", { mode: "now" });
    assert.equal(reply.statusCode, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.status, "approved");

    // Library membership metadata lookup must have targeted Plex B, not Plex A
    const metaCalls = calls.filter((c) => c.path === "/library/metadata/47665");
    assert.ok(metaCalls.some((c) => c.host === PLEX_B_URL), "expected metadata lookup on Plex B");
    assert.ok(!metaCalls.some((c) => c.host === PLEX_A_URL), "must not query Plex B ratingKey on Plex A");

    const row = db.prepare("SELECT source_connection_id, source_server_id, sync_dispatch_json FROM watch_history WHERE id = ?").get(reply.body.watchRecordId);
    assert.equal(row.source_connection_id, plexB.id);
    assert.equal(row.source_server_id, "srv-lasikie");

    const scrobbleCalls = calls.filter((c) => c.path === "/:/scrobble");
    assert.equal(scrobbleCalls.length, 1, `expected 1 scrobble to Plex A, got ${JSON.stringify(scrobbleCalls)}`);
    assert.equal(scrobbleCalls[0].host, PLEX_A_URL);
    assert.match(scrobbleCalls[0].search, /key=7375/);

    const dispatch = JSON.parse(row.sync_dispatch_json);
    assert.equal(dispatch.originConnectionId, plexB.id);
    const plexTargets = dispatch.targets.filter((t) => t.target === "plex");
    assert.equal(plexTargets.length, 1);
    assert.equal(plexTargets[0].connectionId, plexA.id);
    assert.equal(plexTargets[0].status, "success");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("dismissing a manual watch review from shared Plex B checks Plex B library membership and unmarks both Plex servers without leaking ratingKeys", async () => {
  const { plexB } = setupTwoPlexConnections();
  const { calls, fetchFn } = makePlexFetchMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchFn;

  try {
    const media = attachNativeProviderItemId(
      {
        title: "2 Fast 2 Furious",
        type: "movie",
        source: "plex",
        itemId: "47665",
        sourceConnectionId: plexB.id,
        sourceServerId: "srv-lasikie",
        ids: { imdb: "tt0322259", tmdb: "584" },
        isValid: true,
      },
      "plex",
      "47665",
      { connectionId: plexB.id, serverId: "srv-lasikie" },
    );
    const queued = enqueueManualWatchReview(media, {
      sourceFingerprint: "plex:47665:lasikie-dismiss",
      allowWhenUnwatched: true,
    });

    const reply = await postReviewAction(queued.review.id, "dismiss");
    assert.equal(reply.statusCode, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.status, "dismissed");

    const unscrobbleCalls = calls.filter((c) => c.path === "/:/unscrobble");
    const plexAUnscrobbles = unscrobbleCalls.filter((c) => c.host === PLEX_A_URL);
    const plexBUnscrobbles = unscrobbleCalls.filter((c) => c.host === PLEX_B_URL);
    assert.ok(plexAUnscrobbles.length >= 1, `expected unscrobble on Plex A, got ${JSON.stringify(unscrobbleCalls)}`);
    assert.ok(plexBUnscrobbles.length >= 1, `expected unscrobble on Plex B, got ${JSON.stringify(unscrobbleCalls)}`);
    assert.ok(plexAUnscrobbles.every((c) => /key=7375\b/.test(c.search)), `expected Plex A key=7375 only, got ${JSON.stringify(plexAUnscrobbles)}`);
    assert.ok(plexBUnscrobbles.every((c) => /key=47665\b/.test(c.search)), `expected Plex B key=47665 only, got ${JSON.stringify(plexBUnscrobbles)}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
