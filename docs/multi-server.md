# Multi-server support

Feature page source for Plekt v2.5.0. Use the copy and capability table below when the
website is reviewed for the release.

## One watch history across your media servers

Connect multiple Plex, Emby, and Jellyfin servers to one Plekt account. Mix
your own servers with ones friends share with you, including two or more servers
of the same platform. Plekt keeps one watch history and resume state, even when
each server has its own item IDs and different library contents.

- **Choose your servers.** Sign in to Plex once and tick the libraries you want
  on each owned and friend-shared server in the same dialog. Sign in separately with your own account on each
  Emby or Jellyfin server.
- **Add Plex shares from your Plex server.** Each Plekt user connects one Plex
  account. Every other server that account can reach, friend shares and other
  owned servers, is grouped under your Plex server's **Shared Libraries**, for
  example "Shared by Lasikie". Tick a library to add that server. Expanding the
  main Plex server shows its connection summary, including monitored library
  names for each connected share, for example "Lasikie: 3D Movies, Anime".
  **This server** holds the main server's settings, **Libraries** holds its
  monitored-library checklist, and **Shared Libraries** holds one card per other
  server, laid out like the main server: a **Libraries** box and a **Sync settings**
  box. A one-line **Notifications** box sits first. Signing in again lists the same servers with your current
  libraries ticked.
- **Keep linked and personal servers together.** A household user can keep a
  server linked by a Plekt administrator and add personal or friend-shared servers
  alongside it, including servers of the same platform.
- **Decide what each server syncs.** Open **Settings → Media Servers → Add Media
  Server** for Emby, Jellyfin, or your first Plex sign-in. Choose sync direction
  and monitored libraries for each server.
  **Two-way** sync is the default. Use **Plekt reads from this server only** to import activity from a
  server without writing anything to it, **Plekt writes to this server only** to write to a server
  without taking changes from it, or **Monitor only** to sync nothing.
- **Control where changes go.** Choose individual Force Sync targets. Configure
  Personal Rating Sync and LAN pacing per server, and Continue Watching or Next Up
  mirroring on the main server of each app, the one Plekt sends Up Next to. Plex also has a per-server setting for historical watched sync.
  Friend-shared servers are excluded from Seerr availability checks by default
  and can be included per connection.
- **Set up each server's plugin or webhook in its own card.** Every Emby and
  Jellyfin card on Media Servers has a **Plugin & webhook** section for that server
  only: its Plekt plugin version, an update notice when that server's plugin is
  behind, a **Recheck** that asks only that server, its webhook URL (with
  `server=<connectionId>` when two or more servers share a platform), and its
  setup guide. The webhook secret is shared by all your servers, so rotating it from
  any card updates every card. With two or more servers of a platform, each server's
  "configured" confirmation is saved separately. The Plex card's **Notifications**
  section explains that Plex needs no webhook.
- **See which server an item came from.** When two or more servers of the same
  platform are connected, Plekt shows server names in activity, statistics,
  Manual Watch review cards, and links to the media apps. An offline or slow server has its own retry and
  backoff, so the other connections can keep syncing.

## Capability chart

The table covers owned and friend-shared connections wherever the server grants
access to the item. Ratings, playlist syncing, and mirroring use their respective
settings.

| Capability | Plex | Emby | Jellyfin |
| --- | --- | --- | --- |
| Add multiple servers | ☑ One Plex account; add shares from the Plex server's libraries | ☑ Sign in per server | ☑ Sign in per server |
| Live Now Playing on shared servers | ☑ Plex notification WebSocket | ☑ Plekt plugin event feed (0.1.3 or later), otherwise session polling | ☑ Plekt plugin event feed (0.1.3 or later), otherwise session polling |
| Sync watched and unwatched state | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes |
| Sync resume and Up Next | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes |
| Sync personal playlists | ☑ Both ways | ☑ Both ways | ☑ Both ways |
| Sync 1–10 personal ratings | ☑ Both ways for movies, shows, and episodes | ☐ Tested Emby versions discard numeric writes. Plekt keeps the score and flags the failed delivery. | ☑ Both ways for movies, shows, and episodes |
| Preserve the original date when sending a past watch | ☐ Plex uses its current server time | ☑ Yes | ☑ Yes |
| Sync the account watchlist | ☑ One Watchlist per Plex account, shared across its servers | ☐ Available in Plekt | ☐ Available in Plekt |
| Receive owner-configured webhooks | ☑ Owned server with Plex Pass | ☑ Server owner enables delivery | ☑ Server owner enables delivery |

