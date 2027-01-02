<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/plekt_header_logo_dark.png">
    <source media="(prefers-color-scheme: light)" srcset="public/plekt_header_logo_light.png">
    <img alt="Plekt Logo" src="public/plekt_header_logo_dark.png" width="600" style="max-width: 100%;">
  </picture>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.19.0-blue?style=flat-square&logo=node.js" alt="Node version" />
  <img src="https://img.shields.io/badge/Database-SQLite-orange?style=flat-square&logo=sqlite" alt="SQLite" />
  <img src="https://img.shields.io/badge/Docker-Compatible-blue?style=flat-square&logo=docker" alt="Docker support" />
  <img src="https://img.shields.io/badge/Frontend-Vanilla_JS_/_CSS-ff69b4?style=flat-square" alt="Frontend Tech" />
</p>

<p align="center">
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="#which-version-should-i-run">Which version should I run?</a> ·
  <a href="docs/README.md">Full documentation</a> ·
  <a href="https://plekt.net">Website</a> ·
  <a href="https://discord.gg/7ZmEGKcRC5">Discord</a> ·
  <a href="https://www.reddit.com/r/plekt/">Reddit</a>
</p>

---

> **v2.8.0.** Plekt writes watched state and playback progress to connected media
> servers, so **back up first** (Settings → Backup → Local). Report
> issues on the [issue tracker](https://github.com/Lasikiewicz/plekt/issues).

---

**Plekt** is the brain in the middle. Your media servers, Trakt, and Seerr don't talk
to each other - Plekt remembers what you've watched and keeps everyone in sync.

## Formerly Plembfin

The new image and repository names and the `plekt.net` documentation links are checked
before each stable release.

Plekt is the same app with a new name. Existing Docker installs only need to change
`ghcr.io/lasikiewicz/plembfin` to `ghcr.io/lasikiewicz/plekt`, or
`plembfin/plembfin` to `plembfin/plekt`. Keep the same tag, volume, data folder,
container settings and secrets. Do not replace an existing named volume with the
fresh-install example below. Both old image names receive updates until at least
11 April 2027, and will stop being updated after that.

To switch the image:

1. Take a full encrypted backup in Settings → Backup.
2. Change the image name where you set it: the `image:` line in Docker Compose, the image at
   the end of a `docker run` command, or the **Repository** field in Unraid. Watchtower cannot
   move a container to a different image name, so change it in your Compose file or run
   command.
3. Recreate the container: `docker compose pull` then `docker compose up -d`, or remove the
   container (never its data folder or volume) and run the same command again, or select
   **Apply** in Unraid.
4. Sign in and check your history is present and Settings → About shows the version you expect.

The full upgrade guide, with the Windows installer, Node.js and rollback, is at
[plekt.net/docs/upgrading-from-plembfin](https://plekt.net/docs/upgrading-from-plembfin/).

Existing `plembfin.db` databases are kept and used; fresh installs use `plekt.db`.
All `PLEMBFIN_*` environment variables remain accepted; a nonblank `PLEKT_*` value
wins when both are supplied. The old `X-Plembfin-Webhook-Secret` header still works;
new integrations can use `X-Plekt-Webhook-Secret`. Existing sign-in cookies,
browser preferences, provider device ids, backup folders and API routes retain
legacy identifiers so upgrades keep their state. Existing provider connections
may still appear as Plembfin in the provider's device list; new connections on a
fresh install identify as Plekt.

Old backups still restore, list and prune. New backups use Plekt names and cannot
be restored by older Plembfin builds. The Windows installer is designed to upgrade
in place and move `%ProgramData%\Plembfin` to `%ProgramData%\Plekt`; its real upgrade
check is still pending. Existing Unraid installs keep their current appdata path.

## The hub

<p align="center">
  <img src="docs/plekt-hub.svg" alt="Plekt sits between Plex, Emby, Jellyfin, and Trakt (two-way watch state sync) and TMDB, TheTVDB, Fanart.tv, OMDb, and Overseerr/Jellyseerr (metadata and requests flowing in)" width="100%" />
</p>

None of these talk to each other - they all talk to Plekt.

- **Remembers** every watch, once, locally in SQLite
- **Syncs** watched/unwatched state across multiple owned and friend-shared Plex, Emby, and Jellyfin servers plus Trakt and Simkl under one canonical history, and preserves resume progress when a watched-state notification repeats during a rewatch
- **Monitored libraries** - Expand a server under **Settings → Media servers** and open **Libraries** to choose which Plex, Emby, and Jellyfin libraries take part in watch sync. Fresh installs and upgrades start with no libraries selected (showing a banner until configured), and newly added libraries remain unselected until opted in. The setup wizard asks for them on its **Media servers** step before you continue.
- **Multiple episode copies** - Watch sync looks for matching copies across selected Emby and Jellyfin libraries, including separate HD and 4K libraries. Scheduled catch-up can mark a missed copy when Plekt already has a matching watch.
- **TV season cards** - Completed seasons display **All X Watched**. Current rewatch progress appears on a separate line.
- **Enriches** with posters, cast, episodes, and ratings from TMDB, TheTVDB, Fanart.tv, and OMDb
- **Connects** to Overseerr/Jellyseerr for requests and availability

---

## Key Features

- **Multi-server sync** - Connect multiple owned and friend-shared Plex, Emby, and Jellyfin servers per user from **Settings → Media servers** (`+ Add Media Server`). Each row shows the platform icon, server name, address when available, and status. The main Plex server also shows how many shares are connected. Expand a server to see its connection details and settings. Each user connects one Plex account and can add its other owned and friend-shared servers by ticking their libraries under the main Plex server's **Shared Libraries**. Each server has its own sync role (**Two-way** by default, **Plekt reads from this server only**, **Plekt writes to this server only**, or **Monitor only**), monitored libraries, local pacing, Plex historical-sync, Continue Watching / Next Up mirroring, and Seerr availability settings, with per-server targeting in Force Sync and Rating Sync Films and shows that share a name but have different IDs are kept apart when watches sync between servers, and an item Plekt cannot tell apart is left unchanged.
- **Canonical sync** - Seamless two-way sync keeps watched state aligned across every connected app with intelligent auto-reconciliation
- **Full Sync wizard** - A resumable, step-by-step wizard in **Settings → Sync → Sync Tools → Full Sync**: choose servers and libraries (with an optional Plekt backup), scan each selected server in parallel (one library at a time per server), pull watched items Plekt lacks into Plekt and lock in match fixes on **Pull in**, then advance to the separate **Review** step to decide conflicts and approve every write (the Review summary shows writes per server and warns that Push out writes to all media servers), then **Push out** applies only what you approved to every copy on the servers (it will not start if nothing is approved). The Summary lists what was written, what was skipped and each issue with a fix: Retry failed writes (safe repeats only), Fix in Plex/Emby/Jellyfin/Silo, or Decide on Review. Full Sync tracker delivery is off. A queued Simkl watch pauses if its local record disappears. Older pending wizard updates are checked for matching receipts without resending. Changing legacy Plex credentials requires a fresh transfer review. A Plex correction stops if the target IDs changed or the match lacks an approved ID. Full Sync and initial transfer recheck local watches after reading the destination. A new run starts from the previous scope, a stage with nothing to write needs one Continue, a run survives restarts and a left-menu indicator above Sync - Idle resumes it; items that couldn't match are listed once per title with the reason and a link to the Check my library result that fixes them.
- **Force Sync for one title** - From a movie or show page, send Plekt's watched state to one app or all of them, or import watched state from them, with season choice and live progress. Title pushes finish local media servers before draining a paced, retrying Trakt queue. The library-wide Legacy Force Sync box was removed: use **Full Sync** for missing watches, **Advanced merge or overwrite** for one server's resume positions or unwatches, and **Compare with Plekt**, then **Only send to Trakt**, on the Trakt card for missing Trakt plays
- **Silo watch sync** - Connect Silo with a Full access key made by the Silo admin, or with your own limited key plus a webhook, then select movie and TV libraries. Finalized playback recovery uses `admin:monitor:read` on the main API key or a separate monitoring key. Full Sync retries slow Silo item reads and records timestamped resumes without treating missing progress as a clear. Silo writeback requires its timestamped webhook. A confirmed watched flag does not guarantee that Silo preserved the original watch date. Failed Silo writes are retried in the background, restore issues offer **Retry on Silo**, and a watch-history restore replays to Silo (its full wipe does not clear Silo). An unwatch made in Silo while Plekt sends an older watch is kept when Plekt can detect it ([support matrix](docs/support-matrix.md#silo)). Queued tracker writes are checked against the source profile's monitored libraries. Seerr availability checks cover Plex, Emby and Jellyfin. See the [Silo setup and capability limits](docs/settings.md#silo-watch-sync) for watched state, resume and history import.
- **Instant state restoration** - Automatically synchronizes watch history to newly added media and rebuilt server libraries
- **Titles without provider IDs** - Plekt keeps separate watch dates and resume points for titles such as 東京 and 京都 or Bão and Bảo. [Older backups are converted automatically](docs/backups.md#older-title-keys).
- **Cross-platform resume** - Pause playback on one server and pick up right where you left off on another
- **Watch Now** - Open a title from the server icons on its detail page, including Silo. If an app has the title on several connected servers, choose which server to open.
- **Rewatch** - Plekt rechecks missing episodes when a partial server library fills in during a rewatch, preserving newer plays and resume positions.
- **Dashboard** - Open a Recently Watched poster menu to edit the watch date or fix a match directly from the dashboard. Each show appears once across Now Playing and Up Next, including during a rewatch. Recently Watched keeps the Rewatching banner on the left and the episode count on the right when both appear. Playing or paused shows take priority, followed by part-watched episodes and then queued rewatches.
- **Up Next quick settings** - The dashboard cog includes **Sync Up Next to media apps**, five queue orders, and a separate **Part watched first** toggle. **Closest to finishing** counts released, unwatched episodes in the current season. **Custom** order is saved per account. Mark watched and Clear progress on a part watched card can use the time it was part watched as the watched date.
- **Up Next sync** - Episodes with a future air date appear only when a connected media library confirms availability. Manual pushes use the current server queue, verify post-write native rail readbacks, and report episode membership separately from display order. Rail checks classify each item into one outcome (**Matched**, **Corrected**, **Protected**, **Unavailable**, **Unsupported**, **Conflict**, **Failed**, or **Unverified**), preserving genuine playback progress, explaining intentional exclusions (user dismissals, dropped titles, and later watched seasons), earlier unwatched mid-season episodes, and new-season rules, and never treating a failed fetch as an unavailable episode. Rail refreshes check duplicate episode copies for conflicting IDs, watched state and resume progress. Plex, Emby and Jellyfin receive resume or rail updates only after a successful feed read, while Silo calculates its own Continue Watching rail. The dashboard sync tooltip and the **Synced …** status button's details dialog surface these outcomes and separate display-order notes from the latest push (`GET /api/up-next/report` also provides a read-only cross-app report). Jellyfin rail refresh updates the predecessor's play date while preserving watched state, play count and resume position. Continue Watching removals sync bidirectionally across Plex, Emby, Jellyfin, Silo, and Plekt with live corroboration, durable per-connection retries, and verified newer-play revival while keeping watch history intact.
- **Up Next overrides and Mirror** - Choose **Latest released** or pin a show's queue placement. Preview and opt in to Mirror per app to align display order (without affecting episode membership) and hide dismissed, dropped, or finished items on Plex and Emby; Jellyfin Mirror is order only, and Silo calculates its own Continue Watching rail.
- **Up Next episode selection** - In normal episode order, earlier unwatched episodes take priority over a new season's premiere. Finish the new season's first episode to get episode 2 as the next suggestion. Plekt drops media-app suggestions when the connected libraries confirm the episode is missing.
- **Theme-aware interface** - Dark mode uses Plekt's logo green for navigation and settings accents.

- **Dropped titles** - Drop or un-drop a show or movie from its detail page or an Up Next card’s three-dot menu. History and resume progress stay intact. Dropped-only library/history views and a separate current-title count in Stats make intentional drops easy to find. A completed live play after the drop restores the title; historical imports and played flags leave it dropped. Drops sync both ways with Trakt (shows) and Simkl (shows and movies), with safe list restoration on un-drop. Failed writes retain their intent and retry after an hour; a new explicit action retries immediately. Overlapping event and scheduled runs cannot send the same action concurrently, including across processes.
- **Rewatch tracking** - Full multi-watch history logging with smart deduplication that preserves authentic repeat viewings
- **Show rewatch** - Watch a TV show, one season, or the episodes from a chosen episode onward again. Selected Plex, Emby, Jellyfin and Silo servers are marked unwatched, your Plekt history and Trakt plays are kept, and Stop restores the episodes that were watched before. Use the episode card's three-dot menu to rate an episode, update its watch state, or edit its watch date. During a rewatch, choose **Mark Rewatched** to record a pending episode manually. Later plays appear as **Rewatched** in the episode's watch history. Wiping Watch History cancels remaining rewatch requests. Movies are not included, and Simkl is left unchanged
- **Mobile dashboard cards** - Compact lower rows with larger posters; Up Next, Recently Watched TV and Recently Watched Movies start in poster view and have independent toggles for full cards, and history cards expand their details to the right.
- **Phone search** - A search icon on the dashboard and search pages opens the search box under the top bar, with Movies and TV Shows side by side and tabs for Movies, TV Shows, People and Collections.
- **Poster view by default** - Dashboard rows, Movies, TV Shows, Discover, History, Watchlist, Ratings and Playlists open as posters. Switch to full cards and Plekt remembers the choice in that browser.
- **Tablet layout** - The sidebar search stays within the navigation, page controls wrap within the header, and touch-first browsers keep full-size controls in portrait and landscape.
- **Now Playing dashboard** - Real-time playback monitoring with a panel that features part watched and Up Next items around live sessions (configurable from its cog), optional Plekt-authoritative Up Next sync that queues a coalesced provider push whenever the queue changes (to Plex/Emby Continue Watching and Jellyfin Next Up), show-level Up Next dismissals, media-type-aware Watch History, weekly watch activity trends, and recent history; desktop gives the four sections equal height and reserves matching space for their titles and card-rail sliders, while phones show taller, wider featured Up Next cards with larger posters. Clearing a part watched item on Plex, Emby or Jellyfin clears the other servers' resume positions too; Plex's per-minute check also catches cleared resume-only items and pending watched-flag reviews when their notifications are missed.
- **Sync Activity hub** - Needs attention groups failures by connection and cause and explains what to fix before retrying. Open Details for the original response. In progress shows active jobs, scheduled retries and automatic tracker checks. Simkl holds explain which watches are awaiting confirmation and which extra copies you can clear without deleting history. History keeps searchable activity by movie/show, with all resume checkpoints and destination results preserved behind each row, clear reasons for skipped destinations, unresolved cross-platform matches with per-item Fix match actions, targeted retry for actual failed destinations (only the newest unresolved result per movie/episode is retried, individually or all at once as a background job that survives closing the tab; expected missing-library skips are excluded), show-wide Fix Match and retry-all controls for Trakt mismatches, dismissal of current sync issues while retaining history and audit logs, compact tracker warnings with direct Simkl and Trakt history links, blocked-restore repair grouped by show with Fix Match and skip controls, and downloadable group logs
- **Sync Activity retention** - Activity rows and retry and dismissal information remain available; recognized raw request and response body fields in debug data are trimmed after 90 days.
- **Background-friendly activity** - Sync Activity skips its periodic refresh while the browser tab is hidden and refreshes on return when the view is active and unpaused.
- **Initial watch-state sync** - After confirming an initial sync for a new server, follow its live progress or cancel it in **Settings → Media servers**. The **Currently syncing** panel in Sync Activity links directly there.
- **Rich analytics & stats** - In-depth all-time and period reports, top shows, and platform playback distribution; same-title shows with conflicting provider identities retain separate rankings and artwork. On desktop, the top-ten leaderboard and monthly activity chart use the available page height
- **Server Logs controls** - Pause live updates, follow the newest entries, or filter text within a category. Service tabs show entries for Plex, Emby, Jellyfin, Trakt, Simkl or Silo across every category. Scrolling up stops following; Download Logs exports every category for a range you pick (last hour, 6 hours, 24 hours, 3 days, or all kept logs).
- **Playback detection cadence** - Set up plugins/playback webhooks for prompt updates. Plekt checks for missed activity every 5 minutes while idle to reduce background requests, then every 10 seconds once playback is detected. While a dashboard is open, Emby and Jellyfin servers that sent this Plekt no plugin or webhook event in the last 7 days (such as servers shared with you) are checked every 30 seconds instead. When such a server runs Plekt plugin 0.1.3 or later, Plekt pulls your own playback events from it with your sign-in, so playback shows within seconds with no setup by the server owner. Emby pause and resume events keep the Now Playing card current between session checks. Jellyfin plugin 0.1.3 relies on session polling for pause and resume. **Settings → Media servers** shows which path each such server uses: **Plugin - Connected**, **Plugin installed by owner - update needed**, **Plugin feed turned off by owner**, or **Polling** (**Checking plugin...** for a moment after Plekt starts). The dashboard refreshes separately every 10 seconds.
- **Webhook delivery test** - Use **Test** in the setup guide inside an Emby or Jellyfin server's **Plugin & webhook** section under **Settings → Media servers** to check whether marking an item played reaches Plekt. This works with the Plekt plugin, Emby's built-in webhooks, or the Jellyfin Webhooks plugin. The test records and syncs nothing, then offers to unmark the item and explains the likely cause if nothing arrives. A mark that arrives through the plugin event feed passes too, but the result says so, because the webhook itself was not tested.
- **Personal media organization** - Save movies, shows, and episodes to a watch list or playlists (optionally synced two ways to Plex, Emby, and Jellyfin, or filled automatically from genre, original language, year, and watched rules, with TV playlists holding the next episode of each show, and watched items removed if you choose), and rate them from their media pages; episode ratings use one canonical show/season/episode identity everywhere
- **Cache-first media detail pages** - Reuse the latest local history snapshot on reload so known artwork, summaries, watched rows, and watch dates stay visible while provider metadata refreshes; cast profiles switch between Movies and TV Shows with boxed Year and Genre filters, and center the portrait and profile details on phones; pages without actions hide the empty action row while keeping the page title visible; on phones, the Options menu stays beside the detail title; metadata, availability, service links, and ratings share a table on every screen size
- **Paged media libraries** - Movies and TV Shows fetch the next batch before you reach the bottom and prioritize posters approaching the viewport while keeping existing cards on screen, preserve separate titles when poster artwork is shared, and show a loading indicator while fetching; Posters only expands a selected card in place at the current poster size, with details beside the poster on phones; Next Airing shows the TV library as a dated list; saved TV pages revalidate after 30 minutes when reopened
- **Season navigation** - Show pages open the latest regular season at the top; season links select the requested season, with Season 1 opening at the page top and other seasons scrolling into view after loading.
- **Per-show episode order** - Choose Aired, DVD or any other order TheTVDB lists for a show from its Episode order menu, and review, save, replace or remove DVD-to-aired episode links. Manual episode actions use the selected order, and watches and resume positions retain verified aired identities in storage and outgoing writes. A server that does not have the show or the episode is skipped, and the watch is kept. Up Next displays the selected order with its label. The show page preserves the selected-order watched mapping when dashboard history refreshes. Review decisions refresh displayed watch state, and older unwatched snapshots cannot hide a newer confirmed watch. Detail-page Force Sync checks and translates every imported episode before saving watches. Conflicting earlier history enters Manual Watch review, where an administrator can compare episode identities and confirm a repair after a local backup. Simkl cannot confirm episodes in a non-Aired order, so those shows are not sent to it.
- **Personal Rating Sync** - One-toggle, two-way rating sync with connected Plex, Emby, Jellyfin, Trakt, and Simkl accounts through an isolated durable queue, with Plekt as the conflict authority; Simkl uses stored library-check observations and holds unsafe rating writes. Scans missing at least two ratings and over 20% of a provider's rated baseline pause for review with approve/dismiss controls that preserve ratings until approved
- **Plex Watchlist Sync** - One-toggle, two-way sync between Plekt and the Plex account watchlist, with safe first-run union, durable retries, a Sync now action, and a plain-language explanation of anything Plex refuses
- **Upcoming episodes calendar** - Air dates for upcoming and past episodes. The selected month loads from local schedule data first, then adjacent months fill in as you browse. Same-day episodes are grouped by show with a View more control.
- **Private calendar feed** - Subscribe from a calendar app to upcoming episodes, movie release dates or both for titles in your library; both are selected by default, and the **Subscribe** button on Upcoming generates or revokes the private URL
- **Discover hub** - Personalized recommendations from your watch history plus cached trending, now-playing, airing-today, and genre feeds paint immediately from saved data, exclude titles you have already watched, and refresh live through the update stream with direct TMDB detail navigation; cards match the width used on other media pages
- **External tracker sync** - Trakt and Simkl use device authorization and encrypted tokens, with independent connection/import controls and a **Two-way** or **Import only** choice for each tracker; with Import only, Plekt reads from the tracker and never changes it. Trakt preserves per-play history and translated episode mapping; show replacement preserves Trakt-only plays or refuses conflicting targets before writing
  Simkl uses explicit user/media-event checks, persisted activity cursors and baseline/delta observations, with durable watched writes confirmed by provider readback. Unsafe baseline observations stay available to explicit full-sync previews without filling Sync Attention; unsafe new deltas remain visible for review. Eligible concurrent writes share batches of up to 100 with a quota reserve. Plekt rechecks held Trakt and Simkl watches automatically every six hours and clears the hold when the tracker confirms the exact item and watch date. Unconfirmed writes stay held without automatic resend. Ratings that could create watched/list state, unresolved anime/special identity, list-destructive unwatches, paid rewatches and automatic absence reconciliation remain blocked. Plekt retains its full local history independently of provider limits.
  **Watch updates on hold** in Sync Activity groups updates by movie or show and identifies each tracker. **Check watch status** checks the trackers and shows how many updates are still on hold. Plekt clears stale unsent Trakt unwatch entries when local records confirm that the same unwatch already succeeded. **Cancel selected updates** removes the updates for selected titles from the queue and preserves local and tracker watch history. For alternate-order episodes skipped by Simkl, **Review Simkl updates** on the show matches each skipped watch by title and air date and sends only the selected watches that match exactly one Simkl episode with the same aired numbering.
  **Retry failed** on a Sync Activity item shows what failed and what Plekt will retry. The popup stays open and shows the retry result and any app errors. A Simkl update that was never sent because the watch arrived without IDs is queued again for the next Simkl batch.
  Bulk manual watched actions gather Simkl writes into chunks of up to 100, independently of LAN concurrency, and queued captured intents gather up to 100 per run with individual watch-row outcomes. Single watches remain immediate. Batch preflights respect the known quota reserve; failed or invalid preflights save a hold until quota reset, surviving restarts. Four requests apply per chunk; unrelated sequential watches can form separate chunks. Manual full sync requires a one-hour item preview with deselection, fresh-state rechecks and a verified backup. First-run selected history imports start on Continue without a separate preview approval, retaining the backup and freshness guards. Selected imports propagate to their listed media-server destinations; dates already on a destination are preserved. Simkl selected sends show request estimates and retain the quota reserve. Sends audited as missing from Simkl's current progress remain held for review and skipped by later previews. Incremental checks read a separate ratings delta only when rating activity changes, so rating-only edits and explicit clears are captured. After first-run imports finish, the add-only initial outward pass exposes per-destination progress and remaining or held items above Sync / Idle.
- **Plekt Companion (server side)** - Connect browsers for the Plekt Companion extension, which reads Netflix and Prime Video history. Each browser has its own token that can be revoked. Uploads are matched to films and episodes and added to your watch history, without duplicates of watches Plekt already has. Watches from the last 3 days also go to your media servers, Trakt and Simkl; older ones stay in Plekt, after a backup. Anything unclear waits on the Companion review page, where you can approve it, choose a match or dismiss it. While an import of a service runs, its page shows the steps, how far each one is and the reason for any wait. The list opens by itself when that import is finished. Tabs separate the questions, and titles you started but may not have finished have their own tabs for films and TV. Download the extension from the [latest Companion release](https://github.com/Lasikiewicz/plekt-companion/releases/latest)
- **Seerr integration** - Discover and request movies and TV shows directly from detail pages, your watchlist and the Discover menu via Overseerr or Jellyseerr. You see how many requests you have left, can ask for specials when Seerr takes them, and can choose the server, quality profile, folder and tags when your Seerr account may. Pages show whether a request is awaiting approval, approved, downloading or failed, per season and separately for 4K, and the reason when Seerr refuses. The **Requests** page lists what you asked for and lets you cancel what is still pending; who manages requests on Seerr also sees everybody's there and can approve, decline and retry. When you finish the last season your library has and the next one has started airing, Plekt offers to request it (each user can turn that off). You can also report a problem with a title to Seerr. Other Plekt users can share the administrator's Seerr, each requesting as their own Seerr account (a reverse proxy in front of Seerr has to forward the `X-API-User` header). Opening Settings skips automatic Seerr capability requests
- **Movie collections** - Explore related franchise entries, sequels, prequels, and spin-offs from movie detail pages and collection search results
- **Direct server deep links** - Quick one-click links to jump directly to any title in Plex, Emby, or Jellyfin, including from the App Used badges on part watched dashboard cards. On Android, Plex, Emby and Silo movies and shows open in the installed app, or in the browser if the app is missing. On iOS, enable **Open in Plex app** or **Open in Silo app** in Appearance. Silo uses its active server. Choose **Open in browser** to use the configured server.
- **Automated backups** - Built-in daily local backups with optional scheduled remote backups to Backblaze B2, S3-compatible storage (Cloudflare R2, AWS S3, MinIO, Wasabi, and others), WebDAV, Dropbox, or an external mounted folder; full restores first save a SQLite recovery snapshot, safety watch snapshots survive at least seven days, and older full backups can restore past a keyless tracker cache entry, and interrupted restore fences recover after a three-minute stale heartbeat, while failure notices remain until dismissed
- **Guided first-run setup** - A one-time account claim replaces the old generated-password dead end, followed by a resumable `/setup` wizard that offers enabled watch trackers together, adds metadata, connects media servers, sets up plugins and webhooks, optionally connects Seerr and Tautulli, and tunes watch and Up Next sync. Continue on Import & sync starts an add-only initial outward pass after selected imports finish; its progress chip shows destination counts and remaining items, with interrupted or uncertain sends kept for review
- **Self-hosted & private** - Runs entirely on your own hardware with dedicated SQLite storage and full data ownership
- **Enterprise-grade security** - Hardened with strict Content Security Policy (CSP), scrypt password hashing, rate limiting, cross-site mutation checks, HMAC session signing, and an optional 90-day Remember me sign-in; logout revokes the individual session across restarts
- **High-performance artwork cache** - Fast local caching for high-resolution posters, backdrops, and logos from TMDB, TheTVDB, and Fanart.tv; metadata is warmed in the background as media is discovered or a TV show is rematched so the dashboard stays cache-first
- **Storage optimization** - Compresses large JSON payloads in local SQLite databases and shared metadata caches (showing an Upgrading Plekt progress screen during one-time upgrade compaction), optimizes cached artwork to smaller WebP files in the background, gzips rotated logs, keeps daily database maintenance non-blocking (full file rewrites run only at startup or via `scripts/compact-storage.js`), and provides a Storage Optimization panel under Settings → General → Storage & Cache to inspect disk usage, compact databases, optimize artwork, and recompress legacy backups. See [`docs/capacity.md`](docs/capacity.md) for measured library-scale guidance, container memory sizing, diagnostics, and recovery notes.
- **Comprehensive metadata** - Precision episode titles, season numbering, and air dates from TheTVDB, or season and episode structure from TMDB (a global default in Settings and per show in Fix Match, where stored watches are never renumbered and replacing the show on Trakt is a separate, optional confirmation); choose Aired or DVD order for a show and review DVD-to-aired episode links before new watches are saved; choose and save a poster per season in Edit Images, and use season posters on episode cards when available; season cards and Recently watched automatically look for portrait alternatives when provider artwork would crop heavily; rich cast, trailers, and reviews from TMDB; optional AniDB titles and descriptions for anime you confirm, movies uniquely linked by Wikidata, or shows TheTVDB clearly links, with episode numbering unchanged
- **Unified multi-source search** - Search across your local libraries, TMDB movies/shows/collections, and TheTVDB with local media prioritized. Local and TVDB results remain available if TMDB rejects the configured key.
- **Progressive Web App (PWA)** - Installable directly on iOS, Android, macOS, and Windows with a native app experience

Cached cast, videos and artwork stay available during temporary TMDB failures, with
incomplete metadata retried after five minutes. Air-date checks use the server's local calendar day.

See [`docs/architecture.md`](docs/architecture.md) for how each feature is actually built, and the
[provider support matrix](docs/support-matrix.md) for what syncs with Plex, Emby, Jellyfin, Trakt, Simkl,
Tautulli and Seerr, in which direction, how changes arrive and how you sign in.

---

## Appearance

Open **Appearance** in the sidebar to switch between **Light** and **Dark**. Two checkboxes
below it control artwork: **Card Art** shows each title's backdrop behind its card on every
page, and **Background Art** (on the Dashboard and detail pages) shows the large backdrop
behind the page. Both are on by default; turning one off also stops that artwork loading.
Settings help panels share the background treatment of their main sections. These choices
are saved in your browser and restored when you reopen Plekt.
If browser storage is unavailable, the shell and library view preferences use defaults
and remain changeable for the current session.
On a phone, open the navigation drawer to reach them.
When the sidebar Appearance panel is open, the build/version button appears above the Light/Dark choices; when it is closed, the button returns to the sidebar footer.
The **Hide Links** checkbox hides all project links, including GitHub Sponsors, from the bottom
of the sidebar. This preference is saved with your Plekt appearance settings.

The **Appearance** menu on movie and TV detail pages controls which optional sections,
such as cast, trailers, and reviews, are shown.

The sidebar **Appearance** panel has a **Text size** slider from 100% to 130%. The setting is
saved on the Plekt server, so it applies wherever you open Plekt.

---

## Screenshots

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.jpg">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/dashboard-light.jpg">
    <img alt="Now Playing dashboard" src="docs/screenshots/dashboard-dark.jpg" width="100%" />
  </picture>
  <em>Dashboard showing live playback status and recent watch history</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/sync-activity-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/sync-activity-light.png">
    <img alt="Sync Activity view" src="docs/screenshots/sync-activity-dark.png" width="100%" />
  </picture>
  <em>Live sync status, with any issues that need review explained alongside recommended next steps</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/movies-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/movies-light.png">
    <img alt="Movies library view" src="docs/screenshots/movies-dark.png" width="100%" />
  </picture>
  <em>Full poster grid with search, filters, and sort options</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/up-next-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/up-next-light.png">
    <img alt="Up Next queue" src="docs/screenshots/up-next-dark.png" width="100%" />
  </picture>
  <em>Mixed Up Next queue with resume progress and the episode playing now at the top. Clearing progress updates the shared queue before completing; open dashboards receive live Up Next and Recently Watched updates across devices and browser windows, including the browser marking an item watched.</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/history-tv-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/history-tv-light.png">
    <img alt="Dashboard TV history cards" src="docs/screenshots/history-tv-dark.png" width="100%" />
  </picture>
  <em>Dashboard history cards with episode details beside larger artwork</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/tvshows-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/tvshows-light.png">
    <img alt="TV Shows library view" src="docs/screenshots/tvshows-dark.png" width="100%" />
  </picture>
  <em>TV Shows library with rich show details</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/tv-detail-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/tv-detail-light.png">
    <img alt="TV show detail with seasons and episodes" src="docs/screenshots/tv-detail-dark.png" width="100%" />
  </picture>
  <em>Show detail pages with season cards, episode progress per platform, cast, trailers, and reviews</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/history-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/history-light.png">
    <img alt="Watch history view" src="docs/screenshots/history-dark.png" width="100%" />
  </picture>
  <em>Complete watch log across all connected platforms</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/stats-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/stats-light.png">
    <img alt="Stats summary tiles" src="docs/screenshots/stats-dark.png" width="466" />
  </picture>
  <br>
  <em>All-time play counts, top platform, busiest month, and dropped titles at a glance</em>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/search-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/search-light.png">
    <img alt="Global search" src="docs/screenshots/search-dark.png" width="100%" />
  </picture>
  <em>Instant search results across movies, TV shows, and people</em>
</p>

---

## Getting Started

### Which version should I run?

Plekt publishes three Docker tags, one per release channel. Most people should
just use `:latest` - the guidance below is for anyone who wants to help test fixes
before they're officially released.

| Tag | Branch | Stability | Who it's for |
|---|---|---|---|
| `ghcr.io/lasikiewicz/plekt:latest` (**recommended**) | `main` | Tested, tagged releases only | Everyone. Used by the Docker Compose example below. |
| `ghcr.io/lasikiewicz/plekt:alpha` | `alpha` | Pre-release; queued fixes not yet a numbered version | Testers who want fixes early and don't mind rough edges |
| `ghcr.io/lasikiewicz/plekt:develop` | `develop` | Bleeding edge; every commit, least tested | Contributors and the most adventurous testers |

Each channel shows its own version in the sidebar and **About**, and **Settings → Changelog**
has separate Main, Alpha and Develop tabs. Develop builds
include the current release version and cycle number (for example, `2.0.0 Build 1`). See
[`CHANGELOG.md`](CHANGELOG.md) for numbered releases, and
[`docs/development.md`](docs/development.md) for how the three channels relate.

Tagged releases are also on Docker Hub as `plembfin/plekt:latest` (and
`plembfin/plekt:<version>`), the same image as the GHCR `:latest`. The earlier
`plembfin/plembfin` Docker Hub name is still published alongside it. The `alpha` and
`develop` channels are published to GHCR only.

To run a different channel, swap the `image:` tag in the Docker Compose example below -
everything else about setup is identical.

### Public demo

Try the [public Plekt demo](https://demo.plekt.net/) with `demo` / `demo`.
It runs in an isolated demo mode on a dedicated Oracle Cloud Compute instance;
actions are simulated in the browser, media-provider integrations are disabled,
and the fixed bundled artwork and metadata catalogue is served without contacting
live media or metadata services.
The demo sends `X-Robots-Tag: noindex` and serves a `robots.txt` that disallows crawling;
self-hosted installs do not receive that header.
Each **Force to main** publishes the multi-architecture release image, adds the demo
artwork on top as a `<version>-demo` image (the normal image does not carry it), and deploys
that exact released version to this OCI demo. Portainer is used only for local testing.
If the demo needs a catch-up refresh without another promotion, run the **Deploy Public
Demo** workflow manually from the `main` ref, type `DEPLOY`, and optionally provide an
already-published release version. That deploy-only workflow does not change branches or
rebuild an image.

### Method A: Docker Compose (recommended)

> [!IMPORTANT]
> **Already running Plekt from a Compose file?** Keep your data where it is. If your file says
> `./data:/data`, put `PLEKT_DATA=./data` in `.env` before you use the new file. With `plekt-data`
> Plekt would start empty; your old data stays in `./data` but is not used.

Create a `.env` file with these two lines and your own admin password (never commit it), save the
Compose file below as `docker-compose.yml` beside it, then run `docker compose up -d` and open
`http://localhost:5056`. It pulls the published image, so no local clone or build is needed:

```dotenv
ADMIN_PASSWORD=your-own-password
PLEKT_DATA=plekt-data
```

`PLEKT_DATA=plekt-data` keeps your data in a Docker volume, which is safe on Windows, macOS and Linux.
Compose will not start without this line, so an existing install is never moved silently.

```yaml
services:
  plekt:
    image: ghcr.io/lasikiewicz/plekt:latest
    container_name: plekt
    ports:
      # The left number is the port you open. To change it, change PLEKT_PUBLISHED_PORT below too.
      - "5056:5055"
    volumes:
      # Database, cached artwork and generated config live here. Set PLEKT_DATA in .env:
      #   plekt-data  a Docker volume, for a new install
      #   ./data      only if your Plekt data is already in that folder, so it is kept
      - "${PLEKT_DATA:?Add PLEKT_DATA to .env. New install - PLEKT_DATA=plekt-data. Existing ./data folder - PLEKT_DATA=./data}:/data"
    environment:
      # Host port Plekt is published on.
      PLEKT_PUBLISHED_PORT: "5056"
      # Dashboard login. Set ADMIN_PASSWORD in the .env file beside this file.
      ADMIN_USERNAME: admin
      ADMIN_PASSWORD: "${ADMIN_PASSWORD:?Set ADMIN_PASSWORD in .env before starting}"
    restart: unless-stopped

volumes:
  plekt-data:
```

Sign in as `admin` with that password. This file sets the password for you, so the **Claim account**
screen described for other install methods does not appear.

> [!WARNING]
> **What the first sync writes.** When you press Continue on the wizard's **Import & sync** step, Plekt
> marks watches it knows about as watched on each connected server and Two-way tracker that is missing them. It adds
> only: it does not remove plays or change existing dates. To avoid it, decide before you connect anything:
> - Choose **Start fresh**, or untick a destination under the optional first push, to send nothing older.
> - Set a server's **Sync role** to **Plekt reads from this server only**, or a tracker to **Import only**, and
>   Plekt never writes watches to it.
>
> New plays still sync to every other server and tracker after setup. Back up your media servers first.

Then, in the dashboard:

1. Add a media server (Plex, Jellyfin or Emby) under the setup wizard's **Media servers** stage.
2. Import your existing watch history (see [Importing Watch History](#importing-watch-history)).
3. Check **Sync Activity** to see what Plekt changed and why.

Every optional setting (webhooks, backups, Trakt, extra metadata keys) is listed in the
[Configuration Reference](#configuration-reference). The default quick-start Compose file is
[`docker-compose.yml`](docker-compose.yml) in this repository.

> [!IMPORTANT]
> On **Docker Desktop for macOS or Windows**, use `PLEKT_DATA=plekt-data`, not a folder such as
> `./data`. The file sharing layer that folders use there can corrupt the SQLite database under
> heavy writes (for example a first Trakt sync), which shows up as `database disk image is malformed`.
> To move from a folder, take a full backup in Settings → Backup and download it, switch to
> `plekt-data`, then restore that backup.
> Never open `plekt.db` (or an existing `plembfin.db`) from the host while the container is running. Linux hosts
> are not affected. Docker names the volume after the Compose project folder, so keep that folder's name.

This base example is intended for a local or trusted network. For a remotely reachable
tester instance, use the secure overlay below behind an HTTPS reverse proxy or VPN, and
give each tester an isolated data volume.

> [!TIP]
> Building from a local clone instead (for contributing changes)? Use the dev overlay:
> `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build`.
> This builds your checkout as `plekt:dev`; the default file pulls the published image.

> [!TIP]
> Want a hardened production setup (read-only filesystem, required secrets,
> `COOKIE_SECURE`)? It needs **HTTPS**: put Plekt behind an HTTPS reverse proxy and open that
> address, or you cannot stay signed in. Clone the repo:
> ```bash
> git clone https://github.com/Lasikiewicz/plekt.git && cd plekt
> ```
> Create a `.env` file there with all five values, making each secret with `openssl rand -hex 32`:
> ```dotenv
> PLEKT_DATA=plekt-data
> ADMIN_PASSWORD=your-own-password
> SESSION_SECRET=
> API_KEY=
> WEBHOOK_SECRET=
> ```
> Then start it with the secure overlay:
> ```bash
> docker compose -f docker-compose.yml -f docker-compose.secure.yml up -d
> ```
> See [`docs/hardening.md`](docs/hardening.md) for the full guide.

### Method B: Windows installer

On 64-bit Windows, download the latest
[Plekt installer from GitHub Releases](https://github.com/Lasikiewicz/plekt/releases/latest)
and run it as an administrator. The installer bundles the Node.js runtime and native
Windows dependencies, registers Plekt as a background Windows service, and creates
a Start Menu shortcut for the dashboard.

Plekt stores its database, artwork cache, logs, and backups in
`%ProgramData%\Plekt`. The installer can also create an optional notification-area
companion that shows service status and opens the dashboard, plus an optional private
network firewall rule for access from other devices. The Start Menu also includes a
shortcut for launching the companion later. New installs default to port 5056; the wizard
lets you choose a different TCP port, and upgrades prefill the current port while applying
any new choice to the existing service, firewall rule, and tray links. On first launch,
use the one-time **Claim account** screen if no administrator password was
configured.

Testers running the `alpha` channel can download its matching Windows installer from the
[GitHub Releases](https://github.com/Lasikiewicz/plekt/releases) page. Alpha installers
are marked as prereleases with tags such as `v1.3.1-alpha.1`; the `latest` release remains
the stable `main` installer.

Each alpha and stable build also publishes a formatted GitHub Release with its categorized
changes, safe-start guidance, known limitations, Docker tags, installer status, and project
links. Release notes are generated from the changelog committed with that build.

Uninstalling preserves `%ProgramData%\Plekt` by default. The uninstaller offers a
separate confirmation if you also want to remove the database, cache, logs, and backups.

### Method C: Bare metal (Node.js)

Requires Node.js 22.19.0+, and native build tools if prebuilt binaries for
`better-sqlite3`/`sharp` fail to install (VS Build Tools on Windows, `gcc`/`g++`/`make`
on Linux/macOS).

```bash
npm install
npm start        # local develop build; use npm run dev for auto-reload
```

The local commands default to the `develop` channel. Set `BUILD_CHANNEL=release` or
`BUILD_CHANNEL=alpha` explicitly when testing another channel.

For connected-service testing on Windows, `npm start` must be launched with normal
host network access. An ordinary PowerShell terminal already has that access; when
Codex starts the process, use its approved elevated network-enabled execution path
instead of the restricted sandbox, or outbound Plex/Emby/Jellyfin requests can fail
with `EACCES` even though `http://localhost:5056` is working.

Open `http://localhost:5056`. If you didn't set `ADMIN_PASSWORD`, the app shows a
one-time **Claim account** screen - create the administrator username and
password there instead of looking for a generated password anywhere.

> [!TIP]
> Port `5056` taken? Choose another port with `PORT=5057 npm start` (bash) or `$env:PORT=5057; npm start` (PowerShell).

### Method D: Unraid

The repository includes the Unraid Community Applications metadata in
[`ca_profile.xml`](ca_profile.xml) and [`templates/plekt.xml`](templates/plekt.xml).
Plekt appears in the Unraid **Apps** search after the repository has completed the
Community Applications review process.

Until then, add it from **Docker → Add Container**:

1. Set **Repository** to `ghcr.io/lasikiewicz/plekt:latest`.
2. Map `/mnt/user/appdata/plekt` to the container path `/data`.
3. Map host port `5056` to container port `5055`.
4. Leave `ADMIN_PASSWORD` blank to use the one-time claim screen on a fresh install,
   or set a strong password in the container environment.
5. Start the container and open `http://<unraid-ip>:5056`.

---

## Full Setup Guide

Sign in with the administrator credentials from your installation, or claim a fresh
instance by creating its administrator username and password. Claiming can only be done
once. Plekt then opens the guided `/setup` wizard. You can return to it later with
**Reopen Onboarding** on the Settings → Tools page, and your progress is saved as you go.

Select **Remember me for 90 days** on the login screen to extend that browser's sign-in
from the usual seven days. Signing out revokes the session.

The wizard has ten stages:

**1. Overview.** Review what the wizard configures. Only a tested Plex, Emby, or
Jellyfin connection is recommended, but no server is required to finish; Trakt, extra
metadata providers, webhooks, and backups can be skipped and configured later.

**2. Trackers (optional).** Choose **Two-way** or **Import only** for each tracker you connect. Import only
reads from the tracker and never changes it. For Trakt, select **Connect Trakt**, open the displayed activation page,
and enter the device code. Plekt uses its built-in Trakt app credentials, so no
personal API key or Trakt VIP subscription is required. Leave **Import watch history
from Trakt** selected if you want existing plays imported. Connecting Trakt before the
media servers lets Plekt prefer its earlier watched dates when server dates were
reset by a library rebuild or rescan. Selected history imports start after you press
Continue on the Trackers stage.

Choose **Full Plekt** to import from every connected tracker and media server, including Silo,
or **Start fresh** to import nothing. Edit choices individually. Roles stay unchanged. Verify
Silo writeback to receive watches.

**3. Metadata.** A free TMDB key is recommended, from
[themoviedb.org](https://www.themoviedb.org/settings/api). TMDB supplies posters,
backdrops, cast, episode details, and search; without it some of these are missing. TheTVDB and Fanart.tv work immediately
with built-in shared access; personal keys can be added for higher limits. OMDb and
YouTube remain optional and disabled until you add their keys. Expand a provider row to
enter its key directly in the setup wizard.

**4. Media servers.** Set up and test a server for watch tracking, or skip this step to
mark watches manually. You can connect multiple Plex, Emby, Jellyfin, and Silo servers
and manage them later in **Settings → Media servers**:

- **Plex** - connect your Plex account and tick the libraries to monitor on each owned or
  shared server in the sign-in dialog, or enter a server URL, token, and username manually.
  Each Plekt user connects one Plex account; other servers on that account can be added
  later under the Plex server's **Shared Libraries** or by signing in again. This step also flags disabling Plex's
  "Refresh library metadata periodically" scheduled task (Plex → Settings → Scheduled
  Tasks) - it can occasionally re-match library items during its own maintenance window and
  reset their watched state.
- **Emby** - sign in with the server URL, username, and password to obtain a token, or
  enter an API key and user ID manually. The password is not stored.
- **Jellyfin** - use Quick Connect, sign in with a username and password, or enter an
  API key and user ID manually.
- **Silo** - enter the server URL and a Full access API key, made in Silo under **Admin → Sign-in & Security →
  API Keys**. Choose your profile, then select the movie and TV libraries to monitor. See
  [Silo watch sync](docs/settings.md#silo-watch-sync) for other keys and manual webhook setup.

For each tested Plex, Emby, or Jellyfin server, leave **Import watched status** selected
to bring its existing history into Plekt. Those imports wait for the Trakt import when necessary so the
best available watched dates are retained. Only one connection mode is active for each
server at a time.

**5. Plugins.** Plex watch-state updates are received automatically and need no manual
webhook - this step also flags disabling Plex's "Refresh library metadata periodically"
scheduled task, which can otherwise reset watched state during its own maintenance
window. For Emby or Jellyfin, expand its setup card, follow the provider-specific
instructions, then confirm that the webhook is configured; cards for servers you
haven't connected yet are shown too, so you can read what's involved before deciding.
Scheduled polling continues as a backstop. Silo uses a monitoring key for live playback
updates and skips plugin setup. See the [Webhook Setup](#webhook-setup)
section for the full provider instructions.

**6. Connections (optional).** Expand **Seerr** to enter and test its connection. Connection
details and API keys are checked before they are saved; if a check fails you can fix them or
choose **Save anyway**, and they show as **Not working** until a check passes. The
administrator can also save the **Tautulli live connection** here (Tautulli URL and API
key), which Plekt uses to list Plex users, bring in their Plex history and check Plex watch
reviews.

**7. Backup (optional).** To schedule encrypted local backups, choose a backup time and
retention count, enter an encryption passphrase of at least 12 characters, and select
**Remember the passphrase for scheduled backups**. Scheduled jobs cannot run unless the
passphrase is remembered because nobody is present to enter it.

To add an off-server mirror, expand **Remote destinations** and use the **+** card to pick **Backblaze B2**, **S3-Compatible** (Cloudflare R2, AWS S3, MinIO, Wasabi, and others), **WebDAV** (Nextcloud, ownCloud, Hetzner Storage Box, NAS), **Dropbox**, or an **External / Mounted Folder**. Each destination has a setup guide and a **Test** action. The Dropbox form also includes **Connect Dropbox**. Save and test at least one destination before enabling scheduled remote uploads.

With added users, only the install administrator sets up destinations and schedules. Each user's watch-history backups go to their own folder on every destination (for example `/Plekt Backups/<username>/`). The administrator manages each user's backups and restores from that user's card in **Settings → Users**.

Besides watch history, backups can include ratings, the watchlist, playlists and Up Next choices. The administrator picks these for everyone under **Settings → Backup → Remote → What to include** (all four to start with) and can choose differently for one user on their card in **Settings → Users**; each switch saves as soon as it changes. Restoring a backup replaces each of these with the backup's copy without pushing anything: playlists come back unlinked from media-server playlists, and a restored watchlist waits for **Publish restored watchlist**.

**8. Options.** Choose how app-marked watched flags are dated or sent to Manual Watch
Review, and whether to enable **Sync Up Next to media apps**. In Manual Watch Review,
each pending movie or episode shows its metadata and proposed watch date alongside
clickable date options, starting on **When detected** (the date and time Plekt first saw
the flag), with **Dismiss (mark unwatched)** at the top right and **Confirm
watched** at the bottom right. If a review's server or monitored library is unavailable,
use **Remove review** to clear it without changing watch history or writing to a media
server. Select multiple blocked reviews to remove them together. Confirm and ordinary
Dismiss still require the source to be validated. During first-time setup, Dismiss only leaves
the title out of Plekt and does not touch your server. You can also tick multiple eligible
items (including shows or seasons) and confirm or dismiss them together from the top bar
without a second date pop-up. Up Next sync is enabled by
default; when enabled, Plekt keeps its Up Next queue in sync with Plex and Emby's Continue
Watching and Jellyfin's Next Up. Queue additions, removals, reorderings, and progress changes
coalesce into a background provider push, including when the dashboard is closed. Turn it off to
leave those app lists unchanged; Plekt's own
Up Next view remains available. You can change these choices later: watched flags under
Settings → Sync → **Sync Rules**, and Up Next under Settings → Sync → **What Syncs**. Automatic pushes reuse the shared Up Next snapshot. Saved library
answers survive restarts and stay in use while expired answers are rechecked in the background.

**9. Import & sync.** Review the Trakt and media-server imports you selected. Imports
continue in the background, so you do not need to wait on this page. Trakt runs first;
selected server imports may show **Waiting** until it finishes. The optional one-time Tautulli
and Netflix imports are on this step too; the Tautulli connection they use is set up under
**Connections**.
A Silo import pauses for review only when some matches are ambiguous.
Check each named recipient and fix or exclude blocked destinations. Continue starts server
imports and then sends missing watches. A played Emby or Jellyfin file holding several episodes is imported as each of them. Review **Initial sync results** for destination counts and next steps for held titles in Settings → Sync tools. A media server that finished but still holds titles offers **Leave these out and resume sync**: those titles are not sent to that server until you resolve them.
When connecting another server later, use the **Send watched to servers** box to check counts
before adding watches. This leaves existing plays, dates and progress alone. Signing
back in does not repeat the offer. Merge and overwrite options are available separately
under **Sync tools → Advanced merge or overwrite**.
If Plekt cannot verify an alternate episode order or the tracker account changes before
sending, it holds the affected plays for review.

**10. Review.** Confirm the connection, metadata, webhook, backup, import, and option
statuses, then select **Open dashboard**. A media server is optional; without one, watches
can be marked manually from search. Any skipped item can be completed later from Settings
or the dashboard setup checklist.

After onboarding, set the watched threshold under Settings → Sync → **Sync Rules**. Timeouts and other
rarely needed options appear there when you turn on **Show advanced settings**.
Items Plekt could not identify appear in Sync Activity's **Issues only** view. New media that arrives
already watched in Plekt can be marked watched on the server automatically; see
[webhooks.md](docs/webhooks.md#catching-up-newly-added-media) for the library-add flow.

---

## Webhook Setup

Playback events reach Plekt via webhooks. In **Settings → Media servers**, open an Emby or
Jellyfin server and expand its **Plugin & webhook** section. It shows that server's plugin
status, a ready-to-copy webhook URL that already contains your secret, the webhook secret,
and the setup guide for that server:

```
http://<YOUR_HOST>:5056/api/webhook?token=<your-secret>
```

> [!IMPORTANT]
> Use the full URL with `?token=` for servers that can't set custom headers. One secret is
> shared by all your servers: rotating it from any server card changes every server's URL,
> so update it everywhere it's used.

When an incoming episode disagrees with the stored numbering, Plekt checks the other
metadata source and shows confirmed issues in Manual Watch review as **Fix Match Issue**.
Dismissal lasts until the show's TMDB or TVDB id changes. These notices never change watch
history or media-server state on their own.

**Plex** - no setup required (the Plex card's **Notifications** section explains this and
the Plex task to turn off). Plekt connects to your Plex Media Server's WebSocket
notification channel automatically to capture watched and unwatched changes in real
time, and polls playback progress as a backstop - every 10 seconds while something's
playing, backing off to every 5 minutes while idle.

**Emby** - Install the **Plekt** plugin from the public
[beta releases](https://github.com/Lasikiewicz/emby-plugin-plekt/releases): download
`Emby.Plugin.Plekt.dll`, copy it into Emby's `plugins` folder (`/config/plugins` inside the
linuxserver.io Docker container), then restart Emby Server. Open **Settings → Plugins → Plekt**,
paste the complete webhook address from that server's **Plugin & webhook** section under
**Plekt → Settings → Media servers**, and save. When you have multiple Emby servers, each
server's URL includes a `server=<connectionId>` parameter that identifies the sender.
Use a reachable LAN address or hostname in Docker, not `localhost`, and disable any built-in
Emby webhook posting to the same Plekt server. The plugin needs no Premiere and is tested on
Emby Server 4.10.1.0; other versions are unverified. It is not in Emby's plugin catalog.
Alternatively, use Preferences → Notifications → Webhooks: enable **Playback**:
`Start`/`Pause`/`Unpause`/`Stop` and **Users**: `Mark Played`/`Mark Unplayed`, leave other events
unticked, and enable **Send All Properties**. Use only one sender.

**Jellyfin** - Recommended: install the **Plekt** plugin from the Plekt repository (add
`https://raw.githubusercontent.com/Lasikiewicz/jellyfin-plugin-plekt/main/manifest.json` under
Plugins → Repositories, then install it from Plugins → Catalog) → restart Jellyfin so the plugin loads → open Dashboard → Plugins →
Plekt → paste the complete webhook address from that server's **Plugin & webhook** section
under **Plekt → Settings → Media servers** → save. When you have multiple Jellyfin servers, each
server's URL includes a `server=<connectionId>` parameter that identifies the sender.
The plugin needs no Webhooks plugin. Alternatively, install the **Webhooks** plugin → add a
**Generic Webhook** named `plekt` (a display label; existing webhook names can stay unchanged)
→ paste the URL → enable `Playback Start/Progress/Stop` and `User Data Saved` under
Notification Type, `Movies`/`Episodes` under Item Type → check **Send All Properties**.

**Plugin updates.** Emby and Jellyfin server rows in **Settings → Media servers** show the
installed Plekt plugin version when available. The sidebar shows an update when a connected
server's known installed version is older than the published release. Open the server's **Plugin & webhook** section
to see an available release for that server. Opening Media servers refreshes the loaded plugin
versions at most once every five minutes. After installing an update and restarting the media
server, select **Recheck** there for an immediate check. See the [Plugin Update Guide](https://plekt.net/docs/update-emby-jellyfin-plugin/).

---

## Backup & Restore

Plekt runs automated daily backups; each type has its own schedule, retention, and
manual Back Up Now button.

- **Watch history backups** - snapshots of history, playstates, and resume markers (`data/backups/watch-history`); restoring one only adds missing plays to Trakt and never removes any
- **Full Plekt backups** - gzip-compressed and AES-256-GCM encrypted, includes settings/keys/credentials/history (`data/backups/plekt`; existing `data/backups/plembfin` folders are migrated automatically on startup); restore checks SQLite integrity before import and explains recovery options if the database is corrupt
- **Personal watchlist recovery** - full backups include the local canonical watchlist and sync ledger; restore pauses provider delivery until an explicit publish, while watch-history-only backups exclude it
- **Remote backups** - optional mirrored copies of either type to Backblaze B2, S3-compatible buckets (Cloudflare R2, AWS S3, MinIO, Wasabi, etc.), WebDAV, Dropbox, or an external mounted folder, with per-type schedules and retention settings (Settings → Backup → Remote)

Media and tracker connections remain as configured on the destination machine; reconnect
any that are missing. Restoring history or wiping data rebuilds show progress automatically. Deduplicated history
includes watches beyond the newest 25,000 rows, and watch deletion updates history and
playstate together or leaves both unchanged if it fails.

---

## Importing Watch History

**From Trakt (one-time):** export your Trakt watch history as JSON, then upload it under
**Settings → Connections → Trakt**. Only the history file (`watched-history.json` or
`history.json`) is needed; per-show summaries and collection files from a full export are
skipped because they are not individual watches. Imported watches propagate automatically; use
**Settings → Sync → Sync Tools → Send watched to servers** afterward to check your
servers and add the watches they are missing. A title you are part way through on a server keeps its place.

**Tautulli live connection:** save the Tautulli URL and API key once under
**Settings → Connections → Tautulli - Live connection**. Plekt keeps using it and only
reads from Tautulli: it lists your Plex users at **Settings → Users → Add from server**
and brings in their past Plex history when you add them, and it checks Plex watch
reviews (below). The one-time Tautulli import uses the same connection.

**From Tautulli (one-time):** open **Settings → Connections → One-time imports → Tautulli**,
load the users of the saved Tautulli connection, select one user, preview completed
history, and choose the media-server targets. Possible matches and rewatches stay in
review until decided; the preview and import confirmation follow those decisions.
Plekt creates a local watch-history backup before importing, keeps Tautulli unchanged,
and merges same-day plays already represented by Trakt or another source while
preserving rewatches on different days.
With the Tautulli connection saved, a Plex watched flag waiting in Manual Watch Review closes on
its own when Tautulli logged a completed play of that same item by your Plex account;
the watch is recorded with Tautulli's play time and sent on once to your other servers
and trackers (never back to Plex), like an approved review.

**From Netflix (one-time):** under **Settings → Connections → One-time imports**, upload
`ViewingActivity.csv` from the Netflix personal-information download (Account → Security &
privacy → Download your personal information, then `CONTENT_INTERACTION/ViewingActivity.csv` in
the ZIP). It covers every profile on the account, so tick the profiles you used before the
preview (a single profile with usable titles is selected automatically); trailers and views under 5 minutes are left out. Separate summary boxes show the preview counts, with review instructions below. Blank titles, Netflix's `Unknown Title`
placeholders (including `(Episode N)` suffixes), and episode rows with no show name are skipped
before the preview and its counts. Preview exact TMDB matches (series rows resolve episode titles to season/episode,
stripping Netflix `Season N:` / `Limited Series:` labels), review unmatched titles (episodes
are grouped by show) in selectable cards. Skip is selected by default for review rows; candidate
cards link to TMDB and TVDB search, and movie/show type is shown on each item. Choose matches or
leave rows skipped before committing. Netflix saves watches in batches so other requests can continue. If an import stops, the error reports how many watches were saved; retry the import to add the remainder without duplicates. Choosing a show does not select its episodes: match the
episodes, then select the ones to include; unselected episodes stay skipped. Only episodes in the
CSV are imported. Ambiguous shows use distinct episode-title evidence across the file rather
than popularity or watch year; ties remain in review, and explicit seasons constrain matches.
Titles first released after the watch year are ruled out, combined `A / B` rows import every
segment when each names one episode (allowing show prefixes and filler words to differ;
incomplete or ambiguous bundles stay in review), and a bare `Episode N` beside labelled later seasons is
read as season 1.
Nested series labels and volume labels are supported too. Distinct episode evidence can
identify a spin-off or a longer provider title; search suggestions alone never choose a show.
Episode matching also treats `Grandad` and `Granddad` as equivalent spellings; bundled rows still require a unique match for every segment in the allowed season.
Verified episode aliases recover alternate and censored You Me Her titles and two Peppa Pig bundles,
only when the current TMDB show, episode ID and canonical title agree with the recorded evidence.
Exact original-language TMDB titles and sourced Netflix/producer aliases also recover
translated or differently labelled titles while retaining ambiguous namesakes for review.
Charité at War matches Charité season 2 through the existing multi-title season evidence.
An exact row registry also recovers verified specials and known release-order differences
(the Modi special, Big Al, two LEGO Friends episodes and one SpongeBob bundle). Every target
must retain its recorded provider ID, canonical title and air date; coordinates come from current metadata.
Reversed segment order matches only a unique, complete provider bundle. Explicit CSV episodes
can expose a wrong exact namesake, allowing a recorded Netflix alias to be considered instead.
Choose a show once to rematch its unresolved episodes, with safely linked TVDB titles as a
fallback. Review season suggestions together, skip whole show groups, or skip incomplete rows
in one action; these controls only update the preview until you confirm the import.
Official Netflix report title aliases also help failed searches and colon parsing; they never
exclude an unlisted title or automatically choose a same-named remake.
Plekt backs up history first and queues selected watches for connected
services; Plex follows the historical-sync setting and tracker writes use their configured
spacing.

**Live Trakt sync (ongoing):** Settings → Connections → Trakt → **Connect Trakt**, authorize
with the displayed device code - no Trakt VIP or personal API credentials needed. Once connected,
watched/unwatched state flows both ways every minute, including individual rewatches.
Disable any Emby/Jellyfin Trakt plugins so Plekt is the only Trakt writer. See
[`docs/webhooks.md`](docs/webhooks.md) for how this interacts with other sync sources.

---

## Diagnostics & Logs

**Settings → Logs** has a real-time log viewer: filter by category or by service, download a full
`.log` file, and see web/worker output merged together. Set `LOG_VERBOSE=true` for full
per-request tracing when chasing a specific issue.
Automatic refresh keeps your reading position in older entries and follows new
entries when you are already near the bottom.

**Sync Activity → Issues only** reports current sync failures and unresolved
cross-platform matches with a plain-language explanation and the relevant fix action.
For problems in Plekt's own history, use **Settings → Tools → Check my library**. One button
looks for suspicious or duplicate watches, missing episode names, episodes and films stored
under the wrong identity, shows split into separate episodes, and watches removed by mistake
when a different title was marked unwatched. Checking changes no watches, and each problem found
has actions beside the listed rows. The titles of suspicious watches, duplicate watches and films
stored by title only open the show or film page. Keep or remove individual suspicious and duplicate watches.
A suspicious watch is listed only when removing it leaves the title watched, and each one says what
kind of watch it is, such as added by hand or a duplicate of a synced watch.
Keeping a watch protects it from cleanup and can be undone under Earlier repairs and dismissed items.
Removing one watch asks first and sends the corrected watched state to connected apps.
**Remove all** does the same for every listed suspicious watch, including ones added by hand, or every
listed duplicate watch for TV and films, after one question that counts them. After an action the check
runs again, and a line inside the same result says what was done or what failed.
Match or delete a film stored by title only. Film deletion is local to Plekt and a later
sync can bring the film back. Missing episode names are grouped by show, with Fix Match
available for shows that have a history record.

---

## Configuration Reference

Set these in your system environment or `docker-compose.yml`. A full commented template
is in [`.env.example`](.env.example).

| Environment Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `5056` | Port the web interface and API listen on. |
| `DATA_DIR` | `./data` | Directory for the database, configs, and cached posters. |
| `ROLE` | `all` | Process role: `all`, `web`, or `worker`. |
| `BUILD_CHANNEL` | `release` in Docker; `develop` via local npm commands | Channel marker. Published images bake their channel at build time; local `npm start` and `npm run dev` default to `develop`. |
| `PLEKT_INSTALL_CHECK_URL` | `https://active.plekt.net` | Collector for the optional anonymous daily check (Settings → General → Privacy, off until you turn it on). It sends only the app version, release channel, CPU architecture and three new/weekly/monthly flags, with no identifier or library data. Set to `off` to send nothing from this server. |
| `ADMIN_USERNAME` | `admin` | Default administrator username. |
| `ADMIN_PASSWORD` | _unset_ | Optional bootstrap password. Leave unset on a fresh install to use the one-time claim screen. Settings credentials take precedence after the account is claimed. |
| `API_KEY` | _generated_ | Token authorizing incoming webhooks and API calls. |
| `WEBHOOK_SECRET` | _generated_ | Secret for webhook auth; rotatable independently of `API_KEY`. |
| `SESSION_SECRET` | _generated_ | Signing secret for the session cookie. |
| `PLEKT_CREDENTIAL_KEY` | _generated file_ | Optional external credential-vault key (64 hex chars or base64url). Keep with disaster-recovery material. |
| `PLEKT_PUBLIC_URL` | _none_ | Fixed internet-reachable public origin for provider return links and calendar feed URLs (`http(s)://host`, no path). Calendar feeds otherwise use the browser's current origin; local hostnames and private IP addresses are not shown. |
| `PLEKT_PUBLISHED_PORT` | _none_ | Host port Plekt is published on (5056 in the compose files); shown in the startup log and used by the webhook port advisory, which is skipped when unset. It does not change the port: change the left number under `ports:` too. |
| `PLEKT_MEDIA_AUTH_ENABLED` | `true` | Set `false` to expose manual server setup only. |
| `PLEKT_DROPBOX_APP_KEY` | _bundled public app key_ | Use a different Dropbox app for backup destinations without a per-destination app key. The `DROPBOX_APP_KEY` alias is also accepted. |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS to enable the `Secure` cookie flag and HSTS. |
| `TRUST_PROXY` | _unset_ | Set to `1` only behind one trusted reverse proxy; uses its forwarded client IP for login and API rate limits. Keep direct access to Plekt restricted to that proxy, and preserve the public `Host` header for browser origin checks. |
| `TRAKT_CLIENT_ID` / `TRAKT_CLIENT_SECRET` | _built-in_ | Optional replacement for the bundled Trakt app. Both required together. |
| `LOG_VERBOSE` | `false` | Set `true` for full per-request tracing in Settings → Logs. |
| `FANART_API_KEY` | _none_ | Personal Fanart.tv key for higher rate limits. |
| `TVDB_API_KEY` | _none_ | Personal TheTVDB key for a higher personal quota. |
| `TVDB_PROJECT_KEY` / `FANART_PROJECT_KEY` | _built-in_ | Advanced: replaces the built-in shared project key if revoked. |
| `TMDB_API_KEY` | _none_ | Default TMDB key (Settings takes precedence). |
| `YOUTUBE_API_KEY` | _none_ | Optional key for trailer metadata (Settings takes precedence). |
| `OMDB_API_KEY` | _none_ | Optional key for IMDb rating badges. Free tier: 1,000 req/day. |
| Public website Traks | Fixed in website source | `plekt.net` loads the Traks collector script with its own site key. |
| Public demo Traks | Demo mode only | `PLEKT_DEMO_MODE=1` enables the separate demo site key and collector CSP allowance. Self-hosted installs load no tracker. |
| `PLEX_SERVER_URL` / `PLEX_TOKEN` / `PLEX_USERNAME` / `PLEX_ENABLED` | _none_ | Default Plex values (Settings takes precedence). |
| `EMBY_SERVER_URL` / `EMBY_API_KEY` / `EMBY_USER_ID` / `EMBY_ENABLED` | _none_ | Default Emby values (Settings takes precedence). |
| `JELLYFIN_SERVER_URL` / `JELLYFIN_API_KEY` / `JELLYFIN_USER_ID` / `JELLYFIN_ENABLED` | _none_ | Default Jellyfin values (Settings takes precedence). |
| `WATCHED_PLAYED_SYNC_ENABLED` | `true` | Set `false` to disable watched/played propagation (recording still happens). |
| `CATCHUP_SYNC_INTERVAL_MS` | `900000` (15m) | Frequency of catch-up library scans. |
| `PLEX_UNWATCHED_POLL_INTERVAL_MS` | `60000` (1m) | Cadence of the Plex unwatched-reconciliation backstop poll. |
| `EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED` | `true` | Enables Emby's unwatched backstop poll and permits Jellyfin's per-connection fallback poll. Both polls ignore an unplayed item with a saved resume position. |
| `JELLYFIN_UNWATCHED_POLL_ENABLED` | Unset (automatic) | Polls Jellyfin connections without a recent Plekt plugin webhook. Set `true` to poll every eligible Jellyfin connection or `false` to disable the Jellyfin fallback. The poll requires two `Played=false` observations within the confirmation window. |
| `EMBY_UNWATCHED_POLL_INTERVAL_MS` / `JELLYFIN_UNWATCHED_POLL_INTERVAL_MS` | `300000` (5m) each | Cadence of each fallback poll when enabled. |
| `JELLYFIN_UNWATCHED_CONFIRMATION_WINDOW_MS` | `1200000` (20m) | Window in which Jellyfin must report the same false state twice before the fallback propagates it. |
| `WATCHED_THRESHOLD_PERCENT` | `90` | Playback % counted as watched (50-100). Settings takes precedence. |
| `WATCH_IMPORT_MODE` | `review` | Default policy for app-marked watched flags: `review`, `now`, `release_day`, or `episode_timing`. Settings takes precedence. |
| `PLEX_HISTORICAL_WATCHED_SYNC` | `true` | Whether imports, restores, backdated marks, and library-wide pushes project historical watched state onto Plex. Plex-only; Emby, Jellyfin, and Trakt always receive the original date. Settings takes precedence. |
| `MIN_RESUME_POSITION_SEC` | `60` | Minimum position saved as resume progress (0-3600s). Settings takes precedence. |
| `ACTIVE_SESSION_TTL_MIN` | `5` | Time before an active session goes stale (1-120 min). Settings takes precedence. |
| `OUTBOUND_TIMEOUT_SEC` | `10` | Default outbound request timeout, including the response body (2-120s). |
| `AUDIT_RETENTION_DAYS` | `90` | Days of diagnostic `watch_audit_events` history to keep (0-3650; `0` keeps them forever). Never deletes `watch_history`. Settings takes precedence. |
| `OUTBOUND_PACING_PROFILE` | `standard` | Outbound request pacing: `gentle`, `standard`, or `fast`. Each server's **Fast Local-Network Sync** switch under Settings → Media servers takes precedence for that server once it was changed; only enable `fast` when Plex, Emby, and Jellyfin are all self-hosted on the same trusted local network as Plekt. |
| `PLEKT_DEBUG_OUTBOUND` | _off_ | Set `1` to log per-host outbound request counts once a minute. |
| `PLEKT_DEBUG_CACHE_REBUILDS` | _off_ | Set `1` to log one line per derived-cache rebuild: which cache, how long it took, and which change caused it. |
| `PLEKT_DEBUG_SCHEDULER` | _off_ | Set `1` to log per-step scheduler timing, plus a per-tick summary carrying the real interval between ticks. |
| `PLEKT_PAUSE_SCHEDULED_WORKER` | _off_ | Diagnostic mode: keep real-time provider listeners available while pausing scheduled sync ticks and background-job polling. |

For SQLite tables and persisted application data, see [`docs/sqlite-schema.md`](docs/sqlite-schema.md).

---

## Architecture

Added users receive their own scheduled sync and queued-job processing. Each user should
connect their own Plex account; account sign-in blocks a Plex account already connected
to another Plekt user to prevent shared watch history.
Under **Settings → Users → Add from server**, the install administrator can expand **Show people on your servers**
to create accounts from Emby, Jellyfin or Tautulli (the Tautulli live connection under Settings → Connections) and import each person's watched history.
For Silo, choose a household profile. Plekt creates a key for that member's Silo account, stores it encrypted and selects every library they can see.
This needs your own Silo connection to use a **Full access** key from a Silo admin account; otherwise you can paste a key for them. Unlinking or removing the user deletes the key Plekt created, never one you pasted.
Open the user to change their libraries in **Media servers**, where they can also preview a history import.
If someone uses different names on different servers, select their accounts and enter the same
**Plekt username** on each selected row to create one user.
Set their password on their user card, where **Link Emby** or **Link Jellyfin** also links an existing user to their account and imports its history once. For new Plex plays, use **Link Plex** there to connect their own Plex account;
Plex shows as set up only after a valid link. Plex Home managed profiles get a warning: their
Tautulli history can be imported, but new plays need a separate Plex account that can use Link Plex.
To give a Plex managed user their own Plex account, use **Move a managed profile** on the same page. It copies their Plex plays into Plekt with the real dates,
then marks those titles watched on the new account, where Plex shows them as watched today. The old profile is not changed.
Unlinking Plex also disables that user's Plex sign-in, so the Plex account is free for another user.
An Emby or Jellyfin account that another Plekt user has connected as their own cannot be linked
to someone else, so one user's writes never come back as another user's plays.
To copy watches the other way, open a user's **Options** and choose **Check servers** under **Send history to their servers**.
It shows what is in their Plekt history but missing on each of their servers, then adds only those watches; nothing is removed.
Added users land on their Dashboard and see Account, Media servers (where read-only
admin-linked servers appear in the same list as their own personal or friend-shared servers),
External trackers, Netflix import and Changelog in Settings.
Non-owner Plex Now Playing uses a connected owner's session list on the same server,
matched by user ID; each user's history and writes keep using their own connection.

Plekt runs as a self-hosted Node app (Express + `better-sqlite3` in WAL mode). The
default `ROLE=all` process runs everything; larger installs can split `web` and `worker`
roles against the same SQLite volume. A per-minute scheduler (leased in SQLite, no
crontab needed) handles sync reconciliation, cache maintenance, and nightly backups, with
exponential backoff for offline targets. Large watched-state bursts defer competing
scheduled media/tracker polling while backups and metadata maintenance continue; Plex
notification bursts are coalesced and bounded, including bulk episode fan-out, while
pending items dispatch concurrently across distinct media identities. Every push runs `npm run build` - a syntax check, the
test suite, documentation and JSON validation, an outbound-fetch guard, an asset-version
check, and a clean-directory boot test - before it ships. Personal watchlist delivery uses
its own leased queue, provider ownership ledger, complete-snapshot gate, and failure budget,
so a provider watchlist outage cannot pause watched-state or rating synchronization.

The scheduler automatically recovers interrupted restore locks after three minutes
without a heartbeat, allowing live playback tracking and history recording to resume.

For the full picture - file map, subsystem map, and per-feature references - start at
[`docs/architecture.md`](docs/architecture.md) and the [docs index](docs/README.md).

---

## Development Workflow

Agents start with `CLAUDE.md`. Release procedures keep their explicit
changelog and running-build approvals; read-only workflow prechecks are described in
[Development](docs/development.md#workflow-checks).

```bash
npm install
npm run dev      # auto-reload on http://localhost:5056
```

Work lands on `develop`; `alpha` and `main` only move on an explicit promotion, with
each promotion to `main` becoming one numbered release. See
[Which version should I run?](#which-version-should-i-run) for what that means as a
user, and [`docs/development.md`](docs/development.md) for the full workflow.

Use **"Push all to git"** when every relevant local change and pending local commit
should be included in the develop changelog and published. Use **"Push to git"** when
only the work created in the current chat should be staged and published; pre-existing
local edits or pending commits remain out of scope, and mixed or ambiguous changes
must be clarified before committing.

Changelog content for every branch is generated locally, before each push, from real git
history - never by CI reading GitHub's push event - which also keeps release-process
bookkeeping out of what publishes to `alpha` and `main`.

Each completed local commit also refreshes the ignored `plan/updates.md`
ledger. It lists the unique changelog-ready changes, the committed paths, and the website
guides affected by those paths; later commits update existing targets instead of creating
duplicate entries. The push workflow and **Force to main** use it as their review inventory.

Both promotions preview their changelog entry and wait for explicit user approval before
anything is staged, and both then start the build locally so the release can be checked
before it is published rather than after. Before a **"Force to main"** the release workflow also creates one
concise `releaseMessage` and a `releaseSummary` from Jason's selected changelog suggestions,
then previews the curated summary and complete categorized changelog. The promotion
command requires `--confirm` after that approval, and without it no main release files are
written. A **"Force to main"** additionally refuses to publish a release whose changelog
has lost any earlier release.

The develop pre-push guard verifies that the changelog committed with the push covers
the current user-facing commits; a push with a missing or stale local changelog is
rejected before it reaches the remote.

Every push to `develop`/`alpha` builds and publishes a rolling image
(`:develop`/`:alpha`, plus a build-numbered tag); PRs to `main` build and verify without
publishing - a breaking change is caught before release, not after.

The **Force to main** release workflow publishes AMD64 and ARM64 images, then updates
the Oracle-hosted [public demo](https://demo.plekt.net/) and verifies its release
version. It does not update the local Portainer environment.

The local pre-push gate is never bypassed during promotion. If its test run hits the
known transient failure, the workflow reruns the tests once and retries the push only
after they pass; the retried push must still pass the complete build gate.

---

## Community

- **[Support Plekt](https://github.com/sponsors/Lasikiewicz)** - use the heart below the build in the sidebar footer, beside the GitHub and plekt.net links, to sponsor Plekt and help keep the complete self-hosted application free, private, and maintained. Sponsorship does not unlock features or change roadmap priority.
- **[Discord](https://discord.gg/7ZmEGKcRC5)** - chat with other users, get help, and follow along with development.
- **[r/plekt](https://www.reddit.com/r/plekt/)** - discussions, feature requests, and release announcements on Reddit.

---

## License

Plekt is licensed under the GNU Affero General Public License v3.0. See
[LICENSE.md](LICENSE.md). Version history is in [`CHANGELOG.md`](CHANGELOG.md) (also
shown in **About**).

---

## Thank You

Plekt relies on these third-party services for artwork and metadata:

- **[TMDB](https://www.themoviedb.org)** - movie metadata, posters, backdrops, cast, and TV cast/trailers/recommendations. This product uses the TMDB API but is not endorsed or certified by TMDB.
- **[TheTVDB](https://thetvdb.com)** - TV show names, seasons, episode numbering/titles/air dates, and artwork. Please consider adding missing information or subscribing.
- **[Fanart.tv](https://fanart.tv)** - community-curated poster, backdrop, and logo art used as a fallback. Thank you to everyone who uploads and curates there.

TV show details open the latest season with episodes. Announced seasons without episodes show **TBA** and stay collapsed.
