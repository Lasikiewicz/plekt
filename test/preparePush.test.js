import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("push preparation permits unstaged website work while protecting the app and index", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "plekt-prepare-push-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A push from a linked worktree hands its hook GIT_DIR, which would point these commands at the real repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  const git = (...args) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts", "prepare-push.js")], { cwd: root, env, encoding: "utf8" });
  mkdirSync(path.join(root, "scripts"));
  mkdirSync(path.join(root, "website"));
  const script = fileURLToPath(new URL("../scripts/prepare-push.js", import.meta.url));
  copyFileSync(script, path.join(root, "scripts", "prepare-push.js"));
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  for (const file of ["update-local-updates.js", "rebuild-develop-changelog.js", "check-pending-commits.js"]) {
    writeFileSync(path.join(root, "scripts", file), "process.exit(0);\n");
  }
  writeFileSync(path.join(root, "website", "page.txt"), "baseline");
  writeFileSync(path.join(root, "app.txt"), "baseline");
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-qm", "baseline");

  writeFileSync(path.join(root, "website", "page.txt"), "draft");
  assert.equal(run().status, 0);
  writeFileSync(path.join(root, "app.txt"), "changed");
  assert.match(run().stderr, /uncommitted changes outside/);
  git("restore", "--", "app.txt");
  git("add", "website/page.txt");
  assert.match(run().stderr, /website changes are staged/);
});
