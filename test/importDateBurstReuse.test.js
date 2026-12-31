import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-import-date-burst-reuse-");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const { listImportDateBursts, MIN_BURST_SIZE } = await import("../server/src/utils/importDateBursts.js");
const { isImportDayDate } = await import("../server/src/utils/unknownWatchDate.js");
const { withoutHistoryRowTriggers } = await import("../server/src/utils/bulkHistoryWrite.js");
test.after(() => db.close());

let seed = 3;
const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) / 2 ** 24; };
const pick = (list) => list[Math.floor(random() * list.length)];

// Every row whose stored date is its own creation day, then the exact rule: what the list must say.
function reference() {
  const byId = new Map();
  const rows = db.prepare(`SELECT * FROM watch_history WHERE sync_action NOT IN ('unwatched', 'unplayed')
    AND substr(watched_at, 1, 10) = strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') ORDER BY rowid`).all();
  for (const row of rows.filter(isImportDayDate)) {
    const id = `${row.source}|${row.watched_at.slice(0, 10)}`;
    if (!byId.has(id)) byId.set(id, { id, source: row.source, day: row.watched_at.slice(0, 10), count: 0, movies: 0, episodes: 0, sample: [] });
    const burst = byId.get(id);
    burst.count += 1;
    burst[row.media_type === "episode" ? "episodes" : "movies"] += 1;
    if (burst.sample.length < 3) burst.sample.push(row.title);
  }
  return [...byId.values()].filter((burst) => burst.count >= MIN_BURST_SIZE).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

const DAY = Date.parse("2025-03-04T10:00:00.000Z");
const SOURCES = ["silo_import", "trakt_import", "plex", "emby", "managed_profile_import", "_IMPORT", "silo_import_old", null];
const PROVENANCES = [null, "", "not json", "{}", '{"ingest_path":"historical_import"}', '{"ingest_path":"historical\\u005fimport"}', '{"note":"historical_import"}', '{"ingest_path":["historical_import"]}', '{"ingest_path":"live_session"}'];
const DATES = ["2025-03-04T00:00:00.000Z", "2025-03-04T23:59:59.000Z", "2025-03-04T23:30:00-05:00", "2025-03-05T00:30:00+02:00", "2025-03-04", "2025-03-03T12:00:00.000Z", "", "soon", null];
const values = () => [`Title ${Math.floor(random() * 1e6)}`, pick(["movie", "episode"]), pick([...Array(12).fill(DATES[0]), ...DATES]), pick([...Array(8).fill("silo_import"), ...SOURCES]),
  pick(["watched", "watched", "watched", "watched", "unwatched", "Unwatched", "", null]), pick(PROVENANCES), pick([DAY, DAY, DAY, DAY, DAY + 86_400_000, 0, null]), DAY];
const insert = db.prepare("INSERT INTO watch_history (id, title, media_type, watched_at, source, sync_action, watch_provenance, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
const change = db.prepare("UPDATE watch_history SET title = ?, media_type = ?, watched_at = ?, source = ?, sync_action = ?, watch_provenance = ?, created_at = ?, updated_at = ? WHERE id = ?");
const remove = db.prepare("DELETE FROM watch_history WHERE id = ?");

test("the list always equals a full look at the history, through every kind of change", () => {
  let next = 0;
  const add = () => insert.run(`row-${next++}`, ...values());
  const any = () => `row-${Math.floor(random() * next)}`;
  for (let i = 0; i < 150; i += 1) add();
  let seen = 0;
  const changes = [
    add,
    () => change.run(...values(), any()),
    () => remove.run(any()),
    () => { for (let i = 0; i < 12; i += 1) add(); },
    () => db.transaction(() => withoutHistoryRowTriggers(db, () => db.prepare("UPDATE watch_history SET source = 'plex' WHERE rowid % 9 = 4").run()))(),
    () => db.prepare("DELETE FROM live_change_events WHERE id < (SELECT MAX(id) FROM live_change_events)").run(),
    () => db.prepare("UPDATE watch_history SET title = title || '!' WHERE source = 'emby'").run(),
  ];
  for (let step = 0; step < 400; step += 1) {
    pick(changes)();
    bumpDataVersion("test");
    const bursts = listImportDateBursts();
    assert.deepEqual(bursts, reference(), `step ${step}`);
    seen += bursts.length;
  }
  assert.ok(seen > 200, "the walk must keep meeting bursts");
});

test("a change to other plays keeps the list, a change to one of its own makes a new one", () => {
  db.exec("DELETE FROM watch_history");
  for (let i = 0; i < MIN_BURST_SIZE; i += 1) insert.run(`burst-${i}`, `B${i}`, "movie", DATES[0], "silo_import", "watched", null, DAY, DAY);
  bumpDataVersion("test");
  const before = listImportDateBursts();
  assert.equal(before[0].count, MIN_BURST_SIZE);
  insert.run("live", "Live", "movie", DATES[0], "plex", "watched", null, DAY, DAY);
  bumpDataVersion("test");
  assert.strictEqual(listImportDateBursts(), before);
  remove.run("burst-0");
  bumpDataVersion("test");
  assert.deepEqual(listImportDateBursts(), []);
});

test("the source prefilter sees an import suffix after an embedded NUL", () => {
  db.exec("DELETE FROM watch_history");
  for (let i = 0; i < MIN_BURST_SIZE; i += 1) {
    insert.run(`nul-${i}`, `B${i}`, "movie", DATES[0], "old\0silo_import", "watched", null, DAY, DAY);
  }
  bumpDataVersion("test");
  assert.equal(reference().length, 1);
  assert.deepEqual(listImportDateBursts(), reference());
});
