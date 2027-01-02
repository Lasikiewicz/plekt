# TV Shows Page

The `/tvshows` library view: a poster grid (or list) of every tracked show, with watch
progress, next-airing dates, hide-watched/hide-ended filters, search, sort, and
infinite scroll. Clicking a show opens the show detail page
([media-detail.md](media-detail.md)).

## Files

| File | Role |
| --- | --- |
| `public/modules/explorer.js` | All TV-page rendering and data loading (`renderShowExplorer`, `loadExplorerShows`, `renderShowRecord`, `loadShowDetail`, season/episode folders) |
| `server/src/index.js` | `handleShows` (`GET /api/shows`), `handleShow` (`GET /api/show`), `refreshNextAiringCache`, `handleRematchTvShows`, `handleMergeShows` |
| `server/src/utils/dataRepo.js` | `queryShows` / `queryShowDetail` / `getCachedShows` - show summaries derived from episode rows |
| `server/src/utils/showProgressCache.js` | Per-show watched/total episode counts (file cache `data/tv_progress_cache.json`) |
| `server/src/utils/nextAiringCache.js` | Next-episode air dates (file cache `data/next-airing-cache.json`) |
| `server/src/utils/tvdbGateway.js` + `tmdbGateway.js` | Season/episode structure and metadata (see [metadata.md](metadata.md)) |

The progress cache recalculates the watched count from SQLite on every queued flush but
reuses a recently resolved TMDB total during a burst. Concurrent flush callers share one
draining promise, and the complete JSON file is atomically replaced only after all queued
titles are current. Logs report calculation, serialization, and write timings separately.
Persistence remains synchronous so an awaited flush is durable when it resolves.

History restores and data wipes schedule a full progress-cache rebuild after the last
batch, adding restored shows and removing deleted ones without a restart. Air-date
comparisons use the server's local calendar day; full provider timestamps on that day
count as released.

The library merges pages by show provider identity, with title fallback when ids are absent,
so shared poster artwork never collapses distinct shows. Initial and later-page loads show an
animated loading indicator.

Incoming episode events and scheduled watch-history items are checked against the other
numbering source only when the episode title and stored coordinates conflict. A confirmed
source mismatch appears in Manual Watch review; dismissals remain in effect until the show's
TMDB or TVDB id changes. This review does not alter watch history or provider state.

### Per-show episode order

Manual Watch review approval revalidates a queued episode's original verified identity
against current links and destinations, even if the selected order has since changed.
Missing or invalid proof leaves the review pending; check the show's Episode order links.
Played-flag webhooks preserve the verified order identity when applying the watch-date policy.
Legacy reviews without proof cannot be approved by guessing their episode numbers.
Manual Watch Review uses stored episode numbering for both its catalogue and queued
watches; verified alternate-order reviews are labelled **Aired episode numbers**.
Approval and dismissal invalidate the browser's show-detail cache. A newly approved
watch keeps its selected-order display even when an older summary still says unwatched.
Detail-page Force Sync imports translate the media server's episode identities before
matching watch dates or saving history. Every imported episode is checked first; an
unresolved episode stops the import before any watch state changes.
Up Next displays the selected order's numbers and label when a cached verified link is
available. Its playback and watched-state actions retain the original aired identity.
Approval reuses an existing watch and does not send another tracker play for it.

