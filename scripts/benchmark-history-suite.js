// The history suite of benchmark-surfaces.js (`--suite history|warmup|prime`).
//
// Unlike the default surfaces this one writes: it measures rebuilds after one
// change and insert throughput, so it needs a copy of a fixture of its own and
// refuses a folder without the generator's marker. Run it with --expose-gc for
// the retained heap numbers.
//
// The data layer is taken from `--src`, so one script measures two checkouts.
// Every result carries a hash of its canonical JSON: two checkouts that give the
// same hashes on copies of one fixture returned the same answers.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const LOOP_RESOLUTION_MS = 10;
const PREVIEW_LIMIT = 120;
const CURSOR_LIMIT = 51;
const MIB = 1024 * 1024;

const round = (value, digits = 3) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, canonical(value[key])]));
  }
  return value;
}
// Arrays are hashed one element at a time: a single JSON string of a very large
// history (500,000 watches) is longer than V8 allows.
export function canonicalHash(value) {
  const hash = createHash("sha256");
  if (Array.isArray(value)) {
    hash.update("[");
    value.forEach((entry, index) => hash.update(`${index ? "," : ""}${JSON.stringify(canonical(entry)) ?? "null"}`));
    hash.update("]");
  } else hash.update(JSON.stringify(canonical(value ?? null)));
  return hash.digest("hex").slice(0, 16);
}

export function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  return sorted[low] + (sorted[Math.min(low + 1, sorted.length - 1)] - sorted[low]) * (position - low);
}

export function hardware(sqlite) {
  return {
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model || "unknown",
    cores: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytesAtStart: os.freemem(),
    node: process.version,
    sqlite,
  };
}

const peakRssMiB = () => round(process.resourceUsage().maxRSS / 1024, 1);
function retainedMiB() {
  if (!global.gc) return null;
  global.gc();
  global.gc();
  const { heapUsed, external } = process.memoryUsage();
  return round((heapUsed + external) / MIB, 1);
}

function fileBytes(dataDir, userDirs, resolveDbPath) {
  const size = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
  const describe = (dir) => {
    const file = resolveDbPath(dir);
    return { databaseBytes: size(file), walBytes: size(`${file}-wal`) };
  };
  return Object.fromEntries([["admin", describe(dataDir)], ...userDirs.map((dir, index) => [`user-${index + 1}`, describe(dir)])]);
}

