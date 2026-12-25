import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-recent-mark-evidence-");
const { db } = await import("../server/src/db.js");
const { setRuntimeState } = await import("../server/src/utils/configStore.js");
const { enqueueManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");
const { syncRecentlyWatchedFromEmby, syncRecentlyWatchedFromJellyfin } = await import("../server/src/utils/recentWatchImport.js");

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const MINUTE = 60_000;
let nextId = 900100;

for (const [provider, sync] of [["emby", syncRecentlyWatchedFromEmby], ["jellyfin", syncRecentlyWatchedFromJellyfin]]) {
  const connectionId = `${provider}-a`;
  const config = { connections: Object.fromEntries([connectionId, `${provider}-b`].map((id) => [id, {
    connectionId: id, provider, baseUrl: `http://${id}.test`, accessToken: "test", apiKey: "test", userId: "test", remoteUserId: "test", serverId: `server-${id}`,
  }])) };
  const setup = async (t, { state = "", playedMsAgo }) => {
    const tmdb = String(nextId += 1);
    const film = { type: "movie", title: `Film ${tmdb}`, ids: { tmdb }, source: provider, itemId: `item-${tmdb}`, isValid: true };
    const server = { playedMsAgo };
    t.mock.method(globalThis, "fetch", async (input) => {
      const items = new URL(input).hostname === `${connectionId}.test`
        ? [{ Type: "Movie", Name: film.title, Id: film.itemId, ProviderIds: { Tmdb: tmdb }, UserData: { Played: true, PlayCount: 1, LastPlayedDate: iso(server.playedMsAgo) } }] : [];
      return Response.json({ Items: items, TotalRecordCount: items.length });
    });
    await setRuntimeState({ pluginEventFeeds: state ? { [connectionId]: { state } } : {} });
    return {
      server,
      mark: (from = connectionId) => enqueueManualWatchReview({ ...film, event: "item.markplayed", playedFlagOnly: true, sourceConnectionId: from }, { connectionId: from, reopenApproved: true }),
      scan: async () => {
        await sync(config, { get: async () => null, put: async () => {} }, () => {}, null, { excludedConnectionIds: [`${provider}-b`] });
        return {
          watched: db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE tmdb_id = ?").get(tmdb).n,
          review: db.prepare("SELECT status FROM manual_watch_reviews WHERE title = ?").get(film.title)?.status,
        };
      },
      feed: (next) => setRuntimeState({ pluginEventFeeds: { [connectionId]: { state: next } } }),
    };
  };

  test(`${provider}: a title marked by hand waits for its review, and a later play still counts`, async (t) => {
    const film = await setup(t, { playedMsAgo: 5 * MINUTE });
    film.mark();
    assert.deepEqual(await film.scan(), { watched: 0, review: "pending" });
    db.prepare("UPDATE manual_watch_reviews SET updated_at = ? WHERE status = 'pending'").run(Date.now() - 60 * MINUTE);
    assert.equal((await film.scan()).watched, 1);
  });

  test(`${provider}: a review from another server does not hold back this server's play`, async (t) => {
    const film = await setup(t, { playedMsAgo: 5 * MINUTE });
    film.mark(`${provider}-b`);
    assert.equal((await film.scan()).watched, 1);
  });

  test(`${provider}: while the event feed is behind, a recent date waits for it`, async (t) => {
    const film = await setup(t, { state: "error", playedMsAgo: 5 * MINUTE });
    assert.equal((await film.scan()).watched, 0);
    film.mark();
    await film.feed("connected");
    assert.deepEqual(await film.scan(), { watched: 0, review: "pending" });
  });

  test(`${provider}: a play the feed can no longer report is imported`, async (t) => {
    const film = await setup(t, { state: "error", playedMsAgo: 16 * MINUTE });
    assert.equal((await film.scan()).watched, 1);
  });

  test(`${provider}: with the feed connected only the last minute waits, and without a feed nothing does`, async (t) => {
    const film = await setup(t, { state: "connected", playedMsAgo: 20_000 });
    assert.equal((await film.scan()).watched, 0);
    film.server.playedMsAgo = 2 * MINUTE;
    assert.equal((await film.scan()).watched, 1);
    const plain = await setup(t, { playedMsAgo: 20_000 });
    assert.equal((await plain.scan()).watched, 1);
  });
}