The admin-only **Episode order** menu on a show's detail page selects Aired order or any
other order TVDB lists for that show (DVD, Absolute, Alternate, Regional, Alternate DVD,
Alternate 2) for its season and episode display. Alternate orders use TVDB's own name for the
show, for example "Parts Order (Netflix)". This is how a Plex show set to a TheTVDB order other
than Aired reaches Trakt correctly. The catalogue keeps every available order's episode IDs and
coordinates. Links from an order to aired episodes show a preview and require a current revision
before they can be saved; a saved link can be replaced or removed. Most alternate episodes share
their TVDB ID with an aired episode, so they link automatically. Changing order or links does not
rewrite old watch history or replay it to providers, so records stored under the wrong numbers
before the order was set are not placed on any episode. The show page hides them from the
episode grid and the watched counts and shows one notice per season ("N earlier watches are
hidden"); nothing is changed or removed, and Fix Match can re-match them. Links must be one-to-one; a conflict
leaves the affected episode unmatched instead of combining watch history. Saved links and
stored watch provenance record their order; ones saved before alternate orders existed count as DVD.

When a new watch in a non-Aired order is requested, Plekt resolves it to the linked aired episode before
saving local history or queuing outbound writes. Ambiguous or missing links, and an episode that is
unclear on the server the watch came from, block the entire watch. A Plex, Emby, or Jellyfin
destination is written only when it yields exactly one episode with the same TVDB episode ID in the
verified series; Trakt must return the exact episode and its verified parent TVDB series. A
destination that does not is left out, and the watch itself is kept (see below). Simkl has no read path that proves an exact episode ID, so a
watch resolved from a non-Aired order is never sent to Simkl: the dispatcher records it as
skipped by policy and every other destination still receives it. While Simkl is connected,
choosing a non-Aired order in the dialog shows this warning with a checkbox that must be
ticked before **Use** is enabled, and the server refuses the save without `acknowledgeSimkl: true`
(returning to Aired never needs it). Without a Simkl connection the dialog shows a shorter
note instead, with no checkbox, saying that connecting Simkl later will not send this show's
watches to it. Only the show whose order was changed is affected; all other shows still sync
to Simkl. Existing
history without order provenance and shows whose stored rows use TMDB numbering can require
review. The same exact-ID source check is wired before Plex, Emby, and Jellyfin webhook writes
and before the other ways a watch is detected: the Plex library-change notifications, the
scheduled recently-watched import for Plex, Emby, and Jellyfin, and live-session completion
(`resolveOrderMediaForPolling` in `episodeOrderWatch.js`). Each translates the episode before any
dedupe or playstate lookup, so nothing is stored under the media server's own numbers. If the
episode cannot be translated, that item is skipped with the reason in the log and nothing is
written or sent; the rest of the poll carries on.

Silo always numbers episodes in TVDB's aired order (its episode item is
`episode-tvdb-<series>-<season>-<episode>`), whatever order the show uses in Plekt. A Silo
watched flag, a finished Silo playback, a Silo Manual Watch review and its **Confirm watched** or
**Dismiss** are read at those aired numbers and then go through the same exact-ID check for every
other destination.

A destination that cannot take the change never costs the watch or unwatch: Plekt records it and
updates every other app. What happens to that destination depends on the reason:

| Destination | Result | Shown in Sync Activity |
|---|---|---|
| Does not have the show | Skipped | "No matching episode was found: Emby does not have this show ..." |
| Has the show, but no file for the exact episode | Skipped | "No matching episode was found: Emby has no file for TVDB episode ..." |
| Has the episode, but it cannot be told apart (two episodes share the ID, or a file spans several) | Skipped, nothing is written | "DVD order mapping warning: Emby cannot safely match ... Nothing was changed on Emby" |
| Could not be read | Failed, and can be retried | "... could not be read ... Retry it later" |
| Trakt has no such exact episode | Skipped | "Not sent: ..." |

A skipped app is never written at the aired numbers, which in its own order can be a different
episode; this covers the resume-progress clear that runs before an unwatch as well. When it gets
the show or the file later, [new item sync](webhooks.md) marks the episode there.

**One file, several episodes.** Emby and Jellyfin list a file such as S01E01-E02 as one item with one watched mark.
When Plekt syncs your whole history to servers (Set Plekt as Source of Truth), a played file counts as every episode
in it, so the later episode is not marked again.

A write never changes an episode in the file that Plekt holds the other way. This covers live sync, marking and
unmarking in Plekt, Force Sync, initial sync (Combine and Add Missing) and Full Sync. The write is not sent, and the
preview or the log says which episode disagrees. When Plekt knows nothing about the other episode, the write is sent,
and the file counts as both. Mark both episodes the same (one by one in either order, or the whole season) and the file
is marked. A resume position is not sent to a played file while Plekt holds another of its episodes as watched, because
saving the position would take the played mark off the whole file.

