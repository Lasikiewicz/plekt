# Task workflow

Local `develop` holds only work the user has approved. Everything else happens in a task: its
own branch (`task/<name>`) and folder (`C:\Github\plekt-tasks\<name>`), made from the current
local `develop`. `http://localhost:5056` always runs the approved build.

`scripts/task.js` does the mechanics. Run it from the main checkout:

| Command | Does |
| --- | --- |
| `node scripts/task.js start <name>` | Makes the branch and folder, with its own `node_modules` |
| `node scripts/task.js preview <name>` | Starts the task on a port from 5070 with a copy of the local data, and prints its LAN link. Run it again to restart. `--fresh` takes a new copy of the data |
| `node scripts/task.js ready <name> "<what to check>"` | Marks the task as waiting for the user |
| `node scripts/task.js list` | Shows every open task and what is waiting for the user |
| `node scripts/task.js url [name] [page]` | Prints a LAN link, for example `url my-task movies`. Without a name it links to the approved build |
| `node scripts/task.js catch-up <name>` | Brings the latest `develop` into the task |
| `node scripts/task.js merge <name> --message-file <file>` | Tests the task, puts it on `develop` as one commit, restarts 5056 and cleans up |
| `node scripts/task.js stop <name>` | Stops the preview |
| `node scripts/task.js drop <name>` | Removes a task. `--discard` is needed when it holds work: only after the user rejected it |

## What needs a task

Every change to tracked files, including quick edits and website work. Questions, reviews and
notes in `plan/` do not. One chat uses one task. A quick-edit session shares one task for all
its edits. Delegated workers use the task folder of the chat that sent them.

Named release workflows (Push to git, Force to alpha, Force to main) work on the main checkout
as their skills describe. The plugin and Promo Desk repositories are not covered yet.

## Doing the work

1. Start the task and make every edit, test and commit inside its folder, using absolute paths.
   Never edit tracked files in `C:\Github\plekt` itself.
2. Commit in the task as often as is useful. These commits are combined at the merge.
3. `CLAUDE.md`, `.claude/`, `.agents/` and `plan/` are not in Git, so task folders do not have
   them. Read them, and keep plans up to date, in `C:\Github\plekt`. Ask before changing the
   agent instructions, since that takes effect for every chat at once.
4. For website work run `npm ci` in the task's `website/` first.

## Asking the user to check something

- Work with something visible gets a preview. For the rest, give a short summary and the test
  results.
- **Always give a clickable LAN link** straight to the page to check, as a Markdown link such as
  `[http://192.168.1.100:5070/movies](http://192.168.1.100:5070/movies)`. Get it from
  `task.js url`. Never give a `localhost` address or a bare port: the user is often on another
  device. This applies to the website dev server too (start it with `-- --host`).
- Mark the task `ready`, say what to look at, and end with: say **"Merge to local"** when happy.

## Previews and the test accounts

A normal preview cannot sync. It runs without background work, and
`scripts/preview-guard.js` blocks every connection except metadata and artwork. Connected
servers and trackers therefore show as unreachable, which is expected. Sign-in is shared with 5056.

When a check needs real syncing, use `preview <name> --live`. It takes over port 5056, so only
one copy can ever sync with the test accounts. If 5056 is in use, check that no other chat is
testing on it before adding `--replace`. Run `stop` straight after the check: it brings the approved build back.

## Merging

Only when the user says "Merge to local" or clearly approves that task. Approval covers the
version they saw: later changes need a new look.

1. Commit everything in the task, then run `catch-up`. On a conflict, resolve it in the task
   folder, keeping both sides' intent. If it lists files both sides changed and the approved
   result may look or behave differently, show the user again.
2. Write the commit message in a file, following the rules in the commit-locally skill.
3. The main chat runs `merge`. It takes the release lock, runs `npm run build`, checks the commit
   and moves `develop` to exactly the files it tested. This is the final integrated build for
   ordinary tasks. If anything fails, `develop` is unchanged.
4. Give the user the link to the approved build.

If the chat's own session is still in the task folder, Windows keeps the empty folder. `merge` says
so and finishes everything else; the next `start` or `list` removes it.

If `merge` reports uncommitted changes in the main checkout, they belong to other work. Do not
stash, commit or discard them: tell the user.
