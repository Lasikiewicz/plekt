#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commitsSinceLastEntry, fileAtRef, gitHeadCommit } from "./changelog-git-helpers.js";
import { bulletPointsFrom, filterChangelogDetails, isReleaseTypeCommitMessage } from "./changelog-message.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function suggestReleaseSummary({ alphaEntries = [], developEntries = [], commits = [], ledger = "" } = {}) {
  const groups = { features: [], alsoNew: [], worthKnowing: [] };
  const seen = new Map();
  function add(value, source, kind = "") {
    const [bullet] = filterChangelogDetails([value]);
    if (!bullet) return;
    const text = bullet.replace(/^(?:Feature|Fix|Tweak|Security):\s*/i, "").trim();
    if (!text) return;
    const key = text.replace(/[.!?]+$/, "").replace(/\s+/g, " ").toLowerCase();
    if (seen.has(key)) {
      const sources = seen.get(key).sources;
      if (!sources.includes(source)) sources.push(source);
      return;
    }
    const candidate = { text, sources: [source] };
    seen.set(key, candidate);
    const guidance = /\b(?:breaking change|migration|migrate|before upgrading|after upgrading|requires? .* or later|no longer supported|backwards? compatib)\b/i;
    const group = guidance.test(text) ? "worthKnowing"
      : kind === "feature" || /^feature:/i.test(bullet) ? "features" : "alsoNew";
    groups[group].push(candidate);
  }

  for (const [entries, source] of [[alphaEntries, "alpha"], [developEntries, "develop"]]) {
    for (const entry of entries) {
      for (const [section, items] of Object.entries(entry.sections || {})) {
        for (const item of items) add(item, source, section === "newFeatures" ? "feature" : "");
      }
      for (const item of entry.details || []) add(item, source);
    }
  }
  for (const { id, message } of commits) {
    if (!isReleaseTypeCommitMessage(message)) continue;
    const kind = /^feat(?:\([^)]*\))?:/i.test(message) ? "feature" : "";
    for (const bullet of bulletPointsFrom(message)) add(bullet, `git ${id.slice(0, 7)}`, kind);
  }
  const ledgerSection = ledger.split(/^## Changelog-ready changes\s*$/m)[1]?.split(/^## /m)[0] || "";
  for (const match of ledgerSection.matchAll(/^- (.+?)\s+\[([a-f\d]+)\]\s*$/gm)) {
    if (commits.some(({ id }) => id.startsWith(match[2]))) add(match[1], "updates ledger");
  }

  let nextId = 1;
  for (const candidates of Object.values(groups)) {
    for (const candidate of candidates) candidate.id = nextId++;
  }
  return groups;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const stable = JSON.parse(fileAtRef(root, "origin/main", "changelog.json") ?? read("changelog.json"));
  const alphaRef = process.argv.find((arg) => arg.startsWith("--alpha-ref="))?.slice("--alpha-ref=".length);
  const alphaSource = alphaRef ? fileAtRef(root, alphaRef, "changelog.alpha.json") : read("changelog.alpha.json");
  if (!alphaSource) throw new Error(`Could not read changelog.alpha.json from ${alphaRef}.`);
  const alpha = JSON.parse(alphaSource);
  const develop = JSON.parse(read("changelog.develop.json"));
  const anchor = stable.entries?.[0]?.commit;
  if (!anchor) throw new Error("Could not find the last stable release commit.");
  const ledgerPath = path.join(root, "plan", "updates.md");
  const suggestions = suggestReleaseSummary({
    alphaEntries: alpha.baseVersion === stable.version ? alpha.entries : [],
    developEntries: develop.version?.startsWith(`${stable.version}.`) ? develop.entries : [],
    commits: commitsSinceLastEntry(root, anchor, gitHeadCommit(root)),
    ledger: fs.existsSync(ledgerPath) ? read("plan/updates.md") : "",
  });
  console.log(JSON.stringify(suggestions, null, 2));
}