An import of a played file records every episode in it: initial sync, **Import Watched Status** (in Settings and for
one title), the scheduled library history check and Full Sync. An episode already watched is not added again. A further
episode gets the show's IDs, not the first episode's own, takes the file's play date and no title until metadata
supplies one. The scheduled check sends only the first episode on; the others are recorded in Plekt and sent nowhere. An
episode of such a file that Plekt holds as unwatched is not imported: Full Sync and **Import Watched Status** put it in
Manual Watch review, and initial sync counts it as held. A file claiming more than 10 episodes adds only its first, and
the log says so.

Resume positions follow the same rule. A server reports a position under its own numbers, so Plekt
finds the aired episode by its TVDB episode ID before it stores or sends the position, and keeps
that proof with it. A position whose episode is not proven is neither stored nor sent, and the log
says why. Positions stored before 30 December 2026 have no proof, and their numbers can be a
server's own: they stay in the database, but are not sent, not shown in Up Next and cannot be marked
as watched. The next position of that episode is stored with its proof.

For episodes skipped by Simkl because of alternate numbering, expand the show in Sync Activity
and use **Review Simkl updates**. Plekt finds the show on Simkl and matches each skipped watch to
an episode by title and air date. A watch is ready to send only when exactly one Simkl episode
matches and Simkl uses the same aired season and episode number. Other watches are listed but
can't be selected. **Send selected watches** queues the selected watches with their saved dates
through the normal Simkl batch, with its backup, quota and readback checks, and updates their
Sync Activity status. To sync future updates automatically, use aired numbering on the media
server and select **Episode order → Aired → Use Aired** in Plekt.

## Data model

A "show" is derived from `watch_history` rows with `media_type = "episode"`, grouped by
`groupShowRows()` in `dataRepo.js`. Rows are grouped by canonical show title and linked
(union-find) when they share any show-level provider id (`show_imdb_id`/`show_tmdb_id`/`show_tvdb_id`)
so a title-only grouping key can't silently merge two distinct real shows that share an
exact title (a reboot/revival, e.g. Scrubs 2001 vs Scrubs 2026), while episode-level provider ids
stay scoped to individual episodes. A row with no show provider id folds into the cluster matching
its canonical title. A lone row whose ids match no established cluster of the same title is
folded into that cluster, but it never lends the cluster its TVDB id: only rows with no TMDB
id or the cluster's own TMDB id supply the show's TVDB id, so a folded 2001 Scrubs watch
cannot give the 2026 reboot's show row a mixed identity. `getCachedShows()` builds one summary per resulting show - earliest/latest
watch, episode count, inherited artwork (first available poster/logo/backdrop from its
episode rows) - memoized in-process and invalidated on any history change.

The client applies the same rule when merging a show's `state.history` preview rows into
its full episode list (`mergeShowWithLoadedHistory()` in `media-detail-show.js`): a row
whose explicit show provider id contradicts the show's is excluded, while episode-level
provider ids on history rows are preserved.

`queryShowDetail()` reuses a user's deduplicated episode rows and their lookup index
across show visits. It checks SQLite's `total_changes()` for local writes and
`data_version` for commits from other connections before reuse. A new connection or
changed counter forces a fresh read. Reads inside transactions bypass the cache.
Only the selected show's rows are copied for the response. Callers resolving many
shows in one pass can still pass a single `loadTrackedEpisodeRows()` snapshot as
`episodeRows` (see [dashboard.md](dashboard.md)).

A title lookup with no id to disambiguate by (`queryShowDetail({ title })`) can still
resolve more than one real cluster under an exact title match - two distinct shows
sharing a name, or a single mismatched import (an ambiguous Trakt title resolving to the
wrong TMDB/TVDB show for one play) sitting alongside the real, well-established one.
`mostRecentShowFirst()` picks between them by recency, but only after checking size
first: a cluster with far fewer watched episodes than another loses even if it was
touched more recently, so one stray recent row can't outrank dozens of correctly
identified ones. Two comparably-sized clusters resolve by recency.

