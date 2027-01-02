# Personal Rating Sync

Personal ratings are a separate synchronization domain from watched state, play
history, resume positions, and custom lists. Plekt's local `personal_ratings`
table remains the canonical store. Remote work is optional and is delivered through
its own durable queue and scheduler cadence.

## Settings

Open **Settings → Sync → What Syncs → Personal Rating Sync**. It is disabled by
default and has one control: on or off. When enabled, every connected Plex, Emby,
Jellyfin, and Trakt account participates in two-way sync on a five-minute cadence.
The first complete snapshot imports provider ratings; later snapshots reconcile
additions, changes, and removals. A partial or failed snapshot cannot clear local
ratings through missing rows.

A tracker set to Import only still supplies its ratings, but Plekt never sends ratings to it. See
[Two-way or Import only](settings.md#two-way-or-import-only).

Simkl also participates for movies and shows. Its rating snapshots read observations
stored by user-triggered or media-event library checks; the rating timer does not
poll Simkl or refresh credentials for these reads. Rating **Sync now** checks a
connected Simkl account first. Only an explicit empty rating on a previously rated
title clears its stored rating; a missing row or field never clears it.
During an incremental user/event check, a newer Simkl `rated_at` activity also
triggers one `/sync/ratings` delta read: rating-only changes can be absent from
the watched-library delta. That feed contributes ratings and explicit clears only,
never watched events or episode coverage.

Outbound Simkl ratings and clears require a movie already completed with a known
watch date, or a show already in a Simkl list. Anime and episodes are excluded from
safe writes. Unsafe writes remain held with an explanation until explicitly retried
or superseded. After sending, one lookup checks that list membership and watch date
stayed unchanged; a changed or failed readback marks the source for review.

Later complete scans hold removals for review when **at least two** previously rated
items and **more than 20%** of that provider's rated baseline disappear. A completely
empty scan also holds a single existing rating for review. Exactly 20%
or one missing rating in a nonempty snapshot follows normal reconciliation. Malformed or truncated scans
fail; per-item processing errors prevent the missing-rating clear pass.

A persistent **Rating scan held for review** warning in this panel lists the provider,
counts and missing titles. No observations or ratings from that held snapshot are
applied, and scheduled scans cannot bypass it. **Approve these removals** fetches a
fresh snapshot and applies the reviewed removal set only if it still matches; changed
removals require another review. Local edits retain the normal conflict protection.
**Dismiss and keep ratings** removes the warning without clearing ratings or advancing
the baseline. A later scan may hold the same removals again. Holds survive restarts.

Plekt remains the source of truth. A newer canonical Plekt value wins a
conflict and is queued back to the provider. A provider value with no newer local
change is imported and fanned out to the other connected providers. Outbound intent
markers suppress an echo of a change Plekt just sent.

## Local writes and queue behavior

Rating and remove-rating actions commit Plekt's canonical value first. If rating
sync is enabled, the same SQLite transaction upserts one queue item per enabled send
provider. A later edit or removal replaces the pending item for that provider, so a
stale rating cannot be delivered after a newer intent.

The request that saves a local rating does not call Plex, Emby, Jellyfin, or Trakt.
The queue worker leases items, retries transient failures with backoff, records
`not_found` and `reauth_required` states, and preserves failed work for a manual
retry. The Settings status view reports failed, unmatched, and reauthentication-
required queue work, including partial completion when some items remain unresolved.
A provider outage therefore does not roll back the local rating or affect the
watched-state synchronizer.

## Identity and episodes

Movies and shows use their own provider identity. An episode uses its parent show
identity plus season and episode coordinates in `media_key`; episode-level TMDB,
TVDB, IMDb, and provider item IDs are stored separately for remote writes. This
prevents an episode's leaf ID from fragmenting the show's episode rating record.

Without an ID, the title identifies the rating, and titles in any script stay apart. A
server rating that differs only in punctuation from a rated title does not create a
second rating. A rating is never written to a title of the same name whose ID differs.
A scan also keeps the episode ratings of same-named shows apart: an episode rating
that could belong to either of them, because the server sends no show ID, changes
neither.

Authenticated Trakt snapshots read the account's ratings feed. For episode writes,
Plekt can resolve a Trakt leaf ID from show identity and season/episode
coordinates, then retry with the canonical episode ID when an external episode ID
is rejected.

## API

Enabling the Settings toggle starts a complete rating sync immediately, and a **Sync now**
button in the panel runs one on demand. The title
Force Sync modal retains its targeted **Push Personal Rating** troubleshooting
action; it does not enter the watched-state Force Sync activity or operation lock.

The authenticated endpoints are:

- `GET /api/rating-sync/status`
- `POST /api/rating-sync/run`
- `POST /api/rating-sync/push`
- `POST /api/rating-sync/retry`

To review a hold, POST to `/api/rating-sync/run` with `action` equal to `approve-held`
or `dismiss-held`, one `provider`, and the current `runId` from the status response.
Stale review tokens return HTTP 409. Status exposes held runs as `held`; their SQLite
status remains `partial`, with review data in `cursor_json.ratingHold`.

Trakt is a selectable target for both watched-state Push and personal-rating Push.
Watched-state Pull remains media-server-only because the existing pull operation
imports watched state from Plex, Emby, or Jellyfin; it is not a personal-rating
operation.

## Storage

Migration 20 adds episode identity and origin metadata to `personal_ratings` and
creates:

- `personal_rating_sources` - the last provider observation, conflict status, and
  outbound echo markers. A check that finds a rating unchanged does not write its row,
  so the row's times and snapshot generation date its last change. The last check is in
  `personal_rating_sync_runs`.
- `personal_rating_sync_queue` - one durable latest-intent row per provider/media key,
  with lease, retry, and result state.
- `personal_rating_sync_runs` - per-provider baseline/import generation and counts.

See [sqlite-schema.md](sqlite-schema.md) for the table reference and
[scheduled-sync.md](scheduled-sync.md) for scheduler ownership and cadence.
