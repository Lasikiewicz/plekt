# Plekt agent skills

Use this index to find the workflow that matches a task. The shared local procedures live
in `.claude/skills/<name>/SKILL.md`. The corresponding Codex-discoverable files in
`.agents/skills/<name>/SKILL.md` keep the discovery metadata and direct the agent to the
same procedure. Resolve links and relative assets from the shared procedure's directory.
Force to main uses the templates in `.claude/skills/force-to-main/assets/`. Check replies
is a Codex-only skill.

Both skill trees and their assets are ignored in this checkout. Run `npm run docs:check`
for local link, template and gate references. Use the [evaluation guide](agent-evaluations.md)
to verify stopping behaviour. Keep project-wide rules in the tracked workflow docs and keep local
configuration, credentials and request snapshots out of Git.

## Releases and repository

| Task | Skill | Example request |
| --- | --- | --- |
| Draft release announcements | [announce-release](../.claude/skills/announce-release/SKILL.md) | `Announce release` |
| Promote develop to alpha | [force-to-alpha](../.claude/skills/force-to-alpha/SKILL.md) | `Force to alpha` |
| Promote alpha to main | [force-to-main](../.claude/skills/force-to-main/SKILL.md) | `Force to main` |
| Push the current develop work | [push-to-git](../.claude/skills/push-to-git/SKILL.md) | `Push to git` |
| Merge an approved task into local develop | [merge-to-local](../.claude/skills/merge-to-local/SKILL.md) | `Merge to local` |
| Commit this chat's finished work locally | [commit-locally](../.claude/skills/commit-locally/SKILL.md) | `Commit locally` |

## Planning

| Task | Skill | Example request |
| --- | --- | --- |
| Have two other models review a plan, then check and revise it | [debate-plan](../.claude/skills/debate-plan/SKILL.md) | `Debate plan: plex migration` |
| Hunt for bugs across the app, plugins and website, confirm them and report a ranked list | [big-bash](../.claude/skills/big-bash/SKILL.md) | `Big bash`, `Big bash: playback` |

## Website

| Task | Skill | Example request |
| --- | --- | --- |
| Start the local website preview | [start-website](../.claude/skills/start-website/SKILL.md) | `Start the website` |
| Publish the website | [push-website-live](../.claude/skills/push-website-live/SKILL.md) | `Push website live` |
| Capture website images for a named release handoff | [website-capture](../.claude/skills/website-capture/SKILL.md) | `Force to main v1.2.3, phase B (capture only): read the named captures.md assignment and follow it.` |

## Community and requests

| Task | Skill | Example request |
| --- | --- | --- |
| Check public feature request status | [check-requests](../.claude/skills/check-requests/SKILL.md) | `Check requests` |
| Check published Plekt community posts for new replies | [check-replies](../.agents/skills/check-replies/SKILL.md) | `Check for replies` |
| Draft a community post or reply | [draft-community-posts](../.claude/skills/draft-community-posts/SKILL.md) | `Draft a Reddit post for r/selfhosted about Plekt's new release.` |

## Local development

| Task | Skill | Example request |
| --- | --- | --- |
| Start or stop the local app and named test containers | [plekt-local-stack](../.claude/skills/plekt-local-stack/SKILL.md) | `Start the server` |
| Edit without running verification until disabled | [quick-edits](../.claude/skills/quick-edits/SKILL.md) | `Enable quick edits` |
