import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-paging-edits-");

const repo = await import("../server/src/utils/dataRepo.js");
const { db, bumpDataVersion } = await import("../server/src/db.js");

// Each test uses its own title prefix as the search term so rows never mix.
function addRows(prefix, count, { day = "2026-09-01", syncAction = null } = {}) {
  const add = db.prepare(
    "INSERT INTO watch_history(id, title, title_lower, media_type, watched_at, source, sync_action, tmdb_id) VALUES (?, ?, ?, 'movie', ?, 'plex', ?, ?)",
  );
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}-${day}-${String(i).padStart(3, "0")}`;
    const at = `${day}T${String(Math.floor(i / 60) % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
    add.run(id, `${prefix} title ${id}`, `${prefix} title ${id}`.toLowerCase(), at, syncAction, id);
    ids.push(id);
  }
  bumpDataVersion(`test: ${prefix} rows`);
  return ids;
}

async function readPage(prefix, limit, previous) {
  return repo.queryWatchHistory({
    search: prefix, mediaType: "movie", limit, dedupe: false,
    page: previous ? { version: previous.version, after: previous.after } : {},
  });
}

test("editing a row after page 1 makes the old cursor restart", async () => {
  addRows("editpage", 6);
  const first = await readPage("editpage", 4);
  assert.equal(first.history.length, 3);
  assert.equal(first.hasMore, true);
  db.prepare("UPDATE watch_history SET title = ?, title_lower = ? WHERE id = ?").run("editpage renamed", "editpage renamed", "editpage-2026-09-01-001");
  bumpDataVersion("test: edit during paging");
  assert.deepEqual(await readPage("editpage", 4, first), { restart: true });
});

test("deleting a row after page 1 restarts or never duplicates or skips rows", async () => {
  const ids = addRows("delpage", 6);
  const first = await readPage("delpage", 4);
  const firstIds = first.history.map(({ id }) => id);
  db.prepare("DELETE FROM watch_history WHERE id = ?").run(firstIds[0]);
  bumpDataVersion("test: delete during paging");
  const second = await readPage("delpage", 4, first);
  if (second.restart) {
    assert.deepEqual(second, { restart: true });
    return;
  }
  const seen = [...firstIds.slice(1), ...second.history.map(({ id }) => id)];
  assert.equal(new Set(seen).size, seen.length, "no row appears twice");
  assert.deepEqual([...seen].sort(), ids.filter((id) => id !== firstIds[0]).sort(), "no row is skipped");
});

test("repeat watches of one movie on different days all appear on the first page", async () => {
  const add = db.prepare("INSERT INTO watch_history(id, title, title_lower, media_type, watched_at, source, tmdb_id) VALUES (?, 'repeatpage movie', 'repeatpage movie', 'movie', ?, 'plex', 'repeatpage-tmdb')");
  add.run("repeatpage-a", "2026-09-02T10:00:00.000Z");
  add.run("repeatpage-b", "2026-09-03T10:00:00.000Z");
  bumpDataVersion("test: repeat watches");
  const page = await readPage("repeatpage", 10);
  assert.deepEqual(page.history.map(({ id }) => id), ["repeatpage-b", "repeatpage-a"]);
  assert.equal(page.hasMore, false);
});

test("row count across 51-row pages equals the tracked rows inserted", async () => {
  const dayOne = addRows("countpage", 60, { day: "2026-09-04" });
  const dayTwo = addRows("countpage", 60, { day: "2026-09-05" });
  addRows("countpage", 1, { day: "2026-09-06", syncAction: "unwatched" });
  const ids = [];
  let page;
  let previous = null;
  do {
    page = await readPage("countpage", 52, previous);
    assert.ok(!page.restart);
    ids.push(...page.history.map(({ id }) => id));
    previous = page;
  } while (page.hasMore);
  assert.equal(ids.length, 120);
  assert.equal(new Set(ids).size, 120);
  assert.deepEqual([...ids].sort(), [...dayOne, ...dayTwo].sort());
});
