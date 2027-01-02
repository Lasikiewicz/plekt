# Frontend Architecture

The UI is a plain ES-module SPA served straight from `public/` - no framework, no
bundler, and no TypeScript. Styles live in numbered `styles/*.css` sources and are
assembled into `public/styles.css` with `npm run styles:build`. This doc covers structure, routing, state, and
the module rules. Feature-specific behavior lives in the per-feature docs
([dashboard.md](dashboard.md), [movies.md](movies.md), [tv-shows.md](tv-shows.md),
[media-detail.md](media-detail.md), [history-search.md](history-search.md),
[stats.md](stats.md), [settings.md](settings.md), [personal-ratings.md](personal-ratings.md)).

## Structure

Confirmation dialogs cancel on Escape; destructive confirmations initially focus Cancel.
If browser storage is unavailable, the shell and library view preferences fall back to
defaults and changes remain usable for the current session.

The sidebar footer places the signed-in account and build/version button above the GitHub, plekt.net, and GitHub Sponsors links. The version button stays in the footer when the Appearance panel opens.

## Brand colours

Use these shell surface colours as Plekt's brand colours for the two themes:

Dark mode uses the logo's central green (#10b981) for the accent, including selected navigation and settings highlights. Light mode retains its blue accent.

| Theme | Left menu | Main background |
| --- | --- | --- |
| Dark mode | `#1f242c` | `#080b0f` |
| Light mode | `#f1f5f9` | `#fbfbfb` |

Keep the left menu and main background aligned with these values when changing the
application theme styles. They are the `--brand-menu` and `--brand-main` tokens in
`public/styles.css` (`:root` for dark, `html.light-mode` for light). Every page paints its
navbar (and, on media pages, its stacked title and controls rows on phones) with `--brand-menu`,
matching the left menu. Boxed controls inside the navbar use `--brand-main` as the alternating
surface; a selected view-toggle button returns to `--brand-menu`.

Settings uses only these two tones in both themes and both styles. The settings canvas is
`--brand-main`; each nested surface level (section card, box or disclosure, field, input
or choice option) alternates, starting with `--brand-menu` for parent sections. One
depth-based rule set at the end of `styles.css` paints every listed settings surface
without gradients. Add a new settings surface to that shared list instead of giving it a
per-section background.

Settings has no pills. The `/setup` wizard shares this status style for its `.status-pill`,
`.status-dot` and `.badge` statuses (`badge-success`, `badge-warning` and `badge-error` pick the
dot colour); its Overview card tags (Optional, Recommended) stay plain text. Every status pill or
badge inside `#settings-view` (`.status-pill`,
`.plain-status` (the former target, availability and history pills), `.log-badge`, `.sync-attention-issue-badge`, `.badge`)
and the `.status-dot` class for new markup render as a small coloured dot plus plain muted text,
with no background, border or rounded pill. The dot colour follows the meaning: `status-ready`,
`status-success`, `is-ok` or `data-status="success"` is green; `status-warning`,
`status-pending`, `is-warning` or `data-status="pending"` is amber; `status-error`,
`status-danger`, `is-error` or `data-status="error"` is red; anything else is muted. One shared
rule set at the end of `styles.css` does this; use `.status-dot` with a tone class for new
Settings statuses instead of per-section pill CSS. The Sync Activity page (`#sync-activity-view`)
uses the same dot style for its status labels, target results (`.sync-target-chip`), item badges
and counts: `data-tone`/`data-status` success is green, warning/pending amber, error red, anything
else muted. Target, availability and history status labels app-wide use `.plain-status` (plain coloured text with `data-status`, no box), and cards use `.card-status-text`; the remaining pills (action buttons, toggles, rating and app-link pills) keep their styles.

Every Settings page uses the landing card treatment. Top-level section cards (and the landing
cards) have 0.94rem medium-weight (600) titles with a muted 0.9rem subtitle, var(--space-3)
heading and body padding, a 1px `--line-strong` border with `--radius` corners, and a
var(--space-3) gap between cards. Nested boxes and disclosures keep the same border and radius,
with slightly tighter summary padding (0.625rem by var(--space-3)) and 0.88rem titles; their
tones still follow the depth rule. One shared rule set at the end of `styles.css` does this for
`#settings-view`; do not add per-page heading weights or card padding. A plain bordered box that
does not expand (such as **What to include**) takes its tone from the same depth rule's surface
list, not from a background of its own.

- **`public/index.html`** - the single shell: nav tabs, one `view-panel` section per
  view (`data-view-panel="dashboard|history|stats|explorer|upcoming|discover|personal-media|settings|search"`),
  shared dialogs and core module preloads. `app-elements.js` binds the shell once.
  The Changelog panel creates and binds its controls on first use.
- **`public/app.js`** - orchestrator only (hard rule: stays under 3,000 lines):
  startup, theme, backend warm-up ping, element binding, routing, auth wiring, and the
  callback objects passed to each module's `init*(callbacks)` function. Modules never
  import from `app.js` - dependencies flow one way, and cross-module calls that would
  point "upward" go through those init callbacks instead.

- **`public/modules/*.js`** - feature modules with named ES exports (soft limit 1,200
  lines, hard limit 1,500). The module ownership rules in this document and the file map
  in [file-map-public.md](file-map-public.md) are authoritative.
- **`public/modules/settings-ui.js`** - reusable settings card-grid, picker, and edit
  dialog primitives. `settings-services.js` owns media-server/metadata behavior, while
  `tools-backups.js` consumes the same primitives for remote destinations.
- **`styles/*.css`** - edit the numbered sources and run `npm run styles:build`. Commit
  the regenerated `public/styles.css` alongside the source. Asset-version restamps rewrite
  the `?v=` font URLs in both the sources and the assembled file so they stay identical.
  The three-digit prefixes set
  cascade order. Keep late overrides in position even when they share an earlier feature.
  The packaged app serves the assembled file followed by `public/tracker-full-sync.css`,
  which also styles Sync Activity confirmations. The main file includes the ≤ 760px mobile rules. Below
  1024px the side menu is a drawer behind the menu button (`230-mobile-shell.css`, and
  `MENU_COLLAPSE_MAX` in `modules/app-events.js`; keep the two widths equal). Any
  layout/appearance change must be verified on mobile. The sidebar search fits
  its sidebar at tablet widths, and page controls wrap within
  the page header. The compact desktop shell zoom applies only when the primary
  pointer is fine and supports hover.

### Core graph and route modules

`app.js` statically imports only the core graph needed for the first paint: auth,
state, utils, images, logs, settings shell, sync,
live updates, the small appearance, status-indicator, supervisor-switch, media-routing, and page-topbar
helpers, and `route-modules.js`. Dashboard, Up Next, backup tools, the metadata helper,
shared detail renderer, and the full status pages are registered route modules, so
their graphs load only when the relevant route or action needs them. The `modulepreload`
links in `index.html` cover the remaining core graph only.

Everything else is a **route module**, registered in `public/modules/route-modules.js` and
loaded on demand with native `import()`:

- **Shell modules** (`SHELL_ROUTE_MODULES`) load right after the first paint on every page:
  `app-events.js` (the document-wide click and change wiring). The changelog helper is
  Settings-scoped, while detail event wiring is route-scoped with the detail group. The tracker, rating-sync,
  watchlist-sync, and Tautulli modules are Settings-only and load with that route, after
  the saved config has been fetched. So does `settings-events.js`, which holds the Settings
  page's own handlers (logs, admin login, import, backups, maintenance tools, sync controls, user management);
  `app-events.js` initializes it through `onRouteModuleLoaded()`.
- **Status modules** (`STATUS_ROUTE_MODULES`: sync activity and manual watch review) load only
  when their pages are opened. The small `status-indicators.js` core helper keeps the sidebar
  sync progress, attention, and Manual Watch review count live and polls their compact summaries
  after sign-in. Source mismatch notifications share that count and review page, use separate
  dismiss handling, and link to the show's existing Fix Match entry point without applying watch
  state. Poster-card menus are route work and load only for library, dashboard,
  discovery, upcoming, personal-media, and detail views.
- The onboarding wizard is also route-scoped: its large setup/claim module loads only for
  `/setup`, a claim-required session, or when the deferred `/api/setup/status` check for a
  signed-in account finds unfinished setup or recommended tasks. The compact **Finish Setup**
  reminder is rendered above **Sync - Idle** in the sidebar; an install that has completed
  setup never downloads the wizard module for it.
- The Settings service renderer (`settings-services.js`, with its `settings-ui.js` and
  `help-content.js` dependencies) is route-scoped as well. Direct Settings routes initialize
  it before applying saved config; Dashboard reaches it only through the onboarding checklist
  dependency. Help-content is therefore absent from the global shell and loaded when Settings
  or onboarding needs its guides.
- **Route groups** load when their route is opened: `routeModulesForState()` in `app.js`
  maps each view to its modules (Dashboard and Up Next, Explorer/History/Search, Stats, Upcoming, Discover and the
  personal-media pages, Settings/Tools/Backups, Sync Activity, Manual Watch Review, and the detail
  group for movie, show, and person pages). `handleRouting()` and `applyActiveView()` render
  the core parts immediately and replay once the route's modules arrive; a newer navigation
  supersedes a pending replay.

