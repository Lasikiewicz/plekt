# Emby Integration

Opt-in Up Next Mirror can reorder eligible visible Continue Watching episodes and hide
previously observed items that Plekt actively excludes. The settings preview lists the
proposed changes. A hidden item can return when played again. See [Up Next](dashboard.md#up-next).

How Plekt talks to Emby: webhooks in, API calls out, plus scheduled catch-up
polling. Read [architecture.md](architecture.md) first for the big picture.
What syncs with Emby, in which direction and how you sign in, is in the
[support matrix](support-matrix.md#emby).

## Files

| File | Role |
| --- | --- |
| `server/src/utils/embyClient.js` | Outbound HTTP client - all Emby API calls |
| `server/src/utils/parsers.js` | `parseEmbyWebhook` - webhook normalization |
| `server/src/utils/recentWatchImport.js` | `syncRecentlyWatchedFromEmby` - catch-up watched import |
| `server/src/scheduled.js` | `syncRecentlyResumableFromEmby`, `syncRecentlyNextUpFromEmby` - catch-up polling |
| `server/src/utils/liveSessions.js` | Polls `/Sessions` for Now Playing |
| `public/modules/help-content.js` | `embyCredentialGuide()`, `embyWebhookSetup()` - in-app setup guides |
| `public/modules/server-plugin-webhook.js` | Each Emby card's **Plugin & webhook** section: plugin status, update notice, Recheck, webhook URL, shared secret, setup guide |

## Emby plugin

The Plekt Emby server plugin (`Emby.Plugin.Plekt.dll`) is available as a public beta in
[its own repository](https://github.com/Lasikiewicz/emby-plugin-plekt), starting with
[v0.1.0.1](https://github.com/Lasikiewicz/emby-plugin-plekt/releases/tag/v0.1.0.1).
It needs no Emby Premiere subscription or built-in webhook. It is built against SDK 4.9.1.90
and runtime-tested on Emby Server 4.10.1.0; other server versions are unverified.

1. Download `Emby.Plugin.Plekt.dll` from [Releases](https://github.com/Lasikiewicz/emby-plugin-plekt/releases).
2. Copy it into Emby's `plugins` folder (`/config/plugins` inside the linuxserver.io Docker
   container; otherwise the plugins folder in Emby's program data directory), then restart Emby Server.
3. Open **Settings → Plugins → Plekt**, paste the complete webhook address from that server's
   **Plugin & webhook** section in **Plekt → Settings → Media servers**, including its token, and save.
4. In Docker, use Plekt's reachable LAN address or hostname, not `localhost` or `127.0.0.1`.
5. Disable any built-in Emby webhook posting to the same Plekt server to avoid duplicate events.

If you added someone in Plekt through **Settings → Users → Add from server**, the administrator's webhook already routes their Emby plays to their linked Plekt account. Leave the plugin's **Additional user** field empty for that person. An Emby account that another Plekt user has connected as their own is never linked to or routed to a second Plekt user, so that user's Plekt writes to Emby cannot come back as plays in someone else's account.

For someone using their own Plekt webhook, choose their Emby user in an **Additional user** field (up to five) and paste their full Plekt webhook URL into the matching **webhook address** field. Each additional URL receives only the selected user's events. This requires a plugin build containing multi-user support.

**Plugin update notice.** The Plekt Emby plugin reports its version with each event (plugin v0.1.2 and later). Plekt compares it against the newest release on GitHub, checked at most once a day. When a connected server reports an installed version older than the published release, Plekt shows **Emby Plugin Update Available** in the sidebar above the sync status (**Emby / Jellyfin Plugin Updates Available** when both are behind). The current event-feed version takes precedence over older webhook reports for that server. The notice opens **Settings → Media servers**. Each Emby row shows its installed version when known. Open the server and expand **Plugin & webhook** to see whether an update applies to that server, with the **View release** and [Plugin Update Guide](https://plekt.net/docs/update-emby-jellyfin-plugin/) links. Opening Media servers checks for releases and refreshes each connected server's installed version at most once every five minutes. After updating and restarting Emby Server, select **Recheck** in that server's section for an immediate check; it asks only that server, and the row label updates with the result. Plekt clears the notice when the loaded version is current, or on the next event from the updated plugin. Dismissing the sidebar notice hides it until the next plugin release. Webhook setups that do not use the plugin never see it.

Each release includes a SHA-256 file for download verification. The plugin is not in Emby's
plugin catalog, so installation and updates are manual. To update, replace the DLL and restart
Emby Server. Settings survive a restart or reinstall. To uninstall, remove the plugin through
Emby's plugin settings or delete the DLL, then restart Emby Server.

The plugin sends start, pause, unpause and stop, progress at most every 30 seconds per playback
session/item/user, and explicit played/unplayed changes. Delivery is ordered and best effort,
with a five-second timeout, no retry and at most 100 pending events. Plekt's scheduled sync
catches up missed activity. Delivery failure logs exclude the webhook address and token.

Starting with plugin v0.1.1, payloads also include an optional versioned `LibraryContext`
object (resolved from Emby's `ILibraryManager.GetCollectionFolders` with short-lived caching and
invalidation on library changes) plus `Server.Id`. Plekt validates that context against the
configured server identity and selected libraries as a fast path, while keeping selection policy
centralized in Plekt (**Settings → Media servers**). Older plugin builds and Emby's built-in
webhook continue to work with identical enforcement via Plekt's `/Items/{id}/Ancestors` API
fallback, and older Plekt builds safely ignore the extra fields.

The built-in Emby webhook remains a supported alternative requiring no Plekt plugin (see
[Inbound: webhooks](#inbound-webhooks)).

## Configuration

Settings → Media Servers → Emby uses account setup by default and supports connecting
multiple owned and/or friend-shared Emby servers. Each server requires its own login
(`baseUrl`, username, and password, then Connect Emby; verified directly against that Emby
server). After connect, the same dialog shows a Plex-style library picker. The side guide
covers the account path, then library selection; API-key steps live under Optional manual
credential setup. Each connection is stored as an independent `connectionId` with its own
`serverId`, `userId`, encrypted user-scoped token, and per-server settings (sync role,
`Fast Local-Network Sync`, `Mirror Emby Continue Watching` on the main Emby server, `Include in Seerr`, and
Monitored Libraries). The password is never persisted.

When connecting or refreshing a non-admin (friend) account:

- `embyLikeAuth.js` automatically falls back to `GET /System/Info/Public` if
  `GET /System/Info` returns `403`.
- `GET /Plugins` returning `403` is handled quietly as an expected permission boundary for
  non-admins (the plugin version check is skipped without treating it as an outage).

Manual setup remains optional; its values are stored in the `settings` SQLite row and env
vars `EMBY_SERVER_URL` / `EMBY_API_KEY` / `EMBY_USER_ID` act as defaults:

- **baseUrl** - reachable *from the Plekt server machine*
- **apiKey** - an Emby API key (Dashboard → Advanced → API Keys)
- **userId** - the Emby user whose watch state is tracked and written

All three are required when Emby is enabled in manual mode (`validateConfig`). Only one
mode is active: completing account setup removes the stored manual key, while saving
manual setup switches Emby back to manual mode. Requests authenticate with the
`X-Emby-Token` header.

Choose the Emby libraries Plekt should monitor in [Settings → Media servers](settings.md#media-servers-monitored-libraries).

## Watchlist note

Emby is not a Personal Watchlist Sync provider. Emby has no native account-level
watchlist contract; its playlist and Favorites equivalents are library-bound and cannot
represent titles the user does not own. Plekt therefore keeps the personal watchlist
projection on Plex, whose account Universal Watchlist can hold the full catalogue. Emby's
watched-state and personal-rating integrations remain independent of that feature; see
[personal-watchlist.md](personal-watchlist.md) for the supported watchlist flow.

## Inbound: webhooks

Use the [Plekt Emby plugin](#emby-plugin) or the built-in Emby webhook
(Settings → Notifications → Webhooks, events playback start/pause/unpause/stop, mark played
and mark unplayed). Both post JSON to
`/api/webhook?token=<webhookSecret>` (and include `?server=<connectionId>` when multiple
Emby servers are configured; Plekt also routes by `Server.Id` — see
[webhooks.md](webhooks.md)); do not run both against the same Plekt server. Friend-shared
Emby servers lack owner webhooks and the Plekt plugin unless the server owner explicitly
configures them for your user (for example, via the plugin's **Additional user** field);
otherwise Plekt relies on `/Sessions` and library/unwatched polling for those servers. The
in-app guide (`embyWebhookSetup()` in `help-content.js`) documents both senders and links
to the public plugin releases.

**Enable "Send All
Properties" on the built-in Emby webhook** - without the full item payload, events can arrive
without enough title/type/progress data to record a watch.

`parseEmbyWebhook` (`parsers.js`) derives the phase:

- `playback.start` / `playback.unpause` / `playback.progress` / `playback.pause` → `active`
- `item.markplayed`, or a userdata-saved event with `Played=true` → `completed`
- `item.markunplayed`, or `Played=false` → `unplayed`
- `playback.stop` → `completed` at the watched threshold (90% by default), else `ended`

`item.markplayed` and userdata-saved events are also tagged `playedFlagOnly`, because
Emby fires them whenever anything sets the played flag - including Plekt's own
outbound sync - and can deliver them hours late. They are dated from the item's
`LastPlayedDate` rather than arrival time, and never record a rewatch for an item
already marked watched. See [webhooks.md](webhooks.md#rewatch-detection).

Unlike Plex, Emby **does** send mark-unplayed events, so unwatch propagation works
purely through the webhook - no extra listener is needed.

To check that a manual mark reaches Plekt, use **Test** in the setup guide inside the Emby server's **Plugin & webhook** section under **Settings → Media servers**
(see [webhooks.md](webhooks.md#webhook-delivery-test)). It works with either sender. Jellyfin has the same test.

## Inbound: scheduler polling

The independent live-session poller calls `/Sessions` per `connectionId` every 10 seconds
while active, 5 minutes while idle, or 30 seconds after a failed poll, with isolated
per-server backoff and a 5-minute `403` cooldown so restricted or unreachable servers never
stall other connections. Set up the plugin or playback
webhooks for prompt detection; idle polling is a fallback for missed activity, whether
or not a plugin/webhook is configured (and is the primary live path for friend-shared
servers without webhooks). While a dashboard is open, a connection that delivered no plugin or
webhook event to this Plekt user in the last 7 days (for example a server shared with you, whose owner's
plugin posts only to the owner's Plekt) is checked every 30 seconds while idle instead of
every 5 minutes; other connections keep the 5-minute idle check. The dashboard refreshes its
cached view every 10 seconds.
When the server's Plekt plugin has the user event feed (Emby plugin 0.1.3 or later, not yet released),
Plekt instead long-polls `/Plekt/Events` with this connection's own sign-in and processes
the events like webhooks, so a shared server reports playback within seconds with no
setup by its owner; connections whose webhooks already reach this Plekt keep using them.
A server without the feed (`404`) or with it turned off by the owner keeps the polling
above and is checked again every 30 minutes. On a `404` Plekt also checks whether the
plugin is installed at all: `GET /web/ConfigurationPages` with the connection's token lists
the Plekt plugin by its PluginId `b4cf9a7c-ddb5-46b0-8223-ab2048d33e0b` (by the name Plekt only
for an entry without a PluginId) for any signed-in user, without its version. Settings then
shows **Plugin installed by owner - update needed** or **Polling** (see
[settings.md](settings.md) "How updates arrive"). See [now-playing.md](now-playing.md)
"Plugin event feed".
Plugins and playback webhooks can report activity sooner; polling remains enabled to
recover missed events and reconcile session state. See
[Now Playing](now-playing.md). The separate catch-up sync
(every 15 minutes by default) pulls per `connectionId`:

- **Recently watched** - `fetchEmbyWatchedItems` (user's items filtered to
  `IsPlayed`, ordered by play date for bounded recent reads) → `syncRecentlyWatchedFromEmby` records watches
  whose webhooks were missed. A title marked by hand stays in
  Manual Watch review, and recent dates wait while the event feed is down (`recentMarkEvidence.js`). Full-history reads (initial import, Force Sync, restore
  clears) fetch this feed in pages of 500 with `EnableImages=false`, so a large history
  never depends on one response finishing inside the outbound timeout and Emby skips
  image-enhancer plugins for these items. Full scans use stable item-ID ordering instead
  of sorting the entire watched library by play date. Short or duplicate-only pages do
  not end a scan before the reported total or an empty page. Movie lookup misses are
  cached for 30 seconds; failed requests are never cached as missing items.
- **Resumable items** - `fetchEmbyResumableItems` (`/Users/<id>/Items/Resume`) →
  `syncRecentlyResumableFromEmby` replicates resume positions to the other platforms.
  The query asks for `Fields=UserDataLastPlayedDate`: Emby 4.9 otherwise omits the last-played
  time, and without it an older explicit unwatch outranks the part-watch (decision 35).
  Episode rows include series provider IDs so cross-server lookup can resolve the
  series before selecting the matching season and episode.
  - **Continue Watching removal detection & outbound hide (verified on Emby 4.10.2.0)** -
    Native `HideFromResume?Hide=true` removes an item from `Items/Resume` while keeping
    positive `PlaybackPositionTicks` in `UserData` / `IsResumable` and preserving
    `Played` and `PlayCount`. When `upNextSync.enabled` is on, Plekt records a baseline
    only from complete `/Users/{id}/Items/Resume` snapshots (preserving Decision 22's
    `Filters=IsResumable` fallback for discovery without letting that fallback authorize
    removals), corroborates disappeared items via per-item `UserData`
    (`PlaybackPositionTicks > 0` without a new completion), records an `item`-scoped
    dismissal preserving watch history, and hides Emby destinations via
    `HideFromResume?Hide=true`. Refining Decision 51, `HideFromResume?Hide=false` is
    sent only when writing a verified newer positive playback position that supersedes
    any active dismissal.
- **Next Up** - `fetchEmbyNextUpItems` (`/Shows/NextUp`, scoped to the configured user)
  records released episode observations for the unified dashboard queue. Resume and
  Next Up responses are generation-based source snapshots: a failed or partial response
  keeps the last successful generation instead of clearing the queue, and the source
  ledger is never treated as canonical watched state.

**Enabled by default** - set `EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED=false` to disable it. Every
5 minutes (`EMBY_UNWATCHED_POLL_INTERVAL_MS`), **unwatched reconciliation**
(`checkEmbyUnwatchedStatus`) re-checks up to 5 items Plekt thinks are watched via Emby
against Emby's current played flag. Emby's webhook natively reports `Mark Unplayed`, so
this is a backstop for a missed or misconfigured webhook, not the primary detection path -
mirrors `checkPlexUnwatchedStatus` in [plex.md](plex.md), but Plex needs that poll as its
*only* unwatch signal since its webhook can't report unwatch at all, and its per-item
lookup is a single cheap call, so it stays enabled by default at a one-minute cadence over
a larger batch. Emby runs available provider-ID searches concurrently and keeps a
connection/user-scoped ten-minute identity index for resolved series and episode
coordinates. Concurrent sibling episodes join one in-flight resolution and reuse one
episode-list fetch; operations that inspect watched state still fetch fresh `UserData`.
Confirmed empty discovery is cached only briefly, while transport failures remain retryable.

Playback positions use Emby's tick units (1 tick = 100 ns); `scheduled.js` converts
with `ticksToMilliseconds`.

### Items flagged played without a play date

Marking an item watched over the Emby API - which is exactly what outbound playstate sync
does - sets `UserData.Played` to `true` but leaves `PlayCount` at `0` and writes no
`LastPlayedDate`. Emby returns those items in the recently-watched list, so a propagated
watch comes back on the next catch-up poll looking like a watch with missing metadata.

`watchedAtForEmbyLikeItem` never invents a timestamp for a dateless item, because doing so
would turn an existing library into a burst of new watch rows after a restore or first
connection. It separates the two cases:

- **`Played: true` with an explicit `PlayCount: 0`** - marked over the API, nothing to
  ingest. Ignored silently; counted only when `LOG_VERBOSE` is set.
- **`Played: true` with a real play count but no date** - a genuine data gap. Reported as
  one aggregated line naming the affected titles.

An install whose Emby library was populated entirely by outbound sync will therefore have
every played item fall into the first case, and the recently-watched poll will record
nothing from Emby. That is expected: those watches are already in history under the source
platform that reported them.

## Outbound operations (`embyClient.js`)

| Function | What it does |
| --- | --- |
| `findEmbyItems` | Locates library items by provider ID (`AnyProviderIdEquals` with `imdb.` / `tmdb.` / `tvdb.` terms), falling back to title/year search; episodes resolved through the series. Titles are compared in full in any script ([decision 95](decisions.md)). With `sharedIdOnly` a name match must also share an id ([decision 96](decisions.md)). An exact episode miss during a mutation refreshes the cached series index once before returning a skip. A title search that matches two items with different ids or years (two shows or films of the same name, such as "Scrubs" 2001 and 2026) finds nothing rather than both ([decision 40](decisions.md)) |
| `markEmbyPlayed` / `markEmbyUnplayed` | `POST` / `DELETE` on `/Users/<userId>/PlayedItems/<itemId>` |
| `setEmbyProgress` | Writes a resume position via the item's UserData, retaining the source progress date so Emby's Continue Watching feed can order and include it; lifts `HideFromResume?Hide=false` when storing a verified newer positive position |
| `hideEmbyFromResume` | `POST /Users/<userId>/Items/<itemId>/HideFromResume?Hide=true` to remove an item from Continue Watching while keeping `PlaybackPositionTicks`, `Played`, and `PlayCount` |
| `markEmbyUnplayedById` | Unplay by item ID (used by unwatch propagation) |
| `fetchEmbySeriesEpisodes` / `fetchEmbyEpisodes` | Episode lists for season-level operations |
| `fetchEmbyWatchedItems` / `fetchEmbyResumableItems` / `fetchEmbyNextUpItems` | Watched, resume, and Next Up feeds for catch-up sync |
| `fetchEmbyPersonalRatingSnapshot` | Reads rated movies, series, and episodes for the isolated personal-rating snapshot worker |
| `setEmbyPersonalRating` / `clearEmbyPersonalRating` | Writes or clears a personal rating without changing played state or resume progress. **Known Emby limitation:** Verified on 4.9.5.0, 4.10.1.0 and 4.10.2.0. Emby returns `204` while leaving the numeric `Rating` unset. Plekt reads the item back and reports a failed delivery. Emby's separate `/Rating` endpoint accepts a boolean `Likes` value. [Emby Rating API](https://dev.emby.media/reference/RestAPI/UserLibraryService/postUsersByUseridItemsByIdRating.html) |

## Artwork

Emby poster URLs are built from `/Items/<id>/Images/Primary` with the image tag
(`embyLikePosterUrl` in `liveSessions.js`, `configuredImageUrl` in
`public/modules/images.js`). The server-side poster pipeline caches a resized local
copy - see [posters-artwork.md](posters-artwork.md).
