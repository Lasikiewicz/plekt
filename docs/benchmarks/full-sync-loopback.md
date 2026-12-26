# Full Sync with a delayed or interrupted provider

Measured on Windows with Node 22.23.4. Each scenario ran three times, with a fresh
SQLite database per run and the scenarios in alternating order. The fixture uses
two Emby connections and 1,046 total catalog entries. Both connections use the
real Emby HTTP client and Full Sync stage engine against a loopback HTTP server.
Times cover the wizard stages and exclude fixture setup and user approval time.

| Scenario | Scan and recovery | Pull In preview | Pull In apply | Push Out preview | Push Out apply | Total stage time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Loopback baseline | 263 ms | 298 ms | 133 ms | 24 ms | 64 ms | 799 ms |
| Slow provider | 439 ms | 365 ms | 450 ms | 27 ms | 65 ms | 1,358 ms |
| Slow provider drops a response | 762 ms | 379 ms | 490 ms | 25 ms | 71 ms | 1,728 ms |
| Plekt worker stops during a slow response | 694 ms | 367 ms | 436 ms | 24 ms | 96 ms | 1,583 ms |

Each column uses its own median. The slow connection adds 80 ms to each response.
Both fault scenarios drop the second watched-page response. In the response-loss
case Full Sync retries the failed library and rereads its first watched page. Its
watched offsets are `0, 500, 0, 500`. In the worker-stop case the next job reuses the
persisted page, with live watched offsets `0, 500, 500`. The recovery case includes
the time spent in both scan jobs.

Every run imported the same two titles with their original dates and made one
approved outbound write with the original date. The unapproved title kept its
36-minute resume position. Pull In apply performed three item reads and three or
four watched-count reads for two imports. That makes the provider reads during apply
a useful next place to measure on larger libraries, with the existing drift checks intact.

Run the cases from the repository root.

```sh
node scripts/benchmark-full-sync.js baseline
node scripts/benchmark-full-sync.js slow
node scripts/benchmark-full-sync.js interrupted
node scripts/benchmark-full-sync.js resumed
```
