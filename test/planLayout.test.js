import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validatePlanLayout, checkPlanLayouts } from "../scripts/plan-layout.js";
import { checkTodo } from "../scripts/check-todo.mjs";

const valid = `# Example plan

## Steps
- [ ] [Step 1](active/example/step1.md)

## Where we are
Implementation is underway; the focused checks remain to be run.

---

## Background and history
[History](history.md)

Last updated: 23 October 2026
`;

function todoFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-todo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, content, time = "2026-12-01") => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const date = new Date(time);
    fs.utimesSync(file, date, date);
  };
  write("plan/active/example/history.md", "");
  write("plan/example.md", valid.replace("(history.md)", "(active/example/history.md)"));
  write("todo.md", [
    "## Release: v2.5.0 (Expected)",
    "### Work in Progress",
    "- [-] [Example](plan/example.md) - 1 December 2026  ",
    "  Work underway.",
    "### Not Started",
    "## Post Release (v2.5.0)",
    "## Future Release",
  ].join("\n"), "2026-12-02");
  return { root, write };
}

test("TODO freshness follows summaries and step Markdown while layout checks still run", (t) => {
  const { root, write } = todoFixture(t);
  for (const file of ["history.md", "plan.md", "captures/step12.md", "checks/live-evidence.md", "checks/step1.json"]) {
    write(`plan/active/example/${file}`, "tool or reference output", "2026-12-03");
  }
  assert.deepEqual(checkTodo(root), []);

  write("plan/active/example/step1a-check.md", "# Results", "2026-12-03");
  assert.deepEqual(checkTodo(root), ["a plan file was changed after todo.md was last saved"]);

  write("plan/active/example/step1a-check.md", "# Results");
  write("plan/example.md", valid.replace("(history.md)", "(active/example/history.md)"), "2026-12-03");
  assert.deepEqual(checkTodo(root), ["a plan file was changed after todo.md was last saved"]);

  write("plan/example.md", valid);
  assert.deepEqual(checkTodo(root), ["plan/example.md: history.md link target does not exist: history.md"]);
});

test("TODO keeps an in-progress backlog listed even if it still says no open bugs", (t) => {
  const { root, write } = todoFixture(t);
  const bugSummary = valid.replace("(history.md)", "(active/example/history.md)")
    .replace("- [ ] [Step 1](active/example/step1.md)", "No open bugs.");
  write("plan/bugs.md", bugSummary.replace("No open bugs.", "No open bugs.\n\n- [x] Closed"));
  assert.deepEqual(checkTodo(root), []);
  write("plan/bugs.md", bugSummary.replace("No open bugs.", "No open bugs.\n\n- [-] Investigating"));
  assert.deepEqual(checkTodo(root), ["plan/bugs.md is not listed in todo.md"]);
});

test("accepts a concise summary with a history link", () => {
  const result = validatePlanLayout(valid, { file: path.join("plan", "example.md"), exists: () => true });
  assert.deepEqual(result, []);
});

test("reports section order, length, journal style, and inline history violations", () => {
  const bad = `## Where we are\n\n${"word ".repeat(121)}\n\n- old note\n\n## Steps\n\n## Background and history\nA long inline dated history entry.`;
  const errors = validatePlanLayout(bad, { file: path.join("plan", "x.md") });
  assert(errors.some((error) => error.includes('"Steps" must come before')));
  assert(errors.some((error) => error.includes("maximum is 120")));
  assert(errors.some((error) => error.includes("one concise paragraph")));
  assert(errors.some((error) => error.includes("only one Markdown link line")));
});

test("reports a missing history target", () => {
  const errors = validatePlanLayout(valid, { file: path.join("plan", "x.md"), exists: () => false });
  assert(errors.some((error) => error.includes("history.md link target does not exist")));
});

test("requires status and history sections and rejects clipped status", () => {
  assert.equal(validatePlanLayout("# Empty summary").length, 2);
  const clipped = valid.replace("Implementation is underway; the focused checks remain to be run.", "Previous status was copied and clipped…");
  assert(validatePlanLayout(clipped, { exists: () => true }).some((error) => error.includes("clipped source text")));
  assert(validatePlanLayout(valid + "\n## Where we are\nOld journal\n", { exists: () => true }).some((error) => error.includes("duplicate summary section")));
});

test("ignores heading-like text inside fenced code", () => {
  const markdown = `${valid}\n\n\`\`\`md\n## Where we are\n${"x".repeat(1200)}\n## Background and history\ninline notes\n\`\`\`\n`;
  assert.deepEqual(validatePlanLayout(markdown, { file: path.join("plan", "example.md"), exists: () => true }), []);
});

test("scans root summaries and archived summary files, and skips when plan is absent", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-layout-"));
  try {
    const plan = path.join(root, "plan");
    fs.mkdirSync(path.join(plan, "archive", "old"), { recursive: true });
    fs.writeFileSync(path.join(plan, "example.md"), valid);
    fs.writeFileSync(path.join(plan, "README.md"), "invalid");
    fs.writeFileSync(path.join(plan, "archive", "old", "summary.md"), valid);
    const errors = checkPlanLayouts(root);
    assert.equal(errors.filter((error) => error.includes("link target does not exist")).length, 2);
    assert.deepEqual(checkPlanLayouts(path.join(root, "missing")), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
