import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTodo, checkTodo } from "../scripts/check-todo.mjs";

function fixture(t, plans) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-todo-build-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "plan", "active", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "plan", "active", "x", "history.md"), "");
  fs.writeFileSync(path.join(root, "CHANGELOG.md"), "# Changelog\n\n## v2.6.0 - 15 December 2026\n\nNotes.\n");
  for (const [name, { title = name, todo, updated = "1 December 2026, 10:00" }] of Object.entries(plans)) {
    const lines = [`# ${title}`, "", "Purpose.", ""];
    if (todo) lines.splice(2, 0, `Todo: ${todo}`, "");
    lines.push("## Where we are", "", "Current status.", "", "## Background and history", "", "[History](active/x/history.md)", "", `Last updated: ${updated}`, "");
    fs.writeFileSync(path.join(root, "plan", `${name}.md`), lines.join("\n"));
  }
  return root;
}

test("builds headings from the CHANGELOG and groups entries by section and status", (t) => {
  const root = fixture(t, {
    alpha: { title: "Alpha work", todo: "release | wip | - | Building the alpha feature.", updated: "2 December 2026, 10:00" },
    beta: { title: "Beta idea", todo: "future | todo | #71 | Parked until a later release.", updated: "3 December 2026" },
    gamma: { title: "Gamma follow-up", todo: "post | wip | - | Announcements still open.", updated: "4 December 2026" },
    delta: { title: "Delta ops", todo: "remote | wip | - | Needs a shared server.", updated: "5 December 2026" },
  });
  const { text, errors } = buildTodo(root);
  assert.deepEqual(errors, []);
  assert.match(text, /^# Plekt TODO/m);
  assert.ok(text.indexOf("## Requires Remote Testing") < text.indexOf("## Post Release (v2.6.0)"));
  assert.ok(text.indexOf("## Post Release (v2.6.0)") < text.indexOf("## Release: v2.7.0 (Expected)"));
  assert.ok(text.indexOf("## Release: v2.7.0 (Expected)") < text.indexOf("## Future Release"));
  assert.doesNotMatch(text, /## Hotfix/);
  assert.match(text, /- \[-\] \[Alpha work\]\(plan\/alpha\.md\) - 2 December 2026, 10:00  \nBuilding the alpha feature\./);
  assert.match(text, /- \[ \] Issue #71: \[Beta idea\]\(plan\/beta\.md\) - 3 December 2026  \nParked/);
});

test("lists a hotfix heading only when a hotfix entry exists", (t) => {
  const root = fixture(t, { fix: { todo: "hotfix | todo | - | Crash on save.", updated: "6 December 2026" } });
  const { text } = buildTodo(root);
  assert.match(text, /## Hotfix: v2\.6\.1 \(Expected\)/);
});

test("orders entries newest first within a section", (t) => {
  const root = fixture(t, {
    older: { todo: "future | todo | - | Old.", updated: "1 October 2026" },
    newer: { todo: "future | todo | - | New.", updated: "1 November 2026" },
  });
  const { text } = buildTodo(root);
  assert.ok(text.indexOf("plan/newer.md") < text.indexOf("plan/older.md"));
});

test("reports invalid Todo lines, missing dates and over-long summaries", (t) => {
  const root = fixture(t, {
    none: { todo: null },
    badsection: { todo: "soon | wip | - | Summary.", updated: "1 December 2026" },
    long: { todo: `future | todo | - | ${"x".repeat(161)}`, updated: "1 December 2026" },
    undated: { todo: "future | todo | - | Summary.", updated: "" },
  });
  const { errors } = buildTodo(root);
  assert.ok(errors.some((e) => /plan\/none\.md needs a "Todo:" line/.test(e)));
  assert.ok(errors.some((e) => /plan\/badsection\.md Todo section/.test(e)));
  assert.ok(errors.some((e) => /plan\/long\.md Todo summary is 161 characters/.test(e)));
});

test("detects a todo.md that is out of date", (t) => {
  const root = fixture(t, { alpha: { todo: "release | todo | - | Next.", updated: "2 December 2026" } });
  fs.writeFileSync(path.join(root, "todo.md"), "# Plekt TODO\n");
  assert.ok(checkTodo(root).some((e) => /todo\.md is out of date/.test(e)));
  fs.writeFileSync(path.join(root, "todo.md"), buildTodo(root).text);
  assert.deepEqual(checkTodo(root), []);
});