When a poster action needs the detail listener before it has loaded, `poster-menu.js` forwards
the original click after loading the module. Later clicks go through the document listener.
A newer action, navigation or account change cancels the pending handoff.

Playlist eligibility and rule summaries load with poster menus. Only opening a dialog loads
`playlist-import.js`, `playlist-episode-picker.js` or `playlist-rule-editor.js`. A newer click,
navigation or account change invalidates the pending dialog. Changelog loads separately
from the Settings group, including when opened from a direct link.

Rules that keep this correct:

- Each registry entry lists the registered modules it imports statically (`deps`), so they
  load and initialize first. `test/routeModules.test.js` checks this against the real
  import lines, and fails if a shell module or the core graph statically imports a route
  module (that would pull the route's whole graph onto every page).
- `app-events.js` and the route-scoped `media-detail-events.js` reach route modules only through
  `lazyExport()` (actions: loads the module on first use) and `ifLoaded()` (renders and
  cleanups: never triggers a load). A synchronous read of another module (for example the
  watch-date reference or edit-date options) must `await loadRouteModules([...])` first.
  `media-detail-events.js` also owns the watch-date prompt's click and change handlers, so
  `watch-action` lists it as a dependency: a prompt opened from a dashboard card menu would
  otherwise have a dead X and dead date presets.
- Each route-module export used by `app.js` is a `let` holding a no-op placeholder until its
  module loads. **Never hand one to another module by value**: that module keeps the
  placeholder forever. Pass `live(() => name)` for renders or `viaModule(key, () => name)`
  for actions. A placeholder whose result is chained with `.then`/`.catch` must be
  `lazyNoopAsync`. `test/frontendLazyGraph.test.js` enforces all three.
- Each route module is initialized once, by its entry in `ROUTE_MODULE_INITIALIZERS`.
  `loadSavedConfig()` waits for the document-wide shell modules; Settings-only initializers
  apply the already-fetched config when that route is opened, so other routes do not download
  or poll those controls.
- Until the shell modules are ready, `installEarlyActivationCapture()` (in
  `route-modules.js`, next to `ensureShellModules()`) holds the last click
  or form submit and replays it afterwards. It never lets a form fall back to a native GET
  submit.
- The theme is applied before first paint by `theme-boot.js`, a blocking classic script in
  `<head>`. Header logos (`img[data-theme-logo]`) have no `src` in `index.html`; the boot
  script assigns the variant for the saved or system theme as each one is parsed, so a load
  requests exactly one logo whatever the combination of saved theme and system preference.
  The two logo URLs and the fonts are versioned (`?v=`) like other assets, so production
  caches them immutably and a theme toggle is served from cache.
- There is one look (Modern; the old Classic style was removed in October 2026). Its rules
  live in `styles.css`, with the merged Modern section near the end; dark rules use
  `html:root:not(.light-mode)` and light rules `html:root.light-mode`. `theme-boot.js` clears
  the retired Classic/Modern style key once so no stale value lingers. Settings help panels share
  the same surface treatment as the main Settings panel beside them, including on the
  Changelog page.
- The sidebar Appearance panel has **Card Art** (every page) and **Background Art** (shown
  only on the Dashboard and details pages, by a `body:has(...)` rule in `styles.css`)
  checkboxes, both on by default and saved per browser like light/dark under
  `plekt:card-art` / `plekt:background-art` (`off` when off, removed when on).
  `theme-boot.js` sets `html[data-card-art="off"]` / `html[data-background-art="off"]` before
  first paint; `modules/appearance.js` (`ART_TOGGLES`, `isArtEnabled()`, `setArtEnabled()`)
  binds the checkboxes and dispatches `plekt:art-toggle-changed` (`ART_TOGGLE_EVENT`). With
  Card Art off, `card-art.js` stops looking up card backdrops and a CSS rule clears
  `--modern-art` on every `[data-art]`. With Background Art off, `dashboard-modern.js` sets no
  `data-page-art` on the page shell and CSS hides the details-page `.modal-backdrop-image`.
  **Hide Links** hides all project links, including GitHub Sponsors; its value is saved with the
  server-backed appearance settings.
- Up to 760px, dashboard sections are as tall as their content, so `styles/260-modern-dark.css`
  reserves space for the ones still listed in `#timeline-view[data-dash-pending]`.
  `dashboard-modern.js` removes each name once its content is in, then remembers the settled
  heights in `plekt:dashboard-heights`. `theme-boot.js` applies them before first paint when the
  viewport width matches; otherwise the default heights in the stylesheet apply. Keep those
  defaults, and the `.up-next-skeleton` sizes, in step with the card heights.
- Dashboard behaviour lives in
  `modules/dashboard-modern.js` (imported by `dashboard.js`): consecutive watches of one show
  collapse into a single TV history card that expands in place when clicked (the newest
  expanded card has a Collapse button). The run's "N eps" badge counts every consecutive
  episode in that run; a run longer than the preview sent shows the real length from the
  newest entry's `run_episode_total` and expands to the sent entries only. The same module owns the compact toggle beside each
  "Recently watched" title (stored per row under `plembfin:dashboard-compact:tv`
  and `:movie`; the Up Next heading has a `:upnext` toggle and the search results their own `:search` setting; all four default to posters): every card in the row folds to its poster (the details slide closed behind
  it), clicking a folded poster opens that card, and a further click behaves as normal. The
  Now Playing heading is hidden; the panel holds 3 items by default. Live sessions come
  first, and the slots they leave (all of them when nothing is playing) take the Up Next
  rail's part watched (resume) cards, then its other Up Next cards. Those are featured there
  in a backdrop layout and hidden from the rail by CSS (`data-featured-in-panel` on each
  rail card), and live sessions take the same layout side by side. A rail card for media
  that is playing live (matched to the session by `sessionMatchesCardArt()` on its art key)
  is hidden the same way and never featured, so a playing title shows once. A cog beside the heading
  opens the options popup (`modules/now-playing-options.js`): allow part watched, allow Up
  Next (both on by default), and the item count (1 to 3), saved server-wide in the
  `nowPlaying` config section. The popup also exposes **Sync Up Next to media apps**,
  saved in `upNextSync.enabled`, sharing the Settings control's state. One
  MutationObserver on `#timeline-view` drives all of this, so `sync.js` and `up-next.js`
  have no hooks for it.
- Posters only is the default everywhere it is offered (Dashboard rows, Library, Discover,
  History, Watchlist, Ratings, Playlists, and search). Switching to full cards stores an
  explicit "0" per browser, so the choice survives a reload.
- The Posters only switch on Library, Discover, History, Watchlist, Ratings, and Playlists
  (`data-card-mode-toggle`, wired in `app-events.js`, which puts `.page-card-mode-compact` on
  the page panel) folds every item to its poster in every view. The Library switch is
  remembered separately for Movies and TV Shows (`explorerCardModeKey` in `state.js`, re-synced
  by `renderExplorer` on a switch). `modules/page-card-open.js`
  (imported by `media-card.js` and `dashboard-modern.js`) gives those posters the Dashboard
  compact rows' behaviour: a capture-phase click on a folded poster adds `.page-card-open`
  to it instead of following its link, closing the one that was open; a click on the open
  item behaves as normal. It stays open until another poster opens, the page changes, or
  the switch is used, and a re-render of the page reopens it. The poster-mode rules in
  `styles.css` skip `.page-card-open`, and the full-card rules match it, so it takes its
  Posters-off look: three poster slots in a grid (the whole row on phones, or with
  `.page-card-open-full` where fewer than three posters fit), a full-width row in a list or
  table view, its caption under its poster in History's grid view, and its full width in the
  Discover and Playlists rails. In the Movies and TV Shows poster grid, an open card keeps the
  clicked tile's poster dimensions while its details expand; on phones it spans the grid row
  with the details beside the poster. On phones, an open Watchlist, Ratings or Watch history
  card keeps the folded poster's measured size too (`--page-card-open-poster-width` and
  `--page-card-open-poster-height`, set by `fitOpenItem` in `page-card-open.js`).
- On History, `modules/history-poster-overlay.js` (imported by `explorer.js`) adds an overlay
  to every poster in all three views: episode name (TV only), watched date, and app badge.
  `styles.css` hides it except on folded posters with Posters only on, where it sits along
  the bottom edge over a blurred dark tint (a stronger tint without `backdrop-filter`). A
  resolved episode title updates both the card and the overlay.
- Card backdrops (the Card Art toggle) live in `modules/card-art.js`. Cards on the Dashboard, History, the
  library, Discover, Watchlist, Ratings, and Playlists carry
  `data-art="type|tmdb|tvdb|imdb|title"` (`cardArtAttribute()`; live cards get it from
  `state.activeSessions` in `dashboard-modern.js`). One MutationObserver on `.page-shell`
  finds cards as any page renders them, and an IntersectionObserver requests a key only when
  one of its cards nears view. Each key's backdrop is looked up through the batched TMDB
  details request and published as a rule in an injected `#modernArtStyles` stylesheet, so
  the cards are never mutated and their reconcile signatures stay stable. A failed lookup is
  retried after 5 s, 30 s, and 2 min; a title with no backdrop is not asked again.
