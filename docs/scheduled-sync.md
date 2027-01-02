# Scheduled Sync

The elected background worker runs `runScheduledTick()` **every minute**, timed from the start
of each tick so the cadence holds regardless of how long a tick takes; a tick that overruns a
full minute skips the periods it consumed rather than running back to back
(`nextTickDelayMs()` computes the delay). In the
default `ROLE=all` deployment this is the same server process as the UI. A SQLite
lease ensures only one `all` or `worker` process runs scheduler work and the Plex
notification listener. The lease is renewed every 10 seconds and expires after 60.
The existing per-process overlap guard remains in place.

Lease renewal, scheduled ticks and job polling schedule their next attempt even
after an error. Daily database maintenance records failed attempts too, avoiding
minute-by-minute retries. Each user's tick prunes old live-change events even
when no dashboard is open.
Once per day for each user, the scheduler also trims recognized raw request and
response body fields from Sync Activity debug data older than 90 days. Rows and
operational metadata, including retry and dismissal decisions, are retained.

While the first setup transfer (Initial sync) is still incomplete — running, waiting
for quota, interrupted, partial, or failed — `runScheduledSync` skips the tick and the
sidebar reads **Sync - Hold**. Resolve or finish Initial sync before ordinary scheduled
sync resumes. Titles a destination's libraries do not have never hold it: a destination with only those
left is stored as completed (`settleDestination` in `initialSyncStore.js`, the one rule for the stored
job, the page and this check). Jobs v2.7.1 stored as partial for that reason are corrected at startup and
on the next tick (`settleInitialSync`), with no need to run setup again.

Before Continue in setup the tick runs, but leaves out the imports of recently watched titles, the availability
repair in step 4 below, and every resume position and Up Next write (`setupImportIsPlektOnly` in
`initialSyncStore.js`). The Up Next feeds are still read. The first tick after the hold ends runs the catch-up at
once and asks for the postponed Up Next push.

A server or tracker left out of the first sync (`firstSyncLeftOut` in `initialSyncStore.js`: unticked before Continue, or left
out on the Initial sync page) gets no older watches from scheduled sync. The availability repair neither marks it nor
reads it, and a watch dated before the first sync that a recently watched import finds later, retries included, skips
it. New watches go to it as usual; Sync tools fills the older ones. Installs without a first sync are not affected.
For a tracker the rule sits in `trackers/backlogGate.js`, which every automatic tracker send passes, retries and queued
writes included. A send the person asks for by name (Force Sync, Retry Sync) still goes out.

Under **Start fresh** the recently watched imports leave out every watch the server dates before Continue
(`freshStartAt` in `initialSyncStore.js`), so those titles reach neither history nor Manual Watch review. Plex marks are
judged by their last viewed date. A watched flag without any date cannot be shown to be new, so this check leaves it alone. An
earlier Trakt or Simkl date from before Continue does not replace the date of a new watch. Imports the person starts
and Force Sync are not limited. Trackers and Silo need no such rule: their checks only bring in watches made after they
were connected.

Exception, **Leave these out and resume sync**: the person can leave the titles a media server held out of that server
(`POST /api/setup/initial-sync/left-out`). `initialSyncHoldsScheduledSync()` stops holding once every destination is
finished, left out or answered; the page's sidebar rule reads the same answer (`holdsSync`). Each title is stored per
connection in `left_out_titles` (`utils/leftOutTitles.js`) and matched by type, season, episode and any ID both sides
carry, or by title when they share no kind of ID. Nothing automatic writes such a title to that server: live events,
scheduled sync, retries, unwatches, resume positions, Up Next refreshes and hides, rewatches, new library items, merge
or overwrite, later transfers, and the clear and send of a restore. Each path checks before it records an echo marker.
Other servers, a second one of the same app included, still get it. Allowed: single-title Force Sync, a Full Sync row
approved by itself (never by approving a server or everything), Remove or Clear in Up Next, the webhook test's own
unmark, and finishing a rewatch that had already unmarked the title. A confirmed write the person asked for, **Retry
held** included, removes the record; **Hold sync again** removes all of that server's records. The choice is part of
the backup.

Exception, **Come back later**: once every media app is finished with nothing held and only trackers
still hold titles, the Initial sync page offers *Come back later*
(`POST /api/setup/initial-sync/defer`, stored as `deferredTrackers` on the job header). Scheduled
sync then runs again (`deferredTrackersOnly` in `initialSyncStore.js`) and the sidebar no longer reads
Sync - Hold; the chip reads "Initial sync · Trackers later". Normal tracker sending continues, but a play
for a title still held for a tracker (identity or date holds, `initialSyncHeldGate.js`, called from
`trackerBacklogSkipReason`) is skipped as a deliberate, non-retryable skip with the reason "Held on the
Initial sync page"; explicit Force Sync targets are not blocked, and neither is the retry of a write
Force Sync started. Those plays reach the tracker through
the Initial sync recheck once the title is resolved. Automatic retries follow the same rule
(`trackerHoldApplies`, set by `trackerIntentWorker.js` and `syncDispatchQueue.js`): a held watch that never
reached the tracker is closed and left to that recheck, while an unwatch, or a send whose outcome is
unknown, stays queued and is looked at again every 30 minutes (`holdOpenTrackerWriteIntents`). The hold returns by itself if a media app goes back
to waiting, running, interrupted or failed, or is left with held titles after a recheck, and **Hold sync again**
takes the choice back. Held titles stay out of the tracker while a media app is being rechecked.

Recent-watch catch-up skips individual items that fail and continues the batch.
Plex checks at most six libraries per pass and saves the next section to check,
so larger libraries rotate across passes and continue after a restart.

The lease belongs to the admin database and is checked there even while the elected
worker runs an added user's tick or claims that user's queued job. Jobs and sync data
remain in that user's database. Catch-up, playlist, maintenance and tick cadence state
are kept per user, so the admin's run cannot consume an added user's scheduled turn.

Dropped-title drains also keep their timers and in-flight runs per user/provider.
Overlapping event and scheduled passes join the current connection generation's
run and drain again when a newer action arrives. Each remote write claims its
durable outbox row atomically, fencing connection, account, action and desired state,
so a separate web/worker process cannot send the same action concurrently. Claims
heartbeat every thirty seconds and recover after three minutes without a heartbeat.
Unrelated remote observations preserve claim ownership and failed-write cooldowns.
Failed writes retain their intent for an hour before retry; a new explicit action
clears that cooldown and remains eligible immediately.

Before applying the restore admission gate, the worker recovers an operation whose
heartbeat is more than three minutes old. Recovery rechecks the owner and heartbeat
inside the SQLite transaction, so a replacement operation or renewed heartbeat stays
protected. An interrupted restore therefore cannot leave live playback tracking and
scheduled history recording paused indefinitely.

The lease prevents concurrent scheduler ownership. A process crash during an
already-issued media-server API call cannot make that remote call exactly-once;
Plekt's persisted loop detection and idempotent watched/unwatched writes provide
recovery protection.

