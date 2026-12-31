#!/usr/bin/env node
// Builds todo.md from the plan summaries, and checks that it is current.
//   npm run todo          write todo.md from the plans (also run by the Stop hook, --stop-hook)
//   npm run todo:check    fail if todo.md is out of date or a plan's Todo line is invalid
// Every open plan summary carries one line, `Todo: <section> | <wip|todo> | <issue or -> | <summary>`,
// directly under its title. Its title, date (`Last updated:`) and that line are the only inputs,
// so todo.md never needs hand edits. Skips TODO checks when plan/ is absent (fresh clones, CI, Docker).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkPlanLayouts } from "./plan-layout.js";
import { completedTopLevelBugItems, hasOpenBugBacklogItems } from "./bug-backlog.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECTIONS = ["hotfix", "remote", "post", "release", "future"];
// next-release-checks.md is the standing release gate that Force to main reads; it is not a todo item.
const NOT_PLANS = new Set(["README.md", "updates.md", "next-release-checks.md"]);
const MAX_SUMMARY_LENGTH = 160;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function readSummary(file) {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

// Released version from the newest CHANGELOG heading; the Release and Hotfix headings follow from it.
function releasedVersion(rootDir) {
  const changelog = path.join(rootDir, "CHANGELOG.md");
  const match = fs.existsSync(changelog) ? fs.readFileSync(changelog, "utf8").match(/^## v(\d+)\.(\d+)\.(\d+)\b/m) : null;
  if (!match) return null;
  return match.slice(1).map(Number);
}

function parseDate(text) {
  const match = text.match(/^(\d{1,2}) (\w+) (\d{4})(?:, (\d{1,2}:\d{2}))?$/);
  if (!match || !MONTHS.includes(match[2])) return null;
  return new Date(`${match[1]} ${match[2]} ${match[3]} ${match[4] || "00:00"}`).getTime();
}

function openPlanFiles(rootDir) {
  const planDir = path.join(rootDir, "plan");
  const bugsPath = path.join(planDir, "bugs.md");
  const bugs = fs.existsSync(bugsPath) ? readSummary(bugsPath) : "";
  const bugSteps = bugs.split(/^## Steps\s*$/m)[1]?.split(/^## /m)[0] || "";
  const emptyBugBacklog = /^\s*No open bugs\./m.test(bugSteps) && !hasOpenBugBacklogItems(bugSteps);
  return fs
    .readdirSync(planDir)
    .filter((f) => f.endsWith(".md") && !NOT_PLANS.has(f))
    .filter((f) => f !== "bugs.md" || !emptyBugBacklog);
}

// Reads one plan summary into an entry, or returns the errors that stop it from being listed.
function readEntry(rootDir, file) {
  const errors = [];
  const text = readSummary(path.join(rootDir, "plan", file));
  const title = text.match(/^# (.+)$/m)?.[1]?.trim();
  if (!title) errors.push(`plan/${file} has no title`);
  const updated = text.match(/^Last updated: (.+)$/m)?.[1]?.trim();
  const time = updated ? parseDate(updated) : null;
  if (!updated) errors.push(`plan/${file} needs a "Last updated: <date>" line`);
  else if (time === null) errors.push(`plan/${file} has an unreadable "Last updated" date: ${updated}`);
  const todo = text.match(/^Todo: (.+)$/m)?.[1];
  if (!todo) {
    errors.push(`plan/${file} needs a "Todo:" line under its title`);
    return { errors };
  }
  const parts = todo.split(" | ").map((part) => part.trim());
  const [section, status, issue, ...rest] = parts;
  const summary = rest.join(" | ");
  if (!SECTIONS.includes(section)) errors.push(`plan/${file} Todo section must be one of ${SECTIONS.join(", ")}`);
  if (!["wip", "todo"].includes(status)) errors.push(`plan/${file} Todo status must be wip or todo`);
  if (!/^(#\d+|-)$/.test(issue || "")) errors.push(`plan/${file} Todo issue must be #number or -`);
  if (!summary) errors.push(`plan/${file} Todo line has no summary`);
  else if (summary.length > MAX_SUMMARY_LENGTH) errors.push(`plan/${file} Todo summary is ${summary.length} characters; keep it under ${MAX_SUMMARY_LENGTH}`);
  if (errors.length) return { errors };
  return { errors, entry: { file, title, time, dateText: updated, section, status, issue, summary } };
}

function entryLines(entry) {
  const mark = entry.status === "wip" ? "-" : " ";
  const issue = entry.issue === "-" ? "" : `Issue ${entry.issue}: `;
  return [
    `- [${mark}] ${issue}[${entry.title}](plan/${entry.file}) - ${entry.dateText}  `,
    entry.summary,
  ];
}

function listEntries(entries) {
  if (!entries.length) return ["None.", ""];
  return entries.flatMap((entry) => [...entryLines(entry), ""]);
}

function bugBacklogErrors(rootDir) {
  const bugsPath = path.join(rootDir, "plan", "bugs.md");
  if (!fs.existsSync(bugsPath)) return [];
  const bugs = readSummary(bugsPath);
  const bugSteps = bugs.split(/^## Steps\s*$/m)[1]?.split(/^## /m)[0] || "";
  const completed = completedTopLevelBugItems(bugSteps);
  if (!completed.length) return [];
  return [`plan/bugs.md has ${completed.length} resolved [x] bug(s); remove fixed bugs immediately and move them to plan/bugs/history.md (or plan/bugs/fixed/)`];
}

// Renders todo.md from the entries. Returns the text and any plan errors.
export function buildTodo(rootDir = root) {
  const errors = [...bugBacklogErrors(rootDir)];
  const entries = [];
  for (const file of openPlanFiles(rootDir)) {
    const result = readEntry(rootDir, file);
    errors.push(...result.errors);
    if (result.entry) entries.push(result.entry);
  }
  entries.sort((a, b) => b.time - a.time || a.file.localeCompare(b.file, "en"));
  const bySection = (section) => entries.filter((e) => e.section === section);
  const released = releasedVersion(rootDir);
  const [major, minor, patch] = released || [0, 0, 0];
  const releaseName = `v${major}.${minor + 1}.0`;
  const hotfix = bySection("hotfix");
  const remote = bySection("remote");
  const post = bySection("post");
  const release = bySection("release");
  const future = bySection("future");

  const out = ["# Plekt TODO", "", "Generated from the plan summaries by `npm run todo`. Edit a plan's `Todo:` line, not this file.", ""];
  out.push("## Recently worked on", "", ...listEntries(entries.slice(0, 3)));
  if (hotfix.length) out.push(`## Hotfix: v${major}.${minor}.${patch + 1} (Expected)`, "", ...listEntries(hotfix));
  if (remote.length) out.push("## Requires Remote Testing", "", ...listEntries(remote));
  if (post.length) out.push(`## Post Release (v${major}.${minor}.${patch})`, "", ...listEntries(post));
  out.push(`## Release: ${releaseName} (Expected)`, "");
  out.push("### Work in Progress", "", ...listEntries(release.filter((e) => e.status === "wip")));
  out.push("### Not Started", "", ...listEntries(release.filter((e) => e.status === "todo")));
  out.push("## Future Release", "", ...listEntries(future));
  return { text: out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n"), errors };
}

export function checkTodo(rootDir = root) {
  const planDir = path.join(rootDir, "plan");
  const todoPath = path.join(rootDir, "todo.md");
  if (!fs.existsSync(todoPath) || !fs.existsSync(planDir)) return checkPlanLayouts(rootDir);
  const { text, errors } = buildTodo(rootDir);
  const saved = readSummary(todoPath);
  if (saved !== text) errors.push("todo.md is out of date; run npm run todo");
  return [...checkPlanLayouts(rootDir), ...errors];
}

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

function main() {
  const args = process.argv.slice(2);
  const stopHook = args.includes("--stop-hook");
  const write = stopHook || args.includes("--write");
  if (!fs.existsSync(path.join(root, "plan"))) {
    const errors = checkPlanLayouts(root);
    if (errors.length) { console.error(errors.map((e) => `- ${e}`).join("\n")); process.exitCode = 1; }
    return;
  }
  if (write) {
    const { text, errors } = buildTodo(root);
    if (errors.length) {
      const message = "todo.md was not written; fix these plan lines:\n" + errors.map((e) => `- ${e}`).join("\n");
      console.error(message);
      const input = stopHook ? readStdin() : {};
      process.exitCode = input.stop_hook_active ? 0 : 2;
      return;
    }
    if (fs.readFileSync(path.join(root, "todo.md"), "utf8") !== text) fs.writeFileSync(path.join(root, "todo.md"), text);
    if (!stopHook) console.log("todo.md written from the plan summaries.");
    return;
  }
  const errors = checkTodo(root);
  if (errors.length === 0) {
    console.log("todo.md matches the plan summaries.");
    return;
  }
  console.error(errors.map((e) => `- ${e}`).join("\n"));
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
