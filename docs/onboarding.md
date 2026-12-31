# Guided first-run setup

Plekt replaces the old "generated password printed to the console" dead end with a
one-time account claim, followed by a resumable `/setup` wizard. This page covers the
claim flow, the setup wizard, and how to reach either one again later.

## Pristine-install account claim

On a brand-new install with no `ADMIN_PASSWORD` set and no in-app credentials yet, the app
shows **Claim account** instead of the normal sign-in form. No password is
generated or logged anywhere - the first administrator sets their own username and
password directly.

- The claim endpoint (`POST /api/auth/claim`) is atomic: if two browsers submit a claim at
  the same moment, exactly one wins (inside a SQLite immediate transaction) and the other
  gets a neutral `CLAIM_CONFLICT` response with no indication of what the winning
  credentials were.
- While unclaimed, every API endpoint except `GET /api/ping`, `GET /api/changelog`,
  `POST /api/login`, `POST /api/logout`, `GET /api/auth/status`, and `POST /api/auth/claim`
  returns `403` with `code: "CLAIM_REQUIRED"`.
- The claim endpoint shares a rate limiter and the same cross-site `Origin` check as
  `/api/login`, plus a short randomized delay, to blunt brute-force and timing attacks.
- Deployments that set `ADMIN_USERNAME`/`ADMIN_PASSWORD` never see the claim screen - they
  keep the normal sign-in flow, and claiming is skipped entirely (`isClaimRequired()`
  returns `false` whenever `ADMIN_PASSWORD` is set or credentials are already
  in-app-managed).
- Existing or upgraded installs are detected automatically and marked as already-claimed
  the first time the server boots against that data directory - if it has an existing
  media connection, watch history, a configured metadata key, or in-app-managed
  credentials, it's treated as pristine-complete and the claim screen never appears.

## The `/setup` wizard

After claiming the account (or signing into a fresh environment-managed install), the app
opens `/setup`: a step flow whose Overview step holds the account claim form or claimed
summary at the top, then cards for the remaining steps. Later steps cover optional watch
trackers, metadata, media servers, plugins and webhooks, connections (Seerr and Tautulli),
backup, background imports (including the one-time Tautulli and Netflix imports), sync
options, and a final review. Every action in
it calls the exact same endpoints and Settings dialogs used elsewhere in the app - there is
no separate setup-only configuration path.

The sync options step presents Fast Local-Network Sync and Sync Up Next to media apps
as side-by-side checkbox cards in one Other options section, stacking on mobile.

The wizard follows the Settings surface rules. The step frame uses `--brand-menu`; boxes
alternate between `--brand-main` and `--brand-menu` at every nesting level, to any depth, and
fields take the tone opposite their nearest box. `markSetupSurfaces()` in `onboarding.js` marks
each box and field with `data-setup-surface` (re-marking when content loads), and two rules in
`styles.css` colour them: add a new kind of box to its list instead of writing a background rule.
Cards use 12px padding with 8px between blocks and 12px between cards, a collapsed section hugs
its header, and status badges use the Settings dot-and-text style. Every collapsible header, at
any depth, keeps its chevron at the right, and named services show their icons, as in Settings
([`frontend.md`](frontend.md) "Settings Disclosures and Service Icons").

- **Setup goal** - On Trackers, two choices stay visible side by side:
  **Full Plekt** (default; every eligible source is suggested for import) and **Start
  fresh** (clears suggestions). Changing the goal replaces pending suggestions without
  changing roles or undoing started imports. Each account saves its choices, including
  connection-specific overrides. A tested Silo card has
  the same import tick box as the other servers: on under Full Plekt, off under Start
  fresh, which imports nothing.
