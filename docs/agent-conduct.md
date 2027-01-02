# Agent conduct reference

## Token efficiency

Cost is driven by context size multiplied by the number of calls: every call re-sends the whole
conversation. Keep both small without cutting any verification.

**Session hygiene**

- **One task per session.** At a plan-step boundary or task completion, record the next item,
  plan summary, step file and open decisions. When a handoff is due, start the next session
  with that context if the host permits it and the continuation is authorized. Share its
  link. If launching is unavailable, report where the handoff is recorded.
- **Checkpoint long runs.** Within a plan step, write progress into the step file's Results
  and compact to continue.
- **Context budget.** A local hook (`.claude/hooks/context-budget.mjs`) reports the context size
  past 150k and 250k as cost warnings, at each prompt and once per level mid-task. Past 150k,
  mid plan step, write progress into the step file's Results, then auto-compact (target about
  200k tokens or less) and carry on within the step, including past 250k. At a plan-step boundary
  or task completion, use the handoff above for any next item. Past 250k, prepare the handoff
  before starting another step.
  In a sample of ten Claude Code sessions, 91% of input tokens were spent above 200k context
  ([archived plan](../plan/archive/agent-token-efficiency/plan.md)). Evaluate workflow changes
  separately using the [evaluation guide](agent-evaluations.md). If a single
  plan step has already been compacted twice, finish the current item and, at the next natural
  boundary within that step, write Results and hand off. Force to main is exempt: while its
  release lock is held the hook stays silent, and the run continues in the same session (keeping
  reads bounded) until the next stop its skill names.
- **Stale sessions.** When a large session resumes after an hour or more away, its cache may
  have expired. Use the plan summary for the next handoff.

## Orchestration

1. **Main chat.** Decide inline or delegate using the criteria in [CLAUDE.md](../CLAUDE.md).
   Keep lookups bounded, then brief workers, review their evidence, integrate their work
   and own user decisions and gated steps. Quick edits and named workflows use their own
   roles, checks and approvals.
2. **Authorization.** Dispatch reads and edits already authorized by the user's request
   where the host permits. Existing approvals apply to behavior choices, external writes,
   commits, pushes, deploys and publishing. Pass through only the permissions the work needs.
3. **One worker per job.** Have the same worker locate, edit and verify. Batch related
   small items. Run independent read-only work in parallel when it saves time or isolates
   large outputs. Workers carry out their own briefs without delegating further.
4. **Model routing.** Check current availability, recent quota errors and remaining
   allowance where visible. Prefer the current provider and start at the lowest tier
   likely to succeed. Use standard service when offered. Switch providers only with user
   authorization or when a named workflow specifies the provider. Check the host's model
   list before dispatch. These are defaults and a workflow's specified model takes precedence.

   | Tier | Claude | Codex | Antigravity | Work |
   | --- | --- | --- | --- | --- |
   | Light, low effort | Haiku 5.5 | Luna | Helium* | Bounded lookups, log filtering, known commands, mechanical docs edits |
   | Standard, medium effort | Sonnet 5.6 | Terra or Sol for harder work | Hydrogen* or Carbon* | Features, refactors, fixes, tests and browser checks |
   | Heavy, high effort | Opus 5.6 | Astra or Sol on high effort | Neon | Architecture, concurrency, sync, watch history, database, imports, sign-in, security and high-risk reviews |

   *Antigravity's lighter tiers are provisional. Start Heavy work on a Heavy model.
5. **Brief.** Give the outcome, exact checkout, owned paths, entry points or code-index
   pointers, active permissions, checks and stop conditions. Tell the worker to preserve
   other changes and return evidence without further delegation.
6. **Return.** Aim for 15 lines. Include the outcome, every changed path, exact commands and
   exit codes, pass/fail/skip counts when reported, blockers and a `Not verified` line.
   Keep long logs and audits in the session scratchpad and return the path.
7. **Shared checkouts.** Work in the chat's [task folder](task-workflow.md). Allow one writer at a time per checkout. Serialize writes to
   shared test instances. Record status, owned-file diffs and any untracked owned files
   in the scratchpad before dispatch. Have the worker recheck its files before editing
   and stop on overlap. Review changes against that baseline and preserve edits owned by
   others. Use isolated worktrees when they have the required inputs. Give workers absolute
   paths to ignored instructions or skills missing from the worktree.
8. **Verification.** Read small diffs and, on larger changes, inspect the stat, risky
   hunks and verification evidence. Use focused output and quiet gates that preserve exit
   status. Reuse passing checks while their inputs stay the same. Workers run focused checks
   and report the results. The main chat runs any required full build after integration.
   Give Heavy logic changes an independent read-only review where the host permits.
9. **Retries.** After two different unsuccessful attempts at a blocker, return the
   evidence. Escalate one tier when additional capability can help. Stop retrying promptly
   on quota, permission or missing prerequisites. Expected failing tests during development
   are part of verification.
10. **Reuse and fallback.** Send corrections to the worker that owns the job when the host
    supports follow-ups. Start fresh for a new job or a worker with a large context.
    If delegation is unavailable, carry on inline within the task's permissions unless
    the workflow requires an independent role.

