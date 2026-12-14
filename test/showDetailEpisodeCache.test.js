import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-show-detail-cache-");

const repo = await import("../server/src/utils/dataRepo.js");
const { db } = await import("../server/src/db.js");

async function insert(record) {
  const result = await repo.insertWatchRecord(record);
  await result.assetPrefetch;
  return result.id;
}

function episode(number) {
  return {
    title: `Reuse Show - S01E0${number} - Part ${number}`,
    media_type: "episode",
    watched_at: `2026-02-0${number}T12:00:00.000Z`,
    source: "manual",
    tvdb_id: "reuse-show",
    season: 1,
    episode: number,
  };
}

function episodeCount(show) {
  return show?.episode_count ?? 0;
}

test("show detail reuses episode rows but sees local writes and other connections' commits", async () => {
  await insert(episode(1));
  const first = await repo.queryShowDetail({ title: "Reuse Show" });
  assert.equal(episodeCount(first), 1);

  // Local write on the same connection.
  const secondId = await insert(episode(2));
  const afterLocal = await repo.queryShowDetail({ title: "Reuse Show" });
  assert.equal(episodeCount(afterLocal), 2);

  // Commit from a second connection must be visible on the next visit.
  const other = new Database(db.name);
  try {
    other.prepare("DELETE FROM watch_history WHERE id = ?").run(secondId);
  } finally {
    other.close();
  }
  const afterOther = await repo.queryShowDetail({ title: "Reuse Show" });
  assert.equal(episodeCount(afterOther), 1);
});

test("mutating a show detail response does not leak into the reused rows", async () => {
  const show = await repo.queryShowDetail({ title: "Reuse Show" });
  assert.ok(show, "fixture show must resolve");
  const before = structuredClone(show);
  const scrub = (value) => {
    if (!value || typeof value !== "object") return;
    for (const key of Object.keys(value)) {
      if (typeof value[key] === "string") value[key] = "Mutated";
      else scrub(value[key]);
    }
  };
  scrub(show);
  const again = await repo.queryShowDetail({ title: "Reuse Show" });
  assert.deepStrictEqual(again, before);
});
