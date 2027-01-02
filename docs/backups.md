# Backups

Initial outward-sync item progress is included in backups. Restored unfinished rows
are held for review and restored active job headers become interrupted; restoring a
backup never resumes initial provider sends automatically.

Plekt has **three backup subsystems** plus a set of pluggable remote destinations.
Schedules and destinations are managed from **Settings → Backup → Local / Remote**
(`/settings/backup#backup-local`, `/settings/backup#backup-remote`); recovery workflows
live under **Settings → Restore → Local / Remote** (`/settings/restore#restore-local`,
`/settings/restore#restore-remote`) (UI in `public/modules/tools-backups.js`).

| Subsystem | What it saves | Format | Files |
| --- | --- | --- | --- |
| Watch-history backups | `watch_history`, `playstate`, `playback_progress` + manifest | gzip JSON (`plekt-watch-history-<stamp>.json.gz`) | `server/src/utils/watchHistoryBackups.js` |
| Encrypted full backups | Every portable collection, including canonical personal watchlist mutations, provider ledger, queue, runs, and activity (but no provider secret) | AES-256-GCM encrypted, gzip-compressed JSON (`plekt-backup-<stamp>.encrypted.json`) | `server/src/utils/plektBackups.js` |
| Full export/import | Same portable collections, plain JSON, paged over the API | `plekt-backup` v1 document | `server/src/utils/backup.js` |

Saved show and season poster choices are included as database records. Artwork binaries,
poster cache rows, and TMDB metadata cache rows are not included; copy `data/media/`
separately when preserving the locally cached images themselves.

Full and portable backups include dropped-title flags, identities, original drop times and
saved title snapshots. Restoring them invalidates Up Next so dropped titles remain excluded.
Watch-history-only backups do not include queue preferences such as Dropped. Wipe Data removes
dropped titles with the other Up Next state.

Full and portable backups include Plekt Companion's saved matches and remembered deletions. Watch-history backups
include remembered deletions; an older backup without them keeps the current list. Companion tokens and uploads that
have not become watches are never included, and replacing watch history clears those uploads
([companion.md](companion.md)).

Encrypted full backups retain tracker observation cursors, inbox/review decisions and
write intents with their original connection/account fences. Restored unfinished known
tracker work is held for review because remote history did not roll back with the backup.
Browser portable exports omit these account-bound ledgers alongside tracker credentials.

Full and portable exports also retain each show's metadata source, stored-row numbering and
Fix Match timestamp (`showSeasonSource`). Watch provenance retains its per-row Trakt override.
Restore replay applies those overrides or the restored show mapping before comparing with
Trakt; an unmatched translated episode fails the preflight, with nothing sent, rather than being
added under its stored number. Older exports cannot recover a per-show choice they did not contain.

Per-show episode-order choices and reviewed DVD-to-aired links are stored in the existing
`settings` collection as `episode-order:v1:<tvdbId>` rows, so they travel with full and
portable settings backups. A settings or TVDB metadata restore clears the cached order
catalogues; the restored choice and links are checked against freshly loaded TVDB order data
before they are used. A stale or changed link therefore needs review rather than being trusted
from the cache.

The focused watch-history subsystem reference is
[watch-history-backups.md](watch-history-backups.md); this doc covers all backup
subsystems and their shared destination adapters.

## Older title keys

Older releases could give different titles the same key when no provider supplied an ID.
Plekt checks each user's database when it opens and converts older records during restore.
This covers a replaced SQLite file, merged or replaced watch-history files, browser import
batches and full Plekt backups. A full restore replaces the collections it includes.
An older release may write shared keys again. Updating again converts those rows too.
Compressed Sync Activity details are the one thing read only once: an ordinary open skips
the rows it has already checked, and a restore or an undo reads them again.

