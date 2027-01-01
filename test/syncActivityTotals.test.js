import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-activity-totals-");
const { db } = await import("../server/src/db.js");
const { appendSyncHistory, getCurrentActivityWork, getSyncActivityGroupsPage, getSyncActivityGroupEvents, updateSyncHistoryStatus } = await import("../server/src/utils/syncHistoryRepository.js");

const realNow = Date.now;
let clock = Date.parse("2026-12-01T00:00:00Z");
test.beforeEach(() => { Date.now = () => clock; db.exec("DELETE FROM sync_history"); });
test.afterEach(() => { Date.now = realNow; });
test.after(() => db.close());

function seededRandom(seed) {
  let state = seed;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}

// What the page has to say, worked out row by row without any of the SQL.
const lower = (value) => String(value ?? "").replace(/[A-Z]/g, (letter) => letter.toLowerCase()); // SQLite lowers A to Z only
const newestFirst = (a, b) => (b.timestamp ?? -Infinity) - (a.timestamp ?? -Infinity) || b.id - a.id;
function reference({ search = "", failedOnly = false, limit, offset }) {
  const rows = db.prepare("SELECT * FROM sync_history").all().sort((a, b) => (a.timestamp === b.timestamp ? b.id - a.id : newestFirst(a, b)));
  const newest = new Map();
  for (const row of rows) if (row.activity_item_key && row.timestamp !== null && !newest.has(row.activity_item_key)) newest.set(row.activity_item_key, row.id);
  const groupOf = (row) => row.activity_group_key || `${lower(row.media_type ?? "unknown")}|title:${lower((row.title ?? "Unknown media").replace(/^ +| +$/g, ""))}`;
  const failedTarget = (row) => /"status":"(error|failed)"/i.test(row.target_states || "");
  const latest = (row) => !row.activity_item_key || row.timestamp === null || newest.get(row.activity_item_key) === row.id;
  const problem = (row) => ["error", "failed"].includes(lower(row.status)) || (lower(row.status) === "partial" && failedTarget(row));
  const pending = (row) => ["pending", "queued", "in_progress", "in progress"].includes(lower(row.status));
  const text = (row) => lower([row.media_type, row.title, row.source, /^(manual|force_sync|plembfin)/i.test(row.source || "") ? "plembfin " : "",
    row.status, row.details, row.action, row.target_states, row.raw_payload_debug].map((value) => value ?? "").join(" "));
  const groups = new Map();
  const totals = { currentIssueCount: 0, retryableCount: 0 };
  for (const row of rows) {
    // A term outside A to Z ignores capitals in any script.
    const fold = /^[\x00-\x7f]*$/.test(search) ? (value) => value : (value) => value.toLowerCase();
    if (search && !fold(text(row)).includes(search.toLowerCase())) continue;
    const key = groupOf(row);
    const group = groups.get(key) || { groupKey: key, timestamp: row.timestamp ?? 0, maxId: 0, eventCount: 0, currentItemCount: 0, problemCount: 0, pendingCount: 0 };
    groups.set(key, group);
    group.maxId = Math.max(group.maxId, row.id);
    group.eventCount += 1;
    if (!latest(row)) continue;
    group.currentItemCount += 1;
    if (problem(row)) { group.problemCount += 1; totals.currentIssueCount += 1; }
    if (pending(row)) group.pendingCount += 1;
    if (failedTarget(row) && row.action !== null && row.action !== "progress") totals.retryableCount += 1;
  }
  const all = [...groups.values()].sort((a, b) => b.timestamp - a.timestamp || b.maxId - a.maxId);
  const issues = all.filter((group) => group.problemCount);
  const listed = failedOnly ? issues : all;
  return {
    groups: listed.slice(offset, offset + limit).map(({ maxId: _maxId, ...group }) => ({ ...group, latestId: String(rows.find((row) => groupOf(row) === group.groupKey).id) })),
    total: listed.length, currentIssueGroupCount: issues.length, ...totals,
  };
}

const plain = ({ groups, total, currentIssueGroupCount, currentIssueCount, retryableCount }) => ({
  groups: groups.map(({ latest, title: _title, mediaType: _mediaType, ...group }) => ({ ...group, latestId: latest.id })),
  total, currentIssueGroupCount, currentIssueCount, retryableCount,
});

const TITLES = ["Ludwig", "Café Ünïon", "進撃の巨人", "기생충", "Сталкер", "100% Wolf", "A_B"];

