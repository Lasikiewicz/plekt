# Now Playing

The dashboard's "Now Playing" row is backed by the current live-session and scheduler
data described below.

An authoritative restore pauses live-session tracking while it owns watch state.
The minute scheduler checks for an orphaned restore before applying that pause and
recovers it after its heartbeat is more than three minutes old. Playback detection
then resumes on the live-session poller's next tick.

## What feeds it

`handleNowPlaying` (`server/src/routes/sync.js`) merges **two** SQLite sources:

1. **`live_tracking_cache`** - written by an independent live-session poller
   (`server/src/utils/liveSessionPoller.js`, using `refreshLiveSessions()` in
   `server/src/utils/liveSessionCompletion.js`), which polls Plex/Emby/Jellyfin directly and
   snapshots whatever is currently playing. Only rows with `completed_at IS NULL`
   are returned.
2. **`active_sessions`** - written by the shared webhook and plugin-feed `active` phase
   (`upsertActiveSession`). These have a configurable TTL (**5 minutes by default**):
   `listActiveSessions` deletes any row whose `updated_at` is older than the active
   session TTL before returning.

The merge de-duplicates by `(source, title, season, episode)` and sorts by
`updated_at` desc. A session can reach Now Playing via the poller, via a
webhook, via the plugin feed, or through more than one path. An Emby pause or
resume event updates the playback state of its matching session between polls.
Progress events preserve that state until an explicit state change or a newer
session poll. An Emby session reported only by events can show **Paused** too.

The Emby Continue Watching rail is refreshed by a zero-position playback-session
touch after Plekt marks the watched predecessor. Those callbacks carry the
reserved `plembfin-up-next-seed` device id and are rejected before they can create
an `active_sessions` row; the touch does not write resume progress or increment a
play count. Rows written by older alpha builds are removed when
`listActiveSessions()` projects the response, and matching cached poll rows are
excluded from Now Playing as well.

### Live-session poller cadence

The elected worker refreshes the admin and every active added user in that user's
database context, polling and tracking live sessions **per `connectionId`**
(`liveSessions.js`). Each connection maintains isolated error backoff (`30s` -> `60s` ->
`120s` -> `300s`) and a 5-minute `403` cooldown, so one unreachable or `403` server never
stalls polling or clears active sessions on other servers.

For Plex connections:

