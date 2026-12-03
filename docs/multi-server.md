# Multi-server support

Feature page source for Plekt v2.5.0. Use the copy and capability table below when the
website is reviewed for the release.

## One watch history across your media servers

Connect multiple Plex, Emby, and Jellyfin servers to one Plekt account. Mix
your own servers with ones friends share with you, including two or more servers
of the same platform. Plekt keeps one watch history and resume state, even when
each server has its own item IDs and different library contents.

- **Choose your servers.** Sign in to Plex once and select your owned and
  friend-shared servers. Sign in separately with your own account on each
  Emby or Jellyfin server.
- **Keep linked and personal servers together.** A household user can keep a
  server linked by a Plekt administrator and add personal or friend-shared servers
  alongside it, including servers of the same platform.
- **Decide what each server syncs.** Open **Settings → Media Servers → Add Media
  Server**. Choose sync direction and monitored libraries for each server.
  Bidirectional sync is the default. Use **Source only** to import activity from
  a server while keeping Plekt's outbound changes on other servers.
- **Control where changes go.** Choose individual Force Sync targets. Configure
  Personal Rating Sync, Continue Watching and Next Up mirroring, and LAN pacing
  per server. Plex also has a per-server setting for historical watched sync.
  Friend-shared servers are excluded from Seerr availability checks by default
  and can be included per connection.
- **See which server an item came from.** When two or more servers of the same
  platform are connected, Plekt shows server names in activity, statistics, and
  links to the media apps. An offline or slow server has its own retry and
  backoff, so the other connections can keep syncing.

## Capability chart

The table covers owned and friend-shared connections wherever the server grants
access to the item. Ratings, playlist syncing, and mirroring use their respective
settings.

| Capability | Plex | Emby | Jellyfin |
| --- | --- | --- | --- |
| Add multiple servers | ☑ One Plex sign-in | ☑ Sign in per server | ☑ Sign in per server |
| Live Now Playing on shared servers | ☑ Plex notification WebSocket | ☑ Session polling | ☑ Session polling |
| Sync watched and unwatched state | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes |
| Sync resume and Up Next | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes | ☑ Both ways for movies and episodes |
| Sync personal playlists | ☑ Both ways | ☑ Both ways | ☑ Both ways |
| Sync 1–10 personal ratings | ☑ Both ways for movies, shows, and episodes | ☐ Tested Emby versions discard numeric writes. Plekt keeps the score and flags the failed delivery. | ☑ Both ways for movies, shows, and episodes |
| Preserve the original date when sending a past watch | ☐ Plex uses its current server time | ☑ Yes | ☑ Yes |
| Sync the account watchlist | ☑ One Watchlist per Plex account, shared across its servers | ☐ Available in Plekt | ☐ Available in Plekt |
| Receive owner-configured webhooks | ☑ Owned server with Plex Pass | ☑ Server owner enables delivery | ☑ Server owner enables delivery |

### What changes on a shared server

- **Plex.** Shared connections get live playback through the notification
  WebSocket. Library polling picks up manual watched and unwatched changes.
  Owner session APIs, owner webhooks, and Tautulli history require owner access.
- **Emby and Jellyfin.** Non-admin connections poll the signed-in user's sessions
  and library. Jellyfin enables its unwatched polling fallback automatically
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

For the feature page, use the existing site template and link to the Media Servers
setup guide. Useful capture candidates are the Media Servers list with two servers
from one platform, one server's sync and library settings, and activity showing
distinct server names. Use test accounts and check captures for credentials
before publication.

Related references: [Provider support matrix](support-matrix.md),
[Settings](settings.md), [Plex](plex.md), [Emby](emby.md),
[Jellyfin](jellyfin.md), [Scheduled sync](scheduled-sync.md),
and [Personal ratings](personal-ratings.md).
