# Settings

## Send watched to servers

**Settings → Sync → Sync Tools → Send watched to servers** lists every connected server with its app
icon and an on/off switch. A server switched off is left out of the check and of **Send all**; the choice is remembered in
this browser. **Check servers**, below the list, checks the rest side by side and sends nothing. Each row then shows how many
watches that server is missing, with **Send N** for that server and **Send all N** when more than
one has something to send. The transfer keeps running if you leave the page, shows its progress in
each row, and **Stop** ends it. If the library or proposed writes change after the check, the row
asks for another check. A failed server does not stop the next one.

It sends missing watches only. It does not pull history, send resume positions, replace dates,
change IDs or remove plays. Titles a server does not have, and episodes you are rewatching there, are skipped. Uncertain matches are left out and counted in
the row, with a link to Full Sync. A title that is part watched on a server (over 1 minute and 2%) is not marked watched there, because
that would clear its position. The row counts it apart from the titles already watched, the activity log names it, and
scheduled sync leaves it alone on that server while the position is still there. A server that can't receive watches says why instead: for example, it has no monitored
libraries, its role does not receive watches, or Silo has no outbound writeback.
Requests go to `/api/add-missing-watches` (`handleAddMissingWatches` in
`server/src/routes/userSendHistory.js`), which fixes the mode to add only. See
[Onboarding](onboarding.md) for setup goals and import selection.

## Get watched from servers

**Settings → Sync → Sync Tools → Get watched from servers** reads recent activity on your servers and
records plays and resume positions Plekt missed. It does not scan full libraries. It uses the same rows and
switches as Send watched to servers, with its own remembered choice. A server switched off is not read in
that check, but it still receives plays found on the others, and the automatic check still reads it on
schedule. **Check servers** is unavailable when every server is off.

Each row shows **Checking...**, then **N found**, **Up to date** or the error for that server. **Details**,
below the button, appears once there is output and holds the full log. A server Plekt can't read says why
instead of showing a switch: watched sync is off, or it has no monitored libraries. A server whose role does
not send watches keeps its switch, because it is still read; its plays stay in Plekt.

The page uses `GET /api/cron-sync/servers` and `POST /api/cron-sync`; see [Scheduled sync](scheduled-sync.md).

## Transfer and tracker checks

Plekt checks the historical sync setting for each Plex server before a transfer.
For full Emby inventory scans, a timed-out 500-item page is retried from the same
position with 100 items. A second timeout stops the scan instead of treating the
partial inventory as complete.

Simkl checks run on demand and after media-server events, never on unattended
polling. Event-driven checks are throttled to at most once per 30 minutes; Check
now is immediate. Ordinary outbound watches wait up to 30 minutes so several can
share one batch; explicit multi-item marks still send immediately. The integration retains baseline/delta
observations and activity cursors durably. Unsafe observations from the initial
baseline remain available to the explicit full-sync preview, but do not create a
permanent Sync Attention queue; newly observed unsafe delta items do. **Keep local
history** hides a delta observation without applying it or sending a tracker write.
Settings → Connections → External trackers includes a Simkl connection card.
Opening Settings reads saved tracker previews and sync status locally. Watchlist
status does not resolve Plex credentials, and Settings bootstrap skips automatic
Seerr capability requests; explicit Seerr save/test actions can still contact Seerr.
Simkl and Trakt have separate boxes. The Trakt box contains its live connection,
manual connection and history importer.
Select Connect, copy the code and approve access in Simkl; Plekt uses its own
Simkl app, so no Client ID is needed. The page waits for completion and reports
expiry or failure so sign-in can be restarted. Connected accounts show
**Connected**; reconnect-required accounts show that state explicitly.
Disconnect deletes Plekt's encrypted credentials and keeps local history; access
can also be revoked in Simkl's connected-app settings. The Simkl card has the same
**First connection** choice as Trakt (start from current state, or review history for
import after connecting). The first check always establishes a baseline; it never
imports old watched state automatically. Unsafe baseline rows stay available to an
explicit full-sync preview without raising individual Sync Attention warnings.
**Check now** checks for new changes;
historical import requires the full-sync preview and explicit selected-item approval.
Simkl full sync supports previewed import and selected batched sends, subject to
normal activation, identity and quota guards. Ordinary eligible watched dispatches use
batches of up to 100 items. Titles already
observed watched on Simkl settle without a request. Each remaining batch uses a
quota preflight, one send and bounded delta confirmation, preserving a 55-request
reserve. Unsent intents stay pending when quota is insufficient or unknown;
uncertain writes wait for review and are never automatically resent. This does
not authorize sending an unresolved write again through a new full-sync plan.
Simkl sends audited as absent from current watched progress stay in Sync Attention
until reviewed; full-sync previews skip those episodes, and routine cleanup retains
their holds. Catalogue match failures retain their normal rejection behavior.
Paid rewatches and unwatches remain disabled.
Personal Rating Sync supports movies and shows with safe-write holds; held writes
and readback conflicts list the title and explanation in the rating provider row.

Dropped titles sync both ways for Trakt and Simkl. Trakt hides shows only (movies
stay local). Simkl moves the title to its Dropped list and, on un-drop, restores the
list it was on before the drop (Watching, Plan to Watch or On Hold for shows; always
Plan to Watch for movies, because Simkl's Watching state for a movie records it as
watched). A title that was Completed
before the drop is held rather than moved back, because Simkl would record a watch. Drop sync never writes watched or unwatched state. When Plekt and a tracker
disagree, the newest explicit action wins. If a tracker omits the title's change time,
a queued local action keeps priority. A drop imported from a tracker is not pushed
back to it. Simkl writes wait for the next user or media-server event; they are not
drained by the scheduled poll.

Each connected tracker card also shows:

- the first check's durable progress (waiting, importing N of M items, finished, or
  failed with the reason), stored on the connection rather than in onboarding state, so a
  tracker added after setup reports its import the same way;
- **Prefer the tracker's earlier watch date**, a per-connection toggle shown beside
  Full sync (not inside the first-check status): when Plex, Emby or Jellyfin later
  report a title the tracker already knew, keep the tracker's earlier date instead
  of the server's newer one. First-run setup is import-only for trackers; sending
  to Trakt is available later in Settings;
- an optional **Full sync** with a mandatory stored preview, valid for one hour.
  **Compare with Plekt** sits beside the connection actions and shows progress while reading.
  **Compare with Plekt** lists every addition, preserved date difference and skipped
  item, grouped into expandable shows and movies. Actionable items start selected;
  deselect any before choosing import, send, or both directions. Tracker comparison
  uses the last recorded observations; applying verifies fresh tracker and media-server
  state and returns a replacement preview if anything changed. No changed plan is
  silently approved. A verified automatic watch-history backup precedes the final
  fresh check and all writes; its name and restore link remain in the result.
  Imports list Plekt and eligible missing media-server destinations and use normal
  watched propagation. Existing watched dates are preserved, including on already
  watched media servers. Plex's inability to set a historical date is shown explicitly.
  Sending adds one play per missing item at its earliest Plekt date, never every rewatch.
  Pending, uncertain and recently delivered tracker writes are held out to avoid
  duplicate sends. Simkl batches gather up to 100 and show the selected batch cost,
  up to 18 verification requests, available quota when known, and the retained reserve.
  Large Simkl sends need not fit one day's quota: the approved selection is stored as a
  paced run that continues automatically after each daily reset (also across restarts).
  Each day it leaves 20% of Simkl's reported daily allowance for normal use plus the
  55-request safety reserve. The preview shows the selected request estimate, both
  reserves and approximate quota days; an unknown allowance is shown as unavailable,
  never assumed. While waiting, the card shows items left and the resume time, and
  **Cancel full sync** stops further sends. Each day only previously approved items are
  rechecked: already on Simkl completes, no longer watched is cancelled, a changed date
  or held write goes to review, and an uncertain send is never replayed. New history is
  never added to a running sync. Compare is unavailable until the run finishes or is cancelled.
  During first-run setup, selecting **Import watch history** and pressing Continue
  imports all eligible missing watches automatically after a verified backup and fresh-state check; no
  separate preview is required. Progress survives reload, and partial delivery points
  to Sync Activity. In Settings, manual full sync still requires preview and selection.

Watches recorded after a tracker was connected are sent to it straight away. Older Plekt
history recorded before the connection reaches it only through the full sync or a tool
the user runs (Force Sync); a pending-dispatch replay of an older row records a
deliberate skip for that tracker instead of sending it.

Settings is a hierarchical, task-oriented administration area modeled on Sonarr. The
Settings page groups related sections under bold parent headings; clicking a parent or a
child scrolls to that section on the parent's own aggregated page rather than opening a
separate screen. `/settings` itself shows a plain overview list grouped the same way.
The primary left rail keeps Settings and the top-level **About** page separate. Desktop
and mobile use the **Settings section** select control for the full settings catalogue
(a flat list of options under `<optgroup>` headings).