For Silo, the scheduler uses the monitoring key to read finalized sessions in
overlapping windows. The bound account, profile and selected libraries scope
both the read and the durable receipts. The sessions WebSocket prompts a read,
and scheduled REST catch-up recovers missed notifications. Profile reads
reconcile watched and resume state. Silo writeback uses timestamped webhook
requests and reads the bound profile's state before retrying an uncertain
delivery. See [Silo watch sync](settings.md#silo-watch-sync) for configuration
and the history precision limit. Distinct outbound watch timestamps are kept,
but two plays of one title sent in the exact same second collapse into one Silo
history row. On Silo `build-3330`, Plekt recovered an episode rewatch through
Scheduled Sync after a restart and preserved its source timestamp.
Before sending a queued Silo watch to a tracker, Plekt verifies that the
original profile connection still monitors a library that contains the item.

The same logic runs on demand via:
- `GET /api/cron-sync/status` - returns the last cron trigger/result as JSON for
  automation that needs a reliable success/failure signal after a streamed run.
- `POST /api/cron-sync` - `handleCronSync` (streams a text log back, auth by API key
  or session cookie). An optional JSON body `{ "excludedConnectionIds": [] }` names servers this
  run does not read. They stay destinations, their Continue Watching snapshots and the shared
  provider feed are left alone, and the run does not postpone the next automatic catch-up. The
  final `RESULT:` line has `servers` with each server's `found`, `resumed` and `error`.
- `GET /api/cron-sync/servers` - the servers a manual run can read, with the reason when one can't be.
- `POST /api/force-sync` - queues durable worker work for an API client to poll;
  `POST /api/stop-force-sync` cancels queued or running work.
- `POST /api/force-sync/media` - an authenticated, title-scoped detail-page action.
  Its `mode` is `full`, `push`, or `pull`; `push_to` and `pull_from` optionally
  select one of Plex, Emby, or Jellyfin. The response returns an operation id,
  and `GET /api/force-sync/media/status?id=...` exposes live log lines and the
  final result for the popup terminal.
- `GET /api/rating-sync/status` - reports the independent personal-rating queue,
  connected providers, and per-provider snapshot runs.
- `POST /api/rating-sync/run`, `/api/rating-sync/push`, and
  `/api/rating-sync/retry` - run a rating snapshot, explicitly push local ratings,
  or retry failed/not-found/reauthorization-required rating work.

Manual cron and force-sync requests are stored in `background_jobs`; their ordered
logs live in `background_job_logs`. The web process relays logs while the leaseholder
executes the job, so disconnecting a browser does not stop it.

The Plekt Companion job (`companion_match`) matches uploads and saves them as watches. It uses the same queue, checked
every 30 seconds. It sends nothing itself: the pending sweep sends current watches. It runs in short chunks and goes back to the queue between them, so a large import cannot hold up another user's jobs. See
[companion.md](companion.md).

## Event-triggered Up Next provider sync

The unified Up Next projection is also reconciled automatically when a queue input
changes: canonical watch/resume progress, a changed provider feed snapshot, a server-side
dismissal/restore, or a changed cached projection. The worker queues one singleton
`up_next_sync` job for a burst of changes, builds the latest mixed movie-and-episode
projection (up to 100 items) when it runs, and pushes it through the configured native
provider rails. The push only adds to those rails; an entry the app lists that the
projection lacks is left in place, never hidden (`docs/decisions.md` entry 36). The
dashboard does not need to be open. If another change lands during
the push, one follow-up job is queued after it finishes; the push's own feed reads are
excluded from this trigger so it cannot loop on itself.

This event-triggered push is disabled when **Up Next sync** is disabled in configuration, and sends nothing before
Continue in setup.
The scheduled provider-feed catch-up remains the 15-minute backstop described below,
so an external provider change is still discovered even when no local queue mutation
has occurred.

### Confirmed Continue Watching removal sync & retry dispatch

When `upNextSync.enabled` is enabled (the default), scheduled catch-up also detects and
propagates confirmed native Continue Watching removals across Plex, Emby, Jellyfin, and
Silo (both primary and secondary connections):

1. **Scoped complete-snapshot baselines (`up_next_removal_snapshots`):** Each connection's
   native Continue Watching / Resume read records a baseline only on a complete,
   monitored-library-scoped response (`continuity_valid = 1`). Plex requires a complete
   inner-hub `/hubs/continueWatching` response (`more === false`); Emby uses only
   `/Users/{id}/Items/Resume` (its `Filters=IsResumable` discovery fallback never
   authorizes removal candidates); Jellyfin uses `/Users/{id}/Items/Resume`; Silo uses
   the resolved `/api/v2/home/sections/{id}/items` Continue Watching section paired with
   complete catalog scope. Incomplete, partial, or failed scans invalidate continuity
   without generating candidates.
2. **Per-provider live corroboration (`corroborateRemovalCandidates`):** An item missing
   between two consecutive complete scoped snapshots is verified live before dismissal:
   - **Emby:** Confirms `UserData.PlaybackPositionTicks > 0` (native `HideFromResume?Hide=true`
     removes from `Items/Resume` while keeping positive ticks and preserving `Played`/`PlayCount`)
     and no new completion.
   - **Plex:** Confirms `/library/metadata/{id}` still has `viewOffset > 0`, excluding
     expired items (15-week window) and Next Up entries.
   - **Jellyfin:** Confirms `PlaybackPositionTicks === 0` with unchanged `Played`,
     `PlayCount`, and `LastPlayedDate` (distinguishing explicit resume clears from watches
     or unwatches).
   - **Silo:** Checks `/api/v2/progress?status=in_progress` and catalog detail, accepting
     both native UI Home dismissals (positive position retained) and explicit position
     clears (`position = 0` when not completed).
3. **Interval playback precedence & `item`-scoped dismissal:** If Plekt already recorded
   a verified newer positive playback position (`position > 0`) inside the detection
   window `[window_start_at, window_end_at]` newer than `prior_source_updated_at`, or a
   newer canonical watch/unwatch transition, the candidate is skipped. Otherwise
   `applyConfirmedContinueWatchingRemoval` clears local `playback_progress` (preserving
   watch history and unrelated Next Up episodes), writes an `item`-scoped row in
   `up_next_dismissals`, and enqueues per-destination rows in `up_next_removal_jobs`.
4. **Durable retry dispatch (`processPendingUpNextRemovalJobs`):** Runs at the end of
   every scheduled tick (and after automatic Up Next sync passes), dispatching hides
   independently per connection (`PUT /actions/removeFromContinueWatching` on Plex,
   `HideFromResume?Hide=true` on Emby, `{ PlaybackPositionTicks: 0 }` on Jellyfin,
   `DELETE /api/v2/progress/{id}/position` on Silo) with up to 20 attempts and backoff
   from 30 seconds to 1 hour. Verified newer positive playback revives the item, retires
   the dismissal, and cancels any pending/failed removal jobs; undated or stale positions
   never revive.
5. **`upNextSync.enabled` toggle & baseline reset:** Disabling `upNextSync.enabled`
   skips native snapshot recording, candidate corroboration, and removal job dispatch, and
   calls `resetAllUpNextRemovalSnapshotContinuity()` so re-enabling starts cleanly with
   a new baseline instead of replaying stale intervals. Toggling `upNextSync.enabled` in
   Settings also resets snapshot continuity immediately.

Force Sync runs history reconciliation with four bounded workers. Its read-only preview
checks cancellation between watched-library pages and does not save a cancelled plan.
Series/season watched-state webhook batches also process at most four episodes at once.
Force Sync also supports an opt-in read-only preview. `POST /api/force-sync/plan` queues
the preview and returns a job id. Once the job result contains a `planId`,
`GET /api/force-sync/plan/:id` returns the summary and paged action details, while
`POST /api/force-sync/plan/:id` confirms a draft. Plans expire after 15 minutes and a
plan over its configured maximum-change limit cannot be confirmed. A preview with
an incomplete server scan is also blocked: an unavailable server is never treated
as an empty library and cannot become a write target. The normal and preview-backed
paths share the same operation lock, role-aware destination filtering, and
restart-safe cancellation behavior.

After confirmation, `POST /api/force-sync` with `{ "planId": "..." }` rechecks the
server fingerprints, configuration revision, and Plekt's current watched state for each
planned remote write. Drift or an unverifiable canonical state expires the plan before writes.
Destructive plans create and checksum-verify a local Plekt watch-history snapshot first;
snapshot failure blocks execution. This snapshot covers Plekt watch history, playstate,
and resume progress, not the databases owned by Plex, Emby, or Jellyfin.

### Full Sync wizard run state

The resumable Full Sync wizard keeps one active run per user in that user's own database
(`sync_wizard_runs`, `sync_wizard_scan_units`, `sync_wizard_previews`, `sync_wizard_actions`).
Stages are scope, scan, pull in, review, push out, trackers and summary; a run ends as
completed, cancelled or discarded. The API is `/api/sync-wizard/runs` (create with an explicit
server and library scope, get status, `POST .../stage` to start or resume a stage, `.../approve`,
`.../cancel`, `.../discard`). The scan stage runs as a background job, one unit per server
library, and stores a unit only when its full inventory arrived. Each fetched provider page (and
each Silo item detail) is persisted as the scan goes; after a restart finished units are kept and
the interrupted one replays its stored pages through the same strict checks, then continues from
the first page not stored. A changed total, a repeated or overlapping page, or pages older than
six hours fail closed and restart that unit from page one. Starting a stage bumps a per-run lease epoch and every worker write re-checks it in the same
transaction, so a worker that was replaced (stale heartbeat reclaim, or still alive after a
restart) stops without writing, and an in-flight action it left behind is settled by readback
only after a 30 second grace. A clean shutdown stops the stage at the next page or action and
returns the job to the queue; a hard kill leaves it to be reclaimed after the stale limit. The
same native item in several libraries of one server is merged into one item (copies united); an
item whose watched state differs between libraries excludes that server. A server with any unit that keeps failing is
excluded from later stages, never used partially. Apply stages run approved previews in bounded
batches, marking each action in flight before its write and reading the result back; on resume
in-flight actions are settled by readback, so nothing is written twice or lost. Normal webhook
and scheduled sync keep running; any change to Plekt's revision or a server's state since the
preview voids it, rescans only the drifted libraries and builds a new preview that needs
approval again. Server-state drift uses a watched-item count per library (one request each for
Plex, Emby and Jellyfin; Silo has no cheap count) taken before each scan and compared during the
scan, pull-in and push-out stages. Silo, and every import or write, is also checked by a per-item
played read in the action's recheck. Moving to summary completes the run at once and frees the
active slot; `GET /api/sync-wizard/runs` returns it as `latestCompleted` until a newer run
completes. The active run there also carries `job` (`id`, `status`, `finishedAt`, `stage`, `mode`
of its latest `sync_wizard_stage` job). The trackers stage is described under "Tracker difference" below.

#### Settings UI and item list

The wizard lives in **Settings > Sync > Sync Tools > Full Sync**, the first accordion in
that section. It replaced the library-wide Legacy Force Sync box ([decision 79](decisions.md)). While a run is open and the accordion is open, the wizard takes over the whole content
column under the top bar (the other Sync Tools rows, the help column and the card chrome are
hidden; the left menu and top bar are unchanged; closing the accordion restores the page). It shows one stage at a time with a stepper (numbered dots, a check on done steps, the
accent on the current one): Scope, Scan, Pull in, Review, Push out, Summary (Trackers stays switched off). At 760px and
below only the current step keeps its label. It uses the Sync Tools visual language: each stage
has a one-line header with plain status text, counts are labelled `card-status-text` text (zero counts are
left out), servers and stages sit in hairline tiles, and item lists are compact disclosure rows
with a count.

- **Scope:** tick servers (configured, Force Sync enabled, with a connection id) and their
  monitored libraries, plus Trakt and Simkl. **Back up Plekt now** is optional and uses the normal
  Plekt backup action with the saved passphrase; it does not cover media-server databases.
  Starting creates the run and queues the scan. A new run starts from the scope of the latest
  run that has one (any state): its servers, libraries and trackers are ticked, servers or
  libraries that no longer exist are ignored, and new ones start unticked. Only the very first
  run starts with everything ticked. Unticking a server unticks and disables its libraries, and
  they are never submitted; ticking it again restores its library choice (all libraries if none
  was chosen). The step shows a Servers box (one switch per server), one box per media type
  (Movies, TV shows; other library types in their own box) listing every server's and Silo
  shared location's library of that type as icon, server name and library name. Tracker sync
  (Trakt and Simkl) is switched off for now (`WIZARD_TRACKERS_ENABLED` in `syncWizardStore.js`):
  the scope has no Trackers box, the Trackers stage is skipped and cannot be started, and a run
  writes to media servers only.
- **Scan:** different servers scan in parallel (one library at a time per server), reporting per-library status, item counts, attempts and errors; excluded servers and merged
  item counts. A failed scan can be resumed; a server excluded after three failed attempts stays
  excluded for that run. While the scan runs, a server is shown as excluded only once a library of
  it failed for good; servers not scanned yet are not listed as excluded (`scan.pending` in the run
  description). Later stages still exclude any server whose scan did not complete.
- **One decision flow (step 7):** every decision happens across **Pull in** (imports, merges, and match fixes) and the separate **Review** step (Manual Watch conflicts and approvals for Push out's writes; the Push out preview is built while Review
  runs and its actions are approved there). The **Review summary** shows the writes per server by kind
  (watched mark, ID write, unwatch) and warns that Push out writes to all media servers; going back from it
  to Review keeps the decisions (approvals carry over to actions with the same idempotency
  key). **Push out has no decisions**: it applies only the approved writes (per-server progress, Cancel),
  refuses to start if nothing is approved, and if drift forces a rebuild the run goes back to Review. The
  paragraphs below that describe approving on the Push out screen are superseded by this flow.
- **Pull in and Review (steps 3–4):** on **Pull in**, **Build preview**, then the preview counts and issues.
  **Pull in** has no per-server rows and no Items list: it shows one section per
  issue type (for example "Server match is wrong or missing", "Two Plekt records are the same title"),
  each with a one-line explanation, its servers (an issue on several servers is one section), its
  titles with their evidence lines, one section button such as **Approve Plex match fixes (3)**, and per
  title an **Approve: fix Plex match to Sketch** button and a checkbox (a section with several titles
  also has **Approve selected**). **Approve all** names the sections and shows only with more than one.
  Push out's writes are approved on Review (with the same paged list, status and server filters,
  checkboxes and **Select all on this page**), and Push out only applies them. Pull in's Manual Review items are not in this list and need no
  approval: the preview job sends them to Review itself, and Pull in shows a count line such as
  "21 sent to Review" (plus "already in Review" for items that had a pending review from before
  this run). Items that are never written (the API's `unresolved` status) are
  shown as neutral grey counts, never as a fault: **not on server** (`missing_item`), **already
  done** (already-watched skips) and **couldn't match** (every other reason). Already done is a
  count only. **Not on server** is its own collapsible row in Push out (same row style as Items and Couldn't match; it opens while one of its lists is shown) ("Plekt has these
  watched; this server does not have the title. Nothing is written."), with a row per server and a
  **Show items** paged list (title, season and episode for episodes, and the server). The list keeps up to
  1,000 titles per server; when it is cut it says "Showing the first 1,000 of 8,547 titles. The full
  count is in the summary." Trackers has a **plays to
  add** row per tracker (title, season and episode, and the IDs used) and the ID mismatch rows
  below, each with **Show items**. These lists are read-only reporting: no count or write
  decision reads them. **Couldn't match** counts distinct titles, not per-server rows
  (for example "41 titles couldn't match"): its collapsible row lists each title once (one show
  episode or movie title, whatever the number of Plekt identities or servers), with the servers
  (or trackers) it affects, a plain reason built from the data ("Plekt has 3 records for Moana",
  "Episode stored under the show's ID and an episode ID", "Alternate episode order", "Conflicting
  IDs", "No verified ID on the server", "No usable ID in Plekt") with a short hint beside the title saying
  which side holds the fix, and, where one fixes it, a button that opens the matching repair in
  **Settings > Tools > Check my library** and runs its check: **Duplicate watches** (same-title records,
  more than one Plekt record), **Episodes not linked to a show** (alternate episode order) or **Shows split
  into separate episodes** (episode stored under the show's ID and an episode ID). "Conflicting IDs" and "Episode ID where the
  show's ID is expected" name no repair (those Tools repairs do not fix them); their hints say to fix the
  match on the server, or that Pull in offers to merge the episode's Plekt IDs. A title whose conflict comes
  from a server copy carrying an ID that belongs to another title (Sketch on Emby carries Lilo & Stitch's
  TVDB 345428) is not listed under Couldn't match: it gets one line, "Wrong ID on [server]. Fix the match
  there." (`wrongIdRecords` in `syncWizardIdentityFixes.js`, `wrongIdTitles` in the preview summary).
  **Match on server (Jellyfin and Emby movies):** a watched server
  movie whose own copy has no verified ID, and for which Plekt holds exactly one IMDb+TMDB identity,
  becomes a `match_server` Pull in action (one adapter per server: `syncWizardMatchJellyfin.js`, `syncWizardMatchEmby.js`; shared rules in `syncWizardMatchCore.js`). Before approval nothing is
  written. At apply, the recheck lists the server's match candidates and reads each candidate's ProviderIds from its identify search;
  the only write is Identify Apply to a candidate whose IMDb/TMDB equal Plekt's. If no candidate agrees (or two do) nothing is written and the
  item is queued to Manual Review; the readback reads the item again and fails the action unless
  Plekt's IMDb and TMDB IDs now appear in its ProviderIds. **Plex is never matched by a Plex write:** the Plex fix-match
  call (`PUT /library/metadata/:id/match`) and Plex's own match candidates are not used by the wizard, and no
  `match_server` action is planned for a Plex item that only lacks IDs (that gap is closed by Push out, see below).
  **Fix match (Plex, wrong IDs):** a Plex movie
  whose own IMDb/TMDB differ from the one identity every other copy of the same title and year agrees on
  (at least two copies) becomes a `match_server` action with `fix: "wrong_ids"`. The preview lines state what
  Plex holds and what the other copies agree on; no Plex lookup is made. **Fix match** opens a popup that
  searches Plekt's own identity sources, the same `/api/fix-match-search` (local library, TMDB, TVDB) the media
  page's Fix Match uses, seeded with the title, with a poster card per result. **Fix to this** posts the picked
  result's IDs to `POST /api/sync-wizard/runs/:id/candidate` (`{ previewId, actionId, pick: { tmdb, tvdb, imdb,
  title, year } }`); `pickWizardCandidate` (`lockInMatchPick` in `syncWizardLockIn.js`) **locks the pick in at once**:
  there is no approve step and no batch Apply for a Fix match. The pick must name the same film as Plekt's copies
  (another film, or one sharing no ID, is refused with an error and the action stays pending: `PICK_DIFFERS`,
  `PICK_UNCOMPARABLE`; a result with no ID is `IDENTITY_NOT_USABLE`). The write is the one `syncWizardMatchPlex.js`
  `apply` makes, run right away. **It writes Plekt's copy, not Plex:** it
  finds Plekt's movie history rows that carry the agreed IMDb/TMDB and writes the IDs they lack (the pick's TMDB,
  TVDB, IMDb) through `updateWatchRecord`, the function behind the media page's Fix Match (`PATCH /api/update-watch`),
  which also moves the row's media key. The wizard passes `preserveDispatchState` and `auditSource: "full_sync_wizard"`
  (as the identity merge does), so a corrected ID is not re-sent to servers or trackers. A row that already holds the IDs
  is not touched, so a repeat writes nothing (repeating the same pick answers `repeated: true`). If the Plekt write or
  its readback fails the error goes back to the user and the action is left pending. On success the action is
  `succeeded` (it leaves the list) with `lockedIn: true`; the popup closes and the page says "Locked in: Plex gets
  these IDs at Push out". The batch apply (`nextPendingActions`) never runs a `match_server` or `merge_identity` action,
  and the item counts report undecided ones as `decision`, not `pending` or `held`. The outcome carries `approvedIds` (Plekt's IDs plus the pick's),
  `plektRowsUpdated`, and `plexWrite: false`; the readback checks Plekt's rows hold the approved IDs and reads the
  Plex item's Guids for the report only. A pick of a different film than Plekt's copies is still skipped (changing Plekt's
  history to another film stays with the media page's Fix Match). Plex receives the IDs in **Push out** (below). Send to
  Manual Review stays the only other choice on the row. **A locked-in title is resolved for the rest of the run:**
  Plex is still wrong until Push out runs, so a later Pull in rebuild (`planPullIn` in `syncWizardPullIn.js`, given
  `lockedMatchKeys(run.id)` from `syncWizardLockIn.js`) leaves out the `match:<connection>:<item>` of every succeeded Fix
  match whose approved IDs Plekt's copy still holds, and Push out plans its `push_ids` from the same outcome.
  Push out counts an uncertain item as not on server, not
  couldn't match, on a server that has no candidate for it at all (no shared ID and no item with
  the same title at the same position); this changes the report only, and ambiguous items are
  still never written to any server. In the Trackers stage a tracker whose own IDs for a title
  disagree with Plekt's (`tracker_ambiguous`, detail `tracker_ids_conflict`) is a separate grey,
  listable line, split by cause: "Simkl ID mismatch: Contradicts" (a shared ID matches but
  another ID disagrees) and "Simkl ID mismatch: Simkl review list" (listed by Simkl's own
  review). Each item shows both ID values per namespace ("IMDb: Plekt tt1, Simkl tt2"); a
  review-list item has no tracker value. They are not counted as couldn't match. Unknown reason
  codes show the code in words. A preview
  voided by drift is never shown as approvable: the panel says it was rebuilt, or that it is out
  of date and offers a fresh preview. **Finish stage** leaves unapproved items as not approved
  (listed as "Not approved", not skipped; a held item still waiting is "Awaiting approval"). A preview with nothing to write shows **Nothing to
  write** and a **Continue** button that finishes the stage and starts the next one in one click
  (never automatically). Push out notes that Plex will record the push time as the watch date;
  Trackers states that history is never removed and that Simkl may decline titles (shown as
  failed), and groups and filters by tracker. "Applying approved items..." follows the run and its
  stage job: it clears when the batch finishes, fails or is cancelled. A stage that throws is
  marked failed and can be resumed. Stored per-row entries carry the identity's IDs (`ids`), so two
  Plekt identities sharing a title (for example one with the show's IMDb ID and one with an
  episode IMDb ID) are told apart; repeats of the same connection, item, identity and reason are
  stored once.
- **Review:** "Needs your decision": pending wizard reviews grouped by server, show and season,
  each with a plain reason ("Watched on <server> but unwatched in Plekt", "Episode order on
  <server> doesn't match Plekt's", "Watched on <server> with no play date", "<server> has a
  different item with the same title"), with approve or reject per server, show or season. Items
  may stay pending and the run continues.
- **Summary:** lists what was written, what was skipped and each issue (`syncWizardSummaryIssues.js`,
  `GET /api/sync-wizard/runs/:id/issues`) with one fix: **Retry** (a safe repeat, such as a readback
  mismatch or an interrupted write; **Retry failed writes**, `POST .../retry-failed`, reopens the run at
  Review and plans a fresh preview of only those writes, each rechecked first), **Fix in Plex/Emby/Jellyfin/Silo**
  (app-side, for example Silo holding newer state, a server refusing the write or a Silo copy that
  stayed unwatched; flagged, never retried) or **Decide on Review** (Plekt changed after the preview, or
  writes that were not approved). One tile per stage with chips for written (converged), failed, not approved, sent
  to Review (Pull in), couldn't match (titles), not on server, already done and tracker ID
  mismatch counts, then **Failed**, **Not approved** and **Couldn't match** disclosures (paged lists
  and the same per-title list for that stage's latest preview). Pending reviews and excluded servers show as plain text only when not zero. **Discard** removes the run's details. With no
  active run, the panel shows the latest completed run (`latestCompleted`) as **Last completed
  run** (view only) with **Start a new Full Sync**, even when newer runs were cancelled or
  discarded; a cancelled run is shown only if no run ever completed. On narrow
  screens (760px and below) tiles and buttons stack full width with tap-sized controls.

Confirmations (cancel run, discard, finish stage, reject reviews) use Plekt's own confirm dialog.

An active run shows a resume banner (with **Cancel run**) at the top of the section and a
**Full Sync** indicator in the left menu directly above **Sync - Idle**; clicking it opens the
section. It uses the Sync indicator's states: pulsing while a stage runs, amber when a preview needs
approval, red when a stage failed, grey when paused. The indicator reads `GET /api/sync-wizard/runs` on the existing 30 second status poll
(admin sessions only); the open section polls the run every 3 seconds only while a stage job or
review decisions are running. API errors are shown with their `code`.

`GET /api/sync-wizard/runs/:id/actions` (admin, tenant scoped, `Cache-Control: no-store`) is the
read-only paged item list. Query: `stage` (required, not `scope`), `status` (optional: `pending`,
`in_flight`, `succeeded`, `failed`, `skipped`, `held` = pending and not approved, `not_applied`
= left unsent by Finish stage (shown as "Not approved"), `unresolved`, or `couldnt_match`),
`connectionId`, `previewId` (default the stage's
current preview, else its latest; `all` = every preview of the stage), `offset`, `limit` (default
50, max 200). It returns `{ ok, total, items, counts, servers, previewId, previewStatus,
previewApproved }`; `counts` and `servers` are per-status totals for the listed preview(s),
ignoring the status and server filters. Items carry `id`, `previewId`, `connectionId`,
`provider`, `kind`, `title`, `season`, `episode`, `status` (`held` for an unapproved held
action), `approved` (pending only), `watchedAt`, `attempts`, `error` and `detail`. Pull in's
automatic `queue_review` actions are never listed or counted here (nor in the run's `actions`
counts); the run description gives `sentToReview` instead: `{ sent, alreadyPending, skipped,
failed, pending, reviewIds }` for the whole run (also kept in a completed run's summary). Unresolved
items are not actions: each pull-in, push-out and tracker preview stores a sample in its summary,
so `status=unresolved` pages that sample. The sample keeps actionable items only, all of them up
to 1,000 (about 150 KB of JSON per preview); `missing_item` entries (a server does not have the
title, nothing to do) are counted but never stored in that sample. `unresolvedCount` and `unresolvedByReason`
stay complete, push out adds per-server `servers[].unresolved`, pull in adds
`unresolvedByServer`, and trackers keep `trackers[].unresolvedByReason`. Run descriptions
(`GET /runs`, `GET /runs/:id`) omit the stored sample and give `unresolvedStored` instead. With
`status=unresolved` an optional `reason` filters the list; the response adds `reasons` (stored
counts per reason for the server filter), `stored`, `unresolvedCount` and the complete
`unresolvedByReason`. Items have `reason` and `detail`; for trackers `connectionId` matches the
tracker provider. Each pull-in, push-out and tracker preview also stores `unresolvedTitleCount`
(complete) and `unresolvedTitles` (up to 1,000): one entry per couldn't-match title with `key`,
`title`, `season`, `episode`, `servers` (connection ids, or tracker providers), `causes` (reason
codes), `rows` (per-row entries it stands for), `plektRecords` (distinct Plekt media keys for that
title and position), `reason` (plain words) and `fix` (`{ id, label }` of the Check my library
result, or null). `status=couldnt_match` pages that list (`connectionId` keeps titles affecting
that server, `reason` filters by cause) and adds `titleCount`. Tracker ID mismatches are not in
it: trackers add `idMismatch` (per tracker) to the summary and `trackers[].idMismatch`, and the rows
stay in the per-row sample under `tracker_ambiguous`. Run descriptions give `unresolvedTitlesStored`
instead of the list.

Read-only title lists (reporting only; Full Sync counts and writes never read them):
`status=not_on_server` pages the push-out preview's `notOnServer` list (`{ connectionId, title,
season, episode }`, up to 1,000 per server; run descriptions give `notOnServerStored` instead of
the list); `connectionId` keeps one server, `total` is what is stored and `count` the complete
number. `status=tracker_writes` pages a trackers preview's plays from its actions with no cap
(the old 200-item `trackers[].items` sample is gone from the summary); items add `ids`
(for example `TMDB 2, IMDb tt2`). Tracker ID mismatch entries in the unresolved sample carry
`cause` (`contradicts` or `tracker_review`) and `conflicts` (`{ namespace, plekt, tracker }`,
tracker null for a review-list ID); the new `cause` query parameter filters
`status=unresolved` by it (older rows without a cause count as `contradicts`), and trackers
add `idMismatchByCause` (per tracker) to the summary. The per-row `unresolvedCount` and `unresolvedByReason` stay complete. Unknown runs are 404,
a preview of another run or stage is `PREVIEW_NOT_FOUND` (404), bad input is 400.

#### Pull in and Manual Review (backend)

The pull-in preview works from the completed scan and reads Plekt's snapshot with `playstate`
before history. It never changes Plekt for a server's unwatched or absent items. For each
verified identity group a server has watched:

- Plekt has no state: **import**. One logical watch is written with settled
  `sync_dispatch_telemetry`, so the normal sync never sends it to a tracker or another server.
  Nothing is written to any server. The date is the newest server play; when no server gave one,
  a movie uses its release date (read from the server item) and an episode uses the nearest
  preceding, else nearest following, watched episode of the same show on that server. The date
  source (`server_last_played`, `release_date`, `preceding_episode`, `following_episode`) is on the
  import action and counted in the preview summary (`dateSources`). When no date exists the item
  is queued to Manual Review (`undated_import`) instead, and approval dates it at approval time.
  A release-date-only date, or a server date that is the release day, January 1 of the release year,
  before release or a placeholder, is queued the same way with reason `implausible_date` and never
  imported (decision 74).
- Plekt has the item unwatched (its newest `playstate` row, whatever the `last_source`, or a
  history-only unwatch), including a server watch newer than the unwatch: **Manual Review**,
  one review per server, never an import.
- Plekt already has it watched: nothing.
- (Same-title movies with different verified IMDb/TMDB ids are different films and are never flagged `ambiguous_same_title`; Decision 73. A movie whose own IMDb and TMDB ids name different films on an Emby or Jellyfin server is blocked from writing there; the Pull in preview lists it under Couldn't match as `conflicting_own_ids`, read-only.)
- The identity is uncertain (`ambiguous_same_title`, `conflicting_verified_ids`,
  `unclassified_id_scope`, `alternate_episode_order`, `episode_series_id_mismatch`) and Plekt does
  not have it watched: **Manual Review**.
- A conflicting-ID set Plekt holds watched for one title, joined by another title only through a server
  copy carrying the first title's ID (Sketch on Emby carries Lilo & Stitch's TVDB 345428): each watched
  server copy of the joined title is judged on that title's own IDs. With no Plekt watch for them it is
  queued to Manual Review as `server_watched` and the Review list asks **Is this watched?**, showing
  Plekt's state, each server's state and IDs, and the metadata problem. The row's choices are **Mark
  watched in Plekt** (copies the server's watched state into Plekt, without the wrong ID), **Mark unwatched
  on [server]** and **Leave it** (nothing is sent; the review stays pending). Each choice asks first.
- One episode Plekt holds under two identities (media keys), where the split blocks a write (Push out lists
  it under Couldn't match) and servers match exactly one identity by an IMDb or TVDB value the other does
  not hold: a `merge_identity` action (server "Plekt") previews the move, for example "Moves 1 watch history
  row and 1 watch state from IMDb tt33480035, TMDB 194583, TVDB 10803216 to IMDb tt19861464, TMDB 194583,
  TVDB 9691229. Nothing is sent to servers or trackers." **Confirm merge** (`POST .../confirm-merge`,
  `lockInMerges`) locks the merge in at once, with no batch approve or Apply: each history row moves through the
  Edit IDs path (`updateWatchRecord`, dispatch state kept), which folds its watch state into the kept key;
  the readback checks nothing is left under the old key. If no server, or more than one identity, matches,
  no merge is offered. Identities with resume positions or with no history row are left alone.
- No verified ID (`missing_verified_id` and the other structural reasons): never queued; counted
  as unresolved in the preview summary (`unresolvedByReason`, `unresolvedByServer` and a stored sample of
  up to 1,000 items) for the Summary.

A review is one row per item and server in `manual_watch_reviews` (the key carries the connection;
`media_json.wizardReview` holds the run, kind, reasons and every native item id on that server).
An item already pending on that server is not queued again. Reviews are queued automatically by
the pull-in stage job (user decision, 9 December 2026), with no approve or apply: right after the
preview is built, and again at the start of every later pull-in job, the job runs the preview's
`queue_review` actions through the wizard executor (lease fenced, with the Manual Review row
written in the same transaction as the lease check; each item rechecked against Plekt and the
server; claimed once; read back from the review table). A restart settles an in-flight item by
readback and finishes the rest; a rebuilt preview (drift) never queues an item that already has a
pending review (counted as `alreadyQueued`, with `alreadyQueuedThisRun` for this run's own); a
cancelled job queues nothing more. Only Plekt review rows are written: nothing goes to a server or
tracker and nothing is dispatched. Approve and apply in Pull in cover the imports only. Each stores the library id the
scan found it in, so the library-monitoring guard needs no provider lookup. Pending reviews never
block the run. Wizard reviews also appear in the normal Manual Watch review page. **Approve**
imports by verified IDs and coordinates only, never a title: it updates the one exact watched row
or adds one, with settled telemetry and no dispatch. If the IDs do not name a single Plekt item (no
IDs, or a row sharing an ID but disagreeing on another) the approval fails with a clear error and
the review stays pending. **Dismiss** is a **reject**: it marks that source server unwatched on
every copy of the item (not Plekt-wide, unlike an ordinary review dismissal).

Reject checks the worker lease and reads the item before each write, records the outbound
unplayed marker (the same loop markers Force Sync uses, before and after the write, keyed by the
server's native id) so the plugin webhook echo is dropped instead of reaching other servers or
trackers, then reads the item back and fails unless it reads unwatched. A failure keeps the review
pending with `attempts`, `lastError` and `failedItems`; a retry skips copies already unwatched.
If Plekt has since watched the item, the review closes and nothing is written.

A reject writes unplayed to a server, and that server's plugin or poller reports it back. The
ordinary unplayed marker is deliberately ignored once Plekt is unwatched, which is always true for
a Plekt-unwatch conflict, so the echo would be processed as a real unwatch and dispatched to every
target. Reject therefore also records a separate wizard marker (`wizard_unmark`) with no such
exception, checked by the Emby/Jellyfin webhook, the Plex poller and the Silo reconciler (15
minute window). A wizard-marked callback is dropped before any playstate change or dispatch.

Wizard reviews follow playstate before history. The pending listing closes one as
`resolved_by_local_state` only when Plekt's playstate for that exact item (verified IDs and
coordinates, never a title) became watched, for example after an approved import. A stale watched
history row under an unwatched playstate is the conflict itself and keeps the review pending.
Approving on one server therefore resolves the other servers' reviews for the item, and they are not
rejected.

Revision drift is item scoped. Each pull-in action records a digest of Plekt's playstate and
history rows for its item (`plektToken`). Normal sync moves the global revision constantly, so when
it differs only the preview's pending items are rechecked, and the preview is voided only if one of
them changed; otherwise the preview adopts the new revision. An episode the import cannot place
(its show uses an alternate episode order with no verified mapping) is queued to review as
`episode_order_unplaceable` at preview time instead of failing at apply. The plan sorts its input
records and actions, so unchanged inputs always build the same preview; counts still move between
rebuilds when pending reviews are created, resolved or dismissed in between.

Alternate-order shows (10 December 2026): a server numbers a DVD (or other alternate) order show by
its own numbers while Plekt stores aired numbers, so DVD S02E04 used to meet Plekt's aired S02E04,
a different episode. Before grouping, `utils/syncWizardOrderCoordinates.js` moves each server
episode of a show Plekt keeps in an alternate order to its aired episode, by the episode's own TVDB
id from the scan (`episodeIds.tvdb`, the same proof `resolveSourceOrderEpisode` uses). The move
needs the id listed once in TVDB's aired order, a unique link in Plekt's selected order, and server
numbers that are that episode's aired or selected-order slot; otherwise the episode keeps the
server's numbers and behaves as before (for example an item with no TVDB episode id). An episode
Plekt already has watched at its aired numbers is in sync and is not queued; a real difference (Plekt
unwatched on the aired episode, or missing) is queued as before, keeping the server's numbers for the
resolver. Plex's library feeds carry no per-episode Guids, so for these shows only the preview reads
the show's Plex episode list once (`allLeaves` with Guids) and fills the TVDB episode id by item.
Read-only: it reads Plekt's saved order, the TVDB catalogue and that Plex list. A queued review stores
the server's TVDB episode id (`wizardReview.episodeTvdbId`); the checks that compare a review with
Plekt's playstate (the pending listing's auto-close, reject's "already watched" check and the Pull in
recheck) use `wizardReviewPlaystateWatched`, which looks at the aired episode that id proves. A review
of an alternate-order show without a proven aired episode is never closed by those checks. Reviews
queued before this change stay pending until decided.

Push out uses the same move before grouping, so a server's DVD S02E04 is compared with Plekt's aired
S02E08, never aired S02E04. A write for such an episode carries Plekt's aired numbers and the proven
`episode_order` identity, so the write goes through the episode-order resolver. A Plex, Emby or
Jellyfin episode of an alternate-order show whose aired episode is not proven is never written; it is
reported under Couldn't match (`ambiguous_identity`, `episode_order_unproven`). Silo keys episodes by
TVDB aired numbers and is unchanged.

Episode order explanation: `GET .../review` also returns `episodeOrder`, built read-only by
`utils/syncWizardEpisodeOrder.js` for the pending `episode_order_unplaceable` and
`alternate_episode_order` rows. Per show and server it reads Plekt's saved order (`readEpisodeOrder`)
and one server item (Plex GUID, Jellyfin/Emby `ProviderIds.Tvdb`, else the title), and finds which
TVDB order that episode sits in at the server's own season and episode number. A show is listed only
when an alternate order (such as DVD) is on one side and the two orders differ; aired against aired
never is, and an item that cannot be identified is left unexplained (results are cached for 10
minutes). The Pull in step shows one plain-words block per show above the decision list (what Plekt
uses, what the server uses, one real example). When every differing server uses the same alternate
order the block asks "Switch Plekt to DVD order for <show>" or "Keep Plekt's order" (default Keep); a
Plekt-DVD and server-aired show, or one where Plekt and the server already use the same DVD order
(the import still has no verified aired episode), is explained with no question. The switch opens a confirmation first,
then calls the existing `POST /api/episode-order` (`changeEpisodeOrder`), which only saves the show's
order setting in Plekt: no watch row is rewritten and no server is written. Nothing is approved,
rejected or applied by it, and the listed rows stay pending.

Routes: `GET /api/sync-wizard/runs/:id/review` lists pending wizard reviews grouped by server,
show and season, with the run's decision counts. `POST /api/sync-wizard/runs/:id/review/decide`
takes `{ decision: "approve" | "reject", connectionId, showKey?, season?, ids? }` for one server and
any number of reviews. It needs an active run past the scan (decisions are possible at any stage, including push out, while
no other wizard stage job is running; after the run completes the review page decides one item at a
time), builds an approved `review`
preview on the run and returns 202 with the job id and preview id. The `sync_wizard_stage` job
applies it with the same executor as every other stage (in-flight claims, readback from the review
table, lease fencing, cancel, resume after a restart, bounded batches). Progress is the run's
per-stage action counts; a failed item stays pending with its error and the rest continue. A second
batch is refused (`DECISIONS_RUNNING`) until the first finishes. Moving on while items stay pending is
allowed; the single-item review page still decides one item at a time.

#### Push out (backend)

Push out sends Plekt's watched state to every scoped server and changes nothing in Plekt. For each
verified identity group Plekt has watched (playstate before history), each scoped server gets one
action per **unwatched native copy** (every quality copy, Moana-style duplicate entries included);
copies already watched are left alone. Copies of episodes protected by an active show rewatch are
skipped and counted instead (see [Show rewatch sync rules](#show-rewatch-sync-rules)). A server that does not have the item at all is reported
**unresolved: missing item**; an uncertain identity (same-title remake, conflicting IDs, alternate
episode order) is **unresolved: ambiguous identity**; a provider that cannot mark played is
**unresolved: provider limitation**. None of these is written. The preview shows writes, converged
items and unresolved counts per server, plus a capped list. In a conflicting-ID set, an unresolved
entry whose title holds a wrong ID on a server (an ID that belongs to the set's other title) carries
`wrongIdOn` (the servers with the wrong ID); the title is listed once as "Wrong ID on [server]. Fix the
match there." instead of under Couldn't match.

**ID writes (`push_ids`, Plex only).** A Plex movie whose Fix match was locked in (picked) in this run's Pull in
(`approvedIds` on the succeeded action, read by `approvedIdFixes`) becomes one `push_ids` action when the scanned
item's Guids lack an approved ID; an item that already holds them, one the scan did not see and any non-Plex server
get none, so a repeat plans nothing. Emby and Jellyfin get IDs through their own Pull in match path. The recheck needs
Plekt's copy to still carry the approved IDs and the Plex movie to retain the IDs seen at preview. Rebuild older previews without that evidence. Plex target checks include the original title and year for ID-less movies. After candidate lookup, Plekt checks the target again and verifies the lease and approval before writing. Conflicting secondary IDs in local history stop the correction before any copy changes. Apply is the only
write: `writeIds` in `syncWizardProviderOps.js` calls `writePlexIds` (`plexIdWrite.js`), which lists Plex's match
candidates (`GET /library/metadata/:id/matches`), reads each candidate's Guids, and only when exactly one candidate's IDs
cover all approved IDs and the target still matches the preview sends Plex's own Fix Match (`PUT /library/metadata/:id/match?guid=`); none or several
agreeing writes nothing and fails the action. The readback reads the item's Guids and fails the action unless every
approved ID is there. The preview counts them as `idWrites`. **Not verified against a live Plex server.**

For initial transfers, switching credentials on a legacy Plex connection invalidates the reviewed destination, even if the server address stays the same. Review it again after rotating the token.

The only unwatches are **retries of rejected reviews**: a wizard review whose reject write failed
(it stays pending with `rejectRequested`), and reject decisions still queued in the run's review
preview (cancelled or decided later). Items a server has watched and Plekt has not are never
unwatched.

Writes go to the native item id from the scan, never by title, and only inside the run's scope: the
recheck skips an action whose connection or library is outside it. Emby and Jellyfin receive Plekt's
`watched_at` as the play date (`DatePlayed`); Silo receives it as the writeback source timestamp;
Plex's scrobble cannot set a date, so the server records the time of the push and the action's
outcome and the preview say so. Before every write the lease is checked, Plekt's own item state is
compared with the preview (a change is drift and replans) and the server item is read (already
watched or missing is skipped); afterwards the item is read back and a mismatch is a failure.
Silo resolves a write by provider IDs, so a Silo group gets one write and every native copy is read back; a copy still unwatched is recorded as `provider_limitation` on the outcome (not a failure, not retried). Apply runs in bounded checkpointed batches with cancel; an interrupted action is settled by readback
and never repeated. A failed item is planned again by the next preview.

**Finish stage:** `POST .../finish` completes the current pull-in, push-out or trackers stage without
approving everything. Every action still pending (held or not yet run) stays unsent and is recorded as
skipped `not_applied`; the Summary counts them per stage (`summary.notApplied`) and pending items never block the
run. It is refused while a stage job is queued or running, while any action is in flight (`ACTIONS_IN_FLIGHT`,
`STAGE_RUNNING`, `JOB_ACTIVE`) and for stages with nothing to finish.

**Partial approval:** `POST .../approve` takes `{ previewId, actionIds?, connectionIds? }`. With a
selection only those pending actions are released; the others are held (shown as `held` in the
action counts), the preview stays current and the stage stays open (`awaiting_approval`, apply
returns `partial`). Approve more later in the same run, or call approve without a selection to
release everything. A held item that changes in Plekt does not void the released part; it is caught
when it is released.

**Echo suppression:** before and after each write the wizard records a `wizard_mark` marker (the
mirror of `wizard_unmark`, 15 minutes, scoped to server and item). The Emby/Jellyfin webhook handler
(played-flag callbacks), the Plex webhook and notification poller, and the Silo reconciler drop a
callback inside the window before any history row, playstate change, dispatch or tracker intent. The
markers live in `wizardEchoMarks.js`.

**Drift:** a push-out preview is never voided by drift, because that would skip approved and held actions
alike. Revision and per-library count changes (including the wizard's own writes, a worker restart that
lost an adjustment, normal sync and outside watches) only re-baseline the stored count; the per-item
recheck before each write skips just the items whose Plekt state or server state really changed
(`plekt_changed_since_preview`, `already_watched_on_server`, `server_item_missing`). Held actions are
checked when they are released.

#### Tracker difference (disabled in Full Sync)

The following describes the inactive tracker stage. The current wizard skips it. Ordinary tracker delivery and read-only checks of older intents continue separately.

After push out, the trackers stage adds the plays **Trakt and Simkl are missing** and nothing else. Only
trackers ticked in the run's scope take part. It never removes, unwatches or re-dates tracker history.

- **Read:** each tracker's complete watched history is read with strict pagination. Trakt must report
  its page count, every page must be an array for the page asked, the count must not change between
  pages, no show or movie may repeat and the rows must add up to the reported item count. Simkl uses
  its snapshot reader, which rejects any partition it cannot prove complete. A read that is not
  provably complete **excludes that tracker** from the run (`excludedTrackers`, reason
  `incomplete_read` or `read_failed`); it is never treated as empty. A tracker that is not connected
  or has not finished its first check is excluded the same way.
- **Backoff:** a 429 or transient failure is retried up to 5 attempts, waiting the `Retry-After` the
  tracker sent (else 1, 2, 4... seconds, never more than 2 minutes). A longer wait or a Simkl daily
  or reserve quota stop is not waited out: the read fails closed and the tracker is excluded.
  Trakt writes keep the existing dispatcher pacing and 429 retry.
- **Diff:** watched state only. An item is present when the tracker has any play of it: no date
  matching, no rewatch counting. Movies match on imdb, tmdb, tvdb or the tracker's own id. Episodes
  match on the **show** ids plus season and episode, never on an episode-scope id, and every id is
  scoped by type so a movie and a show sharing a TMDB number never meet. A candidate whose ids
  contradict Plekt's, an item Simkl itself marks ambiguous (anime numbering, specials, partial
  coverage, a rating that may have created a completed movie), an id-less item, an uncertain
  identity and an item with no Plekt watched date are **unresolved** and never sent. Trakt
  numbering overrides are mapped back to Plekt's numbering before comparing.
- **Preview:** per tracker the tracker count, Plekt watched count, present, missing, batches,
  unresolved by reason and a capped list of the plays to add. The writes total is the plays to add;
  `removals` is always 0. Nothing is written by the preview.
- **Apply:** one action per play, so partial approval by action id or tracker connection id sends exactly
  those plays. At run time the executor groups the approved pending actions into one request of up to 100
  plays per tracker. Each play is rechecked just before it is sent: Plekt must still hold the item watched
  and unchanged, the connection must be the same account, and a fresh read (reused for up to 10 minutes
  within a stage run) must still lack the play. Plays are added dated with Plekt's `watched_at` through the
  normal tracker dispatchers (Trakt with `canonicalReplay: false`, so no remove-then-add; Simkl through its
  durable intent queue and batch readback). The API response is mapped to per-play outcomes: an accepted play
  succeeds after readback, a rejected one fails with the tracker's reason (`Trakt did not accept this play:
  ...`), and the other plays in the request are unaffected.
- **Readback:** Trakt re-reads the history window of the batch dates and falls back to a complete
  read for anything the window does not show; Simkl has no history window, so a complete re-read
  confirms the batch. A play not shown fails as `readback_mismatch`; an unreadable
  readback fails it as unverified. An in-flight batch left by a restart is settled the same way, and
  a half-landed batch sends only the plays still missing.
- **Settled:** the dispatch path settles each play's `tracker_write_intents` row, and the wizard
  settles the tracker target of any matching watch-history row's `sync_dispatch_telemetry` that was
  still pending or failed, so the normal sync does not retry the play. No history row is created.
- **Play date:** Plekt's earliest watched date when the tracker connection's prefer-earliest setting is on
  (the default), else the newest. Items with no Plekt date stay unresolved.
- **Wizard-owned intents:** the wizard creates each write's intent itself with a `wizard:` logical key, so the
  normal worker never retries it and it does not hold its own item. After a failure or restart the intent is
  settled by readback before anything is sent: present is settled, absent is pending again (sent by the wizard
  only), unreadable or uncertain goes to review and is never resent.
- **Simkl presence and readback:** Simkl's list view can omit a title that Simkl still reports watched (removed
  from the list). So Simkl presence, at preview and at readback, comes from `POST /sync/watched` per title, not
  the list. A title it reports watched is not planned. If the lookup cannot answer, the tracker is excluded.
- **Intent settle rule:** an owned intent is never left `settled` when the readback does not show the play: it
  becomes `rejected` (play absent, with the reason) or `review` (readback unreadable). A `settled` owned intent
  whose play is absent is reset to pending at the next recheck. A Simkl `not_found` answer fails only that play
  with "could not match this title by its ids (not in the Simkl catalog)".
- **Concurrency:** a play with a write already open in normal sync (pending, sending, retry,
  uncertain, review) or settled in the last 30 minutes is **held**: reported as `pending_write`
  unresolved and not sent, at preview, at recheck and again just before the send.

Confirmed-plan results count only applied actions as completed. Missing provider items
have a separate count and a persisted title/target list. Mixed results read, for example,
**Partially applied: 12 of 14 actions applied; 2 not found on Emby**, followed by the
missing titles. Plans with unresolved actions finish `partial` when some applied, or
`failed` when none applied; `success` is false and the background job is unsuccessful.
An exception after a recovery snapshot also finishes failed. Cancellation stays cancelled.

Force Sync is a canonical replay from Plekt history. It never imports a watched item
that exists only on a connected server, and it never writes to a server whose watched
library scan failed. **Plekt reads from this server only** and **Monitor only** sync roles are scanned for information
but are excluded from outbound writes. Force Sync, Full Sync Watchstates, backup restore,
and rebuild operations use one owner-scoped SQLite operation marker, so they cannot run
concurrently. Inbound callbacks received during an authoritative operation are suppressed
as echoes; scheduled-sync callbacks remain eligible for normal echo-ledger checks. Delayed
unplayed callbacks are additionally matched against a 14-day outbound unmark ledger.
A library-wide Force Sync and the first sync of a new server compare episodes by number, so they
leave out shows that use another episode order in Plekt and say so. Force Sync on the show's own
page matches those episodes by their TVDB IDs.

A queued send is checked against Plekt's current state just before it goes out. When a newer
watch or unwatch of the same title has replaced it, it is not sent and its Sync Activity entry
is closed as "Not sent, because Plekt holds a newer state of this title".

The detail-page endpoint is deliberately separate from that library-wide policy. It is a
user-requested repair for one title, with two independent, explicit operations. Import
Watched Status (pull) checks every alternate-order episode's identity before changing local
watch state, translates source coordinates to aired coordinates, and deduplicates the verified
episodes. An unresolved episode stops the import before any history or playstate write.
It queries configured servers for that title and imports any watched
movie or episode found there into Plekt - the import only, nothing is sent back out and
nothing is removed. Set Plekt as Source of Truth (push) replays Plekt's existing
canonical state to the selected destination(s) without checking their current state first.
It does not change the behavior or safety guarantees of the library-wide `/api/force-sync`
planner and executor. Jellyfin episode lookups return every matching season/episode item so
duplicate quality copies are marked consistently.

For an all-destination title push, every local media-server write completes before the
Trakt history phase begins. Trakt writes are serialized with a short start interval and
retry a bounded number of times after a `429`; cancelling the operation prevents queued
items from starting but lets the current canonical remove/add pair finish atomically.

## Personal rating scheduler

Personal Rating Sync is disabled by default and is not part of the watched-state
dispatch queue. When enabled in Settings → Sync → What Syncs, the elected worker
checks its configured interval after the normal watched-state work completes. Each
provider has its own snapshot run and durable outbound queue, so a slow or unavailable
rating provider cannot block or rewrite watched history, playstate, resume progress,
or the Force Sync operation lock.

Local rating changes commit to `personal_ratings` first and enqueue provider writes in
the same SQLite transaction. The queue uses latest-intent deduplication, leases,
backoff, explicit reauthentication status, and outbound echo markers. Baseline mode
records the first remote snapshot without importing it; Import mode seeds the local
canonical ratings. A missing-row clear is only considered after a complete previous
snapshot.

## Plex watchlist scheduler

Plex Watchlist Sync is disabled globally until enabled from Settings → Sync → What Syncs,
the Plex media-server card, or guided setup. The elected worker runs it after watched-state
work and personal ratings, within its own bounded budget. Local add/remove mutations are
already durable before this pass starts; the worker repairs Plex queue rows, reads the
account-level Universal Watchlist, and delivers pending additions/removals with leases,
retry backoff, and redacted errors.

The first run takes a safe union of the local and Plex lists. `POST
/api/watchlist-sync/preview` remains available for a read-only snapshot and resolution
check; `POST /api/watchlist-sync/run` performs the reconcile. Plex-only additions are
imported into Plekt, and a complete later snapshot is required before a missing
previously managed item can be treated as a provider removal.

Missing remote items only become provider-originated removals after a successful, complete
snapshot has followed an earlier complete snapshot. Partial, empty-after-error,
unauthorized, or unavailable responses never remove the canonical local row. A confirmed
Plex removal does remove the canonical row and records the local change. A completed movie
watch, explicitly completed TV show, or show-progress completion follows the same removal
hook; watching one episode alone does not remove a TV show watchlist row.

The worker records provider/user/representation scope, ownership, queue outcome, run
generation, and removal reason in the watchlist ledger/activity tables. A full backup
restore pauses delivery and requires an explicit Publish restored watchlist action;
disabling or disconnecting a provider never deletes the canonical list.

Provider-ID changes can create a distinct local record. Fix Match
(`PATCH /api/update-watch`) recomputes `media_key` and merges playstate when a correction
changes a record's identity. Title comparisons normalize whitespace, so title variants from
Trakt and media servers can resolve to the same watched item when provider IDs are absent.

## Playlist sync scheduler

Playlist sync (`playlistSyncTriggers.js`) runs as the next elected-worker step: a full
pull-then-push pass over every app-targeted playlist once per 5 minutes, plus a
debounced single-playlist sync 5 seconds after a Plekt add, remove, or delete. A
web-only process skips the debounced sync (the per-playlist lock is in-process) and
leaves it to the worker's next pass. Plekt-only playlists never sync.

## One canonical state, input from every connected service

Plekt stores the canonical `playstate`/watch-history decision, but accepts explicit
watched and unwatched actions from Plekt, Plex, Emby, Jellyfin, and a connected Trakt
account. Each accepted transition is committed locally and distributed to every other
eligible destination. Trakt is read as a complete snapshot each minute: additions become
watches, removals become unwatches, and a changed watched timestamp updates the canonical
playstate. Only the differences are written to the database, so a check that finds nothing new
writes almost nothing. Persisted tracker state and echo markers prevent Plekt's own outbound write
from being read back as a second user action.

An episode Plekt cannot safely match in its show's episode order is skipped, logged and tried again on the next check;
the rest of the check carries on. If checks have not worked for over a day, watches that went missing from Trakt in that
time stay watched in Plekt and nothing is sent (decision 80).

Trakt records every individual play of an item, not just its most recent one. Alongside
the snapshot diff above, Plekt separately reads Trakt's play-by-play history
(`/sync/history/movies` and `/sync/history/episodes`) and imports each play Plekt
doesn't already have as its own `watch_history` row, so rewatches show up individually in
History and Stats instead of being collapsed into one watched record. The first poll after
connecting imports the full history; later polls only fetch plays since the last-seen
timestamp (`tracker_connections.history_synced_at`), and each play is deduplicated by its
Trakt history id in the `tracker_play_history` table so it is only ever imported once.
These backfilled plays do not propagate to Plex/Emby/Jellyfin - they record what already
happened on Trakt rather than triggering a new watch event - and pushing a local watch to
Trakt (`setTraktWatchState`) already sends each individual play with its own timestamp, so
rewatches recorded locally reach Trakt as separate history entries too.

Before importing a play, the history importer checks it against Plekt's own most recent
outbound "watched" push for that item (the same `tracker_item_state` ledger the snapshot
diff's echo markers use, captured before that poll's snapshot rewrite so a not-yet-reflected
push isn't lost). A play timestamped within 30 minutes of that push is treated as an echo of
it rather than a new play: it is recorded in `tracker_play_history` so it is never
re-evaluated, but no `watch_history` row is created for it. This is defense-in-depth against
a wrongly-dated outbound push (or plain clock skew) round-tripping back in as a phantom
second local watch, on top of whatever caused the wrong date reaching Trakt in the first
place.

Backfilled Trakt plays are recorded without outbound propagation. The stale-import audit
and repair endpoints expose rows with missing dispatch telemetry and mark them settled
without changing watched state or sending another dispatch:
`GET /api/stale-trakt-import-audit` and `POST /api/stale-trakt-import-repair`
(`auditStaleTraktImportRows`/`repairStaleTraktImportRows` in `dataRepo.js`).

During an authoritative watch-history restore, an explicit manual unwatch or clear-
progress action commits Plekt's local unwatched state immediately. Its outbound
fan-out is recorded as pending and the scheduler dispatches it after the restore fence
is released; provider callbacks and automatic transitions remain fenced while the
restore is active.

Canonical replays for an existing `watch_history` row record dispatch telemetry so the
manual-dispatch queue can retry failures. `GET /api/stale-pending-watch-audit` reports
watched rows with missing or exhausted retry telemetry (read-only).
`POST /api/stale-pending-watch-repair` resets their retry bookkeeping so the next
scheduler tick performs a real dispatch (`auditStalePendingWatchRows`/
`repairStalePendingWatchRows` in `dataRepo.js`).

An incomplete or rate-limited media-server scan can report a burst of items as unplayed.
The resulting automatic unwatch events may leave a watched row under one `media_key` and
an unwatched row under another, which makes the item appear unwatched despite existing
watch history.

`applyUnwatchedTransition` in `watchStateTransitions.js` is the choke point for automatic
unwatch events from Plex, Emby, Jellyfin, and Trakt. It tracks a shared `loop_keys`-
backed sliding-window count in SQLite and holds back an automatic unwatch when the burst
threshold is exceeded. The guard applies across split web/worker deployments and does
not affect explicit actions from Plekt, Force Sync, Set Plekt as Source of Truth,
or Trakt import. Trakt also has a per-show suspicious-drop guard; the shared guard covers
bursts distributed across multiple shows.

`GET /api/split-identity-unwatch-audit` finds episodes whose watched and unwatched rows
use different identities (read-only; `auditSplitIdentityUnwatches` in `dataRepo.js`).
`POST /api/split-identity-unwatch-repair` restores each one - deletes the shadowing unwatched
row, restores playstate to the shadowed watch's own date, and re-pushes the corrected
"watched" state to every connected platform (`repairSplitIdentityUnwatches` in `dataRepo.js`,
propagated the same way `propagateWatchDateRemoval` in `routes/media.js` replays a corrected
date). This is an explicit admin action, not wired to any automatic trigger - review the audit
output first.

`GET /api/likely-false-unwatch-audit` finds lower-confidence candidates where no row in a
group is watched and at least one unwatched row came from an automatic source
(`plex`/`emby`/`jellyfin`, never `manual`).
`auditLikelyFalseUnwatches` in `dataRepo.js`; `POST /api/likely-false-unwatch-repair`
consolidates every stale row for the episode into one fresh watched record using the oldest
row's own date as the best evidence of when it was genuinely watched, then re-pushes it to
every connected platform (`repairLikelyFalseUnwatches`). Review candidates before repairing:
an automatic source can also represent a genuine unwatch performed directly on a media server.

An explicit unplayed webhook/notification or Trakt snapshot removal changes the canonical
state to unwatched and propagates it. Plex show and season notifications are expanded into
their episodes so bulk library actions follow the same transition path. Plex notification
handlers are bounded and repeated same-state frames are coalesced, including the recursive
episode fan-out from a container, so a library burst cannot overwhelm provider lookups or
the web process. Polling remains conservative when a server scan is unavailable or
incomplete: absence from a failed/partial scan is never interpreted as an unwatch.

Plex's per-minute fallback also rotates through up to 30 stored resume rows. A
position Plex reported or successfully received can be cleared without a watched
row or pending review when live item metadata confirms zero views and zero offset.
Positions Plex never held and newer local progress are preserved.

Implementation lives in `server/src/utils/unwatchedStatusPoll.js` (the fallback polls, run by
`runDueUnwatchedPolls` from `scheduled.js`) and `server/src/scheduled.js`.

Choose [monitored libraries](settings.md#media-servers-monitored-libraries) for each
connected Plex, Emby, and Jellyfin server before running watch catch-up. When a connected server
has zero selected libraries, watched, resume, Next Up, and personal-rating scans return no items
instead of falling back to all libraries. Reducing a selection or hitting a partial/failed scan
never creates synthetic unwatches or tracker removals, and queued watch retries recheck library
membership and selection revision before dispatch.

## What it does each run

1. **Live session tracking** (this feeds Now Playing) - **runs independently of the minute scheduler**, every 10 seconds while active, 5 minutes while idle, or 30 seconds after a failed poll. While a dashboard is open, Emby/Jellyfin connections that delivered no plugin or webhook event to that user in 7 days are also checked every 30 seconds while idle ([now-playing.md](now-playing.md)). Plugins/playback webhooks provide prompt events; idle polling recovers missed activity without continuous requests:
   - `fetchLiveSessions(config)` polls the configured servers for what's playing now.
   - `buildCacheRow()` shapes each session; `upsertLiveTrackingCache()` writes them
     to the `live_tracking_cache` SQLite table.
   - Reconciles against cached rows: a **recent** cached session that is **no
     longer reported** (for two polls) and had `last_progress` at or past the
     watched threshold (`WATCHED_THRESHOLD_PERCENT`, 90% by default) is treated as
     a **completed watch** (`processCompletedSession` → inserts history +
     propagates). Progress is floored to two decimals, so 89.6% stays under 90%.
     A session last seen paused counts too when it was paused at or past the
     threshold (paused in the credits, then closed). A row older than five minutes
     is discarded rather than promoted to a watch; sessions that vanish below the
     threshold are marked/cleared as stale.
   - An item already held as watched is recorded again only as a **rewatch**, by the
     same rule as webhooks: its last watch fell on an earlier UTC day than the
     session. A second completion on the same day is not recorded.
2. **Manual dispatch queue** - **runs every minute**:
   - `syncPendingManualDispatches` processes anything queued by the UI or an import
     (manual mark-watched, Trakt history, retries). The `media` object it builds for
     each retried row carries that row's own `watched_at` - without it, Trakt's sync
     payload falls back to the current time, so a genuinely historical watch (one
     re-dispatched later rather than right when it happened, e.g. a row that
     `remainingWatchRowFor()` in `dataRepo.js` promoted from a stale unwatched marker
     back to watched) would reach Trakt stamped as watched right now instead of on
     its real date.
   - Each queued snapshot is rechecked against its current history row. Deleted
     or changed rows cannot promote playstate or reach a provider; the row check
     and playstate promotion share one SQLite transaction, and dispatch leases
     recheck the snapshot before sending. A stale task also leaves a newer row's
     telemetry alone.
   - The queue selects at most 15 rows per tick, groups them with the complete
     history as identity context, and runs up to six different media identities
     concurrently. Alias rows for the same movie or episode remain serialized so
     mixed-source loop keys cannot suppress one another. Bulk historical imports
     remain behind ordinary pending work (`pendingRetryBatch.js`). Grouping looks at
     every history row, so it runs in short slices (`dispatchGroups.js`); a row that
     changes meanwhile is caught by the snapshot check above.
   - Records whose targets keep failing are retried with **exponential backoff**
     (1 m → 5 m → 15 m → 1 h → 6 h, tracked in the `sync_retry_count` /
     `sync_next_retry_at` columns on `watch_history`). After 10 failed attempts a
     record becomes terminal - its telemetry says automatic retries are exhausted
     and only a manual **Retry Sync** (which resets the counters) re-queues it.
     A `sync_history` row is only written when the outcome changes (first
     failure, success, or giving up), not on every identical failed attempt.
     A server whose sync role does not receive the state (**Plekt reads from this server only**, **Monitor only**)
     never counts as waiting, so it does not put a delivered watch in this queue.
   - A row written by a full or browser backup restore is marked `restored` in `sync_dispatch_json`. It is not sent to a
     server it has no line for, such as one connected after the backup, unless its sends to that kind of server were
     all still pending or failed ([decision 101](decisions.md#101-a-restored-watch-is-not-sent-to-a-newly-connected-server)).
   - **Trakt** is retried the same way, but only while Trakt is connected and only
     when the row's Trakt line is an error caused by a rate limit (429), a Trakt
     server error (5xx), a timeout, or a connection failure. "Could not match" and
     other Trakt errors stay failed until **Retry Sync**. Before re-adding a watched
     play the retry reads Trakt's history within one minute of the row's
     `watched_at`; a play already there (a write Trakt accepted before its response
     was lost) marks the row synced without writing again. A retry for a local
     server alone never re-sends to Trakt; the row's earlier Trakt line is kept
     (decision 41).
   - **Tracker write intents.** Every Trakt history add or remove is first committed
     to `tracker_write_intents` (`trackerWriteIntents.js`, wrapped around the send by
     `trackerIntentRequest.js`), keyed by watch record, action and watched date, so two
     plays of one title stay independent. A Trakt dispatch that arrives without the
     record id reuses the unsent intent captured for the same identity and exact
     watched date, so one play never has two intents competing for its Trakt echo.
     Every ingest path that saves a watch dispatches with its record id, so a
     dispatch that translated the identity (Fix Match, a compound episode, a
     title-only hydrate) still finds its captured intent. An undated dispatch reuses
     the record's unsettled intent; a settled one is left alone because Retry Sync
     replays the row undated and a canonical replay must still re-add the play.
     Explicit dated actions remain distinct.
     A send whose response is lost (timeout, 5xx,
     or a restart mid-send) becomes `uncertain`: the next attempt reads Trakt's history
     around the watched date first, acknowledges a matching play, and only resends when
     the history read succeeded and holds no match. A play that matches more than one
     open intent, a write still failing after 10 attempts, or work older than 30 days is
     held as `review` and shown in Sync Attention, where **Cancel update** removes it
     from the queue and preserves watch history. Settled, cancelled and match-failed intents are
     deleted lazily 30 days after settling; unresolved intents are never deleted on a
     timer. A due intent also puts its watch record back into this retry queue.
     Reconnecting a different account clears the old account's intents. Upgrading
     migrates only rows whose Trakt line was pending or a transient failure; a pending
     row with no Trakt line is held for review rather than sent.
     Rows in the tracker tables for a tracker this version does not register (from a
     restore or a downgrade) are never read, sent, cleaned up or deleted; Sync Attention
     shows one non-blocking message per such tracker, and **Hide this message** only
     hides it.
     A destination no-match is recorded in the row's telemetry. For an episode
     mutation, Plex, Emby, and Jellyfin invalidate the cached series episode index and
     retry once before returning a skip; Sync Activity shows the final reason when the
     refreshed index still has no matching episode. Unidentified items are surfaced in
     the standalone Sync Activity page's Issues view, using the Cross-Platform Match
     Report data from `GET /api/sync-match-report`; identified items that are absent
     from a library remain an availability difference rather than an issue.
     A skipped/not-found result is terminal for that target rather than a reason
     to rediscover the same absent coordinate every minute. An explicit later
     action or library-history import can retry an item after it enters a library.
   - Every real dispatch this queue makes (and every other one - a bulk duplicate-watch
     cleanup, a single manual watch/unwatch, a webhook-triggered propagation) goes through
     `syncMediaPlaystate` or `syncMediaUnplayedPlaystate` in `syncOrchestrator.js`, which is
     where the sidebar's "Sync - N of M" indicator gets its numbers - tracking it there,
     rather than per call site, means the indicator does not depend on knowing every place
     that can trigger a dispatch. A "burst" opens the first time a dispatch starts after being
     fully idle and closes `DISPATCH_PROGRESS_IDLE_MS` (2s) after the last one in it finishes,
     so a handful of near-simultaneous fire-and-forget calls (e.g. one propagation per episode
     from a season's duplicate-watch cleanup) share one window instead of each flashing the
     indicator open and shut on its own. A caller that already knows its batch size (the Trakt
     snapshot poll, a bulk mark-watched/unwatched) reports the whole total up front with
     `reserveDispatchBatch(size)` instead of letting the total climb one item at a time as
     bounded-concurrency workers pick up new items - the indicator shows the true total
     immediately rather than rising toward an unknown ceiling. Each process gives its burst a
     unique owner and updates that owner's counters inside an atomic SQLite transaction;
     `runtime_state.backgroundSyncProgress` is the aggregate of every live owner, so one
     process finishing cannot erase another process's work. Owners heartbeat every 15 seconds,
     expire 90 seconds after a process disappears, and have a 30-minute hard lease so a leaked
     local timer cannot hold the UI busy forever. `GET /api/live-updates` reads and repairs that
     shared state every 250ms. Its initial `ready` event includes the current counters before
     the browser reacts to a changed history version, then later changes use `sync-progress`
     events. `renderSyncProgress` in `app.js` shows the indicator while `total > 0` and
     `completed < total`. Keeping the owner map in `runtime_state` rather than process memory
     makes the aggregate safe across a split web/worker deployment.
3. **Trakt snapshot sync** - **runs every minute when connected**:
   - Refreshes OAuth tokens when required and reads every watched movie and episode page.
   - Applies additions, removals, and rewatch timestamp changes with bounded concurrency.
   - A removal is only trusted immediately when it is a small change. If a large share of one
     show's episodes disappear from Trakt's watched response in the same poll - the shape of a
     rate-limited or truncated response, not a real unwatch - those removals are held back and
     re-checked on the next poll instead of propagating right away: still missing next time means
     genuine and they go through then; back in the snapshot means the previous poll was a
     transient hiccup and nothing is sent out. A normal removal of a couple of episodes is never
     affected by this and still propagates the same minute (`partitionSuspiciousUnwatches` in
     `trackerSync.js`).
   - A watched mark Plekt just pushed to Trakt does not always appear in the very next
     watched-snapshot fetch - Trakt's API can lag a few seconds behind its own write. A poll
     landing in that window would otherwise see the item as missing and read it as a genuine
     remote unwatch, deleting the watch it had just created. The unwatch-candidate filter
     excludes any item pushed "watched" within the last 30 minutes for this reason, the same
     window already used to stop a pushed "unwatched" from echoing back as a second unwatch.

Before the manual queue and Trakt snapshot poll start, the scheduler reads the shared
dispatch-progress owners. When more than eight items remain in an active dispatch burst,
it defers scheduled media sync and the Trakt poll until the next tick. Backups, TMDB
prewarm, next-airing, and upcoming-calendar maintenance still run. A scheduled sync
already in flight is not cancelled; the guard only prevents new competing outbound work.
   - **Sync Now** is a one-way repair pass for the current Trakt snapshot: it compares
     unchanged Trakt watches with Plekt's canonical state and restores missing
     watched state. It does not infer unwatches from items missing in that one response,
     so a partial Trakt result cannot clear a whole show such as Oak Island. The normal
     minute-by-minute poll still handles genuine remote removals, with the safety checks
     above. The connection card reports how many Trakt items were checked and how many
     watched states were restored.
   - Episode writes resolve series-level provider IDs before calling Trakt. This avoids
     sending episode-level Plex/Emby/Jellyfin IDs in the show slot and lets identity-poor
     catch-up rows use the show's cached metadata. Plex notification episodes first use
     their native grandparent rating key to fetch the exact Plex series metadata when the
     notification omitted the series GUID; this is a direct parent lookup, not a title guess.
     Title-only episodes can still be hydrated once because they have no identity to protect.
     An episode that already carries an identity remains tied to it: if Trakt rejects that
     identity (`not_found` in `/sync/history`), Plekt does not retry with a title-derived
     series id. It records the mismatch as an error so the media can be fixed or matched
     explicitly. Movies retain their one title-derived retry because their Trakt payload is
     title-level rather than series-plus-episode.
   - Compound episodes are canonicalized when the source represents one story as two
     numbered parts. Common `(1)`/`(2)`, `(Part 1)`/`(Part 2)`, `(Pt 1)`/`(Pt 2)`, and
     bracketed markers are recognized directly; matching split titles in cached season
     metadata are also recognized when the watch rows lack those markers. Both source
     coordinates map to the canonical first episode for dispatch while the original
     coordinate is retained for audit and matching.
   - A Plex notification episode unwatch whose every configured Emby/Jellyfin destination
     reports no matching episode after its one index refresh is kept out of Trakt.
     Plekt still records the incoming local transition and the no-match audit, but
     does not let an unresolved Plex episode identity change Trakt's state.
   - Dispatches accepted transitions to media servers and signals the authenticated
     browser update stream after each committed item.
   - After the snapshot diff, a separate step reads Trakt's per-play history and imports
     any rewatch Plekt hasn't recorded yet (see "One canonical state" above). A failure
     here is logged and does not fail the poll - the snapshot-driven playstate sync above
     still completes normally.
4. **Catch-up library sync** - **runs every 15 minutes** (configurable via `CATCHUP_SYNC_INTERVAL_MS` env variable) to avoid heavy redundant API queries:
   - Pulls recently-watched and continue-watching (resumable) items from each active server: `syncRecentlyWatchedFromPlex` (and the Emby/Jellyfin equivalents) in `server/src/utils/recentWatchImport.js`, and `syncRecentlyResumableFromPlex` (and the Emby/Jellyfin equivalents) in `scheduled.js`.
   - Runs a full paginated availability reconciliation after watched imports. For every active provider, an item must be present in that provider's successful library inventory, explicitly unplayed there, and canonically watched in Plekt before the scheduler marks it played. For a show in another episode order, the server's episode is matched to its aired episode by its TVDB episode ID first; without that proof it is skipped. This catches bulk-added 4K/alternate-library copies, uses the exact native item id on the server it was read from (other servers of that kind are matched by title and ids), and is positive-only: missing items, failed/partial scans, and canonical unwatches never trigger an unwatch.
   - If an Emby or Jellyfin library entry only has episode-level provider IDs, the scan checks for a local watch at the same show, season, and episode before looking up the series IDs. It verifies the watch against the resolved series IDs before marking that copy played.
   - Refreshes the provider Up Next feeds in the same catch-up window. Plekt uses Plex's
     account-scoped **Continue Watching** hub, Emby's user-scoped **Continue Watching/Resume**
     endpoint, and Jellyfin's user-scoped **Next Up** endpoint as the three target rails. The
     Jellyfin **Continue Watching/Resume** endpoint is also read separately to protect genuine
     part-watched progress, but it is not used as the Jellyfin Up Next queue. Plex falls back to
     the configured library sections when its hub is unavailable.
     Provider clients paginate these feeds, so the stored snapshot is not capped at the
     first 50 items. The responses are stored as source observations in
     `up_next_provider_items`, not as watched-state authority. Each feed is generation-based:
     only a complete response becomes active, while a failed or partial response leaves the
     last good generation available and records a redacted status for the dashboard.
     The newest 50 resume rows are propagated into Plekt's canonical progress table in
     that pass; the complete provider observation remains available to the queue.
   - The queue builder merges those observations by verified provider identity and
     episode coordinates, keeps resume cards ahead of released next-up episodes, and
     uses bounded local TVDB/TMDB lookup when a configured provider has no usable Next Up
     feed. The active source-ledger IDs are also preferred for later provider mutations,
     including all matching Jellyfin item variants.
   - A recently-watched row counts in Plekt's visible history and show progress when it
     carries the configured source user and either an explicit server played timestamp or
     a configured policy for app-marked watched flags. The default policy dates a manual
     watched flag at the current time; release-day and same-season episode-timing policies
     use their respective stable dates. With **Require review**, the scanner stores a
      deduplicated pending item in `manual_watch_reviews` and waits for the Manual Watch
      review page. A flag already superseded by a newer canonical watched state is not
      reported as a new queued review, and neither is an episode history already shows
      watched. An episode review that carries only the episode's own IMDb/TVDB ids (Emby) is
      matched to its show through the same cached TMDB `find` / TVDB proof the playstate
      alias repair uses; uncached ids are looked up by that repair's background job
      (`repair_playstate_episode_ids`). A library import never queues a review for an item
      Plekt already has watched, and a pending review that local state already answers is
      closed (`dismissed`, `resolved_by_local_state`, status only) rather than kept pending out
      of sight (`docs/decisions.md` entry 39). Unscoped library scans remain diagnostic evidence
      rather than asserted watches.
   - Emby/Jellyfin episode resume rows retain series provider IDs so the corresponding SxxExx item can be found on another server. Resume and playstate records sharing any IMDb, TMDB, or TVDB ID are treated as one media item even when app titles differ. When a server reads back the same position with a stale or missing `LastPlayedDate`, Plekt retains the newer timestamp already stored for that position; generic item-save/create dates never outrank an explicit watch-state change, and a genuinely newer unwatch still clears older progress.
   - Before syncing a resume position, Plekt checks whether the Plex, Emby or Jellyfin target
     already shows a completed watch at or after that position's timestamp. It skips the write
     to preserve the completed watch.
   - Propagates playstate changes that were missed by webhooks. A server-side unwatch
     that conflicts with Plekt's watched state is repaired instead of imported as a
     local unwatch. Each platform check is wrapped in try/catch so one failure doesn't
     abort the run.
   - **Unwatched reconciliation** - `checkPlexUnwatchedStatus` re-checks up to 30
     recently-tracked, platform-confirmed-watched records per minute against Plex's current
     played state (a single cheap lookup per item), repairing an unwatch that the
     notification WebSocket missed - Plex's webhook cannot report unwatch at all, so this
     poll is a primary detection path, not just a backstop. "Recently-tracked" here means
     Plekt last *learned about* the record (`listRecentlyUpdatedTrackedWatchRows`,
     ordered by `updated_at`), not the media's own reported watched date - Plex can
     legitimately report an old watch date (and sparse notifications have historically
     fallen back to release dates), which otherwise made a newly inserted watched item
     invisible to this safety net right after it was added. `checkPlexUnwatchedFast`
     (`scheduler.js`, a smaller batch of 10 checked every minute alongside the WebSocket
     listener) uses the same helper. Both Plex checks read the Plex item the watch came from
     (the row's provenance `item_id`, source plex) rather than looking one up by the row's
     aired season and episode, because Plex can number a show in another order (a DVD-order
     watch of aired S02E05 is Plex's S02E01, and the item at Plex's 2/5 is a different
     episode). A row with no stored Plex item id and an alternate-order identity is skipped;
     an aired-order row with no id keeps the coordinate lookup (`plexUnwatchCheckTarget` in
     `utils/episodeOrderWatch.js`). `checkEmbyUnwatchedStatus` and
     `checkJellyfinUnwatchedStatus` do the same for a smaller batch (5 records, checked
     sequentially rather than concurrently) every 5 minutes instead of every 1. They hold no
     provider item id for a watch that came from another server, so they leave out every row
     with an alternate-order identity (`isAlternateOrderEpisodeRow`) rather than look it up by
     aired numbers: a DVD-order watch was otherwise unwatched about 14 minutes later, because
     Emby's item at the aired numbers is a different, unplayed episode. For a cleared resume position,
     the Plex poll finds such an episode by its TVDB episode ID, and only when no library still holds the
     position; one without that proof is left out. The polls are only a backstop, since their
     webhooks natively report unwatch and these polls only ever backstop a missed or
     misconfigured webhook. `EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED` is enabled by default
     and permits both polls. With `JELLYFIN_UNWATCHED_POLL_ENABLED` unset, Jellyfin polls
     each connection without a recent Plekt plugin webhook. Set it to `true` to poll
     every eligible Jellyfin connection or `false` to disable the Jellyfin fallback.
     Both polls ignore an unplayed item with a positive resume position, since a resume write
     can leave it in that state. Explicit mark-unplayed webhooks still apply. When Jellyfin's
     fallback is enabled, it requires the same false
     state twice within `JELLYFIN_UNWATCHED_CONFIRMATION_WINDOW_MS` and ignores a duplicate
     match if any matching Jellyfin item is still watched. Their per-item lookup
     (`findEpisode`: several sequential provider-ID/fallback/episode-fetch requests) is more
     expensive than Plex's single lookup, which is why the batch size and cadence are
     smaller; the "last checked" timestamp seeds to process start time instead of zero so a
     restart can't make the next tick fire immediately. A record more than ~100 tracked
     watches old ages out of this window and is only caught by a manual Force Sync
     (`docs/media-detail.md`).

This is how a play that finishes without a final scrobble webhook still gets
recorded: the poller sees it hit the watched threshold (90% by default), then
disappear, and completes it.

5. **TV next-airing cache** - `runScheduledTick()` maintains
   `data/next-airing-cache.json`. To prevent timing out, the cache is
   built and refreshed in small batches (default 40 shows per 30-minute tick)
   sorted by the oldest update times. Each show is looked up through the regular
   `getTmdbDetails` cache layer (no forced refetch), so a refresh cycle only
   reaches TMDB/TVDB when a show's cached details have actually expired. This
   allows the TV Shows page to sort by upcoming episode date without querying
   TMDB for every row, while avoiding timeouts on large libraries.

6. **Upcoming calendar cache** - every 10 minutes the scheduler processes one month
   in `data/upcoming-calendar-cache.json`. It builds the previous 24 months once and
   checks the current month plus the next 12 months every 6 hours. Future checks only
   rewrite stored data when episode results changed; historical months are not refreshed.
   Newly tracked shows are merged into cached months on the next calendar request.

## Simkl adapter gate

Simkl is an active sync destination when its connection status is `connected`. Its
adapter accepts only user/media-server event triggers (never the per-minute
scheduler). Inbound checks after media-server webhooks run at most once per
**30 minutes**, and only for webhooks that survive Plekt outbound-echo
suppression (Up Next rail refresh, resume marks, unplayed flags, restore/sync
locks). Settings **Check now** stays immediate. Ordinary outbound watched intents
share a **30-minute coalesce window** so the intent worker can send them as one
batch (up to 100). Explicit multi-item marks bypass that wait and still form one
chunk immediately.

Its adapter checks activities before reading, and returns an explicit observations
envelope rather than the plain snapshot array consumed by Trakt reconciliation. Initial reads cover movies,
shows and anime; `max_items` retries split the affected type by every valid status.
A failed or malformed partition aborts the whole read. Deltas and API omissions never
authorize automatic removals, including rating clears. Episode coverage gaps remain
review observations; unknown/sentinel dates never become current-time anchors.
A new Simkl watch that waited in Plekt for over a day is added to Plekt only, and a Plekt unwatch newer than the
watch's Simkl date wins (decision 80). An episode that cannot be safely matched waits without holding up the others.
The provider's watched-episode count excludes season-zero specials. Recorded specials
remain mapping-review observations and do not inflate the regular-episode coverage count.
Review observations from the initial baseline remain in the ledger for explicit
full-sync planning, but do not each raise Sync Attention. Unsafe observations from
later activity deltas do raise attention because they represent newly observed changes.

Ordinary watched writes require a current-account durable intent, preserve existing
remote dates, send one explicit item, and confirm watched state by readback. Interrupted
or unconfirmed writes are held rather than automatically resent. Unsafe rating sets,
list-destructive unwatches, repeat-play sessions, date replacement, watchlists and
unresolved native anime/special mappings stay gated. Adapter reads reuse encrypted
token rotation with one read-only 401 retry and discard stale-generation results.

Eligible concurrent Simkl watched intents share chunks of up to 100. Each chunk
uses four requests: activities preflight, history POST, activities readback and
cursor delta. Sequential callers may each form a separate chunk.

Bulk manual watched actions now finish LAN work at its existing concurrency, then
submit their eligible Simkl items together (up to 100) and await each confirmed
outcome before writing final telemetry. Trakt episode marks retain their grouped
history phase; movie dispatch keeps Trakt's existing bounded item concurrency.
Ordinary single marks and playback completions queue into the 30-minute coalesce
window above; they are not sent as one-item chunks the moment they arrive. The
intent worker gathers up to 100 due Simkl intents per run, including intents linked
to surviving watch rows. It records each result on that row without dropping other
providers' telemetry. Changed dates/unwatched state cancel stale queued work;
interrupted or uncertain writes stay held. The queue checks up to 100 due held Simkl
watches per pass with a read-only progress lookup (falling back to a read-only
`date_from` `/sync/all-items` delta when `/sync/watched` reports an item as
unwatched, so episodes Simkl files into a secondary watch-through record still
confirm), and up to 20 due held Trakt watches per pass against Trakt's history
window. A delta can confirm presence only. Before requeue or age-based cancellation the fallback must cover unfiltered history. A missing or malformed collection leaves the update held. Wizard-owned intents never enter the ordinary worker, even when due. When no wizard or initial transfer is active, the six-hour readback process also checks stranded pending wizard plays from the connected account in batches of up to 100 against both unfiltered Simkl history and a `date_from` pass after the connection date (and any newer primary `last_watched_at`) to catch secondary watch-through records without ever resending them. Exact timestamp matches settle them; plays already watched on Simkl under a different date auto-cancel after 24 hours (leaving local and Simkl history unchanged); episodes absent from a completed show's fully watched season auto-cancel because Simkl has no slot for them; plays absent after both complete reads stop automatic rechecks and move to **Needs attention** for manual review. A queued ordinary Simkl watch whose linked record disappears stops before delivery. It clears a hold as confirmed only when the tracker reports the movie or exact
episode at the same watch timestamp, to the second. Inconclusive checks remain
held and are eligible for another automatic check after six hours. Rechecks
respect Simkl's quota reserve and account holds. Only existing captured
intents qualify, so this does not discover/send old backlog or enable Simkl
full-sync push before its preview and approval safeguards.

In Sync Activity, automatic tracker checks appear together in the compact **Background checks** strip at the top of the page. **Needs attention** lists conflicts and updates that require review. Expand a title to see the episodes and watch times. Plekt normally rechecks unconfirmed sends every six hours, subject to tracker availability and quotas. An eligible ordinary Simkl update without a recorded send can queue it only after a complete check shows it is missing. Explicitly unsent updates marked `Not sent:` do not enter this flow.

Exact already-synced unsent Simkl duplicate copies are cleared automatically during tracker maintenance. Any remaining extra queued copies show a **Clear extra copies** action under **Needs attention** with a confirmation step before removing them; watch histories stay unchanged. **Check on trackers now** checks eligible updates across trackers, irrespective of title selection. Plekt clears stale unsent Trakt unwatch entries when local records confirm that the same unwatch already succeeded. **Cancel selected** removes the updates for the selected titles from the queue after confirmation and preserves local and tracker watch history.

**Retry failed** on a Sync Activity item shows the watch action, the affected
destinations and their recorded errors before retrying. Previously recorded
results target the failed destinations, while queued work uses the current sync settings.
The popup stays open during the retry and shows the latest result and app errors.
A Simkl failure that was never sent (for example, Plex reported the watch without IDs) is
re-queued with the identity Plekt resolves now, and the popup reports it as queued for the
next Simkl batch. If the retry is refused, the popup shows the server's reason.

Full sync now uses stored, selected-item previews from `trackers/fullSyncPlans.js`.
Initial snapshots establish a baseline regardless of legacy import flags; unapproved
historical reconcile calls are rejected, and staged Simkl import evidence is retained.
Trakt's normal play-history watermark begins at connection time; older watched-state
imports use the approved preview. Apply verifies a local backup, then rechecks fresh
tracker/LAN state, connection, local state and policies before claiming the plan.
Changed state replaces the preview without sending. Selected imports propagate only
to listed missing media-server destinations under normal roles; other tracker backlogs
remain separate approval scopes. Simkl selected pushes use 100-item chunks. Their
verification scan is capped at 18 requests and preserves 55 plus the selected batch
cost; auth/partition retries cannot escape that scope. Pending/uncertain/recent writes
are excluded at preview and checked again before each chunk, so a new plan cannot
silently become a resend. Partial destination outcomes remain visible in the result.

Batch preflight
checks known quota before sending; a full chunk requires 59 remaining before its
four calls to preserve 55. A first check with unknown quota is allowed once.
Before auth/preflight, an account-scoped reservation is saved in `settings`.
Failure, invalid data, interrupted execution or insufficient quota retains that
hold until the next Simkl quota reset, including across restarts and reconnects.
A completed batch releases it only when at least 59 requests remain. This protects
batch traffic; other Simkl operations still need their own request budgets and do
not inherit a global 55-request reserve.
Activation still needs persisted baseline/delta integration, visible review handling,
Settings controls and the documented provider/application release checks; the scheduler
does not discover this adapter or create Simkl work.

## Show rewatch sync rules

A show rewatch ([tv-shows.md](tv-shows.md#show-rewatch)) deliberately leaves selected episodes
unplayed on media servers. These sync paths respect that:

- **Outbound guard.** `syncMediaPlaystate` (`syncOrchestrator.js`) skips a protected target
  connection for an ordinary watched push, unless the write is a Stop restore. This covers
  canonical playstate reconciliation, library availability, initial sync, library Force Sync,
  Trakt date corrections and queued dispatch retries. A skipped target is reported with a reason,
  never as reset.
- **Force Sync.** The planner moves blocked writes to its skipped list, and the executor checks
  each action again before writing.
- **Full Sync push out.** Protected copies are skipped at planning time and counted per server
  (`rewatchSkipped`, set in `syncWizardPushOut.js`). The Push Out stage shows one plain text line,
  **N skipped: active rewatch**, summed over the servers (`full-sync-wizard-render.js`). The
  validate step reports `rewatch_active`.
- **Library availability and new-item sync.** Protected targets are skipped up front
  (`libraryAvailabilitySync.js`, `applyWatchedStateToNewItem`).
- **Up Next native rails.** `upNextProviderSync.js` never restamps a protected predecessor as
  watched and does not write to a protected target. A rewatch card drives the show's rail, and the
  companion **New episode** card is skipped for the rail with a reason.
- **Inbound unplayed events** are shielded as described in [webhooks.md](webhooks.md#show-rewatch-inbound-shield-and-completion).
- **Restores after Stop.** A restore is sent with the original watch date, except on Plex, which
  gets `syncIntent: "live"` so historical replay filtering does not block it. When a restore is
  confirmed, that connection's echoes are ignored for 15 minutes (`REWATCH_RESTORE_ECHO_MS`).
  A restore whose episode is playing on that connection waits until playback ends.
- **Maintenance pass.** Each scheduler run calls `runRewatchMaintenance` (`rewatchRunner.js`). Once
  per process and tenant it marks in-flight writes uncertain, so they are read back before any
  retry. It then picks up pending reads, pending writes, deferred restores and failed work. Failed
  resets and restores are retried automatically once they are five minutes old
  (`REWATCH_AUTO_RETRY_MS`). There is no attempt cap, so they retry until they succeed or the run is
  stopped. **Retry now** in Show Detail runs them at once.
- **Removed servers.** Removing a media server connection settles its rewatch targets as removed
  (`settleRewatchTargetsForConnections`, called from `mediaConnectionRepo.js`). Nothing more is sent
  to that connection, and it no longer blocks a new rewatch. An unreachable server is not removed
  and stays protected until it confirms.

## Echo suppression

Marking an item played on a media server bumps that server's own "last played"
timestamp. That makes Plekt's own outbound write indistinguishable from a user's
play the next time the same server is read back - through library polling, the Plex
notification listener, or a delayed webhook. Left unchecked it records a watch that
never happened, and each phantom re-propagates and produces another one.

Three mechanisms keep inbound state honest:

- **Outbound mark ledger** - every successful played-mark is recorded per target in
  `loop_keys` under a `mark:` prefix with a 14-day TTL
  (`recordOutboundPlayedMarks` / `lastOutboundPlayedMarkAt` in `syncOrchestrator.js`).
  The Plex notification listener consults it: a view timestamp within 10 minutes of
  a mark Plekt wrote is treated as its own echo, not a new play. This outlives the
  15-second loop-detection window, which only breaks immediate ping-pong.
- **Existing-record guard** - the Plex, Emby, and Jellyfin library pollers record a
  watch only for an item with no watch record at all. When a record exists but the
  playstate has drifted, the poller repairs the playstate instead of filing a second
  watch for the same play.
- **Played-flag rule** - a bare "marked played" webhook never opens a rewatch for an
  item already watched; see [webhooks.md](webhooks.md#rewatch-detection).
- **Canonical unwatch handling** - an explicit Plekt unwatch is propagated and an
  echo that arrives after the 15-second loop window closes is already represented as
  unwatched, so it is a no-op. An explicit unwatched event from an eligible platform
  supersedes the watched state and propagates to the other configured destinations.

Full Sync Watchstates uses a separate `restoreSyncKind` marker and heartbeat in the
shared runtime state. A server restart cannot resume its browser-driven batch, so a
startup clears a tagged Full Sync lock and marks it cancelled. The **Reset Restore
Lock** control under **Settings → Sync → Sync Tools → Full Sync Watchstates** handles
older or untagged locks and stops an in-flight request before it can send another
batch. Backup restores use a different restore kind and are not cleared by this
control.

Completed sessions flushed from `live_tracking_cache` are dated from when the session
was last seen playing, not from the tick that noticed it had gone, so a session that
lingered through a restart is not backdated to the restart time.

## Why it matters for Now Playing

`live_tracking_cache` is the **primary** source for Now Playing (see
[now-playing.md](now-playing.md)). If the poller can't reach the media servers,
`live_tracking_cache` goes empty and Now Playing shows idle - even though the UI and
webhooks are fine.

**Reachability:** the poller runs on the same machine as the Plekt server process.
It can reach any URL that machine can reach - including `localhost`, LAN IPs, and VPN
addresses.

## Debugging

- Trigger it manually and watch the log: `POST /api/cron-sync` with your API key
  (the response streams a line-by-line log identical to what the scheduler runs).
- Or watch the server process stdout. A background tick that changed nothing logs
  nothing, so silence between ticks is normal - errors and completed work still log.
- Set `PLEKT_DEBUG_SCHEDULER=1` to log each step's name, where in the tick it started,
  how long it ran, and whether it exhausted its time budget, followed by a per-tick summary
  carrying the achieved interval between tick starts. That is the measurement to reach for
  when a later step looks starved by an earlier one, because the claim is about wall-clock
  offsets inside a tick rather than about any one step's own duration.
- A step that runs past its time budget (a large Plekt backup, a long catch-up pass) is
  not stopped: the tick moves on, the log says "`<step>` is still running after Nms", and
  "finished in the background" (or "`<step>` failed" with the real error) follows when it
  settles. Later ticks skip that step with "still running from a previous tick" meanwhile.
- Set `LOG_VERBOSE=true` to add the per-phase narration, including
  `"live sessions: N, cached sessions in tracking: M"`, which tells you whether the
  poller is seeing anything. A user-triggered catch-up run logs those phases to its
  job log regardless of the flag.
- Repeated per-item outcomes are condensed: skipped watched items are reported once
  per run with a count, and a resume-progress item that keeps producing the same
  outcome is logged only when that outcome changes.
- To compare and repair whole libraries from the dashboard, use the **Full Sync** wizard
  (`/settings/sync#sync-tools-full-sync`). It shows progress and the result per server.
