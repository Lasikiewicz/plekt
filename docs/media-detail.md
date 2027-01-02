# Media Detail Pages (Movies, TV Shows, People)

The immersive detail pages opened from any card in the app - or directly via URL
(`/movie/:id`, `/movie/tmdb/:id`, `/tvshow/:key`, `/tvshow/tmdb/:id`, `/tvshow/tvdb/:id`,
`/person/:id`).
They render TMDB/TVDB metadata (overview, cast, trailers, ratings, recommendations,
images), watch state, sync status, Seerr request controls, and the edit tools.

## Module family

The detail system is split across eight modules; the ownership table below is the
authoritative module boundary:

| Module | Owns |
| --- | --- |
| `media-detail.js` | Entry points: `openMovieInlineDetail`, `openShowInlineDetail`, `openMovieImmersiveModalByTmdbId`, `openShowImmersiveModalByTmdbId`, slug/id lookups, `nowPlayingHref`, history debug modal opener |
| `media-detail-context.js` | Shell/context: init callbacks into `app.js`, `authHeaders()`, the modal DOM root (`mediaDetailRoot`), shared detail loading indicator, render token (stale-render guard), actions-menu state, `closeMediaDetail` / `clearMediaDetailState` |
| `media-detail-shared.js` | Rendering fragments shared by movie + show pages: rating pills, external ratings (IMDb via OMDb), availability labels, app deep-links (`hydrateMediaAppLinks`) |
| `next-season-offers.js` | The offer to request the next season of a finished show, here and on the Requests page |
| `seerr-issues.js` | The **Report an issue** dialog |
| `seerr-requests.js` | Everything about Seerr on these pages: availability and request pills, the per-title status and its stored copy, the season picker, sending a request |
| `media-detail-movie.js` | Movie page rendering (`renderMovieImmersiveModalContent`), watched-state patching, TMDB-id open path |
| `movie-progress.js` | Part watched bar on movie pages: drawing, clearing and live refresh |
| `media-detail-show.js` | Show page rendering: header, season accordion, episode rows with watch state, season/episode deep-linking (`renderImmersiveShowModal`, `renderShowModalContent`) |
| `media-detail-events.js` | One delegated click handler for everything inside the detail root: cast → person page, trailer → lightbox, poster → photo lightbox, watch buttons, recommendation cards |
| `media-person.js` | Person pages: bio, filmography grid (`loadCastMemberDetails`) |
| `media-lightbox.js` | Trailer playback (YouTube embed) and photo lightbox |

Supporting modules: `tmdb.js` (frontend metadata fetch + cache), `edit-dialogs.js`
(edit date / edit images / fix match / merge show), `watch-action.js` (mark watched/
unwatched, delete), `calendar-picker.js` (the shared calendar + time
picker every date/time control in the app is built on).

## How a detail page opens

Movie cards with a TMDB ID link directly to that edition. Legacy title links
still work, and their local lookup requires an exact movie slug.

1. A card click (delegated in `media-detail-events.js` or `app-events.js`) calls
   `navigateTo("/movie/…")` / `navigateTo("/tvshow/…")`. Show cards in the poster grid
   render as real links, so they can be middle-clicked, opened in a new tab, or copied;
   the delegated handler claims only the plain left-click and routes it through the SPA
   router, leaving modifier and middle clicks to the browser.
2. `handleRouting` (`app.js`) matches the URL, records the return view
   (`state.mediaDetailReturnView`), sets `state.mediaDetailInline = true`, and calls the
   matching opener in `media-detail.js`.
3. The opener resolves the local watch record (`/api/history`-backed caches, or
   `/api/show?id=`), fetches TMDB/TVDB details through `fetchTmdbDetails`
   (`modules/tmdb.js` → `GET /api/tmdb-details`, cached client- and server-side), and
   renders into the explorer panel's detail root.
4. A **render token** (`bumpMediaRenderToken`) is captured before each async render;
   stale responses check the token and drop themselves so rapid navigation can't paint
   an old page over a new one.
5. Closing the page (`closeMediaDetail`) navigates back to the recorded return view,
   restoring the library URL so the address bar and the topbar controls match the grid
   the user lands on.

Direct URL loads work identically - routing hydrates the same UI without needing
in-app navigation state. TV URLs support deep links:
`/tvshow/<key>/season/2/episode/5` (and a legacy `#season2ep5` hash form).
Episode cards use explicit series provider ids when available. Episode-level provider ids
are never promoted into `/tvshow/tmdb/:id` or `/tvshow/tvdb/:id`; cards without a trusted
series id use the title route, preserving the season/episode coordinates safely.
Legacy movie title routes such as `/movie/the-flash` remain resolvable after the
movie is marked unwatched: when no watched library row exists, the route resolves
the title through TMDB and renders the normal unwatched detail page. Canonical
`/movie/tmdb/:id` links remain the unambiguous form for newly generated links.

Opening a show without a season deep link expands its latest regular season once
metadata is ready, while leaving the page at the top. Specials are used only when no
regular season exists. Later refreshes preserve a season the user has collapsed.

Season rows omit the tall row poster when no episodes are listed yet so the compact card
fits beside the empty-state detail box. In the stacked layout (1023px and below) such a season still has a
full tile: its own poster, or the show's poster, dimmed, with a strip reading the release date
when a future one is known, **Coming soon** when no date is known, or **No episodes** for a past
or invalid date (and for Specials with no future date). Without a poster, or when the image
fails, the tile stays a plain dark 2:3 box. In a non-default episode order a season's date is
the earliest air date among that order's own episodes. TMDB season dates are not borrowed,
because an order can number seasons differently.

Season 1 deep links expand Season 1 and start at the top of the page. Other season
deep links wait for the details to load and smoothly scroll to the named season.

Expanding a season by clicking its header
scrolls it into view with an eased custom animation (`scrollSeasonAccordionIntoView`
in `media-detail-show.js`), landing just below the sticky topbar (via `scroll-margin-top`
on `.season-accordion-trigger`). The app shell keeps `window`/`document` fixed and
scrolls `<main class="page-shell">` internally instead, so this walks up from the
clicked/targeted season's trigger to find whichever ancestor actually has the overflow
rather than assuming it's page-shell specifically. A URL-named season scrolls into view
exactly once on that navigation (`state.pendingSeasonScrollTarget`, consumed by the
first render), not on every later re-render of the same modal.
The target is re-read every frame, and for about 600ms after the animation ends the page
keeps re-aiming at the card, so a card above it that finishes loading or resizing (a
lazy poster, for example) still lands below the topbar. Any wheel, touch, pointer or key
input from the user cancels that correction.

Series that TMDB has no record of are addressed by `/tvshow/tvdb/:id` instead of
`/tvshow/tmdb/:id`. Show metadata is TVDB-backed either way, so the page renders the
same, with two differences: season episode lists are fetched by TVDB id, and the Seerr
request pill is absent because Seerr requests are keyed on TMDB ids. If the resolved
metadata does carry a TMDB id after all, the page switches to the TMDB URL.

A TV URL may also carry `?historyId=<record id>`, which library cards append so the
page opens against the play that was clicked. When that record names a series the app
can resolve, the page loads the full show and enriches it normally. The single-record
shell, which keeps Fix Match usable without a stale lookup replacing it, is reserved
for rows whose own series identity cannot be identified at all - a record that names a
real, different show than the URL's own key is treated as a stale id and ignored rather
than substituted in, and the router only carries a `historyId` forward across a route
change when the show being navigated to is the one already open, not into a link (a
global search result, for instance) that names a different show without supplying its
own.