Before a move Plekt tries to save a SQLite copy under the user's `backups` folder as
`plekt-before-title-keys-<id>.sqlite`. A restore takes at most one copy. A full restore
uses its own pre-restore snapshot. A browser import takes the copy before its first batch,
whether or not that batch holds an old key; batches less than an hour apart count as one
restore. Only the first copy and the two newest are kept, and a move that fails removes
its copy, because nothing changed. Keep the original import file as well. If the copy
fails, Plekt warns in the log and records the changes in the database's `title_key_log`
in the same transaction.
A failed conversion rolls back that transaction. Opening a database with a failed move
stops until the problem is corrected. Full restores still commit in batches.

The same conversion moves the keys of ratings, the watchlist, playlists, Up Next choices,
dropped titles and artwork for titles written outside the letters a to z
([decision 98](decisions.md)). It keeps every row, date and status and sends nothing to a
server or tracker. A restore from before the change therefore ends on the current keys,
and merging an older watchlist does not list a title twice. A merged title never replaces
another title that owns its old key, and it arrives on its own current key. As for any
title, merging a watchlist that still lists a removed one puts it back.
Merged posters, season posters and dropped titles move the same way. A season poster has no
title of its own, so one whose old key two titles used replaces nothing.

The conversion preserves every watch, its dates and its delivery status. It assigns a
shared saved state or resume point to the title still in that row. Where two saved states
or positions refer to the same new key, the newer one wins. A position overwritten by an
older release cannot be recovered from the remaining row. Deleted watches still have an
exact-date check against the older key if the audit record has expired.

## Watch-history backups (`watchHistoryBackups.js`)

Small, automatic backups of just the data needed to restore watch state.

- **Contents** - the three watch-state tables plus a manifest (format/version, app
  version, creation time, row counts, checksum). Poster URLs are excluded (derived
  data, may embed expired tokens).
- **Scheduling** - the elected background worker runs `runScheduledWatchBackup()` and
  `runScheduledRemoteWatchBackup()` once per tick. Each fires daily at its own
  configured time (default 03:00), catching up if the scheduled time was missed: the
  local schedule writes a local backup, and the remote schedule creates a fresh backup
  and uploads it to every enabled destination. Config (`enabled`, `time`, `retention`,
  `remoteEnabled`, `remoteTime`, `remoteRetention`) lives in the `settings` row
  `watchHistoryBackups`; run state in `runtime_state` (`watchHistoryBackups`).
- **Off the main thread** - a worker thread (`watchHistoryBackupWorker.js`) reads all
  sections as they were at one moment, compresses and checks the file, so pages keep
  loading while a large history is backed up.
- **Storage** - always written to `data/backups/watch-history/` first: temp file →
  checksum verify → atomic rename. Local and remote retention default to 7 files (about
  seven days; max 365) and prune the oldest. Safety snapshots made before imports or
  syncs are excluded from the ordinary file count for at least seven days; recent
  Force Sync plan snapshots keep their existing protection too. A locked file is
  reported and skipped so retention can continue pruning other eligible files.
- **Restore** - `restoreWatchHistoryBackup(filename, { mode, dryRun })` supports
  **merge** (add missing, newest state wins on conflict), **replace** (clear the three
  tables first), and **dry run** (validate + report expected changes without writing).
  Uploaded files restore via `importWatchHistoryBackupFile`. Restores pause the cron
  sync (`pauseCronSync`, default 10 minutes) so the catch-up sync can't fight the
  restore, and stamp `lastRestoreAt`. The restore runs in a worker thread
  (`watchHistoryRestoreWorker.js`), so pages keep loading. The worker reads and checks the
  file first, then replaces everything in one transaction, which is all or nothing: an error
  or a crash leaves the old history, personal sections and waiting tracker writes as they were.
  Requests that change something wait until the replacement ends and then apply to the
  restored history. The per-row change triggers are set aside inside that transaction, and one
  marker per table tells open pages and caches to read everything again
  (`bulkHistoryWrite.js`).