Silo supports personal connections with a Silo API key and household profiles linked by
the install administrator in **Settings → Users → Add from server**.
The [Silo support matrix](support-matrix.md#silo) lists the features exposed
in Plekt and the endpoint behavior verified on Silo build `build-3330`.
For Continue Watching removal sync (verified on Silo `b21744ba`, API v2), a native UI
dismissal hides an item from the Home Continue Watching section while keeping its
positive position in `/api/v2/progress?status=in_progress` (API dismissal endpoints
return `403` for Plekt's API key), while explicit `DELETE /api/v2/progress/{id}/position`
clears both and preserves `played=true`. Plekt detects removals from complete scoped
Home Continue Watching section snapshots corroborated with `in_progress`/catalog detail
(accepting both native Home dismissals and explicit position clears when not completed),
records an `item`-scoped dismissal, and clears Silo destinations via
`DELETE /api/v2/progress/{id}/position`.

### What changes on a shared server

- **Plex.** Shared connections get live playback through the notification
  WebSocket. Library polling picks up manual watched and unwatched changes.
  Owner session APIs, owner webhooks, and Tautulli history require owner access.
- **Emby and Jellyfin.** When the owner runs Plekt plugin 0.1.3 or later, Plekt
  pulls the signed-in user's playback events from it, so playback shows within
  seconds. Non-admin connections also poll that user's sessions (every 30 seconds
  without the plugin while a dashboard is open) and library. Jellyfin enables its unwatched polling fallback automatically
  for connections without a recent Plekt plugin webhook. On the tested
  versions, non-admin users could create and delete their own playlists even
  with content deletion disabled.
- **Emby ratings.** Emby 4.9.5.0, 4.10.1.0, and 4.10.2.0 accept a numeric rating
  write without persisting it. The separate Emby endpoint accepts a boolean
  like or dislike. Plekt verifies the stored numeric value and keeps the local
  score when delivery fails.

## Verification for release review

- Live checks covered sync between two Plex servers, overlapping libraries,
  and scoped shared Plex playing, pause, stop, and completion events.
- Two disposable Plex servers on one account replicated a cloud watched mark
  in about six minutes and kept the source timestamp. Plekt processed the two
  observed flags with one pending Manual Watch review and zero duplicate plays.
- Emby and Jellyfin non-admin accounts exposed only their own active sessions
  in the live check. Both passed personal playlist creation and deletion.
  Jellyfin's production polling runner imported a manual unwatch on its second
  observation with no webhook in the test runner.
- A local network emulation verified Plex URL refresh and failover, WebSocket
  reconnect, and HTTP polling during a WebSocket outage. A genuine off-LAN
  friend share and Plex Relay remain unverified.

### One Plex account per Plekt user

Plekt supports one Plex account per Plekt user. Once Plex is connected, Plex
leaves **Add Media Server** and a sign-in with a different Plex account is
rejected; signing in again with the same account still works. Manual Plex URL
and token entry is only the first-time fallback. The Plex card shows the main
server: the owned one, otherwise the earliest connected. Unticking every
library of a share keeps it connected with nothing monitored; **Disconnect** in
its section removes it. Signing in to Plex again with the same account keeps
every server's settings and library choices and refreshes the sign-in on all
of its shares. Existing setups that already hold two Plex accounts are
left as they are.

For the feature page, use the existing site template and link to the Media Servers
setup guide. Useful capture candidates are the Media Servers list with two servers
from one platform, one server's sync and library settings, and activity showing
distinct server names. Use test accounts and check captures for credentials
before publication.

Related references: [Provider support matrix](support-matrix.md),
[Settings](settings.md), [Plex](plex.md), [Emby](emby.md),
[Jellyfin](jellyfin.md), [Scheduled sync](scheduled-sync.md),
and [Personal ratings](personal-ratings.md).
