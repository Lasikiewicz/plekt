import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { previewConnectionAllowed } from "../scripts/preview-guard.js";

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function sandbox(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "plekt-task-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const root = path.join(base, "app");
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (dir, file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  write(root, "package.json", JSON.stringify({ name: "x", version: "1.0.0", scripts: { build: "node build.js" } }));
  write(root, "build.js", "if (require('fs').existsSync('broken')) process.exit(1);");
  write(root, "a.txt", "one\n");
  write(root, "b.txt", "one\n");
  write(root, "scripts/task.js", fs.readFileSync(path.join(scripts, "task.js"), "utf8"));
  write(root, "scripts/package.json", '{"type":"module"}');
  git(base, "init", "-q", "-b", "develop", root);
  git(root, "config", "user.email", "test@example.test");
  git(root, "config", "user.name", "Test");
  git(root, "config", "core.autocrlf", "false");
  const commit = (dir, message) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", message); };
  commit(root, "first");
  const message = path.join(base, "message.txt");
  fs.writeFileSync(message, "feat: approved work\n");
  const task = (...args) => {
    const result = spawnSync(process.execPath, [path.join(root, "scripts", "task.js"), ...args], { cwd: root, encoding: "utf8", env: { ...env, PLEKT_TASKS_ROOT: path.join(base, "tasks") } });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const ok = (...args) => { const result = task(...args); assert.equal(result.status, 0, result.output); return result.output; };
  return { root, git, write, commit, task, ok, merge: (name) => task("merge", name, "--message-file", message), dir: (name) => path.join(base, "tasks", name) };
}

test("approved work lands on develop as one commit and the task is removed", (t) => {
  const s = sandbox(t);
  s.ok("start", "blue-button");
  s.write(s.dir("blue-button"), "a.txt", "two\n");
  s.commit(s.dir("blue-button"), "wip 1");
  s.write(s.dir("blue-button"), "c.txt", "new\n");
  s.commit(s.dir("blue-button"), "wip 2");
  assert.equal(fs.readFileSync(path.join(s.root, "a.txt"), "utf8"), "one\n");
  assert.match(s.ok("ready", "blue-button", "Check the button"), /WAITING FOR YOU {2}blue-button - Check the button/);

  // Another chat's unfinished edit in an unrelated file is left alone.
  s.write(s.root, "b.txt", "unfinished\n");
  const merged = s.merge("blue-button");
  assert.equal(merged.status, 0, merged.output);
  assert.equal(s.git(s.root, "log", "--format=%s"), "feat: approved work\nfirst");
  assert.equal(fs.readFileSync(path.join(s.root, "a.txt"), "utf8"), "two\n");
  assert.equal(fs.readFileSync(path.join(s.root, "b.txt"), "utf8"), "unfinished\n");
  assert.ok(!fs.existsSync(s.dir("blue-button")));
  assert.equal(s.git(s.root, "branch", "--format=%(refname:short)"), "develop");
});

test("a merge finishes cleaning up while a chat still has the task folder open", async (t) => {
  const s = sandbox(t);
  s.ok("start", "open-folder");
  s.write(s.dir("open-folder"), "a.txt", "two\n");
  s.commit(s.dir("open-folder"), "wip");
  const chat = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)"], { cwd: s.dir("open-folder"), stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(chat, "exit");
  t.after(() => chat.kill());
  await once(chat.stdout, "data");

  const merged = s.merge("open-folder");
  assert.equal(merged.status, 0, merged.output);
  assert.match(merged.output, /cleaned up/);
  assert.equal(s.git(s.root, "branch", "--format=%(refname:short)"), "develop");
  chat.kill();
  await exited;
  assert.match(s.ok("list"), /No open tasks/);
  assert.ok(!fs.existsSync(s.dir("open-folder")));
});

test("a merge is refused when it is untested, out of date or would touch unfinished work", (t) => {
  const s = sandbox(t);
  s.ok("start", "first-task");
  s.ok("start", "second-task");
  s.write(s.dir("second-task"), "a.txt", "second\n");
  assert.match(s.merge("second-task").output, /Commit the task's changes first/);
  s.commit(s.dir("second-task"), "wip");
  s.write(s.dir("first-task"), "b.txt", "first\n");
  s.commit(s.dir("first-task"), "wip");
  assert.equal(s.merge("first-task").status, 0);

  assert.match(s.merge("second-task").output, /develop has newer work/);
  s.ok("catch-up", "second-task");

  s.write(s.root, "a.txt", "someone else\n");
  assert.match(s.merge("second-task").output, /uncommitted changes[\s\S]*a\.txt/);
  s.git(s.root, "checkout", "--", "a.txt");

  s.write(s.dir("second-task"), "broken", "");
  s.commit(s.dir("second-task"), "break the build");
  const before = s.git(s.root, "rev-parse", "develop");
  assert.notEqual(s.merge("second-task").status, 0);
  assert.equal(s.git(s.root, "rev-parse", "develop"), before);
  assert.match(s.task("drop", "second-task").output, /add --discard/);
  s.ok("drop", "second-task", "--discard");
  assert.match(s.ok("list"), /No open tasks/);
});

test("catch-up stops on a real conflict and reports shared files", (t) => {
  const s = sandbox(t);
  for (const name of ["one", "two", "three"]) s.ok("start", name);
  s.write(s.dir("one"), "a.txt", "from one\n");
  s.commit(s.dir("one"), "wip");
  s.write(s.dir("two"), "a.txt", "from two\n");
  s.commit(s.dir("two"), "wip");
  s.write(s.dir("three"), "build.js", "// three\n");
  s.commit(s.dir("three"), "wip");
  assert.equal(s.merge("one").status, 0);
  assert.match(s.task("catch-up", "two").output, /Resolve these[\s\S]*a\.txt/);
  assert.doesNotMatch(s.ok("catch-up", "three"), /show the user again/);
});

test("a preview only reaches metadata and artwork hosts", () => {
  assert.ok(previewConnectionAllowed({ host: "api.themoviedb.org", port: 443 }));
  assert.ok(previewConnectionAllowed({ host: "127.0.0.1", port: "5061" }, "5061"));
  for (const host of ["api.trakt.tv", "plex.tv", "192.168.1.213", "plexfin.example.test"]) assert.ok(!previewConnectionAllowed({ host, port: 443 }, "5061"), host);
  assert.ok(!previewConnectionAllowed({ port: 32400 }, "5061"));
});

test("the preview guard blocks fetch, http and raw sockets before anything is sent", (t) => {
  const code = `
    import net from "node:net"; import http from "node:http"; import { fetch as undiciFetch } from "undici";
    let hits = 0; const server = net.createServer((s) => { hits++; s.destroy(); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r)); const { port } = server.address();
    const fails = async (run) => { try { await run(); return false; } catch { return true; } };
    const url = "http://127.0.0.1:" + port + "/";
    const results = [await fails(() => fetch(url)), await fails(() => undiciFetch(url)),
      await fails(() => new Promise((ok, no) => http.get(url, ok).on("error", no))),
      await fails(() => new Promise((ok, no) => net.connect(port, "127.0.0.1", ok).on("error", no)))];
    server.close(); console.log(JSON.stringify({ results, hits }));`;
  const guard = new URL("../scripts/preview-guard.js", import.meta.url).href;
  const result = spawnSync(process.execPath, [`--import=${guard}`, "--input-type=module", "-e", code], { encoding: "utf8", cwd: path.dirname(scripts), env: { ...env, NODE_OPTIONS: "", PLEKT_TASK_PREVIEW: "1", PORT: "1" } });
  assert.deepEqual(JSON.parse(result.stdout || "null"), { results: [true, true, true, true], hits: 0 }, result.stderr);
});
