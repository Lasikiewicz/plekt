import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-tracker-snapshot-writes-");
const { db } = await import("../server/src/db.js");
const trackers = await import("../server/src/utils/trackerConnectionRepo.js");
const { trackerMediaIdentityKeys, trackerMediaKey } = await import("../server/src/utils/traktClient.js");
const { exportCollectionPage, fullBackupJsonChunks, getFullBackup, importCollectionBatch } = await import("../server/src/utils/backup.js");
const { MIGRATIONS_FROM_64 } = await import("../server/src/migrationsFrom64.js").then((module) => ({ MIGRATIONS_FROM_64: Object.values(module).find(Array.isArray) }));

const HOUR = 60 * 60_000;
const realNow = Date.now;
let clock = Date.parse("2026-12-01T00:00:00Z");
test.beforeEach(() => {
  Date.now = () => clock;
  for (const table of ["tracker_item_state", "tracker_connections"]) db.prepare(`DELETE FROM ${table}`).run();
});
test.afterEach(() => { Date.now = realNow; });
test.after(() => db.close());

const connect = (provider, remoteUserId = "user-1") => trackers.saveTrackerConnection({ provider, clientId: "client", clientSecret: "secret", remoteUserId, accessToken: "access", refreshToken: "refresh", baselineComplete: true });
const movie = (id) => ({ type: "movie", title: `Movie ${id}`, ids: { tmdb: String(id) } });
const item = (media, watchedAt = 1_000) => ({ mediaKey: trackerMediaKey(media), media, watchedAt });
const snapshotAt = (provider = "trakt") => db.prepare("SELECT last_snapshot_at FROM tracker_connections WHERE provider=?").pluck().get(provider);
const ownTimes = () => db.prepare("SELECT last_seen_at FROM tracker_item_state ORDER BY media_key").pluck().all();

// Counts every row SQLite inserts, updates or deletes in the table, whatever statement does it.
db.exec(`CREATE TEMP TABLE item_writes (media_key TEXT);
  CREATE TEMP TRIGGER item_insert AFTER INSERT ON main.tracker_item_state BEGIN INSERT INTO item_writes VALUES (NEW.media_key); END;
  CREATE TEMP TRIGGER item_update AFTER UPDATE ON main.tracker_item_state BEGIN INSERT INTO item_writes VALUES (NEW.media_key); END;
  CREATE TEMP TRIGGER item_delete AFTER DELETE ON main.tracker_item_state BEGIN INSERT INTO item_writes VALUES (OLD.media_key); END;`);
function writtenBy(run) {
  db.prepare("DELETE FROM item_writes").run();
  run();
  return db.prepare("SELECT media_key FROM item_writes ORDER BY media_key").pluck().all();
}

// The function as it was up to 2.8.0: delete every row, insert every row.
function replaceEverything(name, items) {
  const timestamp = Date.now();
  db.transaction(() => {
    const previousRows = db.prepare("SELECT * FROM tracker_item_state WHERE provider=?").all(name);
    const previous = new Map(previousRows.map((row) => [row.media_key, row]));
    const previousByIdentity = new Map();
    for (const row of previousRows) {
      for (const identity of trackerMediaIdentityKeys(JSON.parse(row.media_json))) {
        const current = previousByIdentity.get(identity);
        if (!current || Number(row.last_outbound_at || 0) > Number(current.last_outbound_at || 0)) previousByIdentity.set(identity, row);
      }
    }
    db.prepare("DELETE FROM tracker_item_state WHERE provider=?").run(name);
    const insert = db.prepare("INSERT INTO tracker_item_state (provider,media_key,media_json,remote_watched_at,last_seen_at,last_outbound_state,last_outbound_at,last_outbound_intent_id) VALUES (?,?,?,?,?,?,?,?)");
    for (const entry of items) {
      if (!entry.mediaKey) continue;
      const old = [previous.get(entry.mediaKey), ...trackerMediaIdentityKeys(entry.media).map((identity) => previousByIdentity.get(identity))]
        .filter(Boolean).sort((a, b) => Number(b.last_outbound_at || 0) - Number(a.last_outbound_at || 0))[0];
      insert.run(name, entry.mediaKey, JSON.stringify(entry.media), entry.watchedAt || null, timestamp, old?.last_outbound_state || null, old?.last_outbound_at || null, old?.last_outbound_intent_id || null);
    }
  })();
}

