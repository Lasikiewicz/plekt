#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inventoryPath = "test/fixtures/plekt-name-allowlist.json";
const inventory = JSON.parse(fs.readFileSync(path.join(root, inventoryPath), "utf8"));
const prefix = Buffer.alloc(8 * 1024);
const oldName = /plembfin/i;
// Asset version stamps change on every develop build, so ignore them when matching lines.
const versionless = (text) => text.trim().replace(/\?v=[\d.]+/g, "?v=*");

function readText(file, size) {
  if (size <= prefix.length) {
    const buffer = fs.readFileSync(file);
    return buffer.includes(0) ? null : buffer.toString("utf8");
  }

  // Most binary assets can be identified without reading the rest of the file.
  const descriptor = fs.openSync(file, "r");
  try {
    const length = fs.readSync(descriptor, prefix, 0, prefix.length, null);
    const head = prefix.subarray(0, length);
    if (head.includes(0)) return null;
    const rest = fs.readFileSync(descriptor);
    return rest.includes(0) ? null : Buffer.concat([head, rest]).toString("utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}

const files = [...new Set(execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).split("\0"))];
const violations = [];
let checked = 0;
for (const file of files) {
  if (!file || file === inventoryPath || /^(?:node_modules|dist|data|plan)\//.test(file)) continue;
  const absolute = path.join(root, file);
  const stats = fs.statSync(absolute, { throwIfNoEntry: false });
  if (!stats?.isFile()) continue;
  const text = readText(absolute, stats.size);
  if (text === null || !oldName.test(text)) continue;
  const approved = inventory.files[file];
  const remaining = new Map();
  for (const [line, count] of approved?.lines || []) remaining.set(versionless(line), (remaining.get(versionless(line)) || 0) + count);
  text.split(/\r?\n/).forEach((line, index) => {
    if (!oldName.test(line)) return;
    checked++;
    const normalized = versionless(line);
    const count = remaining.get(normalized) || 0;
    if (!approved?.reason || !inventory.reasons[approved.reason] || count < 1) {
      violations.push(`${file}:${index + 1}: ${normalized.slice(0, 200)}`);
    } else remaining.set(normalized, count - 1);
  });
}
if (violations.length) {
  console.error(`Rebrand guard: ${violations.length} unapproved old-name reference(s):\n${violations.join("\n")}`);
  process.exitCode = 1;
} else console.log(`Rebrand guard passed: ${checked} approved compatibility, internal, migration or historical lines.`);
