# Dashboard

Up Next checks episode suggestions from Plex, Emby and Jellyfin against the connected libraries.
If the libraries confirm an episode is missing, its card drops out. A future-dated episode
requires a library match even if a media app already suggests it.

The home view (`/`): Now Playing, one mixed Up Next rail, and Watch History with separate
TV-show and movie rows. Part Watched ("continue watching") belongs in Up Next; the recent
history rows contain completed watches only.

Recently Watched refreshes its small history preview on live history events, independently
of provider sync and detail-page modules. Concurrent events coalesce into one active request
with a follow-up when needed; existing rows stay visible until the fresh preview arrives.
Marking episodes watched also explicitly refreshes the acting browser's history preview
after success, alongside Up Next, without depending on a live event reaching that window.
A TV show in an active rewatch run is left out of the TV rail until one of its run episodes is completed or part-watched in that run; its earlier watches stay in history but do not count. A run that cannot progress, because every pending episode is not in the library on any of its servers ("Not in library" on Show Detail), does not hide the show.

The preview (`/api/history?limit=120`, `queryWatchHistoryPreview` in
`server/src/utils/dataRepo.js`) dedupes the whole watch history, not a window of recent
rows, so a long binge of one show or many rewatches of one movie never crowds the other
titles out. Movies send the newest 120 distinct titles. TV sends the newest 120 episodes,
then keeps reading until there are 24 runs (consecutive episodes of one show, the cards the
rail shows in posters-only mode), sending at most 24 episodes for each later run
(`selectTvPreviewRows` in `server/src/utils/historyCacheState.js`). A run's "N eps"
badge is the run's real length: when only part of a long run was sent, its newest entry
carries `run_episode_total`, and expanding it shows the sent episodes. Each card's "actual
watches" count covers the whole history.

At desktop widths, the four sections split the available height evenly and use matching
title bands. The three lower rails show a scrollbar when their content overflows; Up Next
can use the slider space for cards when its content fits. Now Playing has no scrollbar and
its cards use the space below the title, except that featured Up Next cards keep a readable
width and the panel scrolls sideways, with a scrollbar, when the chosen number does not fit.
Below 1024px the side menu is closed behind the menu button. At mobile widths, the dashboard returns to
vertically scrolling sections. The featured Up Next cards at the top stay horizontally
scrollable with a visible scrollbar, a taller near-full-width card, and a larger poster
on phones for easier scanning. The duplicate lower title collapses into a compact
toolbar for queue actions.

On phones, the lower Up Next and Recently Watched rows use 8.5rem-wide posters
in 12.75rem-tall horizontal cards (exact 2:3 so the full poster stays in view).
Recently Watched cards in posters-only mode expand their details to the right,
keeping the poster and row height stable. The Up Next heading has its own posters-only
toggle (kept in this browser, off by default), which folds
the Up Next rail the same way.

## Files

For shows with an alternate TVDB order, Up Next progresses through the verified aired
catalogue and resolves media-server items by exact episode ID. Cards display the selected
order and its label; watch and unwatch requests retain verified aired identity. A missing
next episode is not replaced with a different episode that happens to use the same numbers.

| File | Role |
| --- | --- |
| `public/modules/dashboard.js` | Dashboard rendering (`renderDashboard`, completed-history rows, mixed Up Next cards, compatibility progress-card renderer, dedupe helpers, poster observer) |
| `public/modules/up-next.js` | Cached Up Next loading/rendering and shared media-card presentation |
| `public/modules/media-card.js` | Shared media-card normalization, navigation, poster, metadata, status, and badge contract |
| `public/modules/sync.js` | Now Playing polling + rendering (`loadActiveSessions`, `renderActiveSessions`, `startHistoryPolling`) |
| `server/src/index.js` | `handleNowPlaying`, `handleHistory` (`?limit=` preview), `handlePlaybackProgressList`, `handleUpNext` |
| `public/app.js` | Route `/` -> dashboard view; history preview loading + localStorage cache |

## Sections

### Now Playing

Fully documented in [now-playing.md](now-playing.md): the merge of
`live_tracking_cache` (scheduler polling) and `active_sessions` (webhook `active`
events), polled by the browser every 10 seconds with visibility gating.
The episode label and playback progress use the active appearance accent, matching
Part Watched, while the green Live indicator remains a semantic playback-status color.
On the dashboard, the section keeps a small inset from the page edge, and the no-media
state stays transparent so it follows the surrounding surface in both themes. If a
connected media server cannot refresh its provider feed, the dashboard identifies that
server, keeps the last usable queue visible, and offers a Retry connection action. The
background scheduler retries only the affected provider every two minutes by default;
the normal multi-provider catch-up remains on its longer cadence. An outage is noticed
without waiting for either: when the Now Playing session poll (every five minutes while idle,
or ten seconds while active)
cannot reach a server whose feeds last succeeded, that server's feeds are re-read at once
(at most every two minutes per server). Idle outage detection can therefore take five minutes;
opening/returning to the dashboard can trigger an earlier session check.

The Now Playing panel holds three items by default. Live sessions come
first; the remaining slots (all of them when nothing is playing) feature the Up Next rail's
part watched items, then its other Up Next items, and a featured item is hidden from the rail
so nothing shows twice. A cog beside the heading opens the panel options: **Show part watched
items**, **Show Up Next items** (both on by default), and the number of items (1 to
3). **Sync Up Next to media apps** controls the same queue-sync setting as
Settings, keeping Plex and Emby's Continue Watching and Jellyfin's Next Up aligned
with Plekt. **Up Next order** offers **Recently watched** (default), **Newly aired first**,
**Oldest unwatched first**, **Closest to finishing**, and **Custom**. Closest to finishing
counts released, unwatched episodes in the queued episode's season. Custom order is saved per
account. Drag a card using its reorder controls or move it with the arrow buttons. **Part watched
first** is on by default and can be changed separately. Each option has a short
explanation. The popup stays within the viewport and scrolls when space is limited, without being
clipped by dashboard panels. Every change saves at once, for the whole server.

### Up Next