- Every dynamic import carries the canonical `?v=` token. `assets:check` fails an unstamped
  or stale one (`test/assetVersionDynamicImports.test.js`).
- Detail pages mark `plembfin:detail-primary-ready` (`markDetailPrimaryReady()` in
  `media-detail-shared.js`) when title, artwork, synopsis, watch state, and primary actions
  are rendered from real data. The application-speed benchmark reads it.

## State

One global `state` object (`modules/state.js`) holds everything: active view, auth
state, loaded data (history, movies, shows, stats, sessions), paging offsets, caches
(poster lookups, TMDB details, explorer pages), UI toggles, and timers. The `elements`
object holds the DOM references bound at startup. Nothing is reactive - rendering is
manual: change state, call the relevant `renderX()`.

Retained lookup, detail, discovery and explorer caches use `SessionCache` with a
200-entry limit per map, evicting the least recently written entry. In-flight
request maps remain separate so eviction cannot duplicate active requests.

Preferences persist in localStorage under `plembfin:*` keys (view modes, sort orders,
filters, theme, cached pages); the constants at the top of `state.js` list them all.

Two of those caches exist to stop one page load asking for the same thing repeatedly.
`state.showDetailCache`/`showDetailAliases` index a resolved show under every
identifier it is known by, so the detail page's separate lookups by TMDB id, TVDB id
and title share one `/api/show` answer. Both are short-lived and cleared by
`clearDerivedUiCaches()`, because that response carries authoritative watch state.

Explorer paging appends only the newly loaded cards rather than re-rendering the whole
accumulated list, guarded by a check that the grid on screen still matches the prefix
already rendered. Movies and ordinary TV sorts use this path. TV's Next Airing sort moves
existing cards into their updated order as metadata or another page arrives, keeping
their DOM nodes mounted. Sort, view, and data refreshes still redraw the grid.

## Routing

SPA navigation via `history.pushState`:

- `navigateTo(url)` - pushes state, resets the shell and nested view scroll positions,
  then routes so every page entry starts with fresh controls and a clean viewport.
  The shell reset is repeated after the active view paints and after any lazy route
  modules replay the route, so replacing a page cannot restore the previous page's
  scroll offset. Explicit hash anchors and Upcoming's current-week anchor keep their
  intentional destinations. A sidebar click on the page already open
  (`selectView(view, { fresh: true })`) reloads the browser page, exactly like the
  browser's refresh; an in-place reset rebuilt Up Next and the rails several times and
  flickered. Page entry also scrolls every scrolled element inside `.page-shell` (rails
  included) back to its start and dispatches `plembfin:page-entry`
  on `document`; `dashboard-modern.js` (open posters, expanded runs), `page-card-open.js`
  (the in-place open card) and `playlists.js` (expanded episode stacks) listen and fold
  back, so a page is always entered fresh.
- `handleRouting(path)` (`app.js`) - parses the URL into `state.activeView` (+ mode/
  detail state) and calls the right opener. Routes:

| URL | View |
| --- | --- |
| `/`, `/dashboard` | Dashboard |
| `/movies`, `/tvshows` | Explorer in movies/shows mode |
| `/upcoming` | Upcoming TV episode calendar |
| `/discover` | Deterministic TMDB discovery feeds |
| `/watchlist`, `/ratings`, `/playlists` | Personal watchlist, ratings, and playlists (`/custom-lists` redirects to `/playlists`, and a stored `custom-lists` view maps to `playlists`) |
| `/requests` | Requests on Seerr: your own and, for a request manager, everybody's. In the menu only with a usable Seerr |
| `/history`, `/stats`, `/search?q=` | History / Stats / Search |
| `/sync-activity` | Sync Activity: per-media sync rows, newest first |
| `/initial-sync` | Initial sync: first setup transfer progress and held destinations |
| `/settings`, `/settings/:section` | Settings landing list and parent-group administration sections; child sections use `#hash` anchors |
| `/sync`, `/logs`, retired grouped `/settings/*` URLs | Compatibility aliases normalized to supported settings sections |
| `/movie/:idOrSlug`, `/movie/tmdb/:id(-slug)` | Movie detail (inline in explorer) |
| `/tvshow/:key(/season/:n(/episode/:n))`, `/tvshow/tmdb/:id(-slug)`, `/tvshow/tvdb/:id(-slug)` | Show detail, with season/episode deep links (legacy `#seasonNepM` hash also parsed). The `tvdb` form addresses series TMDB has no record of |
| `/person/:id` | Person profile |
| anything else | Dashboard |

The optional `-slug` after a `tmdb`/`tvdb` route's numeric id (e.g.
`tmdb/202555-daredevil-born-again`) is purely decorative, generated by
`tvShowTmdbHref()` / `tvShowTvdbHref()` / `movieTmdbHref()` in `modules/utils.js`
wherever such a link is built - the id alone resolves the route, so old links without
one still work. It's never treated as identity on its own, so two different real
titles that happen to collide (a reboot sharing a name with its original) can't be
confused. `/tvshow/:key` resolves the same way it always has (matching a locally
known show, then falling back through `/api/show`), but once it has a provider id it
delegates into the same TMDB/TVDB fetch-and-render pipeline the `tmdb`/`tvdb` routes
use, instead of a separate lighter render that never fetched season-level episode
metadata - so all three routes load identical data for the same show, they just
differ in which id (if any) is already known when the page opens. `state.activeShowModalKey`
stays set to the slug throughout, so the address bar keeps the `/tvshow/:key` form.

- `applyActiveView()` toggles the `view-panel` sections, triggers each view's loader,
  and resyncs the topbar (title, back button, and which control group is mounted) so a
  view reached through `popstate` gets the same chrome as one reached through a nav tab;
  `selectView(view)` is the nav-tab entry point (and enforces the forced-password-change
  pin to Settings).
- Detail pages record `state.mediaDetailReturnView` and
  `state.mediaDetailReturnExplorerMode` so closing returns to where the user came from.
  The return library follows the route type: a `/tvshow/…` URL returns to the shows
  library and a `/movie/…` URL to the movies library, so a detail page opened from a
  direct URL still returns to the matching grid. Closing navigates rather than only
  re-rendering, which keeps the address bar and the topbar controls in step with the
  view. `state.internalHistoryCount` tracks how deep in-app history goes so back-button
  behavior stays sane.
- `modules/settings-shell.js` is the settings route registry. It resolves flat sections
  and legacy aliases, renders the landing list/sidebar/mobile selector, and applies
  focused panel visibility.
  Which sections a viewer may see comes from `modules/user-role-settings.js`: the
  install admin sees all, an admin's Open view of a user keeps the user list in
  `settings-shell.js`, and a signed-in user gets the minimal list; a hidden route
  resolves to the `/settings` overview.
- A signed-in user (`user-role-session`) never gets the `/setup` wizard: `app.js` skips
  the deferred onboarding check for them and sends a direct `/setup` visit to `/`.
- `popstate` re-runs `handleRouting` for browser back/forward; direct URL loads hydrate
  the same UI (the server falls back to `index.html` for any non-API path).
- `modules/live-updates.js` coordinates its streaming `/api/live-updates` request with
  the browser Web Locks API, so only one Plekt tab holds the long-lived HTTP
  connection. Other tabs load through the normal connection pool and automatically
  take ownership when the stream-owning tab closes or becomes unavailable.

## Startup sequence (`app.js` bottom + `init` functions)

1. Theme applied from `plembfin:theme` (or `prefers-color-scheme`); warm-up ping to
   `/api/ping`.
2. `bindElements()` populates `elements`.
3. Each module's `init*(callbacks)` is called, handing it the app-level functions it
   may call (`navigateTo`, `setMessage`, `renderExplorer`, …).
4. `initAppEvents` (`modules/app-events.js`) binds the delegated global handlers
  (nav clicks, form submits, search inputs, keyboard shortcuts). Sync Activity's
  pause, refresh, retry-all, failed-only, search, paging, retry, match-fix, dismiss, log, and row-keyboard handlers are
   initialized by `sync-activity.js` only when that route module loads. Explorer/History
   controls and Stats filters/link handlers are initialized by their owning route modules.
5. `onAuthChange` checks `/api/auth/status`; on success the shell shows,
   `handleRouting(location.pathname)` runs, and the active view loads.

## Data-loading conventions

- Loaders are idempotent and guarded (`state.xLoading`, `state.xLoaded`,
  `{ force }` options) so view switches don't stampede the API.
- Personal Rating Sync is an authenticated settings module with its own status
  polling and queue feedback; it does not reuse the watched-state sync activity
  indicator or Force Sync operation state.
- Infinite scroll uses IntersectionObserver sentinels (1200px rootMargin, 240-item
  pages) for vertical views; the mobile History card rail loads its next page when
  the user reaches the right edge so horizontal layout does not eagerly fetch the
  complete log.
