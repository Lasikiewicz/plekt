# Plan and backlog rules

## Phase completion

Finish the current phase before starting the next one. Verify every acceptance check, record the
results and update the checklist. If a check is blocked, keep the phase open and report the blocker.

Live checks are part of the phase. Run them against the test environment in the same work, creating
throwaway instances when needed, as set out in [agent conduct](agent-conduct.md). Do not leave them
for the user, a release or a later chat unless the test environment cannot do them; then record what
was tried and the exact blocker. A check passed there counts as live-verified; name the instance used.

## Documentation and backlog sync

[`todo.md`](../todo.md) is generated, never edited by hand. `npm run todo` builds it from the plan
summaries, and the Stop hook runs the same build, so it updates itself. Every open plan summary has one
`Todo:` line directly under its title:

`Todo: <section> | <wip|todo> | <issue or -> | <summary>`

- **section**: `hotfix` (Hotfix), `remote` (Requires Remote Testing), `post` (Post Release), `release`
  (the next release) or `future` (Future Release). Default new work to `release`. Use the others only when the
  user assigns them.
- **status**: `wip` (in progress, `- [-]`) or `todo` (not started, `- [ ]`). Within `release`, the status
  picks the Work in Progress or Not Started subsection.
- **issue**: `#54` when the plan tracks an issue, otherwise `-`.
- **summary**: a few words, at most 160 characters, with no journal text. Dated detail belongs in "Where we
  are" and the step files.

The entry date is the summary's `Last updated:` line, and entries are ordered newest first. Each line is
written from the project root (`plan/<name>.md`). The first section, "Recently worked on", repeats
the three most recently updated open plans across all sections. Use the local date and time
when recording work so same-day updates sort correctly. Equal timestamps sort by filename.
Keep each plan in its own release section as well. Headings follow the newest entry in
[`CHANGELOG.md`](../CHANGELOG.md): Release is the next minor version and Hotfix the next patch, so nothing
rolls forward by hand. `todo.md` lists only open work: a plan with no Todo line, or a finished plan, is not
listed. Its checked items live in the plan. `npm run todo:check` fails if the file is out of date or a Todo
line is invalid. The standing files `updates.md`, `next-release-checks.md` and `README.md` are never listed,
and `bugs.md` is listed only while it has open bugs.

- **`plan/updates.md` is a generated ledger** (see "Release commands"), not a plan summary.
- **Every open item belongs to a specific plan.** Add work to its existing owner plan when one
  exists; otherwise create a focused plan for that feature or follow-up. Do not create or use a
  catch-all loose-ends plan, and do not put individual work items directly in `todo.md`.

### Plan layout

Each plan `<name>` has these parts (user-agreed 25 September 2026):

- `plan/<name>.md`, the **summary**, written for the user in plain English, in this order
  (order revised by the user 23 October 2026): title and one-line purpose; "Waiting on you";
  Steps (a ticked checklist linking each step file, with unticked sub-boxes for each outstanding
  check); "Where we are" (one short current-status paragraph, normally 3 to 5 source lines,
  at most 120 words and 900 characters); "Background and history" containing only a link to
  the plan folder's `history.md`; and one `Last updated: <date>` line at the very bottom
  (no "Updated:" line at the top). The summary holds current status only, never dated journals,
  detailed results, implementation notes or inline historical sections.
- In every plan with steps, place "Where we are" after the complete steps section (after
  all step sections when there are several), before background/history. Apply this order to
  existing plans and plan templates as well as new plans. Reordering alone is bookkeeping:
  preserve status text, checkboxes, plan dates and TODO entry order.
- `plan/active/<name>/history.md` holds background, previous summary/status notes and dated
  cross-step history. Archived plans keep it beside `summary.md`. A standing backlog with
  another folder layout keeps `history.md` in its own associated folder. Keep the summary's
  history link relative and valid when moving or archiving it. Detailed progress, test evidence
  and results for a specific step belong in that step's Results; design decisions belong in
  `plan.md`. Preserve older migrated material in history rather than discarding it.
- `plan/active/<name>/plan.md`, the **design**: scope, decisions (with the user's answers and
  dates), safety rules, contract, acceptance criteria. No status.
- `plan/active/<name>/stepN-<topic>.md`, one small file per step: Work, Tests, and Results
  (dated entries). In Work, state the outcome, constraints, measurable checks and stopping
  point. In Results, record actual evidence and any outstanding checks. For a CSV round trip,
  restore matching watch history into an empty test library, check a repeat import adds zero
  watches, and check the malformed-row report. Record counts and any provider checks still
  pending. Keep evidence in the step it belongs to and each file under about 15 KB. Split
  a step (5a, 5b) when needed.
- Files a plan creates (check scripts, probes, fixtures, data) live in a subfolder of its
  folder, for example `plan/active/speed/checks/`, never in the repo root or loose in `plan/`.
