import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const websiteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(websiteRoot, "..");
const provenancePath = path.join(websiteRoot, "capture-provenance.json");
const cataloguePath = path.join(websiteRoot, "capture-catalogue.json");
const manifestPath = path.join(websiteRoot, "src", "generated", "capture-manifest.json");
const VARIANT = /^(.*?)-((?:modern-)?(?:dark|light))\.png$/;

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function appFilesDirty() {
  const res = spawnSync("git", ["status", "--porcelain", "--", "public", "server", "styles", "package.json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) return { dirty: true, output: res.stderr || "git status failed" };
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  return { dirty: lines.length > 0, output: lines.join(", ") };
}

function main() {
  const args = process.argv.slice(2);
  const strict = args.includes("--strict");
  const stampIndex = args.indexOf("--stamp");

  // Guard: refuse to stamp provenance when app files are dirty.
  if (stampIndex !== -1) {
    const status = appFilesDirty();
    if (status.dirty) {
      console.error(`Refusing to record capture provenance: app files are dirty (${status.output}). Commit app changes first.`);
      process.exit(1);
    }
    console.log("Dirty-tree guard passed (clean app tree).");
    return;
  }

  if (!fs.existsSync(provenancePath)) {
    console.error("Missing website/capture-provenance.json");
    process.exit(1);
  }

  const provenance = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
  const catalogue = JSON.parse(fs.readFileSync(cataloguePath, "utf8"));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entries = provenance.entries ?? {};
  const failures = [];
  let unknownCount = 0;
  let verifiedCount = 0;
  let reviewedUnchangedCount = 0;

  for (const asset of manifest.assets) {
    if (!asset.path.startsWith("public/assets/app-captures/") || !asset.referencedBy.length) continue;
    const absPath = path.join(websiteRoot, asset.path);
    if (!fs.existsSync(absPath)) {
      failures.push(`missing referenced capture file ${asset.path}`);
      continue;
    }
    const record = entries[asset.path];
    if (!record) {
      failures.push(`missing provenance record for ${asset.path}`);
      continue;
    }
    const actualHash = sha256(absPath);
    if (record.imageSha256 !== actualHash) {
      failures.push(`${asset.path}: imageSha256 mismatch (recorded ${String(record.imageSha256).slice(0, 10)}, actual ${actualHash.slice(0, 10)}). Retake/update provenance or re-approve.`);
      continue;
    }

    const match = path.basename(asset.path).match(VARIANT);
    const catEntry = match ? catalogue.images?.[match[1]] : null;
    if (catEntry && record.framing !== catEntry.framing?.type) {
      failures.push(`${asset.path}: framing mismatch (provenance=${record.framing}, catalogue=${catEntry.framing?.type})`);
    }

    if (record.status === "unknown") {
      unknownCount += 1;
      if (strict) failures.push(`${asset.path}: provenance status is unknown (strict mode requires verified or reviewed-unchanged)`);
    } else if (record.status === "reviewed-unchanged") {
      if (!record.sourceHash || !record.reason || !record.commit) {
        failures.push(`${asset.path}: reviewed-unchanged requires sourceHash, reason, and commit`);
      } else {
        reviewedUnchangedCount += 1;
      }
    } else if (record.status === "verified") {
      if (!record.sourceHash || !record.appVersion || !record.gitSha || !record.capturedAt) {
        failures.push(`${asset.path}: verified requires sourceHash, appVersion, gitSha, and capturedAt`);
      } else {
        verifiedCount += 1;
      }
    } else {
      failures.push(`${asset.path}: invalid provenance status "${record.status}"`);
    }
  }

  if (failures.length) {
    console.error(`Capture provenance check failed:\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log(
    `Capture provenance check passed (${verifiedCount} verified, ${reviewedUnchangedCount} reviewed-unchanged, ${unknownCount} seeded unknown).`,
  );
}

main();