- History draws a fresh page (scrolled to its start) as its first 48 cards, then appends
  the rest of the page in idle-time chunks (`appendRestInChunks()` in `utils.js`); its
  paging sentinel is observed only after the last chunk. Re-renders while scrolled into
  the list (paging, in-place refresh) draw the whole list at once so scroll holds.
- The dedicated History page reuses a short-lived snapshot for the matching account and
  filters. Its chronological feed reads SQLite in watch timestamp and record ID order,
  with a versioned cursor. An edit or sync can restart traversal. Episode artwork can
  arrive after the watch rows while the view keeps its scroll position.
- Poster hydration is observer-gated and cached - see
  [posters-artwork.md](posters-artwork.md).
- Now Playing polls only while the dashboard is visible - see
  [now-playing.md](now-playing.md).
- Upcoming loads the current or selected month through `/api/upcoming` before requesting
  adjacent months. Stored month results persist across restarts. Search can prefetch the
  next 12 months to list matches outside the visible range. See [Upcoming](upcoming.md).
- Up Next loads through `/api/up-next` on every dashboard entry without a client freshness
  window; a reload first paints the last confirmed cards from a per-user, per-dashboard
  localStorage snapshot as checking until the reply replaces them (decision 65), and
  uses a durable mixed movie/episode server snapshot with stale-while-revalidate. A cold
  load shows animated placeholder tiles; refreshes keep existing cards in place and show
  “Refreshing…” beside the animated refresh icon instead of labeling every card “Checking…”.
  Resume cards are ordered by canonical progress updates and released provider/local `next_up`
  cards follow a stable order; a matching resume/next-up observation renders once. A
  changed Up Next snapshot announces its generation on `/api/live-updates`, and feed
  events are forwarded to other visible windows through BroadcastChannel while one tab owns
  the stream lock (browsers without forwarding support use separate streams). Queue-version
  changes refresh the dashboard even when included in a history event. Feed
  failures/partial refreshes expose source status while retaining the last good rows.
  Watch-state history events refresh the rail after the authoritative history snapshot
  arrives. Clear progress and Remove from Up Next rebuild the shared snapshot before
  returning success. After Remove from Up Next the rail reads that rebuilt snapshot
  (`loadUpNext({ afterMutation: true })`, a `revalidate=1` read queued like a forced one)
  instead of forcing a second full rebuild with `refresh=1`, and reloads history alongside it.
  Dashboard requests wait for current canonical state when invalidated.
  Recently Watched separately refreshes the small history preview on live history events,
  without waiting for provider sync or loading detail-page patching modules.
  Provider-only staleness can revalidate in the background. Discover loads cached TMDB feeds and a bounded rolling-12-month watch-history recommendation rail
  through `/api/discover` with type/genre filters and a longer TTL, hydrates the selected rail
  set from a bounded localStorage cache for the first paint, then reconciles it with the server
  cache. Watched titles are removed from every rail using provider identity and title fallback.
  A stale server snapshot is served immediately and refreshed in the background; changed
  snapshots announce a Discover version on `/api/live-updates`, while watch-state events
  refresh the personalized rail without clearing the rendered cards. Both modules preserve
  rendered data while a refresh is in flight and expose loading, empty, stale, and error states.
- Long-lived caches (explorer pages, dashboard history, Up Next, poster lookups, and
  Discover rail snapshots) persist to localStorage with TTLs and versioned keys; bump the
  key version when the cached shape changes.
- TV Shows explorer pages revalidate after 30 minutes even when watch history has not
  changed, because their summaries include independently refreshed next-airing data.
  Movie explorer pages retain the longer persisted TTL.
- `modules/live-updates.js` keeps an authenticated streaming `fetch` open to
  `/api/live-updates`. A shared SQLite data version lets web and worker processes
  announce committed watch-state and personal-media changes, while separate Discover
  and Up Next cache generations announce changed derived snapshots. The client debounces
  bursts and reloads the affected active view in place, then reconnects after a dropped
  stream. A stream silent for 45 s (three missed server heartbeats, typically a
  half-open socket after sleep) is dropped and reopened, as is the stream on `online`
  and on a back/forward-cache `pageshow`. A reconnect `ready` event whose version is
  newer than the tab last saw carries no change list, so it triggers a full refresh
  (history, dashboard, Up Next, History page, Movies/TV Shows grid, Stats, open detail
  page) rather than an in-place patch. Now Playing treats a poll request still pending
  after 30 s as abandoned, so a hung request cannot stop later polls.
- Watchlist mutations are local-first: the Watchlist page and detail cards update after
  the local transaction and show `Saved locally` or provider queue feedback without
  waiting on a remote API call. The same live refresh path reloads Watchlist cards when
  a provider-originated removal or a completed watch changes the canonical list.

### Personal media organization

The personal media module backs the Watchlist, Ratings, and Playlists pages, as well
as the personal actions on movie and TV show detail pages. Watchlist and playlist
membership use provider identity when available, with normalized title/year matching as
a fallback. Detail-page actions update their labels immediately after a successful
change; an existing watchlist item offers removal, while the playlist chooser marks
each playlist that already contains the title as **Added**. Playlists renders every
playlist as its own horizontal media rail, keeps up to four rails in the desktop viewport,
and places additional rails below. Vertical mouse-wheel input enters a rail only after the
pointer has stopped over it, preserving normal page scrolling while the pointer is moving.

