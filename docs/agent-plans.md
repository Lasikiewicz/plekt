# Plan and backlog rules

## Documentation and backlog sync

[`todo.md`](../todo.md) is the single backlog: one entry per plan. Empty standing backlogs,
including `plan/bugs.md` when it has no open bugs, are not listed. Completed plans move to
[`plan/archive/`](../plan/archive/) and leave the TODO. There is no root `TODO.md` (retired
15 September 2026).

- **Links in `todo.md` are written from the project root** (`plan/<name>.md`), because the
  user opens it in the Claude desktop app, which resolves links from the project root.
- **Plan checkboxes show progress**: use `- [ ]` for work not started and `- [-]` for work
  in progress. The latter renders as the orange single-line checkbox in the user's Markdown
  viewer. Apply this to TODO entries and plan/step checklist items; completed items use `- [x]`
  in plans only. `todo.md` never shows checked items (user-agreed 6 November 2026): it lists
  only what is still to do, so remove an item from its entry when it is done (the plan keeps
  the record).
- **`todo.md` layout** (user-agreed 26 October 2026, Hotfix section added 30 October 2026):
  title `# Plekt TODO`, then the sections in order of importance. **Hotfix: vX.Y.Z (Expected)**
  is always first: a hotfix is small, holds bug fixes only, and ships as the next patch release
  (the released version with its third digit, Z, raised by one). It is omitted while it has no
  entries and uses only the status subsections it needs, named like Release's. Next is the
  top-level **Requires Remote Testing** section (added 5 November 2026): plans whose remaining
  work is a check against remote services, which runs on `develop` and so is done before any
  Force to alpha; it sits directly after Hotfix (first when there is no Hotfix) and is omitted
  while empty. Then **Release: vX.Y.Z (Expected)** with **Work in Progress** and
  **Not Started** subsections; **Post Release (vX.Y.Z)**; and **Future Release** last. Do not add separate Last
  edited or Deferred sections. Work deferred from the current release belongs in Future Release.
  Keep the current Release above Post Release while both name the unreleased candidate version.
  After that version is released, move its Post Release section above Release while
  post-release tasks remain; when empty, keep Release above it. Each plan appears exactly once,
  in the applicable release and status subsection, as two lines, the first ending in two spaces
  (a hard line break) so they render separately:
  `- [-] [Title](plan/<name>.md) - 16 October 2026, 18:42` (use `- [ ]` when the plan has not
  started, and prefix the title with `Issue #54: ` before the link when it tracks an issue), then
  the date last worked on, with the time when known, then ` (<branch>)` when the work is on a
  branch other than `develop`, and on the second line a very brief summary (a few words, never a paragraph: `npm run todo:check` rejects a summary over 160 characters and any ticked item; commit hashes, run numbers and detail belong in the plan's "Where we are" and step files, user decision 12 November 2026). A blank
  line separates entries, and each subsection is ordered by that date, newest first. Plan
  bookkeeping (moves, merges, link fixes) does not count as work on a plan. Keep each plan in the
  appropriate release and status subsection when its state changes. There is no "Waiting on"
  section or change log: what the user must do lives in each plan's "Waiting on you", and history
  lives in the plans.
- **Release assignment for new work:** Default new plans and features to Next release, listed
  under Release. Use Hotfix or Future Release when the user explicitly assigns work there.
  Keep existing assignments until the user changes them. Use the existing Expected heading
  for backlog placement. Confirm the actual release version before Force to main. After a
  successful Force to main, `scripts/roll-forward-todo.mjs` updates
  these headings while retaining open work.
- **`plan/updates.md` is a generated ledger** (see "Release commands"), not a plan summary; it
  is never listed in `todo.md`. `plan/next-release-checks.md` is likewise unlisted: it is the
  standing release gate that Force to main reads and records into (user decision, 12 November 2026).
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
  [website isolation rules](../CLAUDE.md#website-work-is-isolated-mandatory).

### MANDATORY: keep the TODO current, and never overstate status

**After every step (not only at the end of a turn or a phase), update the owning plan's
summary ("Where we are" and the step ticks), and in [`todo.md`](../todo.md) keep the plan in its
assigned release and status subsection and rewrite its brief summary with the current date and time.**
Not optional, not waiting to be asked. "Where we are" and TODO summaries
are rewritten to the current state, never appended to;
dated detail goes only in the step file's Results. Work without an existing owner plan gets its own
focused plan. Run `npm run todo:check` after every step. The check, also run by the stop hook,
compares TODO's timestamp against the newest applicable plan summary or numbered active
step file (including split steps such as `step5a-review.md`). Design files, history,
capture directories and supporting notes are excluded from freshness. Review the actual TODO summary and checklist against the recorded results
as well. The timestamp check covers freshness only.

`npm run todo:check` also validates summary layout and history links. Fix violations instead
of bypassing the check. Layout-only migrations preserve plan dates and TODO ordering; save
TODO after the migration so its freshness check reflects that bookkeeping.

- **Distinguish "implemented", "unit-tested", and "verified".** Compiling is not tested; tests
  that stub the network are not verified against the real service. Only make true claims.
- **A step is ticked only once its own tests and checks have actually been run**, and a plan is
  `Completed` only when every step is ticked. Until then the summary says what is built and
  tested in plain words, with each outstanding check as its own unticked sub-box under its step.
- **Archive completed plans immediately**: in the change that closes the TODO item, move
  `plan/active/<name>/` to `plan/archive/<name>/`, move the summary in as `summary.md`, and fix
  relative links crossing the archive boundary. Never archive plans with unverified or deferred
  checks; incomplete, deferred, blocked, and merely implemented plans stay outside the archive.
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