export async function runHistorySuite({ mode, src, dataDir, marker, samples = 30 }) {
  if (!marker) throw new Error("the history suite writes, so it only runs on a generated library");
  process.env.DATA_DIR = dataDir;
  const load = (file) => import(pathToFileURL(path.join(src, "server/src", file)).href);
  const originalLog = console.log;
  console.log = () => {}; // per-rebuild log lines would be measured too

  const importStarted = performance.now();
  const { resolveDbPath } = await load("paths.js");
  const { db, bumpDataVersion, getDataVersion } = await load("db.js");
  const repo = await load("utils/dataRepo.js");
  const { listImportDateBursts } = await load("utils/importDateBursts.js");
  const { createCacheWarmup, WARMUP_QUIET_MS } = await load("utils/cacheWarmup.js");
  const { initShowProgressCache } = await load("utils/showProgressCache.js");
  const { runWithUserContext } = await load("utils/userContext.js");
  const importMs = performance.now() - importStarted;

  const loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  loop.enable();
  const delays = () => ({ p95Ms: round(loop.percentile(95) / 1e6, 1), maxMs: round(loop.max / 1e6, 1) });

  // Loading the data layer starts the show progress cache in the background.
  // Wait until the loop has been free for a second, so it is in no measurement.
  for (let quiet = 0, tries = 0; quiet < 4 && tries < 240; tries += 1) {
    loop.reset();
    await sleep(250);
    quiet = loop.max / 1e6 < 40 ? quiet + 1 : 0;
  }

  const report = {
    suite: "history", version: 1, mode, importMs: round(importMs),
    workload: { parameters: marker.parameters, counts: marker.counts, samples, cursorLimit: CURSOR_LIMIT, previewLimit: PREVIEW_LIMIT, loopResolutionMs: LOOP_RESOLUTION_MS },
    hardware: hardware(db.prepare("SELECT sqlite_version() AS version").get().version),
    operations: {}, hashes: {}, heap: {}, filesBefore: null, filesAfter: null,
  };

  const userDirs = [];
  try {
    for (const name of fs.readdirSync(path.join(dataDir, "users")).sort()) userDirs.push(path.join(dataDir, "users", name));
  } catch { /* single user */ }
  const users = userDirs.map((dir) => ({ dir, run: (fn) => runWithUserContext({ name: path.basename(dir), dataDir: dir, role: "user" }, fn) }));
  report.filesBefore = fileBytes(dataDir, userDirs, resolveDbPath);

  // One operation: `count` samples, the event-loop delay over all of them, and
  // the hash of the last result. `before` runs outside the clock.
  async function measure(name, count, task, { before = null, hash = true } = {}) {
    const times = [];
    let result;
    let loopP95 = 0;
    let loopMax = 0;
    for (let sample = 0; sample < count; sample += 1) {
      if (before) await before(sample);
      // The first tick after a reset only sets the monitor's starting point.
      loop.reset();
      await sleep(LOOP_RESOLUTION_MS * 3);
      const started = performance.now();
      result = await task(sample);
      times.push(performance.now() - started);
      // The monitor sees a blocked loop at its next tick, not during the block.
      await sleep(LOOP_RESOLUTION_MS + 5);
      const delay = delays();
      loopP95 = Math.max(loopP95, delay.p95Ms || 0);
      loopMax = Math.max(loopMax, delay.maxMs || 0);
    }
    report.operations[name] = {
      samples: count, medianMs: round(percentile(times, 0.5)), p95Ms: round(percentile(times, 0.95)), minMs: round(Math.min(...times)), maxMs: round(Math.max(...times)),
      loopP95Ms: loopP95, loopMaxMs: loopMax, peakRssMiB: peakRssMiB(),
    };
    if (hash) report.hashes[name] = canonicalHash(result);
    return result;
  }
  const retained = (name) => { report.heap[name] = retainedMiB(); };

  let changes = 0;
  const insertChange = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, tmdb_id, media_key, sync_action, sync_dispatch_telemetry, created_at, updated_at)
    VALUES (@id, @title, @titleLower, 'movie', @watchedAt, 'plex', @tmdb, @mediaKey, 'watched', 'Dispatch status: success', @at, @at)`);
  function change() {
    changes += 1;
    const at = Date.parse("2026-06-02T00:00:00.000Z") + changes * 3_600_000;
    insertChange.run({ id: `bench-change-${changes}`, title: `Bench Change ${changes}`, titleLower: `bench change ${changes}`, watchedAt: new Date(at).toISOString(), tmdb: String(990000 + changes), mediaKey: `movie:none:none:tmdb:${990000 + changes}`, at });
    bumpDataVersion("benchmark-change");
  }

  // The quiet wait above is timing only: the admin's show progress cache must be
  // complete too before any result is hashed.
  await initShowProgressCache();
  retained("start");
  const cursor = (options = {}) => repo.queryWatchHistory({ dedupe: false, limit: CURSOR_LIMIT, page: {}, ...options });

  if (mode === "warmup") {
    const warmup = createCacheWarmup({ logger: { log() {}, error() {} } });
    // Page requests keep arriving meanwhile: how long does each wait?
    const probes = [];
    let probing = true;
    const prober = (async () => {
      while (probing) {
        const due = performance.now() + 100;
        await sleep(100);
        await cursor();
        probes.push(performance.now() - due);
      }
    })();
    const waitForWarm = async (since) => {
      while (warmup.status().runs.filter((run) => !run.abandoned).length <= since) await sleep(50);
    };
    const phase = async (name, start) => {
      const done = warmup.status().runs.filter((run) => !run.abandoned).length;
      probes.length = 0;
      loop.reset();
      const started = performance.now();
      start();
      await waitForWarm(done);
      await sleep(LOOP_RESOLUTION_MS * 2);
      const run = warmup.status().runs.at(-1);
      report.operations[name] = {
        samples: 1, medianMs: run.totalMs, untilWarmMs: round(performance.now() - started, 0), steps: Object.fromEntries(run.built.map((step) => [step.name, step.ms])),
        loopP95Ms: delays().p95Ms, loopMaxMs: delays().maxMs, peakRssMiB: peakRssMiB(),
        probe: { samples: probes.length, medianMs: round(percentile(probes, 0.5)), p95Ms: round(percentile(probes, 0.95)), maxMs: round(Math.max(...probes)) },
      };
      retained(name);
    };
    report.workload.warmupQuietMs = WARMUP_QUIET_MS;
    await phase("warmup-first", () => warmup.start());
    // Real quiet period: the change is picked up by the poll, not triggered.
    await phase("warmup-after-one-change", change);
    probing = false;
    await prober;
    await warmup.stop();
  }

  if (mode === "history") {
    await measure("cursor-first-cold", 1, () => cursor(), { hash: false });
    await measure("cursor-first", samples, () => cursor());
    const deep = db.prepare("SELECT watched_at AS watchedAt, id FROM watch_history WHERE watched_at IS NOT NULL ORDER BY watched_at DESC, id DESC LIMIT 1 OFFSET ?").get(marker.counts.watchHistoryRows - 500);
    await measure("cursor-deep", samples, () => cursor({ page: { after: deep } }));
    await measure("cursor-search-miss", samples, () => cursor({ search: "zznomatch" }));
    await measure("import-bursts", Math.min(samples, 10), () => listImportDateBursts(), { before: () => bumpDataVersion("benchmark-bursts") });

    // Each step builds one more cache, so the growth between two heap numbers is
    // what that cache keeps.
    retained("before-caches");
    const builds = [
      ["history-cold", () => repo.getCachedHistory()],
      ["preview-cold", () => repo.queryWatchHistoryPreview({ limit: PREVIEW_LIMIT })],
      ["offset-page-cold", () => repo.queryWatchHistory({ dedupe: false, limit: 50 })],
      ["shows-cold", () => repo.getCachedShows()],
      ["movies-cold", () => repo.queryMovies({ limit: 240 })],
      ["stats-cold", () => repo.getWatchStats()],
      ["scheduled-shows-cold", () => repo.getCachedShows({ includeScheduledLibraryHistory: true })],
    ];
    for (const [name, build] of builds) {
      await measure(name, 1, build);
      retained(name);
    }
    await measure("preview", samples, () => repo.queryWatchHistoryPreview({ limit: PREVIEW_LIMIT }));
    await measure("offset-page", samples, () => repo.queryWatchHistory({ dedupe: false, limit: 50 }));
    await measure("dedupe-page", Math.min(samples, 10), () => repo.queryWatchHistory({ limit: 50 }));
    await measure("stats", samples, () => repo.getWatchStats());

    // Rebuilds after one change, each on its own: the history is brought up to
    // date first, so preview and stats are timed without it.
    const rounds = Math.min(samples, 5);
    await measure("history-after-change", rounds, () => repo.getCachedHistory(), { before: change });
    await measure("preview-after-change", rounds, () => repo.queryWatchHistoryPreview({ limit: PREVIEW_LIMIT }), { before: async () => { change(); await repo.getCachedHistory(); } });
    await measure("stats-after-change", rounds, () => repo.getWatchStats(), { before: async () => { change(); await repo.getCachedHistory(); } });
    retained("after-changes");

    if (users.length >= 2) {
      const page = async (user) => user.run(async () => ({
        page: await cursor(), preview: await repo.queryWatchHistoryPreview({ limit: PREVIEW_LIMIT }), stats: await repo.getWatchStats(),
      }));
      // Both at one version number, where a cache shared by mistake would show.
      const versions = () => users.slice(0, 2).map((user) => user.run(() => getDataVersion({ fresh: true })));
      const target = Math.max(...versions());
      for (const user of users.slice(0, 2)) user.run(() => { while (getDataVersion({ fresh: true }) < target) bumpDataVersion("benchmark-level"); });
      report.workload.tenantVersions = versions();
      // A history row without ids borrows its show's TMDB id from that user's
      // show progress cache, which first builds in the background. Finish it
      // first, or the hashes depend on how far it had got.
      for (const user of users.slice(0, 2)) await user.run(() => initShowProgressCache());
      for (const [index, user] of users.slice(0, 2).entries()) await measure(`tenant-${index + 1}-cold`, 1, () => page(user));
      await measure("tenants-alternating", samples, (sample) => page(users[sample % 2]), { hash: false });
      for (const [index, user] of users.slice(0, 2).entries()) report.hashes[`tenant-${index + 1}-after`] = canonicalHash(await page(user));
      for (const [index, user] of users.slice(0, 2).entries()) report.hashes[`tenant-${index + 1}-bursts`] = canonicalHash(user.run(() => listImportDateBursts()));
      retained("two-tenants");
    }

    // Plain SQL inserts with the live triggers, apart from any import logic.
    const insertMany = async (name, total, perTransaction) => {
      const insert = db.prepare(`INSERT INTO watch_history (id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, season, episode, media_key, show_title, show_title_lower, episode_title, sync_action, sync_dispatch_telemetry, created_at, updated_at)
        VALUES (@id, @title, @title, 'episode', @watchedAt, 'plex', @imdb, @tmdb, @season, @episode, @mediaKey, @show, @show, 'Episode', 'watched', 'Dispatch status: success', @at, @at)`);
      const batch = db.transaction((from, to) => {
        for (let index = from; index < to; index += 1) {
          const show = index % 500;
          const at = Date.parse("2021-01-01T00:00:00.000Z") - index * 60_000;
          insert.run({ id: `${name}-${index}`, title: `insert show ${show}`, show: `insert show ${show}`, watchedAt: new Date(at).toISOString(), imdb: `tt95${show}`, tmdb: `95${show}`, season: 1 + (index % 10), episode: 1 + (Math.floor(index / 10) % 20), mediaKey: `episode:${index % 10}:${index % 20}:imdb:tt95${show}`, at });
        }
      });
      await measure(name, 1, () => { for (let from = 0; from < total; from += perTransaction) batch(from, Math.min(from + perTransaction, total)); }, { hash: false });
      report.operations[name].rowsPerSecond = round(total / (report.operations[name].medianMs / 1000), 0);
    };
    await insertMany("insert-batched", 20_000, 1000);
    await insertMany("insert-single", 1000, 1);
    report.connectionJournalSizeLimit = {
      admin: Number(db.pragma("journal_size_limit", { simple: true })),
      user: users.length ? Number(users[0].run(() => db.pragma("journal_size_limit", { simple: true }))) : null,
    };
  }

  report.filesAfter = fileBytes(dataDir, userDirs, resolveDbPath);
  report.peakRssMiB = peakRssMiB();
  loop.disable();
  console.log = originalLog;
  return report;
}
