# Sync capacity guidance

Plekt publishes measured ranges rather than a universal library limit. Run
`BENCHMARK_ITEMS=1000 node scripts/benchmark-sync.js` with the deployment's normal
Node.js and storage configuration, and keep the workload and environment beside the
result. Larger or provider-heavy installations should start Full Sync with a
smaller scope before expanding coverage.

The in-app health endpoint reports current history scale, matching failures, and outbound
pressure. Being outside the tested range is guidance to reduce scope or enrich less; it
does not disable synchronization.

## Measuring a library larger than yours

`scripts/generate-synthetic-library.js` builds a disposable library at a stated scale,
and `scripts/benchmark-surfaces.js` records the server-side surfaces against it:

```bash
node scripts/generate-synthetic-library.js --data-dir /tmp/plekt-scale --movies 6000 --shows 1200 --episodes-per-show 24 --history-rows 90000
node scripts/benchmark-surfaces.js --data-dir /tmp/plekt-scale --runs 5 --output docs/benchmarks/surfaces-scale.json
```

The generator writes only to the directory it is given and refuses one holding a database
it did not create. Results land in `docs/benchmarks/`, each carrying the library scale and
the hardware it was taken on, so a number always travels with its workload.

The default profile is one clean watch per title from one source, and every row is an import
dated the day it was written. The dashboard leaves such rows out, so `dashboard-payload`
measures an empty preview on it. Use the realistic profile below for anything that depends on
the preview, matching or grouping.

## Comparing two versions of the data layer

`--profile realistic` adds what real histories hold: missing ids (null and empty), several
sources, echoes, replays, unwatches, equal, null and malformed dates, settled telemetry, one
undated import, a pruned change log and, with `--tenants`, more users. The rates and base date
are fixed and recorded in the marker file, so the same parameters give the same rows.
`--suite history` measures cursor pages, a search without results, every derived cache with the
heap it keeps, preview and stats after one change, two users side by side and plain inserts.
`--suite warmup` measures the background warm-up with its real 5-second quiet period.

```bash
node scripts/generate-synthetic-library.js --data-dir /tmp/fixture --profile realistic --history-rows 100000 --tenants 2
node scripts/benchmark-surfaces.js --suite prime --data-dir /tmp/fixture
cp -r /tmp/fixture /tmp/run-1
node --expose-gc scripts/benchmark-surfaces.js --suite history --data-dir /tmp/run-1 --output /tmp/before/1.json
node scripts/benchmark-compare.js /tmp/before /tmp/after
```

These suites write to the library, so copy the fixture for each run and use a fresh process
each time. `--src <root>` measures another checkout with the same script. The comparison gives
the median over the runs in each folder and the change in percent, and exits 1 when the two
sides returned different results. It never fails on a timing.

## Where the bytes of an install are

```bash
node scripts/database-size-report.js --data-dir /path/to/data
```

This lists, for the admin's database, each user's and the shared metadata: page size and count,
free pages, file and WAL bytes, and bytes and rows per table and index. It opens the files
read-only and prints schema names and numbers only: users appear as `user-1`, `user-2`, and
no path, title, id or stored value is included, so the output can be attached to an issue.
It reads every page, which takes a while on a large file, so it is a command and not
part of the running app. Without SQLite's `dbstat` table the byte counts per table are null and
the rest still works.

The Movies and TV Shows libraries, dashboard preview, and Stats all read the whole watch
history and are not capped. `MAX_HISTORY_LIMIT` (25,000, in
[`dataRepo.js`](../server/src/utils/dataRepo.js)) is an API pagination safety bound only.
Stats deliberately reuses the uncapped history cache so its existing JS echo-suppression
and identity semantics remain identical. A 25,005-row regression test crosses the old
ceiling; the 90,000-row fixture reports all 90,000 watches, 6,000 unique movies, and 72,000
episode watches.

Full-history derived caches cost memory and rebuild time, and both grow with the library.
On that 90,000-row fixture, uncapping Stats raised its rebuild from 1,320.8ms to 2,203.0ms
and a full cache rebuild from 4,444.1ms to 5,314.9ms. The compact all-time HTTP payload was
15,631 bytes. See `docs/benchmarks/stats-uncapped-after.json` for the recorded workload and
hardware.

## Measured 100,000-watch comparison

