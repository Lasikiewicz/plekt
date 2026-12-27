# Plekt Companion

Plekt Companion is a browser extension that reads Netflix and Prime Video history in a browser where the
user is signed in, and sends it to their own Plekt. This document covers the server side: tokens, the three
routes the extension calls, how uploads are stored and matched, which of them become watches, and the Companion
review page.

**What works today:** the whole server side. The extension is a separate project with its own [releases](https://github.com/Lasikiewicz/plekt-companion/releases/latest).

## Files

| Area | Files |
| --- | --- |
| Extension routes | `server/src/routes/companion.js` |
| Token settings route | `server/src/routes/companionTokens.js` |
| Review page route | `server/src/routes/companionReview.js` |
| Rules, storage, matching, history and review | `server/src/utils/companion/` |
| Title and episode matching shared with the Netflix CSV import | `server/src/utils/titleMatcher.js` |
| Settings card and the sign-out button | `public/modules/companion-settings.js` |
| Companion review page | `public/modules/companion-review.js`, `companion-review-issues.js`, `companion-review-view.js`, `companion-review-episodes.js`, `companion-review-confirm.js`, `companion-review-progress.js`, `companion-review-match.js`, `companion-review-nav.js` |
| Tests | `test/companionStorage.test.js`, `test/companionHttp.test.js`, `test/companionSettings.test.js`, `test/companionMatching.test.js`, `test/companionJobTurns.test.js`, `test/companionDuringRefresh.test.js`, `test/companionReviewView.test.js`, `test/companionImportProgress.test.js`, `test/companionImportLock.test.js`, `test/companionReviewPage.test.js`, `test/companionHistoryRules.test.js`, `test/companionHistorySending.test.js` |

## Install

Open **Settings > Connections > Plekt Companion** for the [latest extension release](https://github.com/Lasikiewicz/plekt-companion/releases/latest) and the [browser installation guide](https://plekt.net/docs/companion/#install-plekt-companion).

## Tokens

Settings → Connections → Plekt Companion shows what Netflix and Prime Video brought and how much waits for review, the user's own browsers, and the steps to connect another one. A new token (`plkc_` plus 32 random
bytes) is shown once, with the Plekt address to enter beside it. Users other than the install administrator
get an address ending in `/u/<name>`.

- Only a SHA-256 hash and a short prefix are stored, in the user's own database. Tokens are left out of backups,
  logs and every later response. Before a full restore Plekt keeps a safety copy of the whole database, which includes the hashes but never a token.
- A user can connect up to 25 browsers. Revoke deletes the token's row, so it stops working at once.
- Signing out sessions and changing a password leave tokens working. Removing a user deletes their tokens even
  when their data is kept.
- `GET /api/companion-tokens`, `POST /api/companion-tokens` and `DELETE /api/companion-tokens/<id>` need a normal
  signed-in session. Each user manages their own; the routes are not limited to administrators.

## Extension routes

| Route | Purpose |
| --- | --- |
| `GET /api/companion/status` | Contract version, history id, first-sync states, review counts, last upload |
| `POST /api/companion/first-sync` | `start`, `finish` or `skip` for one service profile |
| `POST /api/companion/watches` | Up to 50 items, one result per item |

`client` in a request body holds the extension's version, its browser and the time zone. All three are optional,
because Firefox users may switch them off: a new browser then shows no version in Settings, and day-only matches use the server's time zone.
An outdated extension is still noticed, because it compares its own version with `minimumExtensionVersion`
(`COMPANION_MIN_EXTENSION_VERSION` in `contract.js`) from the status route. It then stops and tells the user to update.
What is sent, the setup guide and the warning users accept are in the extension's own repository.

Other users call the same routes under `/u/<name>`. `Authorization: Bearer <token>` is the only sign-in accepted.
Cookies and API keys are ignored on these routes, on both the plain and the `/u/<name>` path, so the cross-site
check is not needed there and is skipped. It applies unchanged to every other route
([decision 85](decisions.md)). There are no CORS headers: the extension relies on its own host permission.

A user who is unknown, stopped or disabled gets the same `404`. Bodies are limited to 256 KB. Each token may make
120 requests a minute; 10 refused tokens from one address in 15 minutes lead to `429`, which never blocks a
valid token.

| Code | Status | Meaning |
| --- | --- | --- |
| `COMPANION_TOKEN_INVALID` | 401 | Missing, unknown or revoked token |
| `COMPANION_CONTRACT_UNSUPPORTED` | 400 | The extension speaks another contract version |
| `COMPANION_TOO_MANY_ITEMS` | 400 | More than 50 items |
| `COMPANION_TOO_LARGE` | 413 | More than 256 KB |
| `COMPANION_HISTORY_CHANGED` | 409 | The history id in the request is no longer current |
| `COMPANION_FIRST_SYNC_REQUIRED` | 409 | The user has not chosen what to do with existing history |
| `COMPANION_IMPORT_ACTIVE` | 409 | Another import is running for this profile |
| `COMPANION_IMPORT_REPLACED` | 409 | Another browser took over this import |
| `RESTORE_ACTIVE` | 409 | A restore is running; try again later |
| `RATE_LIMITED` | 429 | Too many requests; see `Retry-After` |

## First sync

Each service profile has one first sync. `start` answers with an `importId` and a cutoff, which never moves.
Uploads that carry the import id, and anything watched before the cutoff, are stored as `first_sync`. `skip` means
"start from now": anything older than its cutoff is answered `ignored` and not stored.

A second browser gets `COMPANION_IMPORT_ACTIVE` until it sends `takeover: true`, which replaces the import id and
stops the first browser. The browser that started an import can repeat `start` when its answer was lost.

The browser saying `finish` ends the reading, not the import. An import is over when Plekt has also dealt with what came in, and the job
then sets `companion_first_syncs.settled_at` (`importState.js`). Later uploads, late entries and the user's answers never clear it. A
takeover does, and so does a revoked browser that is connected again with a new token and goes on under the same import id.

## Stored observations

One play is one row, identified by service, profile, service item and watch time. Repeating an upload changes
nothing. Later reports can only raise the progress or the session length, turn `serviceFinished` on, or replace an
unknown content type.

Besides the title, time and progress, a Netflix item may carry `sessionMs`: how long its latest session lasted, a whole
number of milliseconds up to seven days. It is the difference between the two times Netflix gives. Prime Video has no
such pair, so the field is refused there (`session_length_not_supported`).

| Result | Meaning |
| --- | --- |
| `accepted` | Stored |
| `duplicate` | Already stored |
| `below_threshold` | Stored, but not watched far enough by the user's **Mark as watched** percentage |
| `ignored` | A trailer, an extra or a Prime Video clip (its type is unknown and its name starts with "Clip:"), or older than a "start from now" cutoff |
| `rejected` | Not valid; `reason` says why, and the other items are still stored |

Each request is one transaction, so an interrupted upload stores either everything or nothing.

## Matching

The `companion_match` background job matches stored items. The worker looks for waiting items every 30 seconds, so
work left by a crash or a cancelled job is picked up again. One run takes up to 40 items or 10 seconds, then every
other user's jobs get a turn. It waits while a scheduled tick syncs, and runs while the tick only refreshes air dates and
the calendar. A restore stops it, and it starts again afterwards.

| Status | Meaning |
| --- | --- |
| `received`, `matching` | Waiting for the job, or being matched. `matching` older than 5 minutes is taken again |
| `matched` | Matched, or approved by the user (`approved_at`, with their date in `approved_watched_at` and the questions they answered in `approved_reasons`), and waiting to be saved |
| `needs_review` | Waiting on the Companion review page; `reasons` says why |
| `recorded` | Saved as one or more watches |
| `duplicate` | The same play as a watch Plekt already holds |
| `ignored` | A trailer, older than an unwatch or a deletion in Plekt (`reasons` says `unwatched` or `deleted`), or a first-sync item with unknown progress whose title already has a watch (`watched`) |
| `dismissed`, `below_threshold` | Not used |

- Episodes match by title, by the same rules as the Netflix CSV import. Season and episode numbers from the service
  only narrow a title match; they never replace one. One item can cover several episodes.
- An item waits for review with `match` (no single match), `date` (the date looks wrong), `progress` (how much was
  watched is unknown) or `type` (it may be a trailer or an extra). Three more reasons come from saving, below.
- A film of exactly the year the service names wins over a same-named film one year away, unless that one has more TMDB votes. When several films share both the name and that year, Plekt takes one only if it has at least 50 votes and ten times those of each other one.
- Prime Video sells shows under names such as "Some Show - The Complete First Season" or "Some Show, Volume 4". When the
  full name finds nothing, the show's own name is searched (`editionName`).
- Among same-named shows, episodes TMDB only calls "Episode 4" are no evidence for a show, unless the service uses that same name.
- A same-named show or film first released after the watch is not in question. Of same-named shows, one with at least 50
  votes and ten times those of each other one is taken; its episode must still be found by name or by number.
- A film without a year follows the same votes rule. In a real history 105 of 107 such answers were right.
- Netflix's own number of a film, or of a show whose name it no longer gives ("Unnamed Netflix show 123"), says which title
  it is. `netflixIds.js` reads the pairs from `server/resources/netflix-ids.json` ([metadata](metadata.md)); nothing is looked up
  online by Netflix number. A film released after the watch, or more than 3 years from the service's year, is not taken
  this way. It agreed with 362 of 364 films matched by name. Of same-named shows, the only one in that list is taken
  for Netflix items (67 of 67).
- An episode name may differ from TMDB's by a counter or the show's name in front, by articles, or by a word in a long name when no
  other episode comes close (`episodeNames.js`): 4,419 of 5,222 known episodes found this way, none wrong.
- Netflix calls some episodes only "Episode 5", with no season, and names some in a way TMDB does not. `netflixNumbers.js`
  reads Netflix's own ids, which follow each other within a season and leave a gap before the next one:
  - Immediate known neighbours on both sides in one unbroken run (3 or more) say which episode lies between them. A wider gap
    between known episodes, or known episodes on one side only, is a suggestion.
  - Runs of "Episode 1, 2, 3" get the season when only one placement fits: rising ids are rising seasons, the season has these
    numbers and had been shown, a gap of one id is the very next season, and a special lies between the seasons it was shown between.
    Several runs that all begin at episode 1 began at season 1. When a show already has matched seasons, a unique placement is only
    taken automatically if the matched seasons rise strictly with Netflix's ids (no inverted or split seasons) and the new block
    starts at episode 1 with at least 3 episodes; otherwise it waits as a suggestion unless it shares an already matched season's
    id block directly.
  - A run from episode 1 right after a known season is a suggestion (`guess` in `suggestions_json`), which the user confirms.
    A suggestion whose name says much the same as TMDB's is taken without asking.
  - Not used: "a lone run from episode 1 is season 1" was right only 63 of 78 times.
  Before those stricter anchored-season and immediate-neighbour guards, testing by hiding known answers in a real history of
  4,600 episodes gave 7,645 sure answers of which 7 were wrong, and 790 suggestions of which 6 were wrong.
- The service may give no date. The extension then sends `watchedAt: null`, which is stored as 0 (`NO_DATE`). Nothing is
  made up: the item waits with `date` and cannot be approved until the user fills one in.
- `match_rules` says which version of the rules last looked at an item. Raising `MATCH_RULES` in `matchStore.js` makes the job
  look once more at items that wait without a match. Items with a match are left alone.
- When a lookup fails, Plekt asks TMDB for something else (`outage.js`). If that fails too, TMDB is away and matching pauses for 5 minutes.
  If it answers, the trouble is that one title. It is retried after 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours, then
  waits for review. The other titles go on, and after three tries (about 7 minutes) an import no longer waits for it.
- Imports the browser has finished are matched before one that is still being read, so two imports do not hold each other up.

## Unknown progress

A service forgets how much was watched of titles it no longer offers, so a first sync can bring thousands of matched
items whose only reason is `progress`. When nothing else is left for the job, `unknownProgress.js` checks each one:

1. Every film or episode in it already has a watch in Plekt, from any source: left out (`ignored`, `watched`).
2. The next episode of the show, in the same service and profile, was started 15 minutes to 30 days later
   (`NEXT_EPISODE_MS`): it counts as finished, and the rules below apply. In a real Netflix history this was right for
   98.5% of 2,501 episodes up to 7 days, and for 97.3% of 111 between 7 and 30 days. Beyond that it falls to about 91%, and
   within 15 minutes to 82%.
3. Netflix only, because it gives the time a play started: the profile started nothing else for at least 90% of the episode's
   runtime (`stayedToTheEnd`), and one of these is true:
   - it ends its season and the two episodes before it were watched in order (97.2% of 214 right), or
   - something was started within 1.3 runtimes, and the episode before it or a later one was watched within 30 days (98.0% of 51).
   A film is never assumed to be finished: of films with known progress only 62% were.
4. Otherwise it keeps waiting and never counts as watched by itself. The review page has a tab for the films and one for the shows,
   **Finished? Films** and **Finished? TV**: tick what was finished and add it, and leave the rest out together. An item that still needs a match is under **Which title** or **Which episode** first.

This covers first-sync items only. Later plays with unknown progress wait one by one. The check runs again when an item
arrives or gets a match. One that is under way first goes on to its end, so an import that is still being read never sends another one
back to the start. An entry that cannot be checked waits for the user, and the rest is still checked.

## Which plays become watches

The same job saves matched items, oldest play first. The rules, the watches, the watched state and what has to be sent
are one database transaction (`recorder.js`; the rules are in `playRules.js`), so an interrupted save leaves the item
`matched` and nothing else. During a first sync, a matched film or episode with an existing Plekt watch is skipped
and counted as already watched. For a multi-episode match, the remaining episodes can still be added. Normal syncs
continue to use the repeat and duplicate checks below. Each remaining film or episode is checked in this order:

1. **Date.** Once a Netflix item is matched, Plekt uses the playback time Netflix reported. Missing and future dates
   need a date from the user. Prime Video still uses the release-date check, with one day of room for time zones.
2. **Same play.** Two Companion plays within 10 minutes are one play. Against another source the gap can be the runtime
   plus 10 minutes, because some services give the start and others the end. A Netflix CSV row that holds only a day
   matches a play on that day in the browser's time zone. A watch one play has claimed (`companion_watch_links`) cannot
   be claimed by another. With two possible answers, or an unknown runtime and a gap of up to 3 hours, the item waits
   with `duplicate`.
3. **Newer decision in Plekt.** A play that is older than an unwatch or a deletion, or that had already arrived by then,
   changes nothing. Deletions are remembered in `companion_deletions`, whatever the source of the deleted watch.
4. **Repeat.** A finished title that Netflix lists again counts as watched again only when the session was about as long
   as the title: 75% to 200% of the runtime (`FULL_SESSION`). Faster playback makes a session shorter and pauses make it
   longer. A shorter session, or no session length, waits with `repeat`. Prime Video only reports a title as finished
   again after it was started from the beginning, so that is a new watch.
5. **Too soon.** A play within 24 hours of another watch of the same title waits with `duplicate` (`TOO_SOON_MS`),
   because it is more likely one viewing written down twice. A row that holds only a day is compared by its day in
   step 2 instead. Someone who has already answered `duplicate` or `repeat` for the item is not asked again.
6. **Otherwise it is a new watch.**

- An item that covers several episodes waits as a whole when one of them has a question.
- A title that was partly watched again after the play keeps its position, and the play only joins the history.
- A play at least as new as every other watch sets the watched state. During an active show rewatch, a current play
  completes its episode; an older or first-sync play never does.
- A watch the database refuses, or whose runtime TMDB cannot give while it does answer for others, is tried three times in about 6 minutes and then waits with `save`. Approving it tries again.
- While the metadata service is away, plays that need a runtime to compare with existing history wait.

## What is sent

| Watch | Source | What happens |
| --- | --- | --- |
| Watched in the 3 days before it arrived, outside a first sync | `companion` | Sent to media servers, Trakt and Simkl like any live watch |
| First sync, or older than that | `companion_history` | Kept in Plekt. No tracker write, no Up Next push and no watchlist change |

Saving sends nothing itself. The normal pending sweep sends current watches to media servers and Trakt within about a
minute, and finds them again after a crash. Simkl gets them with its next half-hourly batch, like every other watch. Trakt keeps every play, so a repeat is only added there, and its history is read before a retry so a lost
answer does not add it twice. Simkl never gets a repeat. When Plekt already holds a later watch of the title, the media
servers keep that date and only the trackers get the play.

Older watches reach a media server only through the library check, which marks titles the server has with their original
date, or through a sync the user starts. A watch-history restore does not send them to Trakt.

## Backup before a first sync

Plekt makes one watch-history backup just before it saves the first watch of a first sync. A retry or a takeover reuses
it (`companion_first_syncs.backup_name`), and an empty import makes none. If the backup fails, nothing from that first
sync is saved and it is tried again after 5 minutes. The newest five are kept, plus any that a running import still uses.

## Companion review page

While an import of a service runs, its page shows only the progress: no list, no tabs, and nothing can be selected or answered. The list opens by itself
when the import is over, also on a page that is already open. Netflix and Prime Video are independent. The server refuses an answer for a service
profile whose import runs with `409 COMPANION_IMPORT_RUNNING`, and changes nothing. There is no way in before the end.

After that, an answer never locks the page again. What an answer started is one line, "Plekt is working on 1 entry", and the other entries and tabs stay.
When the last entry of a tab is answered, the next tab that has entries opens.

`/companion-review` has its own sidebar entry, shown only while items wait or an import runs. Netflix and Prime Video each have a service button with live import status or the review count,
and their own import result, tabs and list. The tabs are Finished? Films, Finished? TV, Which title, Which episode, Check date, Duplicate or rewatch, Not identified and Other. Each shows its number of rows, and an empty one is hidden.
Items are grouped under their show and can be ticked, and added or left out together. **Select all** and the bulk buttons cover the open tab only.

Every count is a count of rows: a film is one, a show is one however many episodes wait. The numbers on the service buttons, in the sidebar, in Settings
and in the extension leave out the two Finished? tabs, because those titles may not have been watched at all. When nothing else waits, the service button and Settings say
"Maybe not finished" and the sidebar entry stays without a number. A service whose import runs is in none of these counts, and Settings says "Importing".

Each card has the poster, a question (`companion-review-issues.js`), its answers as buttons, and exactly what the
service sent, with "Not sent" for what it left out: a line for one item, a table for several. An item waits with one question at a time, and the match comes first:

| Question | When | Answers |
| --- | --- | --- |
| Which show, which film | Several have that name | One click on the right one, or a search |
| Which season | The show is known, the service sent only "Episode 5" | The likely season, or a list of the seasons that have these episodes |
| Which episode | The show is known, the episode's name is not in its list | The likely episode, or a choice from the list |
| Trailer, date, duplicate, rewatch, not saved, finished or not | The match is known | Add it, choose a watch date, or leave it out |

- Picking a film, a show or an episode opens a confirm window first (`companion-review-confirm.js`): poster, summary, what the
  service sent, and for one film or episode the date to use. The choices are the service's date, day of release, after the
  last episode, now, or any date. Confirming matches the item and adds the watch in one request (`watched: true`).
- A show's card says which of its episodes Plekt has as watched (`watchedEpisodes` in `titleRows.js`). **Show all episodes** lists
  them by season (`companion-review-episodes.js`), and one that is not watched and not waiting has Plekt's ordinary **Mark watched**.

- An answer that adds the item puts it in watch history within about half a minute, by the rules above. It answers only
  the question that was asked, so an item can come back once with another one. An item without a match cannot be added.
- A match is remembered for that service and item id. The same title reported at another time gets the same answer, and later
  episodes under that show name go to the chosen show. After each answer `netflixNumbers.js` runs again for the rest of the show.
- **Not identified** holds the items no film or show was found for. A match can still be chosen for each. They can be left out together.
- **Leave out** removes the item from the list. It never marks anything unwatched and sends nothing.

### Import progress

The page lists the steps of an import and marks each as done, now, or still to come (`progress.js`, `companion-review-progress.js`). The running step
says what Plekt does, how many entries are done and how many are left, and when something last happened. It is read again every 5 seconds, and the list
every 20. A finished import is one line, shown for 24 hours. These numbers count single entries of first-sync items, not rows, and the page says so.
A screen reader hears only a change of step, from a line of its own (`#companionReviewStep`).

| Step | When | Number |
| --- | --- | --- |
| Reading from your browser | The extension has not finished the import. Entries are matched meanwhile | Received, checked and left. There is no total, because the services do not give one |
| Matching titles | The browser is done and entries are `received` or `matching` | Checked of all entries |
| Adding watches to your history | Entries are `matched` and not saved yet | Done of all entries |
| Checking entries without progress | Everything is saved and the [unknown progress](#unknown-progress) check of this import is not over | Checked of the entries it covers. What it finds is saved while it goes on |
| Ready to review | `settled_at` is set | |

An import goes on without the browser once that has sent everything, and after a restart of Plekt. The page names what holds one up:

| Reason | How it ends |
| --- | --- |
| The browser sent nothing for 3 minutes | Only the browser can read the service. The extension goes on from where it stopped when that browser is open again |
| That browser was revoked | Not a wait: what it sent counts as the whole import. The list then opens with a note that the rest was not read, until another browser takes the import over |
| A restore or a Plex managed user move runs | When that is finished or cancelled |
| TMDB does not answer | Tried again after 5 minutes, for as long as it is away |
| The backup before a first import failed | Tried again after 5 minutes. The page says what is wrong with the backup folder when Plekt knows |
| Entries that could not be looked up | They hold the import up for three tries, about 7 minutes. Plekt goes on trying after the list has opened, then asks the user |
| A stopped Plekt was checking entries | They are taken up again after 5 minutes |
| The job failed | It is started again within a minute |
| Plekt's other background work comes first | Shown when the job has work and has done nothing for 45 seconds. It is normal just after a start: the job waits for the syncing part of a scheduled tick |

The job keeps what it last said about itself in `companion_state.job_json`, so the page is right when the web and worker parts of Plekt run apart.

| Route | Purpose |
| --- | --- |
| `GET /api/companion-review` | The waiting items; `?summary=1` gives only the counts, `unfinished` (a Finished? tab has items) and `importing` (an import runs), `?progress=1` only the import progress |
| `GET /api/companion-review/show?tmdbId=` | A show's episodes, for picking by hand |
| `POST /api/companion-review/approve`, `/dismiss`, `/match` | The user's decisions |

These need a normal signed-in session and act on the active user's own items. Answers for a service profile whose import runs get `409`
with `COMPANION_IMPORT_RUNNING`, and nothing of a mixed answer is saved. A metadata service that does not answer
gives `424` with the reason, because `5xx` answers never carry a message.

## History id

`companion_state.history_id` names the current watch history. Every upload must carry it. It changes with a data
wipe, a factory reset, the first batch of a restore that replaces watch history, and a watch-history restore in
replace mode. Stored observations and first syncs are cleared at the same moment, so an open browser cannot send
old items into the new history. All Companion routes answer `RESTORE_ACTIVE` while a restore runs.

Saved matches and remembered deletions are included in full backups. Remembered deletions are also in
watch-history backups.