The Playlists page itself lives in `playlists.js` (the sync behind it is described in
[sqlite-schema.md](sqlite-schema.md) "Playlist tables"). Each
heading shows the selected apps as icon-and-name badges (icon dimmed while waiting for the
first sync, with a dot for a failed sync or a playlist the app no longer finds; the tooltip
says which) or "Plekt only", the item count, and on the right an **Options** menu
(`details.playlist-options`, closed by an outside click, Escape, or choosing an item) with
Edit and Delete. On desktop, cards are dragged and dropped within
their rail to reorder (`bindPlaylistDragAndDrop`, delegated on the panel): the held card moves
through the rail live, the others slide aside, its slot shows as a dashed insert outline, and a
drag that ends without a drop puts the cards back; full cards also carry a **Move** pill
(`< MOVE >`, centred at the bottom of the card) for touch (the first card's
left arrow and the last card's right arrow are disabled). Both send the whole new order
(`list-reorder`). Playlist cards show no summary (`personalCard(..., { hideOverview })`). Full cards show a "Missing from <app>" note for each selected app whose
library lacks the title; posters-only mode hides the card body, so a "Missing" badge on the
poster carries it instead (tooltip names the apps). New items join the top of a playlist.
A change the sync held for confirmation shows a banner with Confirm and
Discard. Delete moves a playlist to **Recently deleted**, a toolbar button (with its count)
shown only while something is there (`recentlyDeletedButtonHtml`); it opens a wide dialog with
Restore and Delete permanently on each row, plus Delete all permanently (one confirmation,
shown when more than one playlist is there), which closes while it runs and opens again with
what is left; a restore whose name a live playlist took meanwhile asks for a new name. The create/edit dialog (also opened from
media pages and the poster menu) has the app picker: connected apps can be ticked, an app
already selected stays tickable while disconnected, and a notice explains that each app's
copy holds only titles in that app's library.

Each playlist is **Movies**, **TV**, or **Mixed** (movies and episodes together), chosen in
the create dialog and fixed afterwards (opened from a title, the other single type is
disabled and Mixed stays offered); the heading shows the type. A playlist left empty from
before types existed stays untyped until its first title. Add-to menus and the add-to dialog
offer only playlists that accept the title (`playlistAcceptsItem`; Mixed accepts both). TV
and Mixed playlists hold separate episodes, so adding a show opens the
episode picker (`playlist-episode-picker.js`): every episode the metadata lists, specials
and unaired ones included, grouped by season with a select-all per season; episodes already
in the playlist are shown ticked and disabled. The picked episodes go to the top of the
playlist as one block in episode order (`list-add-episodes`).

Automatic playlists (`playlist-rules.js` and `playlist-rule-editor.js`): the create and edit dialog is a wide dialog with
steps down the side (Name and type, Rule, Apps; a scrolling row on top at 760 px and below).
Opened from the Playlists page it offers "Pick items" or "Automatic"; Automatic adds the Rule
step with the rule editor (source: your libraries or
the TMDB catalogue, genres with any/all from `list-rule-genres`, original languages as tick
boxes (English ticked on a new automatic playlist; none ticked means any), years or a decade, watched
(movies only; a TV playlist holds the next episode of each show), recently added for the
library source only, type (Top rated, the default, Popular, Trending this week, or New
releases), maximum (20 on a new playlist), order (Ranked, the type's own ranking, by default))
and rules out Mixed. Every playlist's Name and type step
has a "Remove items once watched" switch (`remove_watched`), ticked on a new playlist; its help
line for an automatic TV playlist says the show moves to Up Next. Refresh now reads
"Refreshing" and a spinner shows left of the title until the check and reload finish; the
playlist payload's `rule_checking` keeps it spinning after a page reload, and the 10 s reload below also runs
while any check is in progress. A confirmed held check is a "Confirmed" tag in the heading
row. An automatic playlist's cards keep "Remove from this playlist" in the poster menu: the
title is handed off (as with a watched one) so the rule never adds it back; for TV the whole
show leaves. An automatic playlist that has never been checked
says "Checking the rule, this can take a minute or two.", and while one exists and the
Playlists tab is on screen and visible, `watchUncheckedPlaylistRules` reloads the playlists
every 10 s. Otherwise the same watcher asks the server every 30 s for `list-stamp` (a
fingerprint of the playlists part of the payload, also sent as `playlists_stamp`) and reloads
only when it differs, so a scheduled pass (a watched title removed, a rule check, a sync) shows
without a manual reload; it skips a round while a drag is in progress. Editing an
automatic playlist can change its rule; a manual playlist cannot be made automatic. An
automatic playlist's heading row carries an "Auto" label on the right, left of Options (its
tooltip gives the last check), and its Options menu adds Info (a pop-up listing every detail
of the rule, `playlistRuleDetails`), Refresh now (`list-refresh-rule`), and Stop updating
(`list-stop-rule`, asked first), so its rail is as tall as any other. Only a rule error or a held check (Confirm/Discard, `list-rule-held`) adds
a line below the heading. Its cards have no
remove, drag, or Move arrows, and add-to menus leave it out (`playlistAcceptsItem`).

An automatic playlist push preserves remote entries when its sync ledger is empty, so a
lost ledger cannot immediately remove app-side entries. Once a ledger exists, normal
one-way reconciliation resumes.

"Import from apps" beside New playlist opens the import dialog (`playlist-import.js`): each
connected app's playlists not linked yet (`list-import-candidates`), with item count and type,
smart playlists counted in a note, and a failing app shown with its error. A picked row shows
Merge / Import separately when its name clashes (Merge by default, offered only for a
compatible type) and "Sync to" app choices with only its own app ticked. Import sends
`list-import`.

With Posters only on, TV and Mixed playlists stack neighbouring episodes of one show
(`playlistStackRuns`): a stack card (the show's poster, an "N episodes" count, and a Missing
badge if any episode is missing) sits before its episode cards, which are hidden while it is
collapsed. A movie or another show between episodes starts a new stack, so the poster order
stays the playing order; a lone episode is a plain poster. Clicking the stack expands it in
place (each episode keeps its own Missing badge) and clicking again collapses it; the open
state survives re-renders. `page-card-open.js` leaves stack cards alone. A collapsed stack
drags as a block (`reorderedBlock`), and a drop onto a stack lands before its first or after
its last episode. With Posters only off, stack cards are hidden and every episode shows.
Every folded episode poster in a playlist (stacked or not) carries the History poster
overlay (`history-poster-overlay` classes plus `playlist-poster-overlay`): its episode code
and name. The Missing badge sits in the poster's top-left corner on every playlist poster
(movie, episode, or stack), since the top right holds the menu button and the stack count.

Movie and TV ratings use their provider identity. An episode rating originates from
the episode row on the show detail page and is keyed by the parent show's identity
plus its season and episode number. The Ratings page consumes the canonical server
record, while the client also collapses any legacy aliases defensively. Episode
artwork remains independent from the show's poster.

### Plex Watchlist Sync settings

The Plex Watchlist Sync panel lives in Settings → Sync → What Syncs and is rendered by
`watchlist-sync-settings.js`. It exposes an on/off control, a read-only summary of the
Plex connection, and a **Sync now** button in the bottom right of the panel's action row
(the Personal Rating Sync panel above it carries the same control in the same place). Status polling reports the sync state and Plex
capability. Enabling it immediately starts a safe-union sync, so Plex-only additions are
imported without allowing an empty first snapshot to erase Plekt.

The same `watchlistSync.enabled` flag has two other entry points, so all three stay in
step through the `plembfin:config-changed` event: the Plex card under Media Servers
(an `extraToggles` entry on `renderInlineServicePanel`, which saves on change because the
card's Save button only submits connection fields) and the Plex row of guided setup
(checked by default, applied when that step completes).

The panel writes its live one-line state to `#watchlistSyncSummary`, never to
`#watchlistSyncHelp` - the latter belongs to `renderSettingsInlineHelp`'s static guide, and
when both wrote to one element the 30-second status poll destroyed the guide every time.

At mobile widths, Discover, Watchlist, Ratings, Playlists, and History use the
dashboard's compact poster-first card geometry. Each feed or collection is a
horizontal rail that exposes the next card at the right edge, while the card's
metadata and actions remain below its poster inside the tile.
At desktop widths, full-size Discover cards use the same 385px width as the other
media pages.

At widths up to 760px, the active page's topbar control group moves into the shared
Options menu beside the page title. This keeps Movies, TV Shows, Upcoming, Discover,
Watchlist, Ratings, Playlists, History, Stats, and Search controls available without
adding a second toolbar row. The menu slides in from the right, uses the sidebar menu
surface, and stays within the viewport; desktop keeps its inline topbar controls. The
media-detail action menu remains separate from these page-level controls.
Pages without visible topbar actions hide the empty action row while retaining the page title
and navbar.

## Settings Layout & Design Standards

Settings → Users starts with live account and shared-process statistics, followed by the
account list and the Add from server and Add user sections. Both sections start with a collapsed
disclosure row. The overview reports account, running, stopped and disabled counts, the account
open in the current session, process memory and uptime; memory is one shared
Node-process value, never a per-user estimate. The Add user help card follows the shared
height-matching behavior and offers Read more when its content exceeds the collapsed height.
User option rows use compact vertical spacing so accounts remain easy to scan. Non-admin Settings
navigation is limited to their own account, appearance, media-server and personal connection
settings, webhook setup, and sync history; shared provider keys, install controls, and maintenance
sections are hidden, with connection-only writes enforced by the server.

These are canonical values for the settings UI - do not change them without explicit user instruction.

### Spacing Token Reference (`styles.css` `:root`)

| Variable | Value | Pixels |
|---|---|---|
| `--space-1` | 0.25rem | 4px |
| `--space-2` | 0.5rem | 8px |
| `--space-3` | 0.75rem | 12px |
| `--space-4` | 1rem | 16px |
| `--space-5` | 1.5rem | 24px |
| `--space-6` | 2rem | 32px |

### Canonical Settings Gaps

All of the following must stay consistent - do not change one without updating the others.

| Element | Property | Value | Notes |
|---|---|---|---|
| `.app-shell` | `gap` | `var(--space-3)` | Gap between topbar and view content |
| `.page-topbar + .view-panel` | `padding-top` | `var(--space-2)` | Extra breathing room below topbar |
| `.settings-content` | `gap` | `var(--space-3)` | Gap between settings panes when stacked |
| `.settings-pane` | `gap` | `var(--space-3)` | Gap between `.settings-row` elements |
| `.settings-row` | `gap` | `var(--space-3)` | Gap between left (main) and right (help) columns - **must equal the topbar gap** |
| `.settings-row-main` | `gap` | `var(--space-3)` | Gap between stacked cards inside main column |
| `.settings-row-help` | `gap` | `var(--space-3)` | Gap between stacked cards inside help column |
| `.settings-card` | `padding` | `1.5rem` (help column) / `0` (main column) | See "Settings Card Shell" below - the main-column value comes from a more specific override |

### Spacing Rules

1. **Every structural layout gap in the settings shell uses `var(--space-3)` = 0.75rem.** This applies to `.settings-content`, `.settings-pane`, `.settings-row`, `.settings-row-main`, and `.settings-row-help` - all must use the same token so topbar gap, horizontal gap, and vertical section gaps are visually identical.
2. **Card internal padding differs by column.** The base `.settings-card { padding: 1.5rem !important }` rule applies as written to help-column cards (`.settings-row-help > .settings-card`). Inside the main column, `.settings-pane .settings-row-main > :is(.settings-card, .sync-panel, .logs-panel, .backup-settings-panel)` is more specific and overrides it to `padding: 0 !important`, moving the padding onto the child `.section-heading` and content wrapper instead - see "Settings Card Shell" below for the full structure.
3. **Never add per-panel margin or gap overrides** (e.g. `margin-top` on a specific `settings-pane[data-settings-panel]` selector). All spacing must come from the flex gap alone.
4. **Do not merge `.app-shell` into a shared selector with `.view-panel`** - `.app-shell` needs `gap: var(--space-3)` while `.view-panel` needs `gap: 0`. Merging them collapses the topbar into the page content.

### Settings Card Shell

The Sync Tools section is the reference implementation for the primary settings card
shell in the main column. What Syncs, Sync Rules, and Sync History share the exact
same layout system, spacing, and styling rules, and the same shell applies across every
settings panel: Account, Media Servers, Seerr, Metadata Providers, Refresh
Metadata, System Integrity, Trakt, Check my library, Rebuilds, Backups, Restore, Sync
Tools, What Syncs, Sync Rules, Sync History, Server Logs, Changelog, and Image Cache.

Each settings page uses this canonical DOM hierarchy:

```html
<div class="settings-pane">
  <div class="settings-row" data-sub-panel="[panel-id]">
    <div class="settings-row-main">
      <article class="glass-panel p-section settings-card tool-section-card">
        <div class="section-heading sync-heading sync-static-heading">
          <div class="sync-heading-title">
            <p style="margin: 0;">[Title]</p>
            <!-- Optional status pill -->
            <span class="status-pill status-muted">Ready</span>
          </div>
          <span>[Description / Subtitle]</span>
        </div>
        <div class="media-force-sync-options sync-tools-content">
          <!-- Content rows / forms / action items -->
        </div>
      </article>
    </div>
    <div class="settings-row-help">
      <article class="glass-panel p-section settings-card">
        <div class="section-heading">
          <p>[Help Title]</p>
          <span>[Help Subtitle]</span>
        </div>
        <!-- Help sections -->
      </article>
    </div>
  </div>
</div>
```

The main column (`.settings-row-main`) is the primary working area (~2.2fr flex ratio).
The help column (`.settings-row-help`) explains the working area (~1fr flex ratio,
~320px fixed reference) and collapses below `900px`.

**Main settings card** - the primary card follows the canonical Sync Tools shell:

- Full-width `<article class="glass-panel p-section settings-card tool-section-card">` inside `.settings-row-main`.
- Outer card padding removed (`padding: 0 !important`) and `gap: 0 !important` so the heading and content form one continuous panel.
- `overflow: hidden` so the header border and rounded corners stay clean.
- `border: 1px solid var(--line-strong)` and `background: var(--panel)` for the outer card surface.
- `border-radius: var(--radius)` (8px default).

**Card heading** - the first direct child is the section heading:

- `<div class="section-heading sync-heading sync-static-heading">`.
- Title and optional status pill grouped on the left inside `<div class="sync-heading-title">`; supporting description `<span>` on the right.
- `padding: var(--space-3) !important` (16px / `1rem`), `margin: 0 !important`, bottom border `1px solid var(--line) !important`.
- Title text: `<p style="margin: 0;">` with `font-weight: 700`.
- Supporting subtitle `<span>`: `var(--muted)`, `0.78rem` (`font-weight: 500`), right-aligned on wide screens.
- Accordion header toggles (e.g. Sync History) use `<button class="section-heading sync-heading sync-static-heading accordion-header" type="button">` with `background: transparent; border: none; width: 100%; cursor: pointer;`.

**Card content** - every content wrapper immediately following the heading:

- `<div class="media-force-sync-options sync-tools-content">`.
- `padding: var(--space-3) !important` (16px); child rows use `gap: var(--space-2) !important` (12px).
- Content elements have `margin-top: 0 !important` to avoid doubling the flex gap.

**Action rows, fields, and controls** - action rows, tuning fields, issue items, match reports, and history cards use the standard Sync Tools treatment:

- Full border `1px solid var(--line)`, `border-radius: var(--radius)` (8px), `background: var(--panel-2)`, `padding: var(--space-3)` (16px).
- `:hover` and `:focus-within` change border to `var(--blue)` and background to `var(--panel-3)` with `transition: border-color 160ms ease, background 160ms ease`.
- Descriptions stay left-aligned and use the available width before wrapping.

Field layout and multi-line help formatting (Sync Rules):

- Settings input fields use a 2-column CSS Grid: `display: grid; grid-template-columns: minmax(0, 1fr) minmax(10rem, 13rem); align-items: center; gap: var(--space-3);`, collapsing to a single column below `760px`.
- Field title: `color: var(--text)`, `font-weight: 700`.
- Field help text with a default/range uses explicit `<br>` line breaks and `helpIsHtml: true`:
  ```html
  <span class="settings-field-help">
    [Description].<br>
    Default: [default value]. Valid range: [min]-[max].
  </span>
  ```
  Color `var(--muted)`, `font-size: inherit`, `line-height: 1.45`, `max-width: none`.

Buttons (`.sync-tool-button`, `.button-primary`, `.button-ghost`, `.sync-action-btn`):

- `min-height: 2.05rem !important` (~33px), `padding: 0.45rem 0.72rem !important`.
- `font-size: 0.78rem !important`, `font-weight: 800 !important`, `letter-spacing: 0 !important`, `border-radius: 4px !important`, `box-shadow: none !important`.
- Primary actions use `.button-primary` (blue accent). Cancel/stop actions use `.sync-tools-cancel-button` or `.button-danger` with red OKLCH tinting: border `color-mix(in oklch, var(--red) 55%, var(--line-strong))`, background `color-mix(in oklch, var(--red) 14%, var(--panel-2))`, color `var(--red)`.

Responsive behavior:

- Below `900px`, `.settings-row-main` stacks above `.settings-row-help` at full width.
- Below `760px`: section headings stack (`flex-direction: column`, `align-items: flex-start`) with left-aligned subtitle text; action buttons stack full-width; grid rows (target rows, tuning fields) collapse to a single column.
- The same heading, border, background, and padding hierarchy is preserved in both dark and light themes.

**Implementation rule**: when adding or updating a settings page, use the shared main-card shell (`article.glass-panel.p-section.settings-card.tool-section-card`) and the Sync Tools structure first. Add a component-specific rule only when the content cannot fit the standard heading/content/action-row pattern, and document the exception beside the component styles.

### Settings Disclosures and Service Icons

- Every collapsible header on a Settings page, in a Settings dialog, or in the setup wizard, at
  any nesting depth, shows its chevron at the right edge (right when closed, down when open), as
  the Media Servers cards do. The shared "Settings disclosures" block at the end of `styles.css`
  does this: it moves an inline `.accordion-chevron` to the right and draws the same chevron
  after a plain `<summary>`, so wizard headers need no chevron markup of their own. Do not add
  per-card placement overrides (the wizard's backup cards only drop the extra inset, because the
  card already pads them). A Settings header that shows a status on its title row, with a
  description below, centres the chevron on the title row instead of the whole header.
- A service named in a Settings or setup wizard header, list (including help column lists), or
  picker, on a wizard **Set up** server button, or in a restore file row's destination label,
  shows its icon through `serviceIconMarkup()` (`utils.js`) or, in `index.html`, an
  `img.settings-service-icon`. Services without artwork in `public/icons/` stay text only (OMDb,
  AniDB, Dropbox, S3-Compatible, WebDAV, mounted folders); the wizard's metadata rows keep an
  empty icon slot so names line up. Native `<select>` options cannot show icons. Use only a
  service's genuine mark; sources are listed in [`file-map-public.md`](file-map-public.md).

### Settings Navigation Rules

5. **All settings navigation links** (sidebar buttons, overview link rows, section-select dropdown options) must navigate to the **parent group path**, with an optional child `#hash` anchor (for example `/settings/sync#full-sync-watchstates`). Child anchors identify the in-page section on the parent route.
6. **`focusSettingsRoute`** must scroll the `.page-shell` container to the selected section while respecting its scroll margin; a route without a hash should start at the top of the parent group page.

## Where new frontend code goes

Place new frontend code in the most specific existing module that owns its feature area.
The size limits and grandfathered files that constrain these modules are in `CLAUDE.md`
("Module discipline"); new code for an over-limit file goes into a sibling module instead.

| Feature area | Module |
| --- | --- |
| Formatting, string escaping, date helpers | `modules/utils.js` |
| Poster URLs, image caching, `posterMarkup` | `modules/images.js` |
| Static help/guide HTML | `modules/help-content.js` |
| iOS and Android app link preferences, route validation and browser recovery | `modules/media-app-launch.js` |
| Open-in-app buttons on part watched dashboard cards | `modules/dashboard-app-badges.js` |
| Always-available appearance preferences | `modules/appearance.js` |
| Always-available sync/manual-review indicators and compact status summaries (including Sync - Hold while Initial sync is incomplete) | `modules/status-indicators.js` |
| Emby/Jellyfin plugin update notice (sidebar above Sync - Idle), per-connection plugin labels and update matching, and per-server Recheck | `modules/plugin-update-notice.js` |
| In-app user switcher (sidebar between Appearance and About, and `/setup` footer) | `modules/supervisor-switch.js` |
| Settings → Users panel and non-admin self-service password form | `modules/settings-users.js` (account list refreshes each time the Users route opens) |
| Core movie lookups and Now Playing route links | `modules/media-routing.js` |
| Core deferred cast disclosure markup and focus handling | `modules/cast-disclosure.js` |
| Sync status, sync history, now-playing polling | `modules/sync.js` |
| Sync Activity page (`/sync-activity`), orchestration, SSE/polling refresh, and route-scoped action/event handlers | `modules/sync-activity.js` |
| Sync Activity plain-English labels and error diagnoses | `modules/sync-activity-copy.js` (loaded with `sync-activity.js`) |
| Sync Activity attention/work grouping, background check strip, and tracker/Simkl review cards | `modules/sync-activity-issues.js` (loaded with `sync-activity.js`) |
| Sync Activity group feed rendering, group caching/pagination, expanded details, and `.log` export | `modules/sync-activity-history.js` (loaded with `sync-activity.js`) |
| Sync Activity restore/match/client attention loading and repair/skip handlers | `modules/sync-activity-attention.js` (loaded with `sync-activity.js`) |
| Dashboard rendering | `modules/dashboard.js` |
| Dashboard behaviour (TV runs collapsed only in posters-only mode, Now Playing feature layout, the page backdrop), compact Recently watched rows and coalesced live history preview refresh | `modules/dashboard-modern.js` |
| Backdrop artwork behind cards on every page (Card Art) | `modules/card-art.js` |
| Posters only on the library and media pages: a clicked poster opens its card in place | `modules/page-card-open.js` |
| History, Posters only: episode, date and app overlaid on each poster | `modules/history-poster-overlay.js` |
| Shared media identity/deduplication (provider IDs before title fallback; artwork URLs are never identities) | `modules/media-records.js` |
| Stats rendering | `modules/stats.js` |
| Explorer grid and history, search, show cards and lookups | `modules/explorer.js`, `modules/explorer-search.js`, `modules/explorer-shows.js`, `modules/explorer-hover-prefetch.js` |
| Phone search: dashboard search icon, search box under the top bar, and the four search tabs | `modules/mobile-search.js` (wired from `app-events.js`) |
| History Days view: one newest-first box per calendar day | `modules/history-day-view.js` |
| Persisted Movies and TV Shows explorer-page cache | `modules/explorer-page-cache.js` |
| Upcoming page (scrolling month calendar, private calendar feed subscription controls) | `modules/upcoming.js` |
| Up Next rail, provider push, dismissed-items dialog | `modules/up-next.js` |
| Up Next sync status button and sync details dialog (per-item results, needs attention, order, Mirror hides) | `modules/up-next-sync-details.js` |
| Up Next show identity, same-title show veto, dismissal keys, and action markup | `modules/up-next-shared.js` |
| Personal ratings/watchlist/playlist metadata fill (overview, release date) | `modules/personal-media-metadata.js` |
| Playlists page: rails, app picker, Movies/TV/Mixed type, reorder, missing notes, held changes, Recently deleted | `modules/playlists.js` |
| Playlist episode picker (adding a show to a TV playlist) | `modules/playlist-episode-picker.js` |
| "Import from apps" dialog (app playlists into Plekt playlists) | `modules/playlist-import.js` |
| Automatic playlist editor | `modules/playlist-rule-editor.js` |
| Automatic playlists: rule summary and Info pop-up, Auto label, Refresh now, Stop updating, held rule check | `modules/playlist-rules.js` |
| Backup/restore tools (Settings route) | `modules/tools-backups.js` |
| Remote backup destination forms, picker, and OAuth/device-code modals (shared by Settings and `/setup`) | `modules/backup-destinations.js` |
| Per-user Backups section on the Users page | `modules/user-backups-panel.js` |
| Settings → Users **Move a managed profile** (install administrator only): requests and stages in the panel, HTML and wording in the view; unit-tested in `test/managedMoveScreen.test.js` | `modules/managed-move-panel.js`, `modules/managed-move-view.js` |
| Settings → Users **Add from server** panel (install administrator only): one row per person with a tick column per server, ticked accounts combined by username, `POST /api/users/add-from-server` | `modules/user-setup-panel.js` |
| "Seerr account" section on a user's card (`/api/users/seerr`) | `modules/user-seerr-match.js` |
| "Send history to their servers" option and window on a user's card (`/api/users/:name/send-history`) | `modules/user-send-history.js` |
| User card additions for users added from the server: links with Unlink, watch count, history import status (polled while running), "No password yet" with Set password, Link Plex sign-in (`GET /api/users/setup-status`, `/api/users/:name/plex/link`) | `modules/user-setup-cards.js` |
| Pure helpers for the above (payload building, import status text, error messages); unit-tested in `test/userSetupLogic.test.js` | `modules/user-setup-logic.js` |
| What backups include (shared checklist, per-user choice, read-only line) | `modules/backup-sections.js` |
| Settings changelog renderer and Main/Alpha tabs (build-version display formatting is core, in `modules/utils.js`) | `modules/changelog-channels.js` |
| TV/movie detail entry points, lookups, modal-close routing | `modules/media-detail.js` |
| Detail-page Drop/Un-drop controls and dropped-title state | `modules/dropped-titles.js` |
| Dropped-only library/history panels and current dropped-title stats count | `modules/dropped-title-views.js` |
| Detail-modal shell/context: callbacks, `authHeaders`, modal DOM root, render-token, debug modal | `modules/media-detail-context.js` |
| Detail-page watch and sync info summary rendering | `modules/media-info-summary.js` |
| Route-scoped shared TMDB rendering fragments (cast, trailers, images, ratings, recommendations) | `modules/media-detail-shared.js` |
| Seerr pills, status, season picker and requests | `modules/seerr-requests.js`; 4K support in `modules/seerr-capabilities.js` (core) |
| Frame of the request dialogs, requests left, the choices under Advanced | `modules/seerr-request-options.js` |
| Request state and button on watchlist cards | `modules/watchlist-requests.js`; the place for it on the card in `modules/personal-media.js` |
| Offers for the next season, on show pages and the Requests page | `modules/next-season-offers.js`; the switch in `modules/next-season-setting.js` |
| "Report an issue" dialog | `modules/seerr-issues.js` |
| Requests page (`/requests`): list, filter, cancel, approve, decline, retry | `modules/seerr-requests-page.js`; styles in `styles/370-requests.css` |
| TV show detail rendering (seasons, episodes, show modal) | `modules/media-detail-show.js`, `modules/show-seasons.js`, `modules/show-metadata.js`, `modules/show-live-updates.js` |
| Show rewatch controls and dialogs on TV show detail (Start, Status, Stop, Mark Rewatched) | `modules/rewatch-dialog.js`; one-line slot hooks in `modules/media-detail-show.js` |
| Open season episode box placement beside its card (season card size watch) | `modules/season-card-sizes.js` |
| Movie detail rendering | `modules/media-detail-movie.js` |
| Part watched bar on movie pages | `modules/movie-progress.js` |
| Person profiles and filmography | `modules/media-person.js` |
| Edit dialogs and watched-date/image/match tools | `modules/edit-dialogs.js`, `modules/edit-dialog-context.js`, `modules/edit-watch-dates.js`, `modules/edit-artwork.js`, `modules/edit-matches.js` |
| Fix Match per-show TVDB/TMDB season and episode numbers, its preview confirmation and the Trakt second confirmation | `modules/show-season-source.js` |
| Per-show episode order selection (Aired or any TVDB alternate order) and reviewed links to aired episodes on the show detail page | `modules/episode-order.js`; TV show rendering and its menu entry in `modules/media-detail-show.js` |
| Episode-order history conflict review | `modules/episode-order-conflict.js`, loaded by `modules/manual-watch-review.js` |
| Manual Watch review multi-select, inline watch-date editing on each pending item, bulk "Set selected dates" bar, and shared sequential batch runner | `modules/manual-watch-review-bulk.js`, loaded by `modules/manual-watch-review.js` |
| Explicit per-server library monitoring checklist (`Settings > Media Servers`), persistent zero-library warning banner, and Manual Watch review decision-block banner copy | `modules/library-monitoring.js`, loaded by `modules/settings-services.js` and `modules/manual-watch-review.js` |
| Season Posters tab in Edit Images (season list, per-season options) | `modules/season-posters-panel.js` |
| Manual watched/unwatched actions | `modules/watch-action.js` |
| Shared calendar/time picker (used by edit dialogs and mark-watched prompts) | `modules/calendar-picker.js` |
| TMDB detail/season/person enrichment helpers | `modules/tmdb.js` |
| Trailer playback and photo lightbox | `modules/media-lightbox.js` |
| Trakt/CSV import and settings tools bridge | `modules/tools.js` |
| Tautulli connection and one-time watch-history imports | `modules/settings-services.js`, `modules/tautulli-import.js`, `modules/netflix-import.js` |
| Silo watch-history preview, review (tabbed by hold reason), and import modal (lazy-loaded from Silo server editor / setup Needs review) | `modules/silo-history-import.js` |
| Silo outbound writeback configuration modal (auto-provision, manual webhook fallback, and clear; lazy-loaded from Silo server editor) | `modules/silo-writeback-settings.js` |
| Live Trakt connection/initial-sync controls and gated Simkl device sign-in | `modules/tracker-settings.js` |
| Tracker card progress, date preference and optional full sync | `modules/tracker-full-sync.js` |
| Companion review page, Choose match dialog and sidebar count | `modules/companion-review.js`, `modules/companion-review-view.js`, `modules/companion-review-progress.js`, `modules/companion-review-match.js`, `modules/companion-review-nav.js` |
| Plekt Companion browsers and one-time token display; **Sign out all sessions** on the Account card | `modules/companion-settings.js` |
| Authenticated live watch-state refresh stream | `modules/live-updates.js` |
| Backup tools and appearance save actions | `modules/tools-backups.js`; `modules/appearance.js` owns the always-available defaults/body/loading helper |
| Maintenance diagnostics, cache tools, sync repair tools, and sync health | `modules/tools-maintenance.js`, `modules/tools-health.js` |
| **Show advanced settings** switch and the list of advanced items | `modules/settings-advanced.js` |
| Fix missing posters (Settings → Tools → Library Rebuilds): recent history, then imported Trakt watches | `modules/tools-poster-fix.js` |
| Check my library (Settings → Tools): runs the seven scans, shows results and the summary, opens linked results | `modules/tools-library-check.js` |
| Suspicious watches and Missing episode names results: scans and confirmed fixes | `modules/tools-watch-repairs.js` |
| Duplicate watches result: library-wide scan and cleanup | `modules/tools-duplicates.js` |
| Shows split into separate episodes result: audit, per-show repair and undo of episode-id watch rows | `modules/tools-split-episode-repair.js` |
| Films stored without an ID result: scan counts, review list and merge | `modules/tools-identity-repair.js` |
| Watches removed by mistake result: list, selection and restore | `modules/tools-lost-watches.js` |
| Episodes not linked to a show result: fold, dismiss or restore unproven episode-id playstate rows | `modules/tools-playstate-aliases.js` |
| Wipe data (Settings → Tools → Wipe data): tick boxes for watch history, watchlist, and sync history/logs, plus full factory reset | `modules/tools-wipe-data.js` |
| Auth, session, tokens | `modules/auth.js` |
| Guided first-run setup (`/setup`), account-claim form wiring, Finish Setup sidebar reminder, Settings resume banner and navigation | `modules/onboarding.js` |
| Initial outward-sync sidebar chip (opens `/initial-sync`), authenticated progress reads, shared destination markup and inline Continue sending / Retry held / Recheck | `modules/initial-sync.js` (core graph through status indicators) |
| Dedicated Initial sync page (`/initial-sync`): Settings Sync Tools shell (nested `details.sync-tool-details` rows, help column), expandable title samples with in-page Fix match / Fix watch date (no links off the page), Refresh | `modules/initial-sync-page.js` (status route module) |
| Dashboard import card for a signed-in user after the administrator imported their history: per-source counts, note of possible rewatches or duplicates not imported, Dismiss (`GET /api/dashboard/import-summary`, `POST .../dismiss`); started and stopped with the status indicators | `modules/dashboard-import-card.js` (core graph through status indicators) |
| Setup goals, editable import suggestions, and optional destination review (collapsed by default) | `modules/setup-migration.js` |
| Setup step rendering: Media Servers (Settings-style server cards and editor), metadata, Plugins, Connections (Seerr and the borrowed Tautulli live card), Import & sync (borrowed One-time imports), options and review | `modules/onboarding-sections.js` |
| Setup Import & sync Manual Watch review modal (lazy-loaded; Confirm/Dismiss without leaving `/setup`) | `modules/setup-manual-watch-review.js` |
| Setup encrypted backup configuration and shared remote-destination form | `modules/onboarding-backups.js` |
| Registry-driven setup tracker cards, per-provider authorization flows, import choices and parallel import requests | `modules/onboarding-trackers.js` |
| Debug/diagnostic logs & telemetry export | `modules/logs.js` (categorization, local time formatting, export) |
| Server Logs renderer, snapshot pause, follow, filtering and refresh lifecycle | `modules/logs-viewer.js` |
| Connection label formatting | `modules/settings.js` |
| Shared settings modal, picker, and card-grid primitives | `modules/settings-ui.js` |
| Media-server and metadata-provider settings cards/modals | `modules/settings-services.js` |
| Unified multi-server Settings UI (server cards, Add Media Server picker, Plex multi-server OAuth picker, per-server edit modal) | `modules/settings-servers.js` (imported by `modules/settings-services.js`) |
| Server-named source badge (Manual Watch review cards) | `modules/server-source-badge.js` (imported by `modules/manual-watch-review.js`) |
| Manual Watch review card exit animation after Confirm or Dismiss | `modules/review-card-exit.js` (imported by `modules/manual-watch-review.js`) |
| Per-server Plugin & webhook section in each Emby/Jellyfin server editor (plugin status, update notice, Recheck, webhook URL, shared webhook secret, setup guide) and the Plex Notifications note | `modules/server-plugin-webhook.js` (imported by `modules/settings-servers.js`) |
| Fast Local-Network Sync and Mirror switches of a media server, Mirror preview dialog and waiting note | `modules/server-sync-switches.js` (imported by `modules/settings-servers.js` and `modules/plex-shares.js`) |
| Plex shares in the main Plex server's Configure (other servers on the account, tick-to-add libraries, per-share settings, Shares row) | `modules/plex-shares.js` (imported by `modules/settings-servers.js`) |
| Multi-server normalization, disambiguation labels/tooltips, app links, and dispatch target states | `modules/server-disambiguation.js` (core graph leaf helper, preloaded in `index.html`) |
| Personal Rating Sync settings, provider directions, status polling, and manual actions | `modules/rating-sync-settings.js` |
| Anonymous daily check: Settings → General → Privacy switch, exact payload, and the one-time question | `modules/install-check.js` |
| Flat settings routes, landing list, sidebar, help panels, and clean path routing (`/settings/media-servers`, `/settings/sync`, etc.) | `modules/settings-shell.js` |
| Old Settings anchor aliases for merged or renamed boxes | `modules/settings-anchors.js` (imported by `modules/settings-shell.js`) |
| Minimal Settings rules for a signed-in user (`role: "user"`, html class `user-role-session`): allowed sections, whether their own Emby/Jellyfin cards show the Plugin & webhook section (`ownWebhookSetupAllowed()`, html class `own-webhook-user` from `needsOwnWebhook` in `/api/auth/status`), and the "Linked by your administrator" Emby/Jellyfin panel. Pure, no imports; used by `settings-shell.js`, `settings-services.js`, and `server-plugin-webhook.js`, unit-tested in `test/userRoleSettings.test.js` | `modules/user-role-settings.js` (core graph) |
| Shared `state` and `elements` objects | `modules/state.js` |
| Global app event wiring | `modules/app-events.js` |
| Settings-page event wiring (logs, admin login/webhook secret, import, backups, maintenance tools, sync controls, user management), loaded with the Settings route | `modules/settings-events.js` |
| Media-detail modal click delegation (cast/trailers/poster edit/watch actions/card navigation) | `modules/media-detail-events.js` |
| Shared copy for the Plex historical watched-sync setting (setup wizard and each Plex server's settings) | `modules/plex-history-policy.js` |
| Poster-card three-dot overflow menu (Mark Unwatched / Edit watch date / Fix match) outside the media detail pages | `modules/poster-menu.js` |
| Route-module registry: on-demand `import()` loaders, dependency order, `lazyExport`/`ifLoaded`, shell-module readiness and early click/submit hold-and-replay | `modules/route-modules.js` |
| App startup and routing, shell bindings, page controls | `app.js`, `modules/app-elements.js`, `modules/page-topbar.js` |

For an unowned feature area, create a module when it would exceed 150 lines.
If the owner is [grandfathered](agent-modules.md#grandfathered-files) and no existing
sibling fits, a smaller sibling is allowed. Add each new module to this table.

## Adding a new module

1. Create `public/modules/<feature>.js` with named ES exports.
2. If the module is part of the core graph (needed for the first paint), add
   `<link rel="modulepreload" href="/modules/<feature>.js" />` to `index.html`. A route,
   dialog, or tool module is instead registered in `route-modules.js` (see "Core graph and
   route modules" above) and gets no preload.
3. Import it in `app.js` (or the owning module) and, if it needs app-level functions,
   give it an `init<Feature>(callbacks)` entry point.
4. Add the module to the file map in [file-map-public.md](file-map-public.md) and the relevant
   feature documentation.

### Cache-busting version strings

Every local bundle, stylesheet, icon, and manifest reference under `public/` carries the
same `?v=<package-version>` token. A module URL is a module identity to the browser: the
same file imported under two different suffixes is loaded and instantiated twice, so any
module-level state exists twice over. The `assets:check` build guard rejects both bare local
asset references and mismatched tokens, and it checks URLs assembled at runtime as well as
fully literal ones.

Build an icon URL through `platformIconUrl()` in `utils.js` rather than writing the path
inline, and never render an icon URL that arrived from the server or from a persisted cache.
Markup held in `localStorage` outlives the release that produced it, so a stored URL pins an
old asset version indefinitely; rebuilding the markup from the platform target keeps every
reference on the current one.

When the package version changes, run `npm run assets:update`. It rewrites every local
reference and its `modulepreload` link in `index.html` together, so the whole app keeps
referring to one URL per module. Do not hand-bump one import or preload in isolation.

The server compresses eligible API and static responses when the client requests gzip.
`index.html` and managed public assets use revalidation rather than a long-lived cache
policy, while the authenticated live-update stream remains uncompressed and carries
`Cache-Control: no-cache, no-transform`. A reverse proxy may be selected by the operator,
but it must not recompress an already encoded response or transform the live stream.