The show page uses a two-stage first paint. When the local show summary or watched rows
are already in client state, it paints the local shell - including the title, artwork,
watched counts, and season headings - before either the mutable `/api/show` detail request
or provider metadata. A direct route with no local summary paints the provider shell as
soon as that metadata resolves. The mutable `/api/show` response remains `private,
no-store`; it is started in parallel and is never used as a first-paint gate.

On a direct `/movie/...` or `/tvshow/...` reload, the app also seeds the detail state from
the short-lived persisted dashboard history snapshot when one is available. Known artwork,
summaries, watched rows, and watch dates remain visible while the no-store detail request
and provider metadata revalidate; the authoritative responses replace that snapshot when
they complete.

For a selected alternate episode order, watched rows use the detail response's verified
display coordinates. Dashboard summaries cannot replace those coordinates or add an
untranslated watched episode. An unwatched summary suppresses a watched detail row only
when its watch-state transition is at least as recent; a metadata refresh does not make
an older unwatch authoritative. Successful Manual Watch review decisions clear the
browser's derived watch-state caches before another detail lookup.

Metadata, local watch detail, playback progress, and the optional IMDb pill enrich the
existing page afterward. Enrichment patches the header, facts, and independently loaded
sections instead of replacing the whole detail root, so the mounted poster/backdrop and
the internal scroll position survive. Only the season the page is about to expand (if
any) is fetched before that first render; other season episode lists hydrate lazily. A
season expanded before its own episode list arrives shows a loading placeholder instead
of a premature "no episodes" message.

## What's on the page

- **Metadata** - overview, genres, runtime, status, ratings; TV structure (seasons/
  episodes, air dates) comes from TVDB, extras (cast, trailers, recommendations,
  watch providers) from TMDB - see [metadata.md](metadata.md). TV-show synopses prefer
  TheTVDB's English translation where available and fall back to its regular overview.
  Episode titles and synopses prefer the English TMDB season fields when an episode can
  be matched safely to the selected season numbering; each missing English field falls
  back to the selected season provider. The selected provider continues to supply episode
  numbers, air dates, artwork, and runtime. Streaming availability, Watch Now links, and
  ratings share the same labeled facts table on desktop and mobile.
- **Part watched movies** - the Watch Status section shows a progress bar with "N% watched", the time
  left (left out when the length is unknown), when it was last watched, and the same red X. On a movie
  never watched it replaces the empty "Unwatched" bar; on a rewatch the "Watched on" line stays and the
  bar replaces the full one. `GET /api/media-detail-core` returns it as `partWatched`, built by running
  the dashboard's own Up Next projection over that one movie (`server/src/utils/titlePartWatched.js`),
  so the page and the dashboard always agree, including for dropped and dismissed movies and positions
  only a server's feed knows. `public/modules/movie-progress.js` draws it, clears it and refreshes it
  while the page is open.
- **Part watched episodes** - an episode with a saved position shows one progress bar
  with "N% watched" and a red X. The X asks first, then runs the same clear as the Up Next card
  (`POST /api/playback-progress/unwatch`) and updates only that episode card
  (`public/modules/episode-progress-clear.js`). An episode being watched again keeps its earlier watch
  and its place in the season and show counts. Progress older than a finished watch is hidden
  (`GET /api/playback-progress?display=1`). Unlike the dashboard, the show page also shows bars for
  specials, dropped shows, barely started episodes and every part watched episode of a show. Clear on a
  title watched before also removes those watches, as on the dashboard, and the question says so; in an
  active show rewatch only the position goes. Mark watched on a part watched episode or movie also
  offers **When part watched** with its date and time, and Clear progress has **Mark watched at that
  time instead** (`public/modules/part-watched-time.js`). The time is when the media app reported the
  playback, so it is kept even when it falls before midday on the release day.
- **Stacked layout** - movie and show pages use the phone layout (one column, facts under the
  artwork, a season poster strip and sideways episode cards) up to 1023px wide, and the desktop
  layout from 1024px. The width is `DETAIL_STACKED_MAX` in `public/modules/utils.js` and the matching
  `max-width: 1023px` blocks in `styles/`. Person pages keep their own breakpoints.
- **Responsive episode cards** - expanded TV seasons use a five-column desktop grid,
  narrowing with the available width and settling into two cards per row on phone-sized
  screens so episode artwork and actions remain scannable without making each tile fill
  the entire viewport. On phone-sized cards, the content is ordered as title, availability
  with the personal rating aligned to the right, synopsis, and the latest watched date with
  its edit action; older watch rows, source badges, and the watched-state action stay
  available on wider layouts without crowding the mobile tile.
- **Mobile TV controls** - the phone navigation centers the Plekt mark with the menu
  trigger at the left. Movie and show pages up to 1023px show Back, the Plekt mark and Options in
  one row. Person pages between 761px and 980px center their title independently of Back and place
  the action row below it. TV season headers keep
  episode and watched counts inline, suppress
  redundant complete-season progress text, and place season options inline with the watched
  count. Episode cards keep their compact watch state and watch-history controls without a
  separate per-episode options disclosure.
  The Seasons summary is one compact row: its count sits beside the title and standard/4K
  availability is combined into one label such as **8 1080p · 8 4K**; the redundant
  Expand All control is omitted.
  Show/movie watched-state actions now live in the Options menu, whose labels stay on one line
  on narrow screens. Shared watch-date, edit, confirmation, force-sync, and generic modal
  surfaces collapse or scroll within the phone viewport instead of forcing horizontal overflow.
- **External ratings** - IMDb rating pill via `GET /api/omdb-rating` when an OMDb key
  is configured. TMDB, TheTVDB, and IMDb each render as a pill with that service's real
  logo (`public/icons/tmdb.svg`, `tvdb.svg`, `imdb.svg`) in a "Ratings" row inside the
  Media facts panel - see below.
- **Trailers** - YouTube keys from TMDB, metadata enriched via `GET /api/youtube-meta`,
  played in the lightbox.
- **Cast** - profile images proxied/cached via `GET /api/tmdb-profile`; clicking opens
  `/person/:id`.
- **Artwork below the fold is lazy-loaded.** Cast avatars, the related/recommendation/images
  poster rails, and trailer thumbnails all carry `loading="lazy" decoding="async"`. A first
  view of a title issues around 78 API requests, roughly 49 of them one-per-image proxies, and
  on a normal viewport every cast avatar sits below the fold - fetching them eagerly made the
  page's genuinely slow provider calls queue behind the burst, to the point where
  `/api/setup/status`, which answers in 9ms on its own, took over two seconds. The app-link
  pills in the Watch Now row stay `eager`: they are small, always above the fold, and part of
  the first paint. Repeat views are unaffected either way, since these proxies already send
  `public, max-age=31536000, immutable` and come from the browser cache. Detail-page artwork
  reserves its layout box and shows the shared shimmer skeleton until the image load settles;
  reduced-motion users receive the static skeleton, and failed images settle into the existing
  fallback behavior.