The dashboard's Up Next section is a single mixed queue of movies and TV episodes.
Cards surface plain-text context labels where applicable (**New episode** when a rewatch
lane splits from newly aired episodes, and **Pinned** for manually added shows), and resume
cards show remaining playback time beside the watched percentage when a duration is known.
Every dashboard card of a show in rewatch mode (Up Next, Recently Watched and the TV Shows rail)
shows a static **Rewatching** banner in its top-left corner. While that card is now playing, the
Now Playing corner tab (animated, as in the Now Playing panel) shows instead of the rewatch banner. The banner says only "Rewatching" (no progress count). On a collapsed run card with this banner, the "N eps" tab moves to the top-right corner of the poster. The server marks such episode rows with `rewatch_active`.
A show that is fully watched in Plekt still gets its rewatch card while a run is active (the completed-show filter does not apply to a show in a run), and leaves Up Next again when the run ends.
The Now Playing card of a show in rewatch mode also shows a static **Rewatching** banner, in the top-left corner of its poster (opposite the Now Playing tab); the server marks those sessions with `rewatch_active` too.
The Up Next header sync button also displays the latest auto or manual sync outcome (status dot,
relative timestamp, and per-app details in its tooltip). The tooltip lists up to 20 skipped or
failed episode refreshes and their reasons from that push. The authenticated Up Next API retains
up to 100 results per provider for the latest push; a successful push can still skip individual
episodes to protect resume positions or because provider eligibility checks did not pass.

Dropped titles are excluded from the queue and its provider push payloads. A completed live
play dated after the drop restores the title; played flags, imports, history backfills and
tracker pulls do not. Show and movie pages have a Drop / Un-drop action; Up Next cards have a
Drop / Un-drop action inside their three-dot menu. Drop keeps watched dates, play counts and
resume progress. Existing Remove behavior and its dismissals are unchanged.

History and Movies/TV Shows have a **Dropped only** control. It lists dropped titles, including
those without watch history, and respects the page's title search and media-type selection.
On the TV Shows page, Dropped-only cards show **Un-drop** in their menus; while one title is
being restored, the other Un-drop actions stay disabled until it finishes.
Stats shows a separate **Dropped** count for current titles, labelled all time regardless of
the selected watch-activity period. Un-drop restores queue eligibility, but does not force a
provider rail entry back into view; normal playback/provider refresh handles that.

The admin-only `GET /api/dropped-titles` lists saved titles. `POST /api/dropped-titles` accepts
`{item, dropped: true|false}`. Local state persists before provider rail operations; failures
are reported without reversing the drop. Plex and Emby have separate hide operations. Jellyfin
has no independent hide operation that preserves resume progress, so an existing Jellyfin
entry can remain visible even while Plekt and its future push payloads exclude the title.

On a fresh page load or dashboard re-entry after the current snapshot expires, saved
history and Up Next cards stay hidden while fresh server data loads. The server also
refreshes playback and queue state in the background, so updates do not depend on the
dashboard being open.
Each show appears once across Now Playing and Up Next, including during a rewatch. Playing or paused shows take priority, followed by part-watched episodes and then queued rewatches.
A playing or paused episode appears only in Now Playing until it finishes, then moves to Recently
watched and its next episode becomes the Up Next card: while it is live, its card (same show, season
and episode, or the same movie title) is hidden from the Up Next rail and Recently watched
(client-side, `withoutLiveNowItems()` in `public/modules/up-next-shared.js`). Each show has at most one card:
a part-watched episode with a known position wins over that show's next-up card, and of several
part-watched episodes the most recently updated is kept (`collapseUncertainEpisodeQueues()`).
`GET /api/up-next` combines actionable canonical resume progress with released `next_up`
episodes from provider observations and a local cache-backed fallback. For TV shows, the media
detail page's episode watch state is the source of truth: the first released episode not marked
watched there is the only eligible next episode. Provider Resume/Next Up data may contribute
native item IDs, artwork, and progress, but cannot jump past that episode. Two shows count as
the same show only when no TMDB or TVDB show id disagrees, so a same-title reboot (Scrubs 2001
and 2026) keeps its own next-up card and cannot hold back or replace the other show's; the
one-card-per-show collapse of provider next-up rows splits on the same rule. A local fallback
episode is included only when an active provider observation confirms that exact show and
season/episode coordinate exists in a connected media-server library; local history and metadata
alone do not create an Up Next card. Resume cards always come first and are ordered newest-first
by the parsed authoritative progress-update time, so the last part-watched item stays at the front
even when a timestamp is stored as date text. Next-up cards then prioritize the show whose episode
was watched most recently (or newest episode air date first when **Newly aired first** is
chosen), with show/season/episode order as the deterministic tie-breaker. A matching
resume and next-up observation becomes one resume card. An episode listed in a provider's
Continue Watching or Resume rail with no playback position (Plex lists the next episode there
with no offset) is a `next_up` card, not a 0% resume; any real position keeps it a resume. The builder is bounded to the most
recently active shows and a small number of candidate seasons, and reads TMDB/TVDB metadata
only from SQLite. Missing or stale metadata is queued by library-added/provider-feed discovery
and refreshed by the single background warm-up worker, so a dashboard render cannot create an
outbound provider burst. Canonical local resume cards remain usable without a provider
connection.

Series identity is filled in from the local library before the projection is returned
(`showIdentityIndex` / `withLocalShowIdentity` in `upNextService.js`). Provider Next Up feeds
regularly omit series-level provider ids, leaving an episode carrying only its own - and an
episode's TMDB id is not its show's, so a series route built from one resolves to nothing and
pays a full cold lookup before falling back. An id the provider did supply is never
overwritten, and a title held by more than one show with differing ids is left empty rather
than guessed, because inheriting the wrong series id would link to a different show. Episode
ids are preserved unchanged. The result is that Up Next and Watch History link the same
episode to the same route.

Two provider-raw values are rejected before the projection is returned, because both reach
the browser as a visible failure:

- **A series id equal to the episode's own id.** A series id can never equal one of its own
  episodes', so a series field holding the episode id is an observation stored raw rather than
  resolved. It is discarded and the local identity fills the gap; with no local match the item
  falls back to a title route, which beats a route that resolves to nothing.
