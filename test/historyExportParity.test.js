import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-export-parity-");

const repo = await import("../server/src/utils/dataRepo.js");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const { exportCollectionPage } = await import("../server/src/utils/backup.js");

test("history export returns the same rows the History page pages through", async () => {
  const add = db.prepare("INSERT INTO watch_history(id, title, title_lower, media_type, watched_at, source) VALUES (?, ?, ?, 'movie', ?, 'plex')");
  const inserted = [];
  for (let i = 0; i < 120; i += 1) {
    const id = `parity-${String(i).padStart(3, "0")}`;
    const day = i % 2 ? "2026-09-02" : "2026-09-01";
    const at = `${day}T${String(8 + (i % 12)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
    add.run(id, `Parity Movie ${i}`, `parity movie ${i}`, at);
    inserted.push(id);
  }
  bumpDataVersion();

  const exported = [];
  let cursor = "";
  for (let guard = 0; guard < 20; guard += 1) {
    const page = exportCollectionPage("watchHistory", { cursor, limit: 50 });
    exported.push(...page.documents.map((doc) => doc.id));
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }

  const paged = [];
  const options = { limit: 25, search: "parity movie", dedupe: false, page: {} };
  let page;
  do {
    page = await repo.queryWatchHistory(options);
    paged.push(...page.history.map(({ id }) => id));
    options.page = { version: page.version, after: page.after };
  } while (page.hasMore);

  assert.equal(exported.length, 120);
  assert.equal(new Set(exported).size, 120);
  assert.deepEqual([...exported].sort(), [...inserted].sort());
  assert.equal(paged.length, 120);
  assert.deepEqual([...paged].sort(), [...exported].sort());
});