function seededRandom(seed) {
  let state = seed;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}

test("random checks, outbound writes, key changes, removals and held items end in the same state as rewriting everything", () => {
  for (let seed = 1; seed <= 8; seed += 1) {
    db.prepare("DELETE FROM tracker_item_state").run();
    connect("trakt"); // the new function; the reference runs on rows stored under "simkl", which has no connection here
    const random = seededRandom(seed);
    const chance = (value) => random() < value;
    const world = new Map();
    // The same title known by one id or several, so its preferred key changes.
    const mediaFor = (id) => {
      const ids = { ...(chance(0.7) ? { tmdb: String(id) } : {}), ...(chance(0.5) ? { imdb: `tt${id}` } : {}) };
      if (!Object.keys(ids).length) ids.tmdb = String(id);
      return id % 2 ? { type: "movie", title: `Movie ${id}`, ids } : { type: "episode", title: "Show", showTitle: "Show", season: 1, episode: id, ids: { ...ids, tvdb: "900" } };
    };
    for (let step = 0; step < 150; step += 1) {
      clock += Math.floor(random() * 3 * HOUR);
      const roll = random();
      if (roll < 0.25) {
        const entries = Array.from({ length: 1 + Math.floor(random() * 3) }, () => {
          const media = mediaFor(1 + Math.floor(random() * 30));
          return { mediaKey: trackerMediaKey(media), media, state: chance(0.5) ? "watched" : "unwatched" };
        });
        for (const provider of ["trakt", "simkl"]) trackers.recordTrackerOutboundBatch(provider, entries);
      } else if (roll < 0.35) {
        const media = mediaFor(1 + Math.floor(random() * 30));
        for (const provider of ["trakt", "simkl"]) db.prepare(`INSERT INTO tracker_item_state (provider,media_key,media_json,last_seen_at,last_outbound_intent_id) VALUES (?,?,?,?,?)
          ON CONFLICT(provider,media_key) DO UPDATE SET last_outbound_intent_id=excluded.last_outbound_intent_id`).run(provider, trackerMediaKey(media), JSON.stringify(media), clock, `intent-${step}`);
      } else {
        for (let change = Math.floor(random() * 4); change > 0; change -= 1) {
          const id = 1 + Math.floor(random() * 30);
          if (chance(0.3)) world.delete(id);
          else world.set(id, item(mediaFor(id), chance(0.15) ? null : Math.floor(random() * 1e12)));
        }
        const held = trackers.listTrackerItemStates("trakt").filter(() => chance(0.1)).map((row) => ({ mediaKey: row.mediaKey, media: row.media, watchedAt: row.remoteWatchedAt }));
        const items = [...new Map([...world.values(), ...held].map((entry) => [entry.mediaKey, entry])).values()].sort(() => random() - 0.5);
        trackers.replaceTrackerSnapshot("trakt", items);
        replaceEverything("simkl", items);
      }
      const state = (provider) => trackers.listTrackerItemStates(provider).map(({ provider: _provider, lastSeenAt, ...row }) => ({ ...row, lastSeenAt: row.remoteWatchedAt ? lastSeenAt : "unused" }));
      // Includes the last-seen time of every row an unwatch can come from, which is what decision 80 measures.
      assert.deepEqual(state("trakt"), state("simkl"), `seed ${seed}, step ${step}`);
    }
  }
});