- **Artwork that only resolves against the media server**, such as a bare Plex
  `/library/metadata/.../thumb/...` path. The browser requests it from Plekt's own origin,
  where it hits the SPA fallback and renders no image. Dropping it hands the card back to the
  normal poster resolution (`/api/poster`, then cached artwork). Cached `/media/...`, `/api/...`
  and absolute `http(s)` URLs are kept as they are.

The browser reads the shared server snapshot on every dashboard entry and never skips the
request. On a page reload it first paints the last cards the server confirmed for that signed-in
user and that dashboard (`plekt:upNextSnapshot:v1:<user>:<activeUser>` in localStorage, up to
30 cards, 14 day expiry), marked as checking; without a valid saved snapshot it shows loading
tiles until the first reply, including before the deferred request starts. The server reply then replaces them, and cards it no
longer holds slide out (decision 65). Animated placeholder tiles show only when nothing is saved. Refreshing an existing
rail keeps its cards in place, removes per-card checking labels, and animates the refresh icon
with a single “Refreshing…” label beside it. Clear progress and Remove
from Up Next invalidate and rebuild that snapshot before returning success, so another device
can read the completed result without doing the rebuild itself. Provider feed refreshes remain
separate. The server keeps the completed mixed snapshot
in `data/up-next-cache.json`, so a restart can serve warm data immediately. Dashboard loads
request `/api/up-next?revalidate=1`: a stale snapshot is returned while one background
rebuild runs for provider-only staleness; changed canonical watch/progress state waits for a
current projection. A changed projection advances the `up_next` cache generation. The
`/api/live-updates` stream announces that generation with `up-next-version`; history-version
events also refresh Up Next after watched/progress changes. Visible windows in the same browser
share one stream and forward its events through BroadcastChannel, so queue removals update all
open dashboards. Queue-version changes refresh even when paired with history changes.
When the page becomes visible, regains
focus, returns from the back/forward cache, or comes back online, the active history-derived view
revalidates even if its shared version did not change; the dashboard also refreshes Up Next.
Existing cards remain painted while a refresh is in flight, then the refreshed snapshot is
reconciled into the rail.
Background revalidation is limited to once per ten minutes per process. Retained local logs
measured 27 completed rebuilds over 29.95 hours (0.90/hour, 26.24-minute median interval),
so the measured 1.99-second projection cost is infrequent background work rather than a
per-load wait.

When the projection or one of its queue inputs changes, the server also queues a coalesced
automatic provider push. This covers canonical watch/resume changes, provider-feed changes,
and server-side dismissal/restore, and runs through the worker even when the dashboard is
closed. Queue additions, removals, and reorderings are included in the same trigger path, so
provider delivery follows the latest queue content and order. It sends the latest mixed queue up
to the 100-item API bound; the visible dashboard
still renders its smaller card window. The existing header action remains available for an
explicit immediate push, while the scheduled provider-feed catch-up remains the 15-minute
backstop. An add or remove from a media detail page is treated as interactive intent: its
provider push uses a priority worker lane ahead of queued background syncs, while any provider
request already in flight is allowed to finish safely. The projection generation is checked before
serving a warm cache, so the newly selected show is not hidden behind an older rebuild.

Building the projection is synchronous work on the shared event loop, so its cost is a
whole-process cost: while it runs, nothing else is served and no timer fires. That includes
the "background" rebuild, which is background only in the sense that the request does not
wait for its result. Resolving a candidate's playstate therefore normalizes the `playstate`
table once per projection into an alias index (`canonicalStateIndexSteps` in `upNextService.js`)
rather than re-deriving an identity for every row on every lookup. Keep it that way: the
per-row form ran tens of thousands of times per build, which on a library of a few thousand
rows blocked the process for around a minute per rebuild - long enough to stall every HTTP
request and to expire the 60-second scheduler lease, so the symptom presented as the whole
app freezing rather than as a slow rail. The table itself is read in short pages
(`playstateSnapshot.js`), with rows changed meanwhile read again at the end, and the workers
that resolve shows share one pause (`createLoopPause`) and resume in separate event loop turns.

For the same reason the local-fallback pass reads the episode table once for the whole pass.
`queryShowDetail` reads and dedupes every tracked episode row before narrowing to the show
it was asked about, which is correct for a detail page resolving one show but repeats a
full-table read and dedupe per show when Up Next resolves up to 24 of them. It accepts an
`episodeRows` snapshot for that case, produced once by `loadTrackedEpisodeRows`
(`dataRepo.js`); `groupShowRows` copies every row it keeps, so the shared snapshot is never
mutated by the calls consuming it. Any new caller that resolves many shows in one pass
should hand the same snapshot to each call rather than letting each one re-read.

The dashboard displays one card per show. The server queue can retain two candidates during a rewatch from an older season
(`server/src/utils/upNextRewatch.js`): when a show's most recent watched play is behind its
furthest watched episode, and the episode right after that play is released and unwatched, that
episode gets a rewatch card (`up_next_lane: "rewatch"`) beside the show's ordinary next episode
after the furthest one (`up_next_lane: "new"`, only once a media library has it). An episode
already watched never becomes a rewatch card, because Remove marks its episode unwatched
everywhere. A part-watched new episode is the "new" card itself, so the episode after it does not
appear beside it. The native rail refresh skips the "new" card: the apps' rails hold one episode
per show and follow the rewatch. Remove on a show with two cards asks whether to hide that card's
season (`dismissal_scope: "season"`, stored with season aliases only) or the whole show; the
dismissed dialog lists a hidden season as its own entry.

In normal episode order, Plekt looks for unwatched episodes in the season you started. When you
finish that season, earlier unwatched episodes take priority over the next season's premiere.
If you finish a newer season's premiere yourself, episode 2 becomes the next suggestion when
it is available. A part-watched premiere can still appear as a resume card.

