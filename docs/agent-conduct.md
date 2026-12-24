# Agent conduct reference

## Token efficiency

Cost is driven by context size multiplied by the number of calls: every call re-sends the whole
conversation. Keep both small without cutting any verification.

**Session hygiene** (the agent cannot open sessions itself, so it says so to the user):

- **One task per session.** Hand off only at plan-step boundaries or when a task is finished;
  compact and carry on within a step. At those boundaries, especially when the user asks "what's
  next", recommend a fresh session and give a one-line
  handoff to paste into it: the summary path plus the current step and its step file (for
  example `Continue plan/custom-playlist-sync.md, step 6 (method in
  plan/active/custom-playlist-sync/step6-live-verification.md)`).
- **Checkpoint long runs.** A phase within a plan step does not require a fresh session: write
  progress into the step file's Results and compact to continue. Recommend a fresh session only
  at plan-step boundaries, starting from the summary.
- **Context budget.** A local hook (`.claude/hooks/context-budget.mjs`) reports the context size
  past 150k and 250k as cost warnings, at each prompt and once per level mid-task. Past 150k,
  mid plan step, write progress into the step file's Results, then auto-compact (target about
  200k tokens or less) and carry on within the step, including past 250k. At a plan-step boundary
  or task completion, give the next item plus a one-line handoff instead of starting it here.
  Past 250k when not mid-step, write the handoff into the summary and recommend a fresh session.
  In a sample of ten Claude Code sessions, 91% of input tokens were spent above 200k context
  ([archived plan](../plan/archive/agent-token-efficiency/plan.md)). Evaluate workflow changes
  separately using the [evaluation guide](agent-evaluations.md). If a single
  plan step has already been compacted twice, finish the current item and, at the next natural
  boundary within that step, write Results and the handoff, recommend a fresh session, and do not
  compact a third time. Force to main is exempt: while its
  release lock is held the hook stays silent, and the run continues in the same session (keeping
  reads bounded) until the next stop its skill names.
- **Stale sessions.** When a large session resumes after an hour or more away, its cache has
  expired and the whole context is paid for again; recommend starting fresh from the plan summary.

**Working style:**

- **Delegate when the handoff pays off.** Handle bounded work directly when one agent can
  implement and verify it efficiently. Delegate independent work when parallel execution, a
  separate review or isolating large outputs is worth the handoff and the host permits it.
  Give each worker a focused brief with ownership, environment, allowed actions, success
  criteria and the evidence to return. Serialize shared-file edits and live-instance operations.
  Always check provider allowances and rate-limit state first (including recent thread history
  and quota errors) before delegating; never delegate to a provider whose allowance or rate
  limit is exhausted, and choose an available provider instead. Use a capable model from the
  current provider (or an available provider when cross-provider delegation is requested), with
  standard service when offered. The same provider restriction applies to native and T3
  delegation. Continue directly if a worker is unavailable or cannot complete its task. Browser,
  provider-write and publication permissions
  carry over only to the extent already authorized. The main agent owns integration, final
  verification and user decisions. Named workflows keep their required roles and approvals.
- **Run one integrated build for ordinary code changes.** Run focused tests during development.
  After integration, run `npm run build`, which invokes the same suite as `npm test`. Confirm
  the build reached the tests before reporting test results. Repeat checks when their inputs
  change, when diagnosing a failure, or when the workflow requires a separate run.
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
