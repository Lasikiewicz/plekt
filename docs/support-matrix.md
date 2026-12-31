# Provider support matrix

What Plekt syncs with each provider: what moves, for which item types, in which direction, how
changes reach Plekt and how you sign in. Each provider has its own section, so a link such as
`support-matrix.md#simkl` goes straight to one of them.

## How Plekt differs

- **One record.** Plekt keeps your watch history once, locally. Every connected server and
  tracker is brought in line with that record.
- **Multiple servers per user.** Connect multiple owned and/or friend-shared Plex, Emby, and
  Jellyfin servers under one canonical history, each with its own sync role (**Two-way** by
  default, or **Plekt reads from this server only**, **Plekt writes to this server only**, or **Monitor only**) and monitored libraries.
- **No pairs.** You do not set up "Plex to Trakt" or "Emby to Jellyfin" links. Connect each
  server or tracker once and a change on any of them reaches all the others.
- **Every connected service in sync.** A watch, unwatch, rating or resume position made on one
  service is applied to every other writable service that supports it.

"Not yet" means Plekt does not do this today. It is not a promise of a date.

| Provider | Role | Section |
| --- | --- | --- |
| Plex | Media server | [Plex](#plex) |
| Emby | Media server | [Emby](#emby) |
| Jellyfin | Media server | [Jellyfin](#jellyfin) |
| Silo | Media server | [Silo](#silo) |
| Trakt | Watch tracker | [Trakt](#trakt) |
| Simkl | Watch tracker | [Simkl](#simkl) |
| Tautulli | Plex history source | [Tautulli](#tautulli) |
| Seerr | Requests | [Seerr](#seerr) |
| TMDB, TheTVDB, Fanart.tv, OMDb, YouTube, AniDB | Metadata | [Metadata sources](#metadata-sources) |

The media server, Tautulli and Seerr sections are written by hand from the provider pages
([Plex](plex.md), [Emby](emby.md), [Jellyfin](jellyfin.md)) and the code. The Trakt and Simkl
tables are generated from the trackers' capability tables by `npm run support-matrix`, and a
test fails when they drift from the code.

## Plex

Supports multiple owned and/or friend-shared Plex servers per user, all from one Plex account.

| | |
| --- | --- |
| Direction | Both ways (configurable per server: Two-way default, Plekt reads from this server only, Plekt writes to this server only, or Monitor only) |
| Sign-in | Plex authorization with a PIN tied to a device key Plekt generates (select one or more owned or shared servers), or a manual server URL, token and account name |
| Changes arrive by | Owned: Plex webhooks (needs Plex Pass), Plex notification WebSocket, `/status/sessions` polling, and scheduled catch-up/unwatched polling. Friend-shared: Plex notification WebSocket (live Now Playing & playback) and scheduled library/unwatched polling |

| What syncs | Status | Item types |
| --- | --- | --- |
| Watched and unwatched state | Yes, both ways | movies, episodes |
| Resume position and Up Next | Yes, both ways | movies, episodes |
| Ratings | Yes, both ways | movies, shows, episodes |
| Watchlist | Yes, both ways, with the Plex account watchlist | movies, shows |
| Playlists | Yes, both ways | movies, episodes |
| Collections | Not yet | - |

**Friend-shared Plex server capabilities and limits:**

- **Same Plex login:** Sign in with your own Plex account and pick shared servers alongside owned servers; no separate server owner token is required.
- **Inbound:** The Plex notification WebSocket delivers live Now Playing and playback activity; scheduled library and unwatched polling catches manual watched/unwatched toggles.
- **Outbound:** Watched/unwatched writes, resume progress, ratings, and playlists work normally.
- **Limits:** No owner webhooks (and `/status/sessions` owner polling requires an owner account), no Tautulli history import from a friend's server, and Plex's API does not accept historical watch dates (watches are stamped at the Plex server's current clock time).

Details: [plex.md](plex.md), [personal-ratings.md](personal-ratings.md),
[personal-watchlist.md](personal-watchlist.md).

## Emby

Supports multiple owned and/or friend-shared Emby servers per user.

| | |
| --- | --- |
| Direction | Both ways (configurable per server: Two-way default, Plekt reads from this server only, Plekt writes to this server only, or Monitor only) |
| Sign-in | Emby server URL, username and password (separate login per server; Plekt keeps only the token), or a manual server URL, API key and user ID |
| Changes arrive by | Owned (or granted): the Plekt Emby plugin or Emby's built-in webhook (`?server=<connectionId>` when multiple Emby servers are connected), `/Sessions` polling, and scheduled catch-up/unwatched polling. Non-admin / friend-shared: the Plekt Emby plugin event feed (plugin 0.1.3 or later), `/Sessions` polling and scheduled library/unwatched polling |

| What syncs | Status | Item types |
| --- | --- | --- |
| Watched and unwatched state | Yes, both ways (with original watch dates via `DatePlayed`) | movies, episodes |
| Resume position and Up Next | Yes, both ways | movies, episodes |
| Ratings | Yes, both ways (see the note below) | movies, shows, episodes |
| Watchlist | No: Emby has no account watchlist, so the watchlist stays on Plex | - |
| Playlists | Yes, both ways | movies, episodes |
| Collections | Not yet | - |

**Non-admin / friend-shared Emby server capabilities and limits:**

- **Separate login & identity fallback:** Sign in with your account on that Emby server; when `/System/Info` returns `403`, Plekt falls back to `/System/Info/Public` to verify server identity.
- **Inbound:** With Plekt plugin 0.1.3 or later on the server, Plekt pulls your own playback events from it with your sign-in. Live Now Playing also uses `/Sessions` polling, and scheduled library/unwatched polling picks up watched/unwatched changes. Plugin-version checks that return `403` are ignored cleanly; owner webhooks are unavailable unless the server owner grants or configures webhook delivery for you.
- **Outbound:** Watched/unwatched writes (including historical watch dates via `DatePlayed`), resume positions, and playlists work normally.
- **Known rating limitation:** Emby 4.9.5.0, 4.10.1.0 and 4.10.2.0 return HTTP `204` while leaving the numeric personal rating unset. Plekt reads the item back, flags the failed delivery and retains the rating locally. [Emby integration](emby.md)

Details: [emby.md](emby.md), [personal-ratings.md](personal-ratings.md),
[personal-watchlist.md](personal-watchlist.md).

## Jellyfin

Supports multiple owned and/or friend-shared Jellyfin servers per user.

| | |
| --- | --- |
| Direction | Both ways (configurable per server: Two-way default, Plekt reads from this server only, Plekt writes to this server only, or Monitor only) |
| Sign-in | Quick Connect, or Jellyfin server URL, username and password (separate login per server; Plekt keeps only the token), or a manual server URL, API key and user ID |
| Changes arrive by | Owned (or granted): the Plekt Jellyfin plugin or the Jellyfin Webhook plugin (`?server=<connectionId>` when multiple Jellyfin servers are connected), `/Sessions` polling, and scheduled catch-up/unwatched polling. Non-admin / friend-shared: the Plekt Jellyfin plugin event feed (plugin 0.1.3 or later), `/Sessions` polling and scheduled library/unwatched polling |

| What syncs | Status | Item types |
| --- | --- | --- |
| Watched and unwatched state | Yes, both ways (with original watch dates via `datePlayed`) | movies, episodes |
| Resume position and Next Up | Yes, both ways | movies, episodes |
| Ratings | Yes, both ways | movies, shows, episodes |
| Watchlist | No: Jellyfin has no account watchlist, so the watchlist stays on Plex | - |
| Playlists | Yes, both ways | movies, episodes |
| Collections | Not yet | - |

**Non-admin / friend-shared Jellyfin server capabilities and limits:**

- **Separate login & identity fallback:** Sign in with Quick Connect or your account on that Jellyfin server; when `/System/Info` returns `403`, Plekt falls back to `/System/Info/Public` to verify server identity.
- **Inbound:** With Plekt plugin 0.1.3 or later on the server, Plekt pulls your own playback events from it with your sign-in. Live Now Playing also uses `/Sessions` polling, and scheduled library/unwatched polling picks up watched/unwatched changes. Plugin-version checks that return `403` are ignored cleanly; owner webhooks are unavailable unless the server owner grants or configures webhook delivery for you.
- **Outbound:** Watched/unwatched writes (including historical watch dates via `datePlayed`), resume positions, ratings, and playlists work normally.

Details: [jellyfin.md](jellyfin.md), [personal-ratings.md](personal-ratings.md),
[personal-watchlist.md](personal-watchlist.md).

## Silo

Plekt binds each personal or household connection to one Silo server and one
profile. Tests against shared libraries covered profile history import,
two-way movie and episode state with Jellyfin, and Silo playback delivery to
Trakt and Simkl. Continue Watching removal and recovery were verified on Silo
`b21744ba`.

| | |
| --- | --- |
| Direction | Watched/unwatched and resume are routed by each connection's sync role; outbound writes require configured Silo Watch Sync webhook |
| Sign-in | Silo server URL and API key: a Full access key for the account (sets up the webhook automatically), or a key limited to `catalog:read`, `watch:read` and `watch:write` plus a webhook added by hand. A read-only `admin:monitor:read` key enables finalized-playback recovery |
| Changes arrive by | Monitoring-key real-time WebSocket session lifecycle (`session.started`, `session.paused`, `session.resumed`, `session.stopped`) with finalized-playback recovery and scheduled REST catch-up; profile reads reconcile watched and resume state. Watched and resume changes use the live feed with a limited key and a check about once a minute with a Full access key. Outbound timestamped webhook plus profile readback |

| What syncs | Plekt capability | Verification |
| --- | --- | --- |
| Watched and unwatched state | Yes, movies and episodes | Verified two-way movie and episode state with Jellyfin, including episode webhook writeback |
| Manual Watch review | Silo played flags without playback wait for review. Dismiss marks the item unplayed on Silo and every other connected app | Dismiss reached Silo live. Silo numbers are read in aired order for shows set to another episode order (live-verified 18 December 2026). An app whose episode list has no item with the exact TVDB episode id is skipped and named; other mismatches leave the review pending |
| Resume position | Yes, movies and episodes | Verified two-way movie and episode resume with Jellyfin |
| History import | Yes, explicit preview and import from profile export | Plekt imported a streamed movie and episode with their original export timestamps |
| Personal ratings | Unavailable in Plekt for Silo | PUT/GET/DELETE passed for movies and series; episode ratings returned 404 |
| Watchlist | Unavailable in Plekt for Silo | PUT/GET/DELETE passed for movies, series, and episodes. TMDB title requests were disabled on the test server |
| Playlists | Not yet | No v2 playlist routes; requests returned 404 |
| Continue Watching / Next Up | Continue Watching removals and newer playback sync. Full Up Next queue mirroring is unavailable | Verified removal and revival with Silo as a source and destination across Plex, Emby, Jellyfin and Plekt |
| Now Playing | Yes, movies and episodes with a direct or inherited monitoring key. Household sessions also work when Silo grants the credential access | A regular scoped primary-profile key received 403 from household sessions on `b21744ba`. The primary profile's native Silo login returned 200 for the same endpoint |
| Preserve original watch dates | Yes, through timestamped writeback | Distinct timestamps are supported; identical plays of one title in the exact same second collapse into one Silo history row |
| Failed writes and repair | A failed Silo write is retried by the background sweep; rows written before Silo was connected are left to initial sync. Deleting a Silo-sourced watch records a suppression at that watch's exact timestamp so Silo cannot re-import the same dated play. A manual mark in Silo has no date, so a deleted one stays deleted until the title is marked again or played in Silo. Restore repair offers Retry on Silo | Sweep retry, deleted-watch suppression row creation and Retry on Silo live-verified 18 December 2026. Deleted movie and episode marks stayed deleted on later scans under `WATCH_IMPORT_MODE=now`, and returned after a new mark, on `b21744ba` (30 December 2026) |
| Watch-history restore | Replays the restored state to Silo with original dates. Silo keeps a newer change of its own, which counts as an expected skip. The full wipe does not clear Silo | Live-verified 30 December 2026 on `b21744ba`: restored original date (`2026-11-15T12:00:00Z`), kept newer Silo play and unwatch as expected skips (`0` failures/issues), and full wipe left an unrelated watched movie played |

Plekt reads profile state before retrying an uncertain timestamped webhook
delivery. If you unwatch a title in Silo while Plekt is sending an older watch,
Silo keeps the unwatch and Plekt records an expected skip instead of marking it
watched again. Plekt sees this when the item was watched before the send, or
from Silo's webhook log, which only the account's primary profile can read
(live-verified on `b21744ba`, 18 December 2026). Seerr availability checks are unavailable.
See [Silo connection settings](settings.md#silo-watch-sync).

## Trakt

Written from the Trakt adapter's capability table. Do not edit the block between the markers.

<!-- generated:tracker:trakt:start - run `npm run support-matrix`, do not edit by hand -->

| | |
| --- | --- |
| Direction | Both ways: Plekt reads your Trakt history and sends new watches, ratings and unwatches back. With Import only it never writes to Trakt |
| Sign-in | Device code: Plekt shows a code and you approve it on trakt.tv |
| Changes arrive by | scheduled sync, media-server events, your own actions (Check now, Sync now) |

| What syncs | Status | Item types |
| --- | --- | --- |
| Watched state into Plekt | Yes | movies, episodes |
| Play history into Plekt, each play with its date | Yes | movies, episodes |
| Mark watched from Plekt | Yes | movies, episodes |
| Mark unwatched from Plekt | Yes | movies, episodes |
| Send a play with its original date | Yes | movies, episodes |
| Send repeat plays | Yes | movies, episodes |
| Ratings into Plekt | Yes | movies, shows, episodes |
| Set a rating from Plekt | Yes | movies, shows, episodes |
| Clear a rating from Plekt | Yes | movies, shows, episodes |
| Resume position | Not yet | - |
| Watchlist | Not yet | - |

<!-- generated:tracker:trakt:end -->

Dropped shows also sync both ways via Trakt's hidden dropped list (dropped movies stay local in
Plekt). Details: [settings.md](settings.md), [auth.md](auth.md), [personal-ratings.md](personal-ratings.md).

## Simkl

Written from the Simkl adapter's capability table. Do not edit the block between the markers.

<!-- generated:tracker:simkl:start - run `npm run support-matrix`, do not edit by hand -->

| | |
| --- | --- |
| Direction | Both ways: Plekt reads your Simkl library and sends new watches and ratings back. With Import only it never writes to Simkl |
| Sign-in | Device code: Plekt shows a code and you approve it on simkl.com |
| Changes arrive by | media-server events, your own actions (Check now, Sync now) |

| What syncs | Status | Item types |
| --- | --- | --- |
| Watched state into Plekt | Yes | movies, episodes |
| Play history into Plekt, each play with its date | Not yet | - |
| Mark watched from Plekt | Yes | movies, shows, episodes |
| Mark unwatched from Plekt | Not yet | - |
| Send a play with its original date | Not yet | - |
| Send repeat plays | Not yet | - |
| Ratings into Plekt | Yes | movies, shows |
| Set a rating from Plekt | Yes | movies, shows |
| Clear a rating from Plekt | Yes | movies, shows |
| Resume position | Not yet | - |
| Watchlist | Not yet | - |

<!-- generated:tracker:simkl:end -->

Simkl only checks for changes when you ask or when a media server reports one; it is never
polled on a schedule. Ratings are sent only for a movie already completed with a known watch
date or a show already on a Simkl list, so a rating cannot create watched history by accident.
Dropped shows and movies also sync both ways with Simkl's Dropped list, restoring the title's
previous non-Completed list on un-drop. See [personal-ratings.md](personal-ratings.md) and
[settings.md](settings.md).

## Tautulli

| | |
| --- | --- |
| Direction | Into Plekt only |
| Sign-in | Tautulli server URL and API key, saved once as the Tautulli live connection and stored separately from the Plex connection |
| Changes arrive by | A one-time import you start yourself, with a preview before anything is written; the history of each Plex user you add from your server; and a check for a completed play when a Plex watch waits for review |

| What syncs | Status | Item types |
| --- | --- | --- |
| Watch history import | Yes, one time | movies, episodes |
| Plex users and their past history when you add them | Yes | movies, episodes |
| Settling Plex watches waiting in Manual Watch Review | Yes | movies, episodes |
| Anything sent back to Tautulli | No | - |

A local watch-history backup is made before a confirmed one-time import. See [settings.md](settings.md).

## Seerr

Overseerr and Jellyseerr.

| | |
| --- | --- |
| Direction | Availability into Plekt, requests out of Plekt. No watch state moves. |
| Sign-in | Seerr server URL and API key. Other Plekt users can share the administrator's, each matched to their own Seerr account |
| Changes arrive by | Your own actions: Plekt asks Seerr when you open a detail page, the watchlist or the Requests page, or press a request button |

| What syncs | Status | Item types |
| --- | --- | --- |
| Availability labels on detail pages | Yes | movies, shows |
| Requesting a title from Plekt: detail pages, watchlist cards, Discover menu | Yes | movies, seasons |
| Requesting specials | Jellyseerr and Seerr, when special episode requests are on there. Not Overseerr, which has no setting for it | specials |
| Choosing the server, quality profile, root folder and tags | Yes, for accounts with that permission on Seerr | movies, seasons |
| How many requests are left | Yes, in the request dialog | movies, seasons |
| Several Plekt users on one Seerr, each as themselves | Yes, once matched. A reverse proxy has to forward `X-API-User` | movies, seasons |
| Request state (downloading, awaiting approval, approved, failed, declined, blocked) | Yes | movies, seasons, separately for 4K |
| Requests page: your own requests, and cancelling a pending one | Yes | movies, seasons |
| Offering the next season when you finish the last one in your library | Yes, on the show page and the Requests page. Each user can turn it off | seasons |
| Reporting a video, audio, subtitle or other issue | Yes, for accounts with that permission, when Seerr has the title | movies, shows, seasons, episodes |
| Everybody's requests, approving and declining | Yes, for request managers | movies, seasons |
| Retrying a failed request | Yes, for request managers | movies, seasons |
| Watch state, ratings, watchlist, playlists | No | - |

See [media-detail.md](media-detail.md) and [settings.md](settings.md).

## Metadata sources

TMDB, TheTVDB, Fanart.tv, OMDb, YouTube and optional AniDB supply posters, summaries, episode
lists, trailer details and external ratings. They are read-only sources, not sync targets, so
they have no direction or watch state. What each one provides, how keys are entered and how
results are cached is in [metadata.md](metadata.md).

## Mobile title links

Movie and series details can open the title in the media app, and so can the App Used buttons on the dashboard's part watched cards (an episode opens its show). On Android, Plex, Emby and Silo are on by default and open the web page if the app is missing. On iOS, Plex and Silo are off by default; enable each installed app in Appearance. Silo uses its active server and supports movie TMDB and series TVDB item links. Jellyfin on both systems, Emby on iOS, multiple Silo connections and other Silo ID formats retain web links, because those apps do not open a given title from a link.