test("groups, order, counts and totals match the log for every filter, search and page", async () => {
  const random = seededRandom(3);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const state = (target) => ({ target, status: pick(["success", "success", "skipped", "error", "failed", "pending"]) });
  for (let index = 0; index < 900; index += 1) {
    if (random() < 0.8) clock += 1000; // some events share a moment
    const title = pick(TITLES), episode = 1 + Math.floor(random() * 4), movie = random() < 0.4;
    await appendSyncHistory({
      mediaType: movie ? "movie" : "episode", title: movie ? title : `${title} - S01E0${episode}`, source: pick(["plex", "trakt", "manual_mark", "force_sync"]),
      status: pick(["success", "partial", "Partial", "skipped", "error", "failed", "pending", "queued"]), action: pick(["watched", "unwatched", "progress"]),
      details: "details", targetStates: [state("emby"), state("trakt")],
      rawPayloadDebug: { ...(random() < 0.5 ? { ids: { tmdb: String(TITLES.indexOf(title)) } } : {}), ...(movie ? {} : { showTitle: title, season: 1, episode }) },
    });
  }
  // Old or restored rows can lack keys, times and text.
  db.exec(`UPDATE sync_history SET activity_item_key = NULL WHERE id % 31 = 0; UPDATE sync_history SET activity_item_key = '' WHERE id % 37 = 0;
    UPDATE sync_history SET activity_group_key = NULL WHERE id % 13 = 0; UPDATE sync_history SET activity_group_key = '' WHERE id % 17 = 0;
    UPDATE sync_history SET timestamp = NULL WHERE id % 211 = 0; UPDATE sync_history SET action = NULL WHERE id % 41 = 0;
    UPDATE sync_history SET title = NULL, status = NULL WHERE id % 97 = 0;`);

  for (const search of ["", "ludwig", "進撃", "기생충", "Сталкер", "100%", "a_b", "plembfin", "nothing like this"]) {
    for (const failedOnly of [false, true]) {
      for (const [limit, offset] of [[5, 0], [5, 5], [200, 0], [5, 5000]]) {
        const options = { search, failedOnly, limit, offset };
        assert.deepEqual(plain(await getSyncActivityGroupsPage(options)), reference(options), JSON.stringify(options));
      }
    }
  }
  // An opened group agrees with its row on the page.
  for (const group of (await getSyncActivityGroupsPage({ limit: 200 })).groups) {
    const every = await getSyncActivityGroupEvents({ groupKey: group.groupKey, limit: 500 });
    assert.deepEqual(every.group, group);
    assert.equal(every.total, group.eventCount);
    assert.equal(every.events.length, group.eventCount);
    const current = await getSyncActivityGroupEvents({ groupKey: group.groupKey, limit: 500, latestOnly: true });
    assert.equal(current.total, group.currentItemCount);
    assert.deepEqual(current.events, every.events.filter((event) => event.isLatestForItem));
  }
});

test("a retried or repeated item changes the totals on the very next read", async () => {
  const add = (status) => { clock += 1000; return appendSyncHistory({ mediaType: "movie", title: "進撃の巨人", source: "plex", status, targetStates: [{ target: "emby", status }], rawPayloadDebug: { ids: { tmdb: "1" } } }); };
  const totals = async () => { const page = await getSyncActivityGroupsPage(); return [page.total, page.currentIssueGroupCount, page.currentIssueCount, page.retryableCount, getCurrentActivityWork().length]; };
  await add("error");
  assert.deepEqual(await totals(), [1, 1, 1, 1, 1]);
  const [failed] = getCurrentActivityWork();
  await updateSyncHistoryStatus(failed.id, { status: "success", targetStates: [{ target: "emby", status: "success" }] });
  assert.deepEqual(await totals(), [1, 0, 0, 0, 0]);
  await add("failed");
  assert.deepEqual(await totals(), [1, 1, 1, 1, 1]);
  await add("success");
  assert.deepEqual(await totals(), [1, 0, 0, 0, 0]);
});

test("a long log is not read again for every group on the page", async () => {
  // One full read per listed group made this page take many seconds.
  const insert = db.prepare(`INSERT INTO sync_history (timestamp, media_type, title, source, status, action, target_states, raw_payload_debug, activity_group_key, activity_item_key)
    VALUES (?, 'movie', 'Movie', 'plex', 'success', 'watched', '[]', printf('{"note":"%1500s"}', ''), ?, ?)`);
  db.transaction(() => { for (let index = 0; index < 20_000; index += 1) insert.run(clock + index, `movie|${index % 2000}`, `movie|${index % 2000}`); })();
  const started = performance.now();
  const page = await getSyncActivityGroupsPage({ limit: 200 });
  const elapsed = performance.now() - started;
  assert.deepEqual([page.total, page.groups.length, page.groups[0].eventCount, page.groups[0].currentItemCount], [2000, 200, 10, 1]);
  assert.ok(elapsed < 1500, `took ${Math.round(elapsed)} ms`);
});