test("a check that finds nothing new writes no item rows, and a change writes only its own row", () => {
  connect("trakt");
  const items = Array.from({ length: 50 }, (_, index) => item(movie(100 + index)));
  trackers.replaceTrackerSnapshot("trakt", items);
  clock += HOUR;
  assert.deepEqual(writtenBy(() => trackers.replaceTrackerSnapshot("trakt", items)), []);
  const reordered = items.map(({ media, ...rest }) => ({ ...rest, media: { ids: media.ids, title: media.title, type: media.type } }));
  assert.deepEqual(writtenBy(() => trackers.replaceTrackerSnapshot("trakt", reordered)), [], "the order of fields is not a change");
  assert.equal(snapshotAt(), clock, "the time of the check is still saved");
  assert.ok(trackers.listTrackerItemStates("trakt").every((row) => row.lastSeenAt === clock));

  const changed = [item(movie(100), 2_000), ...items.slice(2), item(movie(999))];
  assert.deepEqual(writtenBy(() => trackers.replaceTrackerSnapshot("trakt", changed)), ["movie:tmdb:100", "movie:tmdb:101", "movie:tmdb:999"]);
  assert.equal(trackers.listTrackerItemStates("trakt").length, 50);
});

test("after the upgrade the last good check is still the one the rows recorded", () => {
  connect("trakt");
  trackers.replaceTrackerSnapshot("trakt", [item(movie(1))]);
  const checkedAt = clock;
  db.exec("ALTER TABLE tracker_connections DROP COLUMN last_snapshot_at");
  const migration = MIGRATIONS_FROM_64.find(({ id }) => id === 94);
  migration.up(db); migration.up(db);
  clock += 30 * HOUR;
  trackers.updateTrackerConnectionStatus("trakt", { lastPolledAt: clock, lastError: "offline" });
  assert.equal(trackers.listTrackerItemStates("trakt")[0].lastSeenAt, checkedAt);
  trackers.replaceTrackerSnapshot("trakt", [item(movie(1))]);
  assert.equal(trackers.listTrackerItemStates("trakt")[0].lastSeenAt, clock);
});

test("a backup saves the real last-seen times, and restoring it does not make old rows look freshly checked", () => {
  connect("trakt");
  const items = [item(movie(1)), item(movie(2))];
  trackers.replaceTrackerSnapshot("trakt", items);
  clock += 40 * HOUR;
  trackers.replaceTrackerSnapshot("trakt", items);
  const backedUpAt = clock;
  assert.notEqual(ownTimes()[0], backedUpAt, "the rows themselves were not rewritten");
  const documents = getFullBackup().collections.trackerItemState;
  for (const copy of [documents, exportCollectionPage("trackerItemState").documents, JSON.parse([...fullBackupJsonChunks()].join("")).collections.trackerItemState]) {
    assert.deepEqual(copy.map(({ data }) => data.last_seen_at), [backedUpAt, backedUpAt]);
  }
  // Two days of good checks later, one title comes back from the backup; the other stays as it was.
  clock += 48 * HOUR;
  trackers.replaceTrackerSnapshot("trakt", items);
  const checkedAt = clock;
  clock += HOUR;
  importCollectionBatch("trackerItemState", documents.slice(0, 1));
  assert.deepEqual(trackers.listTrackerItemStates("trakt").map((row) => row.lastSeenAt), [backedUpAt, checkedAt]);
  importCollectionBatch("trackerItemState", documents, { reset: true });
  assert.deepEqual(trackers.listTrackerItemStates("trakt").map((row) => row.lastSeenAt), [backedUpAt, backedUpAt]);
  trackers.replaceTrackerSnapshot("trakt", items);
  assert.deepEqual(trackers.listTrackerItemStates("trakt").map((row) => row.lastSeenAt), [clock, clock], "the next good check covers them again");
});

test("another account or a reconnect starts without the old check time; the same account keeps it", () => {
  connect("trakt");
  trackers.replaceTrackerSnapshot("trakt", [item(movie(1))]);
  connect("trakt");
  assert.equal(snapshotAt(), clock);
  connect("trakt", "user-2");
  assert.equal(snapshotAt(), null);
  assert.equal(trackers.listTrackerItemStates("trakt").length, 0);
  trackers.replaceTrackerSnapshot("trakt", [item(movie(1))]);
  trackers.deleteTrackerConnection("trakt");
  connect("trakt");
  assert.equal(snapshotAt(), null);
});
