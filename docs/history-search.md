# History Page & Search

Two views that live alongside the library pages: the full watch log (`/history`) and
global search (`/search`). Both are implemented in `public/modules/explorer.js`
alongside the Movies/TV grids.

## History page (`/history`)

The complete watch log, newest first, with infinite scroll through the entire SQLite
history.

| File | Role |
| --- | --- |
| `public/modules/explorer.js` | `renderHistoryView`, `loadHistoryView`, `renderHistoryItems`, `observeHistorySentinel`, `resetHistoryView` |
| `server/src/index.js` | `handleHistory` - `GET /api/history?limit=&offset=&search=&mediaType=` |
| `server/src/utils/dataRepo.js` | `queryWatchHistory` (with dedupe), `getCachedHistory` |

Behavior:

- **Paging** - the endpoint returns an explicit `hasMore` flag so the page can
  lazy-load through the full log. Vertical layouts use an IntersectionObserver
  sentinel; the mobile card rail requests the next page when the user scrolls
  near its right edge.
- **Dedupe** - raw history collapses duplicates to one entry per movie or show episode
  per calendar day, so same-day webhook echoes don't crowd out genuine later rewatches
  (`dedupe` option in `queryWatchHistory`). Deduplication and filtering cover the complete
  tracked history before pagination, including watches older than the newest 25,000 rows.
