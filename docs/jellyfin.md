# Jellyfin Integration

Opt-in Up Next Mirror can reorder eligible visible Next Up episodes. It updates the watched
predecessor's play date while preserving watched state, play count and resume position.
See [Up Next](dashboard.md#up-next).

How Plekt talks to Jellyfin: webhooks in, API calls out, plus scheduled catch-up
polling. Jellyfin's integration is structurally the same as Emby's (Jellyfin is an Emby
fork and keeps most of the API surface) with a few differences noted below. Read
[architecture.md](architecture.md) first for the big picture. What syncs with Jellyfin, in
which direction and how you sign in, is in the [support matrix](support-matrix.md#jellyfin).

## Files

| File | Role |
| --- | --- |
| `server/src/utils/jellyfinClient.js` | Outbound HTTP client - all Jellyfin API calls |
| `server/src/utils/parsers.js` | `parseJellyfinWebhook` - webhook normalization |
| `server/src/utils/recentWatchImport.js` | `syncRecentlyWatchedFromJellyfin` - catch-up watched import |
| `server/src/scheduled.js` | `syncRecentlyResumableFromJellyfin`, `syncRecentlyNextUpFromJellyfin` - catch-up polling |
| `server/src/utils/liveSessions.js` | Polls `/Sessions` for Now Playing |
| `public/modules/help-content.js` | `jellyfinCredentialGuide()`, `jellyfinWebhookSetup()` - in-app setup guides |
| `public/modules/server-plugin-webhook.js` | Each Jellyfin card's **Plugin & webhook** section: plugin status, update notice, Recheck, webhook URL, shared secret, setup guide |

## Related project: Jellyfin plugin

The Plekt Jellyfin server plugin lives in its own repository at
`C:\Github\jellyfin-plugin-plekt` (GPL-3.0-or-later). It posts playback and explicit
watched or unwatched events straight to Plekt's webhook address, so it does not use the
Jellyfin Webhook plugin. All work on the plugin is done from the plekt project; its files are
outside this repo and are not covered by the checks here. See the plugin README for build and
configuration details. Starting with plugin v0.1.1, payloads include an optional versioned
`LibraryContext` object (resolved from Jellyfin's `ILibraryManager.GetCollectionFolders` with
short-lived caching and invalidation on library changes) and `ServerId` so Plekt can verify
monitored-library membership without an extra API call. Library selection stays centralized in
Plekt; older plugin builds and the Jellyfin Webhook plugin fall back to Jellyfin's
`/Items/{id}/Ancestors` API with identical enforcement, and older Plekt builds ignore the extra
fields.

## Configuration

Settings → Media Servers → Jellyfin uses Quick Connect by default and supports connecting
multiple owned and/or friend-shared Jellyfin servers. Each server requires its own login
(enter the server URL, choose Connect Jellyfin, and approve Quick Connect from a signed-in
Jellyfin client; the dialog then shows a Plex-style library picker. The side guide covers
Quick Connect, then library selection; API-key steps live under Optional manual credential
setup with fallback username/password when Quick Connect is disabled) and is stored as an
independent `connectionId` with its own `serverId`, `userId`, encrypted user-scoped
token, and per-server settings (sync role, `Fast Local-Network Sync`,
`Mirror Jellyfin Next Up` on the main Jellyfin server, `Include in Seerr`, and Monitored Libraries).
Passwords are never persisted.

When connecting or refreshing a non-admin (friend) account:

- `embyLikeAuth.js` automatically falls back to `GET /System/Info/Public` if
  `GET /System/Info` returns `403`.
- `GET /Plugins` returning `403` is handled quietly as an expected permission boundary for
  non-admins (the plugin version check is skipped without treating it as an outage).

Manual setup remains optional; its values are stored in the `settings` SQLite row and env
vars `JELLYFIN_SERVER_URL` / `JELLYFIN_API_KEY` / `JELLYFIN_USER_ID` act as defaults:

- **baseUrl** - reachable *from the Plekt server machine*
- **apiKey** - a Jellyfin API key (Dashboard → API Keys)
- **userId** - the Jellyfin user whose watch state is tracked and written

All three are required when Jellyfin is enabled in manual mode (`validateConfig`). Only
one mode is active: completing account setup removes the stored manual key, while saving
manual setup switches Jellyfin back to manual mode. Existing manual API keys and
account/Quick Connect access tokens are both retained and sent through Jellyfin's
modern `Authorization: MediaBrowser ... Token="..."` header. Browser-facing artwork
URLs use Jellyfin's supported `ApiKey=` query parameter because they cannot attach the
header; server-side requests do not send both authentication forms.

Choose the Jellyfin libraries Plekt should monitor in [Settings → Media servers](settings.md#media-servers-monitored-libraries).

## Watchlist note

Jellyfin is not a Personal Watchlist Sync provider. Jellyfin has no native account-level
watchlist contract; playlists and Favorites are library-bound and cannot represent titles
the user does not own. Plekt therefore keeps the personal watchlist projection on Plex,
whose account Universal Watchlist can hold the full catalogue. Jellyfin's watched-state
and personal-rating integrations remain independent of that feature; see
[personal-watchlist.md](personal-watchlist.md) for the supported watchlist flow.

If you added someone in Plekt through **Settings → Users → Add from server**, the administrator's webhook already routes their Jellyfin plays to their linked Plekt account. Leave them out of **Additional users** in the plugin settings. A Jellyfin account that another Plekt user has connected as their own is never linked to or routed to a second Plekt user, so that user's Plekt writes to Jellyfin cannot come back as plays in someone else's account.

For someone using their own Plekt webhook, select **Add user** under **Additional users**, choose their Jellyfin user and paste their complete Plekt webhook address. Each additional address receives only its selected user's events. This requires a plugin build containing multi-user support.

**Plugin update notice.** The Plekt Jellyfin plugin reports its version with each event (plugin v0.1.2 and later). Plekt compares it against the newest release on GitHub, checked at most once a day. When a connected server reports an installed version older than the published release, Plekt shows **Jellyfin Plugin Update Available** in the sidebar above the sync status (**Emby / Jellyfin Plugin Updates Available** when both are behind). The current event-feed version takes precedence over older webhook reports for that server. The notice opens **Settings → Media servers**. Each Jellyfin row shows its installed version when known. Open the server and expand **Plugin & webhook** to see whether an update applies to that server, with the **View release** and [Plugin Update Guide](https://plekt.net/docs/update-emby-jellyfin-plugin/) links. Opening Media servers checks for releases and refreshes each connected server's installed version at most once every five minutes. After updating and restarting Jellyfin Server, select **Recheck** in that server's section for an immediate check; it asks only that server, and the row label updates with the result. Plekt clears the notice when the loaded version is current, or on the next event from the updated plugin. Dismissing the sidebar notice hides it until the next plugin release. Webhook setups that do not use the plugin never see it.

## Inbound: webhooks

The recommended sender is the **Plekt Jellyfin plugin** (see
[Related project](#related-project-jellyfin-plugin)); it posts JSON to the complete webhook
address in that server's **Plugin & webhook** section under **Settings → Media servers**. When
multiple Jellyfin servers are configured, each server's address carries its own `server=<connectionId>`
parameter. Plekt also routes by `ServerId` (see
[webhooks.md](webhooks.md)). The Jellyfin **Webhook plugin** still
works as an alternative and posts JSON to the same `/api/webhook?token=<webhookSecret>`.
Friend-shared Jellyfin servers lack owner webhooks and the Plekt plugin unless the server
owner explicitly configures them for your user (for example, under **Additional users** in
the plugin); otherwise Plekt relies on `/Sessions` and library/unwatched polling for those
servers, or on the plugin's user event feed when the server runs a plugin version with it
(next release; see [now-playing.md](now-playing.md) "Plugin event feed").
`parseJellyfinWebhook` (`parsers.js`) derives the phase:

- `PlaybackStart` / `PlaybackProgress` / `PlaybackPause` → `active`
- Mark-played events, or userdata saved with `Played=true` → `completed`
- Mark-unplayed events, or `Played=false` at position 0 → `unplayed`
- `Played=false` with a positive position → `ended` (partial playback)
- `Played=false` at position 0 saved by playback itself (`SaveReason` `PlaybackStart`,
  `PlaybackProgress`, `PlaybackFinished`) → ignored; Jellyfin writes it when a play starts, and
  treating it as an unwatch blocked that play's resume position
- `PlaybackStop` → `completed` at the watched threshold (90% by default), else `ended`

Jellyfin sends mark-unplayed events, so unwatch propagation works purely through the
webhook. The in-app guide (`jellyfinWebhookSetup()` in `help-content.js`) has two boxes: the
expanded **Official Plekt Jellyfin Plugin (Recommended)** box, with the repository name and
manifest URL in copy blocks and the webhook address in its last step, and a collapsed
**Jellyfin Webhooks** box, which holds the webhook address and the Webhook plugin's notification
types.

To check that a manual mark reaches Plekt, use **Test** in the setup guide inside the Jellyfin server's
**Plugin & webhook** section under **Settings → Media servers** (see [webhooks.md](webhooks.md#webhook-delivery-test)). It works with either
sender, and the test mark is held out of history, review and the scheduled scan.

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
When the server's Plekt plugin has the user event feed (the next Jellyfin plugin release, not yet released),
Plekt instead long-polls `/Plekt/Events` with this connection's own sign-in and processes
the events like webhooks, so a shared server reports playback within seconds with no
setup by its owner; connections whose webhooks already reach this Plekt keep using them.
A server without the feed (`404`) or with it turned off by the owner keeps the polling
above and is checked again every 30 minutes. On a `404` Plekt also checks whether the
plugin is installed at all: `GET /web/ConfigurationPage?name=Plekt` answers 200 when it is
(404 when not), for any user, without its version (`/web/ConfigurationPages` needs an
administrator). Settings then shows **Plugin installed by owner - update needed** or
**Polling** (see [settings.md](settings.md) "How updates arrive"). See
[now-playing.md](now-playing.md) "Plugin event feed".
Plugin/webhook playback events can arrive sooner; polling remains a fallback for missed
events and reconciles session state. See
[Now Playing](now-playing.md). The separate catch-up sync
(every 15 minutes by default) pulls per `connectionId`:

- **Recently watched** - `fetchJellyfinWatchedItems` → `syncRecentlyWatchedFromJellyfin`
  records watches whose webhooks were missed. A title marked by hand stays in
  Manual Watch review, and recent dates wait while the event feed is down (`recentMarkEvidence.js`). Full-history reads fetch this feed in pages
  of 500 with `EnableImages=false`, so a large history never depends on one response
  finishing inside the outbound timeout.
- **Resumable items** - `fetchJellyfinResumableItems` (`/Users/<id>/Items/Resume`) →
  `syncRecentlyResumableFromJellyfin` replicates resume positions. Episode rows include
  series provider IDs so cross-server lookup can resolve the series before selecting
  the matching season and episode.
  - **Continue Watching removal detection & outbound clear (verified on Jellyfin 12.4.0)** -
    Jellyfin has no `HideFromResume` endpoint; an explicit resume clear
    (`{ PlaybackPositionTicks: 0 }` alone) removes the item from `Items/Resume` while
    preserving `Played`, `PlayCount`, `LastPlayedDate`, and `/Shows/NextUp`. When
    `upNextSync.enabled` is on, Plekt snapshots complete `/Users/{id}/Items/Resume`
    responses, corroborates disappeared items via item `UserData`
    (`PlaybackPositionTicks === 0` with unchanged `Played`, `PlayCount`, and
    `LastPlayedDate`), records an `item`-scoped dismissal preserving watch history, and
    clears Jellyfin destinations via `{ PlaybackPositionTicks: 0 }` without overwriting
    `Played`. Verified newer positive playback revives the item.
- **Next Up** - `fetchJellyfinNextUpItems` (`/Shows/NextUp`, scoped to the configured user)
  records released episode observations for the unified dashboard queue. Jellyfin native
  IDs are retained, so equivalent entries from multiple Jellyfin libraries can fan out
  mutations safely. Feed generations are activated only after a complete response;
  failures preserve the last good source snapshot and never change canonical watch state.

**Enabled by default** - set `EMBY_JELLYFIN_UNWATCHED_POLL_ENABLED=false` to disable it. Every
5 minutes (`JELLYFIN_UNWATCHED_POLL_INTERVAL_MS`), **unwatched
reconciliation** (`checkJellyfinUnwatchedStatus`) is evaluated **per connection**
(`isJellyfinConnectionUnwatchedPollEnabled`): any Jellyfin connection without a recent
active Plekt plugin webhook (such as a friend-shared server or webhookless setup) runs
unwatched polling, re-checking up to 5 items Plekt thinks are watched on that connection
against Jellyfin's current played flag. Jellyfin's webhook
natively reports unwatch via `User Data Saved`, so this is a backstop for a missed or
misconfigured webhook, not the primary detection path - mirrors `checkPlexUnwatchedStatus`
in [plex.md](plex.md), but Plex needs that poll as its *only* unwatch signal since its
webhook can't report unwatch at all, and its per-item lookup is a single cheap call, so it
stays enabled by default at a one-minute cadence over a larger batch. Jellyfin runs
available provider-ID searches concurrently and keeps a connection/user-scoped ten-minute
identity index for resolved series and episode coordinates. Concurrent sibling episodes
join one in-flight resolution and reuse one episode-list fetch; operations that inspect
watched state still fetch fresh `UserData`. Confirmed empty discovery is cached only
briefly, while transport failures remain retryable.

Playback positions use tick units (1 tick = 100 ns), converted in `scheduled.js`.

## Outbound operations (`jellyfinClient.js`)

| Function | What it does |
| --- | --- |
| `findJellyfinItems` | Locates library items by provider ID (`AnyProviderIdEquals`), falling back to title/year search; episodes resolved through the series. Titles are compared in full in any script ([decision 95](decisions.md)). With `sharedIdOnly` a name match must also share an id ([decision 96](decisions.md)). An exact episode miss during a mutation refreshes the cached series index once before returning a skip. A title search that matches two items with different ids or years (two shows or films of the same name, such as "Scrubs" 2001 and 2026) finds nothing rather than both ([decision 40](decisions.md)) |
| `markJellyfinPlayed` / `markJellyfinUnplayed` | `POST` / `DELETE` on `/Users/<userId>/PlayedItems/<itemId>` |
| `setJellyfinProgress` | Writes a resume position via the item's UserData |
| `clearJellyfinResumePosition` | Updates `UserData` with `{ PlaybackPositionTicks: 0 }` alone to remove an item from `Items/Resume` without overwriting `Played`, `PlayCount`, or `LastPlayedDate` |
| `updateJellyfinUserData` | Merges selected UserData fields, used to order a verified Next Up series without resetting play count or progress |
| `markJellyfinUnplayedById` | Unplay by item ID (used by unwatch propagation) |
| `fetchJellyfinSeriesEpisodes` / `fetchJellyfinEpisodes` | Episode lists for season-level operations |
| `fetchJellyfinEpisodesForSeries` | A series' episodes for identity resolution and season operations: uses the item-tree query when it returns episode rows, otherwise `/Shows/<seriesId>/Episodes` (some Jellyfin-compatible libraries return only Season containers from the item tree) |
| `fetchJellyfinWatchedItems` / `fetchJellyfinResumableItems` / `fetchJellyfinNextUpItems` | Watched, resume, and Next Up feeds for catch-up sync |
| `fetchJellyfinPersonalRatingSnapshot` | Reads rated movies, series, and episodes for the isolated personal-rating snapshot worker |
| `setJellyfinPersonalRating` / `clearJellyfinPersonalRating` | Writes or clears a personal rating without changing played state or resume progress. A clear sends `Rating: 0`: Jellyfin (verified on 12.0.0) ignores `Rating: null` in this partial update |

## Artwork

Jellyfin poster URLs use the same `/Items/<id>/Images/Primary` shape as Emby
(`embyLikePosterUrl` in `liveSessions.js`). The server-side poster pipeline caches a
resized local copy - see [posters-artwork.md](posters-artwork.md).
