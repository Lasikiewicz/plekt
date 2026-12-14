import fs from "node:fs";
import path from "node:path";

// The skill trees are local. A clean checkout has neither and must still build.
export function checkAgentSkills(root) {
  const exists = file => fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile();
  const read = file => exists(file) ? fs.readFileSync(path.join(root, file), "utf8") : "";
  const shared = ".claude/skills";
  const wrappers = ".agents/skills";
  const hasWrappers = fs.existsSync(path.join(root, wrappers));
  if (!hasWrappers && !fs.existsSync(path.join(root, shared))) return [];

  const errors = [];
  const index = read("docs/agent-skills.md");
  const names = new Set(Array.from(index.matchAll(/\(\.\.\/\.claude\/skills\/([\w-]+)\/SKILL\.md\)/g), m => m[1]));
  if (!names.has("force-to-main")) errors.push("Missing shared Force to main entry in docs/agent-skills.md");
  for (const name of names) {
    const target = shared + "/" + name + "/SKILL.md";
    const source = wrappers + "/" + name + "/SKILL.md";
    if (!read(target).trim()) errors.push("Missing shared procedure: " + target);
    if (hasWrappers && !read(source).includes("(../../../" + target + ")")) {
      errors.push(source + " must link to " + target);
    }
  }
  if (hasWrappers && !exists(wrappers + "/check-replies/SKILL.md")) errors.push("Missing local check-replies skill");

  const release = read(shared + "/force-to-main/SKILL.md");
  const previewVariable = read("docs/agent-release-publish.md").match(/\$env:(\w+_WEBSITE_RELEASE_REF)\s*=\s*"HEAD"/)?.[1];
  if (!previewVariable || !release.includes(previewVariable + "=HEAD")) {
    errors.push("Force to main must use the final preview reference from docs/agent-release-publish.md");
  }
  for (const reference of ["plan/next-release-checks.md", "plan/active/next-release-checks/step1-checklist.md"]) {
    if (!release.includes(reference)) errors.push("Force to main is missing " + reference);
  }
  const website = read(shared + "/push-website-live/SKILL.md");
  if (!website.includes("simple-home-comparison-note") || !/confirm[\s\S]*?before deploying/i.test(website)) {
    errors.push("Push website live needs the comparison date and confirmation gate");
  }
  for (const name of ["captures", "run-plan-summary", "run-plan-history", "run-plan-step1-release-candidate",
    "run-plan-step2-website-a", "run-plan-step3-website-b", "run-plan-step4-website-c",
    "run-plan-step5-promote-review", "run-plan-step6-push-demo"]) {
    const asset = shared + "/force-to-main/assets/" + name + ".template.md";
    if (!exists(asset)) errors.push("Missing release template: " + asset);
  }
  return errors;
}