- **Restore and Trakt** - a watch-history restore only adds plays Trakt is missing, with their
  original dates. It never removes anything from Trakt, whether the media servers are merged or
  replaced. A title Trakt already has is left alone, even when its date is wrong or the backup
  holds another watch of it; that is the same rule as **Compare with Plekt** on the Trakt card.
  A title Trakt does not have gets every play in the backup. If a restore stops part way, run it
  again: it adds only what is still missing. Trakt removals that were still waiting to be sent
  when the restore started are closed, not sent. So are waiting Trakt and Simkl updates for
  history the backup replaced; those for restored rows and approved Full Sync runs stay. If Trakt's history cannot be read, nothing is
  added. Restoring a full Plekt backup does not send its history to Trakt, and closes the
  removals it recorded as failed.
  A watch-history restore holds a write fence while it runs. Manual watched-status edits
  made in the app skip the fence; automated sync writes wait. A heartbeat stale for three
  minutes releases an orphaned restore fence automatically, after rechecking the owner
  and heartbeat. Settings → Backups retains the original failure until **Clear Status**
  is selected; dismissing that notice does not clear a different sync operation.
  Blocked automated writes return HTTP 409 with `code: RESTORE_ACTIVE` and the restore
  explanation. Direct manual watch edits stay available, with remote propagation queued
  until the restore fence releases.
- **API** - everything multiplexes through `GET/POST /api/watch-backups`
  (`handleWatchBackups` in `index.js`): status, list, create, download, upload,
  restore, destination CRUD, destination test, remote list/pull.

When **Settings → Users → Add from server** imports someone's history, Plekt first saves a
local watch-history backup for that Plekt user. If the backup fails, the import stops.
Imported watches stay in the user's Plekt history. The administrator can check the result
on the user card or in Sync History, and the user sees imported counts on their Dashboard.

The Tautulli one-time importer uses the same local watch-history backup format, but
stages its workflow separately: preview and resolve matches first, create the
recommended pre-import backup (or explicitly skip it), then run the import. The
backup and import stages each show their own progress state in the UI. After a
successful import, Plekt reports completion and queues the selected targets for
background syncing.

### Remote destinations (`backupDestinations/`)

Watch-history and encrypted full backups have separate daily schedules. Use
**Back Up Now** inside a destination to upload the selected backup type on demand.
A remote upload failure leaves the local backup available.
Each destination shows the outcome of its latest upload for each backup type. Remote retention
is ordered by the sortable filename and scoped per backup type: pruning after a
watch-history upload only counts watch-history files (remote retention setting), and
pruning after a full-backup upload only counts encrypted full backups (Plekt
retention setting), so the two types never delete each other's files.

All adapters implement the same contract (`index.js` in the folder):
`testConnection() / upload(localPath, remoteName) / list() / download(remoteName) /
delete(remoteName)`.

| Type | Adapter | Auth |
| --- | --- | --- |
| `backblaze` / `s3` | `s3.js` | access key + secret, built-in SigV4 signer (Backblaze B2, Cloudflare R2, AWS S3, MinIO, Wasabi…) |
| `webdav` | `webdav.js` | basic auth (Nextcloud, ownCloud, Hetzner Storage Box, NAS WebDAV…) |
| `onedrive` | `onedrive.js` | Microsoft device-code OAuth (user supplies an Azure/Entra app client ID; app-folder scope; refresh token persisted via `persistSecrets`; Graph resumable upload sessions above 4 MiB) |
| `dropbox` | `dropbox.js` | OAuth 2.0 PKCE with bundled Plekt App Key (no secret needed; optional custom app override); refresh token persisted; chunked `upload_session` above 8 MiB (default folder `/Plekt Backups`) |
| `folder` | `folder.js` | none - external/mounted absolute path outside Plekt's built-in `data/backups/` (NAS share, external drive, Docker mount, desktop sync folder) |

