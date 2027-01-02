# SQLite Schema

Reference for `data/plembfin.db`. The full authoritative schema is in
`server/src/schema.sql`; this doc adds context on the less-obvious fields.

Daily `dbMaintenance.js` work compacts uncompressed large JSON blobs (provider metadata
caches, watch-audit payloads, restore reports, and tracker full-sync plans), purges any
legacy duplicate provider caches from the admin database, prunes expired diagnostic
`watch_audit_events` rows (configurable via `AUDIT_RETENTION_DAYS`, default 90 days;
`0` keeps forever), optimizes query plans, and checkpoints WALs with `TRUNCATE`. It never
runs `VACUUM`: freed space stays in the file for later writes until the next startup. Compression
runs in bursts of about 15 ms with rests between them and pages by rowid, passing over text
gzip cannot shrink until the next run.

The startup upgrade rewrites a file with at least 16 MiB and 15% free pages while Plekt shows
its upgrade screen ([decision 91](decisions.md)). A rewrite is skipped, and tried at a later startup, when
another connection holds up the WAL checkpoint or when free disk space is unknown or below
the live data plus 64 MiB (the new copy goes through the WAL; its working copy is held in
memory, about the size of the live data). The startup upgrade and `scripts/compact-storage.js` rewrite any file they compressed rows
in, judged per file (the script always rewrites user databases). Values the upgrade could not
shrink are remembered by hash in `runtime_state`, so they do not start it again until one changes. Large JSON payloads (>= 512 B)
are transparently gzip-compressed as SQLite BLOBs and read back seamlessly by `parseJson`.
The admin pass also sweeps orphan artwork and gzips closed rotated log archives.
The admin, tenant and shared databases use a 16 MiB `journal_size_limit`; a busy reader can defer truncation
until a later pass, and concurrent writes can grow the WAL again after a checkpoint.

## Table list

The tenant media configuration stores Custom Up Next order, its fallback, and per-show
overrides. Missing fields in older settings use default ordering and episode choice. Feed
items retain their first observed timestamp across consecutive observations of the same
identity. Mirror uses it to protect newly seen items.

