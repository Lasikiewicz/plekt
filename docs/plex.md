# Plex Integration

Opt-in Up Next Mirror can reorder eligible visible Continue Watching episodes and hide
previously observed items that Plekt actively excludes. The settings preview lists the
proposed changes. A hidden item can return when played again. See [Up Next](dashboard.md#up-next).

How Plekt talks to Plex: three inbound channels (webhook, WebSocket, polling) and
one outbound client. Read [architecture.md](architecture.md) first for the big picture.
What syncs with Plex, in which direction and how you sign in, is in the
[support matrix](support-matrix.md#plex).

## Files

| File | Role |
| --- | --- |
| `server/src/utils/plexClient.js` | Outbound HTTP client - all Plex API calls |
| `server/src/utils/plexConnectionFailover.js` | Per-connection URI ranking, failover on network/TLS errors, and periodic URI refresh |
| `server/src/utils/plexNotificationListener.js` | Real-time WebSocket listener for library watch-state changes and playback frames |
| `server/src/utils/plexWsSessions.js` | WebSocket-backed `PlaySessionStateNotification` Now Playing and playback evidence for shared servers |
| `server/src/utils/parsers.js` | `parsePlexWebhook` / `parsePlexGuids` / `buildPlexMediaFromMetadata` - webhook + metadata normalization |
| `server/src/utils/recentWatchImport.js` | `syncRecentlyWatchedFromPlex` - catch-up watched import |
| `server/src/scheduled.js` | `syncRecentlyResumableFromPlex` - catch-up polling and Up Next source-ledger refresh |
| `server/src/utils/unwatchedStatusPoll.js` | `checkPlexUnwatchedStatus` - fallback unwatched poll |
| `server/src/utils/liveSessions.js` | Polls `/status/sessions` per owned `connectionId` and merges WS sessions for Now Playing |
| `public/modules/help-content.js` | `plexAccountGuide()`, `plexLibraryPickerGuide()`, `plexCredentialGuide()` - in-app setup guides |
| `public/modules/server-plugin-webhook.js` | The Plex card's one-line **Notifications** box (first in the editor): no webhook setup required, and the "Refresh library metadata periodically" warning |

## Configuration

Settings → Media Servers → Plex uses **Connect Plex account** by default. The side guide
covers that account path; opening Optional manual credential setup swaps it to the URL/token
steps. Plekt opens
Plex authorization with a strong PIN bound to Plekt's locally generated device key,
verifies the signed-in account, discovers all accessible owned and friend-shared servers
via `plex.tv/api/v2/resources` (including each shared server's per-server `accessToken`),
and lists every server on the account with its video libraries as checkboxes, so you pick
servers and the libraries on each in one place (owned servers first). A first sign-in needs
at least one ticked library; ticking a library on a server connects that server. On
**Re-authenticate**, connected servers and their current library selections are pre-ticked,
and saving refreshes the sign-in for every connection of the account and applies any library
changes; unticking every library of a connected server keeps it connected with nothing
monitored. The dialog's status endpoint (`GET /api/media-auth/plex/:flowId`) returns each
server's libraries and current `selectedIds` (read with the server's own token through
`utils/plexServerLibraries.js`, the same loader **Shared Libraries** uses; an unreachable
server shows its error and is left out of the save). The save
(`POST /api/media-auth/plex/:flowId/server` with `selections[]`) validates every server's
library IDs before anything is written. Each selected server is stored as an independent `media_connections` row (`connectionId`) with
its own `serverId`, URLs, `ratingKey` space, and encrypted tokens. The resulting short-lived
Plex JWT is refreshed with that private device key before clients receive runtime
configuration. Plekt never sends the private key to Plex. Legacy PIN flows that were
already open before an upgrade can still complete, but every new connection uses strong
PIN/JWT authorization.

Each `connectionId` has its own independent settings: sync role (defaults to
**Two-way** even for friend-shared servers, and can be switched to **Plekt reads from this server only**),
pacing (`Fast Local-Network Sync`), `Sync historical watched items to Plex`,
`Mirror Plex Continue Watching` (main server only), `Include in Seerr` (defaults off
for non-owned/shared servers), and Monitored Libraries.

When a show or movie is in two libraries of a server, for example HD and 4K, Plekt reads every monitored copy
and marks all of them. Plex keeps one watched state for copies it matched to the same title, so Plekt
marks only one of those and Plex counts one play. If a copy cannot be read, Plekt does not take its episodes
for unwatched or missing.

Each Plekt user must connect a distinct Plex account; connecting an account already used
by another Plekt user is blocked. Existing duplicate connections are not disconnected.
Plekt saves each selected server's ownership flag (`serverOwned`) from `plex.tv` and looks
it up for older connections when needed. Only a positively recorded non-owner sign-in may
import unlabelled library played flags as its own when `/accounts` cannot resolve the
username. Unknown ownership and owner connections retain the strict user filter; a `403`
alone never establishes ownership. Server-token refreshes are isolated per Plekt user.

### One Plex account, a main server, and its shares

Each Plekt user connects one Plex account. Once Plex is connected, Plex leaves
**+ Add Media Server**, and a sign-in with a different Plex account (by plex.tv account ID) is
rejected with `PLEX_ACCOUNT_MISMATCH` and a message naming the connected account, both in
Settings and in administrator User Setup. Signing in again with the same account still works
(**Re-authenticate** offers only the account sign-in; the manual URL and token form is only
the first-time fallback, and stays available when media account sign-in is turned off).
The manual-entry rule is a Settings rule only: the server still accepts a manual Plex
section through `/api/config` (config import and restore keep working). Existing data that
already holds two Plex accounts is left alone: either account can still re-authenticate, and
the second account's servers keep their own cards.

Re-authenticating the same Plex account (the sign-in dialog, **Re-authenticate**, or
administrator User Setup **Link Plex**) updates the existing `media_connections` row for each
selected server in place, matched on server (`machineIdentifier`) and plex.tv account ID
(`existingPlexConnectionId()` in `routes/mediaAuth.js`). The connection ID, its settings,
library selection, telemetry, and everything else keyed by connection ID are kept, and the
old row is not disabled. Every other connection of that account, including shares not ticked
in the picker, gets the fresh account credential and, when plex.tv returns one, its fresh
per-server `accessToken` (`refreshPlexAccountShares()`, `refreshMediaConnectionCredentials()`
in `mediaConnectionRepo.js`). A first connect and an upgrade from manual credentials still
create new rows (the manual token becomes a disabled legacy row and is cleared from settings).

The **main** Plex connection is the one shown as the Plex card. Among the account's active
connections, an owned server comes first (unknown ownership counts as owned), then the
earliest connected, then the lowest connection ID (`plexAccountLayout()` in
`server/src/utils/plexAccountLayout.js`, the same order as `PRIMARY_ORDER_SQL`). A share-only
account uses the server chosen in the first sign-in picker until an owned server is added.
If the main server is disconnected, the next one in that order becomes main.

Every other server the account can reach (friend shares and other owned servers, from
`plex.tv/api/v2/resources`) is listed under the main server's **Shared Libraries**,
one group per server ("Shared by Lasikie",
"Your server NAS Plex"). Ticking a library on a server that is not connected yet calls
`POST /api/media-auth/plex/shares/connect`, which verifies the server's `/identity` with its
own `accessToken`, validates the library IDs, and saves a new `media_connections` row (own
`serverId`, URLs and server token, sharing the account credential) together with its library
selection. Ticking again only updates that connection's selection; it never adds a second row.
Unticking every library keeps the share connected with nothing monitored. The main server's
connection summary lists each share and its monitored libraries, for example "Lasikie: 3D Movies,
Anime". Edit the share's sync role, Fast Local-Network Sync, historical watched sync
and Seerr inclusion in its **Shared Libraries** section next to its own **Disconnect**.
`GET /api/media-auth/plex/shares` returns the grouped list; libraries of
servers that are not connected yet are read live, and an unreachable server shows its error
without blocking the others.

### Automatic URI ranking, failover, and refresh (`plexConnectionFailover.js`)

Plekt caches and ranks every connection URI returned by `plex.tv/api/v2/resources` in
this order:

1. Direct local HTTPS
2. Direct remote HTTPS
3. Direct local HTTP
4. Direct remote HTTP
5. Plex Relay

If a request hits a network or TLS failure, Plekt places the failing URI on a 5-minute
cooldown, probes up to 5 ranked candidates via `/identity` (verifying `machineIdentifier`),
and fails over to the first healthy URI. Candidate URIs are refreshed periodically via
`plex.tv/api/v2/resources` every 30 minutes, or every 10 minutes when currently on a
Relay URI so a direct connection can be promoted automatically as soon as it becomes
reachable.

### Friend-shared Plex servers & cloud Watch State Sync

Friend-shared Plex servers enforce stricter permission boundaries than owned servers:

- **No `/status/sessions`, `/accounts`, owner webhooks, or Tautulli:** `/status/sessions`
  and `/accounts` return `403`, and owner webhooks/Tautulli are unavailable. Plekt skips
  `/status/sessions` on shared connections and uses the user-scoped WebSocket
  (`WS /:/websockets/notifications`, `PlaySessionStateNotification` via
  `plexWsSessions.js`) for live Now Playing and playback evidence.
- **Manual watch/unwatch toggles:** toggling watched/unwatched on a friend-shared server
  does not emit WebSocket `timeline` events, so detection relies on Plekt's per-server
  library and unwatched polling (`plexAdaptivePoller.js` and `unwatchedStatusPoll.js`).
- **Clearing resume progress:** on shared Plex connections, `/:/progress?time=0&state=stopped`
  can leave `viewOffset` set, so Plekt clears resume progress cleanly via `/:/unscrobble`.
- **Plex cloud "Sync My Watch State":** Plekt has no special warning banner for Plex's
  cloud sync; multi-server synchronization relies on Plekt's per-server `loopStore` and
  duplicate-watch guards to keep repeated watches and echoes from multiplying.

Non-owner Now Playing uses the active owner's session poll on the same Plex server,
matched strictly by Plex user ID. It requires a connected owner account in Plekt;
the non-owner's own history and write credentials remain in use. See
[Now Playing](now-playing.md) for failure handling and duplicate-account behavior.

For multi-user playback, ensure the player authenticates as the intended Plex account.
Plex's **Network → List of IP addresses and networks that are allowed without auth**
can cause anonymous local access to be treated as the owner. An empty User element with
only Player userID 1 is excluded from Plekt routing. After changing authentication settings,
restart playback through the signed-in account and verify its user ID.
See [Plex's network documentation](https://support.plex.tv/articles/200430283-network/).

Manual setup remains optional; its values are stored in the `settings` SQLite row via
`configStore.js`, and env vars `PLEX_SERVER_URL` / `PLEX_TOKEN` / `PLEX_USERNAME` act as
defaults:

- **baseUrl** - reachable *from the Plekt server machine*, not just the browser
- **token** - an X-Plex-Token
- **username** - which Plex account's watch state to track and write. `admin` or
  `owner` maps to account ID 1; any other name is resolved against `/accounts` and
  memoized (`resolvePlexAccountId` in `plexClient.js`, 10-min TTL, 1-min negative TTL).
  A failed `/accounts` request is not stored as not-found; it only starts a
  15-second cooldown so a retrying poller does not hammer Plex.

`validateConfig` requires all three when Plex is enabled in manual mode. Only one mode is
active: completing account setup removes the stored manual token, while saving manual
setup switches Plex back to manual mode. The username is required, because Plekt uses it to pick
out your plays. To test the connection, open the Plex card under **Settings → Media Servers** and
select **Test Connection** (`POST /api/test-connection`). See
[connection checks](settings.md#connection-checks).

Choose which Plex libraries Plekt monitors in
[Settings → Media servers](settings.md#media-servers-monitored-libraries). Plex "Personal Media"
or "Other Videos" sections report type `movie`, so Plekt lists them explicitly and leaves every
library unselected until saved. Even when a Personal Media section is selected, GUID-less local
items are recorded as local-only Plekt history without TMDB/IMDb/TVDB title guessing or outbound
sync. Each item is recorded once: Plex repeats a completed view-state event every few minutes, and
those repeats add no rows. If you remove the watch in Plekt, that item stays suppressed and later
Plex plays are not recorded until you add the watch again manually (decision 77).

## Auth style

Every Plex HTTP request sends the token as an `X-Plex-Token` **header**
(`plexAuthHeaders`), never a query parameter, so tokens stay out of access logs. The
single exception is the notification WebSocket, whose handshake cannot carry custom
headers - there the token stays in the URL.

## Plex Watchlist Sync

Settings → Sync → What Syncs can enable the separate Plex Watchlist Sync projection.
The Plex adapter (`plexWatchlistClient.js`) uses the account-level Universal Watchlist,
not a selected server library, so it authenticates with the connected Plex account JWT.
It deliberately does not reuse a server token for account operations. Enabling Plex
Watchlist Sync authorizes native reads and writes; Plekt no longer exposes separate
representation or account-write controls.

The account watchlist surface lives on `discover.provider.plex.tv`, not on any
selected Plex Media Server and not on `metadata.provider.plex.tv`. Plex Watchlist Sync
remains account-wide (one projection per `remoteUserId`), automatically deduplicated
across multiple Plex servers connected under the same Plex account. The adapter uses
these endpoints, each confirmed against the live account API:

| Operation | Request |
| --- | --- |
| Read the watchlist | `GET discover.provider.plex.tv/library/sections/watchlist/all` with `includeExternalMedia=1` and `includeGuids=1`, paged by `X-Plex-Container-Start` / `X-Plex-Container-Size` |
| Resolve a target | `GET discover.provider.plex.tv/library/search` with `searchTypes=movies` or `tv`, `searchProviders=discover`, and `includeMetadata=1` |
| Add | `PUT discover.provider.plex.tv/actions/addToWatchlist?ratingKey=<key>` |
| Remove | `PUT discover.provider.plex.tv/actions/removeFromWatchlist?ratingKey=<key>` |

Each detail above is load-bearing, and getting one wrong fails quietly enough to look like
a provider outage:

- The **metadata host** answers the watchlist section with `404 Section 'watchlist' not
  found!`, and the action endpoints with a bare `404`.
- **`includeExternalMedia=1`** matters because most of a watchlist is titles no reachable
  server holds.
- **`includeGuids=1`** is what puts the `Guid` array in the response. Without it every
  entry arrives with no imdb/tmdb/tvdb id and can only be matched on title and year.
- **`searchProviders=discover`** is required; omitting it returns `400 Missing required
  param searchProviders!`. Resolution searches the Plex catalog rather than a server
  library because a watchlist exists to hold things the account does not own, so
  `/hubs/search` on a media server is the wrong question.
- The write parameter is **`ratingKey`, singular**. `ratingKeys` is rejected with `400
  Invalid value provided for ratingKey!`.
- Both mutations are **`PUT`**. `POST` answers `404`, and a `DELETE` does not remove.

The rating key is the account catalog key, which is also the last segment of a
`plex://movie/<key>` guid, and the adapter falls back to that guid when a target carries no
resolved id.

Plex does not publish a stable, fully documented account-watchlist mutation API in the
PMS API reference. Plekt therefore keeps native paths configurable - overriding
`watchlistAddPath` with a template containing `{id}` still substitutes into the path
instead of sending `ratingKeys` - probes
capability before delivery, and leaves the canonical local row intact when the account
or target is unavailable. The initial snapshot takes a safe union and imports Plex-only
additions. A complete later snapshot is required before a missing previously managed
item can be treated as a provider removal.

## Inbound channel 1: webhooks

Plex webhooks (a Plex Pass feature, unavailable on friend-shared servers) POST
**multipart form data** to `/api/webhook?token=<webhookSecret>`. When multiple Plex
servers are configured, Plekt routes incoming webhooks to the matching `connectionId` by
`Server.uuid` (or `?server=<connectionId>`, see [webhooks.md](webhooks.md)).
`parsePlexWebhook` (`parsers.js`) reads the `payload` field and derives the phase:

- `media.play` / `media.resume` / `media.progress` / `media.pause` → `active`
- `media.scrobble` → `completed`
- `user.playrate` (a rating) → `ignored`; rating a title is not evidence it was played
- `media.stop` → `completed` at the watched threshold (90% by default), else `ended`

Plex can mark a play watched in the credits, below that threshold. Once a session has sent
`media.scrobble`, its own later `media.stop` counts as completed at any position, until the next
`media.play` of that item on that player (for 24 hours at most). Without webhooks, the live poller
reads the item's `viewCount` when it first sees a session and again when the session ends below the
threshold. If the count rose, the play is recorded as watched. An older played flag, or Plekt's own
played write, does not count (`plexSessionCompletion.js`, [decision 102](decisions.md)).

Provider IDs come from `parsePlexGuids`, which understands both modern
(`tmdb://`, `tvdb://`, `imdb://`) and legacy agent (`themoviedb`, `thetvdb`) GUID
formats.

Outbound episode matching keeps a connection-scoped, ten-minute identity index. One
series resolution and one `allLeaves` fetch populate the coordinate map for a burst of
sibling episodes, and concurrent callers join the same in-flight lookup. Exact item keys
remain coordinate-specific and TTL-bounded. APIs that inspect current `viewCount` or
container state continue to fetch fresh Plex data instead of treating the identity index
as watched-state authority. When a mutation misses an exact episode, Plekt invalidates
the series index and retries once before reporting the destination skipped.

Two Plex-specific caveats (also in [webhooks.md](webhooks.md)):

- Native Plex webhooks fire only on **state changes** - there is no heartbeat. A single
  `media.play` creates an `active_sessions` row that expires after the active-session
  TTL (5 minutes by default) unless
  another event arrives. Continuous "still playing" tracking comes from the scheduler's
  session polling, not from webhooks.
- Plex **never sends unwatched (unscrobble) events**. The WebSocket listener below
  compensates.

## Inbound channel 2: the notification WebSocket

`plexNotificationListener.js` connects to `ws(s)://<plex>/:/websockets/notifications`
and watches `timeline` notifications for movies (type 1), shows (type 2), seasons
(type 3), and episodes (type 4) from the library section (supporting both array and
single-object `TimelineEntry` payloads). It also takes the item from the `ended` frame of
an `activity` notification of type `library.refresh.items` (the key is the
`Context.key` path `/library/metadata/<id>`). Checked live on Plex 1.43.4: a watched or
unwatched change never sends a `timeline` frame, neither from the API nor from Plex Web.
Plex Web's Mark as watched/unwatched instead produces that `activity` frame, and an API
`/:/scrobble` call produces no frame at all, so the adaptive poller below is what catches
those (see channel 3). These item-refresh frames are rate-limited: a library-wide metadata refresh in Plex sends one per item, so after 50 in a 60 second window the rest of the burst is dropped and one log line says so (timeline entries are never limited; the poller still catches watch changes). Started and updated `activity` frames repeat the same key and are ignored. Show and season changes are expanded to their
episodes so bulk watched/unwatched actions propagate immediately. It is pure transport: reconnect with backoff (3s → 60s), debounce per
ratingKey (2.5s), then hand each changed ratingKey to `onLibraryItemChange` - capped at 2
concurrent handlers, queueing the rest. Show and season containers fan out at most two
episode handlers at a time, and repeated same-state notifications are coalesced for one
minute. A change between watched and unwatched ends that minute, so a second unwatch after a new mark still counts. A notification burst therefore cannot multiply into a provider and database storm
while the current state is being verified.

During a tracked rewatch below the watched threshold, a Plex notification carrying the
item's existing played flag leaves the resume position intact. For an already-watched
item, a library notification can record a rewatch only with playback evidence and a
newer Plex view timestamp. The manual-watch date setting applies to new watched marks.
Config reloads invalidate pending connection attempts, so a settings restart cannot
open a second socket. The pool restarts a socket only when the Plex endpoint or
credentials actually change; an equivalent URL rewrite from failover does not.
Repeated identical socket error and close log lines are rate-limited during a
transient DNS or connection blip. Briefly successful connections retain reconnect
backoff; it resets after a connection has remained open for at least 30 seconds.

Reverse proxies in front of Plex (Cloudflare, nginx, Traefik, etc.) commonly drop an idle
WebSocket after a timeout without ever sending a close frame, leaving a "zombie"
connection that looks open but never delivers another message - and since undici's
`WebSocket` only exposes the plain browser surface (no ping/pong control), there's no way
to probe it directly. An idle watchdog checks every 30s and forces a reconnect if no frame
has arrived for 5 minutes, self-healing a silently-dead connection instead of leaving it
stuck indefinitely.

The callback (`handlePlexLibraryItemChange` in `server/src/scheduler.js`) fetches the
item's metadata via `fetchPlexMetadataItem` and merges it with the notification's own
state fields through `mergePlexMetadataItem` (`plexClient.js`): the notification payload
can arrive without the item's provider `Guid` collection, so the fresher metadata fetch's
identity data is kept while the notification's own live watch-state fields still win.
For an episode, `hydratePlexEpisodeMetadata` then follows Plex's native grandparent
rating key when available and copies the exact series GUID collection onto the episode
before normalization. That prevents an episode's own provider IDs from being sent in
Trakt's series slot, and avoids guessing the series from a short or ambiguous title.
The result is checked for its actual view state. A watched transition is recorded in
Plekt history and propagated to Emby/Jellyfin. An unwatched transition supersedes the
watched state in Plekt and propagates to the other eligible destinations. If a Plex
notification episode unwatch finds no matching item on any configured Emby/Jellyfin
destination, the orchestrator records that no-match result but withholds the remaining
Trakt episode unwatch until the identity/library mapping is reliable. This channel
covers library UI changes that Plex webhooks do not reliably report, including unwatching.
Before a suspected unwatch is sent to manual watch review, Plekt re-fetches the item's
live Plex metadata and confirms that it is still unplayed. This avoids treating a stale
notification or poll result as an unwatch when Plex still reports the episode as watched.
Plex's "Mark Unwatched" clears `viewCount` but can leave a stale `viewOffset` behind, and a
lingering offset alone cannot distinguish that from a fresh in-progress first watch. The
callback only treats a nonzero offset as a real unwatch when Plekt already had the item
recorded as watched; otherwise it is left alone, the same as any other watch in progress.
The same rule applies to an unplayed notification with no offset: Plex sends one when it
adds a new item to the library, so it is ignored unless Plekt holds a watched playstate
or a watched history row for the item (under any matching key). Either transition also bumps the
`nowPlayingRefresh` runtime-state signal (same as the webhook route), which is what tells
any open Plekt browser tab to refresh - see
[now-playing.md](now-playing.md) for how the frontend consumes that signal.

The same socket also carries a `playing` notification type (`PlaySessionStateNotification`),
separate from `timeline`, the instant a session starts, pauses, resumes, or stops (and
periodically while it keeps playing). On owned servers where `/status/sessions` is
available, `onPlaySessionActivity` (wired in `scheduler.js`) pokes the independent
live-session poller to refresh immediately instead of waiting out its own interval. On
friend-shared Plex servers (where `/status/sessions` returns `403` and is skipped),
`plexWsSessions.js` parses those user-scoped `PlaySessionStateNotification` frames directly
and caches `/library/metadata/{ratingKey}` (5-minute TTL) to provide live Now Playing,
progress tracking, and completion evidence. See [now-playing.md](now-playing.md) for how
both paths feed Now Playing.

The listener is started by `server.js` at boot (`startPlexNotificationListener`) and
stopped during graceful shutdown. `probePlexNotificationSocket` runs the same connection
one-shot for the System Integrity Check (`POST /api/test-plex-notifications`), which
proves the full path works - including any reverse proxy's WebSocket upgrade in front of
Plex.

## Inbound channel 3: scheduler polling

The adaptive poller (`server/src/utils/plexAdaptivePoller.js`) catches a manual Mark as
watched from the API or a client that sends no socket frame. It polls every 60 seconds
while the notification socket is connected. When disconnected, it polls every 5 seconds
while active and every 30 seconds when idle. If all watched queries fail, retries back
off from 5 to 60 seconds. Each poll reads playback history and library sections in
pages of 10, stopping when it reaches the last seen time or the end of the results.
Manual marks appear in the section's `lastViewedAt` results. The section list is cached for
an hour, but a saved library selection (a new monitoring revision) reloads it on the next
poll, so a library added and selected while the server runs is polled at once. If a later page fails,
the poller retries without advancing its cursor past the unread marks. A settings save
restarts the poller but keeps its cursor while the connection still points at the same Plex
server (its server ID, or its URL for a manual setup without one), so a mark made just before
the restart is still handled. Only a switch to a different server, or a fresh start of Plekt,
reseeds the cursor from the newest watch without handling it.

Full watched-library scans used by Force Sync and restore page each selected section
in containers of 200 items. A failed section/page rejects the scan; Force Sync records
a scope error and excludes that server rather than treating a partial scan as empty.
Repeated or missing pages advertised by Plex also fail the scan.
Resume section scans use `totalSize` as the total when supplied; a page's `size` is only
its returned count. Without a total, full pages continue until a shorter page arrives.

`/status/sessions` (via `fetchLiveSessions`) is polled per owned Plex `connectionId` for
Now Playing and completed-session detection by the independent live-session poller
(`server/src/utils/liveSessionPoller.js`), not the once-a-minute scheduler tick - friend-shared
connections skip `/status/sessions` and rely on WebSocket `PlaySessionStateNotification`
instead (see [now-playing.md](now-playing.md) for its adaptive interval and how the
WebSocket above pokes it). Every 15 minutes (configurable via `CATCHUP_SYNC_INTERVAL_MS`)
the scheduler's own catch-up sync separately pulls per `connectionId`:

- **Recently watched** (`fetchPlexWatchedItems` → `syncRecentlyWatchedFromPlex`) -
  records watches that never produced a scrobble webhook. History items are filtered to
  the configured username/account ID (`plexHistoryItemMatchesConfiguredUser`).
- **Resumable items** (`fetchPlexResumableItems` → `syncRecentlyResumableFromPlex`) -
  replicates resume positions set on Plex to the other platforms.
- **Continue Watching / Up Next** (`fetchPlexContinueWatchingItems`, called by the
  resumable catch-up pass) - reads Plex's account-scoped
  `/hubs/home/continueWatching` feed, preserving the Plex rating key and account
  context. If that hub is unavailable, Plekt falls back to the existing configured
  library-section scan. The result is recorded in the provider source ledger for the
  unified dashboard queue; it does not overwrite canonical local watch state.
- **Continue Watching removal detection & outbound hide (verified on Plex 1.43.5.11079)** -
  Native `PUT /actions/removeFromContinueWatching` removes an item from
  `/hubs/continueWatching` (and `/library/onDeck`) while keeping `viewOffset > 0`,
  `viewCount`, and `lastViewedAt`. When `upNextSync.enabled` is on, Plekt takes a
  complete inner-hub `/hubs/continueWatching` snapshot (`more === false`) per
  connection, corroborates any disappeared item against `/library/metadata/{id}`
  (`viewOffset > 0`, excluding expired items and Next Up entries), records an
  `item`-scoped dismissal preserving watch history, and hides Plex destinations via
  `PUT /actions/removeFromContinueWatching`. Verified newer positive playback revives
  the item.

Every minute, **unwatched reconciliation** (`checkPlexUnwatchedStatus`) verifies items
Plekt thinks are watched are still watched on Plex, as a backstop for unwatches
missed while the WebSocket listener was disconnected. It also checks up to 30 pending
Plex manual watch reviews per poll by their exact source ratingKey, rotating through
the queue so older reviews are also checked: Mark as Watched followed by
Mark as Unwatched can leave only a review, with no watch row to reconcile. A review is
cleared only when live metadata for that same item is unplayed with no resume position;
watched, resumed, missing, and other providers' items are left alone. A recent outbound
played mark and a review decision made during the lookup still take precedence.
Suspected unwatches are checked against live Plex metadata. A confirmed
mismatch records the unwatched transition in Plekt and propagates it to the other
eligible destinations.

**Tautulli plays settle Plex watch reviews.** A Plex watched flag on its own is never
treated as a play, so it waits in Manual Watch review. When the administrator has
connected Tautulli (Settings → Connections → Tautulli - Live connection), Plekt asks Tautulli
whether that exact Plex item (the same ratingKey) was played to Tautulli's watched
threshold by the Plex account linked to this Plekt user. If it was, the review closes on
its own and the watch is recorded with Tautulli's play time (source `tautulli_import`).
If the same viewing is already in watch history (within two days), the review closes
without adding a second watch and sends nothing. A newly recorded watch is sent on once,
the way an approved review is: to the other connected servers and trackers, never back to
Plex, with echoes from Emby and Jellyfin suppressed the same way. It is not re-sent later.
The review stays pending when there is no completed play, when the only plays belong to
another Plex user or another item, when the play is older than the item's last unwatch
or the last watch-history restore, or when an earlier watch of the item on another date
already exists. It is skipped entirely when Tautulli is not connected, when the user's
Plex account is unknown (no Plex sign-in or Link Plex), or when Tautulli watches a
different Plex server than the user's. Plekt checks a review once when the Plex
catch-up poll queues it, and then, because Tautulli writes a play only when playback
stops, rechecks up to 10 pending Plex reviews every 15 minutes after that poll (each
review at most once per 15 minutes).

The same fallback rotates through up to 30 stored resume rows per poll, including
items with no watch history or pending review. Only positions Plex reported or
successfully received are eligible. A live metadata lookup must confirm both zero
views and zero resume position before a forced unwatch clears the other servers;
a newer local progress update during the lookup cancels that observation.

**Clearing a part watched item.** An item that was never fully watched has no watch
record, only a resume position, so an unplayed notification used to look like "nothing
to undo" and was dropped. The other servers then kept their resume position and the next
resume scan pushed it back to Plex. An unplayed Plex notification (viewCount 0, no
viewOffset) is now an unwatch when Plekt also holds a resume position that Plex reported or
was given (`plexHeldStoredResume`: the stored source is Plex, or the dispatch telemetry
records a successful progress push to Plex), or a provider watched flag still waiting in
manual watch review. A position only another server holds says nothing about Plex and is
not cleared by Plex's empty state. Because the local state may already read unwatched,
this unwatch is forced (`plexUnplayedIsPartWatchedClear`) so it reaches the other servers,
and the pending review is dismissed. Emby and Jellyfin unplayed callbacks follow the same
rule through `embyLikeUnplayedIsPartWatchedClear`. An old imported watch row under an item
whose canonical state is already unwatched does not block the forced unwatch. See
decision 66 in [decisions.md](decisions.md).

## Moving a managed user to a full Plex account

**Settings → Users → Move a managed profile**, for the install administrator only:

1. **Pick** the managed profile and the Plekt user who gets the plays. Plekt reads the plays and shows the latest ones to confirm the person.
2. **Sign in** to the new Plex account and confirm it and its libraries. Share the libraries and accept the invite first.
3. **Check the summary:** how many titles will be marked watched and how many can't be moved. Unclear matches are asked about here.
   One tick box, off at first, also marks the titles watched on the person's other media servers.
4. **Move.** Syncing pauses for that person only. The page can be closed: when everything is sent, the server ends the move and syncing resumes.
   **Continue** and **Cancel the move** appear only if it stopped.

The result lists every title that did not move, with the reason, including doubtful dates and shows that use another episode order.
Stop using the old profile before the move and keep it until the result is checked: Plex deletes a removed profile for good.
Set the new account's own restrictions in Plex. Plex's **Sync My Watch State** is a separate setting that the move does not use.
A setup left part way is kept for 90 days and opens where it was. A title marked watched by hand during the pause is reported as waiting.

Code: `managed-move-panel.js` (requests and stages), `managed-move-view.js` (HTML and wording).

### Reading a managed user's plays

The install administrator reads the profile's play history (`/status/sessions/history/all?accountID=`)
into a holding area in one Plekt user's database. Watch history is untouched and nothing syncs.

- Needs an owned server connected by Plex sign-in. Only a clear managed profile is accepted:
  restricted, not Guest or admin, with no username and no email.
- The address must answer 401 to both a missing and an invalid token before the owner's token is
  sent. An address in Plex's "allowed without auth" list answers everybody as the owner, so it is
  refused. The read stays on the one address it started with.
- Every row must carry the profile's account ID, or the whole read is dropped. Pages are read
  oldest first and overlap by one row; if the list shifts or grows, it is read again.
- A `ratingKey` counts only when its title, numbers and year still agree. Deleted and changed
  titles are kept, unidentified.
- A failed read keeps the last complete one. Held plays are removed after 90 days.

Code: `managedProfileSource.js`, `managedProfileHolding.js`, `managedProfileRead.js`.

### Importing the plays

Routes: `/api/managed-profile-moves/preview`, `start`, `continue`, `finish`, `cancel`. `start` needs the new
account connected first (next section but one). Importing itself sends nothing to Plex, another server or a tracker.

- **Preview:** what would be added, what is already in Plekt, what needs an answer, and what cannot be identified. Within
  3 hours, a Plex play and a Plekt play of the same title are one play. From 3 to 24 hours Plekt asks. Further apart they are
  two plays. Matching is one to one and needs a shared verified ID; different IDs are different titles.
- **Start:** pauses that user's syncing, reads the profile once more, takes a watch-history backup, then imports in batches.
  If the last read changes a match, nothing is imported until the preview has been checked again. A failed backup imports nothing.
- **Imported plays** keep Plex's own date and time, including rewatches on the same day. Their source is
  `managed_profile_import` and their telemetry is settled, so no later sweep sends them. A play from before an unwatch is
  history only. A date that cannot be right goes to Manual Watch review, and approving it there also stays in Plekt.
- **Not added, only listed:** titles that cannot be identified, plays of a show that uses another episode order in Plekt, and a
  second doubtful date for a title that already has a review waiting.
- **Continue** carries on after a stop or restart without adding anything twice. **Cancel** keeps what was imported.

### The pause

While it is on, for that Plekt user only:

- Scheduled sync, background jobs, Up Next, ratings, watchlist and tracker sends wait. Backups still run. Force Sync, Full Sync,
  restores, wipes and other imports are refused with a message.
- New plays, unwatches and resume positions are saved in Plekt with every destination marked waiting. They are sent first,
  before any other syncing, once the move is finished or cancelled.
- A last check just before every request refuses a write to a media server or tracker. The move's own marks pass it with a
  permit for one exact request; a redirect or anything else is still refused.
- The new account's connection is not read or listened to.

Afterwards, scheduled sync sends the new account nothing watched before the move ended, and sends titles watched only through
the move to no server, not even to put right a server that disagrees. An unwatched report for one of these titles is ignored until that server has had the title watched
([decision 88](decisions.md)).

Code: `managedProfileMove.js`, `managedProfileImport.js`, `managedProfilePause.js`, `managedProfileWaiting.js`,
`managedProfileDrain.js`, `managedProfileUnwatch.js`, `managedProfileReview.js`, `managedProfilePausedTick.js`.

### Connecting the new account and sending to it

Routes: `/api/managed-profile-moves/sign-in`, `sign-in/check`, `sign-in/confirm`, `sign-in/forget`, `send-preview`,
`results`.

- **Sign-in:** the person signs in on plex.tv, Plekt shows which account it got, and the administrator confirms that account and
  its libraries. Refused: the server's owner, the old profile, an account another Plekt user has, a user who already has a
  different Plex account, and anything that cannot be checked. The sign-in is saved encrypted and nothing that syncs can see
  it. It becomes a connection, for that one server only, in the same step that starts the pause.
- **Send preview:** how many titles would be marked, are already watched, part watched, not visible to the account or outside the chosen
  libraries, how many places carry over, and how many titles each other media server lacks. Nothing is written.
  After a run it can be shown again: titles that run dealt with are counted as done, even if unwatched on the account since.
- **Sync historical watched items to Plex** must be on. If it is off, the move stops before the pause and says so.
- **Marks:** only titles from this move, by their exact Plex item. Each is read just before and just after its mark, and its result is saved.
  A write with no clear answer is read again before it is repeated. Titles already watched or part watched are left as they are.
  Account, server, access and settings are checked again every 25 titles, all on one address. If Plex stops answering, the move
  stops and Continue carries on.
- **Resume positions** go after the marks, to an account on a normal share or in Plex Home alike. Under a minute is
  skipped, and a position already on the new account is never replaced. A title the old profile was rewatching keeps both its watched mark and its place.
- **Other media servers** get the plays, with their real dates, only if named in `start` (`servers`). Trakt and Simkl get nothing.
- **Plekt's own marks** are not taken for new plays: Plex dates them today, but a title still exactly as the move left it (views,
  position and Plex's own time) is ignored, however late it is reported. For 15 minutes after the move, views and position alone decide.
- **Unwatches** on the new account count for a title once Plekt has read it there as watched.

Code: `managedProfileAccount.js`, `managedProfileSend.js`, `managedProfileOtherServers.js`, `managedProfileUser.js`.

## Outbound operations (`plexClient.js`)

Used by the sync orchestrator and manual watch actions:

| Function | What it does |
| --- | --- |
| `findPlexItem` | Locates a library item by provider GUID (tmdb/tvdb/imdb), falling back to title/year search; episodes resolved through the series' leaves. Titles are compared in full in any script ([decision 95](decisions.md)). With `sharedIdOnly` a name match must also share an id ([decision 96](decisions.md)). When the show search returns several title matches (a year-less "Scrubs" matches both "Scrubs" and "Scrubs (2026)"), it reads each candidate's Guids and takes the first that shares an id with the request, else the first title match. A candidate whose TMDB or TVDB id differs from the request's explicit show id is skipped even when it is the only match, so a show that no library holds does not resolve to a same-title show (the Jellyfin and Emby series title searches apply the same rule). `/library/all?guid=` finds nothing on the tested server, so this search is the usual path |
| `markPlexPlayed` / `markPlexUnplayed` | `/:/scrobble` and `/:/unscrobble` with the resolved account |
| `setPlexProgress` | `/:/progress` to set a resume position; clearing progress (position `0`) calls `/:/unscrobble` because `/:/progress?time=0&state=stopped` leaves `viewOffset` set on shared Plex connections |
| `hidePlexFromContinueWatching` | `PUT /actions/removeFromContinueWatching` to hide an item from Continue Watching while preserving `viewOffset`, `viewCount`, and `lastViewedAt` |
| `markPlexUnplayedByRatingKey` | Unscrobble by ratingKey (used by unwatch propagation) |
| `fetchPlexMetadataItem` | `/library/metadata/<ratingKey>` lookup (used by the WebSocket callback) |
| `hydratePlexEpisodeMetadata` | Follows an episode's native grandparent rating key and adds the exact series GUIDs needed for cross-platform matching |
| `mergePlexMetadataItem` | Merges a `fetchPlexMetadataItem` result with a notification's state override, keeping the fetch's provider `Guid` identity but the override's live state fields |
| `fetchPlexSeriesEpisodes` | All episodes of a series (season-level operations) |
| `fetchPlexWatchedItems` / `fetchPlexResumableItems` / `fetchPlexContinueWatchingItems` | History, resume, and account-scoped Continue Watching feeds for catch-up sync |
| `fetchPlexPersonalRatingSnapshot` | Reads rated movies, shows, and episodes for the isolated personal-rating snapshot worker |
| `setPlexPersonalRating` / `clearPlexPersonalRating` | Writes or clears a personal rating without changing watched state or resume progress |

The separate `plexWatchlistClient.js` exposes account-watchlist snapshot, identity
resolution, add, and remove operations to the watchlist worker. Its requests use
`X-Plex-Token` and `X-Plex-Client-Identifier` headers; the account token is never placed
in a query string. The adapter supports duplicate-safe provider identity matching and
returns an unavailable/ambiguous result instead of guessing a write target.

A `not_found` result from a mark-played call is reported as a skipped destination with
its no-match reason in sync telemetry rather than as an error. An episode miss includes
the result of the one refreshed series-index lookup.

## Artwork

Live-session posters use raw Plex thumb paths (`/library/metadata/.../thumb/...`); the
browser never loads them directly - `/api/poster` fetches them server-side with the
token as a header and caches a resized copy (see [posters-artwork.md](posters-artwork.md)
and the poster section of [now-playing.md](now-playing.md)).

## Import script

`scripts/exportPlexHistory.js` is a standalone one-shot importer that reads a Plex
server's full watch history over its API and posts it to `/api/import` in chunks of 100.
Run it with `PLEX_URL`, `PLEX_TOKEN`, and `API_KEY` env vars set.