Compared with the 90,000-row single-profile reference above, routine data-layer verification
uses a 100,000-watch realistic fixture (`--profile realistic --history-rows 100000 --tenants 2`,
giving 100,000 admin watches plus two 25,000-watch tenants, 265 MiB admin SQLite file).
Five fresh starts per mode (`history`, `warmup`, `import`, alternating sides, loopback-only)
on the reference Windows host measured the following medians before and after the database
performance work:

| Measure | Before | After | Change |
| --- | ---: | ---: | ---: |
| Cursor first page (median / p95) | 1.82 / 2.05 ms | 1.34 / 1.71 ms | -26.3% / -16.6% |
| Cursor deep page (median / p95) | 1.61 / 2.11 ms | 1.34 / 1.74 ms | -17.0% / -17.4% |
| No-match search (median / loop max) | 241 / 276 ms | 264 / 46.50 ms | +9.5% / -83.1% |
| Dashboard preview after one change | 1,200 ms | 520 ms | -56.7% |
| Stats after one change | 2,380 ms | 183 ms | -92.3% |
| Grouped history page (dedupe, median) | 771 ms | 278 ms | -64.0% |
| TV Shows cold (artwork index warm) | 1,012 ms | 35.71 ms | -96.5% |
| Import-date bursts (median / p95) | 334 / 367 ms | 0.15 / 64.67 ms | -100.0% / -82.4% |
| First import of 100 items | 10,603 ms | 1,491 ms | -85.9% |
| Replay import of 100 items | 5,029 ms | 164 ms | -96.7% |
| Warm-up first run (with 5s quiet period) | 7,573 ms | 4,274 ms | -43.6% |
| Warm-up after one change | 5,768 ms | 1,816 ms | -68.5% |
| Retained heap after changes / two tenants | 227 / 327 MiB | 162 / 236 MiB | -28.5% / -27.8% |
| Peak RSS (`history` / `warmup` / `import`) | 1,431 / 1,212 / 462 MiB | 1,115 / 650 / 230 MiB | -22.1% / -46.4% / -50.2% |
| Batched / single inserts | 19,332 / 2,062 rows/s | 19,914 / 2,269 rows/s | +3.0% / +10.0% |
| Admin SQLite file size | 265 MiB | 265 MiB | 0.0% |

Warm-up remains enabled by default with its 5-second quiet period. During continuous imports
without pauses, warm-up cancels early after the first cache and adds negligible overhead; with
6-second pauses between batches, warm-up adds roughly 1.3s of CPU work across a 10s import
without increasing the longest event-loop block. No-match searches trade about 23 ms of total
scan time for an 83% reduction in continuous event-loop blocking (276 ms down to 46.5 ms) and
support prompt cancellation when a client disconnects.

## Constrained-memory headroom

Running the same 100,000-watch + 2-tenant fixture under `NODE_OPTIONS=--max-old-space-size=512`
completed both the `history` and `warmup` suites without out-of-memory errors:

- `history` suite: 162.5 MiB retained heap after changes, 236.1 MiB after loading two tenants,
  717.9 MiB peak RSS, cursor first page 1.47 ms median / 1.85 ms p95, no-match search loop max
  45.4 ms, preview after change 537.1 ms, stats after change 189.0 ms.
- `warmup` suite: 175.9 MiB retained heap after one change, 472.0 MiB peak RSS, first warm-up
  4,437 ms, warm-up after one change 2,033 ms.

That setting caps only the JavaScript heap at 512 MiB. A 512 MiB **container** is much smaller:
Node then chooses a heap of about 259 MiB. The same fixture in a Linux container without swap:

| Container memory | Server with 100,000 watches plus two 25,000-watch users |
| --- | --- |
| 512 MiB | Runs out of JavaScript heap and exits, even when idle |
| 768 MiB | Works once start-up work has finished, but can exit if pages load during it |
| 1 GiB | Works, including with a throttled disk (container peak 968 MiB) |

Give a container at least 1 GiB for a library of this size, and more above it. The hardened and
development Compose overlays set a 1 GiB limit. The main `docker-compose.yml` sets none.

On a disk throttled to 10 MB/s writes and 100 write operations a second, warm page reads stayed
the same, but 20,000 batched inserts took 111 s instead of 1 s, so large imports are much slower.

## Support diagnostics

