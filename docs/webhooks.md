# Webhooks

## Port advisory

Inside Docker, Plekt always listens on 5055; the compose files publish it on host port 5056 (changed
from 5055 on 6 October 2026). A webhook still aimed at the old host port fails silently, so Plekt
checks at startup and shows a dismissable notice on the dashboard.

- Set `PLEKT_PUBLISHED_PORT` to the host port you open Plekt on. The compose files set it to 5056.
  If it is unset, Plekt logs that the ports cannot be checked and makes no comparison.
- **Jellyfin:** Plekt reads the enabled Generic destinations of its Webhook plugin and warns when a
  destination's port differs from `PLEKT_PUBLISHED_PORT`. Tokens in the URLs are never logged or shown.
- **Emby and Plex:** advice only. Plekt cannot read their webhook settings, so check the URL by hand.
- Users still on 5055 can move their webhooks to 5056, or keep the old mapping and set
  `PLEKT_PUBLISHED_PORT` to the port they use. Plekt does not force either change.
- The notice returns until the webhook is fixed or dismissed; a dismissal is remembered per warning text.
  Status is served by `GET /api/webhook-port/status` (admin only).

## Webhook delivery test

The **Test** button in the setup guide inside each Emby and Jellyfin server's **Plugin & webhook**
section on **Settings → Media servers** and in the setup wizard checks whether a manual played mark reaches
Plekt. It works with the Plekt plugin, Emby's built-in webhook, and the Jellyfin Webhooks plugin.
Plex uses automatic notifications. The pop-up shows the steps, a live countdown,
the events Plekt receives as they arrive (polled every second) and the result, with no page refresh;
closing it cancels the test. Logic is in
`server/src/utils/webhookTest.js`, routes in `server/src/routes/webhookTest.js`
(`POST webhook-test/start|cancel|unmark`, `GET webhook-test/status|poster`; admin only, disabled in the
demo), panel in `public/modules/webhook-test.js`.

- A test lasts 5 minutes. The first played-flag event from the tested server (Emby `item.markplayed`, Jellyfin `UserDataSaved` with Played true or `ItemMarkedPlayed`) that passes the token and the
  connected-user checks is captured in `handleWebhook` and answered with 200. Capture runs after the Plekt-echo guards (native Up Next rail refresh, Jellyfin Next Up ordering nudge, outbound mark and progress echoes), so Plekt's own writes never count as the person's mark. It writes no watch
  history, queues no Manual Watch review and is never dispatched to another app or tracker.
- `GET webhook-test/poster` streams the captured item's poster from the media server (path checked, key kept server-side) for the pass screen. The hold is checked once early and again right at the capture point, so a duplicate mark-played that was already in flight when the first was captured is swallowed too.
- The captured item is held: the Emby or Jellyfin scheduled scan skips it, and a duplicate mark-played or the
  unmark echo for that item is swallowed. The hold ends 10 minutes after capture, immediately on
  "Leave it marked" (the next scan then treats it as a normal manual mark), or 60 seconds after
  "Unmark it" (which calls the Emby or Jellyfin API for that one item id).
- A mark that arrives through the plugin event feed (a server whose webhooks do not reach this
  Plekt; [now-playing.md](now-playing.md) "Plugin event feed") is captured the same way and the
  test passes, but the pass reads "Received through the plugin feed" and says the webhook itself
  was not tested (`capture.via` is `feed` instead of `webhook`).
- Only the first mark is captured, so a genuine mark made during the window becomes the test item;
  "Leave it marked" hands it to the next scan as a normal manual mark. Playback events and every
  other item pass through untouched.
- State is in memory per signed-in user (single API process); a server restart ends a test.
- On timeout the status route reads the server's most recent played items to tell "nothing was marked"
  from "the server never told Plekt". The panel combines that with what arrived (event names, rejected
  tokens) into one likely cause. Tests cover the state rules in `test/webhookTest.test.js`.

## Authentication & per-user routing

