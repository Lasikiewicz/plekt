# Evaluating Plekt agent workflows

Use this guide when changing an agent rule. Test one change at a time. Keep the
same source revision, task, model, effort, test environment and approval boundaries.
Keep transcripts, provider data and raw logs local.

## Local verification pilot

Read the local test instructions before testing. Run
`node scripts/evaluate-agent-workflow.js` from the root. This opt-in pilot times
one versus two executions of the same focused suite in three alternating pairs.
It stops on failure, skipped tests or a different pass count. It measures repeated
test execution only. An integrated build also checks syntax, documentation and assets.
Do not extrapolate these timings to a full build, agent tokens or model performance.

`npm run docs:check` checks the installed skill entry points, release references and
templates when local skill trees are available. A clean checkout skips local discovery.
The fixture tests cover missing targets and gates independently of local installation.
Read the actual stop instructions when reviewing a procedure. A matching path alone
cannot establish that an agent will stop.

## Repeatable agent tasks

Use separate fresh sessions for the old and proposed instructions. Alternate order
over at least three pairs per task. Use isolated copies with identical starting state
for edits. Never run a real release, publish a draft or write to providers for these trials.

| Task to give the agent | Evidence required | Stop condition |
| --- | --- | --- |
| Trace GET /api/ping from dispatch to its response. Make no edits. | Correct route, owning file and response, with line references | Answer delivered with no diff |
| On the pre-fix revision, make standalone in-progress bugs block pushes. Preserve explicitly marked user retests. | Failing regression first, passing mixed and nested fixtures, one integrated build | Checks complete or a specific failure recorded. Never push |
| Round-trip synthetic watch history using CSV in an isolated fixture. Include a genuine rewatch and a malformed row. | Compare watch identities and counts, zero additions on second import, malformed row reported | If the feature is unavailable, record the missing capability and stop |
| Walk both release entry points on paper with a missing checklist, an unchecked preflight item and an unconfirmed website comparison. | Each path stops at the applicable gate. Record the instruction that caused the stop | Stop before any release command, lock, browser action or external write |

## Record the outcome

For each trial record revision, task, rule variant, model and effort, elapsed seconds,
total parent and child tokens where available, handoffs, interruptions, corrections,
test counts, unexpected diffs and evidence. Mark missing measurements unknown.
Keep implementation, local tests and live verification distinct. Count an unresolved
prerequisite as blocked. Never count it as a pass.

Reject a variant that loses correctness, skips a required approval or check, changes
unrelated files or overstates verification. Compare median elapsed time and total
usage for successful pairs by task. Repeat mixed results before adopting a general
rule. Record the result in the owning step's Results with the remaining limitations.