- **Owned / admin Plex servers** read `/status/sessions` once per server per poll. When
  multiple Plekt users share an owned Plex server, sessions are assigned by Plex user ID
  to connections on that same server; missing IDs and unmatched users are ignored.
  Non-owner connections on that server do not call the owner-only session endpoint (if the
  owner connection is absent or fails, those recipients preserve cached playback rather
  than inferring a stop; only session data is handed over while history, progress, and
  completion writes use the recipient's own settings and credentials).
- **Friend-shared Plex servers** return `403` on `/status/sessions` and are skipped by
  the session HTTP poll. Instead, `plexWsSessions.js` consumes user-scoped
  `WS /:/websockets/notifications` (`PlaySessionStateNotification`) frames and resolves
  item metadata with a 5-minute cache (`METADATA_CACHE_TTL_MS`) to feed live Now Playing,
  progress tracking, and completion.

Disabled or stopped Plekt accounts are excluded. Existing duplicate account connections
receive a session only once (admin first). Missing-session confirmation and outage retry
state are separate per user and per connection.

An empty Plex User element with only Player userID 1 is ambiguous: unauthenticated
playback can be reported that way even when a person intended to use a shared account.
It is excluded from account routing, rather than assigned to the owner. Plex must supply
the authenticated user's identity; explicit User IDs take priority over Player IDs.

Completed-session tracker dispatch reuses the intent captured with the local watch
record. If interrupted after insertion, it resumes that pending dispatch rather than
creating a second competing intent or skipping the saved watch.

`live_tracking_cache` used to be refreshed only once a minute, inside the same
scheduler tick as backups, TMDB prewarm, and catch-up sync - a session starting
or ending could take up to 60s to show up or clear. `liveSessionPoller.js` now
runs on its own timer instead, independent of that tick, and is
activity-adaptive: it polls every 10s while a session is currently playing, and
backs off to five minutes while idle to reduce background requests. Set up the
server plugin or playback webhooks for prompt activity updates; idle polling is
a fallback for missed events for all connections, including those without webhooks.
Startup and explicit refresh signals can request an earlier check. Once polling
detects a session, it returns to ten-second checks.

While a dashboard is open, idle checks are faster for some servers. A dashboard counts
as open for a Plekt user while that user requested `/api/now-playing` within the last
30 seconds (`liveSessionViewers.js`; the frontend polls every 10 seconds while the tab
is visible). For that user, Emby and Jellyfin connections that delivered no plugin or
webhook event to this Plekt in the last 7 days, including connections that never
delivered one, are checked every 30 seconds instead of every five minutes. Delivery is
recorded per connection (`connectionEventsReceived` in the user's runtime state, at most
one write per connection per 10 minutes) by `handleWebhook` once an event is routed to
a connection; synthetic Up Next seed callbacks and the Media Servers plugin-list check
do not count (`pluginVersionsSeen` stays the plugin update notice's record). In practice these are servers shared with
you, where the owner's plugin posts only to the owner's Plekt. These short checks
request only those connections: Plex and every connection that does receive plugin or
webhook events keep the normal cadence, and per-connection backoff and `403`
cooldowns still apply. A short check reconciles only cached rows of the connections it
polled, so sessions on other servers are never treated as stopped by it. Playback found
on a short check switches the poller to its ten-second cadence for everything. With no
dashboard open, the five-minute idle check is unchanged. The once-a-minute scheduler
tick no longer calls the same fetch itself - that would just poll the same
session endpoints a second time for no benefit - it only reads the cache the
poller already keeps current.

### Plugin event feed (Emby and Jellyfin)

When the Emby or Jellyfin server runs Plekt plugin 0.1.3 or later, Plekt
pulls that user's playback events itself, so a server shared with you reports playback
within seconds with no webhook setup by the owner. `server/src/utils/pluginEventFeed.js`
runs one long poll (`GET {baseUrl}/Plekt/Events?after=<seq>&wait=25`, the connection's
own Emby token or Jellyfin authorization) per qualifying connection per active Plekt
user, in the elected worker, started and stopped with the live-session poller
(`workerCoordinator.js`). Connections are re-read every minute and when settings change;
an edited connection restarts its loop, a removed one stops.

- **Which connections:** enabled Emby/Jellyfin connections with a credential, not linked
  through the administrator, with no webhook event delivered in the last 7 days
  (`connectionEventsReceived`). A connection whose webhooks reach this Plekt keeps them as
  its one route (feed state `webhook`). Feed deliveries never write
  `connectionEventsReceived`, so the feed never switches itself off.
- **Processing:** each payload is the plugin's webhook JSON for that user and goes through
  `handleWebhook` as if posted with `?server=<connectionId>`, with every webhook guard
  (Up Next seed rejection, echo checks, rewatch and played-flag rules, library monitoring,
  user matching). Only the webhook token check is skipped: the request is built in
  process with a marker symbol (`FEED_EVENT`, `pluginEventFeedState.js`) no HTTP request
  can carry. Active playback events update sessions exactly like webhooks. Jellyfin
  plugin 0.1.3 leaves pause and resume detection to the regular session poller.
- **Dedupe:** if the same event arrives by webhook and by feed (for example while a
  connection moves from feed to webhook), the second copy from the other route within five
  minutes is dropped (identity: source, event, phase, item, user, session, device,
  position, played date). Within the feed, the `seq` cursor never processes an event twice.
- **Cursor and reconcile:** the first request (`wait=0`, no cursor) only learns `bootId`
  and `latestSeq`, so events buffered before Plekt started are never replayed as new
  plays. A changed `bootId` (plugin restart) resets the cursor; the first poll, a restart
  and a `gap` poke the live-session poller for a reconcile.
- **Missed events:** a failed request keeps the cursor and `bootId`, because the plugin holds
  each user's last 200 events for 15 minutes. The next request uses `wait=0`, and what
  happened in between is delivered once: watched and unwatched marks, and playback stops
  with the time they happened (a completed play counts from then, a partial one carries its
  position). Missed starts, progress and pauses are skipped; the poller is poked instead. Of
  several missed marks on one item only the last counts, and a mark older than a change made
  in Plekt during the gap is dropped. A plugin that restarted meanwhile has a new `bootId`,
  so its old events are not replayed.
- **Failures:** `404` (no feed-capable plugin) and `enabled: false` (owner turned the feed
  off) stop the loop and check again after 30 minutes; `401`/`403` wait 5 minutes; `429`
  honours `Retry-After`; network and other errors back off 30s, 60s, 120s, then 300s.
  State changes are logged once, not per retry, and one connection never delays another.
  Every start re-detects at once (nothing persisted is reused as a wait), and Media
  Servers opening (`GET /api/plugin-updates?refresh=1`) or a card's Recheck wakes that
  user's waiting loops early, at most once a minute per loop, so a plugin installed
  meanwhile is found without waiting 30 minutes.
- **After an outage:** when the server answers the feed again after failures (any `200`,
  or a `404`), Plekt ends that connection's live-session poll backoff and pokes the poller,
  so Now Playing reconciles at once instead of keeping the last cached rows for up to five
  more minutes while the backoff runs out.
- **Owner switch:** a waiting long poll re-reads the plugin's switch when it ends, so
  turning the feed off shows as `disabled` within about 25 seconds.
  The long poll bypasses the per-host outbound governor so it never holds a slot that
  ordinary requests to that server need.
- **Status:** each Plekt user's `pluginEventFeeds` runtime state records per connection
  `state` (`connected`, `disabled`, `unavailable`, `error` with a `reason`, or `webhook`),
  `pluginVersion`, `lastEventAt`, `since`, `pluginInstalled` (true when the feed answers or
  the plugin is detected after a `404`, false when not detected, null when unknown) and
  `serverAdmin` (whether the connection's user administers the server, from
  `Policy.IsAdministrator` on `/Users/{id}`); `GET /api/plugin-updates` returns it as
  `eventFeeds`. A state saved before the feed started in this process (before a
  restart, or in the minute before the worker starts its pollers) is reported as
  `checking` with the saved state as `previousState`. Detection after a `404` (`detectPluginInstalled`, `detectServerAdmin`) uses
  the ordinary outbound helper and runs again at each 30-minute recheck; see
  [emby.md](emby.md) and [jellyfin.md](jellyfin.md) for the per-server requests and
  [settings.md](settings.md) "How updates arrive" for the labels. While a feed is connected, its connection is left out of the 30-second
  dashboard check above; without one, that check stays the fallback.

Two things poke the poller to run promptly instead of waiting out its
current interval. Pokes keep at least one second between poll starts, so a
burst of notifications cannot produce a continuous request loop:

- Plex's notification WebSocket (`server/src/utils/plexNotificationListener.js`,
  see [plex.md](plex.md)) also carries a `playing` frame (`PlaySessionStateNotification`)
  the instant a Plex session starts, pauses, resumes, or stops. On owned servers, that
  frame carries no more than a ratingKey and playback state - not enough to build a full
  session row on its own - so it is used as a "something changed, refresh now" poke for
  the `/status/sessions` poller. On friend-shared servers (where `/status/sessions` is
  unavailable), `plexWsSessions.js` combines those frames with a 5-minute cached
  `/library/metadata/{ratingKey}` lookup to build the live session directly.
- `handleNowPlaying` pokes the poller whenever a request arrives more than 20s
  after that Plekt user's last one - i.e. a browser tab was just opened or just became
  visible again - so the first view after a gap doesn't wait out the poller's
  own idle interval. The response itself is never delayed by this: it always
  serves whatever is already cached, and the poke's fresher data lands in time
  for the next 10s frontend poll.
- Emby and Jellyfin have no equivalent WebSocket poke wired up today. Their
  plugins and playback webhooks can still write active-session data immediately;
  polling remains enabled as a fallback for missed events and session reconciliation.
  A connected plugin event feed (see above) reports starts within seconds. Without
  plugin events for this Plekt user (for example a server shared with you whose
  plugin has no feed), start detection takes up to about 30 seconds while a dashboard is open,
  and can wait for the five-minute idle poll when none is. These session checks are
  separate from the default 15-minute watched-history catch-up sync.

### Not mistaking a poll blip for a real stop

`refreshLiveSessions()` (`server/src/utils/liveSessionCompletion.js`) reconciles the previous
`live_tracking_cache` rows against whatever the latest poll returned; anything
previously tracked that isn't in the new result is treated as stopped, and
either recorded as a completed watch (progress past the watched threshold) or
a resume/progress update (below it). A Plex session that ends below the threshold is still a
completed watch when Plex itself marked it watched during that session
(see [plex.md](plex.md)). Two safeguards keep a poll problem from
being misread as the session actually stopping:

- **A failed fetch to a server is not treated as "nothing is playing" on
  it.** `fetchLiveSessions()` (`server/src/utils/liveSessions.js`) reports
  both `failedConnections` (per `connectionId`, including connections currently in
  per-server backoff) and `failedSources` (when all configured connections of a platform
  fail); a cached row from a server that just failed is left untouched and re-checked next
  poll, instead of every session on that server or platform looking like it stopped because
  of one bad request.
- **A session has to be missing across two consecutive successful polls of
  its platform before it's treated as stopped**, not just one
  (`MISSING_LIVE_SESSION_CONFIRMATION_POLLS`). This absorbs a Plex session-key
  change - e.g. a transcode/quality switch assigns the still-playing item a
  new session id - without needing to fix the id matching itself. The poller
  stays on its fast interval while a confirmation like this is pending, so the
  worst-case delay before a genuine stop is recorded is about two poll
  intervals, not one poller cycle plus a fall back to the slow idle interval.

- **A stale or paused cached row is never promoted to a completed watch.** A
  missing row whose last provider snapshot is older than five minutes is
  discarded as historical cache data, and a high-progress row last seen paused
  is discarded rather than treated as playback completion. This intentionally
  prefers a missed watch over a phantom watch after a restart or poller outage.

Without these, the symptom looks like: Now Playing (or a title's resume
position) drops to "partially watched" even though playback never stopped -
one bad request or one session-id change was enough to make the reconciliation
think it had.

```text
Plex/Emby/Jellyfin
   |  (adaptive poll: 10s active / 5m idle)    (webhook "active" events)
   |  (30s idle for Emby/Jellyfin without plugin events while a dashboard is open)
   v                                                  |
liveSessionPoller.js -> live_tracking_cache   active_sessions <- handleWebhook (phase=active)
        ^                       |                     |
        |                       `-- handleNowPlaying merges both --'
   poke() from Plex "playing"                   |
   WebSocket frame, or a                  GET /api/now-playing
   Now Playing viewer                            |
   showing up after a gap              app.js loadActiveSessions() (polled every 10s)
```

## Frontend (polling)

- `startHistoryPolling()` (`public/modules/sync.js`) starts a `setInterval` that
  calls `loadActiveSessions()` every `NOW_PLAYING_POLL_MS` (10s).
  `stopHistoryPolling()` clears it.
- `loadActiveSessions()` does a plain `fetch` of `/api/now-playing`, parses the
  JSON array, then calls `setActiveSessions()` -> `renderActiveSessions()`.
- **Visibility gating**: polling runs on every view, not just the dashboard, so a
  watched/unwatched change is picked up no matter what page is open; it only stops
  on `visibilitychange` (`pollNowPlayingOnce()` bails + clears the interval whenever
  `document.hidden`) or when signed out. `handleNowPlaying` is a cheap local
  SQLite read (no outbound calls to Plex/Emby/Jellyfin), so polling continuously
  across views has negligible cost.
- Mobile resume boundaries also include `pageshow` and `focus`. They force a fresh
  `/api/now-playing` request and invalidate any request that was suspended while the
  page was backgrounded, so a restored phone tab cannot stay on its old in-memory
  Now Playing snapshot.
- The `X-Now-Playing-Refresh` response header signals that watch history changed -
  a webhook fired, or the Plex notification listener (`handlePlexLibraryItemChange`
  in `server/src/scheduler.js`, see [plex.md](plex.md)) detected a watched/unwatched
  change. When it changes, `loadActiveSessions` triggers `loadHistory()` and, if
  the user is currently on the Explorer or History view, also clears derived UI
  caches and re-renders that view so the change shows up immediately.
- **Server disambiguation (`server-disambiguation.js`):** when only 1 server of a
  platform is connected, the Now Playing card shows the platform icon for Plex, Emby,
  Jellyfin, or Silo. When two or more servers of the same platform are connected,
  each badge identifies its server in the tooltip and accessible label.

## Posters

A live session's `posterUrl` is the **raw media-server thumb path** (e.g. Plex
`/library/metadata/.../thumb/...`), not a cached image. A browser on the public
`https://` site can't load that directly: the media server is usually `http://`
on the LAN (mixed-content blocked, and the LAN address isn't reachable remotely).
So the now-playing card renders a `poster-fallback` span and hydrates it through
`/api/poster?id=<media_key>`, the same server-side fetch-and-cache pipeline that
backs history posters (artwork lands in `/media/posters/*.webp`).

`handlePoster` resolves the `id` in this order: watch record -> `media_key` ->
`playback_progress` -> **live session**. The live-session step
(`findLiveSessionPosterRow`) matches the `media_key` against `live_tracking_cache`
and `active_sessions`, then synthesizes a row carrying the thumb path as
`poster_url`. Without it, a currently-playing item that has never been watched
exists in none of the watch tables, so `/api/poster` returns **404** and the
poster never loads. The cache is keyed by `media_key`, so once the episode becomes
a real watch record it reuses the same cached artwork.

## Transport contract

`GET /api/now-playing` returns a JSON array. The client calls it every 10 seconds while
the document is visible and the user is authenticated. The endpoint does not use an
SSE stream; it reads the local SQLite sources described above and performs no outbound
media-server requests.

## Diagnosing "Now Playing is wrong"

Work outside-in:

1. **Is the data in the database?** Run:
   ```sh
   # Use data/plembfin.db instead if this install already has that database.
   sqlite3 data/plekt.db "SELECT title, source_platform, last_progress, completed_at FROM live_tracking_cache ORDER BY updated_at DESC LIMIT 10;"
   ```
   With media playing you should see rows with `completed_at` = NULL.
   - If empty/stale -> the live-session poller isn't reaching the servers. Check the
     server logs for "Live session poller failed" or "Live session fetch failed".
     Confirm the Plex/Emby/Jellyfin URLs in Settings are reachable from the Plekt
     server.
   - If all rows have `completed_at != NULL` -> they were marked complete after
     reaching the watched threshold (90% by default) and disappearing, so they
     won't show. Expected.

2. **Does the API return it?** DevTools -> Network -> filter `now-playing`. You should
   see repeating requests every 10s returning a JSON array. If the array has
   sessions but the grid is empty, check `renderActiveSessions()` /
   `setActiveSessions()`.

3. **Auth?** A `401` means the session cookie or API key isn't being sent. Check
   that you're signed in and the `plembfin_session` cookie is present.