The admin's webhook endpoint is at `/api/webhook`, so existing single-user Plex, Emby, and
Jellyfin webhook configurations keep working unchanged. In a multi-user install, each
non-admin user has their own isolated webhook endpoint at `/u/<name>/api/webhook` (and
API-key integrations for that user similarly call `/u/<name>/api/*`).

Each user has their own independent `webhookSecret` (`data/config.json` for the admin,
`data/users/<name>/config.json` for a non-admin user). A valid secret for one user is
rejected on another user's webhook path. Media servers commonly use the compatibility
query-token URL:

```
POST /api/webhook?token=<webhookSecret>
POST /u/<name>/api/webhook?token=<webhookSecret>
```

Header auth is preferred for custom automation clients that can set request headers:

```
POST /api/webhook
X-Plekt-Webhook-Secret: <webhookSecret>
```

The header's older name, `X-Plembfin-Webhook-Secret`, is still accepted, so clients
configured before the rename keep working unchanged.

`Authorization: Bearer <webhookSecret>` is also accepted. Plex, Emby, and Jellyfin
setups can continue using the query-token URL above when custom headers are not
available; access logs redact sensitive query parameters before writing to disk.

`webhookSecret` is generated on first boot (or when the user is first created) and stored
in that user's `config.json`. Copy the full URL (including `/u/<name>/api/webhook` when
viewing a non-admin user, plus the token, plus `server=<connectionId>` when two or more servers
share a platform) from each Emby or Jellyfin server's **Plugin & webhook** section in
**Settings → Media servers** (`serverWebhookUrl()` in `public/modules/server-plugin-webhook.js`,
using `getWebhookPath()` in `public/modules/auth.js`). The same section shows the secret with
**Show**, **Copy**, and **Rotate secret**. It is one secret shared by all of the user's servers,
so rotating it from any card updates every card; it changes independently of the password, API
key, or any other user's webhook secret.

> The `?token=` approach mirrors Sonarr/Radarr/Overseerr and remains the compatibility
> method for webhook senders such as Plex, Emby, and Jellyfin when they cannot set
> custom HTTP headers on outbound notifications.

### Multi-server routing (`webhookConnectionScope.js`)

When multiple media servers are configured, `resolveWebhookConnection`
(`server/src/utils/webhookConnectionScope.js`) scopes each incoming webhook to its
originating `connectionId`:

- **Primary match by `(provider, serverId)`:** Plex `Server.uuid`, Emby `Server.Id`, and
  Jellyfin `ServerId` are matched against the user's configured connections for that
  provider.
- **Query-parameter fallback:** an optional `?server=<connectionId>` query parameter can
  disambiguate or select a connection (Settings includes `?server=<connectionId>` in the
  per-server Webhook URL when multiple servers of the same platform are connected).
- **Mismatch detection & isolation:** payloads whose `serverId` or `?server=` parameter
  conflicts with the resolved connection are flagged as a mismatch and skipped rather than
  cross-contaminating another server. Resolved `connectionId` and `serverId` are stamped
  onto the normalized media payload so native item IDs, monitored-library checks, and
  `loopStore` echo guards stay scoped to that server.
- **Friend-shared servers:** shared servers typically do not have owner webhooks enabled,
  so they rely on the user-scoped WebSocket (`PlaySessionStateNotification` on shared
  Plex) and per-server polling instead of incoming webhooks. On Emby/Jellyfin servers
  whose Plekt plugin has the user event feed, Plekt pulls the user's events
  (`pluginEventFeed.js`) and hands each payload to `handleWebhook` as if posted with
  `?server=<connectionId>`: all guards below apply, the webhook token check is skipped
  for these in-process requests only, feed deliveries do not count as webhook delivery
  for `connectionEventsReceived`, and a webhook and feed copy of the same event within
  five minutes is processed once. See [now-playing.md](now-playing.md) "Plugin event feed".

## Normalization → phases

`handleWebhook` calls `normalizeWebhook()` (`server/src/utils/parsers.js`) to parse
Plex (multipart), Emby (JSON), Jellyfin (JSON), or custom JSON into a unified `media`
object. The crucial output is `media.phase`, derived per platform by
`phaseFromPlexEvent` / `phaseFromEmbyEvent` / `phaseFromJellyfinEvent`:

| phase | Meaning | What `handleWebhook` does |
| --- | --- | --- |
| `active` | Currently playing (play/resume/progress) | `upsertActiveSession()` → writes `active_sessions` row (5-minute TTL by default), bumps `runtimeState.nowPlayingRefresh`. **No history insert.** |
| `completed` | Watched (scrobble, mark-played, a stop at the watched threshold, 90% by default, or an Emby/Jellyfin stop that says `PlayedToCompletion`). Percentage fields are read as 0-100; a Plex rating (`user.playrate`) is ignored | Inserts/updates a `watch_history` record + propagates *watched* to the other platforms. |
| `ended` | Stopped below the watched threshold | Deletes active session; if resume is actionable, stores/propagates resume progress to `playback_progress`. A counted stop newer than a watched mark turns the item back to partly watched (Decision 75). For a show in another episode order the position is first given its proven aired episode, or not used (Decision 91). |
| `unplayed` | Marked unwatched/unplayed | Deletes the active session, records the unwatched transition as the canonical state, and propagates it to the other eligible destinations. |
| `added` | New item appeared in a library (`library.new`, `item.added`, `ItemAdded`) | Checks the current canonical state for that media. If it is watched, marks the item watched **on that server only**; writes no history. A current unwatch overrides older watch history. |
| `ignored` | Not actionable | Dropped early. |

Phase determination highlights:

For a selected alternate episode order, played-flag events retain their verified aired
episode identity when the watch-date policy rebuilds provenance. A queued Manual Watch
review carries that proof through approval; a missing or invalid identity remains blocked.

- **Plex**: `media.stop` → `completed` if progress ≥ 90 or the same session already sent `media.scrobble`, else `ended`; configured
  "active" events → `active`; "complete" events → `completed`.
- **Emby/Jellyfin**: `markplayed` / `userdata saved with played=true` →
  `completed`; `markunplayed` / `played=false` → `unplayed`; `playbackstop` →
  `completed` if ≥ 90 else `ended`; progress events → `active`.

For Emby, enable **Send All Properties** on the webhook. Without the full item
payload, Plekt may receive an event without enough title/type/progress data to
record a watched item.