- **Day view** - the default layout. The List | Days toggle in the page's control bar
  (`data-history-view`) switches to `days` mode (`modules/history-day-view.js`): one box per local calendar day, newest day
  first, its cards newest first inside the box, using the same card and poster-only layout as
  Card view, each box showing its item count. Each box is painted with `--brand-menu`, the
  same colour as the left menu in both themes (see [frontend.md](frontend.md#brand-colours)). It draws every loaded row at once (no first-paint
  chunking) and pages in more rows as before.
- **View modes** - grid / list / cards (`plembfin:historyView`), filter all/movies/shows
  (`plembfin:historyFilter`), search box (server-side `?search=`). There is no size
  control: posters use the other pages' poster-mode width, and on desktop the cards
  view uses the Movies and TV full-card size. On mobile, the cards view uses the same compact
  poster-first horizontal rail geometry as the dashboard and preserves its position
  when another page of history is appended.
- **Search matching** - history search ignores capital letters in every language, as Sync
  Activity search does. Accents have to be typed.
- **Row actions** - each entry links to its detail page; sync status text, edit-date, and
  debug modal are available per row (see [media-detail.md](media-detail.md)). Grid and
  page card views also get the poster three-dot overflow menu (Edit watch date / Fix
  match / Mark unwatched) described in [movies.md](movies.md#frontend-behavior); a
  history-page action refreshes the list in place via `refreshHistoryViewInPlace()`
  (`explorer.js`) rather than a full reset, the same reasoning as the Movies grid.

## Clean Duplicate History Rows

Settings → Tools → **Clean Duplicate History Rows** (`POST /api/dedup-history`) permanently
deletes rows from `watch_history`. It first backfills missing IMDb/TMDB/TVDB provider IDs and canonicalizes `media_key` values for title-fallback records matching ID-bearing records. It then groups rows by `media_key` and collapses plays that
fall within `SAME_EVENT_WINDOW_MS` (10 minutes) of each other into one viewing, keeping the
earliest row of each chain. Plays chain together while each is inside the window of the one
before it, so a run of copies arriving over several minutes collapses to a single row.

The window matters: a watch propagated between media servers is written down once per
server, milliseconds to minutes apart and never on the same instant. Requiring an identical
`watched_at` therefore reports almost none of the duplicates that exist. Ten minutes is
shorter than any real playthrough, so no genuine rewatch can fall inside it.

Rows further apart than the window are separate viewings. The tool counts those items and
reports how many it preserved rather than collapsing them, so rewatch history survives the
clean-up. `GET /api/health/sync` reports the same split up front as
`dataQuality.sameEventDuplicateRows` and `dataQuality.rewatchedItems`, computed with the same
rule, so the number of rows the tool would delete and the number of items with genuine
rewatches are both visible before running it. The dashboard, show explorer, and show detail
views use the same retained-event count; marking an already watched item does not create a
second watch.

Episode rows are grouped by show title plus season/episode when cleaning, so
copies with different platform keys (title vs IMDb vs TMDB vs TVDB) are still
recognized as the same event. Movies remain provider-ID-first so films with the
same title are not accidentally merged.

The dashboard's recent-history rail is a separate, smaller consumer of the same
endpoint - see [dashboard.md](dashboard.md).

## Duplicate watches (library-wide)

The **Duplicate watches** result of Settings → Tools → **Check my library** looks at every movie
and episode with more than one recorded watch. The oldest watch is always kept. Each later one is
judged on its evidence (`repeatWatchPolicy.js`, [decision 78](decisions.md)):

| Verdict | When | What the page offers |
| --- | --- | --- |
| Removable | A media app only reported a "watched" flag, with no playback | One button for TV and one for films removes them together, after a fresh count and a confirmation |
| Review | No evidence either way (imports, older records without details), or a flag whose record was edited later | Listed with date and source, each with its own **Keep this** and **Remove** buttons (`POST /api/duplicate-watch-keep`, `POST /api/duplicate-watch-cleanup` with `listed: "review"`) |
| Protected | Completes an episode of a tracked rewatch, was added or approved by hand, has real playback behind it, or was marked **Keep this** | Not listed |

**Keep this** changes no watch and sends nothing. It stores the watch's id in the settings row
`keptRepeatWatches`, so every browser agrees and full backups carry it (a watch-history backup does not).
Kept watches are listed under **Earlier repairs and dismissed items** (`keptRows` in the scan), where
**Restore for review** lists them again.

**Remove all** takes every listed row, removable and review, for TV and films after one confirmation
(`listed: "all"` with the ids). The server judges each one again and skips any that is now protected, kept
or gone. Without that, it judges again before a bulk delete and ignores ids that are not removable, so the
false-watch buttons cannot delete a possible rewatch. **False watches** in the season date window uses the same scan and cleanup,
limited to that season.

| File | Role |
| --- | --- |
| `public/modules/tools-duplicates.js` | `scanDuplicateWatches()` - read-only lists for the check; `runDuplicateWatchCleanup(mediaType)` - counts again, confirms, then cleans up; one-by-one keep, restore and removal; `removeAllRepeatWatches()`; `loadKeptWatches()` |
| `server/src/routes/repeatWatches.js` | `handleDuplicateWatchScan` (`GET /api/duplicate-watch-scan?mediaType=`), `handleDuplicateWatchCleanup` (`POST /api/duplicate-watch-cleanup`, optional `ids` to narrow it, `listed: "all"` for Remove all), `handleDuplicateWatchKeep` (`POST /api/duplicate-watch-keep` with `mediaType`, `id`, `keep`) |
| `server/src/utils/repeatWatchPolicy.js` | `classifyRepeatWatch` - removable, review or protected |
| `server/src/utils/dataRepo.js` | `dedupeHistory` (with `playHistory`), `sameEventChains`, `deleteWatchDates` |

Watch-date and record deletion commit history removal, suppression, audit and playstate
changes in one transaction. A failure rolls back those related database changes together.

Unlike the same-event collapse above, this does not use a time window. Repeats within ten minutes
are already one viewing here, so every repeat it looks at is a separate date. Rows hidden inside
that viewing are judged and removed together with the visible one. A "recorded watch" here means
a row whose current state actually reads as watched - a row that was itself later explicitly
unwatched is never counted as one of the duplicates to compare or remove, even though it still
appears in the show detail page's play-history list. Conflating the two let a stale unwatched
row sort ahead of a genuine watch and get "kept" while the real watch was deleted as the
supposed duplicate, wrongly unwatching an item that never had a duplicate to begin with.

On confirm, the cleanup runs `deleteWatchDates` in batches of 300 watches, and for each
affected item propagates the corrected canonical state to every connected platform the same
way a manual watch-date deletion already does (see the "Removing a
watch date propagates the correction" behavior in [media-detail.md](media-detail.md)).

## Search page (`/search`)

Global search across the local library, TMDB discovery, TMDB collections **and** TVDB,
reached from the topbar search or `/search?q=`.

| File | Role |
| --- | --- |
| `public/modules/explorer.js` | `triggerSearchPage`, `renderSearchPage`, `loadSearchCollection` |
| `public/modules/media-card.js` | Shared collection-member media cards and deep links |
| `server/src/index.js` | `handleMediaSearch` (`GET /api/media-search`), `handleTmdbCollection` (`GET /api/tmdb-collection`), `handleTmdbSearch` (`GET /api/tmdb-search`), `handleTvdbSearch` (`GET /api/tvdb-search`) |
| `server/src/utils/tmdbGateway.js` | `searchTmdb` and `searchTmdbCollections` with the `tmdb_search_cache` table (15-min TTL); cached collection details |
| `server/src/utils/tvdbGateway.js` | `searchTvdbSeriesList`, cached in `tvdb_metadata_cache` (7-day TTL for hits, 1 hour for misses) |

Behavior:

- Local results match the watch history/library caches; remote results come from TMDB
  search (debounced - `state.globalSearchRemoteTimer`), merged and de-duplicated with
  local items marked as in-library. Both the full results page and the topbar
  dropdown list what's on a connected media server ahead of TMDB/TVDB-only matches -
  local items are collected first and never reordered below a remote one on the
  results page, and the dropdown groups by in-library status before ranking by
  relevance within each group (except an actor name matching the query, which is
  always surfaced first regardless of source).
- People use TMDB's dedicated `search/person` endpoint rather than competing with
  movies and shows for the 20 mixed-search result slots. The page initially shows
  the first person page and **Load more people** fetches later pages up to TMDB's
  reported result count.
- TMDB's TV catalogue does not list every series TVDB does, so TVDB is searched in
  parallel with TMDB rather than after it, and its series appear as quickly as any
  other result, marked with a `TVDB` badge. Search result lists from TVDB are cached
  server-side, because the project key's rate pool is shared by every Plekt install.
- Results from the three sources are merged on a normalised title key (lowercased,
  punctuation collapsed), so a series listed locally, by TMDB and by TVDB appears once.
  TVDB returns series only, so movie and person results are unaffected.
- The topbar dropdown searches TVDB even when no TMDB key is configured, since TVDB
  uses the built-in project key. If TMDB is unavailable, its error notice is shown only
  when TVDB also returned nothing.
- The dropdown collects candidates from every source, then ranks each of its three
  columns by in-library status first and then by how closely the title answers the
  query (`searchRelevance`/`rankSearchResults` in `app.js`: exact title, then prefix,
  then whole-word, then substring) before trimming to five. Ranking after collection
  rather than capping per source is what keeps a close match visible regardless of
  which catalogue it came from. The sort is stable, so equally relevant results within
  the same group keep their collection order and the list does not reshuffle between
  renders.
- A result click opens the standard detail page: in-library items by their local id,
  discovery-only items via the TMDB routes (`/movie/tmdb/:id`, `/tvshow/tmdb/:id`), and
  TVDB-only series via `/tvshow/tvdb/:id`. Detail pages reached this way offer Seerr
  requesting instead of watch history; the Seerr pill is absent for TVDB-only series,
  because Seerr requests are keyed on TMDB ids.
- The filter chips (all / movies / shows / people / collections) drive `state.searchFilter`; person
  results open `/person/:id`.
- The results page (`renderSearchPage` in `explorer.js`) has one heading and horizontal row
  per category, in the order Movies, TV Shows, Collections, People. A category with no results
  is hidden (no empty row), so People only appears when there are people to show. On desktop
  an empty People rail still keeps its slot (invisible), so the other rails stay the same size. Every result is a "Recently watched"
  card from `renderDashboardHistoryPageCard` in `dashboard.js`, rendered with
  `searchResult: true`, which drops the watch-only parts (poster menu, Last Played, App Used).
  The card's summary is the TMDB overview; People and Collections carry a type label, and
  Collections keep their "Show films" toggle. Results open as posters only, as the dashboard
  rows do: a first click on a folded poster opens its card in place and a second click goes
  to the page (`dashboard-modern.js`). The Posters-only toggle on the search panel
  (`data-dashboard-compact="search"`) has its own setting in the dashboard compact store (`COMPACT_ROW_IDS` in `dashboard-modern.js`),
  defaulting to posters, with an explicit "0" for full cards. The dashboard's TV and Movie
  settings do not change it. The search card styles are the dashboard card rules widened in
  `styles.css` to `[data-view-panel="search"]`. Expanded collections show their films in a
  row under the Collections rail.
- A TMDB result is dropped as a duplicate of a local or earlier result only when it has
  the same type and title and no conflicting id or year (`isSameSearchTitle` in
  `explorer.js`: TMDB id when both sides have one, else year). A same-named remake, such as
  the 2026 *Moana* beside the 2016 original, therefore stays listed. TVDB series use the
  same check with their year.
- Typing in the topbar search no longer opens a dropdown. Like silo, the main section
  becomes the results: once the query settles (200 ms debounce, two characters minimum,
  matching the server rule) the app navigates to `/search?q=`. The first navigation
  pushes history and remembers the page the search started on; later keystrokes replace
  the entry so Back returns there. Clearing the box, or the Back to that page, leaves the
  results. Enter runs the search immediately. `clearSearchInputs` in `app.js` keeps the
  topbar box's text while the search page is open. The wiring lives in `app-events.js`
  (`syncGlobalSearchRoute`).
- The older dropdown code in `app.js` (`renderGlobalSearchDropdown`, `loadGlobalDiscovery`)
  is no longer called by typing.
- TMDB collections/franchises are a distinct result type. A collection result can expand
  in place to show its TMDB movie members, and each member uses the shared media-card
  navigation contract. Collection details are cached for seven days and a failed expansion
  does not discard the rest of the search results.
- The filter chips include **Collections** alongside movies, TV shows, and people. Collection
  membership is informational in this first slice; personal lists/watchlist actions remain
  part of the later personal-tracking phase.
- Phones (width 760px or less): the dashboard and search pages show a search icon at the top
  right. Tapping it opens the search box under the top bar (the menu closes first), and typing
  runs the search as above. Scrolling or clicking outside slides the search box back up to the
  normal top bar height; tapping the search icon reopens it. Other pages keep the box in the
  menu. Typing a search closes the menu, so results are never covered by it.
- Phone results open on **Movies** and **TV Shows** side by side, each as its own list.
  The four tabs (Movies, TV Shows, People, Collections) sit above the results, and a tab shows
  only its type in a three-column poster grid. Tapping the open tab again returns to the
  two-column view. The **All** chip is shown only on wider screens. On the Collections tab,
  collection cards omit the type label and "Show films" button; tapping a collection card
  expands it into a full-width card matching the dashboard card layout with its films in a
  three-column grid underneath. On phones the people list does not load every page on its own;
  use **Load more people**.

## Related state

All paging/filter/observer state lives in `state` (`public/modules/state.js`):
`historyView*` keys for the history page, `search*` / `searchCollection*` /
`globalSearch*` / `globalDiscoveryResults` for search.