**Shared destinations, per-user folders.** Destinations and the watch-history schedule belong
to the install administrator and are shared by every user (`sharedBackupScope.js` reads and
writes them in the root database, whose credential key encrypts the secrets). Each user's
uploads, remote listings, pulls, deletes and retention use `destinationWithSubfolder` in
`backupDestinations/index.js` to point the destination at that user's folder (folder path,
S3 prefix, WebDAV directory, OneDrive folder or Dropbox folder plus `/<folder name>`). Every
adapter lists only files directly in its folder (S3 skips keys in subfolders below its
prefix). The install administrator also sees, and ages out through retention, the files left
at the top of the folder by earlier builds. See
[watch-history-backups.md](watch-history-backups.md#shared-destinations-and-per-user-folders).

Destination records (`{ id, type, label, settings, secrets }`) live in the settings row
`watchBackupDestinations` of the install administrator's database. Secret fields (`password`, `secretAccessKey`, `appSecret`,
`refreshToken`) never reach the browser - every API response redacts them to "is-set"
flags (`loadBackupDestinationsRedacted`). Backup transfers use a 60-second outbound
timeout (vs the configurable 10s default). All network adapters stream uploads from disk
(`uploadFileWithTimeout` in `server/src/utils/outbound.js`, over `node:http(s)` because
Node's `fetch` keeps every chunk of a streamed body in memory until the request ends):
`Content-Length` is sent up front and the 60 seconds restart with every chunk, so they
only catch a stalled transfer. S3/Backblaze computes its SigV4 payload hash in a separate
streaming pass; OneDrive uses Graph `createUploadSession` in 10 MiB chunks (320 KiB
multiples) above 4 MiB; Dropbox uses `upload_session/start` → `append_v2` → `finish` in
8 MiB chunks above 8 MiB.

The Settings UI (`public/modules/backup-destinations.js`, shared with `/setup`) exposes
five destination types: **Backblaze B2**, **Dropbox**, **S3-Compatible**, **WebDAV**,
and **External / Mounted Folder** (the `onedrive` adapter remains on the backend only and
is not shown in the UI picker). In Settings → Backup → Remote, a shared **Remote Schedule
& Encryption** section configures the daily time, default retention, and encryption
passphrase, while only added destinations render as expandable accordions (matching
External Trackers), sorted with enabled destinations first and disabled ones at the
bottom. Each accordion includes inline connection fields, built-in Dropbox PKCE connect,
independent **Watch History** and **Full Encrypted Plekt** toggles/retention/Back Up Now
buttons, a collapsible Setup Guide, and Save/Test/Remove actions; **+ Add remote
destination** opens the type picker. Each destination can independently choose
whether to receive **watch-history backups**, **encrypted full Plekt backups**, or both
(`backupWatchHistory`, `backupFullPlekt`, both enabled by default), and can optionally
override retention per backup type (`watchRetention`, `fullRetention`; Dropbox defaults to
retaining `2` full backups unless overridden). Secret values are never prefilled; leaving
a configured secret blank preserves the stored credential. Changing a destination's URL,
endpoint, `clientId`, or `appKey` clears previously stored secrets. Multiple destination
records of any type are supported.

Settings → Restore lists backups by enabled destination and reports connection errors
alongside each location. Use **Refresh** to reload either remote backup list.

## Encrypted full backups (`plektBackups.js`)

Nightly encrypted snapshots of the entire portable backup document.

- **Encryption** - AES-256-GCM, key derived with PBKDF2 (SHA-256, 100k iterations);
  passphrase must be ≥ 12 characters and is required - there is no plaintext mode.
- **Passphrase storage** - manual backups can use a one-time passphrase that is never
  persisted. Scheduled local or remote encrypted backups require "remember passphrase"
  to be enabled; existing stored passphrases are treated as remembered for backward
  compatibility and can be removed by unchecking the remember option and saving.
- **Scheduling** - `runScheduledPlembfinBackup()` runs from the same scheduler tick,
  daily at the configured time; retention default 7 (max 365). Config lives in the
  settings row `plembfinBackups`. Each attempt is recorded before it starts, so a
  failed day is retried at most 3 times, at least an hour apart, and an attempt that
  kills the process is reported on the card after the restart ("stopped before
  finishing") instead of being retried every tick.
- **Writing** - the backup is gzip-compressed, encrypted and base64-encoded in chunks
  straight to a `.tmp-<pid>` file and renamed when complete, so memory stays small
  whatever the library size (building it in memory needed about 3 GB for a 490 MB
  file). Each 1 MB write chunk is its own gzip member and restore inflates them as
  one stream. The envelope keeps the same JSON layout, with `"version": 2` and
  `"compression": "gzip"`; compression cuts a typical backup about 19 times (a
  943 MB backup became 50 MB), since most of the size is raw webhook payloads in the
  watch audit log. Restore still reads version 1 files (uncompressed, from older
  server backups and from browser exports, which stay version 1). Plekt releases
  before compression cannot restore a version 2 file. Leftover `.tmp-*` files older than 10 minutes, from a backup
  that was killed mid-write, are deleted at the start of the next backup.
- **Restoring** - every restore on the Restore page (a listed local backup, a remote
  backup pulled to local storage first, or an uploaded file) runs on the server, so a
  backup of any size restores. An uploaded file is sent to the server as it is (with
  upload progress) and restored from disk. Uploads are capped at 4 GB (413
  `UPLOAD_TOO_LARGE`) and refused when the backups disk would keep less than 512 MB free
  (507 `UPLOAD_NO_SPACE`). Restore and upload are for the install administrator only;
  an added user gets 403. The page confirms first (the dialog says the
  current database is saved as a recovery snapshot first), starts the restore, then polls the job once a
  second and shows the check and import progress. The file's recorded iteration count
  is used, so server-made backups (100k) and browser exports (250k) both restore.
  Until 27 September 2026 the browser decrypted and parsed the whole file itself, which
  failed for backups over about 512 MB (V8's string limit). Downloading a backup from the
  card streams it from disk and works at any size.
- **Server-side restore** (`plektRestore.js`, `server/src/routes/plektRestore.js`)
  - restores a backup of any size from disk. The
    base64 payload is decoded and decrypted as a stream (the last 16 bytes are the GCM tag)
    and `backupStreamScanner.js` reads the document one collection document at a time.
  Before starting, the server runs SQLite `quick_check` on the current database. If it
  reports corruption, restore is refused before import and the Restore page explains the
  options: keep the current files for recovery, preserve the database and sidecars then
  retry against a clean database, or recover data from the damaged database first.
  A first pass decrypts the whole file, checks the tag, the format and every document,
  and writes nothing; only then does a second pass import through
  `importCollectionBatch` in batches of 250, with the browser restore's rules (same
  collections, so credential collections are left out; first batch of each collection
  resets it; watchlist restore rules; `bumpDataVersion`). Media and tracker connections
  are never restored, even from a full encrypted backup (which still carries them,
  encrypted): they stay as set up on the machine, and the backup's note says so
  (decided 10 November 2026). Show rewatch runs, episodes and targets are the exception
  to "same collections": browser exports leave them out, but a server-side restore of a
  full backup brings them back, with every open target quarantined (generation bumped,
  in-flight writes marked uncertain) so nothing is sent to a media server before a fresh
  read. Plays held or imported from a Plex managed user (the `managedProfile*` collections) follow
  the same rule: full backups only, with the plays of the last complete read, and every restored move
  comes back interrupted. Restored watches and unwatches are not sent to media servers connected after the
  backup was made ([decision 101](decisions.md#101-a-restored-watch-is-not-sent-to-a-newly-connected-server)).
  Seerr matches (`seerrMatches`) are in full backups only as well. Only the install
  administrator's restore of a full backup writes them, users who no longer exist are left out, and each match is checked
  with Seerr again before it is used.
  Restoring watch history also rebuilds the show progress
  cache about 1.5 seconds after the last batch (`scheduleShowProgressRebuild`), so
  restored shows get their totals and removed shows leave the cache without a restart;
  a data wipe and a watch-history backup restore do the same. A wrong passphrase or damaged
  file changes nothing. Cron catch-up is paused during the import and resumed after.
  After validation and before importing, `VACUUM INTO` saves the current database to
  `plekt-pre-restore-<job-id>.sqlite` in the configured full-backup
  directory. If snapshot creation fails, no import starts. A partial import failure
  reports the snapshot's absolute path; the SQLite file remains for manual recovery
  and is excluded from encrypted-backup retention. Plain portable exports restore the same way. A 648 MB backup restored 400,000
  rows in 13 s with peak memory about 234 MB. Progress is an in-memory job (restoring
  `runtimeState` replaces that table).
- **Remote mirroring** - optional; runs with the daily scheduled backup when remote
  mirroring is enabled, or immediately via the Remote Plekt Backups card's Back Up
  Now button. Reuses `pushBackupToRemotes` from the watch-history subsystem, so the
  same destination list applies; the aggregated attempt/success/error status across
  destinations is shown on the card.
- **Storage** - `data/backups/plekt/` (pre-rename `data/backups/plembfin/` folders are migrated automatically on startup). **Warning:** these backups contain
  media-server URLs, usernames, tokens, and API keys (that's what the encryption is
  for).
- **API** - `GET/POST /api/plekt-backups` (`handlePlembfinBackups`): status, list,
  create, download, delete, restore-from-server, save settings.
  `POST /api/plekt-backups/upload` streams a raw backup file to a temporary upload in
  the backups folder (kept up to a day so a wrong passphrase can be retried; deleted
  after a successful restore) and returns an `uploadId`. `POST
  /api/plekt-backups/restore` with `{filename | uploadId, passphrase}` starts a
  server-side restore (202, or 409 while one is running); `GET` returns the job status
  (`verifying` / `importing` / `complete` / `failed`, bytes read, collection, documents
  imported of total). The passphrase is used only for that restore and never stored.
- **Empty document ids** - a document with an empty id normally stops the restore during
  verification, before anything is written. The one exception is `trackerItemState`:
  older versions stored a keyless tracker cache row (a tracker write for an item with no
  ids) and exported it. Both import paths skip that legacy document. Server restore
  also logs it and reports it in the job's `skipped` counts. Exports leave out any tracker row with an
  empty key, tracker writes without an identity no longer create one, and an upgrade
  migration removes any that remain.

## Full export/import (`backup.js`)

The portable-format engine the other subsystems build on, also exposed directly:

- `GET /api/backup/export` (`handleBackupExport`) - pages collections out via
  `exportCollectionPage` (cursor + limit ≤ 500) so the browser can assemble a full
  plain-JSON backup for download (Settings → Backup / restore → Backup settings).
- `POST /api/backup/import` (`handleBackupImport`) - imports batches via
  `importCollectionBatch` (≤ 250 documents per batch, optional per-collection reset).
  Importing watch-state collections bumps `dataVersion` so derived caches reload.
  Watchlist collections are restored as local desired state: provider observations are
  downgraded, queue success/lease state is reset, a restore revision is recorded (numbered
  above every restored record, so an old removal cannot outrank a listed title), and
  delivery pauses until the user explicitly selects **Publish restored watchlist** in
  Settings → Sync → What Syncs.

Full backups include `personal_watchlist`, its append-only mutation/tombstone history,
provider ownership observations (including Plekt-owned playlist/container IDs),
non-secret queue/run state, and redacted activity. Provider URLs, users, and other
connection settings remain in encrypted full backups as before; browser portable export
does not include provider credentials. Restore never treats old provider success markers
as current truth and never publishes automatically.

Watch-history backups include personal watchlist rows and mutations only when the
Watchlist section is chosen (see [watch-history-backups.md](watch-history-backups.md),
"Personal sections"), and never provider ledgers, queues, or runs. Restoring one that holds
the Watchlist section replaces the Watchlist page through a restore revision and waits for
**Publish restored watchlist**; it never changes provider watchlists by itself.
- The `portableValue`/`reviveValue` helpers keep timestamps portable, and the format
  also revives `_seconds`-style timestamps found in old exports.

## Watch-history importer (Settings → Import)

Separate from backups: `POST /api/import` (`handleImport`) ingests watch records from
CSV/JSON files (e.g. Trakt exports, `scripts/exportPlexHistory.js` output). Frontend
flow in `tools.js` (`parseSelectedFiles`, `renderImportPreview`, `startImport`) parses
files in the browser and posts records in batches.

### Tautulli history import (Settings → Connections)

The Tautulli importer is an explicit, one-time migration tool at
`/settings/connections#tautulli`. Configure the Tautulli `/api/v2` URL and API key,
select exactly one Tautulli user, and preview completed movie and episode rows.

Before a confirmed import Plekt creates a local watch-history backup with the
reason `pre_tautulli_import`; remote mirroring follows the existing backup setting
when requested by the operation. The import is additive and does not delete or write
to Tautulli. Rows below Tautulli's watched threshold are reported as incomplete and
are not imported. Unix-second timestamps are converted before entering the normal
history pipeline, and missing dates fall back to the release date only when a new
local record is needed.

The final backup-and-import confirmation is shown in Plekt's in-app dialog, including
the multiline target summary. The new-record count includes review rows already
marked to import as a separate play, and the undecided warning counts only rows
that still have no decision. Backup and Import stay available when the original
preview had zero ready plays if at least one review row is marked to import.
After confirmation, the Connections page keeps the operation visible as `Importing...` and
then reports `Import complete` while explaining that Plekt is now syncing the imported
watches to the connected media servers.

The merge is identity-aware and same-local-day: provider IDs are compared
independently and only against the same kind of ID, episodes can match by show/season/episode, and movies can match by
title when identity is unambiguous. Two movies whose IMDb or TMDB IDs differ are different films, even with the same title
on the same day, so the play is imported. Without a shared kind of ID, the title and year decide. A different local day is not automatically a rewatch -
see the next section. Imported
rows use the `tautulli_import` source and retain the selected Tautulli user, source
item ID, history-import event, and source timestamp in provenance. The Tautulli
`rating_key` is provenance only; it is local to that Plex/Tautulli installation and is
not used as a portable provider ID.

#### Approximated dates and rewatches

Plekt holds a lot of approximated watch dates: release-day anchoring, episode timing,
and older manual backfills all write a round clock hour rather than an observed time. A
real Tautulli playback timestamp often lands a day either side of one of those, which a
strict same-calendar-day merge would treat as a second viewing. Measured against a real
library, that silently duplicated dozens of plays.

Two rules handle it:

- **A real play within two days of an approximated record is the same viewing.** It merges
  and is counted as `merged_approximate_date`. A round clock hour (minutes and seconds both
  zero) is the tell; a genuine playback timestamp lands on one about once in 3600 plays.
- **Two plays of the same item within 31 days, where neither side looks approximated, are
  ambiguous.** Rather than guess in either direction, they go to the review list below as a
  *possible rewatch*.

Further apart than 31 days, a second play is treated as a genuine rewatch and imported
without asking.

#### Possible-match review

The review list holds two kinds of question, each labelled:

- **Possible match** - the play matches more than one existing record, so which one is it?
- **Possible rewatch** - the play sits close to one existing record, so is it a second
  viewing or the same one recorded with a different date?

Neither is ever merged on a guess or imported on a guess. The preview lists each one with
the records it could belong to, and the import stops short of it until an administrator
picks one of three resolutions:

- **Use this record** - treat the play as already represented by that existing record.
  Nothing is inserted; it is counted as reviewed and merged.
- **Import as a separate play** - the administrator is saying this is a genuinely
  distinct viewing. A new row is inserted and counted as reviewed and imported.
- **Skip this play** - drop it from this import entirely.

Because the rewatch question usually has the same answer across a whole import, the panel
also offers **All separate rewatches** and **All same viewing**, which apply to every
undecided possible-rewatch row at once. They never touch a row the administrator has
already decided, and never touch an ambiguous-match row, which has several candidates and
no single sensible bulk answer. After those bulk buttons have nothing left to apply they
are disabled, and the preview summary and confirmation dialog follow the current
decisions. Remaining **Possible match** rows still need an individual decision.

Leaving a row undecided is itself safe and is the default: it stays in review, is not
imported, and is reported as such in the final summary. Decisions are addressed by a
content-derived key rather than by position in the preview, because the commit re-reads
Tautulli and a play added or pruned in between would otherwise shift a decision onto a
different record.

#### Where an import is sent

The importer does not ask which servers to project to, and deliberately so. Plekt is the
source of truth, so the scheduled sync reconciles Emby and Jellyfin with imported watches
whether or not the import pushed them itself - and both receive the original Tautulli
playback date, so the watches land in the right place in their history either way. A
per-server opt-out would imply a choice that does not exist.

Plex is the one server where a setting genuinely prevents the data arriving:
**Sync historical watched items to Plex** in each Plex server's own settings. When it is off, the importer says
so before the import runs rather than reporting it afterwards, because imported items may
then stay unwatched in Plex. When it is on, there is nothing to ask and no notice is shown.

Each target is still reported per import as `will receive this import` or `skipped by the
historical sync policy`. A policy skip is a deliberate outcome, not a failure: the row's
telemetry records it as skipped so the scheduler's pending-dispatch sweep never retries it.

Plex is **not** excluded merely because Tautulli points at the same Plex server. An
already-watched Plex item is detected and reported as `already matching` instead, which is
accurate rather than a guess from the machine identifier. See [settings.md](settings.md).

## Frontend (`public/modules/tools-backups.js`)

Settings → Backup / restore → Backup settings renders four schedule cards - local and remote, for watch-history
and encrypted Plekt backups - each with an enable toggle in the card head, its own
time/retention (or passphrase) fields, a runtime status readout, and Save/Back Up Now
actions at the bottom right, plus the Backblaze destination cards and edit dialogs.
Settings → Backup / restore → Restore renders local/uploaded/remote backup choices and restore status
(`setBackupTransferState`). Full Plekt restores upload the chosen file
(`uploadPlembfinBackupFile`, XMLHttpRequest for upload progress) and run through
`runServerPlembfinRestore`, which starts the server restore and polls its job; the
browser never decrypts a backup. Encrypted exports are still encrypted in the browser.
State lives in
`state.watchBackups`, `state.remoteBackupFiles`, `state.backupImport`,
`state.activeBackupsTab`.

## Disaster recovery without the app

Backup files are named `plekt-backup-<stamp>.encrypted.json` and
`plekt-watch-history-<stamp>.json.gz`, with `plekt-*` format names inside. Files and
formats written under the older `plembfin-*` names are still restored, listed, and
counted by retention (`server/src/utils/backupNames.js`); retention orders files by
the timestamp in the name, not the whole name. A backup written under the new names
does not restore on a build from before the rename.

Everything lives under `data/`: the database (`plekt.db`, or `plembfin.db` on an
install that already had one; the old file is always used when present), `media/` (artwork),
`config.json` (credentials/secrets). Copying that directory and restarting is a
complete manual backup/restore - see the Backups section of
[hardening.md](hardening.md).

The local full-backup folder is `data/backups/plekt` (existing `data/backups/plembfin`
folders are migrated automatically on startup via `migrateLegacyFullBackupsDir` in
`server/src/paths.js`), and the default Dropbox folder is `/Plekt Backups`.
