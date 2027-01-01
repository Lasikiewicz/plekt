Rules that hold regardless of which skill is running:

- Local `develop` holds only work the user approved. Changes are made in a task folder and
  reach `develop` through "Merge to local": see [task workflow](task-workflow.md). Push and
  release workflows never include work from an unmerged task.
- A trigger phrase never means `git push` by itself; the push is one late step inside the
  workflow, after every gate has passed. Never deploy or push to any remote unless the user
  explicitly asked in that request.
- "Start the server": `npm run server:restart -- --if-down` (reuses a running server) on
  `http://localhost:5056`; `npm run server:restart` forces a restart. It needs outbound network
  access for providers; see `docs/development.md` "Windows provider-backed server launches".
- "Check requests" is local-only and read-only: inspect the registered Plex, Emby, and Jellyfin
  request pages in Chrome via BrowserSkill (`bsk`), compare status/votes/comments with the ignored local
  snapshot, and draft (never post) replies a maintainer needs. If a provider asks for login,
  stop at that provider and tell the user which session needs attention.
- Before any remote push, inspect `plan/bugs.md`. A missing backlog blocks the push. Open
  `[ ]` and in-progress `[-]` bugs or follow-ups block develop, alpha and main pushes when
  they contain unfinished work. Fixed or closed bugs must be removed from `plan/bugs.md`
  immediately and moved to `plan/bugs/history.md` (or `plan/bugs/fixed/`); only indented `[x]`
  sub-items under an open `[-]` report awaiting retest belong in `plan/bugs.md`. When the only remaining
  work on a row is a specific live or user test, keep the row open and end it with
  `<!-- push-awaiting-test: description of the outstanding test -->`. Record the evidence
  and test context in its owner plan. Use the marker for a specific outstanding test only.
  An in-progress report heading can group those tests if its text is only
  `[title](bugs/<report>.md)` with an optional parenthesized release bucket, and there is
  at least one marked outstanding test below it. All unfinished work below it must qualify
  for the test exception. Any unmarked unfinished fix still blocks. If the user explicitly
  authorizes a particular push despite other
  blocking items, set `PLEKT_BUG_BACKLOG_OVERRIDE` to that push's full HEAD SHA for the
  gate and push command only. The pre-push hook checks the exact SHA and reports the
  exception. Keep the reports open and use the override only with explicit user authorization.
- Never bypass a hook with `--no-verify`, and never bypass the changelog rebuild.
- For release announcement drafts and approved posting, follow the
  [release announcement rollout](agent-release-publish.md#release-announcement-rollout).
  Check the exact copy for em dashes (Unicode U+2014) before approval. Every rollout
  requires reloading and verifying every live post before marking it complete.
- Run `node scripts/workflow-check.js` directly (use `--quiet` for a one-line pass summary on
  `staged` and `before-push`). Never pipe a workflow gate into `tail` or `head` before `&&`
  (such as `&& git commit`), because a pipeline without `set -o pipefail` masks non-zero exit codes.
- The `.githooks/post-commit`, `post-merge`, and `post-rewrite` hooks regenerate the ignored
  `plan/updates.md` ledger from committed history since `origin/main`. Refresh it with
  `npm run updates:refresh` before Push to git or Force to main and use its changelog bullets
  and website targets as the review inventory. It does not replace the committed changelog
  manifests or the human website gate.
- Before Push to git, Force to alpha, or Force to main, check GHCR Cleanup is not mid-run
  (`gh run list --workflow ghcr-cleanup.yml --limit 1`); each skill repeats this first.
- "Force to alpha" and "Force to main" force-push shared branches; follow each skill's
  changelog and running-build approval gates before pushing. "Force to main" approves the
  pinned alpha changelog and running build before website phases A/B/C, carries the reviewed
  website into that release, then stops for a final review of the exact commit before push.
- Neither force command pushes `develop`. If a procedure tells you to, it is out of date.