**Active show rewatch.** While a show rewatch runs ([tv-shows.md](tv-shows.md#show-rewatch)), the
run owns that show's rewatch lane (`server/src/utils/upNextActiveRewatch.js`):

- The episode the run expects next (the earliest pending, released and available episode in
  season and episode order, excluding Season 0) appears as a rewatch card (no text cue; the banner marks it)
  (`up_next_lane: "rewatch"`, with `rewatch_run_id`), even though Plekt holds it as watched. The
  show has one card, the rewatch card: a newer unwatched episode gets no **New episode** card
  while the run is active. It is held out of Up Next and returns as an ordinary card when the run
  ends (Stop or completion). Nothing is cleared; it stays unwatched and tracked (Decision 35).
- A pending episode played part way takes that card as a resume card with its progress (the most
  recent first). **Clear** on it removes only the saved position, from Plekt and the run's apps;
  the episode stays in the rewatch and history is kept
  ([tv-shows.md](tv-shows.md#show-rewatch)).
- The automatic rewatch position for that show is off for the whole run, including after its
  rewatch card is hidden.
- After Stop or completion the automatic card returns only after a genuine playback whose event
  time is after the run's end. Restore echoes (a restored target inside its echo window, or a
  restore not yet confirmed) and app played flags (`played_flag` marker) do not count. Rows written
  before the marker existed have no marker and are treated as before.
- **Remove** on a rewatch card hides only that run's rewatch card (dismissal scope `rewatch`,
  keyed by run ID). It does not unwatch the episode, clear progress or change any media app. The
  held **New episode** card stays out of Up Next until the run ends. Genuine playback of the hidden episode (not a played flag,
  a manual mark or a restore echo) brings that card back; the run's other rewatch cards stay hidden
  until then.
- Native rails: while the rewatch runs, the rewatch card drives the show's app rail. The
  **New episode** card is not shown, so no app rail receives it until the run ends. How soon an app shows the rewatch episode depends on the provider; no timing is promised.

Up Next cards show icon-only App Used / Apps Used badges with app-name tooltips (`Plekt` for local-only items or `None` when no sources exist); resume cards also show progress, Mark watched, and Clear
progress when a positive playback position exists. For those cards, Mark watched offers **When part
watched** and Clear progress offers **Mark watched at that time instead**, both showing the date and
time of that playback. The three-dot menu on all Up Next cards
provides Mark watched, Rate, watchlist actions, Clear progress (only for resume items with
real progress), and Remove from up next (to dismiss the card from the queue and clear progress
across connected servers). For an alternate episode order, clear/remove first verifies the
native media-server episode and its aired identity; an unresolved mapping returns a specific
conflict message without changing watched state. Removing an episode dismisses its whole show from the rail, while
clearing an episode deletes its
positive progress and marks it unwatched, so a refresh moves it below remaining resumes as a
zero-progress next-up card. Clearing a movie removes it from the queue. Mark watched commits
locally first, deletes the resume row, adds completed history, and then dispatches to connected
providers. Season and show marking uses each episode's release date as a floor when a shared
watch date would otherwise be before that episode aired. Future episodes are excluded initially;
the watch-date prompt offers an explicit **Include unreleased episodes** choice for episodes
watched through an early online release. A failed or partial provider feed keeps the last good observations and displays a
compact source-status message; future episodes remain in the Upcoming view.

The Up Next header action is an authoritative push from Plekt to Plex, Emby, and Jellyfin. It
sends the current server-side Plekt snapshot (up to the API's 100-item bound) and works entirely
through each provider's own native rail. The target mapping is Plex Continue Watching, Emby
Continue Watching (the Resume API), and Jellyfin Next Up. For each ready episode, Plekt
verifies that the target is unwatched, released, and follows a fully watched earlier run, then
refreshes the provider's native calculated rail from the immediately preceding watched episode.
Plex and Emby receive their native watched mark; Jellyfin receives only a merged `LastPlayedDate`
update, preserving its play count, watched flag, and resume position. Genuine part-watches are
never overwritten, and an item that is already part-watched is already on its provider's rail by
that position alone. For Plex and Emby the refresh first reads that account's Continue Watching
feed and skips the unwatch/watch toggle when the target is already listed, so the predecessor's
last-watched time is not reset on every sync. If the feed cannot be read, Plekt skips the refresh.
An enabled Mirror can still reorder a listed episode after a successful read.

Plekt also checks for earlier unwatched episodes before refreshing a season premiere on a media
app. The sync details explain when an earlier gap blocks the app's rail. Plekt checks the
target and preceding episode across the returned library copies. Conflicting
episode IDs, watched-state differences or genuine playback progress can block the refresh.
Use Full Sync to review watched-state differences. When a library lookup is deferred or fails,
a previous missing result still applies until the library changes or a fresh lookup finds a copy.
When TMDB and TVDB agree on the series and season data identifies the episode, Plekt can correct
a conflicting series IMDb ID and use the episode's TVDB ID on the card without editing history.

Automatic pushes read the shared server snapshot, waiting for its deduplicated rebuild when
history or queue state changes, instead of building a separate projection. Within each build,
the watched and unwatched passes share row-state results, and both local queue passes share
show-detail reads from the same episode snapshot.

After any write (rail refresh, Mirror reorder/hide, resume write, or legacy seed cleanup), Plekt
re-reads the provider's strict native feed (`upNextRailVerify.js`, without section-scan or
`IsResumable` fallbacks) and verifies membership, hides, duplicate copies, and relative display
order independently. Both `POST /api/up-next/sync` and the read-only `GET /api/up-next/report`
endpoint (which compares Plekt against Plex, Emby, Jellyfin, and Silo with zero writes) build a
reconciled report (`upNextRailReport.js`) that separates **episode membership** from **display
order**, records expected vs observed values, affected native copies, action, and reason, and
assigns every check one of eight outcomes:

| Outcome | Meaning |
| --- | --- |
| **Matched** | Fresh evidence confirms the expected result without a change (including duplicate copies on the rail and intentional exclusions already absent on a server). |
| **Corrected** | Fresh post-write readback confirms the rail refresh, Mirror hide, Mirror reorder, or resume update. |
| **Protected** | Genuine playback progress on the item, target copy, or predecessor was left untouched. |
| **Unavailable** | The selected library cleanly lacks the episode (a failed fetch never implies unavailable). |
| **Unsupported** | A confirmed provider limitation prevents the change (such as no watched predecessor for `S01E01`, an earlier unwatched mid-season episode, a new-season boundary whose prior finale is missing or unwatched on that server, a rewatch `New episode` card beside an active rewatch, Mirror turned off for display order/hides, Jellyfin independent hides, or Silo's self-calculated rail). |
| **Conflict** | Identity or playback evidence disagrees (conflicting copy IDs/numbering, a watched copy, another episode shown on the native rail past a gap, or later seasons watched in Plekt beyond that server's library). |
| **Failed** | A write failed or fresh readback contradicted the intended membership, hide, or Mirror order. |
| **Unverified** | Reliable evidence is missing, truncated, stale, or superseded (failed feed/lookup fetches stay `Unverified`, never `Unavailable`). |

An order-only difference (for example when Mirror is off or Silo sorts its own rail) leaves
membership outcomes intact and is reported separately in the order section and sync tooltip.

The default push forwards known positive resume checkpoints and leaves app-only items in place.
Turn on **Mirror** for the main server of each app under **Settings → Media servers** to preview the
visible ready episodes it would reorder and any Plex or Emby items it would hide. It changes nothing
until that preview is accepted. Mirror restamps
eligible visible episodes when their order changes. The app keeps its own ordering of genuine
resume items. Plex and Emby can hide previously observed items that Plekt dismissed, dropped,
finished or superseded. The first 30 minutes are protected. Playing a hidden item can bring it
back. Jellyfin Mirror is order only. The sync control lists the latest hide outcomes.
Jellyfin Continue Watching is read only to protect genuine part-watched progress; it is not the
Jellyfin queue being reconciled. It never adds a card, but when it lists an episode that already
has a resume card it gives that card its Jellyfin item (used for clearing/removing on the server and media-detail app links). Clear progress and Remove from Up Next can also remove items from supported app rails. Resume cards provide a larger touch target for **Clear** while keeping the progress row compact.

Use **Up Next options** on a show's page or card menu to select **Latest released**, **Pin to top**
or **Push to bottom**. Placement applies within the part-watched group when that group is enabled.
Latest released reaches a media app rail when the existing watched-predecessor checks pass.

A provider with no successful Up Next feed read in the same push receives neither rail nor
resume writes. An automatic push that reached every other provider can settle while that
provider is unreachable, so
the push does not repeat while the provider stays down; the first feed read that succeeds again
queues a push, which refreshes the recovered provider's whole rail.

Plekt no longer maintains a managed `Plembfin Up Next` playlist on any provider; see
`docs/decisions.md` entry 28. An installation upgraded from a build that created one keeps that
playlist until it is deleted by hand in Plex, Emby, or Jellyfin.

Beside the heading, the sync icon pushes the queue to Plex, Emby, and Jellyfin. The status text
beside it (for example "Synced 3m ago") opens the Up Next sync dialog: a short summary of the last
run and, when an app could not be reached, what to check. Then one section per cause of the items
that need attention, each with the fix in one sentence and the affected shows as posters (posters
come from the Up Next items on the page, and clicking one opens the show). Items that are already
fine (watched, in Continue Watching, partly watched, or not released yet) are counted in one line.
Custom order problems and recent Mirror hides appear when there are any. Hovering the status text
shows the same details as a tooltip.

Beside it, a count button opens the dismissed-items dialog. Dismissals are stored server-side in
`up_next_dismissals` and applied inside the projection, so the queue is the same on every device
and for every consumer, including the API and anything scheduled. They were browser-local until
`docs/decisions.md` entry 23; a browser holding pre-migration dismissals posts them once on first
load and then clears its stored copy. An episode dismissal keeps show identity as well as the
item's aliases and show/season/episode coordinate, so removing one episode keeps the whole show
out of the rail across re-matches and provider id changes. A dismissed show returns when one of
its episodes has a newer real playback position. Adding one back clears the dismissal and then
runs the authoritative push, so every connected server mirrors the restored queue. Without a
provider ID the title identifies a dismissal, a manual addition or a dropped title, and titles in
any script stay apart ([decision 98](decisions.md)).

The local fallback can queue the detail page's first unwatched released episode even when no
provider feed mentions it. Watch history only records a native provider item id once something
has been played, so a next unwatched episode never carries one; the projection resolves it against
the configured Plex, Emby, and Jellyfin libraries with the same lookup the push uses
(`upNextLibraryLookup.js`). Found and missing answers are saved in SQLite and reused after a
restart. Hits become due for a recheck after six hours and misses after two hours; the last
answer stays in use while a background top-up rechecks it. Saved answers are retained for
30 days. For a show whose known episodes are all watched, the projection reads the
show's full episode list from each library to find an episode the metadata does not know yet; that
list is kept for thirty minutes. A lookup that
fails (the server is unreachable or returns an error) is not cached as a miss; instead that provider's
lookups stand down for one minute, so an outage costs one failed request per minute rather than one
per show on every rebuild, and cached answers keep being used meanwhile. Each build that uses the
real library lookups writes one `Up Next build [reason]:` line to the diagnostic log with its duration and
how many library lookups and series inventories were live, cached, or skipped for the per-build
budget of 32 live lookups; a build with no live lookups means both caches are full. The bracketed
reason names who asked (`dashboard`, `auto-sync before push`, `auto-sync after push`, `mutation <route>`)
and why the saved snapshot was not current, including the history generation and the write that moved
it. A `started` line precedes each build, and a request that arrives while a build runs logs `joined`
(same generation, shares that build) or `chained` (the generation moved, so one follow-up build runs),
so two builds near one queue change can be told apart as a provider or webhook echo or a real extra build.
A stored build that differs from the previous one writes `Up Next projection changed:` with the cards
added, removed or reordered and the fields rewritten. The build stamps itself with the shared history
generation read fresh, because the in-process copy lags the database by up to 500 ms and a write just
before a build would otherwise make the new snapshot look out of date. An automatic push whose own provider
echoes moved the generation is remembered once the queue rebuilt afterwards matches the queue pushed, so
the follow-up run reports unchanged instead of pushing the same queue again. The lookups a
build skips for that budget are then asked in the background, 32 at a time with a two-second pause
between batches, so the next rebuild finds them cached; one top-up runs at a time and writes one
`Up Next lookup top-up:` line when it finishes. An episode
that no configured library contains is still not queued. A show manually added to Up Next is also
eligible before its first watch, but a show whose current records are all explicit unwatch actions
is excluded, so a deliberate clear cannot be resurrected by a stale Continue Watching or Next Up
row. A fully completed show is removed from the rail as well, including stale provider Next Up
observations; a later released episode can make the manually retained show eligible again. An
episode-level unwatch remains an authoritative unwatched state for selecting the next episode and
cannot be skipped by a stale provider card.

Episode cards build series routes only from explicit `show_*` identities. An episode-level
`tmdb_id`, `tvdb_id`, or `imdb_id` is never substituted into a `/tvshow/<provider>/<id>`
route; if the series identity is unavailable, the card uses the title route and keeps the
episode coordinates. Dashboard history cards render from the local payload and cached artwork;
they do not prefetch TMDB or resolve missing posters during the dashboard render (a missing
poster remains a placeholder). A scheduler warm-up pass scans active Part Watched rows as
well as completed history and retries missing-artwork metadata, so a temporary provider
failure is repaired without requiring a dashboard visit. Visible detail requests remain
isolated and immediate when a user opens a media page.

### Recent history

`GET /api/history` (preview limit 120) rendered as either **cards** or **posters**
(toggle persisted in `plembfin:dashboardHistoryView`), filtered all/movies/shows, fit
to two rows of whatever the viewport holds (`getRowFitLimit`,
`updateDashboardSplitState` re-fits on resize). Same-day duplicate rows are collapsed
(`dedupeMediaRecords`) so webhook echoes don't crowd the rail. The rendered payload is
cached in localStorage (`plembfin:dashboardHistory:v1`, 14 day TTL, revalidated on every load) for instant paint on
reload; the `X-Now-Playing-Refresh` header from the now-playing poll signals when to
re-fetch.

History rows whose date is only the day they were imported (an import stamped on the day it was written) are left out of the dashboard history preview, so they never read as "Last Played" today; see [onboarding.md](onboarding.md) for the unknown watch date option.

**Import-date card.** When ten or more rows from one import source (Silo, Simkl, Trakt and so on) are all dated the day they were written, a card above the dashboard says so ("27 watches from Silo are dated 17 Dec 2026, the day they were imported") and offers **Use release dates**, **Use nearby episode dates** (when the burst has episodes) or **Not now** (remembered in this browser). The server (`server/src/utils/importDateBursts.js`, `GET /api/dashboard/import-date-bursts`, `POST .../redate`) takes a verified backup (`pre-bulk-redate`), then re-dates exactly that burst's rows through `updateWatchDates`: movies and episodes with no neighbour use the cached release or air date, and an episode with a dated neighbour borrows the nearest earlier (then later) watched episode's date. Rows the rule has no date for are left as they are and counted in the result line. Only Plekt's stored dates change: nothing is sent to media apps or trackers, so run the Initial sync or a Force Sync to carry the corrected dates out.

Each card shows poster, icon-only platform badge (with an app-name tooltip across Now Playing, Up Next, and Recently Watched dashboard cards), sync-status pill, and links into the media detail page ([media-detail.md](media-detail.md)). On episode cards the Season/Ep line sits directly under the episode name, and "Last Played" sits directly above the app used. Up next cards show no availability line and use the same icon-only App Used / Apps Used footer; a resume card's progress bar sits above its App Used footer.
Recently Watched poster menus can edit the watch date or fix a match from the dashboard, using the same poster-menu actions as the library pages.
When season artwork is cached, episode cards use the poster for their own season. The TV Shows
library and the show detail header continue to use the shared series poster.
The Explorer's cards (Movies and TV Shows pages, built by the same renderer) keep "Watched
Twice" / "Watched N Times" under "Last Played" (`actualWatchLabel` in `dashboard.js`, driven by
`watch_count`, falling back to `playHistory.length`, as on the movie detail page's rewatch
history) and keep Season/Ep in the meta block.

Episode cards always prefer the episode *name* stored on the watch record
(backfilled to a real name at ingest when a media server only reported a coordinate). When a
dashboard history row has only a coordinate, its existing metadata enrichment path runs once in
the background and updates the visible episode label without repainting the card. A row that has
been explicitly verified as title-less displays "No title provided" rather than a misleading
episode number.
Installations that recorded watches before that ingest behaviour can run
Settings → Tools → **Check my library** and use **Missing episode names** to scan the full
library, filling names from stored/cached metadata and provider seasons. The repair tracks
resolved, retryable, and verified-no-title rows separately, so a confirmed absence is not shown
again as an actionable missing-name row.

### Watch History and legacy progress compatibility

`GET /api/playback-progress` lists positive resume records from the
`playback_progress` table for compatibility with older embeds and non-dashboard tooling.
The dashboard uses the unified `/api/up-next` response for resume cards and does not make a
separate request for them or prepend resume rows to recent history. Completed TV/movie
rows are limited to canonical watched records. There is no separate Part Watched row.

On a part watched (resume) card in the Now Playing panel or the Up Next rail, the Plex, Emby,
Jellyfin and Silo badges under **App Used** are buttons that open the title on that server
(`modules/dashboard-app-badges.js`). An episode opens its show. When several servers of one app
have the title, a picker asks which one. On Android and iOS with the app link enabled, a tap
offers the app or the browser. Next-up, history and library cards, live session cards, other
sources and the demo keep plain badges.

The displayed percentage on a resume card is derived from the saved playback position and
duration when both are available, so an incomplete percentage field from a webhook cannot
show `0%` for an item with real resume progress. SSE history/up-next events fetch the
authoritative snapshots in the background; the dashboard reconciles the visible rows and
rail without a full page reload or dashboard-wide rerender.

The mixed Up Next rail uses stable canonical IDs and reconciles cards without a flash; a
resume-to-next-up transition is refreshed from the server.

Removing an item from Up Next animates the dismissed tile out of the rail before the
fresh snapshot replaces it: the exit runs in place (`dashboard-card-exit`), and an
overlapping refresh waits for the animation to finish before repainting, so the tile is
never yanked away mid-fade. Items that become watched somewhere else (e.g. completed on
a connected media server or marked watched from a detail page) leave Up Next the same way:
the server projection is authoritative and drops them, and the `/api/live-updates`
`up-next-version`/history events pull the updated snapshot in. When a title is dropped from
Up Next, the removed card dissolves and the remaining cards slide smoothly into its space.
The rail never paints the
same episode twice: the merge unifies the same next-up episode even when it is keyed
under two identity sources (a native server series id, e.g. `series:jellyfin:…`, versus
the verified external show id), reuniting them into one card when the show, season/episode,
episode title, and resolved airing year all agree - while a re-release/reboot that shares a
title and coordinate but aired a different year (or is a different episode) stays its own card.

### Version badge / update check

The sidebar version badge is populated from `/api/changelog` on dashboard load; see
[Changelog and update check](development.md#changelog-and-update-check) in development.md.

### Background sync indicator

A sync line sits above the version badge on every page. It reads "Sync - Idle" when
nothing is being dispatched, "Sync - Hold" while the first setup transfer (Initial sync)
is still incomplete, and "Sync - N of M" while Plekt is actively pushing
watch-state changes out to Plex/Emby/Jellyfin/Trakt - the scheduler's pending-dispatch
queue working through a backlog, a bulk duplicate-watch cleanup, a manual
watch/unwatch, anything. While Hold is shown, scheduled sync does not start; clicking
the line opens Initial sync (`/initial-sync`) instead of Sync Activity. The indicator is
driven by the `sync-progress` events on the
`GET /api/live-updates` SSE stream (`onSyncProgress` in `live-updates.js`, rendered by
`renderSyncProgress` in `app.js`); see the "Manual dispatch queue" part of
[scheduled-sync.md](scheduled-sync.md#what-it-does-each-run) for where the underlying
`{ total, completed }` snapshot comes from.

Active dispatch bursts publish a heartbeat every 15 seconds. An incomplete snapshot
whose heartbeat is more than 90 seconds old is treated as orphaned and reset to Idle;
every live-update connection receives the current value, including an explicit zero,
so a browser cannot retain stale progress after a server restart.

Clicking the line opens the Sync Activity page at `/sync-activity` (or Initial sync while
on Hold).

### Sync Activity page

`/sync-activity` uses a single unified page instead of separate view tabs: header bar (plain status indicator, search box, **Retry all failed** when retryable failures exist, and **Refresh**), active sync progress banner (hidden when idle), **Background checks** strip (hidden when clear), **Needs attention** cards (hidden when clear), and the **Recent activity** feed with pagination. Statuses, target results, badges and counts use the same small coloured dot and muted text as Settings, with no pills.

All user-facing cards, target chips, and summaries use plain-English phrasing translated from technical status codes and provider errors. **Needs attention** groups related failures by connection and root cause (`HTTP 401/403` sign-in errors, connection timeouts/unreachable servers, Trakt show-match gaps, DVD episode-order warnings, paused restores, and unconfirmed tracker copies). Single-item **Retry** and **Dismiss** controls act in one click with inline feedback; confirmation prompts remain only for bulk actions (**Retry all**, **Dismiss all**, **Clear extra copies**, **Cancel selected**, and skipping a paused restore).

Exact already-synced unsent Simkl duplicate intents (`attempts = 0` matching a `settled` peer on the same `(connection_id, account_id, fingerprint, media_key, watched_at, action)`) are cleared automatically during tracker maintenance. Remaining automatic rechecks and queued updates sit together in the **Background checks** strip at the top so the issue list stays focused on items that need action.

**Recent activity** shows one newest-first row per movie or show (`GET /api/sync-activity?work=1`), using a clean two-zone row layout (title, media type, timestamp, source-to-target results, and optional summary on the left; quick inline **Retry**, status indicator, update count, and chevron on the right). Expanding a group opens an action header (**Open show/movie** and **Download log**), pins any current failures above clean updates, and shows an **Earlier activity** toggle only when older attempts exist beyond the current results; raw error details and payloads live behind **Technical details** disclosures. The page refreshes every 15 seconds while visible and not paused, and includes a **Failed only** toggle beside the feed summary.

Pending items show **Waiting to retry** / **Syncing…** rather than error badges, and items missing from a connected library show **Not in library** (skipped) without inflating error counts or entering **Retry all failed**. Unresolved cross-platform matches appear under **Check title matches** with **Fix match** and one-click **Dismiss**. Each title is listed once with every server that missed it. The count is the true total; the list shows up to 50 titles, newest watch first, and its label says so when there are more. **Dismiss** hides the warning for every current watch of that exact title on every server, without changing watches or sending anything; a later watch that also cannot be matched raises it again.

When an episode's Trakt target reports `not_found`, the current result explains that
the show identity may need correcting and offers **Fix show match**. This opens the
same source search used elsewhere in Plekt; after the user chooses the correct
series, every stored episode for that show is rematched and the failed Trakt update is
retried automatically using the current local identity. A complete show group also
offers **Fix show match & retry all**: one show-level match updates every stored
episode, then the server retries every current failed entry sequentially. When Trakt
does not contain the show, the episode and group actions also offer a dismiss option;
dismissing marks only the Trakt target as intentionally skipped, preserves the local
watched state, and remembers the decision across later retries that still return
`not_found`, removing that permanent mismatch from the current issue count. If
the group header's newest activity was a later skip, the failed-only group result says
to expand the group so the actual failed episode is visible instead of presenting the
later skip as the issue.

Clicking a row loads the current result for each movie or episode in that show, newest
first. This is the actionable view: current items with issues get their own issue card
above the history, with every destination response and the actions that apply to that
item. Other current results stay available below the issue cards without competing with
the failure. The header shows the number of current item results and the number that
need attention. **Failed audit history** is collapsed by default and loads the older
failed attempts only when opened; that view has a **Load older failed audit records**
button for unusually large groups. Historical failures are kept for context, but only
the current issue cards are actionable. The event details are fetched only when opened,
so the default list stays quick and readable without deleting audit data.

The summary above the list (for example, "Showing 1-25 of 26 media groups / 11 media
groups with 14 current issues") is red when the activity store contains current issues,
and includes a separate **Show only Failed** button whenever there is an issue anywhere
in the current result set. The summary count is for the full result set, not just the
visible page, so it does not suggest that a clean first page means the activity store is
clean. Clicking the button reloads the list with failed groups from every page; it
changes to **Show all** while active. The filter also removes successful current item
results inside an expanded group.

When there are no current issues anywhere in the result set, the summary uses the normal
neutral text colour. The global **Retry all failed** action is hidden only when the
activity store has no actual failed target to retry.

Partial or failed events with an actual failed destination include a Retry button inside
the expanded group. Only the newest event for each movie or episode gets that button;
older duplicate results are audit-only. `POST /api/sync-history/retry`
reconstructs the media identity from the activity record (including a fresh Plex
metadata lookup when a native rating key is available) and retries only the failed
destinations (Plex, Emby, Jellyfin, Silo, Trakt, and Simkl). A Simkl write that was never sent
because its identity or date was missing is reopened with the resolved IDs and joins the
next Simkl batch; a write that was ever attempted stays held for review. The retried row is updated in place - a target that now succeeds
shows success, a target with nowhere to dispatch to (no server configured for it) shows
skipped rather than a stale error, and a target that wasn't retried keeps its prior
result. A resolved item therefore drops out of the failed count instead of leaving the
old error sitting alongside a new row forever.
The row's prior outcome is folded into its raw debug data before being overwritten, so
what it looked like before the retry isn't lost. A "queued:" row (a watch recorded
locally with no durable activity row of its own yet) is retried the same way, but the
outcome is written back onto the underlying watch record's own telemetry, since that is
what the queued row is rendered from.

`POST /api/sync-history/retry-group` accepts a show `groupKey` and applies the same
current-item selection and retry logic to every failed episode in that group. The
operation is sequential and returns per-entry results, so the UI can report how many
episodes succeeded, remain failed, were skipped, or could not be processed. `POST
/api/sync-history/dismiss` accepts one `id` or a batch of current issue `ids`. For Trakt
episode `not_found` errors, it rewrites the matching Trakt target to an intentional skip;
a later retry still reaches Trakt, and a repeated episode `not_found` is folded back into
the intentional skip. For any other current issue — including failed destination targets
(Plex, Emby, Jellyfin, Silo, Simkl, or non-`not_found` Trakt errors) and pre-dispatch
`mapping` errors with no target responses — it marks any failed targets (or the entry
itself) as dismissed/skipped while keeping local watch history and audit logs intact, and
clears the item from the current issue count (current cards show **Dismiss issue** inside
the expanded group). Superseded audit rows, `queued:` entries, and entries without an
active issue cannot be dismissed.

When an authoritative watch-history restore is blocked, retained media-server projection
failures appear in the Sync - Attention Needed panel grouped by show. A show can be
expanded to reveal its episodes, retried or skipped as a batch, or repaired one item at a
time with a target-specific "Retry on …" action. Each retry runs while the restore fence
remains in place; the fence is released automatically after the last outstanding item is
repaired or skipped. If a failed item no longer has enough saved identity data for a
direct retry, **Fix match** opens the normal local title/provider-ID correction flow and
the retry uses the corrected identity. Items that cannot be repaired can still be
skipped or handled by running the restore again. Silo items offer **Retry on Silo** once
Silo Watch Sync writeback is set up. Silo refuses a write older than its own last change
for the item; a restore keeps the original watch dates, so that result counts as an
expected skip rather than an issue. The restore's full-wipe step clears Plex, Emby and
Jellyfin only, not Silo.

The "Retry all failed" button next to Refresh retries the newest failed event for each
movie or episode across the entire sync history, not just the current page. Missing
library items recorded as skipped are excluded. Duplicate older events and items whose
latest event succeeded are also excluded.
Clicking it discovers the real total across every page first and confirms before
starting. The retry itself runs as a background job (`retry_all_sync_activity`,
alongside `force_sync` and the metadata refresh jobs - see [scheduled-sync.md](scheduled-sync.md)),
so it keeps running - and survives navigating away, reloading, or closing the tab - the
same way Force Sync does.
`POST /api/sync-history/retry-all` enqueues the job; `GET /api/sync-history/retry-all`
polls its status/log/result, which the button label reflects while it runs. Returning to
the Sync Activity page resumes polling an already-running job automatically.

Source badges and Stats platforms come from `normalizePlatformSource`, which names each
media server, Trakt, Simkl, Tautulli, Netflix, Prime Video and Plekt's own actions. A
source it does not know reads **Other source**; an empty one reads Plex, as old rows were
stored. Sync Activity resolves its platform names itself (`activityPlatform`).

Clicking a title opens that media's page: its local page when the record matches
something in the library, the TMDB or TVDB route when the dispatch carried those ids,
and a search for the title when it carried neither. Clicking anywhere else on a row
expands it to show the grouped event list; a background refresh reopens rows that were
already expanded. The `/history` page remains the chronological watch-history view; Sync
Activity is the operational record of what Plekt attempted and what each destination
reported.

The "Download all logs" button saves every event in the group as one plain-text `.log`
file. Each event includes its title, media type, action, status, local and ISO timestamps,
record id, source, targets, details, target results, and raw payload debug JSON when present.

`sync_history` is deliberately a permanent audit log: it has no age or row-count
retention policy. Pagination and on-demand group detail loading keep responses bounded;
they do not remove old records. Older duplicate results remain downloadable for
diagnostics, but are not live issues and cannot be selected by Retry all. Backups retain
this audit data with the rest of the database.

## Posters

Dashboard posters use the standard fallback -> `/api/poster` hydration pipeline with a
dedicated IntersectionObserver (`observeDashboardPosters`) so only visible cards
trigger lookups. Up Next episode cards use their season poster when available and fall back
to the shared show poster; a failed season image also switches to the show poster. TV Fix
Match clears stale identity artwork, queues the corrected TVDB/TMDB metadata and canonical
poster, and refreshes the dashboard snapshot; the interactive dialog waits for the metadata response when the provider is
available so the corrected poster is ready when the homepage is revisited. See
[posters-artwork.md](posters-artwork.md).

## Gotchas

- The dashboard is the **only** view where Now Playing polls; `pollNowPlayingOnce`
  bails when `document.hidden` or when the active view isn't the dashboard.
- Mobile (<= 760px) must be re-verified after any dashboard layout change: the split
  state and row-fit logic have broken on mobile after desktop-only redesigns before.