- On completion the folder moves to `plan/archive/<name>/` and the summary moves in as
  `summary.md` (see [`plan/archive/README.md`](../plan/archive/README.md)).

`plan/` is git-ignored, so moving or deleting a plan file cannot be undone from git; keep a copy
in the session scratchpad before a restructure.

When implementing or finishing planned work, update its step file and summary in the same
change. If user-visible behavior changes, also update the relevant `docs/` page and README
section. Before closing a plan, verify code and docs both describe current behavior.

### MANDATORY: what plans contain

- **A plan holds what the user wants, how to implement it, and how to test it**, plus status
  (summary only), progress notes and results (step files), and background/history (`history.md`).
  Nothing else becomes a work step. Every future update must keep this separation: rewrite
  the current-status paragraph, put dated step evidence in Results, and put cross-step history
  in `history.md`. Never append a journal to "Where we are" or expand the summary's history link.
- **Ask behavior decisions when they come up.** When implementation reaches a product or
  behavior choice (what the user sees, when something syncs or deletes, thresholds, conflict
  rules), stop and ask the user then, with the recommended option first, and record the answer
  in `plan.md` as a decision. Never pick a default, build it, and log it as a "scoping call
  awaiting review". Pure implementation details (module layout, helper functions) need no
  question. Continue independent work while waiting for the user's answer.
- **"Waiting on you" holds only what blocks the plan now**: a question asked while the plan is
  running whose answer the next piece of work needs, or an action only the user can take
  (a sign-in, an account, a manual check) that the current step needs. Questions for a later
  step are written into that step file's Work ("when this step starts, ask ...") and asked
  then, never listed in advance. When nothing blocks, it says "Nothing."
- **Keep website work out of app feature plans.** Do release-related website captures,
  recaptures, docs and preview checks in the Force to main website update gate. Handle
  standalone website work under the [website procedure](websiteupdate.md) and the
  [website isolation rules](../CLAUDE.md#agent-guidelines-always-hold).

### MANDATORY: keep the TODO current, and never overstate status

**After every step (not only at the end of a turn or a phase), update the owning plan's summary ("Where we are",
the step ticks and its `Todo:` line).** Not optional, not waiting to be asked. "Where we are" and the Todo summary
are rewritten to the current state, never appended to; dated detail goes only in the step file's Results. Work
without an existing owner plan gets its own focused plan. The Stop hook regenerates `todo.md`, and
`npm run todo:check` confirms it is current and valid; run it after every step. It also validates summary layout
and history links, so fix violations instead of bypassing the check.

- **Distinguish "implemented", "unit-tested", and "verified".** Compiling is not tested; tests
  that stub the network are not verified against the real service. Only make true claims.
- **A step is ticked only once its own tests and checks have actually been run**, and a plan is
  `Completed` only when every step is ticked. Until then the summary says what is built and
  tested in plain words, with each outstanding check as its own unticked sub-box under its step.
- **Archive completed plans immediately**: in the change that closes the TODO item, move
  `plan/active/<name>/` to `plan/archive/<name>/`, move the summary in as `summary.md`, and fix
  relative links crossing the archive boundary. Never archive plans with unverified or deferred
  checks; incomplete, deferred, blocked, and merely implemented plans stay outside the archive.
- **Keep `plan/bugs.md` open-only**: `plan/bugs.md` holds open (`[ ]`) and in-progress (`[-]`)
  bugs only. As soon as a bug is fixed or closed, remove it from `plan/bugs.md` immediately and
  move its record to `plan/bugs/history.md` (with detailed write-ups under `plan/bugs/fixed/`).
  When no open bugs remain, `## Steps` reads `No open bugs.`. `npm run todo:check` fails if any
  top-level `[x]` bug remains in `plan/bugs.md`.
- **List what is NOT verified explicitly, with the failure mode**, in the owning step file.
  "Emby `DatePlayed` unconfirmed - a wrong format degrades silently to watched-dated-today while
  still reporting success" is useful; "some testing remains" is not. The summary's sub-box says
  the same in plain words.
- **Record the user's answers to behavior decisions** in `plan.md` (see "what plans contain");
  unanswered behavior choices are asked, not recorded as pending reviews.
- **Never mark a downstream plan unblocked** until the upstream plan reaches `Completed`.

A task is finished when it is verified, not when it is written.

### Decision records

[`docs/decisions.md`](decisions.md) preserves the reasoning behind deliberate calls. Add a
numbered entry only when all three hold: a plausible alternative was rejected, the reason is not
visible from the code, and undoing it would cost real time, data, or user trust. Not for ordinary
implementation choices, things already in a feature doc, or release bookkeeping. Append in date
order, never renumber, and mark reversed decisions superseded with a pointer instead of deleting.
Before changing behavior that looks unnecessarily cautious (a dropped sync signal, an extra
confirmation, a seemingly redundant guard), check `docs/decisions.md` first.