A show stays groupable once every one of its episodes is marked unwatched:
`getCachedShows()` and `queryShowDetail()` group episode rows regardless of each row's
current watched/unwatched `sync_action` (only genuinely untrustworthy rows - an unscoped
library-scan row with no confirming user/timestamp - are excluded). This lets an open
detail page refresh to the correct 0-watched state after its last episode is unwatched.
`queryShows()` excludes groups with no currently watched episodes from `/tvshows`, which
is a watched-history library; this also keeps metadata-less `0/?` orphan groups from
creating ambiguous title-only detail links.

A show's displayed `tmdb_id` (`getCachedShows()`, `queryShowDetail()`) always trusts the
id already recorded on its own watch_history rows over `getCachedShowProgress()`'s
cached one. The progress cache can hold an id resolved from an earlier ambiguous title
search that was never written back onto any row (see the matching comment in
`rematchShowWatchRecords()`); `cachedShowTmdbId()` only returns a candidate that already
has TMDB metadata cached under it, so without this ordering a wrong-but-cached id could
keep permanently overriding a correct-but-not-yet-cached one.

Episode history and Up Next cards have a stricter URL contract than show summaries:
`show_tmdb_id`, `show_tvdb_id`, and `show_imdb_id` are the only fields eligible for a
series URL. The flat `tmdb_id`/`tvdb_id`/`imdb_id` fields may identify the episode, so a
card with no explicit series identity falls back to a title route instead of guessing.

On the client, `renderShowDetailFromMetadata()` (`media-detail-show.js`) matches the
freshly-fetched provider metadata against the show already cached in `state.showsRaw` by
tmdb_id, tvdb_id, or title slug - trying all three, not just tmdb_id/slug, matters right
after a Fix Match rematch: the show's tmdb_id is briefly cleared and re-backfilled in the
background, and `preferredShowTitle()` can legitimately display a title with no trailing
year while the provider's own name still carries one, breaking a slug-only match. Without
the tvdb_id fallback, a show in that window would render from an empty placeholder (0
watched episodes) instead of the real, already-correct data.

`queryShowDetail()` and `rematchShowWatchRecords()` (Fix Match) both look a show up by a
canonical title key (`canonicalTitleKey(showTitleFrom(title))`), never by an exact
`show_title_lower` string match. The same real show's episode rows can carry different
exact show_title text over time - a media server's own title for a show is rarely
year-suffixed even when Plekt's preferred display title is, and a Fix Match rename
only ever touches rows matching whichever exact text its anchor row happened to have - so
an exact match only ever sees one variant, silently missing the rest of the same show's
episodes (or, worse, resolving a different variant to an unrelated show that happens to
share that exact text). `showTitleFrom()` strips the year from both the query and every
row before comparing, so every episode of the show is found and repaired together
regardless of which exact text it carries.

A show's `tvdb_id`, by contrast, is never trusted straight from a watch_history row.
Plex/Emby/Jellyfin webhooks tag an episode with its own TVDB id (TVDB assigns every
episode a unique id, separate from its series), so a raw row's `tvdb_id` is usually
episode-scoped, not the show's. Feeding an episode id into a TVDB *series* lookup (the
`/tvshow/tvdb/:id` route, `openShowImmersiveModalByTvdbId`) can land on a completely
unrelated show whenever the numbers happen to collide. `cachedShowTvdbId()` in
`dataRepo.js` only accepts a candidate once it has already been resolved as a real
series - cached via `getTvdbSeriesExtended()` from a search result, Fix Match, or an
earlier correct visit to the show - the same trust boundary `cachedShowTmdbId()` applies
to its own weaker candidates. A show whose only tvdb_id candidates are unverified
episode-level ids simply has no `tvdb_id` until one is resolved through a trusted path,
rather than risking a wrong-show redirect.

`queryShows({ search, sort, limit, offset, hideWatched, hideEnded })` filters/sorts/
pages that cache. Sort modes include `title_asc`, `title_desc`, `watched_asc`, recency,
and `next_air_asc` (next airing date, powered by the next-airing cache so no metadata
API is hit during page loads).

