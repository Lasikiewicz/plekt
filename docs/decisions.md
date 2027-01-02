# Decision record

Why the non-obvious calls in this codebase were made, and what was rejected.

The rest of `docs/` states what the system does today. `CHANGELOG.md` states what
shipped. This file states *why*, for the small number of decisions where a reasonable
alternative existed and was deliberately not taken. It exists so that the reasoning
survives a squashed commit history, and so that a decision made after a production
incident is not quietly undone by someone who never saw the incident.

## When to add an entry

Add one when all three are true:

1. A plausible alternative existed and was rejected.
2. The reason is not visible from reading the code.
3. Undoing it later would cost real time, data, or user trust.

Do not add an entry for ordinary implementation choices, for anything already stated in a
feature doc, or for release bookkeeping. A dozen entries a year is the expected volume.

## Format

Entries are numbered, appended in date order (oldest first), and never renumbered.
Superseded entries stay in place with their status changed and a pointer to the entry that
replaced them, so the trail stays readable.

```
### N. Short title
**Date:** YYYY-MM-DD  |  **Status:** Active | Superseded by #M | Relaxed by #M
**Context:** what forced the decision.
**Decision:** what was chosen.
**Rejected:** what was not chosen, and why.
**Enforced by:** the code, test, hook, or workflow that keeps it true.
```

---

