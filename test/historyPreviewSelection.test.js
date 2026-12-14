import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-history-preview-selection-");

const repo = await import("../server/src/utils/dataRepo.js");
const { selectTvPreviewRows } = await import("../server/src/utils/historyCacheState.js");
// Rail size and per-run cap used by selectTvPreviewRows.
const TV_PREVIEW_MIN_RUNS = 24;
const TV_PREVIEW_RUN_ENTRY_CAP = 24;
const previewRunShowKey = (row) => (row.show_tmdb_id ? `id:${row.show_tmdb_id}` : `title:${row.show_title.toLowerCase()}`);

function at(minutesAgo) {
  return new Date(Date.UTC(2026, 10, 30, 12, 0, 0) - minutesAgo * 60_000).toISOString();
}

// Newest first: 150 episodes of one show, then one episode each of 30 shows.
function bingeHistory() {
  const rows = [];
  for (let i = 0; i < 150; i += 1) {
    rows.push({ id: `svu-${i}`, media_type: "episode", title: `Law & Order: SVU - S01E${150 - i}`, show_title: "Law & Order: SVU", show_tmdb_id: "2734", season: 1, episode: 150 - i, watched_at: at(i) });
  }
  for (let i = 0; i < 30; i += 1) {
    rows.push({ id: `other-${i}`, media_type: "episode", title: `Other ${i} - S01E01`, show_title: `Other ${i}`, season: 1, episode: 1, watched_at: at(200 + i) });
  }
  return rows;
}

test("a long binge of one show still leaves enough distinct shows to fill the rail", () => {
  const selected = selectTvPreviewRows(bingeHistory(), 120);
  const runs = [];
  for (const row of selected) {
    const key = previewRunShowKey(row);
    if (runs.at(-1) !== key) runs.push(key);
  }
  assert.equal(runs.length, TV_PREVIEW_MIN_RUNS, "fills the rail with runs, then stops");
  assert.equal(runs[0], "id:2734");
  assert.deepEqual(runs.slice(1, 4), ["title:other 0", "title:other 1", "title:other 2"], "other shows follow, most recent first");
  const binge = selected.filter((row) => row.show_tmdb_id === "2734");
  assert.equal(binge.length, 120, "the base window is kept whole");
  assert.equal(binge[0].id, "svu-0");
  assert.equal(binge[0].run_episode_total, 150, "the run's newest card carries the real run length");
  assert.equal(selected.filter((row) => "run_episode_total" in row).length, 1);
  assert.deepEqual(selected.map((row) => row.watched_at), selected.map((row) => row.watched_at).sort().reverse());
});

test("runs past the base window send a capped number of entries", () => {
  const rows = [];
  for (let show = 0; show < 3; show += 1) {
    for (let i = 0; i < 40; i += 1) rows.push({ id: `${show}-${i}`, show_title: `Show ${show}`, title: `Show ${show} - S01E01` });
  }
  const selected = selectTvPreviewRows(rows, 10);
  const counts = Object.groupBy(selected, (row) => row.show_title);
  assert.equal(counts["Show 0"].length, TV_PREVIEW_RUN_ENTRY_CAP);
  assert.equal(counts["Show 1"].length, TV_PREVIEW_RUN_ENTRY_CAP);
  assert.equal(counts["Show 1"][0].run_episode_total, 40);
});

test("a short history is returned unchanged", () => {
  const rows = bingeHistory().slice(140, 160);
  const selected = selectTvPreviewRows(rows, 120);
  assert.deepEqual(selected.map((row) => row.id), rows.map((row) => row.id));
  assert.equal(selected.some((row) => "run_episode_total" in row), false);
});

test("the dashboard preview returns the other shows after a 150-episode binge", async () => {
  for (let i = 0; i < 5; i += 1) {
    const result = await repo.insertWatchRecord({
      title: `Preview Other ${i} - S01E01 - Pilot`, show_title: `Preview Other ${i}`, media_type: "episode",
      watched_at: at(500 + i), source: "plex", season: 1, episode: 1,
    });
    await result.assetPrefetch;
  }
  for (let i = 0; i < 150; i += 1) {
    const season = 1 + Math.floor(i / 25);
    const episode = 1 + (i % 25);
    const result = await repo.insertWatchRecord({
      title: `Preview Binge - S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")} - Part ${i}`,
      show_title: "Preview Binge", media_type: "episode", watched_at: at(400 - i), source: "plex",
      season, episode,
    });
    await result.assetPrefetch;
  }
  await repo.invalidateHistoryDerivedCaches();

  const preview = await repo.queryWatchHistoryPreview({ limit: 120 });
  const tv = preview.filter((row) => row.media_type === "episode");
  const titles = [...new Set(tv.map((row) => row.show_title))];
  assert.deepEqual(titles, ["Preview Binge", "Preview Other 0", "Preview Other 1", "Preview Other 2", "Preview Other 3", "Preview Other 4"]);
  assert.equal(tv.filter((row) => row.show_title === "Preview Binge").length, 120);
  assert.equal(tv[0].run_episode_total, 150);
});

test("the dashboard preview sends at most as many movie cards as it shows", async () => {
  const { db, bumpDataVersion } = await import("../server/src/db.js");
  const insert = db.prepare(`INSERT INTO watch_history (
    id, title, title_lower, media_type, tmdb_id, watched_at, source, sync_action
  ) VALUES (?, ?, LOWER(?), 'movie', ?, ?, 'manual', 'watched')`);
  for (let i = 0; i < 40; i += 1) insert.run(`cap-movie-${i}`, `Cap Movie ${i}`, `Cap Movie ${i}`, String(80_000 + i), at(i));
  bumpDataVersion("test: movie cap rows");
  const preview = await repo.queryWatchHistoryPreview({ limit: 120 });
  assert.equal(preview.filter((row) => row.media_type === "movie").length, 24);
});