- **Watch state & actions** - mark watched (with date prompt: today / release date /
  episode-relative date / custom), mark unwatched, delete; episode- season- and
  show-level for TV (`watch-action.js`, `POST /api/manual-watch` in batches of 100,
  `POST /api/manual-unwatch`, `POST /api/delete-media`). For a single episode, an
  earlier watched episode offers **After last episode**, which bases the new watch
  date on that episode's watch time plus its runtime and a one-minute gap. If no
  earlier episode is watched but a later one is, the choice becomes **Before next
  episode** and subtracts the later episode's runtime plus a one-minute gap. The
  episode runtime comes from the TVDB-backed season metadata. Season/show batches
  retain **Same as other episodes**, using the earliest watched episode as their
  shared base. For shared-date batch choices, episodes are ordered by
  season/episode and each next episode is placed after the previous episode's
  runtime plus a one-minute gap; when matching an existing watched reference,
  the first new episode follows that reference by the same interval. These
  relative choices only appear when a watched reference exists. Marking more
  than one episode at once therefore keeps a realistic time between consecutive
  episodes instead of assigning every episode the same instant
  (`watchedAtForEpisodeBatch`, `runtimeSeparationMs`). A mark-watched
  request is skipped as a duplicate whenever the item is already watched, regardless of what
  timestamp the request itself used - a page left open for a while, or a season/show batch
  built from a "which episodes are unwatched" list that's gone stale since the page loaded,
  can never turn into a second logged play; the response reports it as already-logged
  instead. This is checked two ways rather than relying on a single lookup:
  `getCanonicalWatchState` (playstate first, falling back to watch history) and
  `findWatchedByAnyMediaKey` (provider ids, then season+episode+title, then a normalized
  show-title compare that tolerates a "(YYYY)" only one side carries) run independently, not
  one gated behind the other - a record old enough to predate provider-id tracking can be
  keyed loosely enough that playstate's own matching misses it while the more thorough
  watch-history lookup still finds it. A non-watched bookkeeping row occupying the exact same
  media identity and timestamp (left behind by an unwatch transition) is separately replaced
  with the new watched record
  instead of being mistaken for an existing one. A mixed season-level mark-watched
  action dispatches only its eligible unwatched episodes, so episodes Plekt already
  has as watched are left untouched. When a season has nothing left unwatched, its
  button relabels to "Resync season" so it can still be clicked to re-push the existing
  watched state; show-level mark-watched similarly re-pushes already-watched episodes
  when the whole show action includes them. These explicit resync rows use their
  existing `watched_at` (no new watch-history row or date prompt), so a target whose
  own watched flag drifted after the original push (e.g. following a library rescan)
  gets corrected without needing Force Sync. When the whole show has nothing left
  unwatched, its button relabels to "Resync Watched" instead of disabling, so it can
  still be clicked to re-push
  (`watchActionFromButton`, `runResyncWatchAction` in `watch-action.js`). `POST
  /api/manual-watch` awaits the outbound dispatch to every target before responding
  (rather than backgrounding it), and a manual unwatch (`POST /api/manual-unwatch`,
  `POST /api/playback-progress/unwatch`) always forces a live re-push even when
  Plekt's own state already says unwatched - so the UI can show a row as busy
  for the duration of the request and only flip it to watched/unwatched once the
  response confirms the push actually completed, instead of updating optimistically
  on click. Mark-watched/resync busy rows read "Saving..." while mark-unwatched
  busy rows read "Unwatching..." - the two states are tracked in separate sets
  (`state.savingWatchActions` for mark-watched/resync, `state.savingUnwatchIds` for
  mark-unwatched, keyed by watch-record id) so a season/show sync in one direction
  never mislabels a row that's actually being unwatched, or vice versa. Multiple
  watch actions can be in flight at the same time: clicking mark watched/unwatched
  on one episode, season, show, or movie only disables the buttons that target the
  same episodes (or the same movie), so a large season/show sync doesn't block
  marking something unrelated watched while it runs. Show-wide controls
  (mark/resync the whole show, edit show date, edit images, fix match, merge) stay
  disabled until every action on that show finishes, since they'd otherwise
  re-push episodes that are already mid-sync. Removing a single watch date from
  the edit-date dialog (`edit-dialogs.js`) also marks that row's id busy in
  `state.savingUnwatchIds` for the duration of the delete, so it reads
  "Unwatching..." underneath the dialog if an unrelated in-flight sync happens to
  re-render the season/show panel while the delete is still pending.
  Once the server confirms an episode, season, or show action, the mounted show
  detail patches only the affected episode cards instead of rebuilding the modal;
  scroll position, loaded artwork, and the rest of the season stay in place. An
  unwatch transition remains as an invisible local tombstone until the next history
  merge, so a delayed provider played-flag callback cannot repaint the episode as
  watched; a later explicit provider Mark played event or genuinely newer watch can
  establish it again. On the server, a manual unwatch stays canonical against every
  generic provider watched flag. Only an exact live-session playback completion whose
  provider timestamp and Plekt receive time are both newer than the unwatch can
  replace it (see `docs/decisions.md` entry 31).
- **Live import and sync protection** - the detail page consumes the same live
  sync-progress snapshot as the Sync Activity view. When a visible movie or
  episode has pending import/dispatch telemetry, or is the active item reported
  by a force or scheduled sync, the page shows a **Syncing…** notice and pauses
  its watched/unwatched controls (including the affected season/show controls).
  The notice is removed and the controls are recalculated when the item's
  dispatch completes, so unrelated media can still be edited while a different
  item is syncing (`isMediaSyncing`, `syncActiveMediaDetailState`).
- **Personal ratings** - the show detail page is the source of truth for episode
  ratings. Each rating uses the parent show's provider identity plus season/episode,
  so the same episode remains one item on the Ratings page even when another surface
  only knows an episode-level provider id. Episode artwork is still stored separately
  and is not replaced by the show's poster.
- **Show rewatch (TV only)** - **Options -> Rewatch show**, **Rewatch season** on a
  season's controls, or **Rewatch from here** in the episode card's three-dot menu on a watched episode (includes
  later seasons) opens the Start dialog: scope and watched-episode count, an
  **Include specials** box for the whole show (off by default; specials never appear
  in Up Next), the media servers to reset (eligible ones preselected, blocked ones
  greyed with their reason) and the warning that Start clears playback positions that
  Stop cannot recover. Plekt and tracker history are kept. One rewatch per show: Start
  is disabled while one runs or while a stopped one is still restoring. While it runs
  the header shows **Rewatching · N of M** (opens status: next episode, per-server
  state, sync issues with **Retry**, and episodes not in the library, which still count
  toward the fixed total until library access returns or the rewatch is stopped).
  Pending episodes show a **Rewatch pending** banner on their thumbnails. **Mark Rewatched** in the three-dot menu opens
  the shared watch-date picker (default now, days before the rewatch started disabled;
  an earlier time on the start day is refused with an explanation) and records the play
  via `POST /api/rewatch/mark-watched`. A rewatch play is added to Trakt as a new play; earlier
  Trakt plays are never cleared first, and Simkl is left unchanged. The episode's play history labels later plays **Rewatched** and the earliest play **Watched**. **Stop rewatch** ends the whole run and restores watched
  status only on unfinished episodes Plekt reset; a **Restoring · N left** plain text line stays
  until every server confirms.
- **Personal lists** - movie and show detail pages keep **Add to watch list** and
  **Add to playlist** in the control bar. The watch-list action changes to
  **Remove from watch list** when the title is already saved. The playlist action
  changes to **In playlist** when it has memberships, and its chooser marks each
  existing membership as already added. Matching uses the title's provider identity
  (plus show/season/episode coordinates for episodes), so the state agrees with the
  Watchlist and Playlists pages.
- **Detail action bar** - the everyday actions stay visible while a permanent
  **Options** section groups **Force Sync**, **Info**, **Edit Images**, **Fix Match**,
  and **Delete**. TV show pages also place **Merge** in Options. The grouped menu is
  used at every viewport width so the control bar has one predictable layout.