- `node scripts/database-size-report.js --data-dir /path/to/data`: read-only per-table and
  per-index byte and row report safe to attach to issues (no titles, IDs, or paths).
- `PLEKT_DEBUG_CACHE_REBUILDS=1`: logs one line per derived-cache rebuild with cache name,
  duration, and triggering change.
- `PLEKT_DEBUG_SCHEDULER=1`: logs per-step scheduler timing and real tick intervals.
- `PLEKT_DEBUG_OUTBOUND=1`: logs per-host outbound request counts once per minute.
- `PLEKT_PAUSE_SCHEDULED_WORKER=1`: pauses scheduled sync ticks and background-job polling
  while keeping live listeners active for troubleshooting.
- `/api/health`: reports current history scale, matching failures, and outbound pressure.

## Compaction, maintenance, and recovery

- **Startup-only database rewrites** ([`docs/decisions.md`](decisions.md) section 92): daily
  maintenance never runs `VACUUM`, because a full SQLite rewrite blocks every request for
  seconds on a large file (measured at 1.6s on 309 MiB and 5 to 6s with 1.3 GiB RAM on 1.3 GiB).
  Daily maintenance compresses eligible rows in short yielding slices, runs `PRAGMA optimize`,
  and truncates the WAL with a 16 MiB journal size limit. Full file rewrites run only at
  startup behind the upgrade screen (when free-page thresholds are met) or manually via
  `node scripts/compact-storage.js`.
- **Safe recovery**: schema migrations run transactionally, so an interrupted migration rolls
  back cleanly and reapplies on the next start. If `live_change_events` has been pruned past a
  cache cursor (a change-log gap), derived caches fall back to a full rebuild automatically.
  Interrupted authoritative restore locks recover automatically after three minutes without a
  heartbeat.

## Limits and non-guarantees

Plekt does not publish a capacity guarantee above the measured tiers. The 100,000-watch
realistic fixture (plus two 25,000-watch tenants) is the routine comparison tier; larger
libraries (such as 500,000 or 1,000,000 watches) are stretch/stress tiers and are not
published capacity promises. Full-history derived caches (Movies, TV Shows, dashboard preview,
Stats) still grow linearly with watch count in both memory and cold rebuild time.

Statistics update incrementally only up to 150,000 rows of history per user. Above that, Plekt
rebuilds them in full after a change instead of holding a second projection of the history in
memory. At 500,000 watches on the reference PC:

| Measure | Result |
| --- | ---: |
| Warm cursor page p95 | 1.97 ms |
| Longest event-loop block in a no-match search | 53 ms |
| Dashboard preview after one change | 3.6 s |
| Statistics after one change | 10.7 s (183 ms at 100,000) |
| First warm-up | 24.9 s |
| Peak RSS | 2.7 GiB |

## Recorded evidence for skipped experiments

Several optional optimizations were evaluated and intentionally not built after measurement:

- **Compact recent projection**: not built. Dashboard preview, grouped history, Stats, Movies,
  and TV Shows require full-history grouping and totals; eliminating duplicate row copies in
  the artwork index and reusing derived structures delivered the memory and rebuild gains
  without changing semantics.
- **Idle tenant connection eviction**: not built. An idle open tenant handle uses about
  0.03 MiB heap and 3.5 MiB RSS while reopening takes ~10 ms, and the per-minute scheduler
  visits active users every minute. Fixing the retry sweep removed the 9th-user 5,000 ms CPU
  spike and held 9-user retained heap at 245 MiB.
- **FTS5 trigram search index**: rejected. SQLite 3.54.1 supports FTS5 `trigram`, but indexing
  the six searched `watch_history` columns added +149.59 MiB (+56.4% disk), took 4,518.5 ms
  to build, and slowed batched inserts by +475.9% (225.9 ms to 1,301.3 ms for 5,000 rows).
  Bounded-chunk keyset scanning cut event-loop blocking by >82% with zero extra disk or write
  overhead.
- **Extra matching/timestamp indexes and dropping timestamp pairs**: rejected. Removing the
  date/ID index slowed worst-case first-page queries to 625 ms, and removing the date/rowid
  index altered row order and slowed newest-first batches to 622 ms. No extra burst or source
  index was added. Only the redundant `idx_live_change_events_cursor` index was dropped in
  migration 92 (reclaiming 1.27 MiB at 100k events and 65.57 MiB at 5M events).