- **Media servers** - each connected server is a collapsible card laid out like Settings →
  Media Servers: the same summary, and the same editor when opened (display name, sync role,
  libraries, Seerr check and the other per-server options).   Set up or add a Plex, Emby,
  Jellyfin or Silo server with the same connect-and-test controls (each opens the matching
  Add Server dialog, including Silo). Plex takes one server per Plex
  account, so the **+ Add another Plex server** button is hidden once a Plex server is connected
  (shared Plex libraries are added inside that server's card); Emby, Jellyfin and Silo keep theirs. No
  server is actually required - Plekt also works from manually marking titles watched (via
  search), so this step can be skipped like any other optional one.   Connecting Emby or Jellyfin keeps the connect dialog open for a Plex-style library picker
  (Silo already asks in its connect dialog). You can also expand a card's **Monitored libraries**
  checklist, tick the ones you want (or use **Select all**), then **Save libraries** (the card
  stays open) or the card's **Save**. Nothing is ticked beforehand, matching the Plex library picker. Continue stays
  disabled until every connected server has at least one saved library, because server imports
  only read selected libraries. Tested Plex,
  Emby and Jellyfin servers offer **Import watched status from** their name; that choice starts when you press
  Continue on **Import & sync**. The app-wide "No libraries selected" banner is hidden while
  the wizard is open. The card editor leaves out the Plugin & webhook section, which lives on
  the Plugins step.
- **Metadata** - expand a provider row to edit its key inline using the same controls as
  Settings, including how-to steps with links for obtaining each key. OMDb uses the IMDb
  badge. TheTVDB and Fanart.tv show when Plekt's built-in keys are available. Saving a key
  here or on **Connections** confirms with "Saved." under the field.
- **Plugins** (marked done only once a server is connected and each Emby or Jellyfin server is confirmed) - the same per-provider setup instructions and webhook URL shown in
  Settings. Emby and Jellyfin each ask you to confirm either the Plekt plugin or the
  webhook path inside that box (only one at a time); each row checks and displays the
  server's plugin or webhook status, with its platform icon. A detected plugin or webhook
  connection counts as done for that server, so Continue replaces Skip for now without a
  separate acknowledgement. Jellyfin's guide leads with the expanded Plekt Jellyfin plugin
  box and keeps the Webhooks plugin in its own collapsed box, the same as Settings. When two
  or more Emby or Jellyfin servers share a platform, each server's row shows its
  server-specific webhook URL (with `server=<connectionId>`) in both the plugin box and the
  webhooks box, where it is also labelled with the server name. See
  [`docs/webhooks.md`](webhooks.md) for the full guide.
- **Trackers** (optional) - one step lists all trackers enabled for sync, using the
  same device-authorization flow as Settings → Import. Connect none, one, or several;
  connecting any tracker satisfies the dashboard reminder. Simkl stays out of this grid
  while its sync safety gate is closed, even if its auth-only Settings connection exists.
  Each tracker asks for **Two-way** or **Import only** before you connect it, with nothing preselected. Import only means
  Plekt reads from the tracker and never changes it. It can be changed later; see
  [Two-way or Import only](settings.md#two-way-or-import-only).
  Selecting **Import watch history** starts importing eligible missing watches after you press
  Continue. The wizard saves that intent with the setup goal so Back still shows the same
  checkboxes, and an interrupted pull can restart from Import & sync. The wizard advances
  without waiting for the import POSTs; the server defers the compare so those requests
  return quickly. Setup does not ask for a separate preview.
  A sign-in code shows when it expires and has a **Cancel** button. After a refresh or a Plekt restart the code comes
  back in the browser session that started it, and no other session can see or cancel it. A cancelled sign-in never
  connects, even if the tracker approves it a moment later.
- **Connections** (optional) - its own skippable wizard step after Plugins. Expand Seerr
  to edit and test its connection inline using the Settings controls. A user whose administrator has a
  Seerr is told they can use that one, and that their own is used instead if they save one. Tautulli (administrator
  only) is the same **Tautulli live connection** card as Settings → Connections → Tautulli:
  the Tautulli URL and API key Plekt keeps using to list Plex users when you add people,
  bring in their Plex history and check Plex watch reviews. The one-time Tautulli import on
  **Import & sync** uses this connection. Skipping leaves the dashboard **Configure Seerr**
  checklist item until a connection is saved later.
- **Background imports** - testing a server makes it available for selection. Opening
  **Import & sync** starts the selected Plex, Emby, Jellyfin and Silo imports (and restarts one
  a server restart interrupted). Each pull reads only that connection's monitored libraries. Pulls run concurrently
  across servers and continue in the background even after setup is closed - none of them
  push anything outward, so they don't take the shared sync-operation lock.
  While setup is open, a temporary sync lock (scheduled sync, Up Next, and similar) keeps
  those pulls on Importing and retries until the lock clears, instead of marking Failed.
  A title marked unwatched in Plekt stays unwatched: the watch from a server, Trakt or Simkl goes to Manual Watch
  review, never imported on its own. A server's import row counts it as for review.
  Setup runs one tracker import at a time and replans when history changes mid-apply, so
  parallel Trakt/Simkl writes do not leave a wall of Failed rows.
  Progress counts titles checked and titles imported. The finished line is a short count
  breakdown (scanned, imported, already in Plekt, duplicates, for review or already matched,
  without a play date / could not be read, failed). “Without a play date” means the server
  marked the title played but supplied no usable watch time, so Plekt left it out rather than
  inventing “watched just now.” When a Plex, Emby or Jellyfin pull still has pending Manual
  Watch items, that row pauses on
  **Needs review** with **Review N watches** (in-setup modal) and **Review later**. Once the
  queue is empty, Complete omits “for review” from the count line.
  Until Continue, these decisions change Plekt only. **Confirm** saves the watch and the first transfer sends it.
  **Dismiss** leaves the title out of Plekt and never clears its watched mark on the server; it is not asked about again
  unless the title is marked or played again. After setup, Dismiss marks the title unwatched everywhere, as on the Manual
  Watch page. A review from an older version that says library membership could not be verified is repaired by running
  that server's import again.
  The **Import & sync** step also hosts the **One-time imports** card (Tautulli and Netflix)
  from Settings → Connections in place, so those run from the wizard without a separate
  Settings detour. The one-time Tautulli import uses the Tautulli live connection saved on
  the Connections step. In a non-admin view (a user's own data, including the
  administrator's Open view of a user) only Netflix is offered: Tautulli belongs to the
  administrator, and a linked user's Plex history already came through it at Settings →
  Users → Add from server.
  While setup has a first transfer that has not started, watches these cards import are
  stored in Plekt only (the request carries `setup: true`); the first transfer sends them to
  the destinations chosen there. The same import run from Settings, or in a setup with no
  first transfer, is queued for the connected services as usual.
  Scheduled sync follows the same line: until Continue it does not import recently watched titles from Plex, Emby or
  Jellyfin and does not mark watched titles on servers (`setupImportIsPlektOnly`). Everything else it does keeps
  running, including Silo's own check, which only sees plays made since Silo was connected. Silo resume positions wait too:
  writing one to Emby or Jellyfin would clear a watched mark there that may not be imported yet. The first check after the
  first transfer picks up what was postponed. Closing setup without a first transfer ends the pause too.
  Ticked, tested Silo profiles start with the other media-server pulls on this step (they also
  wait for tracker imports). Clean history commits on its own. When the export has
  ambiguous matches (ID mismatches or possible rewatches), the row pauses on
  **Needs review** until you decide those rows or skip the import; Continue stays locked
  until then, also in a non-admin view, which shows the same row and buttons. Setup refuses
  a Silo import with no library selected and says so on the row. The review never forwards
  watches from setup while a first transfer is still to come; that transfer sends them. The
  Silo review popup stays compact (short summary line, review list grouped by
  reason) and matches the Manual Watch setup modal’s simple Confirm/Dismiss style. If its preview has expired, Plekt
  makes a new one once, clears the earlier answers and imports nothing until you confirm again.
  Silo can confirm a watched flag without returning the original date. When adding
  missing watches later, the check shows the counts before anything is sent.
- **Tracker baseline imports** - same idea, using each provider's first-sync path
  once a connection's baseline snapshot isn't complete yet. An import is only
  started by an explicit onboarding choice, an import request for a newly connected
  tracker account, or an explicit Sync Now/reconciliation request; routine polls never
  launch a full import.
  After a restart, Plekt cancels interrupted tracker and server pulls for each
  active household account. While setup is still open, a tracker import the
  restart killed starts again on its own (unless the user unticked it); server
  pulls start again when Import & sync opens. Interrupted one-time imports may have saved some
  rows. Retry or explicitly skip them before continuing.
  Chosen tracker imports run in parallel, with separate progress and reconcile passes.
  Media-server pulls wait for all importing trackers under one shared 30-minute cap,
  so earlier tracker watch dates are available before server history is pulled.
- **Options** (marked done once you press Continue on it) - chooses how app-marked watched flags are dated or sent to Manual Watch
  review. The default is **Require review**. It also includes the opt-in
  **Fast Local-Network Sync** toggle, which is only appropriate when all connected
  media services are on the same trusted local network. The **Sync Up Next to media
  apps** toggle is enabled by default. When enabled, Plekt keeps its Up Next queue in
  sync with Plex and Emby's Continue Watching and Jellyfin's Next Up. Turn it off to leave
  those app lists unchanged; Plekt's own Up Next view remains available. Each choice
  is saved as soon as it is changed, so a refresh keeps it, and leaving the step waits for the save. The step comes
  before **Import & sync** so the choices are in place before any server import or the first transfer starts. The Up
  Next choice is remembered but takes effect at **Continue** on **Import & sync** (or when setup is finished), because
  turning it on sends the queue to the apps. Choices only an administrator may change are not shown to an added user. Up Next and resume positions are read during setup, but
  nothing is written to an app until Continue is pressed on **Import & sync**. **Sync historical watched items to Plex** (when Plex
  is connected) and **When a watch date is not known** are here for the same reason. Later, change Up Next under
  Settings → Sync → What Syncs and watched flags under Settings → Sync → Sync Rules.
  Fast Local-Network Sync is then set per server under Settings → Media servers.
- **Optional first push to your apps** - On Import & sync this section stays collapsed by
  default as a compact checklist. Each ready destination is ticked by default, and a server's row lists the libraries it covers. Continue
  can mark watches those apps are missing — a one-time push, not required for later
  scheduled sync of new watches. Untick a destination to skip it for this first transfer
  only; you can fill gaps later from Sync tools. Scheduled sync does not fill them: a server or tracker left out (here, or
  later on the Initial sync page) gets new watches as usual, but none from before the first transfer. After **Start fresh**,
  scheduled sync also leaves watches from before Continue on your servers out of Plekt; new activity syncs. Blocked apps show their reason inline;
  fix them in Media Servers then return (Silo needs outbound writeback). A changed
  destination needs a fresh review.   Held titles are resolved on the Initial sync page with on-page retry.
  Expand a hold there: ID holds offer **Fix match** (the normal Fix Match dialog; when Plekt holds
  two shows under the same name it opens on those shows first, labelled "In Plekt", with other
  matches behind a button) and date holds offer **Fix watch date**
  (the normal Edit Watch Date dialog). Saving either rechecks that destination automatically, like
  **Retry held**, and also marks and rechecks every other destination holding the same show (a date
  fix: the same episode), so a show fixed from Trakt is updated on Simkl as well. Two different shows
  that share a name and each carry full ids of their own are not a mistake in Plekt, so those
  holds have no Fix match: the row names both shows. When the hold came from the tracker's own read
  (`tracker_ambiguous`) it also shows which ids the tracker has next to Plekt's (the ids appear after
  the next recheck of that tracker); a hold Plekt raised itself (`ambiguous_identity`, the usual twin
  case) never consulted the tracker, so the note says Plekt cannot tell which show the watches belong
  to. Notes never show ids: the shows are told apart by first-watched date and episode count. A twin
  row has the one **Fix match** button; its dialog lists both shows as "In Plekt" cards and each card
  has **Never watched this one**, for the show that was never watched (both were marked watched by
  an import). A match row that holds one show or film also has **Mark unwatched** next to Fix match,
  which removes exactly the episodes (or the film) the row lists. The confirmation is one line ("X will be marked unwatched everywhere.") and the result is "Marked unwatched. Rechecking now.", with a failure note only when something failed. Confirming removes that show's watches through the normal
  Mark unwatched path, then clears the match notes and rechecks every destination holding the title.
  Every held row keeps one reserved single-line note ("Checking Plekt history..." until the lookup
  arrives, cut with an ellipsis, full text in the tooltip), so rows never shift as notes load. A fix
  and Mark unwatched / Never watched both run in the background: choosing a show (or confirming) closes
  the dialog at once, the row shows "Saving match..." or "Marking unwatched...", then "Saved. Waiting for
  the recheck." and "Saved. Rechecking and sending...", and the person keeps working down the list. When
  the recheck is done a row that is no longer held leaves the list; one that is still held stays as a
  green **Saved, still held** with **Rematch** (**Change date** for date fixes), and an unwatched row
  reads **Marked unwatched**. A failed save puts the row back to normal and reports the error. Rechecks
  of one destination run one after another, so fixes saved meanwhile share the next recheck. The row
  A pressed Fix match shows "Opening..." on its row until its dialog is up (the dialog code is
  preloaded and needs no server call when the row's history record is known), and the Mark unwatched /
  Never watched confirmation needs no server call at all, so neither looks frozen while the server is
  busy with a recheck. The page redraw remembers several rows in view, so a row that leaves the list does
  not make the rest jump. The tracker recheck itself (plan and the check before each send) works in short
  bursts with rests (`createBackgroundPacer`), so page requests stay quick while it runs. A row turns to Saved as soon as the change is stored, not when the
  metadata has loaded (`onRematched` in `openFixMatchDialog`), and the dialog code is preloaded so Fix match opens at once.
  Leave titles out: a media server that has finished but still holds titles offers **Leave these out and resume sync**
  on its card (not while it is working, was interrupted, failed as a whole, has changed, or has no library in scope).
  Those titles are not sent to that server until they are resolved, and scheduled sync resumes once every destination
  is finished, left out or answered. **Show all titles** lists every held and left-out title with its reason, 50 at a
  time. **Retry held** tries left-out titles again and one the server confirms is resolved; a retry that fails before
  it sends anything keeps the earlier result. **Hold sync again** takes the choice back. See
  [scheduled-sync.md](scheduled-sync.md).
  Come back later: when every media app is done and only trackers still hold titles, a line at the top of
  the page offers **Come back later**. Syncing then resumes (the sidebar stops reading Sync - Hold and the
  chip reads "Initial sync · Trackers later"), titles still held for a tracker are not sent to it (automatic retries included), and
  **Hold sync again** undoes it; see [scheduled-sync.md](scheduled-sync.md).
  Unknown watch dates: the Options step (when a tracker or media server is connected) asks what date the initial sync
  gives a watch whose date is not known: none, a placeholder, or only the day the history was imported
  (an import row stamped on the day it was written, `isImportDayDate` in `unknownWatchDate.js`). **Ask me for
  each title** (default) holds each one here; **Use the release date** dates movies with their release date
  and episodes with their air date; **Use the nearby episode date** lets an episode borrow the date of the
  nearest earlier (then later) watched episode of the show, falling back to the air date, with movies using
  the release date. The choice is stored in `acknowledgements.unknownWatchDate` (POST `/api/setup/step`) and
  used for trackers, Emby, Jellyfin and Silo when each plan is built (`plektWatchDates.js`); a title with no release date still stays held.
  The dashboard leaves import-day rows out of Last Played until a real date is known.
  The Initial sync page and the Sent lines in setup show no progress bar: each destination has one
  status line (counts or message) that stays on a single line and is cut with an ellipsis, so rows never
  change height as the counts update.
  Destinations
  and finished groups start collapsed; whatever you open stays open while the page refreshes.
  The match notes and any fix still waiting for its recheck are kept for the tab (session storage,
  15 minutes and one hour), so a browser refresh shows the notes at once and resumes the pending
  rechecks. Redraws keep the row you are working on where it was, so the list does not jump. Nothing on the page links away; tracker-numbering holds stay explained rows. In Settings →
  Sync tools, open Initial sync or use Send watched to servers to recheck one
  destination without replaying onboarding.
- **Initial sync** - Continue on **Import & sync** arms one add-only outward pass
  once all selected tracker/server imports and active Silo, Tautulli and Netflix commits finish.
  Failed imports wait for retry or an explicit skip; uncommitted previews are skipped.
  Each connected writable tracker or media server receives only missing watches,
  once per item. Emby, Jellyfin and Silo get the newest real play; placeholders and import-day dates are
  ignored, and a title with no real date follows **When a watch date is not known** (Plex sets its own date, so
  it is never held for one). Trackers get the newest real play, or the earliest when that tracker prefers
  earlier dates. A destination line says how many watches the server dated itself. Existing watches and dates are preserved;
  removals and rewatch replay are excluded. Matching follows the Full Sync wizard's rules:
  servers are planned with the wizard's push-out planner over the libraries Force Sync
  would use (monitored libraries when monitoring is enforced, otherwise every library of
  that server) and trackers with its tracker-diff planner. Each write is rechecked just
  before sending and read back afterwards. Ambiguous, missing, unsupported or
  unproven-order items, and plays with a no-ID, bad-date or open-write hold, are listed as
  held for review and never sent. This includes episodes whose alternate-order catalogue
  is unavailable and tracker batches whose account changed before dispatch.
  A server with no library in scope is reported, not
  scanned. Simkl sends go through the wizard's batch write in one pass rather than a
  paced multi-day run, so a very large first push that reaches Simkl's daily limit ends as
  held items. A user's own data (Settings → Users) never
  claims the account, so its onboarding `runState` stays `not_started`: Continue still
  moves on (`POST /api/setup/step` refuses `startInitialSync` only off the step or once
  setup is completed), but no initial sync is armed there. Its notice instead reads
  "Continue moves on to the next step. New plays sync automatically to your connected
  apps." Provider holds, quota reserves, sync roles
  and Plex historical-sync policy still apply. Independent destination queues use
  the existing paced dispatch and tracker batch paths.
  **Import & sync** only pulls history into Plekt; nothing is sent out on that step. Each
  import row shows its status, a progress bar and counts. A tracker import that is applying
  shows a filled bar and "2,763 of 5,526 watches imported · about 3 min left."
  (`progress` on each importing tracker in `GET /api/setup/status`). The Import & sync
  poll keeps retrying every 5 seconds while the server is unreachable, so rows update after
  a restart. A tracker row that was interrupted (or never started) offers **Import again**
  (or **Import**); a stopped or failed row offers **Import again** / **Retry** and **Skip
  import**. A skipped import reads "Skipped" and no longer holds the step. **Continue**
  stays disabled, with "Continue unlocks when every import is in.", until no chosen import
  is importing, failed or interrupted; `POST /api/setup/step` refuses `startInitialSync`
  with `IMPORTS_NOT_SETTLED` until then (`setupImportsSettled` in `initialSyncStore.js`).
  Continue then arms the first transfer and moves straight on to the next step. The
  transfer runs in the background, which can take a long time, while the user finishes
  setup and reaches the dashboard. The goal is that the dashboard already shows all their
  history, correctly, in Plekt. The transfer is followed on the dedicated **Initial sync**
  page (`/initial-sync`): destination cards show status, progress, added / already-there
  counts, hold reasons with on-page **Continue sending** / **Retry held** / **Recheck**, and
  expandable title samples for ID and date holds. It refreshes every 5 seconds while that
  page is open, visible and the transfer is moving.
  A title you are part way through on a media server is not marked watched there, because that would clear its
  position. It is finished, not held: the card counts it as "not marked", and scheduled sync leaves it alone on that
  server while the position is still there (`keptPositions.js`). A watch after the first transfer is sent as usual.
  If a server's address, account, role or libraries change after the transfer starts, its unfinished card
  shows the server as it is now with **Confirm and recheck** (approves it as it is now and sends what is
  missing) and **Leave it out**. A server that cannot receive watches, or was removed, can only be left
  out until that is fixed. A tracker linked to another account is confirmed the same way; a removed
  tracker can be left out, and titles held for it stay out of it. Scheduled sync resumes when nothing else
  on the page is waiting. Two servers with the same name and account keep their own held titles.
  The sidebar **Initial sync** chip opens that page. While that transfer is still
  incomplete (running, held, interrupted, or failed), the Sync indicator reads
  **Sync - Hold** and scheduled sync does not start; clicking Hold opens Initial sync.
  The sidebar shows only the chip; the held reasons are listed on the Initial sync page.
  Back on Import & sync after
  Continue, the step says the history is being sent in the background and Continue never
  re-arms the transfer; with nothing left to start it moves on without reloading setup
  status, and it is disabled while it works so a second press cannot skip a step.
  While setup is open and eligible and the transfer has not started yet (no job, or one
  still waiting or interrupted), setup's Trakt/Simkl import saves watches to Plekt only, with
  settled dispatch telemetry, instead of sending each one live to every server; the first
  transfer sends them in bulk. An import that runs after the transfer has started (Back to
  Import & sync, or **Retry** after setup) keeps the normal live per-item sends; nothing
  rechecks destinations after an import. **Import again** (and **Retry** on a failed
  tracker import) also works after setup is finished; it reopens only that import. If live
  activity changes history between compare and apply, setup builds a fresh plan and tries
  up to three times. Titles missing from a server's libraries no longer make a tracker
  import fail.
  Titles a server's libraries do not have (`missing_item` / `server_item_missing`) are
  counted as "· 2,623 not in this server's libraries" on the destination's line. They are
  not holds: they are left out of the held count and the sidebar chip, and a destination
  with only those left reads Complete and does not keep scheduled sync on hold.
  **Continue sending** / **Recheck** on a destination resends it in place through
  `POST /api/setup/initial-sync/matches` (admin, `{ items: [{ title, season, episode, type }] }`,
  read-only, at most 60) lists the shows Plekt holds under each held title with an anchor history
  row for Fix match and the date dialog.
  `POST /api/setup/initial-sync/never-watched` (admin, `{ rowId, confirm? }` for a twin, `rowId` being
  one history row of the chosen show, or `{ items: [{ title, type, season, episode }], confirm? }` for
  Mark unwatched, refused when more than one show or film shares the name) previews without
  `confirm` (episodes, the other twin, `targets`, `notSent`)
  and with `confirm: true` runs `manualUnwatchRecords` (the same helper as `POST /api/manual-unwatch`)
  over the chosen show's own watches only: its identity cluster (rows sharing a TVDB, TMDB or IMDb
  id), never rows without ids and never the same-named twin (`neverWatchedScopeForAnchor` in
  `dataRepo.js`; refused unless a same-named show with different ids repeats its episode numbers).
  Unwatched markers do not count as watches in the match lookup. The lookup compares titles
  without case, punctuation or apostrophes ("Final Destination: Bloodlines" finds "Final
  Destination Bloodlines") and treats rows that share any TVDB, TMDB or IMDb id as one show or film.
  `POST /api/setup/initial-sync/resend` (admin, `{ destination: key }`): no dialog,
  preview, confirm or log. It replans that one destination add-only, so watches already
  sent read back as already there, and the row shows the progress. One destination sends
  at a time, so the other rows' buttons are disabled until it settles. A finished plan
  with only not-in-library titles reads Complete, even if an earlier run of that
  destination stopped early. **Settings → Sync tools → Initial sync** deep-links to the
  same page after setup. Sync tools' own **Send watched to servers** checks any connected
  server and adds to it in place.
  Unrelated local history arriving overnight (plugins, tracker
  checks) does not abort the pass; each write still rechecks its own Plekt state.
  Progress is stored in SQLite. A process restart keeps uncertain
  sends for destination retry.
  During setup, changing exclusions stops a waiting transfer. Press **Continue** on
  **Import & sync** to confirm the updated list or retry an interrupted transfer.
  Plekt checks what is missing again before sending. After setup, resolve remaining
  held work on the Initial sync page. If all imports were skipped or
  nothing is missing, the pass is skipped.
  Reopening completed onboarding or adding a tracker in Settings does not arm another
  initial pass.
- **Setting Plekt as the source of truth** (overwriting a server) is
  intentionally *not* offered inline in the wizard. It's a destructive, confirm-gated
  action, so the wizard links to Settings → Sync → Sync Tools, where Full Sync
  and **Advanced merge or overwrite** have the preview, confirm and cancel steps. The wizard does surface whether it's
  even possible yet (disabled with an explanation when local watch history is empty).
- **Review** - a summary of account security, connected/tested servers, metadata,
  Updates (Emby/Jellyfin plugin or webhook confirmation, matching the Plugins step; with no
  server it says there is nothing to set up), and tracker status, including a tracker whose history was
  imported and that was disconnected afterwards. A live plugin or webhook counts as ready without a separate
  acknowledgement. No item here is required to finish - a build with no tested server
  shows a neutral "no server connected, tracking will be manual" notice rather than
  blocking completion, since `POST /api/setup/complete` (`handleSetupComplete` in
  `server/src/routes/onboarding.js`) doesn't require one either.

### Resuming and reopening

- Leaving the wizard early (**Exit to Settings**) doesn't mark it complete. On the final
  **Review** step the same button reads **Go to Settings** and, like **Open dashboard**,
  marks setup complete.
- While setup is unfinished and recommended tasks remain, the sidebar shows a compact
  **Finish Setup** button above **Sync - Idle**. It opens `/setup`; its **×** control dismisses
  the reminder without confirmation. The reminder disappears when setup is completed, every
  task is resolved, or it is dismissed.
- Settings → Tools → **Reopen Onboarding** reopens `/setup` at any time, including after
  it's been completed - useful for revisiting a step (e.g. adding a second server) without
  touching anything already configured.
- Progress is stored server-side (a `settings` row keyed `onboarding`, not browser storage
  or cookies), so it survives a refresh, a different browser, or a different admin session.
  Version 2 stores tracker imports by provider and one `trackersSkipped` acknowledgement;
  an in-progress version 1 Trakt step, import and skip answer migrate automatically.
- The wizard's overview step offers a **Restore from backup** shortcut for migrating an
  existing install onto a fresh one. Upload a local file, pick a backup stored on the
  server, or connect a remote destination and pick a backup there. The wizard uses
  the same restore tools as Settings → Restore. See [Backups](backups.md).

### Recommended setup tasks

Plekt derives recommended tasks server-side from canonical configuration on every load, including
TMDB, per-server webhook acknowledgement, a watch tracker, Seerr, and an encrypted
backup/credential-key reminder. The dashboard does not display a separate task panel; the sidebar
**Finish Setup** button opens the wizard while tasks remain and setup is not yet completed. Dismissing the button dismisses the
task reminder for the current onboarding run.

While you set up:

- Browser **Back** and **Forward** move between steps, and on a narrow screen the step strip
  scrolls to the current one.
- A step looks done only when it is. **Import & sync** turns done after its imports are in and you press Continue.
- A webhook address that points at `localhost` or `127.0.0.1` carries a warning: open Plekt on its
  local network address and copy it again. In help text and examples, use a local network address;
  in Docker, `localhost` means the Plekt container itself.
- If a plugin already holds another Plekt's address, add a row for your user under Additional users
  (Jellyfin) or Additional user 1 to 5 (Emby) instead of replacing it.
- TMDB is recommended. Without it, search, Discover, cast and some posters and episode details are
  missing; a card with no artwork shows its title.
- After **Start fresh** with nothing picked for import, Import & sync says nothing older is imported or sent.
- The anonymous install check question waits until setup is finished.