Rewatched episodes work the same way as movies: `dedupeHistory` (`dataRepo.js`)
collapses every watch of the same episode into one row with a `playHistory` array
of `{ id, watched_at, source }`. The show detail page shows a "Watch History" list
(date + source app per play) on any episode with more than one recorded watch,
in place of the single watched-date line - see [media-detail.md](media-detail.md)
and [webhooks.md#rewatch-detection](webhooks.md#rewatch-detection).

### Watch progress

`showProgressCache.js` maintains watched-vs-total episode counts per show. Totals come
from TVDB/TMDB details using the record's authoritative TVDB identity when present
(specials/season 0 excluded - `PROGRESS_CACHE_SCHEMA_VERSION` is
bumped when the calculation changes shape so stale entries refetch). Genuine
Plekt-tracked watches count, including scheduled library-history detections that carry
both the configured source user and the server's played timestamp. Unscoped scan rows
remain excluded because they are not sufficient evidence of a user watch. Updates are
queued (`queueShowProgressUpdate`) and flushed after each history change. The flush
recounts the queued shows from stored rows before the change is answered. An episode total
without cached metadata needs a lookup, which can queue for minutes behind an import's.
A change waits at most one second for the lookups it started. Later totals are saved and
move the data version when they arrive, so open pages refresh. Until then the show keeps
the total it had. It has none when it is new, when its TMDB identity changed, or when a new
watch reached the known total: that can be a new season, and a finished show leaves Up Next.
A late total that changes whether the show is finished requests another Up Next sync. With a Plex or Emby
Mirror on, that sync pushes even when the queue itself is the same, so the finished show is hidden there.

On startup `initShowProgressCache` queues a background refresh for shows that are missing
an episode total, carry a stale `schema_version`, or are absent from the cache entirely.

A full rebuild (no cache file, a data wipe, or a restore) and the startup check read
`watch_history` in short pages and pause between shows, so requests are answered
meanwhile. When a show's rows disagree on an id, a rebuild takes it from the newest play.
A show watched, unwatched or rematched while a rebuild runs is calculated again once the
new cache is in place.

Show titles are matched by canonical key rather than by an exact `show_title_lower`
comparison. Queued titles have already passed through `showTitleFrom()`, which strips a
trailing `(year)`, so an exact match would miss rows stored as `Robin Hood (2025)`: the
show would never be cached, would be rediscovered as uncached on the next start, and would
be recalculated on every boot without ever succeeding.

A show whose total cannot be resolved - for example a record holding a provider URI where
the title should be - records `total_checked_at` and is not retried for seven days
(`MISSING_TOTAL_RETRY_MS`), instead of re-spending the same failing lookups on every start.
`GET /api/health/sync` reports how many rows hold such a URI as
`dataQuality.opaqueShowTitleRows`.

### Next airing

`nextAiringCache.js` stores `{ nextAiringDate, status }` per show in
`data/next-airing-cache.json`. `refreshNextAiringCache` (in `index.js`, driven by the
scheduler) refreshes stale entries in small batches (default 40 shows per pass), oldest
first - active shows go stale after 6 hours, ended shows after 7 days. This lets the
grid sort by upcoming episode and show "next airs" chips without any per-row API calls.

## Frontend behavior

Shares the explorer infrastructure with Movies ([movies.md](movies.md)): 240-item
pages, IntersectionObserver infinite scroll, persisted page cache, poster/list view
modes, adjustable poster width, A-Z filter, server-side search, TMDB prefetch.
Ordinary sorts append the next page's cards while keeping existing poster nodes mounted.
The next page is requested within 2400px of the bottom. Posters approaching the
viewport receive high priority while background metadata batches use low request priority.
Next Airing moves mounted cards into their updated order as metadata or another page
arrives, and refreshes the visible next-airing cells without rebuilding the list. TV page
cache entries revalidate after 30 minutes even when watch history is unchanged, since
the server's next-airing cache updates independently.
If the saved first page has an older history version, it remains visible while the
fresh `/api/shows` response loads, then the updated page replaces it.

With Next Airing selected, each show is displayed in its own card. The poster meets the
card's top, left, and bottom edges; the title and watched-episode progress sit to the left
of equally sized airing, last-watched, seasons, and release-year fields. On narrower screens,
the four metadata fields reflow into a two-by-two block. The progress bar and the
“Episodes watched” label/count use the selected navigation text color in both themes.
Each card links to that show's media page and supports keyboard and modified-click navigation.
The Seasons value uses the full regular-season count from show metadata when available.

TV-specific extras:

- **Show artwork** - library cards and the detail-page header use the shared series poster;
  episode cards use their matching season poster when that artwork is cached.
- **Hide watched / hide ended** toggles, persisted in `plembfin:hideWatched:shows` /
  `plembfin:hideEnded:shows`, passed through to `GET /api/shows`.
- **Progress bars** on cards from the show progress cache.
- **Next-airing chips** and the `next_air_asc` sort; that sort keeps the library in its full
  list view so the upcoming dates remain visible, and `scheduleNextAirResort` re-sorts loaded
  rows when fresher airing data arrives.
- **Season/episode folders** - the list view can expand a show into seasons and
  episodes (`renderShowFolder` / `renderSeasonFolder`, expansion state in
  `state.expandedShows` / `state.expandedSeasons`).

## Show rewatch

Show rewatch (TV only; movies are unchanged) resets watched state on the selected media servers
so a whole show, one season, or the episodes from a chosen episode onward can be watched again.
Every Plekt watch row and every tracker play is kept. The controls and dialogs are described in
[media-detail.md](media-detail.md). Server code: `server/src/routes/rewatch.js`,
`server/src/utils/rewatch*.js`, and `public/modules/rewatch-dialog.js`.

**Scopes.** The scope is fixed when the run starts.

- `show`: every released watched episode. Season 0 is included only with **Include specials**.
  Specials are reset on servers and tracked, but never appear in Up Next.
- `season`: every watched episode in one season.
- `from_episode`: the chosen episode and every later watched episode, in later seasons too.
  The dialog never includes specials here. The API would honour `includeSpecials` for this scope
  if a caller sent it.

Later releases stay in the normal Up Next lane. Each show has at most one run at a time.

**Which servers are reset.** Plex, Emby, Jellyfin and Silo connections can be reset, and the Start
dialog preselects the eligible ones. A connection is disabled with a reason when watched/played
sync is off or its sync settings do not accept unwatched state, and a blocked connection is never
recorded as reset. Trakt and Simkl are never sent unwatches.

- **Trakt** is add-only. A rewatch play is added as a new play, and earlier Trakt plays are never
  cleared first.
- **Simkl** stays unchanged. Plekt does not send rewatch plays to Simkl. Logging a rewatch on Simkl
  requires a paid Simkl account, so rewatches are not sent there.

**Start.** Start requires a request ID, so a repeated request returns the same run. It is rejected
while another run is active, and also while a restore is unresolved on a connection that still
exists. The sequence is:

1. The run, its episodes and its targets are written in one transaction.
2. Each selected server is read for the current state of the scope, one read per connection.
3. Each episode's original state is saved before any write. An episode already unplayed is left
   alone. An unknown state blocks writes for that target until a read succeeds.
4. Targets that were watched at that point are set unplayed with position 0. Local resume positions
   for episodes reset on a confirmed server are cleared, but only if they have not changed.

If every selected server is offline at Start, the run is created as pending, with **Retry** and
**Cancel** (Cancel is Stop). Nothing is reset until a server is reachable and confirms the episode.
Starting clears playback positions, and Stop cannot restore them. The Start dialog says so.

**Progress.** The header shows **Rewatching · N of M**, where M is fixed at Start. The status dialog
shows the next episode, per-server state, sync issues with **Retry**, and episodes not in the
library.

Season cards display **All X Watched** when every episode is watched. Repeat plays still appear when they exceed the number of watched episodes.

While a run is active the show poster on this page carries the same **Rewatching** banner in its top-left corner, and the underlined **Rewatching** count appears between the watch totals and the completion percentage. Pending episodes show **Rewatch pending** on their cards. Their season cards show **Rewatching** and display progress through the current rewatch on a separate line. **Mark Rewatched** is in the episode card's three-dot menu.

On the dashboard, every card of a show in rewatch mode shows the same **Rewatching** banner in its
top-left corner. While that card is now playing, the animated Now Playing tab shows instead, and a playing or paused episode appears only in Now Playing until it finishes, then moves to Recently watched. Its Now Playing card carries the **Rewatching** banner on the poster (top-left corner, opposite the Now Playing tab).

- A pending episode missing from the library still counts toward the total and keeps its **Rewatch pending** banner. There is no Skip action.
- A reachable server that does not have the show or episode is skipped for it ("Not on this server,
  skipped"). There is nothing to reset, nothing is sent to it and it does not block a new Start. During an active run, Plekt rechecks missing pending episodes on servers with other open targets. A newly visible watched episode is reset only when its play predates the run and it has no resume position. An
  episode added to that server later is not reset.
- When Plekt cannot say for sure, the target stays **Could not be checked**: the read failed, a
  lookup step failed or matched more than one title, or another episode order is selected for the
  show and the episode was not found under its stored numbers. It stays protected and is read again.

**Resume position.** A rewatch episode played part way saves its position, although Plekt still holds
the episode as watched. The position counts only if it is from after the run started.

- It is sent only to the apps selected for the run, under the ordinary resume sync settings and
  thresholds. Unticked apps are left alone.
- Up Next shows it as the run's resume card. A part-watched pending episode takes the card (the most
  recent first); otherwise the card is the earliest pending episode.
- **Clear** on that card removes the position from Plekt and the selected apps. The episode stays in
  the rewatch and watch history is not changed.
- Watch history and the watched mark are never replaced by a part-watched rewatch play.

When you mark a full show watched, Plekt groups tracker updates and runs Trakt and Simkl batches concurrently. Each tracker still applies its own limits.

The three-dot menu appears over the episode thumbnail on hover or keyboard focus, and stays visible on touch devices. It contains **Rate Episode**, watch state, and watch-date actions. The watch history shows the app icons beside each play. Release dates and watch history stay anchored to the bottom of each card when a synopsis expands. Availability and any personal rating appear to the right of the title.

**Mark Rewatched.** A pending episode can be recorded as watched through the rewatch path
(`POST /api/rewatch/mark-watched`). The date defaults to now. A date before the run started is
refused with a message, and a date with no time counts from midnight, so the start day itself is
refused when the run began later that day. The new play is sent to the other media servers and
queued to Trakt, and earlier plays stay. A Manual Watch Review approval that carries an earlier date
is refused the same way, and the review stays open.

**Stop.** Stop ends the whole run at once and cancels its pending episodes. Episodes already
rewatched keep their new play. Plekt restores watched status only on unfinished episodes that
Plekt itself reset and that were watched before the run, using the original watch date. Originally
unplayed episodes stay untouched. Plekt history and trackers are not changed. Stop removes the
rewatch resume positions from Plekt, and a restored app drops its own. An app where the episode was
already unwatched before the run is sent nothing, so it keeps a rewatch position. Positions cleared
at Start are not recovered.

- A restore that fails or hits an offline server stays protected. It retries automatically every
  five minutes, with no attempt cap, until it succeeds or the run is stopped. **Retry now** in
  Show Detail retries at once. The **Restoring · N left** text stays until every server confirms.
- An episode playing on a server when its restore is due waits until that playback ends.
- **Emby and Jellyfin** restores keep the original watch date.
- **Plex** cannot set a past date. A restored Plex episode shows the restore time as its
  last-viewed date. Plekt treats that as a restore echo, not as a new play.
- **Removing a server** ends every pending reset and restore on it, so nothing more is sent to it
  and it no longer blocks a new rewatch of the show. If it was the last server with open work, the
  run ends as stopped. An unreachable server is not removed and stays protected until it confirms.
  A server added again later is a new connection with no rewatch state.

**Limits.**

- **Duplicate floor.** A genuine play less than ten minutes after the episode's newest watch is
  treated as a duplicate. It stays pending and protected, nothing is recorded or sent, and a later
  qualifying play completes it. Short genuine repeats are lost this way. Event time is used, not
  arrival time.
- **Plex polling.** A Plex watched mark seen only through polling does not complete an episode.
  Real playback is needed (see [webhooks.md](webhooks.md#show-rewatch-inbound-shield-and-completion)).
- **Hidden rewatch cards** come back when the hidden episode is genuinely played; otherwise they
  stay hidden for the run (see [dashboard.md](dashboard.md#up-next)).
- **Wipe Data.** Wiping watch history (alone or with the other ticked boxes) and Wipe All clear the
  rewatch tables locally and send nothing to a server or tracker. With an active run or an unresolved restore, the wipe asks
  for renewed confirmation. See [settings.md](settings.md) (Wipe data).

## Show identity maintenance

The batch TV re-match tool is under **Settings → Tools → Library Rebuilds** (turn on **Show advanced settings**)
(`/settings/tools#library-rebuilds`); the merge action is available from a show page:

- **Merge shows** (`POST /api/merge-shows`, `mergeShows` in `dataRepo.js`,
  dialog in `edit-dialogs.js`) - folds one show title's episode rows into another.
- **Re-match TV shows** (`POST /api/rematch-tv-shows`) - re-resolves shows against
  TMDB/TVDB when the automatic match picked the wrong series.
- **Season and episode numbers in Fix Match** (`public/modules/show-season-source.js`) - a
  TVDB/TMDB choice for one show. A preview states the watched episodes, watch rows and the
  episodes with no match before saving; stored rows keep the media server's numbers and the
  show page, progress and Trakt are translated (see [metadata.md](metadata.md)). A second,
  optional confirmation replaces the show's plays on Trakt.
- **Fix Match on a show page** (`POST /api/rematch-show`) - stamps the selected TVDB
  identity across every episode in one transaction and refreshes remote-derived
  metadata in the background. The picked series name is sent as `new_show_title`
  and, when it differs from the stored name, is written to every episode's
  `show_title` and title alongside the identity. A show's route key is derived from
  its name, so renaming moves it to a new URL and the UI navigates there - this is
  what lifts an "Unknown Show" group onto its real title. Two different shows can share a
  name (Scrubs 2001 and 2026): when the name's episodes form groups with different provider
  ids that also repeat the same season and episode numbers, Fix Match only touches the
  group the clicked episode belongs to (`scopeRematchRowsToAnchorShow`) and reports
  `left_alone_rows`. It refuses to move that group onto the id of its same-named twin
  (use Merge shows for that) and refuses a title-only request that cannot tell them apart.
  Wrong per-episode ids that never repeat an episode number are still repaired in full.
  When only one of two such shows was ever watched, the Initial sync page's Fix match dialog
  offers **Never watched this one**, which removes the other one's watches instead (`neverWatchedScopeForAnchor`: the clicked show's own
  identity cluster only, refused unless a same-named twin repeats its episode numbers; see
  [onboarding.md](onboarding.md)).
- `backfillUnknownShowTitles` (run at boot from `server.js`) fixes episodes stored
  with an "Unknown Show" title once a better title is known.

## Related endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/shows?search=&sort=&limit=&offset=&hideWatched=&hideEnded=` | Paged show summaries |
| `GET /api/show?id=` / `?title=` | One show's full detail (seasons, episodes, watch rows) |
| `GET /api/tmdb-details` / `GET /api/tmdb-season` | Metadata + episode lists for the detail page |
| `POST /api/merge-shows`, `POST /api/rematch-show`, `POST /api/rematch-tv-shows` | Identity fixes |
| `GET /api/watch-dates?id=` / `POST /api/add-watch-date` / `POST /api/delete-watch-date` | List/add/remove individual watch dates for one episode (see [media-detail.md](media-detail.md)) |
| `POST /api/update-watch-dates` | Update selected existing season/show watch rows atomically; never inserts history rows |
| `GET /api/rewatch/show?id=` / `?title=` / provider id | Active or recovering rewatch summary for one show, with connection choices (admin) |
| `POST /api/rewatch/start` | Start a rewatch: `{ show, scope, season?, episode?, requestId, includeSpecials?, targetConnectionIds? }` (admin) |
| `POST /api/rewatch/stop` | Stop the run: `{ runId }` only (admin) |
| `POST /api/rewatch/retry` | Retry failed reset or restore work: `{ runId, targetId? }` (admin) |
| `POST /api/rewatch/mark-watched` | Mark one pending episode watched through the rewatch path: `{ runId, episodeKey, watchedAt? }` (admin) |