Plekt checks Plex, Emby, and Jellyfin events against the server's
[monitored libraries](settings.md#media-servers-monitored-libraries) before metadata lookups,
history writes, Manual Watch reviews, live sessions, or outbound sync. Non-video media types
(such as audio and photos) drop immediately with zero server API calls. On Emby and Jellyfin,
Plekt accepts a verified version-1 `LibraryContext` from the Plekt plugin only when its server
identity and item ID match the configured server and event; older plugins, third-party webhooks,
and missing, unresolved, or contradictory contexts fall back to `/Items/{id}/Ancestors`. Both
positive and negative membership decisions are cached briefly per selection revision and
invalidated when monitored libraries change. Events from unselected libraries, mismatched
servers, or unresolved/ambiguous roots are skipped with bounded diagnostics.

## Propagation (sync)

For a new watched event, `syncMediaPlaystate()` propagates to the **other** eligible
configured media-server connections and trackers via their clients (`plexClient.js`,
`embyClient.js`, `jellyfinClient.js`), skipping the originating `connectionId` and
respecting each connection's sync role.
An explicit unwatched event from a configured source changes Plekt's canonical state
and propagates unplayed to the other eligible destinations. Manual unwatches in Plekt
follow the same transition path and include the originating platform as a destination.
A later provider watched event does not undo a manual unwatch unless it is an exact
live-session playback completion whose provider timestamp and Plekt receive time are
both newer than the unwatch; generic played flags go to Manual Watch review instead (see
`docs/decisions.md` entry 31). While that review is pending, Plekt does not write the
watched state to any other provider.

**Loop detection:** when Plekt writes a state to (say) Emby, Emby fires its own
webhook back. `loopStore` (`server/src/utils/loopStore.js`) tracks
recently-dispatched events keyed by platform + media identifier in the SQLite
`loop_keys` table (a key/value store with per-row TTL, see `schema.sql`); an
incoming webhook matching a recent dispatch is detected as an echo and dropped
before it can trigger another round. Up Next native rail refreshes and other
Plekt outbound play/unplay marks are media-server and Plekt only: their echoed
webhooks are consumed before any Simkl (or other non-polling tracker) event
check, so they never spend tracker quota.

Played callbacks caused by Plekt's own outbound mark are also dropped before
the canonical-repair path, even when the item is already watched locally. This
prevents a provider acknowledgement from being sent back to every provider and
starting a reconciliation loop. A callback without a matching outbound marker
still enters the normal canonical repair path.

> `loop_keys` rows are persisted in the database, so loop detection survives a
> process restart. The check-then-claim step (`checkAndClaim`) runs the read and
> the write inside a single SQLite transaction, so a concurrent claim for the
> same key cannot slip in between the check and the write.

Each media item claims a key per provider id it carries **and** a key derived
from its title and episode coordinates. Both forms are needed because the two
directions of a round trip identify the same item differently: a record Plekt
holds no provider ids for dispatches under its title key, while the echo the
target server sends back carries that server's own imdb/tmdb/tvdb ids. Sharing
the title key is what lets the second half of that trip recognise the first.

Unwatch handling is also canonical and idempotent as a second line of defence. An
echo of an explicit Plekt unwatch finds the item already unwatched and changes
nothing. A platform-side unwatch for an item Plekt still considers watched never
deletes that local record; it dispatches a watched repair instead.

## Catching up newly added media

An outbound sync can only mark an item a server actually holds. When a watch is
recorded for media one of your servers is missing, that server is simply skipped
with "no matching item found" and the watch stays correct in Plekt.

The `added` phase closes that gap. When a server announces new content and
Plekt already holds a watched record for it, the item is marked watched on
that server as it arrives, without waiting for a Force Sync. The rules are
deliberately tight:

- Only the server that reported the addition is touched. Other platforms are not
  re-dispatched, because nothing about them changed.
- Adding a show or a season walks that container's episodes on the announcing
  server, considering only the ones it currently reports as unplayed. This runs
  ahead of the season/series branch that handles play events, which would
  otherwise read an addition as "the whole show was just watched".
- No watch history is ever written. A library scan cannot manufacture a play -
  only an already-recorded watch is applied.
- An item with no watched record, or one whose current canonical state is
  unwatched, is left alone. The current unwatch takes precedence over every
  older watched-history row.
- The server's own sync role still applies: a platform not configured to receive
  watched state is skipped. So does **Sync historical watched items to Plex** of that Plex server.
- An episode is marked only when Plekt can tell which one it is. For a show in another episode order,
  such as DVD, the numbers on the server are matched through that order first. This also applies watches
  that were kept while this server did not have the show, even when another server cannot be read.
- On Plex, every monitored library that has the show is read, so a second copy is caught up too.
- A show or season is worked through in the background, one at a time, after the webhook is answered.
  A restart during that work ends it; a Force Sync catches up the rest.
- The outbound mark is written to the loop ledger, so the played event the server
  fires back is recognised as Plekt's own write rather than a new play.

Enable the library-add notification in each server's webhook configuration for
this to fire: **library.new** on Plex, **library.new** / **item.added** on Emby,
and **ItemAdded** on Jellyfin.

**Record identity across an unwatch:** the `unwatched` row that supersedes a
watched one inherits the replaced row's id rather than being created under a new
one. Watch records are addressed by id throughout the app, so a queued manual
match or an open edit dialog still resolves to the record after an unwatch event
rewrites it.

Results are written back as `sync_dispatch_telemetry` on the watch record and into
the `sync_history` SQLite table.

**Content type is not trusted.** `normalizeWebhook` routes multipart and form-encoded
bodies to the Plex parser, except a body with no Plex `payload` field whose `data` field
holds JSON: that is Emby's Notifications webhook set to multipart/form-data, and it goes to
the JSON parsers (before 28 October 2026 every such Emby event was dropped as "Plex Raw
Event: missing payload"). Everything else is judged by whether the body parses as
JSON - not by the declared content type. Jellyfin's webhook plugin posts valid JSON
labelled `text/plain`, so a header-based check would drop every event it sends,
including the mark-played and mark-unplayed events unwatch propagation depends on. A
body that *declares* `application/json` and is malformed is still a 400, because that is
a genuine client error rather than an unrecognised sender.

**Rejected requests:** a body that is not JSON at all is recorded in `sync_history` as
`Unsupported webhook content type` with its `contentType`, `userAgent`, and the first
300 bytes of the body in `rawPayloadDebug` - enough to identify which server sent it and
why it was refused.

## Rewatch detection

A `completed` event for an item whose `playstate` is already `watched` is not
always a duplicate: media servers can report an item as played without an actual
new play, but a real rewatch produces a `completed` event too. `handleWebhook`
(`server/src/routes/sync.js`) tells them apart by what kind of event arrived,
not by when it arrived.

Emby and Jellyfin emit a **played-flag event** (`item.markplayed`, or a
userdata-saved event carrying `Played=true`) whenever anything sets the played
flag - including Plekt's own outbound sync - and they can deliver it hours
after the fact. The parser marks these with `playedFlagOnly` on the normalized
payload. They carry no playback evidence, so:

- **A played-flag event for an item already marked watched** adds no history.
  When a generic update arrives during a rewatch with saved progress, Plekt keeps
  the resume position and skips watched-state reconciliation.
- **A played-flag event for an item not yet watched** enters Manual Watch review
  when review is required, including when Plekt currently has an explicit
  unwatched state. It is not written to watch history or propagated until the
  user confirms it. Dismissing it sends the normal unwatched correction.
- **Marking a title watched again** after its review was approved and the title was unwatched
  brings the review back. Only an event that says the person marked it played does this: Emby
  `item.markplayed`, Jellyfin `UserDataSaved` with the reason `TogglePlayed` (or
  `ItemMarkPlayed`), for one title or a whole season or show, and a live Plex notification.
  For Plex the view count or view time must have changed and the view must not be more than
  2 minutes older than the unwatch. Polls, library scans, imports, ordinary flags and Plekt's
  own writes never reopen an approved review.
- **A playback event** (`media.scrobble`, `playback.stop` past the watched
  threshold) is real evidence of a play. For an item already watched, one on a
  later UTC day is recorded as a genuine rewatch: a new `watch_history` row is
  inserted and `playstate.watched_at` advances. Pause/resume events never reach
  this check at all - they're routed through the `active`/`ended` phases above.

The same principle applies to inbound state read from library polling and from
the Plex notification listener, so a played flag Plekt itself wrote is never
read back as a new watch. See [scheduled-sync.md](scheduled-sync.md#echo-suppression).

Every watch of the same movie/episode collapses into one card everywhere the UI
lists history (`dedupeHistory` / `collapseMovieCluster` in
`server/src/utils/dataRepo.js`), carrying a `playHistory` array of
`{ id, watched_at, source }` for each individual play - this is what powers the
"Watch History" list and rewatch counts described in [media-detail.md](media-detail.md).

### Show rewatch (inbound shield and completion)

While an episode is pending in an active show rewatch, or a restore for it is unresolved, the
episode is protected from inbound unwatches. The rules are in `server/src/utils/rewatchShield.js`
and `rewatchCompletion.js`; see [tv-shows.md](tv-shows.md#show-rewatch) for the user view.

- **Unplayed events do not delete history.** A webhook `unplayed` event for a protected episode is
  skipped (`reason: "Ignored unplayed for a rewatch reset"`). Automatic unwatches from the status
  polls, `siloStateReconciler.js`, the Plex adaptive poller and tracker polls go through
  `applyUnwatchedTransition` and are shielded there too. A shielded event deletes nothing, sends
  nothing and does not count toward the automatic unwatch burst guard. The protection is
  episode-wide, whichever connection reports it. An unplayed event is also ignored inside a
  restore echo window (15 minutes after a restore is confirmed) and when its event time is at or
  before the target's settlement.
- **Played flags complete an episode only from a fresh target.** A played flag
  (`playedFlagOnly`) counts only from a selected target that was originally unplayed or was reset
  and confirmed unplayed, is outside any echo window, and was last seen unplayed. Unchanged
  snapshots, restore echoes and flags from unselected connections are ignored. When the app
  watched-flag policy is set to ask, the flag queues a Manual Watch Review bound to the run; under
  the immediate policy it completes the episode at once, dated when the flag arrives.
- **Playback completes the episode.** A genuine playback completion, judged by its event time,
  inserts a new `watch_history` row even when the app already reports the item watched. It also
  completes the episode and its targets, sends the new play to the other media servers, and queues
  it to Trakt. Simkl is not sent a rewatch play.
- **Duplicate floor.** A play whose event time is less than ten minutes (`SAME_EVENT_WINDOW_MS`,
  `server/src/utils/dataRepo.js`) from the newest watch of that episode stays pending and
  protected. Nothing is inserted or sent. A later qualifying play completes it. Short genuine
  repeats inside that window are lost this way. Manual mark-watched skips the floor.
- **Dateless events never complete.** An event with no watch date is refused unless the caller
  marks it live. An event dated before the run started is refused too.
- **Trakt plays do not complete episodes.** A Trakt play recorded during a run leaves the episode
  pending, so Trakt echoes of Plekt's own writes cannot complete it.
- **Plex polling does not complete episodes.** `recentWatchImport.js` and `plexAdaptivePoller.js`
  are not wired to rewatch completion. A Plex watched mark seen only through polling leaves the
  episode pending until real playback.

**Resume positions.** A position for a pending rewatch episode, dated after the run started, is
stored and sent to the run's selected apps although the episode is still marked watched. This
applies to webhook stops, live sessions, scheduled resume reads and Silo. It never removes the
watched mark or a history row. A played flag or an undated callback is not a position.

## Resume / playback progress

On `ended` (and via the scheduled poller), if resume is actionable
(`shouldSyncResumeProgress`), a record goes into `playback_progress` keyed by
`media_key`, and `syncMediaProgress()` pushes the resume position to the other
platforms. When position and duration are available, Plekt derives the percentage
from those timing fields instead of trusting a conflicting percentage supplied by the
webhook. This keeps stop-phase classification, stored progress, and the dashboard in
agreement with the resume position written to each media server.

Emby and Jellyfin include `Played: false` in ordinary positive resume-position
`UserData` writes. Plekt classifies that combination as partial playback (`ended`),
not as an explicit unwatch; named mark-unplayed events and zero-position unwatch writes
remain authoritative. A repeated server acknowledgement of the same position retains
the newer stored progress timestamp even when the server returns an older
`LastPlayedDate`, while a later explicit unwatch still clears it. Generic item metadata
dates such as `DateCreated` and `DateLastSaved` are not treated as playback authority.

## Plex specifics worth remembering

- Native Plex webhooks only fire on **state changes** (play/pause/resume/stop/
  scrobble) - there is **no heartbeat**. So a single `media.play` creates an
  `active_sessions` row that **expires after the active-session TTL (5 minutes by
  default)** unless another event
  arrives. Continuous "still playing" tracking for Plex comes from the
  elected scheduler worker (→ `live_tracking_cache`), not from native webhooks.
- Plex does **not** send unwatched (unscrobble) events. Plekt compensates via
  the built-in Plex WebSocket notification listener, which connects automatically
  using each configured Plex server's URL and token. Bulk show and season state changes are
  expanded into their affected episodes before propagation. On friend-shared Plex servers,
  owner webhooks are unavailable and manual watch/unwatch toggles do not emit `timeline`
  events, so Plekt relies on the WebSocket for live `PlaySessionStateNotification`
  playback and on per-server polling for manual toggles.
- The setup help in each card under Settings → Media servers documents per-server webhook configuration.