**Working style:**

- **Verify code changes.** For small edits meeting the inline criteria, run the affected
  tests and report the verification scope. For other code changes, run focused tests during
  development. For ordinary tasks, the build run by [`task.js merge`](task-workflow.md#merging)
  is the final check. Run a full build before approval only when needed to verify the task.
  Named workflows use their own checks. `npm run build` invokes the same suite as `npm test`.
  Confirm the build reached the tests before reporting test results. Repeat checks when their
  inputs change, when diagnosing a failure, or when the workflow requires a separate run.
  `npm run docs:check` checks the code indexes against generated content in memory.
  `npm run code-index` rewrites the three indexes. Regenerate when relevant source changes and
  review the resulting diff for unrelated changes. Run `npm run todo:check` after every plan step; the Stop hook regenerates `todo.md`.
- **Explore efficiently.** Run independent searches and reads in parallel in one message. Use
  Grep with small context, or Read with `offset`/`limit`, instead of `sed -n` ranges, whole-file
  dumps, or unbounded `git diff` output. Do not re-read a file already in context unless it
  changed. Before a repo-wide Grep for a route, function or module name, check
  [`docs/code-index.md`](code-index.md) (routes) or [`docs/code-index-server.md`](code-index-server.md) /
  [`docs/code-index-public.md`](code-index-public.md) (modules); it names the owning file, so the Grep can target that one
  file. Use a known owner directly when the request identifies it unambiguously. Keep reads
  bounded in either case.
- **Edit with the Edit tool**, not ad-hoc Python/shell rewrite scripts.
- **Avoid permission prompts.** Each Bash call that is not allowlisted stops the user for approval.
  - Create and change files with Write/Edit, never `cat > file`, heredoc redirects, `sed -i`,
    `cp` backups, or inline `node`/`python` rewrites.
  - Put probe scripts and temporary files in the session scratchpad, not the repo root, so no
    `rm` cleanup is needed. Prefer `curl -s http://localhost:5056/...` or `node -e` over a new
    script file when a one-off query is enough. Run scratchpad scripts as
    `node "<absolute scratchpad path>/x.mjs" args` (the form a local allowlist can match); never
    through a shell variable (`Q=...; node $Q`) or after `cd`, which prompt every time.
  - Do not chain an allowlisted command (`npm test`, `node --test`, `npm run server:restart`,
    `curl` to localhost) with one that needs approval; one unapproved part prompts for the whole
    line. Run the part that needs approval as its own call, or find an allowlisted form.
  - Temporarily mutating source to prove a test fails is fine, but do it with Edit and revert
    with Edit.
- **The agent runs the live checks.** The test environment (local server, connected test
  instances and throwaway instances) stands in for a live install. When work needs a live check,
  run it there as part of the same work, without asking who will do it or offering it as a
  follow-up. This covers starting the test containers, creating throwaway instances, writing to
  the test servers and any browser steps the check needs there.
  - Leave a check open only when the test environment cannot do it: it needs a person (a sign-in,
    a physical device, a judgement on looks), or a service or state that cannot be reproduced
    there. Try first, then record what was tried and the exact blocker in the plan step.
  - "Not checked on a live install" is not a blocker when the test environment can run the check.
  - Follow the user if they say they will check something themselves or ask to skip it.
  - Clean up afterwards: remove every instance, account and test record created, restore changed
    state, and confirm it is gone. Report anything left behind.
- **Test setup comes from `.claude/local-environment.md`.** Read it before any test, including
  browser checks, and use only the local server, the test instances it lists and throwaway
  instances created under its rules. The user's real services are in
  `.claude/live-environment.md` and are used only when the user explicitly asks in that request.
  "Live check" in a plan means the test environment, never those services.
- **Browser checks: Chrome BrowserSkill (`bsk`) by default, text first, screenshots last.**
  For nonvisual service checks, prefer the local API. When testing in a browser or asked to
  check a URL, use Chrome BrowserSkill (`bsk browsers`, then target Chrome with
  `--browser <id>`) with maximised windows by default instead of built-in preview/browser
  tools, unless the user explicitly asks for another browser/tool or `bsk` is unavailable.
  Use page text or the accessibility tree where possible. Capture only the views needed for
  visual evidence. Filter logs and return a short result with evidence when delegating.
- **Large files: search, never read whole.** A hook denies whole-file `Read` of text files over
  60 KB (large plan step files, big route modules); Grep, then Read with
  offset/limit. Shell reads (`sed -n`, `cat`, `head`) and inline Python get a warning.
- **Server restarts are one call:** `npm run server:restart` (stop, start, wait for `/api/ping`,
  one line out). Do not hand-roll stop/start/sleep/probe loops.
- **Poll sparingly.** Every wake-up re-sends the full context; wait on a notification or a
  single well-timed check rather than repeated short sleeps.

**Plan files stay small.** Every plan, including a one-step plan, uses the layout in
the [plan rules](agent-plans.md). Open only the file the work at hand needs: the summary to see where things
stand, `plan.md` for the design, and the one step file being worked on. Record new evidence in
that step file's Results, and update the summary's "Where we are" and ticks.