| Table | Purpose | Written by | Read by |
| --- | --- | --- | --- |
| `revoked_sessions` | Install-wide SHA-256 hashes of logged-out cookies with their original expiry; shared across tenant contexts and processes | logout (also prunes expired rows) | session verification |
| `user_server_links` | Admin database only: links from a Plekt user to a person on the admin's Emby, Jellyfin, Plex or Silo server (unique per provider, server ID and remote user ID). For Silo, the remote user ID is the profile ID and `remote_account_id` records its account, and `created_key_id` and `created_key_label` identify a key Plekt created in Silo (never the key itself). Included in admin backups (`userServerLinks`). | `utils/userLinks.js` via `routes/userSetup.js` | `routes/userSetup.js` |
| `seerr_matches` | Admin database only: which account on the administrator's Seerr each Plekt user requests as (one to one). Holds the Seerr address and the account's ID, creation time, type and linked media account IDs used as proof, and whether the match is broken. In full admin backups only (`seerrMatches`). | `utils/seerrMatches.js`, `utils/seerrAccess.js` via `routes/userSeerrMatches.js` | `routes/userSeerrMatches.js`, `utils/seerrAccess.js` |
| `seerr_proxy_problem` | Admin database only: one record of a proxy dropping `X-API-User`, and whether matched users' requests are stopped. Cleared by a successful connection test. Never backed up. | `utils/seerrAccess.js` | `utils/seerrMatches.js` |
| `watch_history` | Canonical watch records (one row per unique watched item), plus `source_connection_id`, `source_server_id`, and `sync_dispatch_json` | webhook `completed`/`unplayed`, scheduled catch-up, import | history endpoints, dashboard |
| `title_key_log` | Created on demand. Stores each batch's table, row number, old and new values, displaced rows and unresolved keys. Local to the database. | `rekeyTitleKeys` | offline `undoTitleKeys` on the unchanged database, newest batch first |
| `live_tracking_cache` | Snapshot of currently-playing sessions from the scheduler, scoped with `connection_id` and `server_id` (`idx_live_tracking_connection`) | elected worker only | `handleNowPlaying` |
| `active_sessions` | Live sessions from webhook `active` events (5-min TTL), scoped with `connection_id` and `server_id` (`idx_active_sessions_connection`) | webhook `active` phase | `handleNowPlaying`, `active-sessions` |
| `playback_progress` | Resume position records, plus `source_connection_id`, `source_server_id`, `sync_dispatch_json`, and `episode_order` (JSON, nullable: the proof that a show in another episode order has its aired numbers here; older rows and older backups have none and are not sent) | webhook `ended`, sync orchestrator | resume propagation |
| `split_episode_repair_log` | Undo log of Repair Split Episode Shows: one row per rekeyed `watch_history` row (`row_key` = row id) or `playback_progress` row (`row_key` = old `media_key`), with old and new ids and keys, the run's backup name, and `reverted_at` once undone | `applySplitEpisodeRepair` | `undoSplitEpisodeRepair`, `listSplitEpisodeRepairRuns` (`utils/splitEpisodeRepair.js`) |
| `up_next_provider_items` | Latest generation of provider Resume/Continue Watching/Next Up observations, keyed by `(provider, connection_id, feed_kind, provider_item_id)` | scheduled provider feed sync | unified Up Next builder, source-ledger mutation lookup |
| `up_next_provider_feed_state` | Per-connection `(provider, connection_id, feed_kind)` generation, completion, freshness, count, cursor, retry, and redacted error state | scheduled provider feed sync | Up Next cache/status response |
| `up_next_dismissals` | Server-side Up Next dismissals with identity aliases, `dismissal_scope` (`show`, `season`, or `item`), source origin (`source_provider`, `source_connection_id`), and interval timestamps (`event_at`, `window_start_at`, `window_end_at`, `detected_at`, `prior_source_updated_at`) | `upNextDismissals.js`, `upNextRemovalPropagation.js` | Up Next projection filter, newer-play revival guard |
| `up_next_removal_snapshots` | Internal per-connection `(provider, connection_id)` native Continue Watching baseline for `plex`, `emby`, `jellyfin`, and `silo`, scoped by `scope_key` (account/profile, server, endpoint, selected libraries, and Silo Home section); holds `ids_json` and `items_json` metadata | scheduled resume/Home reconciliation (`upNextRemovalSnapshots.js`) | removal candidate detection & corroboration |
| `up_next_removal_jobs` | Durable per-destination Continue Watching removal outbox keyed by `${dismissal_id}\|${target_provider}\|${target_connection_id}` with attempt counts, exponential backoff (`next_retry_at`), and cancellation when a dismissal is retired or revived | `upNextRemovalPropagation.js`, `upNextDismissals.js` | scheduled retry & auto-sync dispatchers |
| `up_next_library_items` | Last library answer per Up Next library lookup (30-day window), indexed by `(provider, connection_id)` (`idx_up_next_library_items_provider_connection`): the native item id, or an empty id for "not in this library", with `resolved_at` | Up Next library lookup and its background top-up | the same lookup in every process and after a restart; an answer past its 6-hour (found) or 2-hour (missing) TTL is still used while the top-up asks again, and while a provider cannot answer only a found id is kept |
| `season_offer_dismissals` | Next seasons the user does not want offered again: one row per show (TMDB ID) and season, with the title and `dismissed_at`. Included in full and portable backups; cleared by the Watch History and factory wipes | `seasonDismissals.js` | Next-season offers |
| `dropped_titles` | Shows and movies dropped on purpose: one row per title with show/movie id and title aliases, title snapshot and `dropped_at`. Permanent and uncapped (unlike Up Next dismissals); never changes watch history. Included in full and portable backups; cleared by the Watch History and factory wipes | `droppedTitles.js` | Up Next projection filter |
| `dropped_title_tracker_state` | Per-provider dropped-title intents, un-drop tombstones, previous Simkl status and identity aliases; `sending` rows use `updated_at` as a heartbeated claim fenced by account/connection/action/state. Pending failures retain their one-hour retry clock across metadata refreshes and restarts | dropped-title tracker sync | conflict resolution and outbound retries |
| `dropped_title_tracker_cursors` | Last validated dropped-list activity and account-bound snapshot cursor | dropped-title tracker sync | complete-snapshot change detection |
| `playstate` | Per-item watched/unwatched state for sync targets | sync orchestrator | sync orchestrator |
| `manual_watch_reviews` | Provider watched flags awaiting an administrator date decision, plus source mismatch notices with separate dismiss handling; carries `connection_id` and `server_id` (`idx_manual_watch_reviews_connection`); rewatch reviews also carry `rewatch_run_id` and `rewatch_episode_key` (see [Show rewatch tables](#show-rewatch-tables-migration-79)) | scheduled library sync, incoming episode mismatch checks, Manual Watch review page | Manual Watch review page |
| `rewatch_runs` | One row per show rewatch run: scope (`show`, `season`, `from_episode`), include-specials flag, status (`active`, `stopped`, `completed`), fixed original episode count, start and end times, a unique `request_id` that makes Start idempotent, and a `revision` that the Wipe Data preview binds to | `rewatchRunner.js`, `rewatchState.js` (behind `routes/rewatch.js`) | Show Detail summary, Up Next, Wipe Data preview |
| `rewatch_episodes` | One row per run and episode: canonical episode key, show and episode ID aliases, title and coordinates, status (`pending`, `completed`, `cancelled`), completion time, watch reference and the local progress snapshot taken at Start | `rewatchRunner.js`, `rewatchCompletion.js`, `rewatchState.js` | Show Detail summary, Up Next, completion checks |
| `rewatch_targets` | One row per run, episode, provider and connection (`plex`, `emby`, `jellyfin`, `silo`): the frozen server, account, item and mapping, the original flag, observation time and watch date, the latest observation, desired state, operation, status, settlement, generation, attempts, error, echo expiry and progress status | `rewatchRunner.js`, `rewatchState.js`, `rewatchCompletion.js` | Inbound and outbound shields, Show Detail summary, scheduler maintenance |
| `sync_history` | Permanent log of sync dispatch results, with `activity_group_key` for grouped movie/show activity and `activity_item_key` for latest-result selection per movie/episode | sync outcome changes | sync-history and sync-activity endpoints |

| `runtime_state` | Single-row JSON blob - last cron time, force-sync state/log, `nowPlayingRefresh` signal; also a row `identity_repair_scan` (remake-film identity scan result and last apply, migration 78) and a row `titleKeyActivityMark` (newest compressed activity row already checked for old title keys) | scheduler, force-sync, webhooks | dashboard polling |
| `restore_reports` | A completed authoritative restore's full result and log, keyed by run id | restore job | restore status view, on request |
| `cache_versions` | Monotone cross-process cache generations (`history` for canonical watch state, `progress` for resume positions, `discover` for changed TMDB feed snapshots, `up_next` for changed dashboard queue snapshots) | SQLite triggers and explicit invalidation | every web/worker process |
| `scheduler_lease` | Current worker leader, fencing generation, heartbeat and tick time | worker coordinator | health and worker coordination |
| `background_jobs` / `background_job_logs` | Durable cron/force-sync queue, state, results and ordered logs | web enqueues; leader claims | sync APIs and worker |
| `managed_profile_moves` | Holding area for a Plex managed user's plays: one row per receiving user (`owner_user_id`, the lasting ID in `users.json`), Plex server and managed account, with status, counts, `reading_id` (read being saved) and `complete_read_id` (last whole read, the only one returned). Rows of an earlier user of a reused folder are never shown. Kept 90 days from the first read | `managedProfileHolding.js` | `routes/managedProfileMoves.js` |
| `managed_profile_plays` | The held plays, one per `(move_id, read_id, history_key)`, with real play time, title details, `match_state` (`matched`, `deleted`, `changed`, `no_ids`) and external IDs (the show's IDs for an episode). Never watch history, so nothing syncs. Both tables are in full backups and left out of browser exports; a restore marks every move interrupted. Cleared by the Watch History and full wipes, and when the user is removed even if their folder is kept | `managedProfileHolding.js` | the same |
| `managed_profile_runs` | One import per move: `status` (`importing`, `imported`, `sending`, `sent`, `stopped`, `finished`, `cancelled`), the approved preview `revision`, answers, backup name and error. Not in backups; a restore clears it | `managedProfileMove.js` | the same |
| `managed_profile_imported` | Plays already dealt with, by server, managed account and `history_key`, with `outcome` (`added`, `existing`, `review`) and the watch record. Stops a repeated or continued import adding anything twice. Kept after the held plays expire. In full backups; a restore drops entries whose record is gone | `managedProfileImport.js`, `managedProfileReview.js` | import preview, unwatch rule |
| `managed_profile_pause` | At most one row: this user's syncing is paused (`on`) or sending what waited (`draining`). Never in a backup; a restore clears it | `managedProfilePause.js` | every sending path |
| `managed_profile_connections` | Connections made by a move and when it ended. Scheduled repair sends them nothing watched before that. In full backups | `managedProfilePause.js` | repair and dispatch |
| `managed_profile_accounts` | The new Plex account for a move: `status` (`waiting`, `signed_in`, `confirmed`, `connected`), encrypted sign-in (emptied once connected), account, server, library choice, other servers chosen. Not in backups | `managedProfileAccount.js` | sign-in and start of a move |
| `managed_profile_sends` | Result per connection and title: `mark_state`, `position_state`, and the state read back (`view_count`, `view_offset`, `last_viewed_at`), by which Plekt knows its own marks. Not in backups | `managedProfileSend.js`, `managedProfileOtherServers.js` | results, Continue, Plex notifications and polling |
| `settings` | JSON rows for connection settings and internal account-scoped Simkl batch quota reservations | config endpoint; Simkl batch budget | server clients; restart-safe batch holds |
| `initial_sync_items` | Per-job/destination/item initial outward-sync payload and durable status/detail; compact job header is `settings.initial-outward-sync` | first-run outward coordinator | Setup Import & sync and the `/initial-sync` page, and startup interruption recovery |
| `left_out_titles` | Titles a person left out of one media server on the Initial sync page: connection, type, IDs, season, episode, that server's item IDs and the reason. Kept through retries, restarts and restores | Initial sync page; cleared when an approved write is confirmed | `leftOutTitles.js`, asked by every path that writes to a media server |
| `lost_watch_candidates` | Watches removed by mistake (bug 191): the removed row as JSON, when, the other title marked unwatched, `open` or `restored`, and the restored row's ID. Kept past log retention; in full and portable backups; cleared by the Watch History and factory wipes | `lostWatches.js`, before the log is pruned and on each list | Check my library; `lostWatchHolds.js` |
| `anidb_metadata_cache` | Versioned descriptive anime payloads by namespaced AID, with last successful fetch time; cleared by the AniDB cache button | AniDB gateway | AniDB enrich/preview routes |
| `anidb_matches` | User-confirmed anime matches by media key (TMDB or TVDB id) to AID; kept when the AniDB cache is cleared | AniDB matches route | AniDB enrich route |
| `anidb_request_state` | Per-AID next permitted request time and safe error code, retained when payload cache is cleared | AniDB gateway | AniDB gateway |
| `anidb_provider_state` | Singleton persistent next request time, cooldown and fenced request lease shared by web/worker processes | AniDB gateway | AniDB gateway |
| `media_auth_devices` | Stable per-provider client identities used by managed account connections | media auth routes | Plex/Emby/Jellyfin authentication clients |
| `media_auth_flows` | Expiring, browser-bound account authorization attempts | media auth routes | media auth polling/completion |
| `media_connections` | Active encrypted provider token and verified remote identity; nullable `server_owned` records Plex server ownership from plex.tv (`1` owner, `0` non-owner, `NULL` unknown; migration 62); migration 67 replaced the single-provider unique index with `media_connections_one_enabled_server(provider, server_id)` and `media_connections_provider_status` | media auth routes, Plex ownership backfill | runtime media-server config adapter |
| `tracker_connections` | Encrypted Trakt OAuth connection plus initial-sync policy/cursor state. The row `id` is the connection generation: token refresh and same-account re-auth keep it; a different account or a reconnect after disconnect gets a new one and clears that provider's item state, play ledger, write intents and rating source/queue/run rows. `connected_at` is when the current generation was connected (older backlog rows are not sent to it); `initial_sync_json` and `full_sync_json` hold durable first-import and optional full-sync progress, reset with the generation (migration 59) | tracker auth routes | scheduled tracker sync and outbound dispatcher (fenced to the generation they started on) |
| `tracker_auth_flows` | Expiring Trakt/Simkl device-code authorization attempts; `expected_connection_id` (migration 57) binds completion to the generation present at start (`''` for none), and legacy pending flows without it are expired. Simkl polling claims and increased intervals are persisted; terminal failures retire the flow as expired | tracker auth routes | tracker auth polling/completion |
| `companion_state` | Single row: current watch-history id and the last Companion upload time | wipe, replacing restores, uploads | Companion routes |
| `companion_tokens` | One row per connected browser: name, token prefix, SHA-256 token hash, last use. Never the token; left out of backups | Settings → Connections | Companion sign-in |
| `companion_first_syncs` | First-sync choice, import id, fixed cutoff and the name of its backup per `(service, profile_id)` | Companion first-sync route | upload checks |
| `companion_observations` | Reported plays, unique per service, profile, service item and watch time, with session length, status, reasons, match, suggestions, retry time, the user's approval and revision | Companion watches route, Companion job, Companion review | Companion status, Companion review |
| `companion_watch_links`, `companion_matches`, `companion_deletions` | Which watches an upload became or matched, title matches the user chose, and deleted watches of any source (`season` empty = whole show, `watched_at` set = only that watch) | Companion job, Companion review, history deletions, backup restore | Companion job, backups |
| `tracker_item_state` | Last observed Trakt state/timestamp and echo-suppression markers per canonical item. A poll writes only added, changed and removed rows, so `last_seen_at` is when the row was written; the time of the last good check is `tracker_connections.last_snapshot_at` (migration 94), and `listTrackerItemStates` combines the two | tracker sync/dispatcher | Trakt change detection |
| `tracker_play_history` | Dedup ledger of individually-imported Trakt plays, keyed by Trakt history id | tracker sync | rewatch/multi-play import |
| `simkl_full_sync_runs`, `simkl_full_sync_items` | One approved, paced Simkl full-sync send (connection/account, status `queued`/`running`/`waiting_quota`/`completed`/`review`/`cancelled`, next permitted attempt, worker lease, backup/policy/pacing state; at most one active per connection and account) and its selected items with per-item outcome. No credentials. Intents it creates use logical key `simkl-full-sync:<run>:<item>` and are excluded from the ordinary intent worker | `simklFullSyncStore.js`, `simklFullSyncRunner.js` | Settings full sync, Initial sync, scheduler tick; cleared by both wipe scopes |
| `tracker_write_intents` | Durable outbound tracker writes (per watch record, action and date) with destination account, attempts, status, remote acknowledgement and 30-day lazy cleanup after settling; a history wipe cancels every unsent write, and a watch-history restore those for replaced rows; `tracker_item_state.last_outbound_intent_id` points at the latest | Trakt client send wrapper, upgrade migration 56 | pending dispatch queue, history correlation, Sync Attention |
| `tracker_observation_cursors` | Simkl activity cursor and activity envelope, scoped to connection generation/account; committed atomically with observations | gated Simkl observation repository | delta reads, restart recovery |
| `tracker_observations` | Durable Simkl watched/rating/review inbox; pending, observed, applied, review or dismissed; deltas merge and never delete omissions; `attention_required` separates actionable delta reviews from retained baseline evidence | gated Simkl observation repository | shared watched transitions, Sync Attention; account replacement/disconnect clears the account's rows |
| `personal_rating_sources` | Last per-connection `(provider, connection_id, media_key)` personal-rating observation, snapshot generation (`idx_personal_rating_sources_snapshot`), conflict status, and outbound echo markers | rating snapshot/queue worker | rating reconciliation and status |
| `personal_rating_sync_queue` | Durable latest-intent personal-rating writes per `(provider, connection_id, media_key)` with leases, retries, and outcomes | local rating actions, rating push/reconcile | rating queue worker and status |
| `personal_rating_sync_runs` | Per-connection `(provider, connection_id)` baseline/import generation and scan counters | rating snapshot worker | rating status and missing-row safety |
| `personal_watchlist` | Canonical present-set of local movie/TV watchlist rows | personal-media actions, watched completion hook | Watchlist page, watchlist sync |
| `personal_watchlist_meta` | Singleton monotone canonical watchlist revision | watchlist repository | mutation ordering and queue intent |
| `personal_watchlist_mutations` | Append-only present/absent mutations, including removal tombstones and origin/reason | local/provider/watched/restore paths | latest desired state, reconciliation |
| `personal_watchlist_provider_items` | Provider/user/representation observations, ownership, container IDs, and outbound status | watchlist snapshot/queue worker | safe removal, status, retry |
| `personal_watchlist_sync_queue` | Durable latest-intent provider additions/removals with leases and retry state | watchlist repository/worker | watchlist queue worker |
| `personal_watchlist_sync_runs` | Provider snapshot generations, completion markers, cursors, counts, and errors | watchlist snapshot worker | complete-snapshot safety/status |
| `personal_watchlist_activity` | Redacted watchlist-specific activity and removal reasons | watchlist repository/worker | Watchlist settings activity feed |
| `personal_lists` / `personal_list_items` | Playlists (formerly Custom Lists), each Movies, TV, or Mixed, and their ordered movie and episode items, with soft delete for Recently deleted | personal-media list actions | Playlists page, playlist sync |
| `personal_list_handoffs` | Titles an automatic playlist removed as watched and never adds back | `playlistWatched.js` | playlist rule engine |
| `personal_list_item_exclusions` | Episodes of a pre-conversion show item removed in an app (no new rows) | playlist pull engine (before migration 44) | show-to-episodes conversion |
| `personal_list_targets` | Which server connections `(list_id, provider, connection_id)` each playlist targets, remote playlist id, and sync/not-found state | playlist routes and sync engine | playlist sync, status |
| `personal_list_entry_ledger` | Per-remote-entry record `(list_id, provider, connection_id, remote_entry_id)` of what Plekt last wrote or saw (`idx_personal_list_entry_ledger_item`) | playlist sync engine | app-side change detection |
| `personal_list_item_availability` | Per-item, per-connection `(list_id, media_key, provider, connection_id)` library availability from the last push | playlist push engine | "Missing from <app>" notes |
| `personal_list_held_changes` | App-side mass removals or deletions held for confirmation per `(list_id, provider, connection_id, kind)` | playlist pull engine | confirm/discard of held changes |
| `loop_keys` | Loop-detection KV with TTL; expired rows deleted each tick by `pruneExpiredLoopKeys` | sync orchestrator | sync orchestrator |
| `watch_audit_events` | Audit trail of source events and watch changes; source-event payloads older than 90 days are cleared each tick (summary columns kept), and routine source-event payloads are trimmed at write | webhook ingest (`routes/sync.js`) and watch transitions | audit views, debug details |
| `poster_cache` | Cached artwork metadata (binaries in `data/media/`). Indexed on `(media_key, variant, updated_at_ms)` and `(storage_path)` by migration 64, because every poster read looks a row up by one of them | poster handler | poster resolution |
| `tmdb_metadata_cache` | Movie details (pure TMDB) or TV show details (TVDB structure + TMDB extras merged), key `${mediaType}_${tmdbId}` (or `tv_tvdb_${tvdbId}` if no TMDB match). `status`, `original_language` (read by the Language choice of automatic playlists), poster and backdrop paths are also mirrored into their own columns, written on every cache write and backfilled from the stored blob on upgrade, so the TV Shows grid can read them without parsing a details blob that averages 64KB for a TV entry. The stored document keeps streaming availability only for the regions the detail page reads (GB and US) and drops the unread release-dates block, which is about 40% of the cache. The table lives in `shared-metadata.db`; its TVDB id lookup uses the expression index `idx_tmdb_metadata_cache_tv_tvdb_id` (created when the shared database opens), and the query text in `tmdbGateway.js` must match that expression exactly | tmdb-details handler | detail pages, prefetch |
| `tmdb_search_cache` | TMDB search results and versioned Discover feed snapshots | tmdb-search/discover handlers | TMDB search and Discover |
| `recommendation_exclusions` | Movies and TV shows excluded from the personalized Discover recommendation rail | Discover card action | Discover recommendation filtering |
| `tmdb_season_cache` | TMDB season episode lists, read only for shows whose season source is TMDB (`getTmdbSeasonEpisodes` in `tmdbGateway.js`); TVDB seasons stay in `tvdb_season_cache` | `getTmdbSeason`, `getCachedTmdbSeason` | 2 days |
| `show_season_source` | Season structure source (`tvdb` or `tmdb`) saved per show (key: TVDB series id) on its first read, so a global change never re-numbers an existing show (`seasonSource.js`). A Fix Match choice replaces the source and records `row_numbering`, the numbering the show's stored watch rows use (rows are never renumbered; migration 55) | `resolveAndRecordSeasonSource`, `pinUnrecordedSeasonSources`, `setShowSeasonSource` | None (permanent) |
| `tmdb_person_cache` | TMDB person details, key `person_${personId}` | tmdb-person handler | cast pages |
| `tvdb_metadata_cache` | Raw TheTVDB series/extended response, key `series_${tvdbId}` (also holds title-search results, key `search_${hash}`) | tvdbGateway | tv show detail resolution |
| `tvdb_season_cache` | TheTVDB season episode list (from the series payload's episodes, or season/extended when a season is missing there), key `${tvdbId}_${seasonNumber}` | tvdbGateway | tmdb-season handler |
| `omdb_cache` | OMDb/IMDb ratings, 7-day TTL, key is the IMDb ID (`tt…`) | omdb-rating handler | media detail pages |
| `fanart_cache` | Raw fanart.tv responses including "no artwork" misses, 7-day TTL (1 day for misses), key `movies/<tmdbId>` / `tv/<tvdbId>` | fanartGateway | artwork resolution, edit-image galleries |
| `youtube_meta_cache` | Trailer metadata per YouTube video ID, 30-day TTL | youtube-meta handler | trailer playback |
| `audit_log` | Security-relevant event log (login, credential change, rotation) | `writeAuditLog()` in `db.js` | ops/debugging only |
| `diagnostic_log` | Captured console output, bounded ring buffer of 20,000 rows | `diagnosticLogger.js` | Settings → Logs panel |
| `schema_migrations` | Ordered migration ledger (`id`, `applied_at`) | `db.js` at startup | startup only |

Sync Activity retains rows and operational metadata. The scheduler removes recognized raw
request and response body fields from debug JSON after 90 days, in per-user batches; malformed
JSON and rows without a known creation time are left intact. Old raw-body searches and debug
exports will no longer include trimmed fields. IDs, retry history, and dismissal decisions remain.

## Cache versions and derived caches

`better-sqlite3` opens `data/plembfin.db` in WAL mode and applies `schema.sql` on
boot. All database access uses prepared statements.

**Cross-process memoization:** derived caches are keyed by monotone versions in
`cache_versions`, polled at most every 500 ms. SQLite triggers advance `history` in the
same transaction as canonical watch-state writes; Discover and Up Next cache writes
advance their separate generations only when the completed derived payload changes.
`bumpDataVersion()`
also supports file-backed derived changes. Provider Up Next feed generations contribute
to the source version used by the queue cache; the next read reloads from SQLite. This
keeps each process's in-memory memoization coherent; persistent file-backed caches use
atomic replacement and re-read their on-disk snapshot when another process updates it.

`getCachedHistory()` (`historyRowCache.js`) reads the whole table once, in short pages.
After that it re-reads only the rows that `live_change_events` names since its last read.
It reads everything again only when that log no longer reaches back far enough, or more
than 5,000 rows changed, or the log holds a marker row: a watch-history restore or wipe
writes one row per table with no record ID and no media key instead of one per changed row
(`bulkHistoryWrite.js`). Live updates pass a marker to open pages as `everything: true`,
and they reload their visible lists. `historyChangeLog.js` answers which rows changed since a
remembered point, or that the log cannot tell; the import-date card uses it too. It checks the stored version on every call, so it never misses a
write made just before.

Gotcha: `getCachedMovies()`, `getCachedShows()` and the dashboard preview still
rebuild their full result sets after invalidation. Movies filters the shared history in one
short pass and the others run in 25 ms slices. A decision about one
episode or one show must not read any of these caches or the whole table, because a bulk
mark asks it once per episode: use the indexed reads in `historyTargetedReads.js`, and
`titleCandidates.js` for the rows that could share a title key (it returns too many rows on
purpose, so keep the exact title and ID checks on its result). A
query that filters on `media_type` and sorts by `watched_at` can walk every episode when
nothing matches, so check it with `EXPLAIN QUERY PLAN` on a database without `ANALYZE`
statistics. `PLEKT_DEBUG_CACHE_REBUILDS=1` reports what each rebuild costs and which
caller's invalidation caused it (`historyFullRead` is a whole-table read).

**Watch statistics** (`watchStats.js`): a user can reuse the episode contributions and
finished reports for unchanged periods after a watch changes. A changed show can be rebuilt on
its own when its raw and artwork-derived identities, title aliases and media keys stay within
that show. Other changes rebuild the full projection. Reuse checks current canonical artwork,
connection labels and shared runtimes at the same history refresh boundary. The reference
builder handles unusual legacy rows and histories above 150,000 rows without retaining a
projection. A build that races a write is retried up to three times, and its result is cached
only when the history generation still matches.

**Background warm-up** (`server/src/utils/cacheWarmup.js`): so a page request does not pay
those rebuilds, the process that serves the UI polls the history version once a second and,
after startup and once changes have been quiet for 5 seconds (at least every 60 seconds
while they keep arriving), calls the same getters the main pages use: full history, the
dashboard preview, the History page artwork index, TV Shows, Movies, Stats, and the
scheduled-show list behind Upcoming. It is single-flight, yields between caches, abandons
the run if the version moves, and never calls a provider. Before each cache it waits while
API requests are still arriving (any request other than `/api/ping` in the last 50 ms, for
at most 1 second), so page loads go first. The builds themselves also yield: the per-show
grouping pass (`groupShowRowsYielding()` in `dataRepo.js`, used by the show caches, the
dashboard preview, and the artwork index) runs in 25 ms slices, and the tvdb-to-TMDB
lookup in `mediaArtwork.js` reads tvdb ids with SQLite `json_extract` and parses a show's
cached details only when that show is looked up. No single step blocks the server for more
than about 150 ms on a 9,000-row library (it was about 550 ms). Each run logs one
`[cache-warmup]` line with the version, per-cache milliseconds, and whether it was
abandoned. It changes only when caches are built, never what they contain.

Scale behavior: `getCachedHistory()` is uncapped, and the dashboard preview, Stats, and TV
Shows library therefore describe the full history. `MAX_HISTORY_LIMIT` remains an API
pagination safety bound, not a derived-cache ceiling. Full rebuild cost grows with library
size; measured guidance is in [capacity.md](capacity.md).

One grouping of the episodes serves both the TV Shows list and the History page's artwork
index (`getCachedShowIndex()`). The index keeps which show each row belongs to, not a second
copy of the rows. The array from `getCachedHistory()` is shared by every reader: copy it
before adding to it.

**Users in memory:** the history caches of the eight most recently read users stay in memory,
and the warm-up covers the admin only. The scheduler's retry sweep skips reading a user's
history when nothing waited the last time the same rows were inspected, so idle users do not
push out the ones in use. Tenant connections stay open: every user is visited each minute,
and an idle one holds about 3.5 MiB. Removing, renaming or adding an account drops
everything held for that folder (`userFolders.js`), and work still running for the former
owner gets state of its own. A new `Map` keyed by data folder or user name must use
`createPerUserState()` or `forgetWithUserFolder()`.

Concurrent readers share one in-flight `getCachedShows()` rebuild per show-set variant,
and an empty result is cached by version just like a non-empty result. This keeps a burst
of history invalidations from multiplying the synchronous per-show work that feeds the TV
Shows and Upcoming views.

## Why resume positions have their own generation

`playback_progress` writes arrive constantly while something is playing, and they used to
advance the same `history` generation that the watch-history derived caches key on. None of
those caches - history, movies, shows, stats - reads `playback_progress`, so every resume
ping threw away work it could not have invalidated. Measured with a dashboard open during
playback, the process spent **21.9%** of wall clock rebuilding on a 7,458-row library and
**46.8%** on a 90,000-row one; after giving resume positions the `progress` generation, both
are **0%**.

The browser's change contract is deliberately *broader* than the cache generation. An open
page still has to notice a resume position moving, so the live-update stream and
`getHistoryCacheVersion()` report the **sum** of the two generations. A sum rather than a
dotted pair because the client parses the value with `Number()`, where `5.10` and `5.1` are
the same number; both generations only increase, so their sum advances on every bump of
either.


## Title-only watch keys

The type and episode coordinates precede `:title:`. For names whose letters cannot be
represented by the legacy ASCII key, the suffix is `u.` and 32 lowercase hex digits
([decision 97](decisions.md)). Sync Activity stores the new show or movie group and
the more specific retry identity on the same event. Dismissal history and target results
stay on that event. A rewatch review keeps its run and connection suffix, and its episode
reference moves with the episode and every target. The conversion does not rewrite
historical audit payloads. Readers can also identify a watch by record ID.

Ratings, watchlist, playlist, Up Next, dropped-title and artwork keys end in the title
itself. They use the same `u.` part for such names
([decision 98](decisions.md)), for example `movie:title:u.<32 hex>`.

## Schema migrations

`server/src/db.js` applies `schema.sql`, then runs ordered migration steps and records
each applied id in `schema_migrations`. Existing databases that already have a migrated
column still record the migration id after the idempotent check succeeds, so every
database converges on the same ledger.

## Date indexes on `watch_history` and the change log's index

The two pairs of date indexes look alike but are both needed. `idx_watch_history_watched_at` and
`idx_watch_history_type_watched` return plays with the same date in row order, which queries that
only say `ORDER BY watched_at` rely on. `idx_watch_history_watched_id` and
`idx_watch_history_type_watched_id` return them in `id` order, which history paging needs: without
them a page sorts every play that shares its date. Dropping one of the first pair changes the order
without any error.

`live_change_events` has no index on `id`, because `id` is the table's own key. Migration 91 removes
the one older versions made. An older version started on the same file makes it again, and it then
stays, which costs a little space and nothing else.

## Multi-server schema scoping (Migration 67)

Migration 67 (`server/src/db.js`) transitions the database from one active connection per
provider to per-connection isolation identified by `connection_id`:

- **`media_connections` indexes:** drops `media_connections_one_enabled_provider`, adds
  the partial unique index `media_connections_one_enabled_server(provider, server_id)`
  (`WHERE status IN ('connected', 'reauth_required', 'legacy')`), and adds
  `media_connections_provider_status(provider, status, updated_at DESC)`.
- **Per-connection primary/foreign keys (`connection_id`):** backfills existing rows from
  each provider's primary active connection and rebuilds/updates:
  - `up_next_provider_items` — PK `(provider, connection_id, feed_kind, provider_item_id)`,
    rebuilt index `idx_up_next_provider_items_feed(provider, connection_id, feed_kind, feed_generation)`
  - `up_next_provider_feed_state` — PK `(provider, connection_id, feed_kind)`
  - `up_next_library_items` — `connection_id` column + `idx_up_next_library_items_provider_connection(provider, connection_id)`
  - `up_next_rail_seeds` — PK `(provider, connection_id, provider_item_id)`
  - `personal_rating_sources` — PK `(provider, connection_id, media_key)`, rebuilt index
    `idx_personal_rating_sources_snapshot(provider, connection_id, last_snapshot_generation, remote_state)`
  - `personal_rating_sync_queue` — PK `(provider, connection_id, media_key)`
  - `personal_rating_sync_runs` — PK `(provider, connection_id)`
  - `personal_list_targets` — PK `(list_id, provider, connection_id)`
  - `personal_list_entry_ledger` — PK `(list_id, provider, connection_id, remote_entry_id)`,
    composite FK `(list_id, provider, connection_id)` → `personal_list_targets(list_id, provider, connection_id) ON DELETE CASCADE`,
    rebuilt index `idx_personal_list_entry_ledger_item(list_id, provider, connection_id, provider_item_id)`
  - `personal_list_item_availability` — PK `(list_id, media_key, provider, connection_id)`
  - `personal_list_held_changes` — PK `(list_id, provider, connection_id, kind)`,
    composite FK `(list_id, provider, connection_id)` → `personal_list_targets(list_id, provider, connection_id) ON DELETE CASCADE`
- **Source-scoped operational tables:** adds `connection_id`, `server_id`, and
  `idx_*_connection(connection_id)` to `manual_watch_reviews`
  (`idx_manual_watch_reviews_connection`), `active_sessions`
  (`idx_active_sessions_connection`), and `live_tracking_cache`
  (`idx_live_tracking_connection`).
- **Source and dispatch telemetry columns:** adds `sync_dispatch_json`,
  `source_connection_id`, and `source_server_id` to `watch_history` and
  `playback_progress`.

## Silo sync state (migration 69)

`silo_playback_checkpoints` holds a scoped playback window and its continuation
cursor. `silo_playback_receipts` binds a finalized session to its canonical watch
or resume outcome. Both use the connection, Silo server and profile as part of
the key. `silo_state_observations` tracks previously confirmed state per item.

`silo_writeback_configs` stores the encrypted webhook URL and profile mapping.
`silo_writeback_deliveries` records the exact source timestamp, request payload
and confirmation state. Pending deliveries survive worker interruption so they
can be checked against the bound Silo profile before retry.

## `watch_history` and `playback_progress` dispatch telemetry (`sync_dispatch_json`)

`server/src/utils/syncHistoryTelemetry.js` writes structured v1 dispatch telemetry into
`sync_dispatch_json` alongside the legacy `sync_dispatch_telemetry` text column via
`serializeDispatchTelemetry()`, and records the originating `source_connection_id` and
`source_server_id` on `watch_history` and `playback_progress`.

`createDispatchTelemetry()` normalizes `sync_dispatch_json` to:

```json
{
  "v": 1,
  "origin": "plex",
  "originConnectionId": "<connection_id>",
  "originServerId": "<server_id>",
  "action": "watched",
  "media": "<title>",
  "loopCheck": "...",
  "status": "success",
  "details": "...",
  "ingestPath": "...",
  "sourceEvent": "...",
  "settled": true,
  "forceSyncResolved": false,
  "retry": { "count": 0, "exhausted": false, "note": "" },
  "targets": [
    {
      "target": "emby",
      "connectionId": "<connection_id>",
      "serverId": "<server_id>",
      "serverName": "<label>",
      "kind": "watched",
      "status": "success",
      "detail": "..."
    }
  ]
}
```

`parseDispatchTelemetry()` reads `sync_dispatch_json` (`v === 1`) first (backfilling empty
`originConnectionId` / `originServerId` from the row's `source_connection_id` /
`source_server_id`) and falls back to parsing `sync_dispatch_telemetry` for legacy rows.
`retry` is `null` when absent, and `targets[].kind` is `"watched"` or `"progress"`.
A target skipped on purpose (a setting or rule) also carries `"decision": "skipped_by_policy"`. Such a
skip does not make a row `partial`, on the first send or a retry; a target without a matching title still does.

## `up_next_provider_items` and `up_next_provider_feed_state`

The provider tables are a rebuildable source ledger, not a second watch-history store.
`up_next_provider_items` keeps one row per `(provider, connection_id, feed_kind, provider_item_id)` in
the currently active feed generation (indexed by `idx_up_next_provider_items_feed`). It retains canonical identity hints (IMDb/TMDB/
TVDB IDs and series IDs), episode coordinates, source timestamps, progress, poster
metadata, and the native IDs needed for later provider writes. `provider_ids_json` is
normalized metadata rather than a raw provider response.

`up_next_provider_feed_state` makes refreshes atomic from the queue's point of view:
the scheduler writes a generation, replaces active rows only after a complete response,
and records `failed`/`partial` status without discarding the last successful generation.
The dashboard receives feed freshness and redacted errors, never
provider URLs, API keys, tokens, or raw payloads. A changed active ledger advances the
`up_next` cache version and the live-update stream.

These two tables are cleared by tracked-data wipes and are intentionally rebuildable;
portable watch-history backups do not need to include them. Restoring canonical
`watch_history`, `playstate`, and `playback_progress` remains sufficient to recover the
local queue, while the next scheduled provider catch-up repopulates source observations.

## Up Next dismissal and Continue Watching removal tables (migrations 38, 71–73)

- **`up_next_dismissals`:** Stores dismissed Up Next entries (capped at 500 rows) with
  `aliases_json`, `media_key`, `media_type`, episode coordinates, `snapshot_json`, and
  `dismissed_at`. Migration 73 adds `dismissal_scope` (`'show'`, `'season'`, or `'item'`;
  inbound provider Continue Watching removals use `'item'` so watched history and
  unrelated episodes' Next Up entries remain intact), `source_provider`,
  `source_connection_id`, `event_at`, `window_start_at`, `window_end_at`, `detected_at`,
  and `prior_source_updated_at`. Newer real playback (`position > 0`) inside
  `[window_start_at, window_end_at]` and newer than `prior_source_updated_at` (or after
  `event_at` when set) supersedes and deletes the dismissal while cancelling its pending
  jobs; undated or stale positions cannot revive.
- **`up_next_removal_snapshots`:** Primary key `(provider, connection_id)` for
  `plex`, `emby`, `jellyfin`, and `silo` (rebuilt in migration 72 if an earlier legacy
  shape existed; `items_json` added in migration 73). Tracks `scope_key`, `generation`,
  `status` (`idle`, `running`, `succeeded`, `failed`, `partial`), `continuity_valid`,
  `ids_json`, `items_json` (prior `isResume`, `positionMs`, `sourceUpdatedAt`, `played`,
  `playCount`, and normalized `media`), `scan_started_at`, `last_success_at`, and
  `updated_at`. Incomplete reads, interrupted attempts, scope changes, or disabling
  `upNextSync.enabled` clear `continuity_valid` so a fresh baseline is required before
  detecting disappearances.
- **`up_next_removal_jobs`:** Migration 73 creates this durable per-destination retry
  queue with `id`, `dismissal_id`, `dismissal_at`, `media_key`, `media_json`,
  `source_provider`, `source_connection_id`, `target_provider`, `target_connection_id`,
  `status` (`pending`, `failed`, `completed`, `cancelled`), `attempts`, `last_error`,
  `next_retry_at`, `created_at`, `updated_at`, and `completed_at`, indexed by
  `idx_up_next_removal_jobs_status_retry(status, next_retry_at)` and
  `idx_up_next_removal_jobs_dismissal(dismissal_id)`. Both primary and secondary
  eligible connections receive independent jobs; retries cap at 20 attempts with
  exponential backoff from 30 seconds up to 1 hour.

## Show rewatch tables (migration 79)

Defined in `server/src/utils/rewatchSchema.js` and mirrored in `server/src/schema.sql` for fresh
databases; `test/rewatchState.test.js` compares the two. Feature behaviour is in
[tv-shows.md](tv-shows.md#show-rewatch).

- **`rewatch_runs`:** a partial unique index `idx_rewatch_runs_one_active` on `show_key`
  (`WHERE status = 'active'`) allows one active run per show. A CHECK ties `ended_at` to a
  non-active status. `request_id` is unique, so a repeated Start returns the same run. Scope
  bounds are kept in `scope_season` and `scope_episode`.
- **`rewatch_episodes`:** primary key `(run_id, episode_key)`. `status` is `pending`,
  `completed` or `cancelled`, and `completed_at` is set exactly when it is `completed`. The
  `progress_snapshot_*` columns hold the local resume position taken once at Start. Indexes cover
  show and title coordinates and the IMDb, TMDB and TVDB episode ids for alias matching.
- **`rewatch_targets`:** unique on `(run_id, episode_key, provider, connection_id)`. It stores
  the frozen `server_id`, `account_id`, `item_id` and `mapping_json`, plus the `baseline`
  (`unread`, `watched`, `unplayed` or `unknown`), `original_watched`, `original_observed_at`,
  `original_watched_at` (the date a restore sends), `original_resume_ms` and the latest
  observation. Desired state, operation, status, settlement, generation, attempts, error, echo
  expiry and progress status are separate columns. CHECKs reject impossible combinations: a
  reset needs desired `unplayed`, a restore needs `watched`, a read needs `none`, a write needs a
  watched baseline, and a settled target cannot be `in_flight`. The plan's labels (`pending_read`,
  `restoring`, and so on) are derived in code and never stored.
- **Revision triggers:** insert and update on `rewatch_episodes` and `rewatch_targets`, delete on
  `rewatch_targets`, and update of `status`, `ended_at` or `show_key` on `rewatch_runs` advance
  `rewatch_runs.revision`. The Wipe Data preview binds to these revisions.
- **Cache triggers:** insert, update and delete on all three tables, and insert, update and
  delete on `rewatch_runs`, advance the `history` and `up_next` versions in `cache_versions`, so
  Up Next and Show Detail update across processes.
- **Reviews:** `manual_watch_reviews` gains `rewatch_run_id` and `rewatch_episode_key`. A rewatch
  review stores a scoped `media_key` (`rewatchReviewMediaKey`), so the existing unique `media_key`
  index is unchanged. The partial unique index `idx_manual_watch_reviews_rewatch_binding` on
  `(rewatch_run_id, rewatch_episode_key, connection_id)` makes the binding unique.
- **Played-flag marker:** a new `watch_history` row written from an app played flag stores
  `played_flag: true` inside its existing `watch_provenance` JSON. No column is added. Rows written
  before the marker existed have no marker and are treated as before.
- **Backups:** the three tables are included in full Plekt backups (`rewatchBackup.js`) and are not
  in browser exports. Open targets in a restored backup are quarantined until reconciled.

## `live_tracking_cache`

Written by `upsertLiveTrackingCache` in `server/src/utils/dataRepo.js` (the data repository):

```
session_id      TEXT PRIMARY KEY  -- e.g. "plex:<id>:<season>:<episode>"
title           TEXT
source_platform TEXT              -- "plex" | "emby" | "jellyfin"
connection_id   TEXT              -- media_connections.id ('' for legacy/unscoped)
server_id       TEXT              -- remote server identifier
last_progress   REAL              -- 0..100
updated_at      INTEGER           -- epoch ms
completed_at    INTEGER           -- NULL while playing; set when progress ≥ 90 then session disappears
payload         TEXT              -- JSON session object (offset, duration, IDs, raw)
```

`handleNowPlaying` filters `WHERE completed_at IS NULL`. Rows with `completed_at`
set represent recently-finished sessions; they're kept temporarily so the dashboard
can show "just finished" state, then purged after 24h.

## `active_sessions`

Written by `upsertActiveSession`. **Configurable TTL enforced in code (5 minutes by
default):** `listActiveSessions` deletes rows with `updated_at` older than the active
session TTL on every read. The table will be
absent from queries when playback events haven't arrived recently - that's normal.

## `runtime_state` (single row)

JSON blob with:
- `nowPlayingRefresh` - timestamp bumped on webhook events; surfaced via the
  `X-Now-Playing-Refresh` response header so the dashboard knows to reload history
- `forceSyncState` - current force-sync status (`"running"`, `"done"`, `"error"`)
- `forceSyncLog` - streamed log text from the last force-sync run
- `lastCronAt` - epoch ms of the last successful scheduled tick

## `settings`

Internal `simkl-batch-budget:<hash>` rows contain only a reservation owner and reset
timestamp. The hash scopes the client/account without storing credentials or raw
account IDs. Atomic acquisition prevents another batch process from probing during
the hold. Reservations survive backup/restore; expired holds admit a fresh check,
and an old owner cannot release a newer reservation. These rows are separate from
the media configuration object.

`tracker-full-sync-plan:<provider>` stores one private preview with account/generation,
state fingerprints, typed item actions, one-hour expiry and a one-time apply claim.
The connection's `full_sync_json` exposes the public item list, progress and backup
result. Plans contain history metadata but no credentials. Changing accounts, state,
policies or mappings invalidates approval; a consumed plan cannot be replayed.

`user_history_import` (in an added user's own database) holds the one-time history
import summary for the Dashboard card: status, start/finish times, a backup-failed flag,
a dismissed time, and per provider (`emby`, `jellyfin`, `plex`) the imported, skipped,
failed and ambiguous counts with an optional error code. `skipped` excludes `ambiguous`
(possible rewatches or duplicates that were not imported); summaries stored before this
change still include the ambiguous rows in `skipped`. No titles, URLs or keys.
Written by `server/src/utils/userHistoryImport.js`.

JSON blob with provider mode and non-secret connection configuration, legacy manual
Plex URL/token, Emby/Jellyfin URL/API key/user ID, TMDB key, Fanart.tv key, YouTube key,
OMDb key, and Seerr credentials. Managed account and Trakt tokens live encrypted in their
dedicated connection tables and are adapted into runtime configuration only in memory.
Written by `POST /api/config`, read by everything that calls the media server APIs.

## `watch_history` id indexes

`watch_history` has single-column indexes on `tmdb_id`, `tvdb_id` and (migration 81) `imdb_id`. The
`imdb_id` index lets a lookup by any of the three ids (`media_type = ? AND (imdb_id = ? OR tmdb_id = ? OR
tvdb_id = ?)`, used by the tracker recheck's per-item state token) run as a multi-index OR instead of a
scan of the whole table. The migration only creates the index and changes no row.

## `watch_history` History-page columns

History paging also exposes two virtual, derived columns used only for indexed same-day
collapse: `history_day` (the calendar date from `watched_at`) and `history_daily_key`
(the existing movie or show/season/episode identity expression). The composite
`idx_watch_history_daily_key_order` index lets the History page keep whole-library
same-day semantics without sorting the whole table for every page. Because both columns
are virtual, inserts, edits, imports, restores, merges, and rematches cannot leave a stored
key stale.

The chronological History read can seek from the last visible timestamp and record ID
using `idx_watch_history_watched_id` or `idx_watch_history_type_watched_id`. The same-day
filter still runs before paging. The cursor also carries the stored history generation,
so edits and imports trigger a fresh traversal. Existing offset reads remain available.

Migration 33 also normalizes existing base fields that used to be repaired on every read:
HTML entities in `title`, malformed specials coordinates such as `S0?E03`, and missing
`season`/`episode` values recoverable from the title. New inserts, title edits, and watch-
history restores apply the same pure projection before writing.

## `watch_history` artwork columns

Custom artwork selected from media detail pages is stored on each watch row:
- `poster_url` - selected poster or locally cached `/media/posters/...` URL
- `logo_url` - selected transparent logo/title art URL
- `backdrop_url` - selected background/backdrop or locally cached `/media/backdrops/...` URL

For TV shows, grouped show summaries expose the canonical poster from `media_artwork`
when one exists; episode rows retain their own poster so episode stills remain
independent.

Episode title repair state is stored alongside each episode row:
- `episode_title_status` - `resolved`, `missing`, `retryable_error`, or
  `no_title_provided`; verified title-less rows are excluded from the actionable repair list
- `episode_title_checked_at` - epoch-ms time of the last authoritative repair check
- `episode_title_resolution_error` - bounded, non-secret error text for a retryable lookup

## `media_artwork`

Show-level poster overrides are stored separately from `watch_history`:

- `identity_key` - provider alias (`tv:tmdb:<id>`, `tv:tvdb:<id>`, `tv:imdb:<id>`) or normalized show-title key
- `media_type` - currently `tv` for canonical show posters
- `title`, `tmdb_id`, `tvdb_id`, `imdb_id` - identity values known when the poster was saved
- `poster_url` - selected or locally cached show poster
- `poster_source` - `manual` for Edit Images selections, or the source used by a future automatic resolver
- `updated_at` - last update timestamp

An Edit Images poster change updates all known aliases for the show. It never copies
the show poster into episode rows.

## `season_artwork`

Season posters chosen in the Edit Images "Season Posters" tab:

- `identity_key` - the same provider alias keys as `media_artwork`
- `season_number` - season the poster belongs to (`0` for Specials)
- `poster_url`, `poster_source`, `updated_at` - as in `media_artwork`

Primary key `(identity_key, season_number)`. Provider identity keys are used when available;
title is the fallback for shows without provider ids. `getCanonicalSeasonPosterUrls` returns
these ahead of the cached TMDB/TVDB season art, so Up Next, Recently watched and the upcoming
calendar pick them up. Saved through `POST /api/update-watch` with `artwork_scope: "season"`
and `season_number`; the watch row's own `poster_url` is not changed.

## `personal_ratings`

Personal ratings are local user data. Movie and TV rows use their own provider
identity; episode rows use the parent show's provider identity plus `season` and
`episode` in `media_key`. Episode-level provider IDs are stored separately so a
provider write can address the leaf item without changing the canonical key.
`origin` identifies `manual`, `import`, or `reconcile` writes and
`canonical_updated_at` supplies ordering for conflict resolution and queue intents.
Startup migration 17 merges older episode aliases that share a show title and
episode coordinate, keeping the canonical media-page row and the latest rating.
Migration 52 re-keys title-keyed episode ratings whose show title carries a
release year (`Ludwig (2024)`) to the bare-title key (`episode:title:ludwig:s2e1`).
Where both rows exist, the newest rating wins, and its source and queue rows
replace the other row's for the same providers.
Migration 20 adds the episode identity/origin columns and the isolated rating
source, queue, and run tables. The Ratings page reads the canonical records, while
`poster_url` remains the episode's own artwork.

## Personal rating sync tables

The `provider` column of all three rating sync tables is free text (migration 58 rebuilt them
without the old `CHECK (provider IN ...)` lists). `personalRatingRepository.js` checks every
write against the media servers plus the registry's rating-capable trackers, and rows for any
other provider (from a restore or a downgrade) are kept but never claimed, retried, listed or
counted.

`personal_rating_sources` stores the latest observation for each `(provider, connection_id, media_key)`,
including the provider item ID, remote rated/unrated state, snapshot generation
(`idx_personal_rating_sources_snapshot`), last inbound timestamp, last outbound intent marker,
and a bounded error/status. An unchanged rating is not rewritten, so `last_seen_at`,
`last_snapshot_generation` and `last_complete_snapshot_at` date the row's last change. Do not use
them to decide that a rating was removed: a check compares its own list with the stored rated rows,
and `personal_rating_sync_runs` records when the last check ran and whether it was complete.

`personal_rating_sync_queue` has one row per `(provider, connection_id, media_key)`. A newer local or
reconcile intent replaces the older pending intent, which prevents stale ratings
from being delivered after a quick edit/remove sequence. `processing` rows have a
lease owner and expiry so a crashed worker can be reclaimed; transient failures use
`failed` plus `next_attempt_at`, while `not_found` and `reauth_required` await an
explicit retry.

`personal_rating_sync_runs` records one current snapshot generation per `(provider, connection_id)`,
its baseline/import mode, completion marker, counts, cursor, and last error. Missing
remote ratings are only treated as clears after a previous complete generation, so
an incomplete provider response cannot bulk-clear local ratings.
Held mass-removal scans retain the previous baseline and store provider counts, missing
keys and display titles in `cursor_json.ratingHold`. Their stored status is `partial`;
the repository/API exposes `held` until approval or dismissal. No migration is needed.

## Personal watchlist tables

`personal_watchlist` remains the compatibility-facing current present-set. Every local
add, local removal, provider-originated removal, watched completion, or restore writes an
append-only `personal_watchlist_mutations` row and advances `personal_watchlist_meta`.
Absent mutations are retained as tombstones so a restart or rapid re-add cannot lose a
removal. The latest canonical revision, rather than the provider timestamp alone, wins.

`personal_watchlist_provider_items` is deliberately scoped by provider connection,
remote user, representation, and media key. It supports duplicate provider copies and
records whether Plekt owns each item or container. Queue rows explicitly store
`desired_state` (`present` or `absent`), so an absence can never be confused with “no
work”. Processing rows have a lease; transient failures retry with backoff, while
`not_available` and `reauth_required` remain visible for an explicit retry.

`personal_watchlist_sync_runs.complete_snapshot` is the safety gate for remote deletion:
only a successful complete snapshot may interpret a previously owned item missing from
the next snapshot as a confirmed provider removal. Restore resets remote observations,
queue success markers, and snapshot completion, records a restore revision, and stores a
separate restore-pending flag until explicit publish.

## Playlist tables

The UI calls these Playlists; the tables keep their original `personal_list` names.
Migration 43 rebuilt `personal_lists` and `personal_list_items` (the `media_type` CHECK had
to accept `episode`). Existing lists kept their items and got `position` numbered from the
old newest-first order; they have no target rows, so they stay Plekt-only.

- `personal_lists`: `deleted_at` / `deleted_origin` (`local` or a provider) mark a playlist
  in Recently deleted; active lists have `deleted_at IS NULL`. Names are unique
  case-insensitively among active lists only (partial index
  `idx_personal_lists_active_name`), so a deleted playlist does not block reusing its name.
  `order_updated_at` records the last Plekt-side reorder, so an app-side reorder is
  imported only when Plekt's order did not change since the last sync.
- `personal_list_items`: ordered by `position`; a new item takes the next position and a
  re-add keeps its place. Episode items use the `personal_ratings` convention: `tmdb_id` /
  `tvdb_id` / `imdb_id` are the show's ids, plus `show_title`, `season`, `episode`, and
  `episode_*` ids. A CHECK requires season and episode on episode rows.
- `personal_lists.kind` (migration 44, widened by migration 45): `movie`, `tv`, or `mixed`
  (movies and episodes together), fixed at creation; NULL only for a
  playlist that was empty when the column arrived, until its first item (a Plekt add or
  an imported app add) sets it. Migration 44 typed existing playlists by their items and
  split a mixed one: the original keeps its name and movies as `movie`, and its shows and
  episodes move to a new `Name (TV)` playlist (`(TV) (2)` on a name clash) with the same
  deleted state and copies of the `present` targets without a remote id, so the push
  creates the app copies and removes the moved entries from the original's.
- `personal_lists.rule_json`, `rule_checked_at`, `rule_error` (migration 47): automatic
  playlists (server side built; the Playlists page does not show them yet). `rule_json` is
  NULL for a manual playlist; otherwise the rule `{ source: "library" | "catalogue", genres,
  genreMatch: "any" | "all", yearFrom, yearTo, watched: "any" | "unwatched" | "watched",
  addedWithinDays, limit, order: "newest" | "oldest" | "title" | "random" | "rating" }`, with
  `rule_checked_at` the last evaluation time and `rule_error` why the last one failed. `kind`
  stays `movie` or `tv`. `server/src/utils/playlistRuleEngine.js` evaluates it hourly (from
  the scheduled playlist pass) and on Refresh now, and replaces the items; a failed library,
  TMDB, or episode read changes nothing and sets `rule_error`.
- `personal_lists.rule_hold_json`, `rule_hold_confirmed_at` (migration 48): a rule check that
  would remove at least 3 items that are also more than half the playlist is held whole (no
  adds or reorders either) as `{ removal_count, item_count, desired_count, held_at }`.
  Confirm sets `rule_hold_confirmed_at` and re-checks, applying even a large removal; Discard
  clears the hold and keeps the items until the next hourly check, which holds again if still
  needed. Kept here rather than in `personal_list_held_changes`, which is keyed per app target.
  An episode replaced by its own show's next episode does not count toward the hold.
- `personal_lists.remove_watched` (migration 49, default 0): "Remove items once watched".
  `server/src/utils/playlistWatched.js` deletes a movie or episode item whose latest trusted
  watch is later than the item's `created_at`, every scheduled playlist pass and before each
  rule check; the next push removes it from the apps.
- `personal_list_handoffs` (migration 49): `(list_id, identity, handed_off_at)`, one row per id
  key (`movie:tmdb:123`, `show:tvdb:456`) of a title an automatic playlist removed as watched.
  The rule never adds those titles back, even after an unwatch, a rule edit, or turning the
  switch off. Cascades when the playlist is deleted.
- `personal_list_items` with `media_type = 'tv'` (a whole show) exist only from before
  TV playlists held separate episodes. `server/src/utils/playlistShowConversion.js`, run at
  the start of each scheduled playlist pass for every playlist (Plekt-only and deleted
  ones too), replaces each with every episode the TMDB metadata lists (specials and unaired
  included) minus its exclusions, at the show's place; episodes already present keep theirs.
  The show's ledger rows are relinked to the episode keys so the push keeps the app entries.
  A failed fetch keeps the show and retries next pass; the sync skips a playlist until its
  shows are converted.
- `personal_list_item_exclusions`: episodes of a pre-conversion show item removed in an app.
  Only the show conversion reads it now; nothing writes new rows. Cascades when the show
  item is removed.
- `personal_list_targets`: one row per `(list_id, provider, connection_id)` a playlist targets, with the remote playlist id
  and last seen name. `desired_state = 'absent'` keeps a deselected connection's row (and its
  remote id) until that connection's playlist is deleted. `not_found_passes` / `missing_since`
  count definite not-found reads, since one not-found is never a deletion.
  `unidentified_count` is how many entries of that connection's playlist the last pull could not
  identify (left in the app untouched; the Playlists page shows a note per server).
- `personal_list_entry_ledger`: what Plekt last wrote or saw per remote entry
  (`(list_id, provider, connection_id, remote_entry_id)`, indexed by `idx_personal_list_entry_ledger_item`;
  `remote_entry_id` is Plex `playlistItemID` or Emby/Jellyfin `PlaylistItemId`). App-side
  changes are diffed against this ledger, never against the other side's live state, so
  Plekt's own writes are not re-imported. `absent_reads` counts consecutive reads missing
  the entry, since one short read never drives a removal. Cascades from its target row
  via `(list_id, provider, connection_id)`.
- `personal_list_item_availability`: whether each item resolved in each targeted connection's
  library on the last push (`(list_id, media_key, provider, connection_id)`; `available` / `missing`, with a `reason`; `episode_count` was for
  the retired series items). A lookup that failed leaves the previous row; an item the app playlist still
  holds counts as available even when the lookup missed it. Written by
  `server/src/utils/playlistPushEngine.js`; cascades when the item is removed.
- `personal_list_held_changes`: app-side changes the pull pass held for confirmation instead
  of applying (`(list_id, provider, connection_id, kind)`; `kind` `removals`: at least 3 user removals that are more than half the
  ledger in one pass, with the remote `entry_ids` as JSON; `kind` `delete`: a concluded app
  deletion while more than one playlist of the same connection reads as not found). Setting
  `confirmed_at` makes the next pull apply it; discarding forgets the held ledger rows (the
  push re-adds them) or clears the remote id (the push recreates the playlist). Written by
  `server/src/utils/playlistPullEngine.js`; cascades from its target row
  via `(list_id, provider, connection_id)`.

The indexes on columns added by migration 43 are created by that migration, not
`schema.sql`, because `schema.sql` runs before migrations on older databases.

Route actions on `POST /api/personal-media` (`server/src/routes/personal.js`) that write
these tables, each scheduling a debounced sync:

- `list-create` / `list-update`: `providers` sets the target apps. A newly selected app must
  be connected; an already selected app may stay while disconnected. Deselecting an app with
  a remote playlist marks it `absent` (the sync deletes it); without one the row is dropped.
- `list-create` needs `kind` (`movie`, `tv`, or `mixed`; 400 `kind_required`).
- `list-add`: a new item takes `position` 0 and shifts the rest down; re-adding keeps its place.
  The item must match the playlist's type (400 `wrong_type`; a `mixed` playlist takes movies and
  episodes), a whole show is refused
  (400 `show_needs_episodes`), and the first item of an untyped playlist sets its `kind`.
- `list-add-episodes`: the picked episodes of one show go to the top as one block in episode
  order; episodes already present keep their place. `show-episodes` (read-only) returns
  every episode the metadata lists for the picker.
- `list-reorder`: `order` must be every media key of the playlist, else 409. Sets
  `order_updated_at`. The pull pass imports an app-side reorder only while
  `order_updated_at` is not later than that target's `last_synced_at` (and the target has no
  `last_error`); importing sets `order_updated_at` too, so a second app reordered in the same
  pass is moved back.
- `list-delete`: every playlist is soft-deleted (`deleted_origin = 'local'`) and its held
  changes cleared. `list-restore` clears the soft delete; when an active playlist took the
  name it answers 409 with `code: "name_taken"` and changes nothing, and the page asks for a
  new `name` to send. It also drops `absent` targets whose app playlist is already gone, and
  resets the `present` targets' not-found and error state so the push recreates them.
  `list-purge` hard-deletes a soft-deleted playlist once no connected app still holds a copy.
- `list-held`: confirm or discard a held change. With `ROLE=web` it only records the
  decision and the worker's next scheduled pass applies it.
- `list-import-candidates` (read-only, `server/src/utils/playlistImport.js`): each connected
  app's playlists that no `personal_list_targets.remote_playlist_id` links yet (a soft-deleted
  playlist's link still counts). Smart playlists are left out and counted in `smart_skipped`;
  an app whose list read fails comes back with `status: "error"`, never as an empty list. Each
  candidate carries its entry count, a `kind_guess` (`movie`, `tv`, `mixed`, or `empty` when it
  holds no movie or episode), `other_count` (entries that are neither), and `clash`:
  `name_taken`, `merge_into` (a live playlist of the same name, trimmed and case-insensitive,
  whose type can take it: same type, Mixed, or untyped, and that has no playlist in that app
  yet), and `same_name` candidates in other apps.
- Automatic playlists (`rule_json` set): `list-add`, `list-remove`, `list-add-episodes`, and
  `list-reorder` answer 409 `code: "automatic_playlist"`. `list-create` accepts `rule`
  (validated, 400 `code: "invalid_rule"`; `kind` movie or tv only; Recently added only with
  the library source; the catalogue source defaults to a maximum of 100). `list-update`
  accepts `rule` only for an automatic playlist (400 `code: "not_automatic"`) and resets the
  check time. `list-refresh-rule` checks at once, rereading the libraries (`ROLE=web`: 202,
  marked due for the worker). `list-rule-held` with `decision` confirm or discard.
  `list-stop-rule` runs a last one-way push (so app edits made while automatic are never
  imported), then clears the rule and any hold. The push for an automatic playlist removes
  app entries the rule does not want, re-adds removed ones at once, and forgets ledger rows
  whose entries left the app; the pull imports only renames and app-side deletion.
- `list-rule-genres` (read-only, `server/src/utils/playlistRuleCatalogue.js`): body `kind`
  (`movie` or `tv`, else 400). Reads each connected app's library catalogue (every movie and
  show with genres, year, added date, rating, and ids; Plex genre membership read per genre,
  since its list responses carry only a few tags; cached per app for 50 minutes; a failed or
  short read is an app `status: "error"`, never a partial library) and returns `genres`: TMDB's
  genres for that kind plus the apps' genres, merged by a key that ignores case, spacing, and
  punctuation and maps known alternate spellings (`Sci-Fi` and `Science Fiction`); a merged
  genre carries TMDB's name where TMDB has one, its `tmdb_id` for that kind, the `providers`
  reporting it, and `app_titles`. `apps` gives each app's read status.
- `list-import` (`importAppPlaylists` in the same file) takes `picks`: `{ provider,
  remote_playlist_id, mode: "merge" | "separate", merge_into?, targets }`. Each app playlist is
  re-read (gone or smart is refused), then all picks are linked in one transaction, so any
  refusal changes nothing: already linked (`already_linked`), a merge of Movies with TV
  (`kinds_differ`), or a playlist that already has a playlist in that app (`app_taken`).
  Separate creates a playlist of the guessed type (untyped when empty), named `Name (App)` when
  the name is taken or another pick shares it. Merge links into `merge_into`, or, without it,
  groups the merge picks of one name into a new playlist. The source app's target row gets
  `remote_playlist_id`, `remote_name` set to the app title (so the Plekt name wins and the
  push renames the app playlist), and an empty ledger; the other ticked apps are added as
  targets, and no other app is touched. The route then runs each playlist's first sync
  (worker roles only): with an empty ledger the pull imports every identified entry and the
  push only adds. Returns `imported` and per-playlist `lists` (`added`, `unidentified`,
  `errors`).

`GET` returns each active playlist with its selected `providers` (sync status), per-item
`availability` for those apps, and `held_changes`, plus `deleted_lists` and
`playlist_providers` (which apps are connected).

## `watch_history` sync retry columns

The scheduled dispatcher tracks its automatic-retry backoff on each watch row:
- `sync_retry_count` - consecutive failed dispatch attempts (reset to 0 on
  success or by the manual Retry Sync action)
- `sync_next_retry_at` - epoch-ms timestamp before which the scheduler will not
  re-dispatch this record (exponential backoff: 1 m → 5 m → 15 m → 1 h → 6 h)

After 10 failed attempts the record is terminal and only a manual Retry Sync
re-queues it. See [scheduled-sync.md](scheduled-sync.md).

## `audit_log`

Written by `writeAuditLog(action, { ip, detail })`. Actions logged:
- `login.success` / `login.failure`
- `credentials.updated`
- `sessions.revoked`
- `webhook-secret.rotated`
- `media.deleted`
- `settings.saved`
- `backup.restored`
- `companion_token.created` / `companion_token.revoked` / `companion_token.refused`

Not exposed via API - query the database directly for ops review:
```sh
sqlite3 data/plembfin.db "SELECT ts, action, ip, detail FROM audit_log ORDER BY ts DESC LIMIT 50;"
```

## `watch_audit_events` retention

Summary columns (type, media key, phase, source, status, timestamp) are kept indefinitely. The
`payload` column has two limits for `source_event` rows:

- **Write-time trim:** a valid (`received`) source event keeps `watchProvenance` and `request`,
  but its `rawPayloadDebug` is replaced by `{ trimmed: true, originalBytes, topLevelKeys, ids }`
  (`auditSourceEventPayload` in `utils/watchAudit.js`). Rejected (`ignored`) events keep the full
  payload, because they are the ones that need troubleshooting. Raw provider bodies were about 95%
  of received payload bytes.
- **90-day prune:** each tick `pruneWatchAuditPayloads` sets `payload = NULL` for source-event rows older than
  90 days, in batches of 2,000. The partial index `idx_watch_audit_payload_created` serves it.
  Readers already handle a null payload (`parseJson` returns null), and the audit view shows
  "No additional payload was stored."

Other audit event types retain their payloads.

Disk space is not reclaimed until the next startup runs `VACUUM`, and the first payloads reach the 90-day window
about 30 November 2026.

## `diagnostic_log`

`diagnosticLogger.js` wraps `console.log` / `console.warn` / `console.error` and writes
each captured line here. Columns: `ts`, `level`, `category`, `role`, `instance`, `message`.
Secrets are redacted and known-spam lines are dropped before insert.

Writes are batched - entries buffer for up to a second and flush inside one transaction,
so a burst of output costs a single disk sync. The table is a ring buffer capped at 20,000
rows; the oldest rows are trimmed as new batches land, which keeps the Settings → Logs
query flat regardless of how long the process has been running.

Every process writes to this shared table, so the logs panel shows web and worker output
merged without reading other processes' files. `GET /api/diagnostic-logs` serves the panel
from an indexed query; `DELETE` on the same route clears the table.

Indexes: `diagnostic_log_ts`, `diagnostic_log_category_ts`, `diagnostic_log_level_ts` -
one per filter combination the panel offers.

The JSONL files under `data/logs` are a separate crash-forensics archive written
asynchronously. Nothing reads them at runtime, and they are pruned on boot to the last
20 files / 7 days.