- **Rewatch tracking** - a genuine rewatch (a webhook playback event for an
  already-watched item on a later UTC calendar day; see [webhooks.md](webhooks.md#rewatch-detection))
  adds a new watch record instead of being dropped as a duplicate. A bare
  played-flag event never counts as a rewatch. Same-event propagation echoes
  inside the ten-minute duplicate window are removed from displayed history, so
  movie/episode cards and show summaries count actual watches only. Movies and
  episodes with more than one recorded watch show a "Watch History" list (date
  + source app for every play) in place of the single watched-date line; TV show
  and season summaries also show the total actual-watch count.
- **Sync status** - per-platform plain-text status from `sync_dispatch_telemetry`
  (`modules/sync.js`), with retry (`POST /api/retry-sync`). Detail pages also
  expose **Force Sync** for movies and shows. Its dialog offers two independent
  operations, each explicit about what it does: **Set Plekt as Source of
  Truth** sends this title's watched state exactly as Plekt currently has
  it recorded to a selected destination (or all), overwriting whatever they
  show, without checking their current state first
  (`syncCanonicalPlaystate` in `syncOrchestrator.js`, and
  `syncMediaUnplayedPlaystate` also clears playback position, not just the
  played flag, on every server an unwatched state is replayed to); and
  **Import Watched Status** reads watched state from a selected server (or
  all) and adds anything Plekt doesn't already have, without sending
  anything back out or removing anything. A remote item whose played flag has
  no reliable played date (common for episodes bulk-marked watched through a
  server's own library UI, which sets the played flag but never a played
  timestamp) falls back to the episode's own release date rather than being
  silently dropped or given a fabricated "just now" date - this operation is
  explicit and scoped to one title, unlike the background scheduled sync
  (`scheduled.js`), which still skips these entirely to avoid manufacturing a
  burst of phantom watches across an entire rebuilt library
  (`remoteItemToMedia` in `mediaForceSync.js`). If even a release date is
  unavailable, the item is skipped rather than given a fabricated date.
  Whether an item needs inserting is decided from its actual current
  canonical state (`getCanonicalWatchState`), not merely whether *any*
  watched row exists for it anywhere in history
  (`findWatchedByAnyMediaKey`) - a later unwatch (even a stale one recorded
  while a show's identity was mismatched) always wins the display's dedup
  tie-break by recency, so an old watched row can sit on file while the show
  still displays and counts as unwatched. Checking only "does a watched row
  exist" treated that as already handled and silently did nothing; checking
  the canonical pointer instead inserts a fresh record so the source's
  confirmed "still watched" genuinely wins the tie-break back. For a
  show-scoped pull, that canonical check prefers a season+episode map built
  once from the show's own current detail (`queryShowDetail`) over the
  playstate-based canonical lookup - an incoming Plex/Emby/Jellyfin item's
  ids are episode-scoped (its own imdb/tvdb id, not the show's), so a
  playstate lookup keyed on them can miss and fall back to the same
  any-watched-row check the fix exists to avoid; matching against the show's
  own episode list can't disagree with what the page actually renders.
  A pulled episode's tmdb_id/tvdb_id are always the show being pulled, not
  whatever id the source item itself carries: Plex/Emby/Jellyfin tag an
  episode with its own tmdb/tvdb id (both providers assign episodes ids
  separate from their series), and trusting that would tag the inserted row
  with the wrong-scope identity and fragment it into its own show cluster
  instead of the real show's - the same class of episode-vs-series id
  conflation documented for `tvdb_id` resolution in `tv-shows.md`. Only
  imdb_id still comes from the item, since it's meaningfully episode-scoped
  and doesn't affect show grouping (`remoteItemToMedia` in
  `mediaForceSync.js`). The asynchronous
  `POST /api/force-sync/media` operation is followed through
  `GET /api/force-sync/media/status?id=...`, and the dialog shows its detailed
  live terminal output until completion. Every action asks for confirmation before it
  starts, and the activity header exposes **Cancel operation** while it is running.
  There is no library-wide version; see
  [Where Legacy Force Sync went](settings.md#where-legacy-force-sync-went).
  Both operations process several episodes at once (bounded concurrency, see
  `runWithConcurrency` in `concurrency.js`) rather than one at a time, so a show with
  many seasons syncs significantly faster; outbound calls to each media server are still
  throttled per host by the outbound governor regardless of how many episodes are in
  flight. An all-destinations **Set Plekt as Source of Truth** run uses two awaited
  phases: it finishes every Plex/Emby/Jellyfin write first, then drains Trakt through its
  own two-item queue. The activity stays open until both phases finish and records one
  combined result per item, with slow cloud history writes kept outside the six-item
  local-server worker pool. A cancellation stops new Trakt items while allowing an
  in-flight canonical remove/add pair to finish, so Trakt cannot be left between the two
  halves of a watched-state replay. Selecting one explicit media-server destination
  remains destination-only and never queues Trakt.
  For a TV show, the dialog also lists its seasons as checkboxes; leaving all of them
  unchecked scopes the operation to every season (the previous, only behavior), while
  checking one or more limits it to just those seasons. This reuses the same season
  filter (`mediaMatchesRequest` in `mediaForceSync.js`) that already scopes a single
  episode's Force Sync button, extended to accept a list.
  Jellyfin episode matching keeps every same-season/episode copy, so separate
  1080p and 4K items can both receive the watched or unwatched state.
  `POST /api/retry-sync` and `POST /api/update-watch` both take an optional
  `media_key` next to `id`, and fall back to it when the id names no row. A
  record can be superseded between the moment a caller reads its id and the
  moment it acts, so callers that hold an id for any length of time - the manual
  match queue in Settings → Sync → Sync Issues - send the key as well. Both endpoints
  also accept a media key supplied as the `id` itself.
- **Seerr integration** - what the media servers have (`GET /api/seerr/media-status`) is shown with or
  without Seerr. With Overseerr, Jellyseerr or Seerr set up, request state and request buttons
  (`POST /api/seerr/request`, season-level for TV, optional 4K) are added.
  Both are also on watchlist cards.
  - **Whose Seerr.** Decided on the server by the account that is open (`utils/seerrAccess.js`). The page only
    gets a mode:

    | Mode | Who | Requests go out as |
    | --- | --- | --- |
    | `own` | The install administrator in their own account, or a user with their own Seerr saved and on | The owner of that Seerr's key |
    | `shared` | A user the administrator has matched to an account on their Seerr | That Seerr account |
    | `unmatched` | A user without a confirmed match | Nobody. The page says to ask the administrator |
    | `none` | No Seerr anywhere, or a "Make admin" user who has the administrator's account open | Nobody |

  - **Somebody else's account open.** An administrator can request there. It goes out as that user, and each
    button says so: **Request on Seerr as alice**.
  - **Check before each write.** Plekt asks Seerr who it takes the matched user for and compares the ID, creation
    time, account type and linked media accounts. A different or deleted account marks the match broken
    and nothing is sent. A connection problem leaves the match alone.
  - **Old pages.** Each write says which account and connection the page shows. If another tab has opened a
    different account since, Plekt refuses and asks for a reload.
  - **Request state.** For the title and each season, separately for standard and 4K, one label is
    shown, in this order: available, partly available, **Downloading**, **Awaiting approval**,
    **Approved on Seerr**, **Request failed**, **Already requested**, **Already in Seerr**, **Blocked on
    Seerr**, **Request declined**. Only an open or declined one has a request button. A show with only
    some seasons requested offers **Request more seasons**. Downloading is read from Seerr's download
    list, not from its "processing" status.
  - **Other people's requests.** A pending, approved or failed request by somebody else reads **Already
    requested**, without a name. Their declined request is not shown.
  - **Retry.** Who manages requests on Seerr gets **Retry request** on a failed one
    (`POST /api/seerr/retry`). Others are told to ask their administrator. Plekt reads the title from
    Seerr first and retries only requests that are still marked as failed, because a retry would also
    approve a declined one.
  - **Already in Seerr** means Seerr has or is getting a season nobody requested, so it takes no
    request for it. **Blocked** is status 6 on Seerr and Jellyseerr. Overseerr uses 6 for deleted, and is
    told apart by having no `mediaServerType` in its public settings. A status Plekt does not know
    shows no label and stops nothing.
  - **Open in Seerr** links to the title, only for the install administrator in their own view and for a
    user with their own Seerr. An administrator viewing another account does not get the link, and nor does a
    user on the administrator's Seerr, whose address and key never reach them.
  - **Answers.** Plekt reports success only when Seerr created the request, and names the seasons
    it took. Every refusal (request limit, already requested, not allowed, blocked, nothing to
    request, wrong key, no answer) has its own message. Seerr's own text is never shown. The
    route answers 200 with `ok: false`, `code` and `error`, because `sendJson` hides 5xx text.
  - **Not known.** If a media server did not answer, a title no other server has shows
    **Availability not known** instead of a request button. A server that is off for long can be
    left out with **Include in Seerr "Available" checks**. The same goes for a film or show with a Plex copy whose
    details could not be read, also when another copy was found. An answer with
    such a gap is kept for 15 seconds instead of three minutes.
  - **Seerr down.** Seerr and the media servers are asked at the same time, and either can fail without
    hiding the other. Without Seerr the answer has `seerrReachable: false` and is never cached. The page
    shows **Seerr is not answering** (or **Seerr check failed** for a wrong key or a sign-in page), the
    fresh availability, and the request state last known in this browser marked **(last known)**.
    Nothing can be requested until Seerr answers.
  - **First answer.** Nothing is offered before the first answer, so a title you own never shows a
    request button for a moment.
  - **Aired episodes only.** Episodes that have not aired are not counted as missing, so an airing
    season with every aired episode is available. A season that has not started can be requested.
  - **4K** controls follow Seerr's own public settings (`movie4kEnabled`, `series4kEnabled`) and, for a matched
    user, that account's 4K permission, movies and shows separately.
  - **Discover.** The poster menu offers **Request on Seerr** only with Seerr set up and a TMDB
    ID. For a show it opens the season picker for that show. A movie gets the full check first, as on the watchlist.
  - **Watchlist.** Cards of movies and shows with a TMDB ID have the request state or button too, in standard
    quality (`modules/watchlist-requests.js`). They show what Seerr alone says (`GET /api/seerr/title-states`), so a
    long list never starts a scan of the media servers. Only cards on screen are read, up to 20 per call, and Plekt
    asks Seerr for at most four titles at once for everybody together. An answer is kept for three minutes. Nothing
    is shown for a title that Seerr has in the library, even in part. Pressing the button runs the full check first,
    and a movie that a media server turns out to have, or could not be asked about, is not requested. A
    title that a full check found in the library shows nothing on its card for a day, also when Seerr does not know of it.
    - When Seerr cannot be read, a note above the cards says so. Cards then keep only the last known request state,
      marked "(last known)", and offer nothing to press.
  - **One press or a dialog.** A movie is requested with one press, unless the account has a request limit or may
    choose a quality profile. Then a dialog opens first. The button on a season's own row, the specials included,
    follows the same rule: its dialog is the season picker with only that season ticked. From everywhere else a show
    always opens the season picker, with only the newest season ticked.
    `GET /api/seerr/request-options` says which of these apply. If you have opened another page or dialog by the
    time that is known, no dialog opens and a message says that nothing was requested.
  - **What is left.** The dialogs say how many requests the account has left. Seerr counts a show by season, and
    more seasons than are left cannot be sent. If the limit cannot be read, Seerr decides: an open dialog says so, and an account that
    would not get a dialog otherwise still requests with one press.
  - **Specials** are season 0. They are offered only when Seerr has **Allow Special Episodes Requests** on
    (`enableSpecialEpisodes` in its public settings), last in the picker, ticked only when you came from their own row, and not included
    in **Select all**. The Specials row on the show page has its own button and retry. When the setting is off or could not be read, they
    are not offered and the server refuses them (`specials_off`). Overseerr takes specials but has no such
    setting, so Plekt offers none there. Specials never count for the state of the show.
  - **Advanced.** An account with Seerr's advanced or manage requests permission can choose the server, quality profile, root
    folder and tags, folded under **Advanced** with Seerr's defaults filled in (`GET /api/seerr/server-choices`).
    Standard and 4K servers are kept apart. Only what was changed is sent, so Seerr's own rules decide the
    rest. The choices stay on the request through approval and retry.
    - The server checks the permission of the acting account right before the request goes out, and that Seerr
      offers what was chosen (`utils/seerrChoices.js`). Overseerr checks neither, and Seerr does not check that a profile
      belongs to the server. Choices from an account that may not choose are dropped, and the page says that they were not used.
      A choice Seerr does not offer is refused (`choice_not_offered`).
    - Tags in which Seerr puts the number and name of who asked are hidden from users of the administrator's
      Seerr. One that is a default stays on.
    - Sonarr has defaults of its own for anime. When Seerr cannot say whether a show is anime, a default that
      differs is shown as "Left to Seerr" instead of being guessed.
  - **Server side.** All Seerr calls go through `server/src/utils/seerrClient.js`. Each call names
    who it acts as, and each address states the answer it expects.

  The last known status per title is persisted in localStorage (`plekt:seerrStatusCache:v3`) with the
  connection it was read through. Another account, Seerr address or match drops it. This way,
  availability pills render instantly on page open. `refreshSeerrStatus` runs on every render: it
  checks again when the status is missing, stored, incomplete or over three minutes old, waits 10
  seconds after a check that failed, and repaints only on a change. The repaint matches the open
  show by TMDB ID, so it works on `/tvshow/:key`, `/tvshow/tmdb/:id` and `/tvshow/tvdb/:id`. The "Available in <resolution>" wording
  reflects the actual resolution found on the connected server(s): a TV show/season only
  states a resolution when every one of its available episodes shares it (the per-episode
  resolution pills already show a mixed season's real breakdown); a movie states whatever
  resolution `mediaItemResolutionLabel` found for it, walking the same Plex/Emby/Jellyfin
  media-item shapes TV episodes use (`fetchConfiguredAppAvailability` in
  `server/src/routes/admin.js`) rather than a hardcoded resolution. For a TV show, the
  standard and 4K counts render as one compact summary (e.g. "8 1080p · 8 4K") in the
  Seasons section header, to the right of the season count, instead of under the ratings
  row.
  - **Requests page** (`/requests`, `modules/seerr-requests-page.js`, `routes/seerrRequests.js`). In the menu after
    Watchlist, for accounts with an `own` or `shared` Seerr. If the connection goes away, the menu item does too
    and an open page says why. The scope switch, the Show filter and Refresh sit in the top bar (in the page
    options menu on phones), not in the page.
    - **My requests** lists what the acting Seerr account asked for, newest first, 20 at a time
      (`GET /api/seerr/requests`). Plekt always sends `requestedBy` and drops any row of somebody else. A
      pending one has **Cancel request**.
    - **All requests** shows only for an account that manages requests on Seerr. Plekt checks that on each read and each
      action. It opens on Awaiting approval, with a filter for the other states and everything, and names who asked:
      the Seerr username, or "User" and the number, never an email address. It has **Approve**, **Decline**
      and **Retry**. Seerr has no filter for declined requests, so Plekt picks them out of larger pages.
    - **Labels** are those of the detail pages, one per request, in the same order. Available and partly available
      come only from the media servers. **Completed on Seerr** means Seerr calls it done but no media server is known to have it.
    - **Actions** (`POST /api/seerr/request-action`). Cancel and Decline ask first, Approve and Retry act at once.
      Plekt reads the request from Seerr again and acts only while it is still pending (failed for Retry), and
      cancels only the account's own. If it changed, the row shows its new state and the page says so. Seerr
      cannot delete on a condition, so an approval in the moment between that check and the delete can still be
      cancelled: by a request manager on Seerr and Jellyseerr, by anybody on Overseerr. Overseerr also approves, declines
      and retries in any state, so there a change in that moment can be overruled by those as well.
    - **Slow or down.** Seerr asks each Radarr and Sonarr for this list, so Plekt waits up to 30 seconds. A
      failure shows a message and keeps the rows already loaded. When Seerr reports that Radarr or Sonarr
      did not answer, the page says that downloads may be out of date. Overseerr does not report it.
    - **Next seasons** at the top lists every show with an offer (below). It loads by itself and never holds up the list.
    - Titles and posters come from Plekt's TMDB cache. Missing ones are looked up three at a time, with "Movie" or
      "Show" and the TMDB number if that fails.
  - **Next season offers** (`modules/next-season-offers.js`, `routes/seerrNextSeasons.js`, `utils/seerrNextSeasons.js`).
    "You finished season 2. Season 3 is not in your library." with **Request** and **Dismiss**, above the list of
    seasons and at the top of the Requests page. Nowhere else, and nothing is requested without a press.
    - **When.** The open account has watched every aired episode of the last regular season its media servers have,
      the first episode of the next season has aired, no media server has any of it, and Seerr takes a request for it. Specials
      never count. Declined and deleted requests can be offered again. A season that is requested, downloading or in Seerr
      only in 4K is still offered, in standard quality.
    - **Never on a guess.** No offer while a media server, Seerr or the episode list does not answer, for a title
      blocked on Seerr, for a dropped show, for a show without a TMDB ID, or when Plekt and Seerr may count the seasons
      differently: another TVDB order, translated numbering, or first episodes more than 14 days apart. Silo is asked
      as well, but an account with only Silo gets no offers, because Seerr availability needs Plex, Emby or Jellyfin.
      Servers left out with **Include in Seerr "Available" checks** are not asked. A server somebody shares with the user is
      left out by default, so an account with only such servers gets no offers until that switch is turned on for one of them.
      A show in several Plex libraries counts with what all of them have. When Plex cannot give the details of one copy, the
      show is not known. A copy added to a second library can take up to 10 minutes to count.
    - **Request** is the button of the season row: one press, or the season list with only that season ticked. With the
      request limit used up the offer stays without the button and says so.
    - **Dismiss** (`POST /api/seerr/dismiss-season`) is kept on the server per account, show and season
      (`season_offer_dismissals`), so it counts on every device and has no undo. The season after it can be offered.
    - **Work.** `GET /api/seerr/next-seasons` first picks the shows that can have an offer from Plekt's own data. It
      then checks up to eight per answer, three at a time, for up to 12 seconds, and stops when the first three cannot
      be checked. `remaining` says how many are left, and the Requests page asks up to six times per visit. Shows
      that had an offer are checked first, then new ones, then those checked longest ago. One visit therefore
      lists at most 48 offers, and dismissing or requesting some makes room for others. An
      offer is kept for three minutes, "none" for 30 and "not known" for one. New watches, requests
      made through Plekt and changed media servers count at once. A change made directly on Seerr, such as a
      declined request, can take up to 30 minutes to bring an offer back.
    - **Switch.** Settings > General > Requests, per user, on by default. Off means no offers, no work and no calls to Seerr.
  - **Report an issue** (`modules/seerr-issues.js`, `POST /api/seerr/issue`, `routes/seerrIssues.js`) sends a video, audio,
    subtitle or other problem with a message to Seerr, for a movie, a show, a season or an episode.
    - The button shows only when Seerr has the title in part or in full, as in Seerr itself, and the acting account may
      create or manage issues there. On a season or episode the media servers must have something of that season. That
      goes for the specials too, whether or not Seerr takes requests for them (`ownsSpecials`).
    - The server looks up Seerr's own number of the title and checks that it is that title. The page never sends one.
    - A 0 means "all" on Seerr. A special, and a season or episode Seerr does not list under the same number, is therefore
      reported for the whole show with the place in front of the message.
    - It goes through the same check before the write as a request, and who it was recorded under is checked after
      it. After an unclear answer, a page from a proxy in place of Plekt's answer, or any 5xx except Plekt's own during a database upgrade, the dialog says to look on Seerr and does not send again.
    - Overseerr forgets that it has part of a show when a request for that show is deleted. Until its next library scan the button is
      gone and a report is refused (`no_record`).
- **App links** - "open in Plex/Emby/Jellyfin/Silo" deep links via
  `GET /api/media-app-links`. Plex and Silo movies and series can include optional `appUrls.ios` and `appUrls.android`; Emby includes `appUrls.android` only.
  On Android these start on: the client launches the fixed app package and Android opens the web page if
  the app is missing. On iOS, enable **Open in Plex app** or **Open in Silo app** in sidebar Appearance.
  Silo uses the active server in its app. Multiple Silo connections stay web-only.
  Both browser-only preferences default off. A tap uses the selected server and
  leaves **Open in browser** available without a redirect. Dashboard part watched
  cards have the same choice on their App Used badges, after a lookup (see
  [dashboard.md](dashboard.md)). Episodes there link to the series.
  Missing app data, demo mode and other platforms retain web navigation.
  The last known links per title are persisted in
  localStorage (`plekt:appLinksCache:v2`) and rendered instantly; a background
  refresh (at most once per 5 minutes per title) updates the icons only on change.
  That window is read from the persisted entry's own timestamp, which is rewritten
  on every successful check including one that found nothing changed, so it holds
  across a page reload. For a series the lookup enumerates every episode from each
  configured server, so repeating it per page load was the slowest request on a
  show page by a wide margin.
  Concurrent renders of one page share a single request per lookup key: the
  timestamp above only suppresses a refresh once one has completed, so a page that
  paints its shell and then re-renders as metadata arrives used to start the whole
  lookup again before the first returned. A title that is in no connected library
  is the worst case, because an empty result leaves nothing for the timestamp guard
  to read. The server also remembers an empty result for 60 seconds
  (`clearEmptyAppLinksCache()` drops it when the media configuration changes, since
  connecting a server changes what can be found); a populated result is never
  cached server-side, so a link can never go stale.
  A media server whose lookup could not connect or timed out is skipped by this
  lookup for 60 seconds, then tried again, so a stopped server no longer makes every
  detail page wait on it. Only a server that did not answer at all counts; "not
  found" and HTTP errors do not. While a server is skipped or its lookup failed, the
  answer carries `partial: true`: the server does not remember it as an empty
  result, the browser refreshes it after 60 seconds instead of 5 minutes, and that
  server's icon is simply absent (the same look as not found). This state is
  private to app links and never affects sync or health reporting.
  The links render (`mediaAppLinksHtml` in `media-detail-shared.js`) as icon-only
  buttons in the "Watch Now" row inside the Media facts panel, one icon per app.
  When an app has multiple matching servers, clicking its icon opens a server
  picker (`openAppLinkServerPicker`) to choose which server to open.
- **One show lookup per page.** A detail page resolves its show through several
  paths - by TMDB id, by TVDB id, and by title - which previously meant up to four
  identical `GET /api/show` calls for one page. A resolved show is now indexed
  under every identifier it is known by (imdb/tmdb/tvdb id, record id, title slug)
  in `state.showDetailCache`, so a lookup by any of them reuses the first answer.
  `/api/show` carries authoritative watched rows and dates, so the entry lives for
  10 seconds and `clearDerivedUiCaches()` drops it on any mutation.
  A lookup that finds nothing is remembered too, in `state.showDetailMisses` under
  the same identity tokens and for the same 10 seconds. Without it a title absent
  from the library - which is what a recommendation rail usually links to - was
  re-asked on every re-render, six times for one page load, each one a 404 in the
  browser console. The window has to cover a slow page load: at 5 seconds a page
  whose provider work took 5.4 seconds outlived its own entries and asked again.
  Each lookup shape is remembered separately, because a miss by TMDB id does not
  prove a miss by title - a record may exist with a title and no provider id - so
  one page load asks at most once per shape rather than once in total.
- **Media facts panel** (`renderMediaFacts` in `media-detail-shared.js`) - a
  transparent, borderless panel next to the center section (with a 60/40 header
  split) displaying a top metadata table (Status incorporating release/air date,
  Genres, Network/Studio, Language, and Runtime) and a bottom-anchored group with
  Available on, Watch Now, and Ratings (each with borders and backgrounds removed).
  The Ratings row is anchored to the bottom edge inline with the progress bar in the
  center column and formatted as brand logo plus rating percentage (e.g. TVDB/TMDB/IMDb
  logos) rather than star widgets. Network and Available on render as icon chips
  (`providerChipsHtml`) using TMDB's `logo_path` for each network/provider; a
  network's own `logo_path` is frequently empty even when the same service also has
  one under `watch/providers` (e.g. Apple TV), so a network without its own logo
  borrows one from a provider whose name loosely matches (`findProviderLogoForNetwork` -
  either name containing the other, not just an exact match). A show resolved
  primarily via TheTVDB only carries a network name with no logo at all (TVDB's company
  data has no logo field), so those still show as text-only. Each Network/Available on
  chip links to TMDB's own "where to watch" page for the title (the
  `watch/providers.results.<region>.link` TMDB's terms require attributing when that data
  is shown), since TMDB doesn't expose a per-provider deep link. All the icons in this
  panel and the ratings row are theme-agnostic (no background fill or border boxes).
- **Poster lightbox** - clicking the poster image opens it in the same photo lightbox
  used for the media images gallery (`window.openPhotoLightbox`, `media-lightbox.js`),
  via a `data-lightbox-src` attribute on `.immersive-poster-img`.
- **Edit tools** - edit watched date (single, per-season, per-show), edit artwork
  (poster/logo/backdrop picker fed by `GET /api/tmdb-images`, `/api/tvdb-images`,
  `/api/fanart-images`, with tiles previewed through the caching artwork proxy so a
  fanart.tv or TVDB CDN the browser cannot reach still shows its gallery; saves via
  `POST /api/update-watch`). TV shows also have a **Season Posters** tab: choose a
  season, select its TMDB, TVDB, or fanart.tv poster, or upload an image. The selected
  poster is saved for that season without replacing the episode's own artwork and is
  used on episode cards when available. Fix match
  (TMDB search for movies; TheTVDB search for shows), merge show. All in
  `edit-dialogs.js`. The single-item edit-date dialog lists every recorded watch
  date for that movie/episode (`GET /api/watch-dates?id=`), letting you edit any
  one of them, add another watch date (`POST /api/add-watch-date`, clones the
  anchor row's identity fields onto a new date), or remove one with confirmation
  (`POST /api/delete-watch-date` - rolls `playstate.watched_at` back to whichever
  remaining watch is newest, or clears it if none remain, and clears the
  dashboard/explorer's cached history so the "N actual watches" count updates
  immediately instead of only after some unrelated reload). The list only ever
  shows one row per real viewing event, since a webhook echo can write more
  than one `watch_history` row within the same short window
  (`SAME_EVENT_WINDOW_MS` in `dataRepo.js`); deleting that row also deletes any
  echo chained to it (`sameEventChainIdsFor` in `dataRepo.js`), so a hidden
  duplicate can't resurface as a "new" watch date afterward. An episode's other
  plays are found by `siblingWatchRowsFor()` matching season, episode, and a
  canonical (year-stripped) show title - normalizing the full show_title-or-
  title expression, not just the title fallback, matters for the same reason
  it does in `queryShowDetail` (see `tv-shows.md`): two of an episode's own
  watch rows can carry differently-formatted show_title text, and comparing
  one normalized side against one raw side silently missed a real duplicate
  play instead of listing it. `siblingWatchRowsFor()` also trusts a sibling row
  by `isPlembfinTrackedEpisodeRow` rather than `isPlembfinTrackedWatchRow` -
  the same check `queryShowDetail`'s grouping uses to build the "N actual
  watches" badge - since a real past play whose `sync_action` was later
  flipped to "unwatched" (e.g. an explicit unwatch from a connected server)
  is still a play that belongs in the list; requiring the row's *current*
  action to be "watched" silently dropped it from the editor while the
  episode card's own history count still included it. If every surviving
  sibling reads "unwatched" - no genuinely watched row is left at all -
  `remainingWatchRowFor()` promotes the newest of them to "watched" in place
  (flipping its own `sync_action`, not just `playstate`) rather than falling
  back to fully unwatched: deleting the other watch date down to that row
  and leaving it standing is itself the user's statement that it should
  count, regardless of what its own `sync_action` said going in (e.g. a
  genuine past watch whose unwatch marker predates today, or a stray marker
  left by an earlier sync issue). This only fires when *no* sibling currently
  reads "watched" - an older genuinely watched row still wins over a newer,
  deliberate unwatch, so a real unwatch performed on purpose is never
  resurrected just because it happens to be the most recent row. Deleting a
  watch date also replays the resulting canonical state - the rolled-back
  (or promoted) date if a watch remains, or "unwatched" if none do - to every
  connected Plex/Emby/Jellyfin/Trakt server (`propagateWatchDateRemoval` in
  `routes/media.js`, reusing the same `syncCanonicalPlaystate` replay as an
  edited date), so a platform that already received the deleted watch as
  "watched" gets corrected instead of continuing to disagree with Plekt;
  left uncorrected, that platform's own next catch-up scan could otherwise
  re-import its stale "watched" state as a brand-new phantom watch. Once that
  replay finishes, its outcome is written onto the surviving row's own
  `sync_dispatch_telemetry` (`formatDispatchTelemetry`, shared with
  `routes/sync.js`'s manual-watch handler) - a promoted row's telemetry would
  otherwise stay "Dispatch status: pending" forever, which is exactly what the
  scheduler's backlog sweep (`syncPendingManualDispatches` in `utils/syncDispatchQueue.js`,
  see `scheduled-sync.md`) watches for; left unpersisted, that sweep would
  re-dispatch the row later using its own media object, which does not carry
  this row's `watched_at`, sending Trakt today's date instead of the real one
  this replay just correctly sent. The open movie/show detail also clears its
  short-lived detail cache and re-renders from the authoritative response after
  a single-date delete, so the removed watch disappears immediately while a
  surviving watch keeps the episode watched without requiring a page reload. The
  per-season "Edit season date" dialog additionally offers **False watches** when
  an app marked an episode in the season as watched, with no playback, after Plekt
  already had a watch of it. It never offers the oldest watch or a possible rewatch
  (see "Duplicate watches" in [history-search.md](history-search.md)), and removes
  them in a single confirmed action (`POST /api/duplicate-watch-cleanup`), rolling
  each affected `playstate.watched_at` back to the surviving date the same way the
  single-row delete does. Unlike the single-row delete, `deleteWatchDates` in
  `dataRepo.js` deliberately does **not** expand into
  `sameEventChainIdsFor`'s echo-chain window: the caller has already decided
  exactly which ids are duplicates to remove and which one to keep, and two
  genuinely separate watches for the same episode can land within that 10-
  minute window of each other (e.g. marking an episode watched "using the same
  time as another"); the bulk delete set contains only the ids selected by the
  caller, so a separate watch inside the echo window remains intact. The show-level date editor (`openEditShowDateDialog`
  in `edit-dialogs.js`) shows one row per season instead of a single date for
  the whole show - each season defaults to its own latest watched date and can
  be changed independently before saving, so Season 1 and Season 2 don't have
  to share one timestamp; it is not currently exposed on the show detail
  page's control bar. Editing, adding, or
  bulk-editing (`POST /api/update-watch-dates`) a watched date replays the
  corrected date to Trakt and every connected Plex/Emby/Jellyfin server as a
  canonical "watched" state in the background (`propagateCorrectedWatchDate` in
  `routes/media.js`, reusing `syncCanonicalPlaystate` - the same replay Force
  Sync's "Set Plekt as Source of Truth" uses), so the platforms Plekt is canonical for don't keep
  showing a stale or fabricated date after a manual fix; a record currently
  marked unwatched is left alone. Since Trakt's history is an additive play log,
  this replay clears any existing Trakt plays for the item first
  (`trackerDispatcher.js`) so the correction replaces the old entry instead of
  adding another one alongside it. Trakt's `/sync/history` and
  `/sync/history/remove` both return `200 OK` with a `{ added|deleted, not_found }`
  summary even when nothing actually matched, so `dispatchTrakt` reads that body
  rather than trusting the HTTP status alone: a non-empty `not_found` on the add
  step is reported back as an error instead of a false "success", and a
  canonical replay's clear step reports how many plays it actually deleted (and
  any it didn't recognize) in the telemetry, e.g. "Marked watched on Trakt
  (cleared 0 existing plays first)" - a visible signal that Trakt didn't
  recognize the item to clear, rather than a blind "success" while a stale
  duplicate play stays on Trakt. That `not_found` detail is also what exposed a
  real identity bug: an episode dispatched to Trakt without an id of its own
  used to have its ids re-derived from a TMDB title search every time
  (`hydrateTrackerMedia`/`trackerMediaWithSeriesIds` in `trackerDispatcher.js`)
  and that search result unconditionally replaced whatever ids the episode
  already had - so a short or ambiguous show title that TMDB's search
  resolved to the wrong series (e.g. "G'wed") silently corrupted every Trakt
  request for that show's episodes, `not_found`-ing both the add and the
  clear-existing-plays step. The lookup now only fills in ids an episode is
  missing and is skipped entirely once it already has one, so a correct
  stored id is never overwritten by a guess. If Trakt rejects an existing episode
  identity, its dispatch stops and reports the mismatch rather than retrying with
  a title-derived series id; only title-only episodes can be hydrated before their
  first dispatch, and movie retries remain supported. Plex notification episodes
  also use their native grandparent key to fetch exact series metadata when available.
  Plex/Emby/Jellyfin's own mark-played APIs
  don't accept an arbitrary date, so those servers still record the moment the
  correction ran, not the corrected date itself - only Trakt's history reflects
  the actual corrected timestamp. TV Fix Match sends one `POST /api/rematch-show` request that
  updates every episode record in a transaction, renaming them onto the picked
  series when that name differs. The server clears stale identity artwork and queues a
  metadata warm-up; when the provider responds, the interactive TV flow waits for the
  corrected show metadata and refreshes the dashboard snapshot before closing. If the
  provider is unavailable, the durable rematch is saved and the warm-up continues in the
  background. A rename changes the show's route key, so the UI navigates to the new show URL. Movie Fix Match saves the picked
  TMDB id via `PATCH /api/update-watch` (`updateWatchRecord` in `dataRepo.js`, which also
  accepts an `imdb_id`). Because a row's `media_key` is derived from its identity fields,
  correcting them recomputes the key and moves the row onto it - merging it with any other
  watch already recorded under that identity instead of leaving it permanently split under
  its old key - and reconciles `playstate` on both the old key (rolled back to whatever else
  is still there, or cleared) and the new one (merged with whatever it already reflects).
  Season and show date editors use `POST /api/update-watch-dates` to update the
  selected existing rows in one transaction. The season editor can use each
  episode's release day independently; this path never adds a watch-history row.
  Same-event webhook/propagation echoes are removed from displayed play history,
  while later genuine plays remain visible. Show cards, dashboard history, season
  summaries, and episode details expose the retained actual-watch count when it is
  greater than one.
  The artwork dialog has a match search box at the top (`GET /api/tmdb-search`):
  when a title has no automatic TMDB/TVDB match, searching and picking a result
  swaps the identifiers the picker browses with - the record itself is not
  re-linked (use Fix Match for that).
- **Debug modal** - `openHistoryDebugModal` shows the raw watch record + telemetry for
  a history row.

## Person pages

`loadCastMemberDetails(personId)` fetches `GET /api/tmdb-person` (server-cached, 7-day
TTL), renders a sidebar with profile image, name, age, biography, and personal info
(birthdate, place of birth, known-for department), plus social media links (IMDb,
Instagram, X, Facebook, TikTok, Wikidata). The main content area shows filmography
with All, Movies and TV Shows toggle buttons on one row, followed by boxed Year and Genre
filters. All lists movies and TV shows together with its own Sort menu; Movies and TV Shows each have their own list. Credits are sorted by default by release date (newest first); other sort options
are popularity, release date (oldest first), and alphabetical title sort. Credit cards
show no status pills or badges. Filmography paginates with an
IntersectionObserver (`FILMOGRAPHY_PAGE_SIZE` 40) and matches entries against the local
library (`findLibraryItem`). The page layout
is responsive and stacks vertically on smaller screens. On phones, the portrait is capped
at 250px wide with top spacing and centered profile details, and a biography longer than
five lines is clamped with a Read more/Show less control; larger screens keep the full
biography visible. `state.personReturnUrl` remembers where to go back to.

## Gotchas

- Every render path must respect the render token; async work that writes to the DOM
  without checking `currentMediaRenderToken()` causes ghost content on fast navigation.
- TV detail is keyed by **show key** (canonical title) locally but **TMDB id** for
  Seerr/routing; `getCachedTvdbId` and the details' `id` field bridge the two.
- Modal-close routing goes through `media-detail.js` so browser back/forward stays
  consistent with `state.internalHistoryCount`.

Show pages open the latest regular season with episodes by default. Seasons with no episode count or rows show **TBA** and stay collapsed. Returning to a browser tab checks live data versions and refreshes watch history when the version changes.
