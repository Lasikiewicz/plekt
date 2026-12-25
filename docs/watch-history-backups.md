# Watch-History Backups

Plekt's watch-history backup subsystem stores the minimum data required to restore
watched state and resume progress. It is separate from the encrypted full-backup and
plain portable export/import systems described in [backups.md](backups.md).

## Backup document

Each backup is a gzip-compressed JSON document named
`plekt-watch-history-<YYYYMMDDTHHMMSSZ>.json.gz`.

The document contains:

- `watchHistory`: rows from `watch_history`.
- `playstate`: canonical watched/unwatched rows.
- `playbackProgress`: resume positions.
- `personal` (optional): the personal sections chosen for this user, see below.
- `format`, `version`, `createdAt`, `sections`, row `counts`, and a SHA-256 `dataChecksum`.

Artwork binaries, metadata caches, sessions, logs, credentials, and media-server
configuration are excluded.

### Personal sections (what to include)

Besides watch history, a backup can hold these sections
(`server/src/utils/personalBackupSections.js`, `public/modules/backup-sections.js`):

| Section | Tables |
|---|---|
| Ratings | `personal_ratings` |
| Watchlist | `personal_watchlist`, `personal_watchlist_mutations` |
| Playlists | `personal_lists`, `personal_list_items`, `personal_list_item_exclusions`, `personal_list_handoffs` |
| Up Next choices | `up_next_dismissals`, `up_next_manual_shows`, `recommendation_exclusions` |

The install administrator picks the sections for everyone in **Settings → Backup → Remote →
What to include** (all four until first changed) and can choose differently for one user in
that user's **Backups / Restore** section on **Settings → Users** (actions
`set-default-sections` and `set-user-sections`, install administrator only). Other users see
their sections read-only. Both cards save each switch as soon as it changes; on a user's card,
**Choose for this user** off means the user follows the shared choice. A file with sections is version 2; one without is still version 1,
and both restore.

Restoring a file replaces every section it holds and leaves the others alone. Nothing in these
sections is pushed by the restore: provider rating ledgers are kept, so ratings stay local
until next changed; the watchlist gets a restore revision and waits for **Publish restored
watchlist**; playlists come back unlinked from their media-server playlists (provider links,
entry ledgers and held changes are dropped) and are re-linked by hand. Provider links, sync
queues, run logs and credentials are never in a backup.

## Local scheduling and storage

- Configure the feature in **Settings → Backup → Local**
  (`/settings/backup#backup-local`).
- The elected scheduler runs the local backup once per day after the configured local
  time. The default time is 03:00.
- Local files are written under `data/backups/watch-history/` using a temporary file
  followed by an atomic rename.
- Local retention defaults to 7 files (about seven days) and accepts values from 1 through 365.
- Recovery snapshots referenced by a recent sync plan are protected from retention
  deletion while that plan remains active.

## Restore

Restore is available from **Settings → Restore → Local**
(`/settings/restore#restore-local`). The restore modes are:

- **Merge**: add missing records and apply the newest state for conflicts.
- **Replace**: clear `watch_history`, `playstate`, and `playback_progress` before import.
- **Dry run**: validate the document and report expected changes without writing.

Uploaded files use the same format and validation as local files. Restore pauses cron
sync while the authoritative restore operation runs, increments the data version after
the transaction, and records the restore result in runtime state. On Trakt a restore only adds
missing plays and never removes any; see [backups.md](backups.md).

## Remote copies

Remote mirroring has an independent daily schedule, time, and retention count. Local and
remote retention each default to 7 files (about seven days). A fresh local backup is
verified and durable before it is uploaded. Remote failures are recorded per destination
and do not invalidate or delete the local file.

In Settings → Backup → Remote, choose Backblaze B2, S3-compatible storage, WebDAV,
Dropbox, or an external mounted folder. Enable watch-history uploads and set a retention
override per destination as needed. Destination secrets remain server-side and are redacted
from API responses. Remote retention applies only to files of the same backup type.
See [Backups](backups.md) for adapter details.

### Shared destinations and per-user folders

With added users, the install administrator sets up destinations and the daily schedule once
for the whole instance. Every user's scheduled and manual watch-history backups upload to that
user's own folder inside each destination, for example `/Plekt Backups/<username>/` on
Dropbox. Retention and restore lists only see that folder. The folder name is fixed at the
user's first remote backup and kept if the user is renamed; a later user with a reused name
gets a new folder (`alice-2`). Backups made before per-user folders stay at the top of the
destination folder: the install administrator's restore list shows them as from the earlier
shared folder, and the administrator's retention counts them with the administrator's own
folder, so they are removed oldest first as new backups arrive. Nothing is moved.

Everyone except the install administrator (added users and users given **Make admin**) sees a
status-only view in **Settings → Backup**, **Settings → Restore** and the setup Backup step:
each destination's name, their own last result, what their backups include, **Back Up Now**,
and restore from their own folder. From each user's card in **Settings → Users**, the install
administrator can back up, list, restore, download and delete that user's local and remote
backups, upload a backup file and restore it, leave the user out of the daily schedule, and
choose what that user's backups include.
Encrypted full backups stay with the install administrator only.

## API and runtime state

`GET/POST /api/watch-backups` provides status, list, create, download, upload, restore,
destination management, destination tests, and remote list/pull operations. It runs in the
signed-in user's context (or `/u/<name>/api/watch-backups` for the install administrator
acting on a user). Destination and schedule actions, download, upload, `delete-backup`,
`delete-remote-backup`, `set-user-schedule`, `set-default-sections`, `set-user-sections` and
`GET ?remoteDownload=` are for the install
administrator only (`server/src/routes/watchBackupAccess.js`).
Configuration is stored in the `watchHistoryBackups` settings row; scheduler state is
stored in the `watchHistoryBackups` runtime-state record.

Watch-history backups do not contain provider credentials. Use the encrypted full-backup
subsystem for portable snapshots that include settings and secrets, or copy the complete
`data/` directory while the application is stopped for a filesystem-level recovery.

Implementation: `server/src/utils/watchHistoryBackups.js` and
`public/modules/tools-backups.js`.

## Backups from before the rename

Plekt writes new backup files and format markers under Plekt names. Backups written by Plembfin remain accepted, listed and pruned, including encrypted and watch-history backups. Pre-rename `data/backups/plembfin` folders migrate automatically to `data/backups/plekt` on startup, and the default Dropbox folder is `/Plekt Backups`. A newly written Plekt backup cannot be restored by an older Plembfin build.