| Group (parent) | Parent route | Child sections | Child routes |
| --- | --- | --- | --- |
| General | `/settings/general` | Account and Requests, System Integrity Check, Storage & Cache | `/settings/general#account`, `/settings/general#system-integrity`, `/settings/general#storage` |
| Media servers | `/settings/media-servers` | Expandable server rows and `+ Add Media Server` (Plex, Emby, Jellyfin, Silo). Each Emby/Jellyfin row has its own **Plugin & webhook** section and the Plex row a **Notifications** section; there are no child sections | None (old `#setup-guides` and `#webhook-secret` links open the first Emby/Jellyfin row's Plugin & webhook section) |
| Connections | `/settings/connections` | External trackers (Trakt and Simkl), Plekt Companion, One-time imports (Tautulli and Netflix), Seerr, Tautulli live (admin only) | `/settings/connections#trakt`, `/settings/connections#one-time-imports`, `/settings/connections#seerr`, `/settings/connections#tautulli-live` |
| Metadata | `/settings/metadata` | Metadata Providers, Refresh Metadata (TMDB, TVDB) | `/settings/metadata#metadata-providers`, `/settings/metadata#refresh-metadata` |
| Sync | `/settings/sync` | Sync Tools (Send watched to servers, Get watched from servers, Full Sync, Advanced merge or overwrite, plus links to Sync Activity and Initial sync), What Syncs (Personal Rating Sync, Plex Watchlist Sync, Up Next), Sync Rules, Sync History | `/settings/sync#sync-tools`, `/settings/sync#what-syncs`, `/settings/sync#sync-tuning`, `/settings/sync#sync-history` |
| Backup | `/settings/backup` | Local (Watch History, Plekt), Remote (Watch History, Plekt) | `/settings/backup#backup-local`, `/settings/backup#backup-remote` |
| Restore | `/settings/restore` | Local (Watch History, Plekt), Remote (Watch History, Plekt) | `/settings/restore#restore-local`, `/settings/restore#restore-remote` |
| Tools | `/settings/tools` | Guided Setup, Check my library, Library Rebuilds and Backfills, Wipe data (one Wipe data box with tick boxes for watch history, watchlist, and sync history and logs, plus Wipe All / Fresh Start) | `/settings/tools#guided-setup`, `/settings/tools#database-repairs`, `/settings/tools#library-rebuilds`, `/settings/tools#wipe-data` |
| Users (admin only) | `/settings/users` | Multi-user stats, account list (with links, history import and Link Plex on cards of users added from the server; the import line reads like "821 imported, 843 skipped (partial plays or already recorded), 668 possible rewatches not imported", where possible rewatches or duplicates are counted apart from skipped and are not imported), Add from server and Move a managed profile (install administrator only), Add user. Each user card starts collapsed: its heading (name, then toward the right the media server icons, role, access, state and uptime or state) is a disclosure whose columns line up across cards. The icons (Plex, Emby, Jellyfin, in that order, in a fixed column) show the servers the user's plays come from now: an active link (Plex only once signed in) or their own active connection, and the administrator's own connections on their card; each has a tooltip such as "Emby: anna on emby.example.com" with the host only, and opening it shows the links box, password setup, Options (including **Send history to their servers**, install administrator only, which adds missing watches to all of the user's servers) and Backups / Restore | - |
| Logs | `/settings/logs` | (none - single-page group) | - |
| Changelog | `/settings/changelog` | (none - single-page group) | Main / Alpha channel toggle; see [`development.md`](development.md#changelog-and-update-check) |

To add people, sign in as the original install administrator and expand **Show people on your servers**
under **Settings → Users → Add from server**. The list loads when you open the row.
Accounts on Emby, Jellyfin and Plex (from Tautulli) share a row when their names give the same
suggested Plekt username. Each row has a tick column per connected server and one Plekt username.
A dash means the person isn't on that server. A short
note (for example "Plekt signs in as this", "Server owner" or "Linked to anna") means that
account can't be added, and a row with nothing to add shows "Can't be added". Tick the accounts
you want to bring in. If the same person appears on different rows, enter the same **Plekt username**
on each row so Plekt creates one account. Check the preview before adding. On phones each row shows
the name and username on one line with the server ticks as small labelled chips below. Once added,
check the import result and set their password on their user card. Tautulli supplies past Plex
history. For future Plex plays, choose **Link Plex**
on the card and send the sign-in link to the person. They must use their own Plex account with
access to the administrator's server. The card reports if that account is already linked.
To link an existing user, open their card: the Links box offers **Link Emby** or **Link
Jellyfin** for each connected server they have no link for yet. It opens a short list of that
server's people who can be linked (the same rule as Add from server: not linked to any Plekt user
and not the account Plekt signs in as). Choosing one saves the link, backs up the user's watch
history and imports that account's past history once (items already in their history are
skipped and nothing is sent on), and from then on their plays on that server go to them. While a
history import runs for the user, a new link is refused until it finishes. Unlink keeps the
history. Link states on the card show as a small coloured dot with plain text. Each Links row
(Emby, Jellyfin, Plex, linked or not) shows the server it points to under the account name, as
the host and any non-default port only (for example `emby.example.com`), never a scheme,
path, query or key; Plex shows the server's name when its address is a `plex.direct` one, and a
link whose server is no longer connected shows "Unknown server".

Silo lists each household profile separately under its Silo account. This directory needs
`admin:monitor:read` on the administrator's own Silo connection; a **Full access** key for the Silo
admin's account includes it.

Tick the profile in **Add from server**, or choose **Link Silo** on an existing user's card, pick the
person and click **Link Silo**. Plekt then:

- creates a **Full access** key for that person's Silo account, stores it encrypted in that user's connection and never shows it;
- sets up the Silo webhook that carries watched, unwatched and resume changes to Silo;
- selects every library that profile can see.

To change the libraries, click **Open** on the user (click **Exit to Settings** if the setup wizard
appears) and go to **Settings → Media servers**. Linking the same profile again replaces the key and
keeps the library choice. Libraries added to Silo later are not selected.

Silo lets Plekt create keys only when your own Silo connection in Plekt uses a **Full access** key from a Silo
admin account. With a limited or monitoring-only key, Plekt says so and opens **Paste a key instead**. You can also
open that box yourself:

1. In Silo, open **Admin → Sign-in & Security → API Keys** and click **Create Key**.
2. Enter a label such as **Plekt**, choose the person's account in **User**, leave **Access** on
   **Full access** and click **Create**.
3. Copy the key straight away. Silo shows it only once.

Silo's **Let users create API keys** option is not needed. Plekt checks a pasted key against the chosen
server, account and profile. A key limited to selected scopes can read, but Silo refuses to
let it create the webhook, so watched changes are not sent until you add one by hand (see
[Silo watch sync](#silo-watch-sync)). `watch:write` alone does not change that.

Unlinking the profile, or removing the Plekt user, also deletes the key Plekt created from Silo. Each linked
profile has its own key, so other people are not affected. Plekt never deletes a key you pasted. If Silo can't
delete the key, the unlink still happens and Plekt shows the key's name, so you can delete it in Silo. If the user
disconnects Silo in their own settings, the key stays in Silo until you unlink the profile.

Linking does not import past plays: use **Import Watch History** on their Silo server under **Settings → Media servers**. One user can have more
than one Silo profile: use the **Add another profile** row. Unlinking stops the connection and keeps
the user's Plekt watch history.
If the user has their own Emby or Jellyfin connection to the same server, the picker warns
"<user> has their own Emby connection; linking replaces it." Linking then backs up their watch
history, disconnects their own connection (its credentials are wiped) and uses the link instead
([`decisions.md`](decisions.md) entry 70). A link their own connection already overrides shows
"Overridden by their own connection" with **Use link**, which does the same after a second
click to confirm; the import line then shows an amber note such as "Jellyfin not imported: their
own Jellyfin connection overrides the link. Choose Use link to replace it." apart from the rest of
the result, which keeps its own colour (red only for real failures). A
connection to a different server is never replaced from here. After a replace, Emby/Jellyfin
rating and watchlist sync stop for that user, as for anyone added from the server. Notices about
one link (the replace warning, Use link's confirmation, linked or unlinked results and errors)
appear on a full-width line under that link's row in the Links box; other card notices appear at
the end of the Links box. Clicking anywhere else, including Unlink, cancels a pending Use link
confirmation. An older failed import for a link that is overridden shows the same amber note. A
"...is being imported" notice under a row clears once that import finishes, and an import for a
second server adds its result to the line next to the first one's.
One Emby or Jellyfin account belongs to one Plekt user: an account that another Plekt user has
connected as their own (in their Emby or Jellyfin settings) cannot be linked to someone else, and
plays from such an account are never routed to a linked user.

Plex Home managed profiles: when Tautulli reports a person as a managed profile, ticking them shows
a warning. Managed profiles are discouraged here. Their past history can still be imported from
Tautulli, but new plays can only be tracked with a separate Plex account that can complete Link
Plex. Plekt reads the account type from Tautulli (`is_restricted`, `is_home_user`); when Tautulli
does not say, the type stays unknown and no warning is shown.

Plex counts as set up only after a valid Link Plex: the person's own Plex account signed in on the
administrator's Plex server and linked to this Plekt user. A Tautulli username or imported history
never marks Plex as connected, and the history-only import works without a link. The card shows
**Not linked** before linking, after a failed or duplicate sign-in (the account is already linked to
another Plekt user), and after **Unlink**. If a link exists but no longer matches the user's saved
Plex connection or the administrator's server, the card shows **Needs Link Plex again**.
**Unlink** on Plex also disables the user's own Plex connection (status `disabled`, saved tokens
wiped), so it stops claiming that Plex account and another Plekt user can link it. Watch history is
kept, and a later Link Plex saves a fresh connection for the same or a different account.

A user signed in with their own login (`role: "user"`) gets minimal Settings: Account (password
and sessions, and the switch for next-season offers), Media servers (`/settings/media-servers`), External trackers (Trakt and Simkl), Plekt Companion, **Netflix import**
(`/settings/netflix-import`, the Netflix importer from One-time imports on its own) and
Changelog. Everything else (One-time imports with Tautulli, Tautulli live, Seerr, Metadata, Sync
Tuning/Tools/History, Backup, Restore, Tools, Users and Logs) is left out of the sidebar, the
overview and the section select, and a direct link to it opens the Settings overview instead.
Anything the user already set up there (their own Tautulli, Seerr or backups) keeps running; only
the screens are hidden. A user whose own Emby or Jellyfin connection points at a server
that isn't the administrator's also sees the **Plugin & webhook** section (webhook URL, webhook
secret, and setup guide) in each of their own Emby and Jellyfin server cards, because their plays
arrive on their own webhook (`ownWebhookSetupAllowed()` in `public/modules/user-role-settings.js`).
Other signed-in users see no such section, and admin-linked cards never show one. The server reports only
`needsOwnWebhook: true|false` in `GET /api/auth/status`.

When the administrator linked the user's Emby, Jellyfin, or Plex account (Settings → Users → Add from
server), that server appears on **Settings → Media servers** as a read-only **Admin-linked** card
showing **Linked by your administrator** with the linked account name and no server address, key,
Save, or Test controls (only **Libraries** to inspect/adjust library monitoring). The user can still
add their own personal or friend-shared servers on other servers of the same platform
using **+ Add Media Server**, or sign in on the administrator's server directly to replace the link.
In the administrator's Open view of that user, the same linked card reads **Linked by you** with the
linked account name, read-only (no address, key, sign-in, or add-server controls).

When the administrator opens a user's account from Settings → Users, the Settings list is
unchanged from before: the General parent route contains only that user's Account section; the
sidebar, Settings overview, and route aggregation omit shared installation settings and
maintenance sections; personal media-server and connection settings, One-time imports (Netflix only), Seerr,
webhook setup, sync history, the user's backups, appearance, and Changelog remain available.

The administrator's signed-in account appears in the sidebar footer above Version. Selecting it
opens the account switcher when more than one account is available; non-admin accounts see their
name without the switcher.

Tracker connection views use the server's provider inventory. Trakt and Simkl are
enabled with separate connection state and capability limits; registration alone
does not authorize unsupported operations or a bulk history push.

The Settings overview and section select expose the parent groups and their display-only
children. Every child section navigates to the parent group's path with the section id
appended as a URL hash (`#system-integrity`), then scrolls that specific section into view.
The parent's page always renders every child's content stacked together - clicking a
child is a same-page jump, not a different screen. Logs and Changelog are single-page Settings groups;
About is a separate top-level page at `/about`. Use the parent-and-hash routes above when
documenting or linking to a child tool; for example, Full Sync Watchstates is
`/settings/sync#full-sync-watchstates`.

**The sidebar, the mobile `<select>`, and the `/settings` overview boxes are all generated
from `SECTION_GROUPS`/`SECTIONS` at render time** (`renderSettingsSidebar()`,
`renderSettingsSectionSelect()`, `renderSettingsOverview()` in `settings-shell.js`) - none
of them are hand-written lists elsewhere. Adding, renaming, splitting, or reordering a
group or section only ever means editing `SECTION_GROUPS`/`SECTIONS`; every nav surface
picks up the change automatically and does not need a matching edit of its own.

Backup and Restore go one level deeper than most groups: their Local and Remote children each carry their own `subSections` (Watch History, Plekt), which the sidebar renders as a third-level "grandchild" row and which resolve via the same parent-and-hash pattern - for example, `/settings/backup#local-watch-history-backups` or `/settings/restore#remote-plembfin-restore`. This is the same three-level pattern already used by System Integrity Check and Wipe data.

### Section ID naming rule

**A section's `SECTIONS` key in `settings-shell.js` must be a kebab-case slug of its
`label`**, and the URL hash is always that same key (`/settings/<group>#<section-key>`).
This is what keeps a child's URL predictable from its sidebar text - `Account` is
`#account`, `System Integrity Check` is `#system-integrity`. A key that lives under more
than one parent (two different groups both have a "Local" and a "Remote" child) is
prefixed with its own parent group's id to stay unique in the flat `SECTIONS` namespace,
the same way `sync-tuning`/`sync-tools` are prefixed under `sync` - Backup's children are
`backup-local`/`backup-remote`, Restore's are `restore-local`/`restore-remote`. Do not
reuse an old internal name, an implementation detail, or a panel id as a section key
(`import`, `health`, and `backups` were all fixed for this reason - the ids referred to
internal plumbing, not what the sidebar displayed). When renaming a section's `label` or
moving it between groups:

1. Rename its `SECTIONS` key to match the new label's slug.
2. Update every `sections`/`displayOnly` array in `SECTION_GROUPS` that lists the old key.
3. Update the `LEGACY_TABS`/`LEGACY_PATHS` value if the old key is a legacy-redirect target.
4. Add a `LEGACY_PATHS` entry redirecting the *old* key's bare path (`/settings/<old-key>`)
   to the new one, so an existing bookmark still resolves.
5. Update the tables in this document and re-check the route-compatibility table below.

`data-sub-panel` values (the DOM attribute a section's `subPanels` entries point at) are
a separate namespace from `SECTIONS` keys and must stay unique across the whole page,
since `applySettingsRoute()` reveals them with a first-match `querySelector`.

The External trackers section also owns the live Trakt connection. Plekt ships a
device application in the same model as the Jellyfin Trakt plugin, so the normal flow
asks only for the initial-sync policy and then displays a Trakt authorization code.
`TRAKT_CLIENT_ID` and `TRAKT_CLIENT_SECRET` can override the bundled application for
rotation or a private deployment. The advanced personal-app fields remain a fallback
for Trakt VIP developers and their values are encrypted at rest.

#### Two-way or Import only

Each tracker has a **How Plekt uses Trakt** (or Simkl) choice. A new connection starts with nothing selected, and
sign-in does not start until you pick one. Connections made before this choice existed are Two-way.

- **Two-way** - Plekt imports from the tracker and sends it new activity from Plekt and your media servers.
- **Import only** - Plekt reads from the tracker and never changes anything on it. Imports, library checks and unwatch
  detection still work. Watches, unwatches, ratings, dropped titles, Trakt show replacement, first sync, full sync and
  Sync tools skip it, and Sync Activity shows "Import only" instead of an error.

You can change it on the tracker's card at any time:

- Changing to Import only cancels updates still waiting for that tracker.
- Changing back to Two-way sends only watches Plekt records from then on. The card asks whether to send the watches
  recorded while it was Import only. **Preview** lists them first and sends only what you approve; **Not now** leaves
  them. Sync tools can still send them later. A mark you make today with an old watch date counts as recorded today.
- If Plekt is replacing plays on Trakt at that moment, it asks you to try again shortly, so no play is left removed.

The choice is kept when you sign in again, change the tracker account, or back up and restore. A backup made before
this choice existed restores as Two-way.

#### Tautulli on Connections

Tautulli appears twice on Connections, with one saved connection behind both:

- **Tautulli - Live connection** (`#tautulli-live`, row `data-sub-panel="tautulli-live"`) holds
  the only Tautulli URL and API key form, with **Test connection** and **Save connection**. Once
  saved, Plekt keeps using it while it runs and only reads from Tautulli: the Plex users in
  Tautulli are listed at Settings → Users → Add from server and their past Plex history is brought
  in when they are added, and pending Plex watch reviews are checked against Tautulli's completed
  plays (below). The URL and key are stored separately from the Plex connection.
- **One-time imports → Tautulli** copies one Tautulli user's past completed movies and episodes
  into Plekt once. Step 1 uses the saved live connection: **Load users** fills the user list
  (the live card's Test connection fills it too) and the chosen user is remembered with the
  connection. Its status pill reads **Connect Tautulli first** until the live connection is
  saved, then **Ready**.

**Plekt Companion** (`/settings/connections#companion`) connects browsers that run the Companion extension. Every
signed-in user has their own list. Name a browser, select **Create token**, then copy the Plekt address and the token
into the extension; the token is shown once. **Revoke** disconnects one browser. The
**waiting for review** link opens the Companion review page. See [companion.md](companion.md).

General → Account has **Sign out all sessions**. For the install administrator it signs out every browser of every
user; for anyone else, only their own. The browser in use stays signed in, and Companion browsers stay connected.
It is hidden while an administrator views another user, whose sessions are managed in Settings → Users.

Connections includes a **One-time imports** parent card containing Tautulli and Netflix
accordion sections in the same compact content group, with one combined help card beside the parent.
`#oneTimeImportsContent` and `#tautulliLiveContent` are also borrowed by the guided-setup
setup wizard (`onboarding.js`): the Tautulli live card on its **Connections** step and the one-time
imports on **Import & sync**. `applySettingsRoute()` re-parents them under
`#oneTimeImportsHome` and `#tautulliLiveHome` when Connections is opened. The Tautulli connection
belongs to the install administrator (linked users get their Plex history through it at
Settings → Users → Add from server), so any non-admin view
(`html.non-admin-user`: a user's own sign-in or the administrator's Open view of a user) hides
Tautulli live and shows only the Netflix importer, headed **Netflix import**, both here and in
the setup wizard's **Connections** and **Import & sync** steps. Old `/settings/tautulli` links and `#tautulli` anchors
still open the one-time import. The Netflix accordion shows
whether a CSV is needed or selected. The Tautulli importer
scopes each request to one
selected Tautulli user, and previews completed movies and episodes before writing. Each
imported play keeps Tautulli's history row id (`item_id`) and the played item's own Plex
ratingKey (`plex_rating_key`) in its watch provenance, so poster lookups can read that exact
Plex item ([posters-artwork.md](posters-artwork.md)); earlier imports are not backfilled. A local
watch-history backup is created before a confirmed import. Once the Tautulli URL and key are
saved, Plekt also uses them to settle pending Plex watch reviews: a completed Tautulli play
of the same Plex item by the user's own linked Plex account closes the review and records the
watch with Tautulli's play time and sends it on once to the other servers and trackers. See [Plex](plex.md).

During first-run setup, active one-time import commits join the initial-sync completion
barrier. Continue on Import & sync then sends missing watches to writable destinations using the Full Sync wizard's matching and checks;
the Initial sync chip opens `/initial-sync`, which lists each destination with its progress and held work. See [onboarding](onboarding.md).

The Netflix importer reads `CONTENT_INTERACTION/ViewingActivity.csv`
from Account → Security & privacy → Download your personal information. It lists every profile on
the account, so after choosing the file you tick the profiles you used (`#netflixProfileChoice`);
If the CSV contains only one profile with usable titles, it is selected automatically; profiles containing only blank, unknown, unnamed-show or supplemental titles are omitted. Preview stays disabled until at least one is ticked, and only those profiles' rows are uploaded
(12 MB limit). Netflix saves watches in batches so other requests can continue. If an import stops, the error reports how many watches were saved; retry the import to add the remainder without duplicates. Trailers, previews and other `Supplemental Video Type` rows are dropped. Each title
counts once per UTC day: a profile's sessions for that title and day must total at least 5
minutes, and several chosen profiles watching it the same day still give one play, dated at the
latest session's end. Netflix's `(Episode N)` title suffix is stripped before matching; the number
only narrows several same-titled episodes to one, lifts that episode in suggestions, and stops the
row being read as a colon-containing film. A bare number left where Netflix dropped the word
(`Show:  1: Title`, `:  7: Episode 8`) and localized season words (`Staffel 2:`, `Temporada 1:`)
are season labels. Hard facts from the file then rule out candidates: a same-named show missing a
season and episode number the rows name is dropped, and a film whose TMDB runtime is shorter
than the furthest `Bookmark` is dropped; a single survivor matches. When exact titles miss, the
episode at the row's season and Netflix number matches only if TMDB has no real name for it or
the names agree (words shared by the season's names, filler words and differing part numbers
do not count); TMDB episodes that merge two Netflix rows (`A / B`) match either one. A colon
title with no season label or Netflix number, whose prefix is no TV show, imports as the single
exact film of the full title. `&`/`and` and trailing sequel numerals (`II`/`2`) compare equal,
and a title TMDB cannot find is searched again with `and`/`&` swapped. When no TMDB result has
the exact Netflix name, a top result whose TMDB alternative titles include it counts as exact
(Mako Mermaids for Mako: Island of Secrets, the British `Daniel Tiger's Neighbourhood`).
Failing that, a country suffix (`Shameless (U.S.)`, `(UK)`) matches the same name only where
TMDB records that country of origin (the 2011 US show, not the 2004 British one), and a leading
`The` that TMDB leaves out is dropped (`The Dublin Murders` is TMDB's `Dublin Murders`). A year Netflix puts in a film title (`Beauty and the Beast (2017)`) is left out of the TMDB
search and then picks the single same-named film released within a year of it.
Blank-title, `Unknown Title`, and `Unknown Title (Episode N)` rows are silently discarded before profile counts or preview totals,
so they never appear in review. The settings page no longer offers the per-profile
`Title,Date` export (Profile & parental controls → Viewing activity → Download all), but the
parser still accepts it. Large histories may take several
minutes to preview (around 20 minutes for large libraries). Time varies with export size and TMDB
response speed. Series rows match the show, then the episode title against TMDB season data, so
only episodes present in the CSV are imported. Ambiguous shows are compared against distinct
episode titles across the CSV: selection requires at least two exact, unique episode matches,
a lead of at least two over the next candidate, and at least 1.5 times its matches. Rewatches
and generic `Episode N` labels do not increase show confidence. Popularity only orders tied
suggestions and never resolves a tied evidence score, with one exception ("Netflix title +
clear winner"): when no hard fact splits same-named titles, the one candidate that fits an
official Netflix report entry (its `(1999)` label or Netflix premiere year within a year) is
matched if it has at least 50 TMDB votes and ten times the votes of every other candidate. Alternative colon boundaries allow
show names containing colons to resolve when episode evidence establishes a clear winner.
The selected boundary must also match the current episode, so a parent show's larger viewing
history cannot hide a spin-off. Search suggestions with longer names require the same distinct
episode evidence; a suggestion alone never identifies a show. Nested `Limited Series` labels,
`Vol. N` labels and a repeated series name followed by a season number are parsed before
matching; episode-title and conflicting-part-number guards still apply. A named batch can
constrain a season when three distinct titles each uniquely identify that one TMDB season.
With no episode coordinates or competing episode match, a unique released full-row movie
title can also resolve a row whose shorter TV prefix is ambiguous.
Explicitly sourced Netflix editorial aliases also recover title differences such as
`Trolls Holiday Special` / `Trolls Holiday`; the word `Special` is not dropped generally,
and these aliases never supply the clear-winner rule's engagement-report evidence.
Netflix's Charité at War title, corroborated by producer UFA, also searches Charité;
its six distinct episode titles establish TMDB season 2 through the existing season-map rules.
TMDB's original-language title/name also counts as exact. If no literal title matches,
a leading spelled English number may match its digits (`Fifty Dead Men Walking` / `50 Dead
Men Walking`); literal matches take precedence and competing namesakes remain in review.
Explicit season hints constrain automatic episode matching; a match in another season stays
in review, except where Netflix renumbers a season (Mako Mermaids' Netflix season 4 is TMDB
season 3): when at least three of a Netflix season's titles each name exactly one TMDB episode,
all in one other season, and none matches in the labelled season, its rows match by title in
that season (decision 55). A single title that still misses can match when one episode in the
labelled season is the only loose fit (ignoring a leading article, filler words, `Pt.`/`Part`,
`&`/`and` and the show's own prefix); otherwise, when nothing in the labelled season fits, the
show's only season 0 special of that title, or, if TMDB has the labelled season, the one episode
in the whole show with that exact title. A show-prefixed row with no season or episode number
that names no episode (`Alvin and the Chipmunks: The Road Chip`) is imported as the one film,
released by the watch year and long enough for the bookmark, with that full title. British `Series N:` labels are treated as explicit seasons; Netflix `Part N:` release
batches are stripped without assuming they are provider seasons. Anthology/series subtitle
prefixes are tried only after a full episode-title miss, retaining competing matches for review.
Episode titles also normalize accents and numbered `(2)` / `Part 2` suffixes. Near-miss titles
(hyphen drift, a trailing plural `s`, or a trailing `(I)` / `(II)`) auto-match only when that
softened key is unique inside the hinted season; otherwise they stay in review. When both
neighbouring CSV rows for the same show and season uniquely match episodes that differ by
exactly two, the row between them takes the single missing TMDB episode (for example Netflix
`Good to Go` between `Where the Heart Is` and `He Who Hesitates` → `Oh the Places You'll Go`).
Netflix labels such as `Season 12:` and
`Limited Series:` are stripped before matching, and `Season N` / `Episode N` numbers are used as
hints when present. When several TMDB movies share an exact name, a unique release year that
matches the Netflix watch year is auto-selected into a collapsed “matched by watch year”
section you can still change or skip; otherwise the title stays in requires review. Before
that, exact movie or show candidates first released after the watch year are ruled out, but
only when every candidate has a release year; the review list still shows all of them.
Combined Netflix rows such as `Alpha / Beta` import every segment as its own episode, only
when each segment names exactly one TMDB episode; this also counts as show evidence. If a
segment has no existing title match, its known show prefix (including possessive `s`) and
the filler words `the`, `a`, `an`, `and`, `of` may be removed from both titles. All remaining
words must agree in order, including part numbers, and name one episode in the allowed
season. Missing, ambiguous or repeated segment targets leave the whole row in review;
`Grandad` and `Granddad` compare equally, recovering Peppa Pig's garage bundle without relaxing the complete-bundle or season checks.
A reversed bundle order can match a unique complete provider episode containing exactly
the same distinct segments; incomplete, repeated or extra segments remain in review.
Netflix's bundle number and neighbour gap-fill cannot resolve an incomplete bundle. A bare
`Episode N` is read as season 1 when the same show's other rows carry `Season N:` labels and
none is labelled season 1. When the first colon does not give a unique show, a longer colon
prefix is used only if exactly one longer prefix is a unique exact TMDB show. It previews exact unique TMDB matches, year-resolved titles, existing plays, and a requires-review
list; unmatched episode rows are grouped under their show. Separate summary boxes show matched watches, watch-year matches, required review, existing watches, and excluded short views, with review instructions beneath them. Blank titles, Netflix's `Unknown Title`
placeholder (including `Unknown Title (Episode N)`),
and episode rows with no show name (such as `: Episode 8`) are silently excluded before profile and preview
counts. Review each remaining item by choosing a suggested match or skipping it before commit.
Choose the show once and use **Match episodes** to rematch its unresolved CSV rows in the
preview. TMDB episode titles are tried first, then linked TVDB titles when a unique episode ID
or air-date mapping identifies the same TMDB episode. TMDB numbering is retained; ambiguous
cross-provider mappings stay in review. Matching never marks an entire series watched.
Verified complete-row mappings cover the Modi special, Big Al mini-series, two LEGO Friends
episodes and the Just One Bite / The Bully bundle. They require the exact source title and
every recorded episode ID, canonical title and air date, while keeping current provider
coordinates. Missing, conflicting or future targets stay on the normal review path.
The same registry covers verified named rows in Sirens, Starstruck, Medal of Honor and
Go, Diego, Go. Reused Don't Tell the Bride couple titles are pinned only for pre-2021 watches,
before the retrospective versions. Longer provider names and individual named bundle segments
can supply show evidence, but every query word must occur in order and the existing evidence
lead and complete-current-row checks still apply.
Sourced episode aliases also recover six alternate or censored You Me Her titles and Peppa Pig's
Cold Winter's Day and Zoë Zebra segments. An alias requires the exact TMDB show and unique
episode ID, the expected canonical title, and the recorded air date when present; conflicts
stay in review. Every segment of a bundle still needs its own unique episode match.
Other source-pinned entries cover verified broadcaster, alternate-dub and spelling variants;
they do not allow arbitrary changed words or partial episode bundles to match.
Choosing a show does not select its episodes. After matching, expand **Review episodes** and
select each episode to include; each stays skipped until selected. Matching only updates the
preview and does not write history. The source title
and proposed episode are shown before **Use suggested matches for season…** selects that batch;
the final import still requires confirmation. **Skip this show** selects skip for its review
rows. Unrelated selections survive a show rematch when their candidates remain valid.
Official Netflix engagement reports provide an additional, bundled title snapshot. Paired
English/original-language titles expand failed searches and rank report-supported suggestions,
labelled **Netflix title alias**. Listed full show names help preserve colons; listed film names
can recover colon-containing movies when no competing exact TV prefix exists. Existing exact
same-name candidates are retained, so report presence does not resolve remakes by itself.
Report absence and viewing hours never exclude or choose a title; report years only take
part in the clear-winner rule above.
The snapshot covers five reports from 2023 H2 through 2026 H1, with gaps; it is not a complete
historical catalogue. Missing snapshot data falls back to normal matching. See the metadata
documentation for the refresh command and source provenance.
Plekt creates a local watch-history backup, inserts only selected plays not already present,
then queues outbound sync to connected Plex, Emby, Jellyfin, Trakt, and Simkl destinations.
A later re-upload of the Viewing Activity CSV skips title+date rows already imported from
Netflix before TMDB matching, so only new watches need scanning.
A play from before you marked the title unwatched in Plekt is left out, and the result says how many
were. A Plekt history file imported in Tools keeps such a play as history, but the title stays unwatched
and nothing is sent.
The per-server **Sync historical watched items to Plex** setting on each Plex server card still controls Plex writes.
Tracker writes use their normal configured queue spacing.

The importer does not ask which servers to project to: Plekt's scheduled sync reconciles
Emby and Jellyfin with imported watches regardless, and both receive the original playback
date. It shows a notice before importing only when **Sync historical watched items to Plex**
is off on a Plex server, because that is the one case where a server will not receive the import at all. The
preview still reports the per-target outcome as `will receive this import` or `skipped by
the historical sync policy`. A play matching more than one existing
record, or sitting within 31 days of a single existing record, is held in a review list with
its candidates; the administrator chooses to use an existing record, import it as a separate
play, or skip it, and anything left undecided is not imported. A bulk control applies one
answer to every undecided possible rewatch, then disables once none remain; remaining
Possible match rows still need an individual decision. The preview summary and import
confirmation follow those decisions, including when the only plays to import are review
rows marked as a separate play. A real playback timestamp within two days of an
approximated date (a round clock hour) is merged automatically as the same viewing. The final summary breaks the result down into imported,
already represented, incomplete, reviewed-and-merged, reviewed-and-imported,
reviewed-and-skipped, still undecided, unresolved, and rejected.
See [backups.md](backups.md) for the full importer behaviour.

**Media servers** (`/settings/media-servers`) lists multiple owned and friend-shared Plex,
Emby, and Jellyfin servers per user in expandable rows, with a **+ Add Media Server** picker.

- **Adding servers:** Use **+ Add Media Server** to pick Plex, Emby, or Jellyfin. Account setup
  is the default, with manual credentials as an optional fallback. Plex signs in through Plex,
  lists every server on the account with its libraries so you tick servers and libraries
  together (at least one library on a first sign-in; on Re-authenticate your connected
  servers and libraries are pre-ticked and saving refreshes the sign-in for all of them), and stores an encrypted account/server
  token pair. Emby exchanges a server URL, username, and password for an encrypted user-scoped
  token without storing the password; its side guide covers that account path, and opening
  Optional manual credential setup swaps the right-hand guide to the API-key steps. Jellyfin
  shows Connect Jellyfin under the server URL for Quick Connect; fallback username/password and
  manual API-key fields stay under Optional manual credential setup when Quick Connect is
  disabled, with the same right-hand guide swap. Only one auth mode is active per connection.
  A wrong Emby or Jellyfin username or password is reported as refused by that server.
- **One Plex account, shares inside its card:** Each Plekt user connects one Plex account.
  Once Plex is connected, Plex leaves **+ Add Media Server**, the manual Plex URL and token form
  is no longer offered (**Re-authenticate** signs in with the Plex account only), and a sign-in
  with a different Plex account is rejected with a message naming the connected one. Other
  servers the account can reach, friend shares and other owned servers, are listed under the main
  Plex server's **Shared Libraries**, one group per server
  (for example "Shared by Lasikie"); they can also be ticked in the Plex sign-in dialog. Ticking a library on a server that is not connected yet
  adds that server and saves the selection; unticking every library keeps it connected with
  nothing monitored. The main Plex server's connection summary lists connected shares and their
  monitored library names (for example "Lasikie: 3D Movies, Anime"). Each share's sync role, Fast Local-Network
  Sync, historical watched sync, Seerr inclusion and **Disconnect**
  are in its section under **Shared Libraries**, saved with the editor's **Save**. The
  main server is the owned one, otherwise the earliest connected (see
  [plex.md](plex.md#one-plex-account-a-main-server-and-its-shares)).
- **Per-server configuration:** Expand a server row to see its connection summary and controls.
  Per-server sync options are in **This server** and the monitored-library checklist is in
  **Libraries**. The main Plex server also has a **Shared Libraries** section. The editable
  server settings include these fields:
  - **Display name** (shown in the server row and used to distinguish multiple servers of the same platform in detail and sync views)
  - **Sync role** (**Two-way** by default, including for friend-shared servers: watched,
    unwatched and progress sync both ways; **Plekt reads from this server only**: they go from the server into
    Plekt and nothing is written to the server; **Plekt writes to this server only**: Plekt writes them to the
    server and takes nothing from it; or **Monitor only**: nothing syncs in either direction)
  - **Fast Local-Network Sync** (removes most outbound pacing delays for that server only, also when
    another server runs on the same machine)
  - **Sync historical watched items to Plex** (Plex servers only)
  - **Mirror Continue Watching / Next Up** (`Mirror Plex Continue Watching`,
    `Mirror Emby Continue Watching`, or `Mirror Jellyfin Next Up (order only)`). Only the main server
    of each app has it, because Plekt sends Up Next only there. Saving it as on shows the order and
    hides first; declining, or a preview that cannot be read, keeps Mirror as it was and still saves the
    other settings. A Mirror saved as on without a preview changes nothing: a note beside the switch says
    so, with **Preview and accept**. Turning it off and on again needs a new preview
  - **Include in Seerr "Available" checks** (on by default for owned servers; off by default
    for non-owned/shared servers). While an included server does not answer, titles that no other
    server has show **Availability not known** and cannot be requested from their page
  - **Sync Watchlist with Plekt** (Plex servers)
  - **Monitored libraries** (`/api/library-monitoring/:connectionId`)
  - **Plugin & webhook** (Emby/Jellyfin: plugin status and Recheck, webhook URL with
    `?server=<connectionId>` when 2+ servers share the platform, shared webhook secret, setup
    guide) or **Notifications** (Plex), described below
- **Server row summary:** The platform icon comes before the configured server name and
  address, with status at the right. The platform name is the fallback for unnamed servers,
  and addresses are hidden for read-only **Admin-linked** connections. The main Plex server
  shows its connected share count and automatic notifications even when collapsed. Emby and
  Jellyfin rows show their Plekt plugin version or webhook state when known. Opening Media servers
  refreshes installed versions at most once every five minutes; that server's **Recheck** checks
  immediately. Open the row's **Plugin & webhook** section to see whether an update applies.
- **How updates arrive (Emby/Jellyfin):** When no webhook reaches this Plekt for a server (for
  example a server shared with you), the row label and the **Plugin & webhook** pill show the
  real path from the plugin event feed state (`eventFeeds` in `GET /api/plugin-updates`):
  **Plugin - Connected** (the feed delivers events), **Plugin installed by owner - update
  needed** (the feed answers `404` but the server lists the Plekt plugin; no version is shown,
  because a non-admin cannot read it), **Plugin feed turned off by owner**, **Polling** (no
  plugin found, or the feed could not be read), or **Checking plugin...** (grey, no hint: state
  `checking`, a saved state from before the feed has answered since this Plekt started). The section adds one line: "Ask the server owner
  to install or update the Plekt plugin for instant updates." (or "...to update...") for shared
  servers, the error reason for a feed that failed, and nothing extra on a server the
  connection's own user administers, which keeps its setup guide (its update-needed label reads
  **Plugin installed - update needed**). Servers whose webhooks reach Plekt keep the labels
  above. The sidebar **Plugin Update Available** notice compares each connected server's
  known plugin version with the published release. A current version reported by the event feed
  takes precedence over historical webhook reports for the same server. Logic: `feedDeliveryStatus()` in
  `public/modules/plugin-update-notice.js`. An added (non-admin) Plekt user sees these labels for
  their own connections only: their `GET /api/plugin-updates` answer is limited to their own
  connection ids (`updates`, `serverPlugins`, `eventFeeds`; no `installed`, no admin-linked
  entries; `scopePluginStatusForUser()` in `server/src/routes/pluginUpdates.js`).
- **Server display disambiguation:** In detail pages and sync views, Plekt displays the plain
  platform label (`Plex`, `Emby`, or `Jellyfin`) for a single server of that platform. When two
  or more servers of the same platform are connected, Plekt shows each server's display name
  alongside its platform icon and a tooltip with platform, server name, and ownership tag
  (`Owned`, `Shared`, or `Admin-linked`).
- **Admin-linked coexistence:** On non-admin accounts, read-only **Admin-linked** servers
  appear in the same list as the user's personal or friend-shared servers.

After its initial baseline or full-history import, the Trakt connection reads the complete
watched snapshot every minute. Added watches, timestamp changes (rewatches), and removed
watches enter the same synchronization pipeline as media-server and Plekt actions, so
watched and unwatched state converges everywhere. Emby and Jellyfin Trakt plugins should
be disabled to keep Plekt as the sole Trakt bridge. The browser subscribes to an
authenticated update stream and refreshes the active page as imported changes commit.

Simkl is an independent enabled tracker with user/media-event library checks rather
than unattended inbound polling. Its complete local history remains in Plekt; Simkl
snapshots and safe rating changes use persisted account-bound observations. Uncertain
writes and unresolved anime/special identities stay held. Missing items in a Simkl
snapshot never authorize automatic absence reconciliation. Paid rewatches and
list-destructive unwatches remain unsupported. Adding a tracker after setup does not
send older backlog automatically; use its explicit compare/full-sync controls.

### Initial watch-state sync when adding a server

Use the shortcuts in Sync tools to check a recent play in Sync Activity, open
Initial sync, or **Send watched to servers**. Open the separate Advanced merge or overwrite section only when you need those modes.

After connecting a new Emby, Jellyfin, or Plex server, the connect dialog asks which libraries
to monitor (Silo asks before Connect). Outside setup, a **Send watched to servers** box for the new
server then appears on the Media servers page, with **Check server** and **Not now**. Signing back
into an existing connection does not repeat the offer. **Sync Tools → Send watched to servers** does the
same at any time.

**Sync tools → Advanced merge or overwrite** offers the broader modes:

- **Skip initial backfill (Ongoing sync only)**: keeps existing histories as-is on both sides and syncs new activity going forward.
- **Set Plekt as Source of Truth**: warns that Plekt's current watched states, unwatched markers, and resume positions will overwrite conflicting states on the connected server, and requires confirmation before running.
- **Combine Watched States**: warns that missing watched items from the connected server will be added to Plekt while Plekt's watched items and resume positions are pushed out (without unmarking watches on either side), and requires confirmation before running.
- **Set \<Server> as Source of Truth**: warns that a pre-run Plekt recovery backup is created first, then items not watched on the connected server are marked unwatched in Plekt while items watched on the server are marked watched in Plekt, and requires confirmation before running.

While an initial watch-state sync is running, its live progress and **Cancel operation** control also appear at the top of **Settings → Media servers**, and **Sync Activity** links directly there.

### How titles are matched between servers

Force Sync, initial sync and **Import Watched Status** match titles by their IMDb, TMDB and TVDB ids, and by name only
where ids cannot decide it. Accuracy comes first:

- Two films or shows with the same name and different ids are two titles. Watches never pass between them.
- An entry that could be either of them (usually one with no ids) is left alone: nothing is sent, imported or removed
  for it. Until its match is corrected, the titles it could be are also not marked unwatched on the strength of the side
  that holds it.
- Initial sync writes a **Held** line to its activity log for every title left out this way, naming the server and the
  title it was confused with. The dialog then says how many were held and to check the log. **Send watched to
  servers** does the same for every title it holds, including one with no ids at all.
- A watched Emby or Jellyfin episode of a show that has no IMDb, TMDB or TVDB id on the server is left out. The
  rest of the sync carries on; initial sync writes a **Held** line naming the episode and the server, and counts it.
  Plekt keeps its own watch of that episode. If the server cannot answer the id lookup, the scan still stops.
- Where one server lists two titles that differ only in punctuation (for example "けいおん!" and "けいおん!!") without
  ids to join them, Plekt keeps them apart.
- A title a server already holds as watched is not marked again because its punctuation differs from Plekt's. Marking
  unwatched still needs the exact stored title.
- A title whose history says watched and unwatched for the same moment is left as it is until you mark it again.
- Before a Force Sync run sends anything, it reads the servers' watched items again. If Plekt or a server now says
  something that changes which title an item is, that change is not sent. Create a fresh preview.

To bring an item back into syncing, correct its match on the server (or **Fix Match** in Plekt) and run the sync again.

### Silo watch sync

Full Sync and **Send watched to servers** read a Silo library at up to about 13 requests a second, so
large libraries take longer than on other servers. Every film needs its own request. Episodes come
from Silo's season list when its watched and unwatched totals match the listed episodes exactly;
otherwise each episode without a watched flag is read on its own.

When one file holds several episodes, such as S01E01-E02, Silo lists it as one row. Full Sync and
Force Sync read every episode in that row with its own watched state. If a season's or show's watched
count still does not match its episodes, Full Sync leaves Silo out of the run and names the show and
season. Ongoing sync from Silo's season lists reads only the row's first episode, because Silo marks
the whole row when any app marks that episode.

Full Sync allows 30 seconds per Silo item detail and retries a transient failure once
before retrying the library. A persistent detail error identifies the library and item.
The scan matches timestamped in-progress positions to the same profile, library and item.
Missing progress does not clear a resume. A position found during a scan alone cannot
reverse a watched mark.

Open **Settings → Media servers → + Add Media Server → Silo**, enter the Silo server's base URL (for
example `http://192.168.1.50:8090`) and an API key, and click **Test & Load Libraries**. Choose a
profile if asked, tick the movie and TV libraries to sync, and click **Connect Silo**. Each connection
is bound to one Silo server and profile. The setup guide in the dialog shows the steps for an
administrator or for a regular Plekt user.

| Key | Who makes it | What it does |
| --- | --- | --- |
| **Full access** for the person's own Silo account (recommended) | A Silo admin, under **Admin → Sign-in & Security → API Keys → Create Key** | Reads state and lets Plekt create and map the webhook by itself. On a Silo admin's account it also includes monitoring |
| Own key with `catalog:read`, `watch:read` and `watch:write` | The Silo user, under **Settings → API Keys**, after a Silo admin turns on **Let users create API keys** under **Admin → Sign-in & Security → Sign-in** | Reads state. The webhook must be added by hand, as below |

Silo changes reach Plekt within a few seconds with a limited key. Silo does not open its live feed to
Full access keys, so with those Plekt checks for changes about once a minute.

A regular Plekt user can connect their own Silo account this way. Their finished plays wait in
**Manual Watch review**, because only the administrator's monitoring key can prove a play. If the
Plekt administrator runs the Silo server, linking the user under **Settings → Users** is better:
their plays are then recorded as they happen. A profile linked to one Plekt user can't be added by another.

About every 15 minutes Plekt also compares the selected libraries with Silo. Titles that were already
watched in Silo before you connected are left out of history and **Manual Watch review**, whichever Sync Rules
option is chosen for app-marked watched flags. A title marked watched after you connected follows that option
(review by default), also when Plekt was not running at the time. To add past plays with their original dates,
use **Import Watch History**.

Finalized playback recovery requires the read-only `admin:monitor:read`
permission. Plekt uses the main API key when it has that permission. Otherwise,
enter a separate monitoring key. Silo grants this permission at server level;
Plekt filters events to the connected account, profile, and selected libraries.
On Silo `b21744ba`, a regular profile API key also cannot list household
sessions for Now Playing. Use a direct or inherited monitoring key for those
connections.
Use **Reconnect / Update keys** after rotating or revoking a key. **Import Watch
History** creates a preview from the connected profile's export. Completed
playback, clean manual marks, and mirrored imports without a conflict import by
default. Provider ID mismatches and possible rewatches stay in the held list until
you Import held or Leave out; that list does not stop ready watches. Confirming
imports ready watches, plus any held rows you marked Import held. The preview
flags overlaps and collapses indistinguishable same-second duplicate rows. The
export is read on request; it is not the recurring sync feed.

Plekt sends changes to Silo through a Silo webhook. A Full access key sets it up when you connect. If
the account's main Silo profile has a PIN, automatic setup is refused: remove the PIN while you
connect, or add the webhook by hand. To add it by hand:

1. In Silo, open **Settings → Webhook Sync**, set **Provider** to **Jellyfin**, enter **Plekt** as the
   **Connection name**, choose the profile and click **Create connection**.
2. Copy its **Webhook URL** into **Silo webhook URL** in the Add dialog, or into **Outbound writeback →
   Configure** on the Silo card. Leave **External User ID** as it is. Plekt always sends to the
   connected server's address, even if Silo shows the webhook with another one.
3. Back in Silo, open the same webhook, choose the profile next to the Plekt user under **Profile
   mapping** and click **Save mappings**. Until then, Silo ignores what Plekt sends.

Plekt encrypts the URL at rest and masks it in Settings. Force Sync and Initial Outward Sync use writeback only
when it is configured, the selected library contains the item, and the
connection role permits receiving that state.

The timestamped webhook can preserve source watch dates and distinct rewatches.
If Silo skips the webhook and Plekt uses the native watched fallback, Silo records
the current time. Confirming the watched flag alone does not verify the watch date.
Two plays of the same title sent in the exact same second collapse into one Silo
history row. Plekt reads back the bound profile before retrying an uncertain
delivery. Before sending, Plekt also skips stale writes when scoped readback
shows a newer timestamped change. If you unwatch a title in Silo while Plekt
is sending an older watch, Silo keeps the unwatch and Plekt records an expected
skip instead of marking it watched again. Plekt detects this when the item was
watched before the send, or from Silo's webhook log, which only the account's
primary profile can read (live-verified on `b21744ba`, 18 December 2026). See
[Silo in the provider support matrix](support-matrix.md#silo) for the tested
capabilities.

### Sync Rules: app-marked watched flags

The **When you manually mark an item as watched in Plex / Emby / Jellyfin** setting controls scheduled Plex, Emby, and
Jellyfin library snapshots that report a watched flag without threshold-reaching playback
evidence. The default is **Require review**. **Mark as watched on release day** uses
the item's release date; **Mark as watched at the same time as other episodes** uses the
nearest watched episode in the same season with the same runtime-plus-one-minute spacing
as the media-page watch-date picker. A real provider playback timestamp is always kept.
Whatever the policy, a date that is the title's release day, January 1 of its release year, earlier
than its release or a placeholder is never written: the item goes to **Manual Watch review**
instead (decision 74).

**Require review** leaves the item out of canonical watch history until an administrator
chooses a policy on the **Manual Watch review** page. The page is linked in the sidebar
above **Sync - Idle**, shows the provider evidence, and offers when-detected, now, release-day,
episode-timing, or dismiss actions. **When detected** is preselected and shows the date and time
Plekt first saw the flag. That time stays the same when the app reports the item again; an item
that was already decided and comes back gets a new one. Leaving an item untouched defers it; repeated scans do not
create duplicate review rows or re-announce a flag that is already resolved by Plekt's
canonical watched state.

In Manual Watch review, select individual rows or all visible results to apply a
supported decision in bulk. Any rows that cannot be processed remain pending. When
pending items came from a media server whose monitored libraries no longer match
(server identity changed, connection replaced or inactive, or no libraries selected),
the page shows a warning that Confirm and ordinary Dismiss need the source libraries to
be re-selected in **Settings → Media Servers**. If that server is permanently unavailable,
use **Remove review** to clear the blocked item from the review queue without changing
canonical watch history or contacting any media server. Select several blocked items to
remove them together. Confirm and ordinary Dismiss stay pending until the source can be
validated, so they cannot make an unverified watch-state change.

### Media servers: monitored libraries

In **Settings → Media servers**, expand a connected Plex, Emby, or Jellyfin server and open
**Libraries** to see the monitored-library checklist (`/api/library-monitoring/:connectionId`).
It shows the monitored count or paused status and the **Refresh libraries** / **Save libraries**
buttons (the setup wizard adds **Select all**). A linked user's "Using your administrator's library choice" note is shown there too.
Select the libraries Plekt should monitor, then choose **Save libraries** or the card's main **Save**. The setup wizard's Media servers step
shows the checklist directly.

- **Opt-in by default (fresh installs and upgrades):** Plekt starts with no libraries selected
  and shows a persistent app-wide banner linking to **Settings → Media servers** until every
  connected media server has at least one selected library. The setup wizard hides the banner
  and shows the same checklist on its **Media servers** step instead. Existing watch history is retained
  untouched, and selecting a library starts monitoring going forward without automatic backfill.
- **Users added from your server:** a user linked to a person on the administrator's Plex, Emby,
  or Jellyfin server who has not saved a library choice of their own uses the administrator's
  choice for that server. The card shows "Using your administrator's library choice" and no
  banner appears while the administrator has libraries selected. Saving a choice (even an empty
  one) makes it the user's own from then on; it is checked against the user's own saved revision.
- **New, renamed, and replaced libraries:** Newly created libraries remain unchecked until you
  select them. Renaming a library preserves selection because Plekt stores native server and
  library IDs rather than names. Replacing a server or recreating a library with a new ID
  requires refreshing the library list and saving a new selection. If discovery fails, Plekt
  keeps the saved selection rather than erasing choices or falling back to all libraries, and the
  panel says why: the server could not be reached, or it refused the saved sign-in.
- **Fail-closed verification:** Events and items from unselected libraries, or whose library
  membership is unknown, ambiguous across selected and unselected roots, or denied by server
  permissions, are skipped with bounded diagnostics and produce no new history, reviews, live
  sessions, or outbound writes. When a watch or unwatch reaches Plex, Emby or Jellyfin and the
  only copy there sits in an unselected library, Sync Activity names it: "No matching episode was
  found in monitored libraries; it is only in Plex library 7, which is not monitored".
- **Reviews, queued work, and non-library sources:** Pre-existing pending Manual Watch review
  rows without stored library provenance are checked against the server API before approval or
  dismiss; rows from unselected or unresolved libraries stay pending (`409`). The Manual Watch
  review page surfaces those blocking library-monitoring conditions up front. Queued retries
  recheck library membership and selection revision before dispatch. Manual watches in Plekt,
  tracker imports, restores, watchlists, and playlists are unaffected by media-server library
  selection, while outbound writes to Plex, Emby, and Jellyfin still target only selected
  libraries.

Plex Personal Media watches with only a local identifier are kept in Plekt history
without catalogue matching or outbound watch sync. They are recorded once per item, and a watch
you remove stays removed: later Plex plays of that item are not re-added automatically.
When Plekt itself marks such an item watched in Plex, Plex reports that mark back; Plekt does not
record it as a second watch.

### Per-server setting: historical watched items and Plex

The **Sync historical watched items to Plex** setting lives inside each Plex server's card editor
under **Settings → Media servers** (it was moved out of the global sync settings so multi-server
Plex setups can control it per server). It controls whether an import, a restore, a backdated
manual mark, or a library-wide push projects an already-known watch onto that Plex server. It
is **on by default** and is the recommended setting.

The setting exists because the providers are not equivalent. Plekt and Trakt keep the
canonical play date and rewatch history, Emby receives the original date through its
`DatePlayed` parameter, and Jellyfin through `datePlayed`. Plex's server API has no
supported way to set a historical play date, so a scrobble is always recorded using the
Plex server's own clock: the watched state is correct, but the activity date reads as
today. Plekt says so rather than implying the original date survived.

Turning the setting off means historical items may remain unwatched in Plex; Plex badges,
counts, and homepage sections may not match Plekt; a new Plex server will not receive
older watched history; imported or restored watches will be missing from Plex activity;
and you may need to mark those items in Plex yourself later. Existing Plex watch history
is never removed or changed. Day-to-day watching is not affected - a new watch still
reaches Plex normally - and Emby, Jellyfin, and Trakt keep receiving historical watches
with their original dates either way.

The setting is scoped to Plex and to *historical* watched projections, and within that it
is absolute: with it off, no watch Plekt already holds reaches Plex by any route. That
includes Full Sync Watchstates, a per-item Force Sync, Trakt and Tautulli imports, restores,
backdated manual marks, availability repair, and the reconcile that follows a webhook for an
item Plekt already had watched.

What still reaches Plex with the setting off:

- a live play, synced normally;
- a **Now** manual mark, which is a watch the user is creating rather than replaying;
- any **unwatch**, which is a state change rather than a backfill;
- the Plex adaptive poller restoring a watch Plex itself dropped moments after threshold
  playback - that watch just happened, so it is live rather than historical.

Turning the setting back on is how you ask for your history to be pushed to Plex; there is
deliberately no per-operation override that bypasses it.

When a target is skipped this way, Plekt reports it as *skipped by policy* rather than
as a failure, in the item's dispatch telemetry, in Sync Activity, and in the per-provider
summary an import or bulk mark-watched returns. A policy skip is never retried. Plekt
also checks Plex's current state before a mark-watched write and reports *already
matching* instead of sending a redundant scrobble that would only move the activity date.

The same control and copy appear during guided first-run setup alongside the import
options, because it changes what an import will do.

Full Sync Watchstates replays Plekt's canonical watched and resume rows in two phases. It takes a fixed snapshot for each phase, temporarily suppresses inbound media-server callbacks and scheduled catch-up work, and shows rows processed, throughput, and an estimated remaining time. The shared sync-operation lock prevents it from overlapping Force Sync or a backup restore. The Stop Restore control cancels future batches; already completed batches remain applied. Reset Restore Lock is an administrator-confirmed recovery action for a run abandoned by a browser or server restart; it stops any in-flight restore before allowing another run to start.

### Where Legacy Force Sync went

The library-wide **Legacy Force Sync** box was removed ([decision 79](decisions.md)). Its jobs moved:

| Old job | Use now |
| --- | --- |
| Bring in watches Plekt lacks, or send missing watches to servers | **Full Sync** |
| Send resume positions or unwatches to one server | **Advanced merge or overwrite** (turn on **Show advanced settings**), with Plekt as the source |
| Push watches to Trakt | **Compare with Plekt** on the Trakt card in Connections, then **Only send to Trakt**. It previews and backs up first, adds one play per missing item and overwrites nothing |
| Overwrite every server at once | No longer offered. One wrong Plekt record could have overwritten every server |

**Force Sync** on a movie or show page stays. It offers **Set Plekt as Source of Truth** and
**Import Watched Status** for that title, plus a separate **Push Personal Rating** row whose
request does not enter the watched-state Force Sync worker or lock. See
[media-detail.md](media-detail.md).

## Multi-view aggregation

A parent group's page can pull content from more than one underlying panel or backup
tab. Each group definition in `settings-shell.js` carries a `views` array (or, for
single-panel groups, a flat `panel`/`subPanels`/`backupTab` that `sectionRoute()`
wraps into a one-item `views` array automatically):

| Group | Views |
| --- | --- |
| General | `general` panel's Account, System Integrity (`tools-diagnostics`), Privacy (`install-check`), and Image Cache (`cache`) rows |
| Media servers | `apps` panel's unified `media-servers-unified` view (each server's Plugin & webhook section lives inside its card) |
| Connections | `tools` panel's Trakt (`tools-migration`), Plekt Companion (`companion`), One-time imports (`tools-one-time-imports`, containing Tautulli and Netflix), Seerr, and Tautulli live (`tautulli-live`, admin only) rows |

`applySettingsRoute()` iterates every view in the route and reveals each one's panel and
sub-panel rows; for the shared `backups` panel it also accumulates every requested
`backupTab` into a set before hiding any backup panel not in that set, which is what lets
the Backup and Restore groups reuse the same physical panel element while each only ever
reveals its own tab (`settings` or `restore`). Post-route data loaders in `app.js`
(media-server cards, sync jobs/history, watch backups, cache stats, logs, changelog)
check membership across the whole `route.views` list, not just the route's primary
panel, so a loader for a panel that only appears as a secondary view (e.g. the `cache`
panel inside Advanced) still runs.

## Section-scoped scrolling

Clicking a child section calls `scrollToSettingsSection(sectionId)`
(`settings-shell.js`), which resolves the section to a DOM element and calls
`scrollIntoView({ behavior: "smooth", block: "start" })` on it:

- If the section's first sub-panel is wrapped in a `<details class="settings-disclosure">`
  accordion (Check my library / Library Rebuilds inside the Tools panel), the *disclosure
  wrapper* is the scroll target, not the bare row - otherwise the scroll would land past
  the section's own heading (the heading lives in the synthetic `<summary>`, not the row).
- Otherwise it falls back to the `[data-sub-panel]` row, the backup-tab-qualified panel,
  or the plain panel element, in that order.

`.settings-pane`, `.settings-row`, and `.settings-disclosure` all carry
`scroll-margin-top: calc(var(--right-topbar-height) + var(--space-3))` so the sticky
`.page-topbar` (which sits at `position: sticky; top: 0` inside the scrolling
`.page-shell` container) never covers the section that was just scrolled to.

Navigating to a genuinely different settings path (not just a same-page hash jump)
resets `.page-shell`'s scroll position to the top - this targets the actual scrolling
viewport (`.page-shell`, `overflow-y: auto`), not `window`/`body`, since the app shell
itself never scrolls.

## Card and modal workflows

**Media servers** has a **+ Add Media Server** picker button and a list of expandable server
rows. Expanding a row opens its connection summary, settings, and monitored libraries
(`/api/library-monitoring/:connectionId`) inline. Editable connections offer **Re-authenticate**,
**Test Connection** (plus **Test Plex Notifications** for Plex), and **Disconnect**. Read-only
**Admin-linked** connections offer **Libraries**. The main Plex server also lists the account's
other servers under **Shared Libraries**, with their libraries and settings per connected share.
Selecting **+ Add Media Server** opens the platform picker (Plex until a Plex account is
connected, Emby, Jellyfin) and sign-in/manual setup dialog.

### Connection checks

Manual Plex, Emby and Jellyfin details, Seerr, Tautulli, TMDB, OMDb and YouTube are checked before
they are saved. The check asks for the product first, then uses the key with a request that needs
it; Emby and Jellyfin also need the user ID. When it fails, nothing is saved, the reason is shown,
and **Save anyway** saves the details as they are. Those details show **Not working** instead of
**Configured** or **Connected** until a check of them passes. A manual server that is not working
cannot be a target for a first sync. **Save anyway** skips only the live check: address, required
field and permission rules still apply. **Test** never saves.

The page sends `connectionCheck: "required"` or `"save_anyway"` with `POST /api/config`. A failed
required check answers 200 with `ok: false`, `saved: false` and `check: { section, code, error }`.
Without that field a save is not checked. `POST /api/test-connection` takes the same services (the
metadata keys for administrators only) and answers 200 with `ok: false` and a `code` on failure,
because the message of every 5xx answer is hidden. Messages never repeat text from the other server.

The Seerr check also reads whether Seerr takes 4K requests, from its public settings. The 4K buttons
follow that. `GET /api/seerr/status` returns only the result, those two 4K values and which kind of
connection the open account uses.

### Sharing the administrator's Seerr

Other Plekt users can request through the administrator's Seerr, each as their own Seerr account. The install
administrator sets this up in **Settings → Users → Seerr account** (`/api/users/seerr`):

| State | Meaning |
| --- | --- |
| Not matched | The user cannot request. Their pages say to ask the administrator |
| Suggested | One Seerr account has the same Plex, Emby or Jellyfin account on the same media server. Not used until confirmed |
| Confirmed | The user requests as this Seerr account |
| Broken | The Seerr account was deleted, or its number now belongs to somebody else. Choose again |

- A match is one to one. The first Seerr account, which owns the key, cannot be chosen.
- Names and email addresses are never used to suggest a match. A user's own Emby or Jellyfin sign-in counts only
  at an address the administrator uses for that server too.
- Renaming a user keeps the match. Removing a user deletes it, together with the Seerr key they saved themselves,
  even when their folder is kept.
- Changing the Seerr address stops all matches until each is confirmed again. A new API key does not.
- What a user can do is set on Seerr, on the matched account: request limits, 4K, and whether they can choose the
  server, quality profile, root folder and tags (**Advanced Requests**). Plekt checks that permission itself before
  each request, because Overseerr takes those choices from any account.
- A user's own saved Seerr is used instead of the shared one. Users can still add one in setup.
- Users given **Make admin** cannot see or change matches. With the administrator's account open, they see in
  **Settings → Seerr** whether it is set up and working, but not its address, and cannot change or test it.

**Next-season offers.** **Settings → General → Requests → Offer the next season of a finished show** turns the offers on
the show page and the Requests page on or off for the open account (`requests.nextSeasons`, on by default). The card shows
only when the account can request on a Seerr. An account with only Silo gets no offers. An account with only servers that others share with it
gets offers once **Include in Seerr "Available" checks** is on for such a server, in **Settings → Media servers**. See [`media-detail.md`](media-detail.md) for when a season is offered.

**A reverse proxy in front of Seerr has to forward the `X-API-User` header.** Plekt uses it to say who a
request is from. If it is missing, Plekt sends nothing and says so in Settings → Users. If it goes missing only
on the request itself, Seerr files that request under the administrator. Plekt then says so and sends nothing more for matched
users until the administrator tests the connection in **Settings → Seerr**. When a request gets no usable
answer, Plekt looks up on Seerr who it was filed under. Until that is known, for up to a minute, no other matched user can request.
The same goes for reporting an issue, and for approving, declining and retrying on the Requests page. A missing header on a retry can go unnoticed:
Overseerr, Jellyseerr and older Seerr versions do not record who retried, and newer ones look the same when the administrator had approved the request before.

Results are kept in the `connectionChecks` settings row under a fingerprint of the details, so
changed details never show an old result. Details with no result, such as those saved before checks
existed, show and work as before.

### Servers entered by hand

A server saved with manual details has the same settings as a server from an account, and they apply in the
same way: sync role, Fast Local-Network Sync, historical sync, Mirror and **Include in Seerr "Available"
checks**. Up to v2.8.0 some of these were saved but had no effect. They apply after the update, so the sync
role of such a server can change to what its settings already showed.

### Disconnecting

**Disconnect** removes only that server. A server saved with manual details is
`DELETE /api/media-connections/legacy:<provider>`: its saved address and key are cleared, and accounts
of the same type stay connected. A server set by environment variables cannot be disconnected in Plekt
(409 `SET_BY_ENVIRONMENT`). A request that removes nothing is an error.

**Sync Rules and Up Next are the exception**. Sync Rules (route and anchor `sync-tuning`) holds the
watched-flag policy and five numeric fields (watched threshold, minimum resume position,
active-session TTL, outbound request timeout, watch audit retention). The **Up Next** box in
What Syncs (`#up-next-settings`) holds **Sync Up Next to media apps**, **Up Next order**,
**Part watched first** and **Custom order for new cards**. The last one shows only when the order is
Custom, and its saved value is kept while hidden. Each is a plain inline form with its own Save
button (**Save Sync Rules** and **Save Up Next**), not a card and edit modal. Saving one form keeps
unsaved edits in the other. The redundant global toggles for **Fast Local-Network Sync**,
**Sync historical watched items to Plex**, and per-platform Continue Watching / Next Up
mirroring are not in these forms. They live inside each server's editor on
**Settings → Media servers**.

Webhook and plugin setup is per server. Open an Emby or Jellyfin row on **Media servers** and
expand **Plugin & webhook** (`public/modules/server-plugin-webhook.js`). For that server only it
shows:

- **Plekt plugin**: the installed plugin version or connection state (the same label as the row
  header), an update notice with **View release** and **Plugin Update Guide** links when that
  server's plugin is behind, and **Recheck**, which asks only that server
  (`POST /api/plugin-updates/recheck` with `{ provider, connectionId }`) and shows the result in
  that card. The row header label updates afterwards.
- **Webhook URL** with the secret already in it. When two or more servers share a platform the
  URL adds a `server=<connectionId>` parameter.
- **Webhook secret** with **Show**, **Copy**, and **Rotate secret**. One secret is shared by all
  your servers, so rotating it from any card refreshes the URL and secret in every card.
- **Setup guide**: a "Set up one, not both" warning above two either/or boxes, **Plugin (Recommended)**
  and **Webhook**; the confirmed one shows a Configured pill. Each has the delivery **Test** and
  the "Plugin configured" / "Webhook configured" confirmation. With two or more servers of a
  platform the confirmation is saved per server (keyed by `connectionId`, as in the setup
  wizard); with one it is saved per platform.

The Plex row instead opens with an always-visible one-line **Notifications** box: Plex needs no webhook setup, and it warns to
turn off Plex's **Refresh library metadata periodically** task. Admin-linked rows show neither.

Backup and Restore each render their Local and Remote children as their own top-level
boxed card (`#backup-local`/`#backup-remote` and `#restore-local`/`#restore-remote` in
`index.html`), not stacked inside one shared "Backup"/"Restore" wrapper card - this is
what makes each one a real card-level `subSections` grandchild target rather than just a
plain anchor inside a bigger box. `#restore-local`/`#restore-remote` are additionally
borrowed by the guided-setup wizard's "Restore from backup" step (`onboarding.js`);
`applySettingsRoute()` re-parents them back under `#restoreSectionsHome` whenever the
Restore page is opened directly, so they must stay direct children of that container -
never wrap them in an intermediate element.

In Settings → Backup → Remote, **Add remote destination** opens the provider picker.
Each destination then has an accordion with connection fields, setup instructions,
and separate controls for watch-history and encrypted full backups. Remote backup
help sits beside the Remote card. Settings → Restore groups remote backups by enabled
destination and provides a Refresh button for each backup type.

Dialogs are singletons, close on Escape/backdrop/close button, keep their header and
footer visible while the body scrolls, and collapse to stacked fields on mobile.

## Frontend ownership

| File | Role |
| --- | --- |
| `public/modules/settings-shell.js` | Hierarchical section/group registry, multi-view aggregation, legacy aliases, landing list, sidebar, mobile selector, panel visibility, section-scoped scrolling, and tools disclosures |
| `public/modules/settings-ui.js` | Shared edit modal, picker modal, service-card grid, and the `renderFieldRow`/`collectFieldValues` primitives reused by both modal and inline forms |
| `public/modules/settings-servers.js` | Expandable Media servers rows with inline editors, `+ Add Media Server` picker, and multi-server Plex OAuth picker |
| `public/modules/plex-shares.js` | Plex shares in the main server's connection summary and Shared Libraries section |
| `public/modules/server-disambiguation.js` | Multi-server normalization, ownership tags, and platform/server-name label disambiguation |
| `public/modules/settings-services.js` | Metadata provider definitions, config saves, connection tests, cards/dialogs, and the inline Sync Rules and Up Next forms |
| `public/modules/settings-advanced.js` | **Show advanced settings**: the list of advanced items, hiding, links, and the changed note |
| `public/modules/settings-anchors.js` | Old Settings anchor aliases for merged or renamed boxes |
| `public/modules/rating-sync-settings.js` | Personal Rating Sync on/off control, per-server/tracker rows, Sync now, and status polling |
| `public/modules/watchlist-sync-settings.js` | Plex Watchlist Sync on/off control, Plex connection summary, Sync now, and status polling |
| `public/modules/settings.js` | Shared connection-label formatting |
| `public/modules/tools.js` | Trakt import and compatibility exports for backup and maintenance behavior |
| `public/modules/tools-backups.js` | Backup schedules, backup and restore actions, and appearance behavior |
| `public/modules/backup-destinations.js` | Remote destination forms, setup guides, Dropbox sign-in, and grouped remote restore lists |
| `public/modules/tools-maintenance.js` | Diagnostics, cross-platform match reporting, repairs, backfills, and cache behavior |
| `public/modules/tools-poster-fix.js` | Fix missing posters: recent history, then imported Trakt watches, with a result for each part |
| `public/modules/tools-wipe-data.js` | Wipe data: one box with tick boxes for watch history, watchlist, and sync history and logs, plus Wipe All / Fresh Start, each behind two confirm dialogs |
| `public/modules/help-content.js` | Credential, webhook, migration, and account setup guides |
| `public/modules/server-plugin-webhook.js` | Each server row's Plugin & webhook (Emby/Jellyfin) or Notifications (Plex) section |
| `public/modules/logs.js` / `public/modules/sync.js` | Logs and sync rendering/loaders |
| `public/app.js` | SPA routing, per-view data-loader gating across `route.views`, element binding, and module callback injection |

## Route compatibility

Old bookmarks are normalized with `history.replaceState`:

| Previous route | Canonical route |
| --- | --- |
| `/settings/account/login` | `/settings/account` (UI: `/settings/general#account`) |
| `/settings/apps`, `/settings/plex`, `/settings/emby`, `/settings/jellyfin`, `/settings/connections/:provider` (plex/emby/jellyfin), and `#plex`/`#emby`/`#jellyfin` hashes on `/settings` or `/settings/media-servers` | `/settings/media-servers` |
| `/settings/api-keys`, `/settings/metadata/:provider` | `/settings/metadata` |
| `/settings/webhooks`, `/settings/connections/webhooks`, `/settings/setup-guides`, `/settings/webhook-guides` | `/settings/media-servers#setup-guides` (opens the first Emby/Jellyfin row's Plugin & webhook section, or just the page when there is none) |
| `/settings/webhook-secret`, `/settings/webhooks#webhook-secret` | `/settings/media-servers#webhook-secret` (scrolls to the first Emby/Jellyfin row's webhook secret) |
| `/settings/connections/seerr` | `/settings/seerr` (UI: `/settings/connections#seerr`) |
| `/settings/connections#tautulli` | `/settings/connections#one-time-imports` |
| `/settings/tautulli` | `/settings/connections` |
| `/settings/data`, `/settings/data/backups`, `/settings/backups`, `/settings/backup-settings` | `/settings/backup` (UI: `/settings/backup#backup-local`) |
| `/settings/data/restore` | `/settings/restore` (UI: `/settings/restore#restore-local`) |
| `/settings/backup-restore`, `/settings/backup-restore-group` | `/settings/backup` |
| `/settings/data/import`, `/settings/import` | `/settings/trakt` (UI: `/settings/connections#trakt`) |
| `/settings/system`, `/settings/system/health`, `/settings/health` | `/settings/system-integrity` (UI: `/settings/general#system-integrity`) |
| `/settings/system/advanced` | `/settings/database-repairs` (UI: `/settings/tools#database-repairs`) |
| `/sync` | `/settings/sync` |
| `/settings/sync/issues`, `/settings/sync-issues`, `/settings/system/sync` | `/sync-activity` |
| `/settings/sync/history` | `/settings/sync-history` (UI: `/settings/sync#sync-history`) |
| `/settings/sync/tuning` | `/settings/sync-tuning` (UI: `/settings/sync#sync-tuning`) |
| `/logs`, `/settings/system/logs` | `/settings/logs` |
| `/settings/cache`, `/settings/system/storage` | `/settings/storage` |
| `/settings/about`, `/settings/system/about` | `/about` |

The forced-password-change state always resolves to the Account section (`/settings/account`; the normal sidebar path is `/settings/general#account`).

Old anchors for merged or renamed boxes still open the right item (`public/modules/settings-anchors.js`):

| Old anchor | Opens |
| --- | --- |
| `#repair-history-rows`, `#backfill-trakt-imports` | Fix missing posters |
| `#wipe-watch-history`, `#wipe-personal-watchlist`, `#wipe-sync-logs` | Their tick boxes in the Wipe data box |
| `#wipe-everything-tracked` | The Wipe data box |
| `#force-sync`, `#sync-tools-push`, `#sync-tools-pull` | The Sync Tools section |
| `#sync-field-watched_threshold` and similar older field names | The matching field in Sync Rules |

## Show advanced settings

One **Show advanced settings** switch (`public/modules/settings-advanced.js`) sits in the top bar of every
Settings page that has advanced items. At 760px and below it is in the top bar's options menu. It is off by default and remembered in this browser
(`plekt_show_advanced_settings`). It changes what is shown, never how Plekt behaves.

| Page | Advanced items |
| --- | --- |
| Sync | Advanced merge or overwrite, Minimum Resume Position, Active Session TTL, Outbound Request Timeout, Watch Audit Retention, Sync History |
| Tools | Rematch All TV Shows, Fix missing posters |

- Hidden items also leave the sidebar and the help cards. A section with nothing left in it is hidden whole.
- A direct link to an advanced item shows and opens it without changing the saved choice.
- Hidden fields stay in the page, so saving Sync Rules keeps their values.
- When a hidden Sync Rules value differs from its default, a line at the top of the page says "1 advanced setting changed"
  (or the count) with a **Show** button. A value set by an environment variable is that install's default, so it is not counted.
- An operation that is running stays visible with its Cancel button.
- Viewers who are not administrators have no switch, and their section list is unchanged.

To make another item advanced, add it to `ADVANCED_ITEMS`. Mark its help text with `data-advanced-help`.

## Anonymous daily check (opt-in)

Settings → General → Privacy (its own entry in the General menu, section `privacy`) holds one switch, "Send an anonymous daily check". It is off
until the user chooses. An install that has not answered gets a one-time card (Turn it on /
Keep it off) the first time an admin opens the app; closing the page without choosing asks
again, and either answer is final until changed here.

When on, the scheduler sends at most one `POST <collector>/v1/active` per UTC day:

```json
{"first":false,"week":true,"month":false,"v":"2.2.3","channel":"main","arch":"amd64"}
```

- `first`, `week` and `month` come from the UTC date of the last accepted check, kept in the
  `settings` row `install_check`. The collector can count new, weekly-active and
  monthly-active installs without telling installs apart.
- `v` is the app version, `channel` is `main`, `alpha` or `develop`, and `arch` is `amd64`,
  `arm64` or `other`.
- There is no install ID, token, account, server address, hostname, library, provider name
  or watch data. The collector still sees the connection's source IP, as any server does.
- Main, alpha and develop builds all send (local `npm start` is a develop build, so a local
  checkout with the switch on sends too; set `PLEKT_INSTALL_CHECK_URL=off` to stop that). The
  public demo, an unanswered install, and an install with the switch off send nothing.
- The collector defaults to `https://active.plekt.net` (a Cloudflare Worker, source in
  `workers/install-check/`). `PLEKT_INSTALL_CHECK_URL` points it at another base address
  (`v1/active` is appended), or set to `off` it sends nothing from that server and Settings
  says so.
- A failed send is silent, waits an hour and keeps the flags as they were. It never affects
  sync.
- Settings shows the exact payload that would be sent now.
- While guided setup is unfinished, the one-time question waits.

Code: `server/src/utils/installCheck.js`, `server/src/routes/installCheck.js`
(`GET`/`POST /api/install-check`, admin only), the "Install check" scheduler step, and
`public/modules/install-check.js`.

## Configuration and secrets

Service dialogs post one section at a time to `POST /api/config`. The server merges the
incoming section over stored configuration. Browser-safe responses expose only a
`configured` boolean for secrets, so secret inputs are always blank. A configured field
shows a replacement placeholder; saving or testing with it blank keeps and uses the
stored credential. Seerr and destination secrets are omitted from payloads when blank.

URLs are restricted to HTTP/HTTPS, embedded credentials and cloud-metadata hosts are
rejected (the host is normalised first, so a trailing dot, an IPv4-mapped or NAT64 IPv6
form, and the AWS ECS, Alibaba, Oracle and Azure metadata addresses are blocked too;
loopback and LAN addresses stay allowed), and saved values take precedence over environment defaults. Connection tests
fall back to stored credentials when the modal secret field is blank.

The **Sync Rules** form (on the Sync page) exposes the watched-flag policy and five optional
numeric settings: watched threshold, minimum resume position, active-session TTL,
outbound request timeout, and watch audit retention (`tuning.auditRetentionDays` /
`AUDIT_RETENTION_DAYS`, where `0` retains diagnostic audit rows indefinitely without affecting
watch history). Blank fields inherit the matching environment variable or built-in default;
saved values take precedence. The defaults are 90%, 60 seconds, 5 minutes, 10 seconds, and
90 days respectively.

The **Up Next** box under **What Syncs** has its own **Save Up Next** button. It holds the global
**Sync Up Next to media apps** toggle, enabled by default, plus Up Next queue ordering. When enabled, Plekt keeps its Up Next queue in sync with
Plex and Emby's Continue Watching and Jellyfin's Next Up (respecting each server's **Mirror
Continue Watching / Next Up** toggle). Mirror aligns display order separately from episode
membership (Jellyfin is order only; Plex and Emby can also hide dismissed, dropped, or finished
items; Silo calculates its own Continue Watching rail). Turning the global toggle off leaves those app lists
unchanged while Plekt's local Up Next view remains available.

**Personal Rating Sync** is disabled by default and has a single on/off control, plus a
**Sync now** button in the bottom right of the panel that runs an immediate sync. It lists every
connected media server individually (using each server's disambiguated label and ownership tag,
with its own Two-way, Receive only, Send only, or Off rating-direction selector) alongside Trakt and Simkl. When
enabled, every active media server and tracker participates in two-way sync every five minutes.
Local rating changes are saved to Plekt first and delivered through a durable queue; provider
failures do not alter watched state, play history, resume positions, or lists. See
[personal-ratings.md](personal-ratings.md).

**Plex Watchlist Sync** is disabled by default and has a single on/off control, plus a
**Sync now** button that runs an immediate reconcile. Plekt is the canonical local
present-set and Plex uses its account Universal Watchlist. Enabling sync takes a safe union
on the first run, imports Plex-only additions, and sends each newer local change to Plex.
A Plex failure never deletes the local list. The same checkbox appears inside each Plex server
card's editor under **Settings → Media servers** and on the Plex row of guided setup, where it
is checked by default on a new install until you choose.

The panel explains anything it cannot deliver instead of only reporting that attention is
needed: a refused sign-in links to the Plex connection settings, and a rejected change
shows the error Plex returned and when the next attempt is due. A **Retry queued changes**
button reruns stuck work immediately. See [personal-watchlist.md](personal-watchlist.md).

**Fast Local-Network Sync** is configured per server inside each server card's editor on
**Settings → Media servers** (backed by the outbound pacing governor in
`server/src/utils/outboundGovernor.js`). A server is paced on its own address and port. Until its switch
is changed it follows the app-wide profile, from setup or `OUTBOUND_PACING_PROFILE`. An off switch only means
not fast, so an app-wide `gentle` stays. When several users have the same server, the main administrator's
choice applies, otherwise the slower one. Checking it raises the per-destination-server concurrency limit and
removes the delay between requests for Force Sync, Full Sync Watchstates, and other bulk sync
operations to that server, which finishes them much faster - but it is only safe when that
server is self-hosted on the same trusted local network as Plekt, since it removes most of the
throttling that protects a server reached over the public internet from being overwhelmed by a
large sync. **Sync historical watched items to Plex** (`PLEX_HISTORICAL_WATCHED_SYNC` as the
fallback default) likewise lives per Plex server inside each Plex card's editor.

## Maintenance disposition

- System Integrity Check runs the integrity, database, webhook, scheduler, media-server, and
  cross-platform library matching checks.
- Sync combines history, Get watched from servers, force (with cancel), and refresh. Current
  watched-state failures and unresolved cross-platform media matches are reviewed
  in the standalone `/sync-activity` page with its **Issues only** filter. The
  activity page uses the admin-guarded `GET /api/sync-match-report` data to show
  unidentified media alongside the matching actions. Identified media that is
  simply absent from a connected library remains an availability difference,
  not an issue.
- Storage & Cache displays and clears image cache categories and provides Storage Optimization
  (disk usage breakdown across databases, shared metadata, artwork, logs, and backups, plus actions
  to compact databases, optimize cached WebP artwork, and recompress legacy v1 encrypted backups).
- Tools retains deduplication, full watch-state sync, metadata refresh, TV rematching, and
  **Fix missing posters** with their confirmations and logs, split across Check my library
  and Library Rebuilds and Backfills. **Fix missing posters** (Library Rebuilds,
  `#fix-missing-posters`) runs two jobs in order with one button. The first checks the 300 most
  recent history rows and also fills in missing media types (`POST /api/admin-fix-history`). The
  second finds posters for imported Trakt watches (`POST /api/admin-backfill-trakt`). Each part
  reports its own result. If one fails, the other still runs and the page names the failed part.
- **Check my library** (`tools-library-check.js`, `/settings/tools#database-repairs`) runs seven scans one
  at a time with one button and lists only what they find. The scans change no watch or watch state
  (the film scan stores its own counts). Each result opens to a review list and its own confirmed fix;
  there is no "fix everything" button. After a fix or a row action the check runs again, and a line
  inside the same result, under its list, says what was done or why it failed. A failed scan does not stop the others: the summary names it
  and never says "No problems found". An Emby or Jellyfin server that cannot be read counts as not
  checked, unless no libraries are selected on it. Results Plekt cannot fix are listed "to look at".
  The old anchors (`#phantom-watch-audit`, `#remove-duplicate-watches`, `#episode-title-gap-fix`,
  `#playstate-aliases`, `#split-episode-repair`, `#identity-repair`, `#lost-watch-restore`) open that
  result and run only its scan. **Earlier repairs and dismissed items** is always shown, so a split-show repair can be undone
  (`GET /api/split-episode-audit?runs=1` needs no media server) and dismissed episodes and kept watches restored even
  when nothing is found.
  **Suspicious watches** (`tools-watch-repairs.js`) lists the rows its fix would delete
  (`removable_count` and `removable_rows` from `GET /api/phantom-watch-audit`) apart from less certain
  ones (`review_only`). Both hold only watches whose removal leaves the title watched, by the same
  rule Remove uses, so the bulk fix deletes only those too. Each row and the Remove question name the
  watch's kind: Added by hand, Duplicate of a synced watch, Marked watched, not played (a watched flag with
  no playback) or Synced from the named app. Every row has Keep and Remove. Removing one watch asks first and sends the
  corrected watched state to connected apps. **Remove all** takes every listed row, including ones added by
  hand and the ones to look at (`POST /api/phantom-watch-remove-all`): it counts again (a list that changed since it
  was shown is checked again first, here and for duplicate watches), names the count for
  each kind and whether any title becomes unwatched, and each row removes only its own watch. A row no longer
  listed or since kept is skipped. **Remove Suspicious Watches** counts again, asks first, deletes only the
  removable rows and changes Plekt only.
  **Duplicate watches** (`tools-duplicates.js`) removes together only repeats an app marked as watched
  with no playback. Every listed watch has its own **Keep this** and **Remove** buttons, and
  **Remove all** removes every listed watch for TV and films, possible rewatches included, after one
  question that counts them separately. A
  kept watch is not listed again until restored under **Earlier repairs and dismissed items**. Tracked
  rewatches, watches added by hand and real plays are left out; see [history-search.md](history-search.md).
  **Missing episode names** groups gaps by show and offers Fix Match. It scans the full watch history in one operation and backfills real names onto rows that only stored a coordinate ("8" /
  "Episode 08"), and reports verified **No title provided** rows separately. Exact audit
  counts cover the full library; temporary metadata failures remain retryable rather than
  being presented as verified title-less records. **Episodes not linked to a show** lists
  episode watch states the automatic repair could not tie to their show, with the reason for
  each. It includes unmatched title-keyed rows as well as episode-id aliases. Fix Match uses a history record to identify the show when one exists. **Belongs to this
  show** moves them into the show (the newest watch state wins); **Different show** leaves them
  alone and stops them being listed or repaired again until restored. These actions change only
  Plekt's watch state; nothing is sent to connected platforms. **Shows split into separate
  episodes** (`routes/splitEpisodeRepair.js`,
  `utils/splitEpisodeRepair.js`) finds watches an Emby or Jellyfin Force Sync stored under an
  episode's own ids. A row qualifies only when its ids exactly match a watched server episode's own
  ids (`episodeIds` in the scan, kept apart from the series ids it reports)
  at the same season and episode and that episode's series resolves; other rows are listed as
  skipped with a reason. The administrator ticks shows, Plekt re-checks them, takes a full
  backup (stopping if it fails), and rekeys watch history and resume positions only, never
  merging into an existing watch: an episode the show already has a watch for, under any key
  sharing a series id, is skipped for Fix Match. Nothing is dispatched; watches already sent elsewhere under
  the wrong ids are flagged for a manual check. Each run is listed with **Undo this repair**.
  **Watches removed by mistake** (`tools-lost-watches.js`, `routes/lostWatches.js`,
  `utils/lostWatches.js`) lists watches that older versions removed when a different title was marked
  unwatched (titles in a non-Latin script shared a stored key). Matches come from the activity log:
  a `history_deleted` event beside an unwatched marker, or a date delete, naming a different title. They
  are saved to `lost_watch_candidates` before the log is pruned, so the list survives log retention;
  removals pruned before that cannot be found. A name that differs only in punctuation counts as the
  same title, unless one server had a watch under each spelling and both were removed at once: then
  the other spelling is listed. Nothing is ticked. **Restore selected** adds the
  watches back with their original dates, in Plekt only, with settled dispatch telemetry. A restored
  watch, and the watched state it created, is never sent to an app or tracker by any path: automatic
  sync, Force Sync, Initial sync, Full Sync, sending history to a user, retries, rewatch, Trakt show
  replace or a backup restore (which also leaves the server's own mark on that title alone). It does
  not count toward a playlist's watched rules or a show's completion, and a Plex move does not send it
  (`utils/lostWatchHolds.js`). A row is recognised by its entry in the list or by its stored
  "Restored in Plekt only" line, so a backup of watch history alone keeps it. Your own later watch or
  unwatch of the title is sent as usual, with its own date. A restored show is also left alone by the
  Up Next rail refresh and Mirror until you watch or unwatch one of its episodes. An import of an
  older play does not end that.
  **Films stored without an ID** (`routes/identityRepair.js`, `utils/identityRepairScan.js`,
  `utils/identityRepair.js`): upgrade migration 78 runs a read-only scan of movie rows keyed
  `title:<slug>` (no IMDb, TMDB or TVDB id) in `playstate` and `watch_history` and stores the
  counts in `runtime_state` (`identity_repair_scan`); it changes no watch or playstate row. Per
  title: **mergeable** when exactly one ID-keyed identity exists for the title; **review** when
  there is no sibling, more than one distinct id (remakes such as Moana 2016 and 2026, The Lion
  King 1994 and 2019), or a title-only watch state is newer than and disagrees with its one
  sibling. The Settings card shows the counts, the review list and a **Merge Matching Films**
  button with the standard confirm dialog. Apply is user-triggered only, takes a full Plekt
  backup first (stopping if it fails), merges mergeable playstate rows into the ID-keyed row (the
  ID row keeps its state and date and gains sources and a missing poster, or is rekeyed when only
  watch history holds the id) and rekeys mergeable history rows. Review rows are never changed,
  and wrong dates are not corrected here. It reads and writes Plekt's database only: no Trakt,
  Simkl or media-server call. Review rows are listed in the card, not queued in Manual Review,
  because approving a Manual Review row imports a watch.
- Trakt owns the Trakt/CSV importer; Backup and Restore own their respective workflows.
- Wipe data (`server/src/routes/wipeData.js`, `GET/POST /api/wipe-data(/preview)`) has one
  **Wipe data** box (`#wipe-tracked-data`) with tick boxes for watch history, watchlist, and sync
  history and logs, plus a separate **Wipe All / Fresh Start**. Everything ticked is deleted in one
  database transaction, so either all of it is wiped or none is. A wipe of watch history logs one
  "everything changed" marker per table instead of one change per row. The API accepts
  `scopes: ["history","watchlist","logs"]` (one or more), and the older single `scope` still works.
  The tick boxes only ever touch tracked watch, watchlist and sync tables - settings, connections,
  credentials, and the admin login are untouched. Wipe All / Fresh Start
  is the one exception: it also clears every remaining table, deletes cached artwork on disk,
  and calls `resetAdminAccount()` in `server/src/appConfig.js` to reset `data/config.json` back
  to a pristine, unclaimed install - which signs out every session, including the one that ran
  it, even when `SESSION_SECRET` is fixed. The install can be claimed again straight away, without a
  restart. Every action requires two sequential confirm dialogs in the browser, plus the request body
  must include `confirm: "DELETE"` as a server-side backstop against a stray or replayed request.

Wiping watch history (alone or with the other ticked boxes) and Wipe All / Fresh Start also clear the show rewatch tables
(`rewatch_runs`, `rewatch_episodes`, `rewatch_targets`). The wipe stays local: it sends nothing to
media servers or trackers. When a rewatch is active or a restore is unresolved, the preview and both
confirmation dialogs say so and advise stopping the rewatch first if the media apps should be
restored. The preview carries a rewatch revision that the wipe sends back. If the rewatch state has
changed since the preview, the server returns HTTP 409 with a fresh preview, deletes nothing, and
the user must confirm again. Without an active run or unresolved restore no revision is needed.
Any wipe that includes watch history also cancels every watched or unwatched update still waiting to be sent to Trakt or
Simkl, in the same transaction. Wiping only the watchlist or only the logs leaves those updates alone.
Requests already sent to a media server or tracker can still finish on that side. Plekt ignores
their late results. A cleared rewatch sends no follow-up requests and adds no Sync Activity entries.

No maintenance API or stored media configuration format changes are introduced by the
settings shell.

## Cross-Platform Match Report data

Sync Activity's **Issues only** view includes unresolved cross-platform matches:
records carrying no IMDB, TMDB, or TVDB id, where nothing reliable was ever
resolved. Picking the right title from the issue's **Fix match** action fixes
the identity, and the issue leaves Sync Activity once the corrected record has
been dispatched successfully. The classification reads the record's ids rather
than its media key, because the key is written when the row is created and is
not rebuilt when a later Fix Match resolves an id.

Records that *are* identified and still report "no matching item found" are not
listed. That result means the platform has no copy of the media, which is a
difference between your libraries rather than a fault, and no action in this
issue view can change it. Those items need nothing: the watch is recorded correctly in
Plekt, and if the media is later added to that server it is marked watched
automatically (see [Catching up newly added media](webhooks.md#catching-up-newly-added-media)).
The unfiltered per-platform totals are still returned by
`GET /api/sync-match-report` and reported by Sync Health.

Rows are built from each record's stored `sync_dispatch_telemetry`, so an issue
only leaves Sync Activity once that record has been dispatched again and
reported a match. The issue panel provides a per-item **Fix match** action and a
**Remove** action. Remove keeps the local watch history and suppresses that unresolved
issue from future reports. The normal Sync Activity controls remain available for
retrying or reviewing the underlying sync events.

Only unidentified items are offered for matching. An item that already knows
what it is cannot be repaired by choosing a search result, so an identified
item that is absent from one library remains an availability difference rather
than an issue.

## Server Logs

Automatic refresh preserves the scroll position while reading older entries.
**Pause updates** freezes the current snapshot, including responses already in flight;
**Resume updates** loads fresh logs. Category selection and Clear Logs are disabled while
paused. **Follow latest** scrolls to new entries; scrolling up turns it off, and the button
turns it back on. Refresh preserves a visible entry when the bounded log window rolls forward.
The case-insensitive **Filter text** searches fetched entries within the selected category,
including the paused snapshot. Copy Logs copies matching entries; Download Logs still exports
all categories, for the **Download range** chosen beside it (last hour, 6 hours, 24 hours
default, 3 days, or all kept logs; `GET /api/diagnostic-logs?hours=N&limit=21000`, bounded by
the log ring buffer of about 20,000 rows, which is trimmed in batches and can run slightly over). The view shows at most 250 backend and 50 browser entries and refreshes every
three seconds while open and unpaused. Opening or switching category starts at the latest entries.

The **Server Logs** panel (`/settings/logs`) displays real-time and historical diagnostic logs captured by the server alongside browser output. Logs are automatically categorized and can be filtered using interactive tabs:

- **All Logs**: Complete chronological event stream.
- **âš¡ Plex WebSockets**: WebSocket connection lifecycle, incoming timeline events, ratingKey extraction, and handler triggers.
- **ðŸ”„ Outbound Sync**: Real-time playstate dispatches, watch record insertions, and manual watch/unwatch propagation.
- **â±ï¸ Scheduled Polls**: Periodic background catch-up library checks, session tracking, and scheduled sync cycles.
- **ðŸ–¥ï¸ System Logs**: General administrative, startup, and system events.
- **Media Servers & Trackers** (**Plex**, **Emby**, **Jellyfin**, **Trakt**, **Simkl**, **Silo**): Filter across every category for messages mentioning that service (with **Plex** also including `plex-notifications` entries).

Log entries feature human-readable timestamps (`YYYY-MM-DD HH:MM:SS`), color-coded category badges (`[PLEX]`, `[SYNC]`, `[POLL]`, `[SYSTEM]`, `[ERROR]`), a live pulsing activity indicator, and glassmorphic styling compatible with both Dark and Light appearance modes. Routine keep-alive recycling and 0-item background sync ticks are filtered out before they are stored, to ensure a high-signal log stream.

Entries are served from the `diagnostic_log` table, so the panel merges output from the web and worker processes and reads at a fixed cost no matter how long the server has been running. The table is a bounded ring buffer; **Clear Logs** empties it. Per-request tracing is off unless `LOG_VERBOSE` is set - see [troubleshooting.md](troubleshooting.md) for what that adds. On-disk JSONL copies under `data/logs` are a crash-forensics archive only, pruned automatically on start.

The panel also appends a browser-side debug log trail below the server entries. That trail has no category of its own, so it only appears under **All Logs** and **System Logs** - the other three tabs show only the matching server-categorized entries, so each tab's content is distinct.

## Settings Layout & Card Standards

All settings pages follow the standard layout established on `/settings/metadata`:

1. **Section Heading Structure (`sync-static-heading`)**:
   - Every settings card uses `<div class="section-heading sync-static-heading"><div><div><p style="margin: 0;">[Title]</p></div><span>[Description]</span></div></div>`.
   - Title is rendered bold on the left (`font-weight: 850; font-size: 0.95rem;`).
   - Description is right-aligned on the right side of the card header (`color: var(--muted); font-size: 0.78rem; text-align: right; flex: 0 1 auto;`).

2. **Card Inner Spacing & Layout**:
   - `.settings-pane` and `.settings-content` use `gap: var(--space-3);` (12px) vertical spacing between stacked settings rows and cards. Rows add no margin of their own on top of that gap.
   - Section cards have a 1px 8% white border and a 10px radius. The heading and the card body each use `var(--space-3)` (12px) padding, split by the heading divider, and blocks inside the body sit `var(--space-2)` (8px) apart. Help cards use 12px padding and a 12px gap.
   - Card content elements have `margin-top: 0 !important;` to avoid doubling the flex gap.

3. **Help Card Height Constraint (`prepareHelpReadMore`)**:
   - `.settings-row` uses `align-items: flex-start;` so main sections and help boxes size tightly to content without creating empty vertical space.
   - `prepareHelpReadMore()` keeps each help box at least as tall as its matching left settings card. It shows "Read more" only when meaningful additional help is clipped; expanded help can grow past the left card.
   - While any expandable box inside a help card is open (such as a remote setup guide, at any depth), the card grows to its full content with no Read more control, so nothing is clipped. Closing it restores the matched height, or the earlier "Read more" expansion.
   - Accordion status labels in Settings and `/setup` render as a small coloured dot plus plain muted text (no pill chrome), right-aligned in the summary row. See [`docs/frontend.md`](frontend.md) for the shared status style.
   - A `ResizeObserver` monitors main card height and help copy size changes and updates help box collapse states dynamically.
