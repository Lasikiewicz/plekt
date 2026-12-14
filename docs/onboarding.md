# Guided first-run setup

Plekt replaces the old "generated password printed to the console" dead end with a
one-time account claim, followed by a resumable `/setup` wizard. This page covers the
claim flow, the setup wizard, and how to reach either one again later.

## Pristine-install account claim

On a brand-new install with no `ADMIN_PASSWORD` set and no in-app credentials yet, the app
shows **Claim this Plekt instance** instead of the normal sign-in form. No password is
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

- **Setup goal** - On Trackers or Media Servers, moving from Plex or keeping Plex alongside
  other servers suggests Plex alone. Combining selects eligible sources and starting fresh
  clears them. Silo requires a separate preview and commit. Changing the goal replaces
  pending suggestions without changing roles or undoing started imports. Each account
  saves its choices, including connection-specific overrides.
- **Media servers** - each connected server is a collapsible card laid out like Settings →
  Media Servers: the same summary, and the same editor when opened (display name, sync role,
  libraries, Seerr check and the other per-server options). Set up or add a Plex, Emby,
  Jellyfin or Silo server with the same connect-and-test controls. Plex takes one server per Plex
  account, so the **+ Add another Plex server** button is hidden once a Plex server is connected
  (shared Plex libraries are added inside that server's card); Emby, Jellyfin and Silo keep theirs. No
  server is actually required - Plekt also works from manually marking titles watched (via
  search), so this step can be skipped like any other optional one. Each card's **Monitored libraries** checklist saves each tick
  straight away (no Save button), and Continue stays disabled until every connected server has
  at least one saved library, because server imports only read selected libraries. Tested Plex,
  Emby and Jellyfin servers offer **Import watched status from** their name; that choice starts when you press
  Continue on **Import & sync**. The app-wide "No libraries selected" banner is hidden while
  the wizard is open. The card editor leaves out the Plugin & webhook section, which lives on
  the Plugins step.
- **Metadata** - expand a provider row to edit its key inline using the same controls as
  Settings. TheTVDB and Fanart.tv show when Plekt's built-in keys are available.
- **Plugins** - the same per-provider setup instructions and webhook URL shown in
  Settings. Emby and Jellyfin each ask you to confirm either the Plekt plugin or the
  webhook path inside that box (only one at a time); each row checks and displays the
  server's plugin or webhook status, with its platform icon. Jellyfin's guide leads with the
  expanded Plekt Jellyfin plugin box and keeps the Webhooks plugin in its own collapsed
  box, the same as Settings. When two or more Emby or Jellyfin servers share a platform, each
  server's row shows its server-specific webhook URL (with `server=<connectionId>`) in both
  the plugin box and the webhooks box, where it is also labelled with the server name. See
  [`docs/webhooks.md`](webhooks.md) for the full guide.
- **Trackers** (optional) - one step lists all trackers enabled for sync, using the
  same device-authorization flow as Settings → Import. Connect none, one, or several;
  connecting any tracker satisfies the dashboard reminder. Simkl stays out of this grid
  while its sync safety gate is closed, even if its auth-only Settings connection exists.
  Selecting **Import watch history** imports eligible missing watches after you press
  Continue; setup does not ask for a separate preview.
- **Connections** (optional) - its own skippable wizard step after Plugins. Expand Seerr
  to edit and test its connection inline using the Settings controls. Tautulli (administrator
  only) is the same **Tautulli live connection** card as Settings → Connections → Tautulli:
  the Tautulli URL and API key Plekt keeps using to list Plex users when you add people,
  bring in their Plex history and check Plex watch reviews. The one-time Tautulli import on
  **Import & sync** uses this connection. Skipping leaves the dashboard **Configure Seerr**
  checklist item until a connection is saved later.
- **Background imports** - testing a server makes it available for selection. Press
  **Continue** on **Import & sync** to start the selected Plex, Emby and Jellyfin
  imports. Each pull reads only that connection's monitored libraries. Pulls run concurrently
  across servers and continue in the background even after setup is closed - none of them
  push anything outward, so they don't take the same lock a full Force Sync push does.
  The **Import & sync** step also hosts the **One-time imports** card (Tautulli and Netflix)
  from Settings → Connections in place, so those run from the wizard without a separate
  Settings detour. The one-time Tautulli import uses the Tautulli live connection saved on
  the Connections step. In a non-admin view (a user's own data, including the
  administrator's Open view of a user) only Netflix is offered: Tautulli belongs to the
  administrator, and a linked user's Plex history already came through it at Settings →
  Users → Add from server.
  For a tested Silo connection, open its watch-history preview on this step. Review the rows
  and commit the import before continuing if you want those watches included in initial sync.
  Silo can confirm a watched flag without returning the original date. When adding
  missing watches later, you can cancel the library preview before confirming any writes.
- **Tracker baseline imports** - same idea, using each provider's first-sync path
  once a connection's baseline snapshot isn't complete yet. An import is only
  started by an explicit onboarding choice, an import request for a newly connected
  tracker account, or an explicit Sync Now/reconciliation request; routine polls never
  launch a full import.
  After a restart, Plekt cancels interrupted tracker and server pulls for each
  active household account. Interrupted one-time imports may have saved some
  rows. Retry or explicitly skip them before continuing.
  Chosen tracker imports run in parallel, with separate progress and reconcile passes.
  Media-server pulls wait for all importing trackers under one shared 30-minute cap,
  so earlier tracker watch dates are available before server history is pulled.
- **Options** - chooses how app-marked watched flags are dated or sent to Manual Watch
  review. The default is **Require review**. It also includes the opt-in
  **Fast Local-Network Sync** toggle, which is only appropriate when all connected
  media services are on the same trusted local network. The **Sync Up Next to media
  apps** toggle is enabled by default. When enabled, Plekt keeps its Up Next queue in
  sync with Plex and Emby's Continue Watching and Jellyfin's Next Up. Turn it off to leave
  those app lists unchanged; Plekt's own Up Next view remains available. You can change
  this later in Settings →
  Sync → Sync Tuning. These choices are saved together when continuing past the step
  and remain editable in Settings → Sync → Sync Tuning.
- **Destination review** - Check the named profiles, library selections and roles. Fix
  blocked destinations or exclude them from this transfer. A changed destination needs a
  fresh review. Held titles include next steps based on the reason. Check dates
  in History, confirm the monitored libraries for missing titles, and compare
  ambiguous matches in Full Sync. In Settings → Sync tools, open Initial sync results or use Add missing
  watches to a server to recheck one destination without replaying onboarding.
- **Initial sync** - Continue on **Import & sync** arms one add-only outward pass
  after all selected tracker/server imports and active Silo, Tautulli and Netflix commits finish.
  Failed imports wait for retry or an explicit skip; uncommitted previews are skipped.
  Each connected writable tracker or media server receives only missing watches,
  once per item at its earliest Plekt date. Existing watches and dates are preserved;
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
  A chip above **Sync / Idle** opens the **Initial sync** screen with destination
  counts and remaining/held items. Progress is stored in SQLite. A process restart
  holds uncertain sends for review. During setup, changing exclusions stops a waiting
  transfer. Press **Continue** on **Import & sync** to confirm the updated list or
  retry an interrupted transfer. Plekt checks what is missing again before sending.
  After setup, resolve remaining work through Settings full sync or
  Sync Activity. If all imports were skipped or nothing is missing, the pass is skipped.
  Reopening completed onboarding or adding a tracker in Settings does not arm another
  initial pass.
- **Setting Plekt as the source of truth** (the broader Force Sync operation) is
  intentionally *not* offered inline in the wizard. It's a destructive, confirm-gated
  action, so the wizard links to Settings → Sync → Sync Tools, where the existing
  preview/confirm/lock/cancel flow already lives. The wizard does surface whether it's
  even possible yet (disabled with an explanation when local watch history is empty).
- **Review** - a summary of account security, connected/tested servers, metadata,
  webhook acknowledgements, and tracker status, each linking back to its Settings section.
  No item here is required to finish - a build with no tested server shows a neutral
  "no server connected, tracking will be manual" notice rather than blocking completion,
  since `POST /api/setup/complete` (`handleSetupComplete` in
  `server/src/routes/onboarding.js`) doesn't require one either.

### Resuming and reopening

- Leaving the wizard early (**Exit to Settings**) doesn't mark it complete.
- When recommended setup tasks remain, the sidebar shows a compact **Finish Setup** button
  above **Sync - Idle**. It opens `/setup`; its **×** control dismisses the reminder without
  confirmation. The reminder disappears when every task is resolved or dismissed.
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
**Finish Setup** button opens the wizard while tasks remain. Dismissing the button dismisses the
task reminder for the current onboarding run.