### 1. Ambiguous sync signals are dropped, not recorded
**Date:** 2026-07-26  |  **Status:** Active (one scoped relaxation, see #5)

**Context:** Phantom rewatches were appearing in watch history. Emby and Jellyfin
`item.markplayed`, and Plex `lastViewedAt`, are all set by Plembfin's own outbound sync and
can be read back hours or days later, at which point they look like fresh plays.

**Decision:** Accurate tracking is the product. When an inbound signal is ambiguous, drop it
rather than record a watch that may not have happened. A phantom watch is a worse failure
than a missed one. Require real playback evidence, and prefer the timestamp reported by the
source server over `Date.now()`, since webhook delivery can lag by hours.

**Rejected:** Treating a media server's played flag as evidence of a play, and relying on
time-based echo guards (short loop windows, same-calendar-day checks) to catch the resulting
false positives. Those guards are not sufficient on their own, because the read back can
happen well outside any reasonable window.

**Enforced by:** `server/src/utils/watchDates.js`, the source-played-date handling in
`server/src/scheduled.js`, and the phantom-watch audit and repair endpoints added in
`f725da31` (2026-07-27).

---

### 2. Data repairs ship as a read-only audit plus a separate confirmed repair
**Date:** 2026-07-27  |  **Status:** Active

**Context:** Fixing bad rows in a user's live watch history is irreversible, and the data has
no upstream source of truth to re-derive from.

**Decision:** Every bulk data repair is two endpoints: a `GET` audit that only counts and
samples what would change, and a `POST` repair that performs it after the operator has seen
the audit. New repairs mirror this shape rather than inventing a new one.

**Rejected:** A single "fix it" action. The audit step is what makes a wrong repair
survivable, and it is also what makes a support conversation possible before anything is
written.

**Enforced by:** `/api/phantom-watch-audit` and `/api/phantom-watch-repair`, later
`/api/stale-trakt-import-audit` and `/api/stale-trakt-import-repair`, in
`server/src/routes/maintenance.js` and `server/src/utils/dataRepo.js`.

---

### 3. Release notes are gated on content, not on reviewer attention
**Date:** 2026-07-13  |  **Status:** Active

**Context:** Single-line commits were producing empty Settings → Changelog entries, and
release-process bookkeeping ("consolidate changelog", "reset build counter") was leaking into
user-facing release notes.

**Decision:** Enforce changelog quality mechanically at three independent points. The
`commit-msg` hook rejects `feat`, `fix`, `security`, `enhance`, and `docs` commits with no
meaningful bullet. The changelog rebuild re-runs the same validation while walking real git
history, so a commit made with hooks bypassed still cannot reach a published entry. And
recognized release-process text is stripped by content at the alpha and main boundaries.

**Rejected:** Relying on review discipline alone. The rules are correct, but they are applied
at the end of a long session, which is exactly when they get skipped.

**Enforced by:** `.githooks/commit-msg`, `validateReleaseMessage` and
`changelogEntryProcessViolations` in `scripts/changelog-message.js`.

---

### 4. A new `watch_history` row must carry settled dispatch telemetry
**Date:** 2026-08-19  |  **Status:** Active

**Context:** A feature that imported every individual Trakt play inserted watch rows with no
`sync_dispatch_telemetry`. `syncPendingManualDispatches` in `server/src/utils/syncDispatchQueue.js` treats
incomplete telemetry as pending work, so it re-dispatched each row to every active target on
every scheduler tick. Trakt's `/sync/history` is not idempotent: every POST adds a new play.
Each push produced a new Trakt history id, which the next poll re-imported as a new play and
pushed again. That is an unbounded once-a-minute loop. It flooded the user's real Trakt
account within minutes of deployment, the container had to be force-stopped from Portainer,
and the duplicated history had to be cleaned up by hand with no tooling for it.

**Decision:** Any code path inserting a row with `sync_action: "watched"` outside the normal
webhook and `applyWatchedTransition` path must either run it through `syncMediaPlaystate`
once immediately, so real telemetry is written, or set `sync_dispatch_telemetry` explicitly
to a settled shape covering every possible active target. Changes to Trakt outbound dispatch
or watch-history insertion get a regression test rather than manual review.

**Rejected:** Leaving telemetry null and letting the retry sweep sort it out, which is the
exact failure above. Also rejected: making the sweep smarter about what counts as pending,
which would have made the invariant implicit instead of explicit at the insertion site.

**Note:** the outbound echo guard in `server/src/utils/trackerDispatcher.js` matches
`source.includes("trakt")`, not `=== "trakt"`, because two Trakt-sourced values exist
(`trakt` for live sync, `trakt_import` for both importers) and both must be excluded. A new
Trakt-sourced ingest path must keep a source string containing `trakt`, or update the guard.

**Enforced by:** `test/trackerPlayHistoryImport.test.js`, `importTraktPlayHistory` in
`server/src/utils/trackerSync.js`.

---

### 5. Detail-page Force Sync may import a flagged play, anchored to the release date
**Date:** 2026-08-21  |  **Status:** Active (scoped relaxation of #1)

**Context:** Episodes bulk-marked watched through a media server's own library UI carry a
played flag with no reliable played timestamp, so #1 caused them to be skipped entirely,
including when the user explicitly asked Plembfin to import that title's state.

**Decision:** Import them, but only through the detail-page Force Sync "Import Watched
Status" action, and use the episode's own release date as `watched_at`.

**Rejected:** Using `Date.now()`, which recreates the original failure by fabricating "just
watched" timestamps that corrupt recency. Also rejected: extending the relaxation to
scheduled, background, or webhook sync. This action is explicit, user-triggered, and scoped
to one title, so it cannot manufacture a library-wide phantom-watch burst the way trusting
the flag in the background poll could. #1 still applies in full to every automatic path.

**Enforced by:** `remoteItemToMedia` in `server/src/utils/mediaForceSync.js`.

---

### 6. Changelog content is computed locally before every push, never by CI
**Date:** 2026-08-29  |  **Status:** Active

**Context:** CI jobs were reading GitHub's push-event commit list to build changelog entries.
That payload is only reliable for a plain incremental push. `alpha` and `main` are always
reached by force-push, where the event's commit list is empty or incomplete, so entries came
out truncated or blank.

**Decision:** All three changelog files are written locally, as part of the push command that
produces them, using real local git history. The publish workflows only build, verify, and
publish using values already committed; none of them writes back to its branch.

**Rejected:** Detecting the force-push case in CI and reconstructing the commit range from the
GitHub API. That is a workaround for a data source that is structurally wrong for this
branching model, and it would keep the failure mode alive in a less obvious form. Local git
history is always complete, so computing there removes the class of bug rather than handling
it.

**Enforced by:** `scripts/rebuild-develop-changelog.js`, `scripts/promote-develop-to-alpha.js`,
`scripts/promote-alpha-to-main.js`, and the pre-push hook's `--check` pass.

---

### 7. Build versions are four segments, not five
**Date:** 2026-08-21  |  **Status:** Superseded by entry 18 (2026-09-12)

**Context:** The tiered changelog cascade shipped with a five-segment build version
(`0.8.6.8.0`).

**Decision:** Use `baseVersion.build`, four segments (`0.14.0.3`).

**Rejected:** Keeping the fifth segment. No comparison logic ever read it; it only appeared as
visual noise in the changelog UI and in the sidebar.

**Enforced by:** `scripts/promote-develop-to-alpha.js`.

---

### 8. `main` is not synced back into `alpha` after a release
**Date:** 2026-08-26  |  **Status:** Active

**Context:** The Force to main procedure ended by folding the release commit back into both
`develop` and `alpha`.

**Decision:** Do not sync `alpha`. (Amended 2026-09-12 by entry 18: the release is no
longer folded into `develop` either, and nothing is pushed to `origin/develop`. The half of
this entry that still stands, and the reason it stands, is that syncing `alpha` is wasted
work.)

**Rejected:** Also syncing `alpha`. The next Force to alpha force-pushes `develop`'s tip onto
`alpha` regardless of what `alpha` holds, so anything synced there is discarded rather than
built on. The alpha half cost an extra checkout, merge, push, and CI run for nothing.

**Enforced by:** the "Force to main" step 5 procedure in `CLAUDE.md`.

---

### 16. Main release state is synchronized to remote `develop`
**Date:** 2026-09-11  |  **Status:** Superseded by entry 18 (2026-09-12)

**Context:** The previous implementation merged the main release commit into only the
local `develop` checkout. The remote branches could therefore diverge: `main` carried the
release stamp while `origin/develop` carried newer application work. The next alpha
promotion had to merge those histories, and release-only metadata changes still collided
with files changed by that newer work.

**Decision:** The final step of "Force to main" must push its already-gated merge of
`origin/main` into `origin/develop`. "Force to alpha" checks that `origin/main` is already
an ancestor of `origin/develop` before attempting a repair merge. The separate alpha
sync remains rejected because alpha is replaced wholesale by the next alpha promotion.

**Rejected:** Leaving the merge local and relying on the next "Force to alpha" to repair
the remote branch. That makes every release carry avoidable merge risk and can delay the
alpha build with conflicts unrelated to the release itself.

**Enforced by:** `.claude/skills/force-to-main/SKILL.md` step 5,
`.claude/skills/force-to-alpha/SKILL.md` step 1, and the branching guidance in
`CLAUDE.md` and `docs/development.md`.

---

### 9. A changelog-only push to `develop` does not rebuild the develop image
**Date:** 2026-08-31  |  **Status:** Superseded by entry 18 (2026-09-12)

**Context:** Force to alpha step 4 pushes a commit to `develop` that contains only the reset
`changelog.develop.json` and the promoted `changelog.alpha.json`, no app code. That triggered
a full image build and publish.

**Decision:** `paths-ignore` skips the develop publish job when every changed file is one of
those two changelog files. Any push that also touches real code still builds normally.

**Rejected:** Dropping the push. It exists so `origin/develop` holds the correct file for the
app's own live changelog comparison, which reads GitHub's copy directly
(`fetchRemoteDevelopChangelog` in `server/src/routes/maintenance.js`) and is therefore
independent of what any built image bundles. The push is needed; the rebuild was not.

**Enforced by:** `paths-ignore` in `.github/workflows/docker-publish-develop.yml`.

---

### 10. Alpha promotion restamps every public asset URL
**Date:** 2026-09-05  |  **Status:** Active

**Context:** Public assets are served with a one-year immutable cache keyed on their `?v=`
query string. Every build in a cycle shared one asset version, so a tester who pulled a new
alpha image kept running the previous build's JavaScript against the new server.

**Decision:** Promotion to alpha rewrites every local asset reference with the new build's
version. This produces a large, entirely mechanical diff across `public/` on every promotion,
which is expected.

**Extended 2026-09-12 (entry 18):** "Push to git" now restamps too, with the develop build's
own five-segment version, because the same failure applied to every develop build inside a
cycle. `scripts/asset-versions.js` derives the expected version from
`changelog.develop.json` before `changelog.alpha.json`, so the `npm run build` check agrees
with whichever command stamped last.

**Extended 2026-12-20:** restamps also rewrite the `?v=` font URLs in the numbered
`styles/*.css` sources. Those files assemble into `public/styles.css`, and a restamp that
updated only the shipped file left the sources on the previous cache version.

**Rejected:** Shortening the cache lifetime, which gives up the performance win for every end
user in order to fix a problem that only affects testers mid-cycle.

**Enforced by:** the `scripts/asset-versions.js --write` step inside
`scripts/promote-develop-to-alpha.js`.

---

### 11. TMDB image URLs are not treated as cached artwork
**Date:** 2026-09-05  |  **Status:** Active

**Context:** `isCachedStorageImageUrl()` decides whether an artwork URL is already a local
cached file. TMDB URLs are always resolvable and superficially look like a reasonable thing to
include.

**Decision:** It returns true only for `/media/posters/` and `/media/backdrops/`.
`image.tmdb.org` URLs are not cached storage.

**Rejected:** Including TMDB URLs. They are a remote dependency, not a local file, so counting
them as cached skips the poster pipeline that would otherwise fetch, resize, and persist a
local copy, leaving artwork dependent on TMDB availability at render time.

**Enforced by:** `isCachedStorageImageUrl` in `public/modules/images.js`, alongside the
separate `isLocalArtworkUrl` for the same-origin endpoints that are safe to render directly.

---

### 12. A Plex session Plex does not name is matched on account id, not dropped
**Date:** 2026-09-09  |  **Status:** Active

**Context:** Now Playing filtered live Plex sessions by comparing `<User title>` against the
configured Plex username. Plex returns `<User />` with no attributes at all on some sessions,
including an owner watching their own server. `user.title` is then empty, the comparison fails,
and the session is silently discarded, so Plex never appears in Now Playing. The username it
was being compared against is not typed by the operator either: `resolveConnectedProviderConfig`
overwrites `plex.username` from the connection record on every config load, so clearing the
Settings field does not change it and reconnecting Plex rewrites it. There was no configuration
route out of the failure.

**Decision:** An episode or movie session matches the configured user when either the session's
`<User title>` matches the username, or `<Player userID>` resolves to the same account id via
`/accounts`. The account lookup reuses `resolvePlexAccountId()` in `plexClient.js`, which the
watched-history sync already used for the same question, rather than adding a second mechanism.

**Rejected:** Accepting any session Plex declines to attribute. `/status/sessions` reports every
stream on the server, not just the operator's, so an unattributed session can belong to another
household account. Recording someone else's play as the configured user's is exactly the phantom
watch that #1 exists to prevent, so an unattributable session still does not match. Also rejected:
dropping the username filter entirely, for the same reason.

**Enforced by:** `plexSessionMatchesUser()` in `server/src/utils/liveSessions.js`, the
`client.userId` the Plex parser now carries, and a `console.warn` naming every session the filter
rejects so this cannot fail silently in either direction again.

**Amended 27 October 2026:** The simultaneous lasiki/owner test showed an empty `<User />`
with `<Player userID="1">` on lasiki's intended stream, while the owner's stream explicitly
named the owner. Player ID 1 alone therefore does not establish owner identity. Unnamed
player-only ID 1 is excluded from account routing; an explicit User ID takes priority over
Player.userID. Do not guess the account from the player name, device, or another account's
absence. A missed anonymous stream is preferable to writing it into the owner's history.

---

### 13. Paused playback is a live session, not a stopped one
**Date:** 2026-09-09  |  **Status:** Active

**Context:** The live-session fetchers only kept Plex sessions in `playing`/`buffering`, and
rejected Emby/Jellyfin sessions reporting `IsPaused`. A paused session therefore vanished from
the poll result, and `refreshLiveSessions()` can only read an absent session as one that ended.
Observed live: pausing for roughly sixteen seconds removed both rows from `live_tracking_cache`,
recorded a stopped play, and pushed resume progress outbound to Plex, Emby and Jellyfin. The
webhook path disagreed with the poller about the same event, because `media.pause` and
`PlaybackPause` are classified as phase `active`, so whether a paused card survived depended on
how chatty that server's webhooks were.

**Decision:** `LIVE_SESSION_PLAYBACK_STATES` includes `paused`, and sessions carry `paused` /
`playbackState` through the cache round trip to the API and the Now Playing card. Only a session
the media server no longer reports at all is treated as a stop.

**Rejected:** Suppressing the stop path for paused sessions instead of retaining them. That would
have stopped the bad write but still lost the card and the progress, and it would have left the
poller and the webhooks disagreeing about what a pause means. Also rejected: dropping the poller
to its idle interval while everything is paused, which would delay resume detection to 45s on
Emby and Jellyfin, neither of which has a push channel.

**Enforced by:** `LIVE_SESSION_PLAYBACK_STATES` and `isSessionPaused()` in
`server/src/utils/liveSessions.js`, and the "a paused Plex session is still reported as a live
session" test in `test/liveSessions.test.js`.

---

### 14. A live session is keyed by client *and* item, never client alone
**Date:** 2026-09-09  |  **Status:** Active

**Context:** `sessionKey()` built a `live_tracking_cache` id from the source, the client id, and
the season and episode numbers. For Plex the client id is `Player machineIdentifier`, which is
the device and is stable across playbacks. Movies have no season or episode, so two movies played
back to back on one client produced the *same* key: the second overwrote the first, reconciliation
saw the id still present and skipped it, and the first movie's completion was never processed.
The watch was lost with nothing logged.

**Decision:** The key includes a `mediaId` (Plex `ratingKey`, Emby/Jellyfin item id) alongside the
client. The client component stays, because it is what survives a transcode or quality switch.

**Rejected:** Switching the identity to Plex's own per-session `sessionKey`. It changes when Plex
reassigns a session mid-playback, which is the churn `MISSING_LIVE_SESSION_CONFIRMATION_POLLS`
exists to absorb; adopting it would have made a solved problem load-bearing again. Note the key
format changed, so a session live across the upgrade is reconciled once as a stop. The data that
writes is genuine, so this is a one-time cosmetic effect rather than a phantom watch.

**Enforced by:** `sessionKey()` in `server/src/utils/liveSessions.js` and the two session-key
tests in `test/liveSessions.test.js`, one for distinctness across movies and one for stability
across a transcode.

---

### 15. Episodes are keyed on series ids, and the repair refuses to guess which
**Date:** 2026-09-09  |  **Status:** Active

**Context:** Episodes are keyed on the *series* provider ids plus season and episode, which is
what `watch_history` has always stored. Payloads do not reliably carry those ids.
`parsePlexMediaIds()` tried to prefer them from `grandparentGuid`, but Plex's modern agent sends
`plex://show/<internal>` there, carries no external id in it, and sends no grandparent `<Guid>`
children, so the preference silently fell through to the episode's own ids. Emby and Jellyfin omit
`SeriesProviderIds` on their flat webhook templates. The result was episode ids stored where
series ids belong: 92 watch records and 4 resume positions that joined to nothing, rendering with
no artwork and no metadata and not matching the other watches of the same show.

**Decision:** Two parts. Ingestion resolves the series identity from the media server via
`withSeriesIdentity()`, using the `seriesItemId` the parsers now carry, cached and non-throwing so
an unreachable server leaves the ids untouched rather than breaking ingestion. Existing rows are
repaired by `repairEpisodeSeriesIdentity()`, which runs automatically on scheduler leadership and
proves series ids locally: a provider id carried by two or more distinct episodes of a show cannot
be an episode id.

**Rejected:** Resolving the remaining rows by searching a metadata provider for the show title.
Where the local proof is unavailable, every watched episode of that show carries episode-level ids,
so a title search is the only option left and it is a matching heuristic. Attaching a watch to the
wrong show is worse than leaving it unresolved, so those rows are left alone and counted in the log
line instead. They resolve on their own once any correctly keyed record for that show exists, which
ingestion now produces. Also rejected: repairing only the symptom in the artwork lookup, which
would have left the wrong identity stored and the records still unmatched.

**Enforced by:** `server/src/utils/seriesIdentity.js`, `withLibrarySeriesIds()` in
`server/src/utils/libraryForceSync.js` (Settings Force Sync import, added 2026-10-28 after it was
found storing episode ids), `repairEpisodeSeriesIdentity()` and
`seriesIdsForShowTitle()` in `server/src/utils/dataRepo.js`, and the repair's invocation in
`server/src/workerCoordinator.js`. Rows a Force Sync import stored before that fix are recovered
by the manual Repair Split Episode Shows tool (`server/src/utils/splitEpisodeRepair.js`), which
proves each row against the media server's own episode and `SeriesId`, still never by title.

---

### 17. Trakt history writes are paced, retried, and cancelled between canonical items
**Date:** 2026-09-12  |  **Status:** Active

**Context:** Marking a long TV series watched can enqueue hundreds of Trakt history
remove/add requests. The normal outbound governor prevents unbounded concurrency but still
allowed a burst large enough for Trakt to return `429`, leaving a show partially synced.
Cancelling between the remove and add halves of one canonical replay could also leave that
item in an indeterminate state.

**Decision:** Serialize Trakt write starts with a short interval, retry rate-limited writes
with bounded backoff, and reserve one queue slot for each canonical remove/add pair. A
cancellation prevents the next item from starting but never interrupts the pair already in
flight. Local media-server writes remain a separate, concurrent phase that completes before
the Trakt queue is drained.

**Rejected:** Launching every Trakt write through the general outbound pool, which recreates
the burst that triggers `429`, and checking cancellation between the remove and add requests,
which can leave Trakt with neither the old history nor the replacement history.

**Enforced by:** `trackerDispatcher.js`, `syncOrchestrator.js`, `mediaForceSync.js`, and
`test/mediaForceSyncTrackerPhases.test.js`.

---

### 18. Build versions are five meaningful segments, and no release state is pushed to `develop`
**Date:** 2026-09-12  |  **Status:** Active, supersedes entries 7, 9, and 16; amends 8; extends 10

**Context:** Every "Force to alpha" and every "Force to main" published two images: the
intended channel image, and a second, meaningless `develop` one. `docker-publish-develop.yml`
carried a `paths-ignore` for the two changelog JSON files meant to prevent exactly that, but
`paths-ignore` only skips a workflow when *every* changed path matches, and the promotion
commit also carries the `public/` asset restamp, `README.md`, and on a release
`package.json`/`package-lock.json`. The filter never matched. Entry 9 believed the push was
required so `origin/develop` held the right file for the app's live develop comparison;
entry 16 required a merge of `origin/main` into `origin/develop` so release metadata did not
go stale. Both existed to carry state that git and the local manifests already hold.

Separately, alpha and develop builds could not be ordered against each other at all. Alpha
was four segments (`1.1.0.3`) while the comparators read only three, so `1.1.0.3` and
`1.1.0` compared equal. `semverGt` in `promote-alpha-to-main.js` was worse: it split on `.`,
read three positions, and coerced anything non-numeric to `NaN`, which `(NaN || 0)` then
silently turned into `0` - and that function decides which version ships to every user.

**Decision:**
1. Build versions are five numeric segments, `major.minor.patch.alpha.dev`. The alpha
   counter resets on "Force to main", the dev counter on "Force to alpha". Both comparators
   read all five with zero-fill, so an existing four-segment `1.0.2.1` still equals
   `1.0.2.1.0` and no shipped version is reinterpreted. Display trims *trailing* zeros and
   never goes below three segments, so a release still reads `v1.1.0`.
2. `package.json` and `package-lock.json` keep the three-segment released semver only. Five
   segments is not valid semver and npm rejects or mishandles it.
3. Neither force command pushes to `origin/develop`, and "Force to main" does not merge
   `main` into `develop`. Each promotion writes the new numbers locally and the next
   ordinary "Push to git" publishes them. (Amended 2026-09-24: after "Force to main", local
   `develop` is moved onto the release commit so new work starts from the released build,
   once a check shows every `develop` commit is already in the release. It is still never
   merged or pushed by the command; the next "Push to git" carries it with real work, so
   no empty develop image is published.)
4. `promote-alpha-to-main.js` reads the released history from `origin/main:changelog.json`
   rather than the working tree, and refuses the promotion if the merged history is missing
   any prior release or does not add exactly one.

**Rejected:**
- *Keeping the develop sync and splitting the promotion into two commits so `paths-ignore`
  finally matches.* Works, but preserves the bookkeeping rather than removing the reason for
  it, and leaves the same trap for the next file added to a promotion commit.
- *Semver prerelease tags (`1.2.0-alpha.1`).* Requires committing to the next release number
  at alpha time, so a cycle that turns out to be a patch release inverts the ordering and
  testers silently stop seeing releases. It also forces real prerelease precedence into both
  comparators, where a mistake ships a wrong version.
- *Reviving entry 7's four-segment scheme.* Entry 7 cut the fifth segment because it was
  always zero, no comparison read it, and it rendered as noise (`v0.14.0.3.0`). Both halves
  are now false: the segment carries develop's build counter, the comparators read it, and
  display trims it. Do not cut it again without reading this entry.
- *Entry 16's objection that dropping the merge leaves the branches to diverge and makes the
  next alpha promotion resolve conflicts.* There is no merge left to conflict: entry 16's
  failure mode was conflict during the repair merge, and this removes the repair merge
  instead of trying to make it succeed. The staleness it worried about is gone because
  nothing is carried - every changelog generation point writes the release version from the
  manifests.
- *Entry 9's objection that `origin/develop` must hold the reset file for the app.*
  `describePendingDevelopBuild()` flags a pending build only when the remote build is
  greater at equal version. With no sync, `origin/develop` and any running develop image sit
  at the same pre-promotion build, so it correctly reports nothing pending until the next
  "Push to git".
- *Writing `CHANGELOG.md` and `changelog.json` from the working tree.* The release is built
  from alpha's checkout, and with no merge back neither branch holds main's history, so each
  release would publish a changelog containing only itself. Worse, the loss compounds:
  release N is absent from develop, next cycle's alpha is missing it, and release N+1 is
  appended to that. Every release would erase the one before it, in the shipped image and on
  the website. Hence reading `origin/main` plus the verification gate - a truncated history
  cannot be recovered once users have pulled the image.

**Enforced by:** `scripts/version.js`; `parseSemver`/`compareSemver` in
`server/src/routes/maintenance.js`; `semverGt` and `verifyReleaseHistory` in
`scripts/promote-alpha-to-main.js`; `currentAssetVersion()` in `scripts/asset-versions.js`;
steps 1 and 5 of `.claude/skills/force-to-alpha/SKILL.md`; steps 0 and 7 of
`.claude/skills/force-to-main/SKILL.md`; step 6 of `.claude/skills/push-to-git/SKILL.md`.

### 19. Up Next writes a sub-threshold resume position to mirror the calculated provider rails
**Date:** 2026-09-13  |  **Status:** Active

**Context:** Plex Continue Watching, Emby Resume, and Emby Next Up are calculated by those
servers from their own playstate. Their APIs expose a hide operation and a membership read,
but no way to add an arbitrary future item. The managed `Plembfin Up Next` playlist was added
as the durable, writable provider-side mirror, and it works, but it is a separate list rather
than the rail users actually look at. The only mechanism that places an item on those rails is
a playback position.

**Decision:** After the playlist is reconciled, the push writes a five-second position to Plex
and Emby for queue items that are not already on that provider's resume feed and do not have a
real position being propagated by the normal resume path.

**Rejected:** Leaving the playlist as the only mirror, which is honest but leaves the rail the
user reads permanently out of step with Plembfin. Also rejected: a position large enough to be
visible in the provider UI's progress bar, which would be indistinguishable from a real
part-watch.

**Why this is safe, and why the exact value matters:** five seconds is below
`minResumePositionSec` (default 60). That threshold is enforced by `shouldSyncResumeProgress`
on the outbound path and on both ingestion paths (`syncResumableMedia` in `scheduled.js` and
the `ended` webhook phase in `routes/sync.js`), and by `actionableResume` in the projection. A
seeded position is therefore never stored in `playback_progress`, never rendered as a
part-watch, and never dispatched onward to Trakt. This is the whole safety argument: if the
seed were ever raised to or above that threshold, or if `MIN_RESUME_POSITION_SEC` were lowered
to meet it, a fabricated part-watch would enter the canonical record and fan out. The seed
refuses to run when `minResumePositionMs()` is at or below the seed value rather than
proceeding, and `test/upNextRailSeed.test.js` asserts the ordering directly.

**Also deliberate:** an item already on the provider's successfully refreshed resume feed is
skipped unconditionally, so a real checkpoint is never replaced by the token one.

**Enforced by:** `RAIL_SEED_POSITION_MS` and `railSeedBlockedReason()` in
`server/src/utils/upNextRailSeed.js`; `shouldSyncResumeProgress` in
`server/src/utils/syncOrchestrator.js`; `actionableResume` in
`server/src/utils/upNextService.js`; `test/upNextRailSeed.test.js`.

### 20. Jellyfin is a full Up Next participant again, read and written
**Date:** 2026-09-13  |  **Status:** Superseded by #25 for native-rail mapping and by #28 for the managed playlist;
Jellyfin remains an active provider participant

**Context:** Up Next was narrowed to Plex and Emby on the reasoning that Jellyfin's Next Up is a
calculated GET feed with no per-item write, so it could be neither reconciled nor dismissed.
Two things then showed that reasoning was incomplete. Jellyfin's Next Up feed was, in practice,
the only feed returning correct data: with 20 accurate entries while Emby's Resume and Next Up
both returned zero, excluding it removed the one working source and left real, playable episodes
missing from the queue. And the write problem had the same answer already adopted for Plex and
Emby: a managed playlist for the durable list, and a sub-threshold resume position for the
calculated rails (entry 19). Jellyfin's playlist API is Emby-derived and its
`setJellyfinProgress` already existed.

**Decision:** Jellyfin is read as a provider observation source, receives the managed
`Plembfin Up Next` playlist, and is seeded like the others. The exact native-rail mapping is
defined by entry 25.

**Rejected:** Write-only participation, which would have let Plembfin drive Jellyfin's rails
without trusting its feeds. Rejected because the feed is accurate and excluding it was the
original defect, not a safeguard.

**Consequence to know:** `/Shows/NextUp` is requested with `EnableResumable` on both Emby and
Jellyfin, so a seeded episode becomes its series' Next Up entry there. That is the mechanism
that makes Next Up controllable at all, and it is also why Next Up can hold only one episode
per series and never holds movies.

**Enforced by:** `PROVIDERS` in `server/src/utils/upNextProviderSync.js`; `UP_NEXT_PROVIDERS` in
`upNextService.js`, `upNextRepository.js`, `upNextCache.js`, and `public/modules/up-next.js`;
`EMBY_LIKE_CLIENTS` in `server/src/utils/upNextProviderPlaylists.js`;
`test/upNextProviderSync.test.js`.

### 21. The Up Next rail seed is a real playback position, made safe by a ledger rather than by its size
**Date:** 2026-09-13  |  **Status:** Active, amends entry 19

**Context:** Entry 19 seeded five seconds, on the reasoning that a position below
`minResumePositionSec` could never be mistaken for real progress by any Plembfin path. That
reasoning was sound and the result did not work. Measured against live servers: Plex accepted
the request with a 200 and stored no `viewOffset` at all; Emby stored 0.194% of runtime and
then filtered it out of its Resume feed; only Jellyfin surfaced it. All three apply a minimum
resume percentage, 5% by default, before an item counts as in progress. A position small enough
to be self-evidently synthetic is, by the same token, too small for any of them to keep.

**Decision:** Seed 6% of the item's runtime, and record every seed in `up_next_rail_seeds`
(provider, native id, exact position). Ingestion rejects a seeded position by identity instead
of by size.

**Rejected:** Leaving the rails to the playlist alone, which keeps the rail the user actually
reads permanently out of step. Also rejected: seeding only Jellyfin, the one server where the
small value worked, which would have made behavior differ per provider for no reason the user
could see.

**What the safety now rests on:** the ledger, checked in `syncResumableMedia` (scheduled feed
ingestion), the `ended` webhook phase, and the projection, which strips the position so a seeded
card never renders a progress bar. A seed is matched within 2s to absorb provider rounding, and
a position that has moved away from the seed is treated as genuine and forgets the seed, so the
first real resume after a seed is never swallowed. The reserved Emby seed device id is also
rejected by the webhook and active-session storage paths, and existing synthetic rows are purged
at the Now Playing projection boundary on upgrade. Seeds expire after 30 days.

**Why 6%:** it clears the providers' 5% minimum with room for their rounding and stays far below
the watched threshold. An item whose runtime is unknown is reported as skipped rather than
seeded with a guessed absolute, which would be under the minimum for a feature and over it for
a short.

**Verified live:** Plex stored 213768ms of 3562800ms (6.000%) and listed the item in Continue
Watching, having discarded the five-second write entirely.

**Enforced by:** `railSeedPositionMs` in `server/src/utils/upNextRailSeed.js`;
`server/src/utils/upNextSeedLedger.js`; migration 37 in `server/src/db.js`;
`mediaIsUpNextRailSeed` guards in `server/src/scheduled.js` and `server/src/routes/sync.js`;
`isUpNextSeedDeviceId` in `server/src/utils/embyClient.js`;
the webhook and active-session guards in `server/src/routes/sync.js` and
`server/src/utils/activeSessions.js`; `withoutRailSeedProgress` in
`server/src/utils/upNextService.js`; `test/upNextRailSeed.test.js`,
`test/activeSessions.test.js`, and `test/webhookContentType.test.js`.

### 22. An empty Emby resume feed is not evidence that nothing is resumable
**Date:** 2026-09-13  |  **Status:** Active

**Context:** `fetchEmbyResumableItems` preferred `/Users/{id}/Items/Resume` and fell back to the
generic `Filters=IsResumable` query only on a 404, because that generic query returns an empty
snapshot on some Emby versions while Continue Watching is full. On this installation the
opposite is true: `/Items/Resume` answers 200 with zero items while `Filters=IsResumable`
returns every resumable item, including a genuine part-watch sitting at 36 minutes. Emby's Up
Next feeds read as empty throughout this work, which was taken for a consequence of an earlier
force sync; it was the endpoint.

**Decision:** Try the native endpoint first, and when it succeeds with zero items, ask the
legacy query before concluding there is nothing to resume.

**Rejected:** Switching to `Filters=IsResumable` outright, which would reintroduce the original
failure on the versions the 404 fallback was written for.

**Note:** this repairs what Plembfin reads. Emby's own Continue Watching row appears to use the
same empty endpoint, so a seeded item can be correctly stored and still not appear in Emby's UI;
that part is server-side and outside Plembfin's control.
Update 2026-10-21: one proven cause is a sticky Hide from Resume flag (see entry 36), which a
UserData write does not clear; `setEmbyProgress` now lifts it after storing a resume position
(entry 51).

**Enforced by:** `fetchEmbyResumableItems` in `server/src/utils/embyClient.js`;
`test/upNextProviderSync.test.js`.

### 23. Up Next dismissals are server state, not browser state
**Date:** 2026-09-13  |  **Status:** Active

**Context:** Dismissing an Up Next card wrote to `localStorage` and nothing else. The server's
projection never knew, so the queue Plembfin held and the queue the user saw were different
lists, differing by however many items that one browser had dismissed. Every consumer outside
that browser session saw the unfiltered list: the API, a second browser, a phone, anything
scheduled. This was found the hard way - a push driven through the API sent 55 seeded positions
to three media servers, including 16 items the user had dismissed and could not see.

**Decision:** Dismissals live in `up_next_dismissals` and are applied inside
`buildUpNextProjection`, so every consumer gets the same queue. `/api/up-next/dismissed` lists
them and `/api/up-next/restore` puts one or all back.

**Rejected:** Keeping them client-side and having the push subtract them before sending, which
fixes only the one caller that remembers to do it and leaves every other consumer wrong.

**Identity:** a dismissal stores the item's full alias set plus a `coordinate:<show>:s<n>:e<n>`
key and a show identity alias for episodes, so it survives a re-match or a provider id change and
removing one episode keeps the whole show out of the rail. Native episode provider ids remain in
the set for exact identity and restore snapshots.

**Deliberate carry-over:** a dismissed show returns when one of its episodes has a newer *real*
position, exactly as the browser-local rule did. A dismissal is "not now", not "never".

**Migration:** an existing browser posts its stored dismissals once on first load and then
clears them, so a device that dismissed things before this change does not see them reappear.

**Enforced by:** `server/src/utils/upNextDismissals.js`; migration 38 in `server/src/db.js`;
the dismissal filter in `buildUpNextProjection`; `test/upNextDismissals.test.js`.

### 24. Emby rail seeds are reported as a playback session, not written as UserData
**Date:** 2026-09-13  |  **Status:** Active, completes entry 21 for Emby

**Context:** The 6% seed worked on Plex and Jellyfin and not on Emby. Emby stored the position
correctly - the item's own page showed it, `PlayedPercentage` read 6.000, and the
`Filters=IsResumable` query returned it - but `/Users/{id}/Items/Resume` stayed empty and Emby's
home screen showed no Continue Watching row. The endpoint returned zero under every parameter
combination tried: bare, `MediaTypes=Video`, `Recursive`, `IncludeItemTypes`, `ParentId` per
library, and limit-only. The user's home layout was checked too and holds no section
preferences, so Emby was on defaults, which include the row.

The break came from a control case: the user started watching an episode for real, and it
appeared on the rail immediately. Comparing its UserData against the seeded items ruled out
every field in turn. `PlayCount` was the obvious candidate and was tested directly - writing
`PlayCount: 1` with an identical position and a fresh `LastPlayedDate` still did not put the
item on the rail. The only remaining difference was that one had been through a playback
session.

**Decision:** Seed Emby by reporting the position the way a client does -
`/Sessions/Playing`, `/Sessions/Playing/Progress`, `/Sessions/Playing/Stopped`, with an
`X-Emby-Authorization` device identity - then write UserData once to restore `PlayCount` and pin
the exact position. Verified live: the item joins the rail and stays there with `PlayCount` back
at its original value and `Played` still false.

**Rejected:** Treating it as an unfixable Emby-side problem, which is what the evidence looked
like until the real play gave us something to compare against.

**Consequences worth knowing:** the session call increments `PlayCount`, so the UserData write
afterwards is not cosmetic - without it Plembfin would be inventing play counts. Clearing an
Emby seed also needs `hideEmbyFromResume`, because zeroing the position does not remove the
entry from a rail the playback index drives. And this explains entry 22: `/Items/Resume` lists
what the playback index knows, so an item whose session data is gone - the user's own 36-minute
part-watch of a film - is missing from it while `IsResumable` still finds it. Both queries are
needed, for different reasons.

**The session is real, and that has a cost.** A bare `/Sessions/Playing/Stopped` was tested on
its own and does not reach the rail, so the seed genuinely opens playback for a moment. Emby
reports that back through `/Sessions`, where Plembfin's live poller read it as playback: three
phantom Now Playing cards, and the items dropped out of Up Next because something playing is not
something queued. The seed therefore identifies itself with a fixed `DeviceId`, and both the
Emby and Jellyfin session readers skip it. Nothing reached watch history or
`playback_progress` while this was live - the seed ledger held - but the queue was visibly wrong
until the sessions aged out.

**Enforced by:** `reportEmbyResumePosition` and `UP_NEXT_SEED_DEVICE_ID` in
`server/src/utils/embyClient.js`; `touchEmbyResumeRail` there too, whose next-up rail touch
skipped the restore and added an Emby play to the next-up item on every automatic sync run
until 2026-09-22 (verified live in the Up Next matrix step 4); `isUpNextSeedSession` in `server/src/utils/liveSessions.js`;
the Emby branch of `writeSeed` and `clearStaleSeeds` in `server/src/utils/upNextRailSeed.js`;
`test/upNextProviderSync.test.js`; `test/upNextRailSeed.test.js`.

### 25. Plembfin targets the user-facing equivalent native rail on each provider
**Date:** 2026-09-13  |  **Status:** Active for the rail mapping; the managed playlist it refers to was removed by #28

**Context:** Jellyfin exposes two different calculated sections: Continue Watching contains
genuine part-watched progress, while Next Up contains the upcoming episode for a show. Treating
Jellyfin Resume as the queue made Plembfin disagree with the section the user actually uses, and
trying to clear that feed after a push risked deleting real playback progress. Emby also exposes a
separate Next Up feed, but the requested equivalent of Plembfin Up Next there is Continue Watching.

**Decision:** Plembfin's native queue mapping is Plex Continue Watching, Emby Continue Watching
(the provider's Resume API), and Jellyfin Next Up. Provider Resume/Continue Watching feeds that
are not the target mapping are still read when useful as a protection boundary, but they are not
projected into the provider-backed queue and are never reconciled or cleared as stale queue items.
(Amended 2026-09-23: such a Resume row may lend its native id to a card a canonical resume row
already backs, so a Jellyfin part-watch absent from Jellyfin Next Up still gets its Jellyfin
item. It never creates, keeps, or repositions a card.)
The Jellyfin Next Up feed is a calculated GET with no per-item dismissal API, so the push reports
stale native entries and leaves them unchanged. For a desired ready-to-watch episode, the push
may now remove only Plembfin's own ledger-tracked synthetic resume position and update only the
immediately preceding watched episode's `LastPlayedDate`. Jellyfin uses that date to order the
series on Next Up; the write preserves the predecessor's `PlayCount`, watched flag, and resume
position, and the nudge is marked so its UserData callback cannot become a new Plembfin watch.
The managed `Plembfin Up Next` playlist remains the exact writable mirror on every provider.

**Rejected:** Running a broad clear-progress command after the push, or toggling the predecessor
unwatched and watched. A position written by a real viewer is indistinguishable from a seed by
size alone, and clearing the Jellyfin Continue Watching feed would erase genuine part-watches.
Jellyfin's unwatch operation also resets `PlayCount` and `LastPlayedDate`; marking it watched again
replaces them with a count of one and a fresh date. Seed cleanup is therefore limited to positions
recorded in the seed ledger, and the ordering nudge is limited to a verified ready Next Up item
whose earlier released episodes are watched.

**Enforced by:** `PLEMBFIN_UP_NEXT_FEED_BY_PROVIDER` and
`isPlembfinPrimaryUpNextFeed` in `server/src/utils/upNextRepository.js`; the primary-feed filters
in `planUpNextProviderSync` and `buildUpNextProjection`; protected native-feed ids in
`syncUpNextToProviders`; Jellyfin Next Up refresh in `server/src/scheduled.js`; the partial
`updateJellyfinUserData` write and nudge echo marker in `server/src/utils/jellyfinClient.js` and
`server/src/utils/syncOrchestrator.js`; and `test/upNextProviderSync.test.js`,
`test/upNextQueue.test.js`.

### 26. Refresh every native Up Next rail from a watched predecessor; never seed resume progress
**Date:** 2026-09-13  |  **Status:** Active, supersedes the synthetic-position part of entries 21, 24, and 25; the managed playlist it refers to was removed by #28

**Context:** A calculated rail has no arbitrary "add" operation. The earlier implementation
worked around that by writing 6% progress, which required a ledger, provider-specific cleanup,
and special handling for Emby's short-lived playback session. It also made a queue card look
part-watched and could surface a synthetic session as Now Playing. The user-facing target remains
Plex Continue Watching, Emby Continue Watching, and Jellyfin Next Up.

**Decision:** For every ready episode in Plembfin Up Next, resolve the native series inventory,
verify that the target is released and unwatched, and require every earlier released episode to
be watched. Then refresh the provider's calculated rail from the immediately preceding watched
episode. Plex and Emby receive their native watched mark, with outbound echo markers protecting
Plembfin's canonical history. Jellyfin receives only a merged `LastPlayedDate` update, preserving
its play count, watched flag, and resume position. A genuine target resume position is never
overwritten. The managed `Plembfin Up Next` playlist remains the exact queue mirror.

The old ledger is retained only as an upgrade path: a clear-only migration removes positions
written by older builds, and no current sync writes a new synthetic position or opens a playback
session.

**Rejected:** Reusing the 6% marker, clearing all provider progress after every push, or toggling
the predecessor unwatched and watched. Those approaches either create false playback state,
discard genuine part-watches, or reset provider play counts and timestamps unnecessarily.

**Enforced by:** the provider-neutral native rail refresh in `server/src/utils/upNextProviderSync.js`,
the clear-only legacy migration in `server/src/utils/upNextRailSeed.js`, outbound playstate echo
markers in `server/src/utils/syncOrchestrator.js`, and the provider sync tests.

### 27. Preserve positive Up Next resume positions in the projection
**Date:** 2026-09-13  |  **Status:** Active, supersedes the projection masking described in entries 21 and 26

The native rail refresh no longer needs to create new synthetic resume positions. Existing provider
and canonical rows can therefore retain their positive positions in Plembfin's Up Next projection,
so the dashboard shows the same part-watched state as the media detail view. The seed ledger remains
available for ingestion guards and cleanup of legacy provider state; it is no longer consulted when
rendering an Up Next card.
### 28. The managed provider playlist is removed; the native rail refresh is the whole push
**Date:** 2026-09-14  |  **Status:** Active, supersedes the managed-playlist part of entries 19, 20, 25, and 26; its push-dismissal step is superseded by entry 36

**Context:** The `Plembfin Up Next` playlist was introduced (entry 19) because the native rails are
calculated and cannot be handed an arbitrary future item, so it was the only writable provider-side
representation of the queue. Entry 26 then made the rails genuinely controllable by restamping the
target's watched predecessor, and the playlist was kept alongside it as an exact mirror. Re-checking
what it still carried, against the code rather than the intent, found almost nothing:

- Movies enter Up Next only through a real resume position (`buildUpNextProjection` merges
  `canonicalResume`, `providerResume`, `providerNextUp`, and `localNextUp`; the last two are
  episode-only). A movie with a real position is already on Continue Watching by that position.
- A new season is fully covered by the rail refresh: the previous season's finale is the watched
  predecessor, so it passes every gate.
- A series opener cannot appear at all. `localNextUpCandidates` iterates `getCachedShows()`, which is
  built from `watch_history` episode rows, so a show that has never been watched is never a
  candidate.

What remained was a fallback for items the rail refresh reports as skipped or failed, queue ordering
beyond one episode per series, and an exact list on Jellyfin Next Up where stale entries cannot be
hidden. None of that justified writing a second, parallel list into three servers on every push.

**Decision:** Delete the managed playlist entirely. `syncUpNextToProviders` performs the feed read,
the dismissals, the known-progress replay, and the native rail refresh, and nothing else. The
provider clients lose their playlist create/read/add/remove helpers, which existed only for this.
`pushedProviders` is now the set of configured push providers whose rail refresh did not fail and
whose dismissals all succeeded, rather than the set whose playlist reconciled completely.

**Rejected:** Keeping the playlist behind its own opt-out setting. That preserves a redundant
representation, a second failure mode in the push summary, and roughly 260 lines plus fifteen
provider-client functions, for a fallback nobody asked for.

**Consequence to know:** nothing deletes a playlist an earlier build already created. An upgraded
installation keeps a stale `Plembfin Up Next` list in Plex, Emby, and Jellyfin until the user removes
it by hand. A one-shot cleanup was considered and left out deliberately: it would mean shipping
playlist-deletion calls to three providers in order to retire a feature, and a list the user may have
since edited or come to rely on is not Plembfin's to delete without being asked.

**Enforced by:** `syncUpNextToProviders` in `server/src/utils/upNextProviderSync.js`;
`test/upNextProviderSync.test.js`.

### 29. Queue Up Next provider reconciliation when the projection changes
**Date:** 2026-09-14  |  **Status:** Active

**Context:** The dashboard could show a newly added or changed Up Next item while the
provider's native rail stayed stale until the next scheduled catch-up or a manual header
push. A browser-only trigger would also fail when the dashboard was closed.

**Decision:** Queue a durable singleton `up_next_sync` job from canonical resume/watch
mutations, changed provider snapshots, changed projections, and dismissal changes. The
worker reads the shared Up Next snapshot at execution time (waiting for one deduplicated
build when history or the queue changed, rather than building a private copy) and pushes up to 100 items through
the configured native rails. A stable content/order fingerprint suppresses duplicate
pushes, and a mutation observed during a push requests one follow-up job. Provider feed
reads performed as part of that push opt out of the trigger, preventing a feedback loop.
The 15-minute scheduled feed refresh remains the external-change backstop, and disabling
Up Next sync prevents automatic provider writes.

**Rejected:** Triggering the push only from the dashboard. That depends on an open browser,
can miss queue changes received by webhook or another device, and makes provider state
depend on which page is currently open.

**Enforced by:** `upNextAutoSync.js`, the `up_next_sync` worker job, the queue invalidation
hooks in `dataRepo.js`, `upNextRepository.js`, `upNextDismissals.js`, and `upNextCache.js`,
and `test/upNextAutoSync.test.js` and `test/upNextAutoSyncSnapshot.test.js`.

### 30. Scope the historical watched-sync opt-out to Plex, and make a policy skip a reported outcome
**Date:** 2026-09-15  |  **Status:** Active

**Context:** Plembfin is the source of truth for watched state, and every provider is
supposed to end up agreeing with it. The providers are not equally capable of that. Trakt
keeps exact play dates and rewatch history. Emby accepts the original date through
`DatePlayed` on its mark-played endpoint, and Jellyfin through `datePlayed`. Plex has no
supported historical-date setter on its server API: `/:/scrobble` is the only watched-state
write available, and it always records the Plex server's own clock. A Trakt or Tautulli
import, a restore onto a new server, or a library-wide push therefore lands in Plex as a
flood of activity dated today. There is no way to make that date correct through a
supported API, so the only honest choices are to accept it or to skip the write.

**Decision:** One Plex-scoped setting, `tuning.plexHistoricalWatchedSync`, default on, that
governs only *historical* watched projections: imports, restores, backdated manual marks,
and library-wide pushes. It never gates a live watch, a **Now** manual mark, a per-item
Force Sync, or any unwatch. Turning it off never affects Emby, Jellyfin, or Trakt, which
keep receiving the original date. Intent is carried explicitly on the media payload
(`syncIntent`) and resolved in one place, `watchSyncPolicy.js`, which both
`syncOrchestrator.js` and the Plex adapter consult. A suppressed target is reported as
`skipped_by_policy` - a terminal, non-retryable outcome distinct from `failed`,
`unsupported`, and `already_matching` - so an import summary can say Plex was skipped by
the selected policy rather than reporting a silent success.

**Rejected:**

- *Inferring "historical" from an old timestamp.* A user can mark something watched today
  from the calendar picker, and an imported play can be from an hour ago. Guessing from the
  date would both block current actions and let imports through.
- *A global "disable history sync" switch.* Users would reasonably read that as stopping
  all history sync, and it would take Emby, Jellyfin, and Trakt down with a limitation only
  Plex has.
- *Making the setting default off to avoid the activity flood.* State consistency between
  Plembfin and Plex is the more common expectation; a Plex library that silently disagrees
  is the worse surprise. The flood is explained before an import and can be opted out of.
- *Working around the Plex limitation.* Editing the Plex database, moving the server or host
  clock, and using `/:/timeline` as a date setter are all explicitly out of bounds. The last
  is a playback timeline endpoint, not a historical watch-date API, and misusing it risks
  corrupting real playback state on the user's server.
- *Exempting a per-item Force Sync.* This was the original call and it was **wrong**; see
  the amendment below.

**Consequence to know:** with the setting off, a new Plex server will not receive older
watched history from Plembfin, and Plex badges and counts can disagree with Plembfin until
the user marks those items there. Existing Plex watch history is never removed or changed.

**Amendment, 16 September 2026 - off means off.** The first implementation exempted a
per-item Force Sync, on the reasoning that it was a targeted repair the user had just asked
for and was the escape hatch for items the policy leaves behind. The maintainer rejected
that: unchecking the setting means the user has decided historical watches should not reach
Plex *at all*, and only genuinely new watches should. An exemption that quietly pushes old
watches to Plex defeats the setting, and the setting itself - not a side door - is how a
user asks for their history to be pushed.

So `force_sync` now resolves to `historical`, and `syncCanonicalPlaystate` defaults to
`historical` rather than inheriting the `manual` source it rewrites onto the payload. Every
replay of a watch Plembfin already holds - Force Sync, availability repair, a webhook
reconcile of an older watch - is therefore gated. A caller restoring genuinely live state
passes an explicit `syncIntent: "live"`, which wins; the Plex adaptive poller's
transient-unwatch repair is the one such caller, because that watch just happened with
threshold playback evidence and Plex dropped it itself.

Without the `syncCanonicalPlaystate` default the setting would have been close to
decorative: the source rewrite to `"manual"` exempted every replay, so a library's worth of
history could still reach Plex through ordinary reconciliation after the user turned the
setting off. This was observed in testing before it was fixed.

**Enforced by:** `server/src/utils/watchSyncPolicy.js`, the target filter in
`syncMediaPlaystate`, the `syncCanonicalPlaystate` intent default, and the adapter guard in
`markPlexPlayed`; `test/historicalWatchSyncPolicy.test.js`.

### 31. An exact live-session completion may revive a manual unwatch; a provider watched flag may not
**Date:** 2026-09-19  |  **Status:** Active

**Context:** A manual unwatch in Plembfin used to be permanent against every provider
watched signal. That rule exists because providers report watched state that is not
evidence of a play: a generic played flag, a reconciliation echo, or a Trakt callback can
all arrive after the user deliberately cleared a watch, and letting them win put phantom
watches back. The rule was too broad in one case. While verifying the application-speed
plan, the user unwatched Ludwig episodes in Plembfin and then really watched them again in
Emby. The accepted live-session completions were recorded, but the canonical state stayed
unwatched, so a genuine later watch was lost.

**Decision:** A manual unwatch is superseded only by a media-server row that carries exact
live-session provenance (`ingest_path=live_session`, `event=playback.complete`,
`phase=completed`, `confidence=exact`), and only when **both** of its clocks are newer than
the unwatch: the provider's `source_timestamp` and Plembfin's own `created_at` for the row.
Every other provider watched signal stays subordinate to the manual unwatch and continues
to go to manual review.

**Stored source:** an explicit Plekt unwatch (bulk Mark unwatched, Clear progress, Up Next remove,
manual watch review dismissal) stores `playstate.last_source = "manual"`, set on the local media in
`applyUnwatchedTransition`; provider unwatches keep their provider. The Plex notification guard in
`playbackOutranksUnwatch` and the reconciliation snapshot (`plektUnwatch`) both read this value. Rows
written before this change are not migrated.

**Rejected:**

- *Keeping the unwatch absolute.* It drops real later watches, which the user then has to
  re-mark by hand, and it is the one place the live pipeline's exact threshold evidence
  was being ignored.
- *Comparing only the provider's `source_timestamp`.* The first implementation did this.
  It compared the media server's clock with Plembfin's, so a provider clock running ahead
  could revive an unwatch made after the playback really ended.
- *Comparing only Plembfin's receive time.* A late-ingested or replayed completion of an
  older playback would then revive an unwatch the user made after watching.
- *Accepting any media-server watched row that is newer.* That reintroduces the played-flag
  phantom watches this guard was written to stop.

**Enforced by:** `acceptedLiveWatchSourceTime` and `acceptedLiveWatchIsNewerThanManual` in
`canonicalTransitionIsNewer` (`server/src/utils/dataRepo.js`);
`test/mediaForceSyncCanonicalState.test.js` covers the accepted revival, the generic-flag
safeguard, the late replay, and the skewed provider clock.

### 32. Provider watched flags while locally unwatched enter review instead of disappearing
**Date:** 2026-09-19  |  **Status:** Active

**Context:** Plex library notifications and Emby/Jellyfin played-flag callbacks do not always
identify whether a person clicked Mark watched or whether the provider is replaying an older
state. The previous safeguard discarded generic flags while Plembfin was unwatched. That kept
stale echoes from resurrecting canonical history, but it also made a genuine provider-side
mark invisible to the user.

**Decision:** When the current watched-flag import policy requires review, a provider watched
flag is queued for Manual Watch review even while Plembfin is locally unwatched. It never writes
canonical watch history or propagates to another provider before the user confirms or dismisses
the review. The existing outbound-echo guard still drops Plembfin's own watched writes, and
non-review import modes retain their existing automatic policy.

**Rejected:** Silently discarding every generic flag while locally unwatched. It avoids stale
echoes at the cost of losing a user-visible provider action; review gives the user a safe,
recoverable decision boundary instead.

**Enforced by:** provider notification handling in `server/src/scheduler.js`, webhook handling
in `server/src/routes/sync.js`, and the scheduled provider-history paths in `server/src/scheduled.js`.

### 33. Rating conflicts on timestamp-less providers are decided by undelivered local intent, not scan time
**Date:** 2026-09-22  |  **Status:** Active

**Context:** Personal rating sync imports a change seen on any provider and fans it out to the
others (maintainer decision, 22 September 2026), unless the local value is genuinely newer. Trakt
reports a real `rated_at`; Plex, Emby, and Jellyfin report no rating-modified time. The first
correction used the scan's detection time as the remote change time for those three. In the
manual provider matrix that made any local edit made before the next scan lose to an older Plex
value: Plembfin took Plex's old value, fanned it out, and then Plex's own still-pending queue row
wrote the stale local value to Plex, leaving Plembfin and Plex permanently diverged. The same pass
found every delivered value being re-imported as a "remote change" on the next scan.

**Decision:** For Plex, Emby, and Jellyfin the local value is newer exactly when a local intent
for that provider is still undelivered (`pending`, `processing`, `failed`, `reauth_required`); that
provider alone is re-queued. When a remote value is accepted instead, the source provider's own
stale undelivered row is dropped. Trakt keeps the `rated_at` comparison. A remote value equal to
the last delivered one, with nothing different observed from that provider since the delivery,
is an echo and changes nothing.

**Rejected:** Detection time as a timestamp proxy (local can never win, and the provider diverges);
"local always wins" (a provider-side edit made after a delivered local edit would be reverted,
which the maintainer ruled out); importing echoes (redundant writes to every provider on every
change, and a reset of their retry backoff).

**Enforced by:** `applyRemoteObservation` in `server/src/utils/personalRatingSync.js`, with
`getOutstandingPersonalRatingIntent`/`supersedePersonalRatingIntent` in
`server/src/utils/personalRatingRepository.js`.

### 34. A resolved provider id always outranks the single-known-title-profile default
**Date:** 2026-09-22  |  **Status:** Active

**Context:** `canonicalizePlaybackProgressRecord` in `server/src/utils/dataRepo.js` folds a
resume event with no resolved identity onto the one show `watch_history` has already proven
for that title, so an id-less event still joins the right canonical row instead of forming a
duplicate cluster. Verified live in the Up Next manual provider matrix: a real Plex play of
the original "Scrubs" (2001, correctly resolved to `tt0285403` by Plex's own metadata) was
silently rewritten to `tt40197357` - "Scrubs (2026)" - because Jellyfin's own library has a
genuinely mismatched "Scrubs" entry, and that mismatch was the only "Scrubs" profile
`watch_history` had ever proven, from an earlier Emby-sourced watch. The single-profile
default treated its own guess as more authoritative than a fresh, provider-verified series
lookup for the specific event in hand.

**Decision:** The single-known-profile default is skipped when the incoming record carries a
TMDB or TVDB id (a provider's own series-level lookup succeeded for this event) and none of its
ids agree with the sole known profile; the record's own ids are kept, rather than treating
"only one profile has ever been seen" as proof it is correct. An IMDb-only record still folds
onto the profile: providers leak the episode's own IMDb id into that slot when their series
lookup misses (an Emby Ted Lasso S04E06 event carried only the episode id `tt38494472`), and
the first version of this entry, which trusted any disagreeing id, re-split those episodes
into duplicate rows (caught by `test/episodeIdentityRepair.test.js`, narrowed 2026-09-22).

**Rejected:** Always preferring the single known profile (the shipped behavior until this
entry - actively wrong whenever the one provider that established the profile has a mismatched
library entry, and the corruption is invisible until a differently-matched provider disagrees);
preferring whichever provider synced most recently (same failure, just relabeled - a later
correct sync would still lose to an earlier wrong one, and vice versa).

The same rule applies to the scheduled `repairEpisodeSeriesIdentity` job (`seriesIdsForRow`,
`sameProgressGroupRows`): verified live, the ingest kept the 2001 ids and the next repair tick
rekeyed the row onto the reboot profile. It only holds if the record reaches it with its series
ids, so the Plex/Emby/Jellyfin live-session stop and completion paths resolve them with
`withSeriesIdentity` like webhooks and Continue Watching do (added 2026-09-22).

**Enforced by:** `disagreesWithSoleProfile` and its callers `canonicalizePlaybackProgressRecord`,
`seriesIdsForRow`, and `sameProgressGroupRows` in `server/src/utils/dataRepo.js`. In the Up Next
projection (`server/src/utils/upNextService.js`, 2026-09-22): `canonicalIdsDisagreeWithShow`
keeps a disagreeing canonical row's own series ids (`seriesKeyedRowIds`), series-keyed playstate
rows also index their own identity, and provider feed episodes are stored with the series ids of
their native series handle (`withUpNextFeedSeriesIdentity` in `upNextRepository.js`), so the
title index no longer decides their show. Title and coordinate alias matching of episode
playstate and history rows (`setPlaystateForMediaIdentitySync`, `getPlaystateForMediaSync`,
`siblingWatchRowsFor`, `clearWatchHistoryForMediaIdentitySync`,
`findLatestWatchedByAnyMediaKeySync`, 2026-09-23) skips a row whose ids resolve to a different
proven series profile of the same title (`episodeRecordsNameDifferentShows`); ids proven for no
profile still converge by title, so rematch aliases fold as before, unless both records carry
TMDB and TVDB ids that both disagree and share no id (`unprovenSeriesIdsConflict`, 2026-09-23:
a UK "The Assembly" unplay superseded the Australian show's only watch).

### 35. Clear progress outranks an older provider position, and the automatic push re-checks it
**Date:** 2026-09-22  |  **Status:** Active

**Context:** Verified live in the Up Next manual provider matrix (step 2): after Clear progress
on Scrubs S01E04, the episode came back as a 245s resume card and every provider was set back
to 245s. Two paths did it. The projection let a provider resume row through whenever the
canonical state was `unwatched`, regardless of timestamps, so the providers' not-yet-refreshed
feed snapshot still produced a resume. And the automatic Up Next provider sync had built its
projection seconds before the clear, then pushed that stale 245s to every provider after it.

**Decision:** A provider resume observation is subject to the same timestamp rule as a canonical
row: an explicit watched/unwatched transition newer than the provider's last-played time blocks
it; only a genuinely newer play can start it again. A provider "resume" membership with no
position after an explicit unwatch (Plex keeps the cleared episode in Continue Watching as its
next episode) is shown as `next_up` from 0. The automatic sync skips its resume-position writes
when the data version moved after its projection was built, does not remember that run's
fingerprint, and reruns from fresh state.

**Rejected:** Keeping the unwatched bypass (it is what made a clear undo itself on every
provider); re-reading canonical state per pushed item (the data-version check covers every
canonical table in one comparison, and the rerun already exists).

**Enforced by:** the `providerResume` filter and the membership reclassification in
`buildUpNextProjection` (`server/src/utils/upNextService.js`); `isStale` in
`runAutomaticUpNextSync` (`upNextAutoSync.js`) and `propagateKnownProgress`
(`upNextProviderSync.js`). Tests: `test/upNextQueue.test.js` (cleared-episode cases) and
`test/upNextProviderSync.test.js` ("a stale automatic sync ...").

### 36. The Up Next push never hides a native rail item because Plembfin's queue lacks it
**Date:** 2026-09-23  |  **Status:** Active, supersedes the push-dismissal step of entries 25 and 28

**Context:** Reported as a major bug: items were disappearing from the Up Next sections of the
media apps. Since 4 September the push (automatic and header-button) read each native target rail
and hid every entry that was not in Plembfin's projection: `removeFromContinueWatching` on Plex,
`HideFromResume` on Emby. The projection is built from the last recorded feed snapshots and is
deliberately filtered (one card per show, no specials, local watched state, first-unwatched gating,
dismissals, shows never watched locally), and the automatic push runs after almost every queue
change. So anything Plembfin had not ingested yet (a show just started in the app, Plex's own next
episode) or had filtered out was hidden in the app. Both hides are sticky: the item stays hidden
until a new play. The `isStale` guard from entry 35 covered only resume-position writes, not these
hides.

**Decision:** The push only adds to native rails (predecessor refresh and known resume positions).
A native entry missing from the queue is reported as `retained` and left in place. An item leaves an
app's rail only as the direct result of the user's own Clear progress or Remove from up next action,
which already hides it on every provider at the moment of the action (`hideUpNextAcrossProviders`
in `routes/sync.js`).

**Rejected:** Keeping omission-based hides with narrower guards (build the projection after the
fresh feed read, skip hides when the data version moved). That still hides everything the projection
filters out on purpose, and the filters change often; a wrong hide costs the user an item they
cannot see or easily get back, while a stale extra entry costs nothing. Same principle as entry 1:
a missing item is not evidence.

**Consequence to know:** entries hidden by earlier builds are not restored; Plex and Emby show them
again after the next play. Stale entries the user never touched now stay on the app rails until the
app itself drops them or the user removes them.

**Enforced by:** `planUpNextProviderSync` and `syncUpNextToProviders` in
`server/src/utils/upNextProviderSync.js`; `test/upNextProviderSync.test.js` ("pushing the merged Up
Next rail never hides native entries missing from Plembfin's queue").

### 37. The Up Next rail refresh re-reads the predecessor's canonical state around each restamp
**Date:** 2026-09-23  |  **Status:** Active

**Context:** Up Next manual matrix step 6: after Mark unwatched on Scot Squad S01E02, Plembfin
re-marked it played on Jellyfin with its old watch date (defect O). The native rail refresh had
picked S01E02 as the watched predecessor of the next-up S01E03 from a queue and a provider
inventory read before the unwatch, then restamped it (unplayed, then played) after the unwatch.

**Decision:** Before each restamp, a predecessor whose canonical `playstate` is `unwatched` is
skipped. After a restamp, if it has become `unwatched` in the meantime, the unplayed mark is sent
again.

**Rejected:** The entry 35 data-version `isStale` check. Playback-progress writes also move the
data version, so during any active playback the rail refresh would keep standing down; and the
rerun it triggers does not undo a restamp already made (the rerun sees the target as watched on the
provider and skips it, so the phantom watch stays).

**Enforced by:** `canonicalPredecessorUnwatched` in `refreshProviderRail`
(`server/src/utils/upNextProviderSync.js`); `test/upNextProviderSync.test.js` ("the native rail
refresh never restamps a predecessor Plembfin has as unwatched", "an unwatch that lands during the
rail restamp is sent to the provider again").

### 38. Rail refresh callbacks are consumed by provider item id, whatever the canonical state
**Date:** 2026-09-23  |  **Status:** Active

**Context:** Ted Lasso S04E03 sat in Up Next behind a watched S04E04 (defect AG). The Emby rail
refresh restamped S04E04, then S04E03, as predecessors. Their `item.markunplayed` callbacks
carried Plembfin's own unplayed mark, but the generic echo check lets an unplayed callback through
whenever the playstate row it resolves is not `watched`, so a real user unwatch is not swallowed by
an old marker. The webhook resolved the series-keyed rows (an older explicit unwatch), while the
refresh had read the newer watch stored under leaked episode-level ids. The echoes were applied as
user unwatches and deleted a real Emby watch from history. Entry 37's "re-send the unwatch" step
then re-sent the unplay to Emby, because canonical state now read unwatched.

**Decision:** The refresh records a short-lived marker keyed by the predecessor's provider item id
only (no title or provider-id keys, so a same-title show's episode at the same coordinate is never
covered). For 2 minutes, an Emby or Jellyfin unplayed or played-flag callback for that item is
consumed before any canonical lookup. A genuine user unwatch of that exact predecessor inside those
2 minutes is lost; that trade is accepted because the alternative deleted history.

**Rejected:** Making the webhook and the refresh read the same playstate row. Which row wins
depends on id resolution (leaked episode ids, title aliases, series ids), and any remaining split
would let the echo through again.

**Enforced by:** `recordOutboundRailRefresh` / `isRecentOutboundRailRefresh`
(`server/src/utils/syncOrchestrator.js`), the webhook guard in `handleWebhook`
(`server/src/routes/sync.js`); `test/webhookContentType.test.js` ("a native rail refresh callback
never unwatches or deletes watch history").

### 39. A manual watch review that local state already answers is closed, not hidden
**Date:** 2026-09-24  |  **Status:** Active

**Context:** The review listing filtered out reviews whose item Plembfin already had watched (or
had already unwatched) but left them `pending`. They stayed invisible in the database: 549 pending
rows on 24 September 2026, of which the page showed one. Review `499b5d89` (Marshals S01E02) was
one of them.

**Decision:** When the listing finds a review that local state already answers (the same
`reviewIsAlreadyWatched` rules that used to hide it), it sets the review to `dismissed` with
`decision_mode` `resolved_by_local_state`. This changes the status only. Nothing is written to
history and nothing is sent to a provider. The same provider snapshot stays suppressed, and a
changed snapshot can queue a fresh review. Separately, a Plex/Emby/Jellyfin library import no
longer queues a review for an item Plembfin already has watched (`libraryHistoryDecision`).
Decision 32 still holds for locally unwatched items.

**Rejected:** *Hiding them.* Hidden pending rows pile up without limit, and the counts disagree with
what the user can act on. *Dismissing them through the normal dismiss path.* That path is a
Plembfin-wide unwatch and would unmark watched items on every provider.

**Enforced by:** `listPendingManualWatchReviews` (`server/src/utils/manualWatchReview.js`) and
`libraryHistoryDecision` (`server/src/utils/recentWatchImport.js`). Tests: `test/manualWatchReview.test.js`
("pending reviews are hidden after the item becomes canonically watched") and
`test/scheduledLibraryHistoryAuthority.test.js`.

### 40. An ambiguous Emby/Jellyfin title search writes to nothing, not to every match
**Date:** 2026-09-24  |  **Status:** Active

**Context:** When an episode or movie carries no id its Emby or Jellyfin library can resolve (an
Emby review carries only the episode's own ids, a Plex review none), the client falls back to a
title search and writes to every title match. On 24 September 2026 a "Scrubs" (2001) S01E03
dismissal also marked "Scrubs (2026)" S01E03 unplayed on Emby, and an S01E04 restore wrote both
series on Emby and Jellyfin. Jellyfin names both series plain "Scrubs"; Emby names the revival
"Scrubs (2026)", and its search did not return `ProductionYear`, so even a request titled
"Scrubs (2026)" matched the 2001 series.

**Decision:** When the title matches include two items whose provider ids or years disagree, the
search returns nothing, so the write reports `not_found`. Matches that agree (one series in two
libraries) still all count. A year or the series' own ids still pick exactly one item: the search
now leaves the year out of the search term, and Emby asks for `ProductionYear` so the year check
works.

**Rejected:** *Writing to every match* (the old behavior): it marks the wrong show, a phantom
watch or unwatch that then spreads. *Picking the match whose name has no year:* Jellyfin names
both "Scrubs", so there is nothing to pick by.

**Enforced by:** `titleMatchNamesSeveralItems` in `server/src/utils/embyClient.js` and
`server/src/utils/jellyfinClient.js`; `test/sameTitleSeriesSearchFallback.test.js` ("an ambiguous
title with no year or show id writes to neither same-title series").

### 41. The automatic retry resends to Trakt only after a transient failure, and checks history first
**Date:** 2026-09-29  |  **Status:** Active

**Context:** The background retry queue covered only Plex, Emby and Jellyfin, so a Trakt write
that failed for a temporary reason (429, a Trakt server error, a timeout, a dropped connection)
stayed failed until someone pressed Retry. The local data held three 429 failures from 12
September that were never retried. Trakt's `/sync/history` adds a play on every call, and a
timeout or 5xx does not prove Trakt did not write it.

**Decision (user, 29 September 2026):** Trakt joins the queue, with the same backoff and
10-attempt cap, but only when its telemetry line is an error whose text shows a 429, a 5xx, a
timeout, or a connection failure, and only while Trakt is connected. Before re-adding a watched
play, the retry reads Trakt's history for that item within one minute of the row's
`watched_at`; if the play is there, the row is marked synced and nothing is written.

**Rejected:** *Retrying every Trakt error:* `not_found` never succeeds and would burn ten
attempts per show Trakt does not carry. *Resending without the history check:* a timeout after
Trakt accepted the write would add a duplicate play, the same kind of damage as the
2026-08-19 rewatch flood.

**Enforced by:** `traktNeedsRetry` in `server/src/utils/syncDispatchQueue.js`, `findExistingTraktPlay` in
`server/src/utils/trackerDispatcher.js`; `test/pendingManualDispatchTraktRetry.test.js`.

### 42. Paused in the credits then closed is a finished play; a Plex rating is not a play
**Date:** 2026-09-29  |  **Status:** Active

**Context:** The core-sync-health audit found two opposite errors. The live poller never
completed a session it last saw paused, so pausing at 95% in the credits and closing the player
recorded nothing unless a webhook arrived. Plex's `user.playrate` (a rating) was in the list of
completed events, so rating a title recorded a watch dated now and sent it to every target and
Trakt.

**Decision (user, 29 September 2026):** Since paused sessions stay live (entry 13), one that
disappears was closed. It completes when its paused position is at or past the watched threshold
and the row is fresh (seen within five minutes); below the threshold it never does.
`user.playrate` is ignored entirely.

**Rejected:** *Leaving paused completion to webhooks only:* Emby and Jellyfin without the webhook
plugin would never record that play. *Sending a Plex rating to Manual Watch review:* it carries
no playback evidence to review.

**Enforced by:** `canInferLiveSessionCompletion` in `server/src/utils/liveSessions.js` and
`PLEX_COMPLETE_EVENTS` in `server/src/utils/parsers.js`; `test/livePollerCompletion.test.js`,
`test/liveSessions.test.js`, `test/parsers.test.js`.

### 43. Force to main approves the release candidate before website review
**Date:** 2026-09-30  |  **Status:** Active

**Context:** The previous order reviewed the website on `develop` before pinning and approving
the alpha build. Since `develop` can contain application changes that are not in alpha, its
pages and screenshots could describe behavior that would not ship. Website work could also be
wasted if the changelog or release build was then changed or declined.

**Decision (user, 30 September 2026):** Pin alpha, preview the release entry, start that exact
build, and obtain approval of both the changelog and running candidate before phase A. Review
and capture the website against that candidate in phases A/B/C, then carry the reviewed
website from local `develop` into the same pinned alpha release before promotion and final
review.

**Rejected:** *Review the website first against `develop`*: that build can be ahead of alpha,
so the public documentation can claim unreleased behavior and screenshots may be stale at the
moment of release. Release-first review ties every website change to the source the user
approved.


### 44. Plekt keeps legacy identifiers to preserve existing installs
**Date:** 2026-10-09  |  **Status:** Active

**Context:** Changing the product name can reset an install if database paths,
credential keys, cookies, provider identities or backup formats are renamed without
compatibility. Existing users must keep their state after changing only the image.

**Decision:** Rename visible copy to Plekt. Accept both environment-variable and
webhook-secret header names, preferring nonblank new values. Keep existing
`plembfin.db` databases, backup folders, cookies, browser storage keys, provider
device ids, persisted source values and legacy API routes. New databases and backups
use Plekt names; old backups still restore, list and prune. New backup output is not
restorable on older builds. Existing provider connections keep their old display
name; fresh connections announce Plekt. The Windows installer retains its AppId and
migrates the service/data folder with conflict checks; actual upgrade verification
is still pending. New Unraid installs use `/mnt/user/appdata/plekt`; old paths stay.
Publish both old image names for at least six months after the rebrand release.

### 45. Large provider rating drops require review before clearing ratings
**Date:** 2026-10-16 | **Status:** Active

**Context:** A valid but shrunken provider scan can follow a lost library mount or changed
permissions. Treating all missing ratings as intentional removals can delete Plekt ratings
and fan those clears out to every connected provider.

**Decision (user, 16 October 2026):** Hold a scan when at least two ratings and more than
20% of the prior rated provider baseline disappear. Keep a persistent warning with the
missing titles. Approval rechecks the exact removal set; dismissal keeps ratings and the
baseline. Malformed/partial scans cannot clear missing ratings. Later scans cannot bypass
an unresolved hold. On 5 November 2026 the user extended this to an entirely empty
snapshot even when only one prior rating exists; ordinary single-item removals from
nonempty snapshots still reconcile normally.

**Rejected:** Clearing every missing item automatically risks irreversible propagation.
Holding every individual clear adds friction to ordinary rating edits; a 50% threshold
allows substantial loss before review.

**Enforced by:** `personalRatingSync.js`, `ratingSnapshotSafety.js`, provider adapters,
and `test/ratingSnapshotSafety.test.js`.

### 46. Recover stale restore fences while retaining the failure notice
**Date:** 2026-10-16 | **Status:** Active

**Context:** A failed restore retained its automated-write fence for hours and blocked
playback tracking. Clearing the stale owner alone could erase the error that explains it.

**Decision (user, 16 October 2026):** Recover after a three-minute stale heartbeat,
rechecking owner and heartbeat inside the transaction. Keep the original failure visible
until dismissed with Clear Status. Blocked automated writes return HTTP 409 with
`RESTORE_ACTIVE` and an explanation. Direct manual watched-status edits remain allowed,
with deferred propagation recorded for retry after recovery.

**Rejected:** A fence that requires manual clearing can freeze playback indefinitely;
a generic 500 hides a known, temporary restore conflict. Automatic error dismissal hides
an unresolved failure from the administrator.

**Enforced by:** scheduler stale recovery, `configStore.js`, `restoreFailureNotice.js`,
restore write guards and HTTP handlers; `staleRestoreScheduler.test.js` and
`restoreConflictResponses.test.js`.

**Rejected:** A global identifier rename: it can make history disappear, invalidate
credentials or webhooks, orphan backups and register a second Windows service.
Compatibility is established before display changes; real upgrades run against
copies of old data. This work is local preparation and does not authorize publishing.


### 47. The candidate build defers the website guide gate to the final promotion
**Date:** 2026-10-16  |  **Status:** Active

**Context:** The website content-impact gate in `promote-alpha-to-main.js --confirm` checks that
each guide the release needs has changed in the website tree being released. The candidate's
`--confirm` runs before the reviewed website is carried in from `develop`, so it refused every
release that needed a guide update (v2.1.0 needed new settings guides in `app-surface.json`).

**Decision:** The disposable candidate's `--confirm` passes `--defer-website-gate`, which reports
the outstanding guides and continues. The final `--confirm` on the carried release enforces the
gate with no flag. The website tree is reviewed in phase A, carried in step 5, and checked at the
final promotion before anything is written.

**Rejected:** *Keep the gate on the candidate build*: it can never pass before the review, so it
blocks every release that needs a guide. *Review the guides on `develop` before the candidate*:
that reintroduces the ordering decision 43 rejected. *Remove the gate*: it is the check that stops
a release shipping a stale guide.

**Enforced by:** `promoteAlphaToMain` `deferWebsiteGate` option; `test/promoteAlphaToMainPreview.test.js`.

---

### 48. Translated-show replacement preserves Trakt-only plays
**Date:** 2026-10-17 | **Status:** Active

**Context:** Clearing all plays at old and new episode numbers deleted Trakt history absent
from Plekt. A live test also showed that an append can replace an existing date when the
Trakt account disables multiple plays; the API settings response does not expose that flag.

**Decision:** Keep Trakt-only plays on their current canonical episodes, including overlapping
old/new numbers (user choice, 17 October). Add and verify missing target plays before removing
only exact, uniquely matched old history IDs. Refuse occupied target conflicts before writing.
Ambiguous imported rows remain for review. Outbound writes never advance the inbound cursor.

**Rejected:** Clearing whole episode coordinates and rebuilding only Plekt's subset loses
independent history. Translating Trakt-only plays guesses their numbering. Trying an append
at an occupied target can change a date before preservation can be checked.

**Enforced by:** `showTraktReplace.js`, `showTraktHistorySafety.js`, and their regression tests.

---

### 49. Known main security alerts stay visible as push notes pending rescan
**Date:** 2026-10-17 | **Status:** Superseded by #50

**Context:** Three open alerts refer to exact findings already reviewed in the pending
source: CodeQL #64 is the old `main` instance fixed by the rail image-source allow-list;
Dependabot #15 and #17 are unpatched advisories in Devvit's tooling dependency tree.
Blocking these known alerts on every push would delay the reviewed fixes, while dismissing
them would hide their status.

**Decision (user, 17 October 2026):** Keep these three alerts visible as precheck notes
while their exact fingerprints match and the corresponding fix remains present. Move
`devvit` to development dependencies. Do not dismiss the GitHub alerts. Continue blocking
any other high/critical or changed-file alert, and block if an allow-listed alert's
fingerprint changes or its fix is missing.

**Rejected:** Blocking these unchanged findings ignores the reviewed fix and user-approved
handling. Dismissing them loses the visible signal before GitHub's scan updates.

**Enforced by:** `knownSecurityAlertNote()` in `scripts/workflow-check.js`, its fingerprint
tests, and the push precheck.

---

### 50. Retire the Reddit release app from the repository
**Date:** 2026-10-19 | **Status:** Active

**Context:** The legacy Devvit installation continued posting stale legacy-branded release
announcements. The app also brought unpatched tooling advisories; #15 is now auto-dismissed
while #17 remains open against the default branch's old lockfile.

**Decision (user, 19 October 2026):** Remove the Devvit implementation and dependency
lock from the repository. Keep the README, privacy policy and terms at their existing paths
for possible external listing links. Do not dismiss #17; keep its exact fingerprint as a
temporary push note only while the source is absent and GitHub still reports the default-
branch finding. Retain the independent CodeQL #64 note until the next main scan. The r/plembfin
installation was removed on 19 October 2026; a CLI recheck confirmed no apps remained installed
there. The app listing was not archived and other community installations were not changed.

**Rejected:** Continuing to ship a bot that posts with outdated branding leaves the current
failure in place. Dismissing the dependency alert hides the signal before GitHub processes
the default-branch source removal.

**Update (user, 21 October 2026):** the same rule now covers fixes that are on develop and
waiting for Force to main. Dependabot #18, #19 and #20 (vite in `website/package-lock.json`) and
CodeQL #49 (stack trace exposure through the Trakt replace route) are push notes only while their
exact fingerprints match and each fix is still present (vite 8.3.3 or later in the website lockfile;
the route's generic failure message). None of them is dismissed.

**Update (user, 26 October 2026):** keep verified develop fixes as exact-fingerprint push notes
until the next main scan. CodeQL #49 now tracks the current main instance at `ef11918693f1` and
the fixed restore-conflict response. Dependabot #22, #24, #26, #28, #30, #31 and #32 are advisories
against the retired Reddit app lockfile; #29 is fixed by `ip-address` 10.7.5 in develop, and #33
is fixed by Astro 7.4.1 in the website lockfile. Do not dismiss these alerts. The push precheck
must require the exact alert identity and verify the corresponding fix remains present.

**Enforced by:** `reddit-app/README.md`, `knownSecurityAlertNote()` and the push precheck in
`scripts/workflow-check.js`.

---

### 51. A stored Emby resume position lifts Emby's Hide from Resume flag
**Date:** 2026-10-21 | **Status:** Active

**Context:** Emby keeps its Hide from Resume flag through UserData position writes. An item hidden
by the pre-23-September push (entry 36) took every later Plekt resume write, stayed resumable, and
never came back to Continue Watching. The Up Next push guard reads Emby's native Resume rail, so it
never saw the position as held and rewrote the item to Emby on every run (step 61, proven live on
Emby 4.10.1).

**Decision:** `setEmbyProgress` sends `HideFromResume?Hide=false` after every successful write with
a position above zero. A known resume position comes from a play, and entry 36 says a hide lasts
only until a new play. The unhide is best effort: a failure is logged as "Emby resume unhide failed"
and the position write still counts as done. Position clears never unhide.

**Rejected:** Leaving the flag alone and waiting for the next play inside Emby. Items hidden by old
builds would stay off the rail while Plekt kept rewriting them, and the user has no visible way to
tell why. Unhiding only from a dedicated repair pass was also rejected: it would need its own
trigger and would miss items hidden later by any other client. Failing the write when the unhide
fails would turn a cosmetic problem into a sync failure on servers without the endpoint.

**Consequence to know:** a user's own Remove from up next on Emby lasts until Plekt next stores a
resume position for that item from any provider, which is the same "until a new play" rule.

**Enforced by:** `showEmbyInResume` and `setEmbyProgress` in `server/src/utils/embyClient.js`;
`test/embyProgress.test.js` (write unhides after storing; clear does not; failed unhide keeps the
write).

### 52. A tracker's automatic unwatch reaches every other tracker
**Date:** 2026-10-21 | **Status:** Active

**Context:** When a tracker's watched snapshot stops listing an item, Plekt infers an automatic
unwatch. It already reaches Plex, Emby and Jellyfin. With more than one tracker connected (Simkl
after Trakt), the open question was whether it also removes the play from the other trackers,
where removal also deletes the remote play's date and rewatch count.

**Decision:** The user chose "if it's unwatched on one it should be on all". Once the tracker's
missing-item confirmation wait (`partitionPendingTrackerUnwatches`) and the automatic-unwatch
burst guard (15 per 5 minutes in `watchStateTransitions.js`) pass, the unwatch fans out to every
media server and every other connected tracker, like a media-server unwatch.

**Rejected:** The earlier design kept automatic unwatches away from other trackers, held them in
a `tracker_reconciliation_holds` table for 30 minutes and then asked in Sync Attention. Rejected
for one consistent rule. Fan-out with review only when two or more other trackers still hold the
item watched was also rejected.

**Consequence to know:** a provider glitch that passes both guards also erases history on the
other trackers, and Plekt does not restore it automatically. Do not weaken either guard without
revisiting this entry.

**Enforced by:** `applyUnwatchedTransition` in `server/src/utils/watchStateTransitions.js` and the
tracker poll in `server/src/utils/trackerSync.js`; design record in the external tracker
connections plan.

### 53. Onboarding tracker imports share one wait before server pulls
**Date:** 2026-10-21 | **Status:** Active

**Context:** Tracker history supplies earlier watched dates for media-server imports. Several
connected trackers must settle before those pulls can use all the available date anchors.

**Decision:** Run chosen tracker baselines in parallel, with independent reconcile passes and
progress. Media-server pulls wait for all importing trackers under one shared 30-minute cap.
After the cap, server pulls proceed using the dates already available.

**Rejected:** Sequential baselines or a separate 30-minute wait for each provider. Three trackers
could otherwise leave first run waiting for 90 minutes, and one slow tracker would delay the rest.

**Enforced by:** `trackerGateDecision`, `startServerImport` and `reconcileTrackerUntilSettled` in
`server/src/utils/onboardingImportCoordinator.js`; `test/onboardingImportRecovery.test.js`.

### 54. Netflix import: a reported title with ten times the votes may pick a same-named match
**Date:** 2026-10-24 | **Status:** Active

**Context:** After the hard-fact rules (show structure, film runtime against the bookmark,
release before the watch), about 200 rows of a large Netflix history still had several TMDB
titles of the same name. Most were Netflix originals or well-known licensed films beside obscure
namesakes, and popularity had never been allowed to choose a match.

**Decision:** "Netflix title + clear winner" (user decision). Auto-match only when exactly one
remaining candidate fits an official Netflix report entry under its own title (a `(1999)` label
or Netflix's premiere year agreeing within a year; an undated entry fits every namesake, so it
singles out nothing) and that candidate has at least 50 TMDB votes and ten times the votes of
every other remaining candidate. Everything else stays in review. A hand audit of 58 such
titles found no wrong match.

**Rejected:** Popularity alone (a remake or namesake can be the one watched, and accuracy beats
completeness); report presence alone (an undated report title does not say which namesake it
is); leaving every same-name row in review (about 70 more rows for each large history with no
new risk shown in the audit).

**Enforced by:** `clearReportedWinner` in `server/src/utils/netflixImport.js`,
`reportedCandidates` in `server/src/utils/netflixCatalogue.js`, and the clear-winner tests in
`test/netflixCatalogueMatching.test.js`.

### 55. Netflix import: a renumbered Netflix season may map to one other TMDB season
**Date:** 2026-10-24 | **Status:** Active (relaxes the explicit-season rule in docs/settings.md)

**Context:** Netflix numbers some children's shows' seasons differently from TMDB. Mako Mermaids'
Netflix seasons 2 and 3 are both TMDB season 2 and its Netflix season 4 is TMDB season 3;
Justin Time GO! season 1 is TMDB season 3. An explicit Netflix season label had ruled out every
episode in another season, so about 160 rows of one history stayed in review.

**Decision:** "Learn the season map" (user decision). A Netflix season maps to another TMDB
season only when at least three of its distinct titles (every segment of a combined row) each
name exactly one TMDB episode across the whole show, all in that one season, and none of its
titles names an episode in the labelled season. Rows that missed are then matched by title
inside the mapped season only; Netflix's own episode numbers are not used there because they
follow Netflix's numbering. A hand audit of the Mako Mermaids and Justin Time GO! rows found no
wrong match.

**Rejected:** Accepting any title unique across the show regardless of its season (repeated
titles such as "The Siren", in two TMDB seasons, stay unresolved and one stray title would be
enough); copying Netflix season or episode numbers (decision record in the Netflix plan: no
sequence guessing); leaving every renumbered row in review.

**Amended 2026-10-24 (user decision, kids' episode misses):** Dora the Explorer's Netflix
seasons scatter across several TMDB seasons, so no three titles agree on one. A single title
may now match in another season without a map, but more narrowly than the rejected "any unique
title": TMDB must have the labelled season, nothing in it may match even loosely (leading
article, filler words, `Pt.`/`Part`, `&`/`and`, show prefix), and the title must name exactly
one episode across the show both exactly and loosely ("The Siren" and Fireman Sam's "When Fools
Rush In" still stay in review). A season 0 special that is the show's only loose hit is accepted
the same way. These matches never seed neighbour gap fill.

**Enforced by:** `learnedNetflixSeason` and `looseEpisodeMatch` in
`server/src/utils/netflixEpisodes.js` and the renumbered-season and single-title-miss tests in
`test/netflixImport.test.js`.

### 63. Keep Simkl baseline review evidence out of persistent Sync Attention
**Date:** 2026-10-28 | **Status:** Active

**Context:** A first Simkl snapshot can retain dozens of ambiguous historical observations for
an explicit full-sync preview. Showing every retained row as a persistent attention warning
made a successful baseline look like dozens of new unresolved sync failures. The rows still
matter to full-sync planning because they prevent unsafe imports or duplicate sends.

**Decision:** Retain baseline review rows and their safety guards, but do not project them into
Sync Attention. New unsafe observations from later activity deltas remain actionable there.
Existing review rows are treated as baseline evidence on migration; full-sync preview continues
to include them. A Simkl write rejected by local preflight is labelled as not sent, while
uncertain transport outcomes keep the duplicate-protection warning.

**Rejected:** Deleting or dismissing baseline rows, because that would remove evidence used to
hold unsafe full-sync items; keeping one warning per baseline row, because users must not triage
a large historical batch before ordinary sync status can be clear.

**Enforced by:** `attention_required` in `tracker_observations`,
`simklObservationAttentionItems` in `server/src/utils/trackers/simklObservations.js`, and
`test/simklPersistence.test.js`.

### 64. A provider played flag never overrides a newer local unwatch, even when its date looks newer
**Date:** 2026-10-29 | **Status:** Active

**Context:** A reporter's manually marked Emby episodes (Untamed S01E01 and S01E02) stayed "Mark watched" in Plekt. It was reproduced on the test Emby: with the Emby webhook not delivering and "Mark as watched now" set, the 15 minute library scan skips an episode Plekt holds as `unwatched` (`shouldSkipLibraryHistoryImport`), however it was marked in Emby. The most likely cause is the reporter's Emby webhook not sending "Mark played", a setup gap. The tempting fix was to let the scan import a provider mark over an older unwatch when Emby's `LastPlayedDate` is newer than the time Plekt recorded the unwatch.

**Decision:** Do not build that rule, now or later. The scan keeps skipping a provider played flag while Plekt holds the item as unwatched (outside the 5 minute guard). A missed manual mark is handled by making the webhook setup visible, with the webhook delivery test (Settings > Webhooks), not by trusting the scan.

**Rejected:** Importing over `unwatched` when the provider date is newer. A provider date is not proof of a play: marks can be undated (a mark on a series writes none to its episodes), clocks and restores can make a stale flag look new, and a wrong import writes a phantom watch that then syncs to Plex, Jellyfin, Trakt and Simkl (the 19 August 2026 rewatch flood). A missed watch is recoverable by hand; a phantom watch on external trackers is not.

**Enforced by:** `libraryHistoryDecision` and `shouldSkipLibraryHistoryImport` in `server/src/utils/recentWatchImport.js`, and the "non-review modes keep their existing automatic policy" clause of entry 32. `plan/active/emby-reporter-feedback/step9-manual-played-missed.md` records the reproduction.

### 65. Up Next paints its last confirmed cards on reload, as checking

**Date:** 2026-11-05 | **Status:** Active

**Context:** On 20 October 2026 (`8f4866a5c`) the browser-local Up Next copy was removed so the first paint never showed a stale list, for example a card cleared on a phone. Since then every page reload showed loading tiles until `/api/up-next` answered. The user asked for the rail to keep showing content until changes are detected, knowing the October reason.

**Decision:** A reload paints the last cards the server confirmed, saved per signed-in user and per open dashboard (`activeUser`), marked as checking, and always reads the server; its reply replaces them and removed cards slide out. Only confirmed cards are saved (no in-flight saves or removals), at most 30, for 14 days.

**Rejected:** Keeping loading tiles on every reload (the user preferred content). Bringing back the old cache as it was: it could skip the server read for a recent copy and showed its cards as final.

**Enforced by:** `applyUpNextSnapshot` and `rememberUpNextSnapshot` in `public/modules/up-next.js`; `test/upNextResetReissue.test.js` (saved cards paint as checking, the server reply wins, another dashboard's or an expired save never paints).

### 66. Clearing a part watched item is an unwatch, but only when that server held the position

**Date:** 2026-11-08 | **Status:** Active

**Context:** Clearing a resume position in Plex (Mark as Watched, then Mark as Unwatched) produced an unplayed notification that was dropped because Plekt held no watch record, only a resume position. Emby and Jellyfin kept their position and the next resume scan pushed it back to Plex, so the clear never stuck (reported on All Quiet on the Western Front).

**Decision:** An unplayed callback from Plex, Emby or Jellyfin counts as an unwatch when Plekt holds a resume position that server reported or was given (stored source, or a successful progress push in the dispatch telemetry), or a provider watched flag still waiting in manual watch review. The unwatch is forced so it reaches the other servers even when the local state already reads unwatched, and the pending review is dismissed.

**Rejected:** Treating every unplayed callback as an unwatch (a newly added library item also arrives unplayed and would push an unwatch to every target for something nobody watched). Treating any stored position as evidence (a position only another server holds, or one Plex never received, says nothing about Plex). Letting an old imported watch row block the forced unwatch (Trakt and Simkl imports leave such rows under items whose canonical state is already unwatched).

The per-minute Plex fallback also checks pending Plex watched-flag reviews by exact source ratingKey. A live unplayed item with no resume position supersedes its pending flag even if no usable notification arrives. Reviews from another provider, source-mismatch reviews, missing items, and items still watched or resumed are not evidence of a Plex clear. Existing outbound-echo, restore and automatic-unwatch burst guards still apply.

**Enforced by:** `plexUnplayedHasWatchEvidence`, `plexUnplayedIsPartWatchedClear`, `embyLikeUnplayedIsPartWatchedClear` and `providerHeldStoredResume` in `server/src/utils/plexWatchstate.js`; their callers in `server/src/scheduler.js` and the unplayed phase of `handleWebhook` in `server/src/routes/sync.js`; `checkPlexUnwatchedStatus` in `server/src/utils/unwatchedStatusPoll.js`; `test/plexWatchstate.test.js` and `test/plexPendingReviewUnwatch.test.js`.

### 67. Mirror requires a per-app preview and protects newly observed rail items

**Date:** 2026-11-18  |  **Status:** Active

Default Up Next pushes retain the add-only rule in decision 36. Mirror is the opt-in
exception for Plex and Emby. It requires a preview for the connected account and hides
only previously ingested items that are actively excluded by Plekt. Incomplete feed reads,
new observations within 30 minutes, changed playback progress and ambiguous rewatch lanes
prevent hides. Mirror restamps eligible visible episodes when their order changes.
Jellyfin receives date-only ordering writes. Broad omission-based hiding would remove
native rail items Plekt had never ingested or could not classify.

The settings preview and `server/src/utils/upNextMirror.js` implement these rules.

**Amended 2026-12-30 (user decision, bug item 155):** each app's main server has its own Mirror switch,
which comes before the app-wide `upNextSync.mirror`. Earlier versions saved that switch without using it.
Such a saved switch stays on but does nothing until its preview is accepted, and the settings say so.
Every field that can switch Mirror on needs the preview token, and switching it off ends any
stored approval. For a linked server the approval belongs to the connection, the server's own ID and the
account, so it survives Plekt moving to another address of the same server. A server entered by hand has no
proven ID, so its approval stays tied to the address. Approvals saved in the older, address-based form are
still accepted for that address, or for another known address of the same linked Plex server.
Extra servers and Plex shares have no switch, because Plekt never sends Up Next to them.

### 68. Remote backup destinations are shared, with a fixed folder per user

**Date:** 2026-11-30  |  **Status:** Active

With added users, the install administrator sets up remote backup destinations and the
watch-history schedule once; every user backs up into their own folder of each destination,
and retention and restore lists see only that folder. Per-user destinations were rejected:
each user would need their own cloud account and credentials. A folder name is fixed at the
user's first remote backup and never reused (a root registry), so a rename or a new user with
an old name can never list, restore or prune another person's backups. Files from before
per-user folders are not moved: moving needs a download, upload and delete per file on every
adapter, and a half-finished move could lose backups. They stay visible to the install
administrator and age out through the administrator's retention. Users given Make admin are
not the install administrator and get the status-only view. Encrypted full backups stay with
the install administrator (decision of the 5 November 2026 app audit).

`server/src/utils/sharedBackupScope.js`, `server/src/routes/watchBackupAccess.js` and
`destinationWithSubfolder` in `server/src/utils/backupDestinations/index.js` implement this.

### 69. A Tautulli play settles a pending Plex watch review

**Date:** 2026-12-01  |  **Status:** Active

A Plex watched flag alone stays in Manual Watch review (decision 32), but a Tautulli
history row is a logged playback session that Tautulli marks watched only past its own
threshold, so it is play evidence. When the administrator's Tautulli watches the user's
Plex server and has a completed row for the review's exact ratingKey by the user's exact
Plex account ID (Plex sign-in or Link Plex; never a username or another account), the
review closes and the watch is recorded with the row's time, source `tautulli_import`.
Those rows are sent on once, as an approved manual review is: a single
`syncMediaPlaystate` call (interactive lane) with the review's Plex source, so the other
servers and trackers receive it, Plex never does, and echo suppression matches manual
approval. The row starts with pending telemetry that marks Plex settled, and that one
dispatch settles it, so no later poll or sweep re-sends it. A duplicate-close dispatches
nothing. A play no newer than the item's last unwatch or the last restore, or an existing
watch of the item more than two days away, leaves the review for the user; one within two
days closes the review without a new row. Rejected: matching by title or username, and
leaving these watches unsent (superseded by the user's decision to send once).

`server/src/utils/tautulliReviewEvidence.js` and `test/tautulliReviewEvidence.test.js`
implement this.

### 70. Linking from Settings > Users replaces a same-server personal connection

**Date:** 2026-12-02  |  **Status:** Active

At run time a user's own Emby or Jellyfin connection still wins over a link
(`hasPersonalConnection`), so a link alone would stay inert and its history import fails
with `PERSONAL_CONNECTION`. By the user's decision of 2 December 2026, when the install
administrator links (or chooses Use link for) an account on the administrator's server for a
user who has their own connection to that same server, Plekt backs up the user's watch
history, disables that personal connection with its credentials wiped (local only, as Plex
unlink does; a manual URL and key in their settings are wiped too), then saves the link and
starts the one-time history import. The request must say `replacePersonal: true`, which the
card sends only after showing "<user> has their own Emby connection; linking replaces it."
A personal connection to a different server is never replaced (`PERSONAL_OTHER_SERVER`),
confirmed by the user on 2 December 2026: it would cut the person off from their own server.
Also accepted that day: after a replace, Emby/Jellyfin rating and watchlist sync stop for that
user (they need a personal connection, as for anyone added from the server), and watchlist
jobs queued for the old connection are left unsent.
Rejected: leaving the link inert (the person's plays and history never arrive), and making
the link win over a personal connection everywhere (an unseen change for every user with
both). The Plekt device session on the user's server is not revoked remotely.

`replacePersonalConnection` in `server/src/routes/userSetup.js`,
`personalConnectionServer` in `server/src/utils/linkedProviderConfig.js` and
`test/userSetupRoutes.test.js` implement this.

**Amended 2026-12-03 (v2.5.0 multi-server, user decision #5):** `hasPersonalConnection(provider, section, { serverId })`
in `server/src/utils/linkedProviderConfig.js` is now scoped by `serverId` when checking a
specific server, and `resolveAdminLinkedConnections` / `withInheritedLibraryMonitoring`
hydrate admin-linked servers under deterministic IDs (`linked:${provider}:${serverId}`).
As a result, an admin-linked server and a user's personal or friend server on a *different*
server of the same platform coexist side-by-side instead of one shadowing the other, while
same-server replacement (`replacePersonal: true` when matching the administrator's server,
and `409 PERSONAL_OTHER_SERVER` when `replacePersonal: true` targets a different server)
remains enforced in `replacePersonalConnection` (`server/src/routes/userSetup.js`).

### 71. Confirmed cross-server Continue Watching removal sync preserves Decision 36 and refines Decision 51
**Date:** 2026-12-07  |  **Status:** Active

**Context:** Users who dismiss an item from Continue Watching directly inside Plex, Emby,
Jellyfin, or Silo (rather than from Plekt's dashboard) expected that removal to reach
Plekt and their other connected servers instead of leaving the item behind or having
Plekt push the old resume position back. Simply hiding anything missing from a provider
feed or missing from Plekt's filtered Up Next projection is unsafe: Decision 36 forbids
omission-based hides from the projection, and an item can drop out of a native Continue
Watching feed for benign reasons (an incomplete or fallback scan, a completed watch,
Plex's 15-week expiry window, a Next Up entry rather than a resume entry, or a library
outside the monitored scope). In addition, when a user removes a stale item in an app
during the same polling interval that they start watching it on another server, polling
only knows the `[window_start_at, window_end_at]` interval rather than an exact event
timestamp, and an inbound Continue Watching dismissal should not wipe watch history or
hide unrelated episodes of the same show.

**Decision:**
- **Baseline + complete scoped snapshot + corroboration (preserving Decision 36):**
  The Up Next push (`syncUpNextToProviders`) continues to add only and never hides
  native rail entries merely absent from Plekt's projection. Cross-server Continue Watching
  removals originate either from an explicit Plekt dismissal or from a confirmed
  disappearance between two consecutive **complete**, scope-matched native Continue
  Watching snapshots in `up_next_removal_snapshots` (`continuity_valid = 1`, scoped by
  account/profile, server, selected libraries, and endpoint; Silo also scopes the
  resolved Home Continue Watching section ID). Never-seen items, incomplete/partial/error
  reads, and Emby `Filters=IsResumable` fallback reads never trigger removal candidates.
  Every candidate must pass live per-provider corroboration
  (`corroborateRemovalCandidates` in `upNextRemovalCorroboration.js`) before acting:
  - **Emby (verified 4.10.2.0):** `HideFromResume?Hide=true` removes from `Items/Resume`
    while keeping `PlaybackPositionTicks > 0` in `UserData` / `IsResumable` and
    preserving `Played`/`PlayCount`; corroboration confirms positive
    `PlaybackPositionTicks` and no new completion.
  - **Plex (verified 1.43.5.11079):** `PUT /actions/removeFromContinueWatching` removes
    from `/hubs/continueWatching` (and `/library/onDeck`) while keeping `viewOffset > 0`,
    `viewCount`, and `lastViewedAt`; corroboration requires complete inner-hub snapshots
    (`more === false`) plus `/library/metadata/{id}` confirming `viewOffset > 0` and
    excluding expired/Next Up items.
  - **Jellyfin (verified 12.4.0):** Has no `HideFromResume` endpoint; explicit resume
    clear (`{ PlaybackPositionTicks: 0 }` alone) removes from `Items/Resume` while
    preserving `Played`, `PlayCount`, `LastPlayedDate`, and `/Shows/NextUp`;
    corroboration confirms `PlaybackPositionTicks === 0` with unchanged `Played`,
    `PlayCount`, and `LastPlayedDate`.
  - **Silo (verified `b21744ba`, API v2):** Native UI dismissal hides from the Home
    Continue Watching section while keeping positive position in
    `/api/v2/progress?status=in_progress` (API dismissal endpoints return `403` for
    Plekt's API key), while explicit `DELETE /api/v2/progress/{id}/position` clears both
    and preserves `played=true`; corroboration uses complete scoped Home Continue
    Watching snapshots plus `in_progress`/catalog detail, accepting either native Home
    dismissal or explicit position clear when not completed.
- **Item-scoped inbound dismissals:** Inbound Continue Watching removals record
  `dismissal_scope = 'item'` in `up_next_dismissals` (rather than `'show'` or `'season'`)
  and clear stored `playback_progress` without altering `watch_history` or `playstate`,
  preserving watched history and unrelated episodes' Next Up entries.
- **Polling-interval playback precedence & verified newer-play revival (refining Decision 51):**
  `up_next_dismissals` stores `event_at`, `window_start_at`, `window_end_at`,
  `detected_at`, and `prior_source_updated_at`. Playback with real progress (`position > 0`)
  and a verified `sourceUpdatedAt` inside `[window_start_at, window_end_at]` and newer
  than `prior_source_updated_at` (or strictly after `event_at` when an explicit event
  time is known) suppresses or retires the dismissal, cancels pending
  `up_next_removal_jobs`, and revives the item (`guardPlaybackProgressAgainstDismissal`).
  Undated or stale positions cannot revive a dismissed item. Emby's
  `HideFromResume?Hide=false` (Decision 51) therefore only lifts when Plekt writes a
  verified newer positive playback position that passes this dismissal guard.
- **Durable per-destination retry queue and `upNextSync.enabled` gate:** Confirmed
  removals enqueue per-connection rows in `up_next_removal_jobs` across all eligible
  primary and secondary connections (Plex `PUT /actions/removeFromContinueWatching`,
  Emby `HideFromResume?Hide=true`, Jellyfin `{ PlaybackPositionTicks: 0 }`, Silo
  `DELETE /api/v2/progress/{id}/position`). Disabling `upNextSync.enabled` skips
  snapshot capture, candidate corroboration, and job dispatch, and resets snapshot
  continuity so re-enabling starts with a fresh baseline.

**Rejected:** Inferring removals from absence in Plekt's projection or from Emby's
`IsResumable` fallback (breaks Decision 36 and causes false hides); show-scoped
dismissals for inbound Continue Watching removals (hides unrelated Next Up episodes);
letting undated progress lift Emby hides or retire dismissals (re-introduces ping-pong
revivals).

**Enforced by:** `server/src/utils/upNextRemovalSnapshots.js`,
`server/src/utils/upNextRemovalScan.js`, `server/src/utils/upNextRemovalCorroboration.js`,
`server/src/utils/upNextRemovalPropagation.js`, `server/src/utils/upNextDismissals.js`,
`server/src/scheduled.js`, `server/src/utils/siloStateReconciler.js`, and migration 73 in
`server/src/db.js`.

---

### 72. Full Sync wizard: any Plekt unwatch is a review conflict, and reject unwatches only the source server
**Date:** 2026-12-08  |  **Status:** Active

**Context:** The Full Sync wizard pulls every selected server's watches into Plekt. Decisions 31, 32
and 64 keep a Plekt unwatch from being undone by an unproven provider watched flag. The wizard reads
a complete server scan, so it can see watches the normal sync dropped.

**Decision:** A server watch that meets any current Plekt unwatch (`playstate` unwatched whatever its
`last_source`, or a history-only unwatch with no playstate), including a watch newer than the unwatch,
is queued to Manual Review, never imported directly. An uncertain identity match (same-title remake,
conflicting verified IDs, unclassified ID scope, alternate episode order, series/episode ID mismatch)
is queued when a server has it watched and Plekt does not. An item with no verified ID is only
reported unresolved. Queueing is automatic (user decision, 9 December 2026, replacing the earlier
approve-then-apply queueing): the pull-in stage job itself applies the preview's `queue_review` actions
right after building the preview and at the start of every later pull-in job, through the same executor
(lease fenced with the review row written in the lease-check transaction, item recheck, single claim,
readback, in-flight settled by readback after a restart), and never queues an item that already has a
pending review. It writes only Plekt Manual Review rows: nothing to a server or tracker, no dispatch.
These items are not approvable, are not counted with the stage's writes, and are reported as "sent to
Review"; Pull in's approve and apply cover the real imports only. Approve imports by verified IDs and coordinates only, never a title (it fails
clearly when they do not name one Plekt item), with settled dispatch telemetry (Decision 4) and no
dispatch. An import with no server play date uses the movie's release date or the nearest watched
sibling episode on that server; with neither it is queued to review rather than guessed. Reject marks that one source server unwatched on every copy, with a lease check, a
per-item readback and the outbound unplayed marker recorded so the plugin webhook echo is dropped;
a failure keeps the review pending and retryable. Dismissing a wizard review in the review page is
this reject, not the Plekt-wide unwatch an ordinary review dismissal performs.

Bulk decisions are a background stage on the wizard executor, so they resume and fence like every
other write. A reject also records a dedicated wizard unplayed marker that every webhook, poller and
reconciler honours even when Plekt is already unwatched (the ordinary marker is ignored then, which
let the echo dispatch to trackers). Wizard reviews resolve by playstate only, never by history or
title. Preview drift is judged per previewed item, not by the global revision.

Push out sends Plekt's watched state to each scoped server on every unwatched native copy and
changes nothing in Plekt. The only unwatches are retries of rejected reviews whose reject write
failed or was decided after the review stage; a server-only watch or a Plekt unwatch never produces
one. An item a server lacks, or whose identity is ambiguous, is reported unresolved, never written.
Writes use the scanned native item id inside the run's scope and carry Plekt's `watched_at` where the
provider can (Emby, Jellyfin, Silo); Plex cannot and the outcome says so. A watched write records a
`wizard_mark` marker (mirror of `wizard_unmark`) that the webhook handler, Plex poller and Silo
reconciler honour, so a pushed watch never becomes history, dispatch or a tracker intent. Review
decisions are allowed at any stage of an active run (one stage job at a time). A preview may be
approved in part (by action id or server); held actions neither run nor void the rest, and drift never
voids a push-out preview: each item is rechecked just before its own write and only changed items are skipped.
A stage with unapproved actions is completed by an explicit finish action: they stay unsent and are recorded as not approved in the Summary (API code `not_applied`), and it is refused while a batch runs.

Reporting (user decision, 9 December 2026): "couldn't match" counts and lists distinct titles, each once with
the servers it affects, a plain reason from the data and the matching Database repairs tool; the per-row
counts stay complete in the API. Push out reports an uncertain item as not on server on a server that has no
candidate for it at all (no shared verified ID, no same title at the same position). This is reporting only:
an ambiguous item is still never written to any server. A tracker's own ID mismatch (`tracker_ids_conflict`)
is a separate "ID mismatch" line, not couldn't match.
Title lists (read-only reporting): "not on server" (per server), a tracker's plays to add and tracker ID
mismatches (split into "contradicts" and the tracker's own review list, each with the Plekt and tracker ID
values) each open a paged "Show items" list from the actions route. The not-on-server titles are stored
separately from the unresolved sample (up to 1,000 per server), the plays are the uncapped actions, and no count
or write decision changed.

The trackers stage then adds only the plays Trakt and Simkl lack: watched state only (any play of an item
counts, no date or rewatch matching), matched by verified ids (movies by imdb/tmdb/tvdb or the tracker's id;
episodes by show ids plus season and episode, never an episode-scope id), type scoped. Uncertain, id-less and
undated items are unresolved, never sent. No removal, unwatch or date change is ever planned or sent. A tracker
history read that is not provably complete excludes that tracker, never reads as empty. Plays carry Plekt's
`watched_at`, are sent in checkpointed batches per play (grouped into requests at run time) with per-play outcomes and readback, settle the matching tracker write intents and
history telemetry, and skip any play normal sync has open or just settled. The play date honours the connection's prefer-earliest setting. Write intents are wizard-owned (`wizard:` key, never retried by the worker) and settled by readback, never blindly resent, and never left `settled` without a readback showing the play. Simkl presence uses `POST /sync/watched` because its list view can omit titles it still reports watched.

Which Plekt row counts (23 December 2026): an item is unwatched when its newest `playstate` row is, so a stale second
row of the same item is not a conflict; a tie, or a newer unwatch however it was made, still asks. In a set joined by
conflicting IDs, a server title is judged on the Plekt rows that share its own IMDb or TMDB ID; a shared TVDB ID proves
nothing there (Plex gave The Ring the TVDB ID of another, unwatched film). For writes, any unwatched row still stops
the whole set from counting as watched. Approving an item Plekt already has watched keeps Plekt's own date.

**Rejected:** Importing a newer server watch over a Plekt unwatch (Decision 64's phantom-watch
risk); letting reject unwatch every server (the user chose per-server); queuing items with no
verified ID (nothing to decide on).

**Enforced by:** `server/src/utils/syncWizardPullIn.js`, `server/src/utils/syncWizardReview.js`,
`server/src/utils/syncWizardPushOut.js`, `server/src/utils/syncWizardTrackers.js`,
`server/src/utils/syncWizardTrackerDiff.js`, `server/src/utils/syncWizardTrackerRead.js`,
`server/src/utils/syncWizardTrackerOps.js`, `server/src/utils/wizardEchoMarks.js`,
`server/src/routes/manualWatchReview.js`, `server/src/utils/syncWizardEngine.js` (`applyAutoActions`),
`server/src/utils/syncWizardUnresolved.js`; `test/syncWizardPullIn.test.js`, `test/syncWizardAutoReview.test.js`, `test/syncWizardReview.test.js`,
`test/syncWizardPushOut.test.js`, `test/syncWizardPushEcho.test.js`, `test/syncWizardTrackers.test.js`.

### 73. Movies match on exact verified ids; the same title with different ids is a different film
**Date:** 2026-12-09  |  **Status:** Active (extends Decision 40 to movie ids)

**Context:** Same-title movies (Moana 2016 and Moana 2: 2024) were flagged `ambiguous_same_title`,
library Force Sync merged items on title alone, and Emby/Jellyfin title search could pick a film
whose ids differed.

**Decision (user-approved):** When both movie records carry a verified IMDb or TMDB id they match only
if the ids are equal; a shared id that differs never matches, even with the same title, and is not
flagged as ambiguous. The title-only fallback (one side has no ids) is kept and matches only when
the trailing `(YYYY)` years do not disagree (an unknown year agrees, since no year column is stored).
A request whose own IMDb and TMDB name two library films writes to neither (`not_found`). Remakes
with no shared id namespace (IMDb on one, TMDB on the other) stay `ambiguous_same_title`.

**Rejected:** Removing the title-only fallback (a later decision; its callers remain). Queuing the
conflicting-own-ids record to Manual Review: no single write choke point or id-to-film lookup exists
yet, so it is blocked, not reviewed.

**Recorded and shown (user-approved, 9 December 2026):** Each such block is recorded in runtime state
(`conflictingOwnIds`, keyed by server, IMDb id and TMDB id: title, both ids, lookup kind, last seen) when the
Emby/Jellyfin provider-id lookup finds an item by one id whose other id differs. The entry is refreshed each time
the block fires and removed when a later lookup for the same key on that server no longer conflicts. The Full Sync
Pull in preview lists the entries under "Couldn't match" with cause `conflicting_own_ids` ("This title's IMDb and
TMDB ids point to different films on this server") and counts them like other unresolved causes. Read-only: no
extra provider lookup, no Manual Review item, no write.

**Enforced by:** `sameFilmAs`/`sameShowAs` in `server/src/utils/dataRepo.js`, the `import` policy in
`server/src/utils/titleResolver.js`, `movieIdsConflict` in `embyClient.js` and `jellyfinClient.js`,
`flagGroups` in `server/src/utils/reconciliationIdentity.js`, `server/src/utils/conflictingOwnIds.js`,
`isAnotherFilm` in `server/src/utils/tautulliImport.js` (Tautulli import, 25 December 2026);
`test/exactMovieIdMatching.test.js`, `test/conflictingOwnIds.test.js`.

### 74. An implausible watch date goes to Manual Review in every path
**Date:** 2026-12-09  |  **Status:** Active (user-approved; refines the watched-flag policy and the Full Sync wizard date sources)

**Context:** Library fallbacks stamp the release day or January 1 of the release year when a server has
no real play date, and the release-day policy wrote that date straight into history.

**Decision:** A watch date is implausible when it equals the title's release date, equals January 1 of the
release year, is earlier than the release date, or is a clear placeholder (midnight UTC January 1 or the
Unix epoch that matches no release year). It is never written automatically, in any mode or path: the item
goes to the existing Manual Review queue (no new table) and a person approves it later. A timestamp a
server really reported counts as release-day only at exactly midnight UTC, since a genuine play on
premiere night is normal. Non-implausible dates behave as before. Paths: watched-flag resolution
(`resolveWatchImportDate`, so the release-day policy now needs review too, plus the scheduler, Plex
notifications, recent-watch import and silo reconciler), Full Sync wizard Pull in (`implausible_date`),
detail and library Force Sync and the initial server sync, and the file import (`POST /api/import`).

**Limits:** File-import records carry a release date or year only when the file has one, so a file without
them is checked for placeholders only. The Trakt earlier-date substitution in Force Sync runs after the
review split, so a flagged item stays queued even if Trakt has an earlier watch. Playback webhooks with a
real timestamp are not date-checked.

**Enforced by:** `server/src/utils/watchDatePlausibility.js`, `watchDates.js` (`resolveWatchImportDate`),
`syncWizardPullIn.js`, `forceSyncDateReview.js`, `importDateReview.js`; `test/watchDatePlausibility.test.js`,
`test/syncWizardPullIn.test.js`.

### 75. A counted partial newer than a watched mark turns the item back to partly watched
**Date:** 2026-12-11  |  **Status:** Active (supersedes the "watched always wins" rule in `resumeProgressBlockedByPlaystate`)

**Context:** The Curse of Oak Island S14E03 was marked watched in Plekt on 24 November 2026. Silo then recorded a
stop at 286 seconds on 7 December 2026. The old rule ignored every partial while the item was watched, so the
newer truth never reached Plekt or the other servers, and Silo's own outbound write was refused as "newer state".

**Decision:** A resume position beats a watched mark only when all of these hold: it comes from a real stop or
ended event with a position (not a played flag, not a completed phase, not an Up Next rail seed); it is at least
60 seconds and at least 2% of the runtime; and both the provider's event time and Plekt's receipt time are newer
than the watched mark. A tie keeps the watched mark. When it wins, Plekt reverts only the latest watched row
(keeping any earlier watch history rows intact, amended 23 December 2026), sets the playstate unwatched with the
provider as its source, stores the position, then sends unplayed to the media servers and the position after it.
Trackers (Trakt, Simkl) never receive an unwatch from this path.

**Rejected:**
- *Keeping watched absolute.* The item then stays watched on every server after the user has stopped partway
  through it on another.
- *Trusting the provider clock alone.* A skewed clock could flip a watch; receipt time must agree too (Decision 31's rule).
- *Counting any partial.* A few seconds of accidental play would clear a real watch.
- *Sending the unwatch to trackers.* Trakt and Simkl keep no resume position, so a partial is not evidence of an
  unwatch on them.

**Enforced by:** `partialWinsOverWatched` and `partialIsCountable` in `server/src/utils/resumeAuthority.js`;
`applyNewestWinsPartial` in `server/src/utils/resumeNewestWinsApply.js`; `tryNewestWinsPartial` in
`server/src/utils/resumeNewestWinsDeps.js`, called from the webhook ended path (`server/src/routes/sync.js`), Silo
playback (`server/src/utils/siloPlaybackSync.js`) and live-session stops (`server/src/utils/liveSessionCompletion.js`).
Scan paths (`scheduled.js`, `siloStateReconciler.js`) keep the old rule: a feed scan has no stop event, so it is not
exact playback evidence (Decision 1). `test/resumeNewestWins.test.js`, `test/resumeNewestWinsApply.test.js`.

### 76. Onboarding's initial sync matches with the Full Sync wizard's rules
**Date:** 2026-12-11  |  **Status:** Active (keeps the initial push of Decision 30; pull stays on Force Sync)

**Context:** Import & sync's initial pass compared by tracker identity keys and sent each missing watch with no
identity grouping, no conflict or ambiguity holds, no alternate-order placement, no recheck before a write and no
readback. The Full Sync wizard already had all of these, so the same title could be sent by onboarding in a way
the wizard would have held.

**Decision:** The initial push keeps its add-only scope (missing watches only, no removal, unwatch or re-dating)
but plans and sends through the wizard's code. Servers use `planPushOut` and `createPushOutHandlers` over a scan
of the libraries Force Sync would use for that server (monitored libraries when monitoring is enforced, otherwise
the live library listing); trackers use `plektWatchedItems`, `planTrackerDiff` and `createTrackerHandlers`
(prefer-earliest date rule kept). Every write is rechecked first and read back after. Held items (ambiguous
identity, missing item, provider limitation, unproven episode order, `tracker_ambiguous`, `pending_write`, no
verified id, bad date) are shown as `review` rows and never written. A server with no library in scope is
reported and not scanned; an incomplete read fails the destination closed. Onboarding supplies a synthetic run and
its own job lease, so no wizard run is created.

**Rejected:**
- *Dropping the initial push.* Normal sync does not propagate historical watches (Decision 30), so existing
  history would never reach other destinations.
- *Copying the wizard's checks.* Two definitions would drift; the handlers take injected `loadRun` instead.
- *Keeping the Simkl durable paced run for onboarding.* Sends now use the wizard's batch write in one pass; a very
  large first push that hits Simkl's daily limit ends as `review` rows instead of resuming on its own.

**Enforced by:** `server/src/utils/initialSyncServerPush.js`, `server/src/utils/initialSyncTrackerPush.js`,
`runInitialDestination` in `server/src/utils/initialOutwardSync.js`; `test/initialSyncServerPush.test.js`,
`test/initialSyncTrackerPush.test.js`, `test/initialOutwardSync.test.js`.

### 77. A removed Plex Personal Media watch stays suppressed by item, and repeat events add no rows
**Date:** 2026-12-11  |  **Status:** Active (user-approved; extends deleted-watch suppression to `plex_personal_media`)

**Context:** The Young Midwives of Essex S01E07 gained a `plex_personal_media` row about every 15 minutes (16 rows
since 18:00 on 11 December 2026). Plex re-sends a completed view-state event for the same item with later times,
the writer deduplicated only against rows at or after the new event's time, and removing a personal-media row
recorded no suppression (only plex, emby and jellyfin were suppressed, and by exact watch date).

**Decision:** `storePlexPersonalWatch` records one row per media key: if a `plex_personal_media` row for that key
exists, or the key is suppressed, nothing is inserted. Removing a `plex_personal_media` row records a suppression
for its media key (not its exact watch date), so later events for the same item are ignored. A removed item stays
suppressed until the owner re-adds it manually in Plekt; a new Plex play of that item is NOT recorded
automatically after removal. Suppression for plex, emby and jellyfin is unchanged.

**Tradeoff:** A genuine rewatch of a local-only item is not recorded as a second row, and a removed item cannot
come back from Plex on its own. Both were chosen over duplicate rows that survive deletion.

**Rejected:**
- *Matching on exact watch date.* Each repeat event carries a new time, so it never matches.
- *Time-window dedupe.* Plex repeats arrive for as long as the item stays played, so any window eventually fails.

**Enforced by:** `server/src/utils/plexPersonalSuppression.js`, `server/src/utils/plexPersonalWatch.js`,
`recordDeletedWatchSuppression` in `server/src/utils/dataRepo.js`; `test/plexPersonalWatchDedupe.test.js`.

### 78. A repeat watch is a rewatch unless there is evidence against it
**Date:** 2026-12-23  |  **Status:** Active (user-approved)

**Context:** The Duplicate watches cleanup kept the oldest watch of each item and deleted the rest. Repeats within
ten minutes are already folded into one viewing, so everything it offered was a separate date, and it deleted real
rewatches, tracked rewatch runs included.

**Decision:** The server judges each repeat (`repeatWatchPolicy.js`). Only a media app's played flag with no
playback can be removed in bulk. A tracked rewatch, a watch added or approved by hand, and a real play are never
offered. Anything else is listed for the user to keep or remove one at a time. A kept watch is protected from then
on, and the choice can be undone. The oldest watch is always kept, even when
it is only a flag, because it can stand for a play from before Plekt. The season window uses the same rule.

**Rejected:**
- *A time window.* False flags and real rewatches both land days or months after the first watch.
- *A warning alone.* It asked the user to accept losing rewatches without showing which ones.

**Enforced by:** `server/src/utils/repeatWatchPolicy.js`, `server/src/routes/repeatWatches.js`;
`test/repeatWatchPolicy.test.js`.

### 79. No library-wide push to every server
**Date:** 2026-12-23  |  **Status:** Active (user-approved)

**Context:** Legacy Force Sync could send Plekt's whole record to every server, or to Trakt, without checking either
side first. One wrong Plekt record would have been written everywhere at once.

**Decision:** The box, its `/api/force-sync/library` routes and the push half of `libraryForceSync.js` are gone.
Missing watches go through Full Sync, where each write is approved. Resume positions and unwatches go to one chosen
server through Advanced merge or overwrite, which plans and snapshots first. Missing Trakt plays go through the Trakt
card's Compare with Plekt, then Only send to Trakt. Force Sync for one title stays, including its all-servers choice.

**Tradeoff:** Making several servers match Plekt exactly now takes one run per server.

**Rejected:**
- *Keeping the push behind Show advanced settings.* Hiding it does not make it safer.
- *Keeping only the Trakt push.* It had no preview or backup; the Trakt card has both and adds only what is missing.

**Enforced by:** `server/src/index.js` (no library route), `normalizeLibraryForceSyncRequest` (pull only);
`test/mediaForceSync.test.js`, `test/settingsShell.test.js`.

### 80. Tracker changes found after a long gap change Plekt only
**Date:** 2026-12-23  |  **Status:** Active (user-approved)

**Context:** One episode Plekt could not safely match stopped every Trakt poll for six days, and every Simkl check too.
The first working check would have treated six days of changes as new: watches missing from Trakt would have been
unwatched on every server, and old Simkl watches sent to every server and to Trakt.

**Decision:** One refused episode is left out and the rest of the check carries on; no match is guessed. A Trakt removal
first seen more than a day after the last working check is kept as watched in Plekt and sent nowhere. The item leaves
the stored snapshot, so it is not a candidate again. A Simkl watch that waited more than a day in Plekt's inbox is added
to Plekt only, with settled telemetry. A Plekt unwatch newer than a Simkl watch's date wins at any age, and the old
watch stops waiting; a show in a non-aired order is left waiting, because its numbers do not prove the episode.
Removals and watches seen while checks work sync as before, including the 10 minute "Held back" wait.

**Tradeoff:** A real Trakt removal made during a long gap must be repeated in Plekt. Full Sync sends the late Simkl
watches to the servers.

**Rejected:**
- *Asking about each item.* The user chose to keep the watches.
- *Measuring the gap from `last_polled_at`.* A failed poll updates it too.
- *Measuring it from each snapshot row's own `last_seen_at`.* That meant rewriting every row on every poll, about 15 GB of
  disk writes a day for 17,000 items (GitHub issue 79, January 2027). A good check now saves its time once, in
  `tracker_connections.last_snapshot_at`, in the same commit as the changed rows. While that is empty (after an upgrade
  or a restore, until the next good check) each row's own time is used. Backups save the combined time per row.

**Enforced by:** `partitionBacklogUnwatches` in `server/src/utils/trackerSync.js`, `replaceTrackerSnapshot`,
`listTrackerItemStates` and `moveSnapshotTimeToItems` in `server/src/utils/trackerConnectionRepo.js`, `server/src/utils/trackers/simklSync.js`,
`TRACKER_BACKLOG_GAP_MS`; `test/trackerBacklog.test.js`, `test/trackerSnapshotWrites.test.js`.

### 81. The 10-minute unplayed echo window is an accepted protocol constraint
**Date:** 2026-12-23  |  **Status:** Active (user-approved)

**Context:** Emby and Jellyfin unplayed webhooks do not include a reliable event timestamp. If an outbound unplayed
write triggers an echo that arrives more than 10 minutes later, Plekt cannot distinguish that late echo from a real
manual unmark made after a newer rewatch.

**Decision:** Keep the 10-minute unplayed echo window (`loopStore`) as an accepted protocol constraint rather than
extending the window or suppressing unplayed webhooks without timestamp evidence.

**Rejected:**
- *Extending the echo window indefinitely.* That would swallow genuine manual unmarks made later.

**Enforced by:** `server/src/utils/loopStore.js`, `server/src/routes/sync.js`.

### 82. A title left out of a server is skipped by everything automatic until it is resolved
**Date:** 2026-12-24  |  **Status:** Active (user-approved)

**Context:** One title a media server could not confirm in the first sync kept scheduled sync on hold for good.

**Decision:** The person can leave a server's held titles out and resume sync. The choice is stored per connection and
checked by every automatic write to that server, in both directions. Only a title the person picks itself is sent:
single-title Force Sync, its own row in Full Sync, or Retry held. When neither side shares a kind of ID, the same title
counts as a match, so Plekt skips rather than sends.

**Tradeoff:** Another film with the same name and no shared ID is skipped on that server too, until the choice is resolved.

**Rejected:**
- *Reusing the tracker hold.* It is one list for all trackers, by title only.
- *Reusing "Leave it out" for a whole server.* That also stops every older watch.

**Enforced by:** `server/src/utils/leftOutTitles.js`, `initialSyncLeaveOut.js`; `test/leftOutTitles.test.js`,
`test/leftOutTitlesPaths.test.js`.

### 83. Only a repeat mark by the person reopens an approved review
**Date:** 2026-12-24  |  **Status:** Active (user-approved; refines entries 32 and 64)

**Context:** A title marked watched again after it was approved and then unwatched was ignored for good.

**Decision:** `enqueueManualWatchReview()` takes `reopenApproved`, separate from `allowWhenUnwatched`. Only explicit played
marks from Emby and Jellyfin and live Plex notifications set it, and only while the title is unwatched in Plekt. Plex has no
"marked played" event, so its view count or raw `lastViewedAt` must differ from the approved evidence and may be at most
2 minutes before the unwatch. Nothing is written until the person confirms, or a Tautulli play settles it (entry 69).
A dismissed review follows the same rule: a new explicit mark brings it back, a rescan of the same mark does not. A
review dismissed during setup keeps its own rule (an explicit mark or a newer play date).

**Tradeoff:** A repeat mark that only a poll sees, or that has no view time, stays unnoticed.

**Rejected:**
- *Reusing `allowWhenUnwatched`.* Library scans, imports and ordinary flags pass it too.
- *Comparing whole Plex fingerprints.* They also contain the path the evidence came by.

**Enforced by:** `server/src/utils/manualWatchReview.js`, `server/src/routes/sync.js`, `server/src/scheduler.js`;
`test/repeatMarkReview.test.js`.

### 84. A watch-history restore only adds missing plays to Trakt
**Date:** 2026-12-24  |  **Status:** Active (user-approved)

**Context:** A restore cleared the whole Trakt history and then added the backup's plays, in both modes. Plays held only
by Trakt were lost, no copy was kept, and a failure part way left Trakt part empty.

**Decision:** A restore never sends Trakt a removal, in either mode. Missing means the same as in the Trakt card's
compare (entry 79): any play on Trakt counts as having the title. A title Trakt lacks gets every play in the backup. A
title whose plays all came from an earlier restore is finished, not skipped, so an interrupted restore can be run again.
Trakt removals still waiting when the restore starts are closed.

**Tradeoff:** A wrong date already on Trakt stays, and a rewatch in the backup is not added when Trakt already has the title.

**Rejected:**
- *Clear and replay.* It corrects dates, which Trakt cannot edit, by deleting history Plekt may not hold.
- *Comparing play by play on date.* Dates for one watch differ between sources, so it would add duplicates. An account
  with multiple plays turned off would also have its existing date replaced (entry 48).

**Enforced by:** `server/src/utils/trackers/traktRestorePlan.js`, `replayTraktWatchHistory`, `retryTraktRestoreItem`;
`test/traktRestoreAddOnly.test.js`.

### 85. Companion routes ignore cookies, and uploads name the history they belong to
**Date:** 2026-12-24  |  **Status:** Active (user-approved)

**Context:** The Companion extension calls Plekt from its own origin, which the cross-site check refuses. Its browser may
also hold a Plekt session for another user. A browser left open during a wipe or restore can still hold old items.

**Decision:** Three exact routes accept only a Companion token. Both routing layers skip the session cookie there, and
only there is the cross-site check skipped. Every upload carries a history id that changes when history is wiped or
replaced; an old id is refused and nothing is stored.

**Rejected:**
- *Allowing the extension's origin.* The origin differs per browser and install, and the cookie would still be in play.
- *Using the API key.* It opens the whole account and cannot be revoked for one browser.
- *Comparing dates to spot old items.* After a wipe, an old item and a new import look the same.

**Enforced by:** `server/src/utils/companion/paths.js`, `companion/history.js`, `companion/observations.js`;
`test/companionHttp.test.js`, `test/companionStorage.test.js`.

### 86. The first sync and Send watched to servers keep a position instead of marking the title watched
**Date:** 2026-12-24  |  **Status:** Active (user-approved)

**Context:** Marking a title watched on a media server clears its resume position there, so the first sync lost the place
of anyone part way through a rewatch.

**Decision:** On every server type, the first sync reads the item just before the write and leaves it alone when it is part
watched (over 1 minute and 2%). The row ends as completed with the reason `in_progress_on_server`, so nothing is held.
Scheduled sync's repair skips that title on that server while the position is still there, or while the server cannot be
read. A watch dated after the first sync goes everywhere.

**Extended (25 December 2026):** **Send watched to servers** (Sync tools and the user card) follows the same rule, counts
these titles apart from those already watched, and remembers them beside the first sync's rows, so scheduled sync's repair
leaves them alone too. A watch dated after that send goes everywhere. Positions neither transfer has met are repaired as before.

**Tradeoff:** The server shows the title as unwatched until it is finished or the position is cleared.

**Rejected:**
- *Mark it, then write the position back.* Servers clear or ignore it, and a failure between the two loses it.
- *Hold the title.* It would pause sync for something that needs no answer.

**Enforced by:** `server/src/utils/keptPositions.js`, `initialSyncServerPush.js`, `libraryAvailabilitySync.js`;
`migrationBackfill.js`; `test/keptPositions.test.js`, `test/sendWatchedKeptPositions.test.js`.

### 87. Scheduled sync does not count a hand-made mark as a play
**Date:** 2026-12-24  |  **Status:** Active (user asked for the fix)

**Context:** Emby and Jellyfin give a title marked watched by hand the same played date and play count as a real play. The
recently watched import recorded such a mark as a play and closed the Manual Watch review waiting for it.

**Decision:** The import uses what Plekt heard as it happened. A review waiting for the title from the same server stays
open unless the played date is more than 2 minutes later than the review. While that server's event feed is down, a played
date from the last 15 minutes waits for the feed; with the feed connected, one from the last minute does.

**Tradeoff:** A mark Plekt never hears about (no plugin feed or webhook, or Plekt was off) still counts as a play.

**Rejected:**
- *Ask about every dated title.* Plays made while Plekt was off would all need an answer.
- *Tell them apart by play count or played date.* Both servers set the same values for either.

**Enforced by:** `server/src/utils/recentMarkEvidence.js`, `recentWatchImport.js`; `test/recentMarkEvidence.test.js`.

### 88. A move from a Plex managed user pauses all sending, and its plays are never sent by themselves
**Date:** 2026-12-25  |  **Status:** Active (design agreed with the user)

**Context:** The new Plex account starts empty. Without a guard, its "not watched" would remove years of imported plays, and
repair, the pending sweep or an Up Next refresh would send old plays to every server and tracker with today's date.

**Decision:** One saved pause per Plekt user, checked by each kind of work and again just before every request leaves. Changes
made meanwhile are saved as waiting, never skipped, and go out first afterwards. Imported plays carry settled telemetry. An
automatic unwatch of an imported title counts only from a server where a watch of it was confirmed. Repair sends no server a
title watched only through a move, and sends the new account nothing from before the move ended.

**Tradeoff:** If a server really had such a title watched without Plekt seeing it, a genuine unwatch there is ignored until
the title is watched again or unwatched in Plekt.

**Rejected:**
- *Pause only the scheduler.* Webhooks, manual marks and library events send outside it.
- *A source name starting with "plex".* Plekt would believe the empty account had confirmed every play.

**Enforced by:** `server/src/utils/managedProfilePause.js`, `managedProfileUnwatch.js`, `managedProfileWaiting.js`,
`managedProfileDrain.js`; `test/managedProfileMove.test.js`.

### 89. A move sends each title by its exact Plex item, reads it back, and knows its own marks by the state it left
**Date:** 2026-12-25  |  **Status:** Active (design agreed with the user; the recognition rule is new)

**Context:** Plex dates every mark today and reports it later like a play. A time window alone fails for a long send or a late
report. The ordinary senders find titles by search, move to another address on failure, and clear a watched mark to set a position.

**Decision:** The move has its own sender: one checked address, one exact item, a read before and after each write, a saved result.
The state read back (views, position, Plex's own time) is kept, and an item still in that state is the move's own mark. A permit
for one exact request is the only way through the pause. Other servers use the checked push of Send watched to servers, limited to the move's titles.

**Tradeoff:** Three requests per title, so a large history takes a while. Positions set by the move are not passed on to the person's other servers.

**Rejected:**
- *Ignoring the new account for 15 minutes.* It would lose real plays, and still miss a later report.
- *Trusting the answer to a write.* Plex answers 200 to a position it does not save.

**Enforced by:** `server/src/utils/managedProfileSend.js`, `managedProfileAccount.js`, `managedProfileOtherServers.js`,
`managedProfilePause.js`; `test/managedProfileSend.test.js`.

### 90. Companion watches carry one of two sources, and the source decides what is sent
**Date:** 2026-12-24  |  **Status:** Active (what is sent is user-approved)

**Context:** A first sync can bring thousands of old Netflix and Prime Video plays. The user wants them in Plekt but never
on Trakt or Simkl, while a play from the last 3 days should go out like any live watch. Many paths can send a stored
watch: the pending sweep, retries, restores and the tracker queue.

**Decision:** A current watch has the source `companion` and is sent. A first-sync or older watch has `companion_history`
and is never sent by itself. Nothing else about the row decides it. Saving a watch is one transaction that also writes
what has to be sent, and only the pending sweep sends it.

**Rejected:**
- *Sending straight after saving.* A crash in between would need a second path to find the watch again.
- *One source with a flag.* Every path that sends would have to know the flag, and one that did not would send the lot.
- *Reusing `netflix_import`.* Prime Video is not Netflix, and imports are treated as having less certain dates.

**Tradeoff:** A current watch leaves Plekt up to about a minute later than a media server's own.

**Enforced by:** `server/src/utils/companion/sources.js`, `companion/recorder.js`, `rewatchTrackerPolicy.js`;
`test/companionHistorySending.test.js`.

### 91. A watch in another episode order is kept when one server cannot take it, and its position needs the same proof
**Date:** 2026-12-30  |  **Status:** Active (keeping the watch is user-approved)

**Context:** A server can number a show in DVD order while Plekt stores aired numbers, so a write by numbers can mark the
wrong episode. The first version (commit f97fbfe69) therefore refused the whole watch unless every connected server had
exactly one item with the TVDB episode ID. Commit 18c445d64 let a server without the file be skipped, and 88d68abff and
d3982b91b read every copy of the show. A server without the show at all still refused the watch, so one empty server
lost plays that all others could take. Resume positions had no such check: they were stored and sent under the numbers
of the server they came from.

**Decision:** The source and the destinations are judged apart. An episode that is unclear on the server it was watched on
is refused, as before. After that nothing on a destination can stop the watch: a server without the show or the file is
skipped, an episode that cannot be told apart is not written there, and a server that cannot be read is a failed target
that can be retried. The history and all other servers go on, and new item sync marks the episode when the server gets
it. A resume position is given its aired episode by the same proof where it comes in, and `playback_progress.episode_order`
keeps that proof. Without it a position is not stored, sent, shown in Up Next or used to clear another one.

**Rejected:**
- *Refusing the watch.* It protects the one server by losing the watch on every other one.
- *Writing at the aired numbers when the ID is missing.* That is the wrong episode in the server's own order.
- *Counting an unread server as one without the show.* The watch would be marked as finished there and never retried.
- *Renumbering the stored positions.* A row does not say whose numbers it has, so it would be a guess.

**Tradeoff:** An old position of such a show is not sent until the episode is played again. A server whose episodes have no
TVDB ID gets neither watches nor positions of the show.

**Enforced by:** `server/src/utils/episodeOrderTargets.js`, `episodeOrderWatch.js`, `episodeOrderProgress.js`,
`playbackProgressRepository.js`; `test/episodeOrderKeepWatch.test.js`, `test/episode-order-targets.test.js`.

### 92. A database file is rewritten only at startup, never by the daily maintenance
**Date:** 2026-12-30  |  **Status:** Active (user-approved)

**Context:** The daily maintenance ran `VACUUM` once 16 MiB and 15% of a file was free. SQLite does that in one call that
nothing can interrupt, so the whole app stopped: 1.6 seconds for a 309 MiB file, 5 to 6 seconds and 1.3 GiB of memory
for a 1.3 GiB file.

**Decision:** Only the startup upgrade and `scripts/compact-storage.js` rewrite a file. The startup check uses the same
thresholds and shows the upgrade screen while it works.

**Rejected:**
- *Rewriting small files daily.* It still stops the app, to save space nobody is short of.
- *Rewriting in another process while the app runs.* Every write would have to wait or fail until it finished.

**Tradeoff:** An installation that is never restarted keeps the larger file. SQLite reuses the free space, so it does not keep growing.

**Enforced by:** `server/src/utils/dbMaintenance.js`, `storageUpgrade.js`; `test/dbMaintenance.test.js`.

### 93. A deleted Silo watched mark returns only after a new action in Silo
**Date:** 2026-12-30  |  **Status:** Active (user-approved)

**Context:** A manual mark in Silo has no date in its catalog. With `WATCH_IMPORT_MODE=now` Plekt dates it at the scan,
so deleting the watch in Plekt recorded a date that no later scan could match. If Silo still showed the mark, because
the removal was not or could not be sent there, the next scan imported it again.

**Decision:** While Silo still shows the old mark, a deleted watch stays deleted, and no review is queued for it. It is
let in again when Silo's own date of the watched title is newer than the deletion (or than the last scan that held it
back). Marking a title that is already marked does not renew that date; unmarking it first does. A date renewed by a
partial replay does not count. In review mode the new mark asks again, although the earlier review was approved. The
rule covers one watch date, one history row, a movie and a whole show.

**Rejected:**
- *Blocking the title for good.* Marking it again in Silo would be ignored without a word.
- *Trusting the saved Silo state.* It can be lost, and clearing a resume position saves the title as unplayed.

**Tradeoff:** While a deleted mark is held back, each scan reads Silo's list of watched titles back to the last scan. If
that read fails, the scan stops and is tried again. Other sources keep the exact-date rule.

**Enforced by:** `deletedMarkState` in `server/src/utils/siloStateReconciler.js`, `lastDeletedWatchAt` in
`server/src/utils/watchDateRepository.js`, `rememberDeletedSiloWatches` in `server/src/utils/historyMutations.js`; `test/siloDeletedMark.test.js`.

### 94. Import only is checked at the request, not only where work starts
**Date:** 2026-12-30  |  **Status:** Active (user-approved)

**Context:** Many features write to Trakt and Simkl, and queued or paced work can hold an old copy of the connection.
A Trakt replay removes plays before it adds them back, so stopping between the two would lose a play.

**Decision:** The stored direction and its change number are read fresh just before each write leaves the tracker client.
Features also skip an import-only tracker earlier, so it shows as "Import only" instead of an error. A replay holds a
stored lock, and the direction cannot change until the plays are back. Returning to Two-way sends only watches recorded
from then on; older ones need an approved preview.

**Rejected:**
- *Checking only in each feature.* A missed or future caller would write.
- *Blocking every POST.* Sign-in, token refresh and Simkl's watched lookup are POSTs that only read.

**Tradeoff:** Each tracker write costs one extra local read, and a change can be refused for a moment during a replay.

**Enforced by:** `server/src/utils/trackers/direction.js`, `writeGuard.js`, `traktReplay.js`, `replayRecovery.js`;
`test/trackerImportOnly.test.js`.

### 95. Titles match on their full letters in every script, and an empty title matches nothing
**Date:** 2027-01-01  |  **Status:** Active (user-approved)

**Context:** Title comparisons dropped every character outside a-z and 0-9. Any two Japanese, Korean or Cyrillic titles
were then equal as empty text, and "Bão" equalled "Bảo". Force Sync and initial sync grouped such titles even when
their ids differed, server searches could mark another film, and a Trakt restore could send one show's plays as another's.

**Decision:** `server/src/utils/titleMatch.js` owns the comparison. A title whose letters are all ASCII gives the same
result as before. Other titles keep every letter, accent and vowel sign. Composed and decomposed, and full-width and
half-width, spellings are equal. A punctuation-only title matches only itself, and a blank title matches nothing.
- Force Sync and initial sync plans add the title to a stored key that several titles can share, so one title's history
  or saved state never decides another's. The preview and the check before each write read that state from one place
  (`plannedItemState.js`), because one title they disagree on stops the whole plan.
- Silo accepts a title without ids only when it leads to one title across its libraries. Two items count as one title
  when they share a provider id and none differs; a known year can choose between several.
- Apostrophes that Unicode calls letters (U+02B9 to U+02BF) are punctuation, and the Arabic stretching line is ignored.
- A tracker key without an id ("movie:") never links two writes.
- Identity repair, TMDB title lookup and two-part episode pairing still skip a name without an ASCII letter or digit.
  TVDB's title search still refuses what it refused before.

**Rejected:**
- *Ignoring accents.* It would match titles that are refused today.
- *Full NFKC.* "Alien³" and "1½" would turn into digits that can equal another title.
- *Falling back to a looser match when a server has one candidate and no id differs.* That is the wrong match this entry
  removes: a library that holds only "Bao" has one candidate for "Bão". Arabic and Hebrew vowel marks are the same case:
  عَلَم ("flag") and عِلم ("knowledge") differ only by them.

**Tradeoff:** A few loose matches are gone: a decomposed "Pokémon" against "Pokemon", "Alien³" against "Alien", and a name
with its translation added ("Your Name. (君の名は。)") against the name alone, and an Arabic or Hebrew name with and without
vowel marks. Two Silo items with one name, no shared id and no year to choose by are left alone. Items found by their ids are not affected.

**Enforced by:** `test/titleMatch.test.js`, `test/nonLatinTitleMatching.test.js`, `test/titleOnlyTrackerWrites.test.js`,
`test/forceSyncSharedTitleKeys.test.js`, `test/tmdbTitleCache.test.js`.

### 96. Same-named titles with different ids are never synced as one
**Date:** 2027-01-01  |  **Status:** Active (user decision)

**Context:** Force Sync and initial sync put two films of one name in one group even when their ids differed, so a remake
could count as watched because of the original. Keeping them apart has a price: one film that two servers have matched to
different ids no longer syncs between them. The user accepted that until the match is corrected on the server.

**Decision:** `server/src/utils/titleResolver.js` decides which items are one title for Force Sync, initial sync,
Import Watched Status and Silo. It is pure, and the order of the items never changes the answer.
- Ids are cleaned first. Placeholders are not ids, and numbers compare as numbers.
- Two items are the same (an id agrees, none differs), different (an id differs, none agrees), disputed (both) or
  unknown (no id type in common). Different items never share a title, however many other items link them. Disputed
  items stay together in Force Sync and initial sync, Import Watched Status keeps two films apart on a differing IMDb or
  TMDB id, and Silo writes to neither.
- Shows are told apart from their show ids and names first; season and episode are compared inside a show.
  Where one server's series reports two different ids of a kind on its episodes, the scan asks the series item for its
  own ids. If the episodes still disagree, the whole series is unclear on that server. It is never split into two shows.
- The servers' items and Plekt's own entries are grouped together, before any state is decided. Force Sync, initial
  sync and Import Watched Status also count the titles Plekt knows only from a saved state. An item that fits two
  different titles is unclear: nothing is sent, imported or unmarked for it. While an unclear entry of one side could
  be a title, that title is not marked unwatched because that side holds no watch of it. A watch proven by an id still
  syncs. An unclear entry with ids may be what joins two titles, so an entry could also be any title it reaches through
  such links, at the far end of a chain of names or ids.
- Names join only titles that do not conflict, and an item without ids only when one title of its name exists. Two
  different years are a conflict, also through a third entry that has no year: the entry in the middle is unclear.
- Where one side lists two spellings of a name that are stored apart ("けいおん!" and "けいおん!!") and no id joins
  them, a name match needs the same spelling, and any other spelling is unclear.
- A title whose name another title has is planned with `sharedIdOnly`. Plex, Emby and Jellyfin then accept an item
  found by name only when it shares an id.
- Plekt's episode rows can hold an episode's own ids, so they count as another show only when
  `episodeRecordsNameDifferentShows` proves it.
- Each Force Sync action keeps the answer it was decided from. Before sending, Plekt scans the servers again, resolves
  what they and Plekt report now, and leaves out an action whose answer changed (`identity_changed`). A server that
  cannot be scanned blocks the run. The libraries of a server about to receive a write are read twice, once for the
  preview and once before sending: the watched-item counts alone cannot see one title swapped for another. Other
  servers are read once, and their items are not part of the answer being checked.
- A server that holds a title watched is not sent a second mark because Plekt stored another spelling of it. Only
  recognising works that way: an unwatch is paired by the exact stored key, and the stored key form does not change.
- History rows of one moment that say both watched and unwatched are left out, unless a saved state settles it.
- Silo picks an item (`siloTargetPick.js`) only from complete lists: every catalog copy of the ids, also for links and
  lookups, and every season and episode row. A list cut short at the page cap gives no target. Two different episodes at
  one season and episode number give none either. Ordinary duplicate copies (4K and 1080p) are not refused: the lowest
  Silo id is picked, whatever order Silo lists them in. A film never matches a show with the same number.
- Everything left out carries a reason code (`withheldItems.js`). The Force Sync preview API returns the counts and a
  paged list; no screen shows it yet. Initial sync and Import Watched Status log the reasons, and the import counts
  unclear copies as skipped. Every initial sync mode logs one line for each title it holds and counts it in `held`
  (`initialSyncHeldLog.js`).

**Rejected:** *Picking the first or newest title for an item without ids.* It would mark one of two titles on a guess.
*Separate matching rules in each caller.* They disagreed, and each fix left another path with the old rule.

**Tradeoff:** Besides the film matched to different ids, an old Plekt entry without ids stays out of syncing when Plekt or a
server knows two titles of its name, and can keep those titles from being marked unwatched until its match is corrected.

**Enforced by:** `test/titleResolverReview.test.js`, `test/titleResolverRandom.test.js`, `test/sameNameDifferentIds.test.js`,
`test/exactMovieIdMatching.test.js`, `test/syncAndTrackerReliability.test.js`.

### 97. Store distinct title keys and check the data at every open and restore
**Date:** 2027-01-01  |  **Status:** Active

**Context** Without a provider ID, two titles such as 東京 and 京都 once had a single
playstate and resume point. Accents and vowel signs can also distinguish different titles.
Changing lookups alone cannot protect two rows with the same primary key.

**Decision** Keep the original ASCII key for ordinary titles. When the show name has
no letters or digits, ignore the episode code when deciding whether to hash. Hash the
whole title, including its punctuation, with SHA-256 and store `u.` and the first 32
hex digits. Compose Unicode, fold width, lowercase and collapse spaces, retaining
superscripts, fractions, circled numbers and symbols such as ™. A spelling that folds
to plain ASCII letters and digits uses their ordinary key. Empty titles keep their
previous value. The stored form is frozen. A search can match both けいおん! and
けいおん!! while their stored keys remain distinct.

Comparing two titles takes one of two rules, chosen at each use. Both only speak for
titles stored under a `u.` key; plain ASCII titles keep each caller's own rules.

- Recognising (already watched, echoes, rewatches, duplicates, lists, counts and import
  skips): the same non-empty title identity under decision 95, so 君の名は。 and 君の名は
  are one title. A shared provider ID makes one title and an ID on one side only changes
  nothing. A conflicting IMDb or TMDB ID makes two films; TVDB IDs alone do not, as for an
  English film. For an episode they count as they do for an English title (both TMDB and TVDB must disagree, or history must prove two shows),
  because servers often disagree on one episode ID and a watch could be recorded twice.
- Changing (delete, rewrite, merge, repair): as recognising, but conflicting IDs always
  make two titles, and the stored keys must be equal unless the two share a provider ID. An unwatched row, an unwatch, a superseding
  state, a rewatch cancel and a review dismissal are changes: they reach only their exact
  title. An unwatch reported with other punctuation therefore leaves the watch in place.

Lists that group episodes by show name, and echo keys, pay no attention to conflicting
IDs, as for English titles. "Never watched" compares names only, because different IDs
are what tell twin shows apart. `test/titleNameRules.test.js` runs each comparison.

The fixed-length ASCII digest survives the activity filters and the audit length limit.
The title remains available for display. Keeping raw Unicode or encoding every byte in
the key could lose characters or truncate the very part that distinguishes two names.

Check the rows instead of recording a one-time schema migration. Older backups and
writes by an older release can bring back old keys after any upgrade. Convert each
database under an immediate write lock, preserving watch IDs, times and dispatch
fields. Log the changed values and displaced state, and leave uncertain references
alone. Compressed activity payloads are the exception to checking every row: decompressing
them took seconds at each open, and a row's activity keys are only set when it is
inserted, so a plain open reads only the rows added since the last one. See
[recovery and limits](backups.md#older-title-keys).

**Enforced by** `test/storedTitleKeys.test.js`, `test/rekeyTitleKeys.test.js`,
`test/titleKeyRestore.test.js`, `test/titleKeyReviewMove.test.js`,
`test/titleKeyReviewMatching.test.js`, `test/titleNameRules.test.js` and
`test/syncActivityDismissal.test.js`.

### 98. Personal titles follow the same key and compare rules
**Date:** 2027-01-01  |  **Status:** Active

**Context** Ratings, the watchlist, playlists, Up Next, dropped titles and artwork built
their own keys from the letters a to z. Titles in other scripts shared one key, so one
rating, watchlist entry or removal could act on a different title.

**Decision** These keys use the [decision 97](#97-store-distinct-title-keys-and-check-the-data-at-every-open-and-restore)
rule for titles the a-to-z form cannot hold. Ordinary keys are unchanged. Recognising
ignores punctuation; changing or removing needs the stored title, or a shared ID. Two
titles of one name with different IDs stay apart, in English too, including in the
watchlist. A change with no ID that could mean either of them changes neither.

Moving stored keys keeps every row, date and status and queues nothing. One old shared
watchlist key has one history: all of it follows the title listed there, or the title of
its newest record, so that no older record comes to the front and is sent again. A row
whose new key is already taken stays where it is. Server ledger rows whose stored IDs
disagree with their own title are never removed from a server.

**Enforced by** `test/nonLatinPersonalKeys.test.js` and
`test/nonLatinPersonalKeyMove.test.js`.

### 99. An episode of a show with no ids is skipped, not matched by name

**Decision:** A watched Emby or Jellyfin episode whose series has no IMDb, TMDB or TVDB id is left out of the scan
and logged with the server name. Initial sync counts it in `held`. It is never matched by title. Initial sync with
the server as Source of Truth leaves Plekt's watch of the same show name, season and episode watched, because the
server may hold it. A lookup that fails (the server did not answer) still stops the scan.

**Rejected:** *Stopping the whole run.* One such episode blocked every other title. *Matching by title.* It can mark
another show.

**Enforced by:** `test/forceSyncPlanner.test.js`, `test/serverInitialSync.test.js`.

### 100. A played file holding several episodes stands for each of them
**Date:** 2027-01-01  |  **Status:** Active

**Context** Emby and Jellyfin list a file such as S01E01-E02 as one item with one played mark. Imports read it as its
first episode only, so the others were missing from history.

**Decision** Every import records each episode in a played file. A watched episode gets no second row. A further episode
does not take the first one's episode IDs or title, and its row has settled dispatch telemetry, so it is sent to no
server or tracker. An import never records an episode of such a file that Plekt holds as unwatched, including the first:
that would undo the decision not to write the mark. A file claiming more than 10 episodes adds none beyond its first and
is reported.

No write to such a file changes an episode Plekt holds the other way: live sync, manual marks and unmarks, Force Sync,
initial sync Combine and Add Missing, and Full Sync, including writes by item ID. An episode Plekt knows nothing about
does not hold a write. The episode a write is for is not checked against itself. A mark or unmark of a later episode
goes to the file that holds it, so marking both marks the file in either order. A resume position is written with the
played flag off, so it is held the same way when the server has the file as played.
Two shows of one name are told apart by the resolver's proof, as imports do it. A file that cannot be read is not
written: the episode is looked up again, and otherwise the write fails.

**Rejected:** *Leaving later episodes out.* The history was incomplete. *Sending the further episodes on from the
scheduled check.* A tracker would get a play nothing reported for it. *Holding only in Force Sync.* A live sync or a
manual mark changed the other episode. *Holding every write while the other episode is unknown.* Most files would never
be marked.

**Enforced by** `test/importSharedFiles.test.js`, `test/liveSharedFiles.test.js`, `test/forceSyncSharedFiles.test.js`.

### 101. A restored watch is not sent to a newly connected server
**Date:** 2027-01-02  |  **Status:** Active

**Context** A full restore never brings back server connections, so servers set up again get new connection IDs. The
restored rows name the old ones. The pending sweep saw no result for the new servers and marked every restored watch there.

**Decision** Restoring sends nothing to a newly connected server, the same as restoring with the same connections. The
restore marks each watch history row `restored`. The sweep then sends a marked row only to a server its own lines name.
On any other server it sends the row only if the backup shows the work was unfinished: the row was never sent anywhere,
or every send to that kind of server was pending or failed. This covers unwatches too. Marking a title again replaces
the marker, so that change is sent as usual. Force Sync and Add Missing still send history when the user asks.

**Rejected:** *Marking restored rows settled.* That also stops real retries, including Trakt's. *Matching old servers to new
ones by name or type.* It can guess wrong. *Comparing watch dates with the restore time.* A play imported later can be older.

**Enforced by** `test/restoredSendsFreshConnect.test.js`.

### 102. A Plex play that Plex marked watched is finished, whatever position it stops at
**Date:** 2027-01-02  |  **Status:** Active (an exception to entries 42 and 75 for the same Plex session)

**Context** Plex can mark a play watched at the credits, below Plekt's 90% threshold. The later stop then looked like a
newer partial. Plekt took the watch back and wrote the item to Jellyfin as unplayed with its position. Without webhooks
the play was stored as partly watched from the start.

**Decision (user)** A scrobble or watched flag from the same session counts as completion, and that session's later stop
below the threshold cannot undo it. The threshold and the newest-event rule stay as they are. With webhooks, the scrobble
is remembered per connection, player and item until the next `media.play`, for 24 hours at most. Without them, the view
count Plex reports must rise between the first poll of the session and its end. A rise caused by Plekt's own played write
does not count, and an unwatch made after the scrobble wins. If the view count cannot be read, the stop stays a partial.

**Rejected:** *Lowering the threshold.* It would change every server and every play. *Trusting any played flag seen during
the session.* A rewatch carries the flag from the earlier watch.

**Enforced by** `server/src/utils/plexSessionCompletion.js`, `test/plexSessionCompletion.test.js`.
