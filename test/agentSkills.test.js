import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkAgentSkills } from "../scripts/check-agent-skills.js";

test("skill checks skip clean clones and diagnose broken local entry points and release gates", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plekt-skills-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  assert.deepEqual(checkAgentSkills(root), []);
  const target = ".claude/skills/force-to-main/SKILL.md";
  const wrapper = ".agents/skills/force-to-main/SKILL.md";
  write("docs/agent-skills.md", "[Force to main](../" + target + ")");
  write(wrapper, "[wrong](../wrong.md)");
  const errors = checkAgentSkills(root);
  assert.ok(errors.some(message => message.includes("must link")));
  assert.ok(errors.some(message => message.includes("Missing shared procedure")));
  assert.ok(errors.some(message => message.includes("step1-checklist.md")));
  assert.ok(errors.some(message => message.includes("captures.template.md")));
  assert.ok(errors.some(message => message.includes("confirmation gate")));
  write(wrapper, "[shared](../../../" + target + ")");
  write("docs/agent-release-publish.md", '$env:TEST_WEBSITE_RELEASE_REF = "HEAD"');
  write(target, "plan/next-release-checks.md plan/active/next-release-checks/step1-checklist.md TEST_WEBSITE_RELEASE_REF=HEAD");
  write(".claude/skills/push-website-live/SKILL.md", "simple-home-comparison-note: confirm before deploying");
  write(".agents/skills/check-replies/SKILL.md", "local");
  const missing = checkAgentSkills(root);
  assert.equal(missing.length, 9);
  for (const message of missing) {
    assert.match(message, /^Missing release template: /);
    write(message.slice("Missing release template: ".length), "template");
  }
  assert.deepEqual(checkAgentSkills(root), []);
});
