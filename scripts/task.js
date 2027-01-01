#!/usr/bin/env node

// Keeps unapproved work out of local develop. Every task gets its own branch and
// folder, an optional preview, and one tested commit on develop once approved.
// The rules for agents are in docs/task-workflow.md.
//
//   node scripts/task.js start <name>                      new branch and folder from develop
//   node scripts/task.js preview <name> [--fresh] [--live [--replace]]
//   node scripts/task.js stop <name>                       stop the preview
//   node scripts/task.js ready <name> "<summary>"          mark as waiting for the user
//   node scripts/task.js list                              open tasks
//   node scripts/task.js url [name] [page]                 LAN link (no name: the approved build)
//   node scripts/task.js catch-up <name>                   bring the latest develop into the task
//   node scripts/task.js merge <name> --message-file <f>   test, then put one commit on develop
//   node scripts/task.js drop <name> [--discard]           remove the task

import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const APPROVED_PORT = 5056;
// Browsers refuse to open 5060 and 5061 (reserved for SIP), so start above them.
const PREVIEW_PORTS = Array.from({ length: 30 }, (_, index) => 5070 + index);
const START_TIMEOUT_MS = 90_000;
const GENERATED = ["docs/code-index.md", "docs/code-index-server.md", "docs/code-index-public.md"];
const TRAILERS = "\n\nsite-impact: none\nWebsite review: not required: internal branch upkeep";

// A git hook sets GIT_DIR and friends, which would point every command here at
// the wrong checkout.
for (const key of Object.keys(process.env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR)$/.test(key)) delete process.env[key];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (text) => text.split(/\r?\n/).filter(Boolean);

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }).trim();
}
function gitOk(cwd, ...args) {
  return spawnSync("git", args, { cwd, stdio: "ignore" }).status === 0;
}
function run(cwd, command, args, options = {}) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${command} ${args.join(" ")} failed in ${cwd}.`);
}
const npm = (cwd, ...args) => run(cwd, "npm", args, { shell: process.platform === "win32" });

const mainRoot = path.dirname(path.resolve(scriptDir, git(scriptDir, "rev-parse", "--git-common-dir")));
const tasksRoot = path.resolve(process.env.PLEKT_TASKS_ROOT || path.join(path.dirname(mainRoot), "plekt-tasks"));

function task(name) {
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(name || "")) throw Error("Give the task a short name in lowercase letters, numbers and hyphens.");
  return {
    name,
    branch: `task/${name}`,
    dir: path.join(tasksRoot, name),
    dataDir: path.join(tasksRoot, ".data", name),
    stateFile: path.join(tasksRoot, ".state", `${name}.json`),
    logFile: path.join(tasksRoot, ".state", `${name}.log`),
  };
}
function existingTask(name) {
  const found = task(name);
  if (!fs.existsSync(path.join(found.dir, ".git"))) throw Error(`No task named "${name}". Run: node scripts/task.js list`);
  return found;
}
function readState(item) {
  try { return JSON.parse(fs.readFileSync(item.stateFile, "utf8")); } catch { return {}; }
}
function writeState(item, changes) {
  fs.mkdirSync(path.dirname(item.stateFile), { recursive: true });
  fs.writeFileSync(item.stateFile, `${JSON.stringify({ ...readState(item), ...changes }, null, 2)}\n`);
}

// The address other devices use. Connecting a UDP socket sends nothing; it only
// asks the system which of its addresses reaches the network.
export function lanAddress() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    const finish = (address) => { socket.close(); resolve(address); };
    socket.once("error", () => finish("localhost"));
    socket.connect(53, "192.0.2.1", () => finish(socket.address().address));
  });
}
async function link(port, route = "/") {
  const url = `http://${await lanAddress()}:${port}${route.startsWith("/") ? route : `/${route}`}`;
  return `[${url}](${url})`;
}

function listeners(port) {
  try {
    if (process.platform === "win32") {
      return [...new Set(lines(execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" }))
        .map((line) => line.trim().split(/\s+/))
        .filter((cols) => cols[0] === "TCP" && cols[1]?.endsWith(`:${port}`) && cols[3] === "LISTENING")
        .map((cols) => Number(cols[4])))];
    }
    return lines(execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })).map(Number);
  } catch { return []; }
}
function previewRunning(state) {
  return Boolean(state.pid && listeners(state.port).includes(state.pid));
}
async function stopPort(port) {
  for (const pid of listeners(port)) {
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(pid, "SIGTERM");
    } catch { /* Already gone. */ }
  }
  for (let i = 0; i < 40 && listeners(port).length; i++) await sleep(250);
  if (listeners(port).length) throw Error(`Port ${port} is still in use.`);
}
function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "0.0.0.0", () => server.close(() => resolve(true)));
  });
}
async function previewPort(state) {
  const taken = new Set(openTasks().map((item) => readState(item).port));
  const wanted = PREVIEW_PORTS.includes(state.port) ? [state.port] : [];
  for (const port of [...wanted, ...PREVIEW_PORTS.filter((candidate) => !taken.has(candidate))]) if (await portFree(port)) return port;
  throw Error("No free preview port. Stop a preview you no longer need.");
}

function openTasks() {
  if (!fs.existsSync(tasksRoot)) return [];
  return fs.readdirSync(tasksRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && fs.existsSync(path.join(tasksRoot, entry.name, ".git")))
    .map((entry) => task(entry.name));
}

// Copies the approved build's data. Databases go through SQLite so a running
// server cannot leave a half-written copy; backups and logs are left out.
async function copyData(from, to) {
  const { default: Database } = await import(pathToFileURL(path.join(mainRoot, "node_modules", "better-sqlite3", "lib", "index.js")));
  const keep = (entry) => entry.isDirectory()
    ? !/backups$|^logs$|^test-/.test(entry.name)
    : !/-(wal|shm)$|\.log$|\.bak|\(\d+\)/.test(entry.name);
  const copy = (source, target) => {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true }).filter(keep)) {
      const [a, b] = [path.join(source, entry.name), path.join(target, entry.name)];
      if (entry.isDirectory()) copy(a, b);
      else if (entry.name.endsWith(".db")) {
        const db = new Database(a, { readonly: true });
        try { db.prepare("VACUUM INTO ?").run(b); } finally { db.close(); }
      } else fs.copyFileSync(a, b);
    }
  };
  copy(from, to);
}

async function start(name) {
  const item = task(name);
  clearEmpty();
  if (fs.existsSync(item.dir) || gitOk(mainRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}`)) throw Error(`"${name}" already exists. Continue it, or pick another name.`);
  fs.mkdirSync(tasksRoot, { recursive: true });
  git(mainRoot, "worktree", "add", "-b", item.branch, item.dir, "develop");
  // A real copy, not a link: removing the folder must never reach the main one.
  const modules = path.join(mainRoot, "node_modules");
  if (fs.existsSync(modules)) fs.cpSync(modules, path.join(item.dir, "node_modules"), { recursive: true });
  writeState(item, { createdAt: new Date().toISOString() });
  console.log(`Task folder: ${item.dir}\nBranch: ${item.branch} (from develop ${git(mainRoot, "rev-parse", "--short", "develop")})`);
  const unsaved = lines(git(mainRoot, "status", "--porcelain")).length;
  if (unsaved) console.log(`Note: ${unsaved} uncommitted file(s) in ${mainRoot} are not part of this task.`);
}

async function preview(name, flags) {
  const item = existingTask(name);
  const live = flags.includes("--live");
  const state = readState(item);
  const ownPid = previewRunning(state) ? state.pid : 0;
  // The live preview takes the approved build's port, so two copies can never
  // sync the same accounts at once, and server webhooks reach the right one.
  if (live && listeners(APPROVED_PORT).some((pid) => pid !== ownPid)) {
    if (!flags.includes("--replace")) throw Error(`Port ${APPROVED_PORT} is in use. A live preview must be the only copy that syncs. Check no other chat needs it, then add --replace.`);
    await stopPort(APPROVED_PORT);
  }
  if (previewRunning(state)) await stopPort(state.port);
  const port = live ? APPROVED_PORT : await previewPort(state);
  if (flags.includes("--fresh")) fs.rmSync(item.dataDir, { recursive: true, force: true });
  if (!fs.existsSync(item.dataDir)) {
    const partial = `${item.dataDir}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    await copyData(path.join(mainRoot, "data"), partial);
    fs.renameSync(partial, item.dataDir);
  }
  fs.mkdirSync(path.dirname(item.logFile), { recursive: true });
  const env = { ...process.env, PORT: String(port), DATA_DIR: item.dataDir };
  if (!live) Object.assign(env, {
    ROLE: "web",
    PLEKT_TASK_PREVIEW: "1",
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(scriptDir, "preview-guard.js"))}`,
  });
  const log = fs.openSync(item.logFile, "w");
  const child = spawn(process.execPath, [path.join(item.dir, "scripts", "start-local.js")], { cwd: item.dir, env, detached: true, stdio: ["ignore", log, log], windowsHide: true });
  child.unref();
  writeState(item, { port, pid: child.pid, live });
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && child.exitCode === null) {
    const up = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) }).then((res) => res.ok, () => false);
    if (up) {
      console.log(`${live ? "LIVE preview (syncs with the test accounts)" : "Preview (syncing off)"} of "${name}": ${await link(port)}`);
      return;
    }
    await sleep(500);
  }
  throw Error(`The preview did not start. Log: ${item.logFile}`);
}

async function stop(name) {
  const item = existingTask(name);
  const state = readState(item);
  if (!previewRunning(state)) return console.log("No preview running.");
  await stopPort(state.port);
  console.log(`Preview of "${name}" stopped.`);
  if (state.live) run(mainRoot, process.execPath, ["scripts/restart-server.js"]);
}

async function list() {
  clearEmpty();
  const items = openTasks();
  if (!items.length) return console.log("No open tasks.");
  for (const item of items) {
    const state = readState(item);
    const [behind, ahead] = git(item.dir, "rev-list", "--left-right", "--count", "develop...HEAD").split(/\s+/);
    const unsaved = lines(git(item.dir, "status", "--porcelain")).length;
    console.log(`${state.readyAt ? "WAITING FOR YOU" : "in progress"}  ${item.name}${state.summary ? ` - ${state.summary}` : ""}`);
    console.log(`    ${ahead} commit(s), ${behind} behind develop${unsaved ? `, ${unsaved} uncommitted file(s)` : ""}${previewRunning(state) ? `, ${state.live ? "LIVE " : ""}preview ${await link(state.port)}` : ""}`);
  }
}

function assertClean(item) {
  if (git(item.dir, "branch", "--show-current") !== item.branch) throw Error(`${item.dir} is not on ${item.branch}.`);
  if (git(item.dir, "status", "--porcelain")) throw Error(`Commit the task's changes first: ${item.dir}`);
}

const show = (cwd, ref, file) => { try { return git(cwd, "show", `${ref}:${file}`); } catch { return ""; } };
const changedFiles = (cwd, range) => lines(git(cwd, "diff", "--name-only", range));

// Every push restamps ?v= in all public files. Moving the task to develop's stamp
// first leaves only real differences to merge.
function restamp(item) {
  if (!fs.existsSync(path.join(item.dir, "scripts", "asset-versions.js"))) return;
  const release = JSON.parse(show(item.dir, "develop", "package.json")).version;
  const version = ["changelog.develop.json", "changelog.alpha.json"]
    .map((file) => { try { return JSON.parse(show(item.dir, "develop", file)).version; } catch { return ""; } })
    .find((value) => String(value || "").startsWith(`${release}.`)) || release;
  run(item.dir, process.execPath, ["scripts/asset-versions.js", "--write", `--version=${version}`], { stdio: "ignore" });
  if (git(item.dir, "status", "--porcelain")) git(item.dir, "commit", "-am", `chore: match develop asset stamps${TRAILERS}`);
}

async function catchUp(name) {
  const item = existingTask(name);
  assertClean(item);
  if (gitOk(item.dir, "merge-base", "--is-ancestor", "develop", "HEAD")) return console.log("Already up to date with develop.");
  const base = git(item.dir, "merge-base", "develop", "HEAD");
  const theirs = new Set(changedFiles(item.dir, `${base}..develop`));
  const plain = (ref, file) => show(item.dir, ref, file).replace(/\?v=[\w.-]+/g, "");
  const shared = changedFiles(item.dir, `${base}..HEAD`)
    .filter((file) => theirs.has(file) && !GENERATED.includes(file) && plain(base, file) !== plain("develop", file));
  restamp(item);
  if (!gitOk(item.dir, "merge", "--no-ff", "-m", `chore: bring develop into ${item.branch}${TRAILERS}`, "develop")) {
    const conflicts = lines(git(item.dir, "diff", "--name-only", "--diff-filter=U"));
    if (!conflicts.length || conflicts.some((file) => !GENERATED.includes(file))) {
      throw Error(`Catch-up stopped. Resolve these in ${item.dir}, commit the merge, then run catch-up again:\n${conflicts.join("\n") || "(no conflicts listed: check git status)"}`);
    }
    git(item.dir, "checkout", "--theirs", "--", ...conflicts);
    run(item.dir, process.execPath, ["scripts/generate-code-index.js"], { stdio: "ignore" });
    git(item.dir, "add", "--", ...GENERATED);
    git(item.dir, "commit", "--no-edit");
  }
  if (theirs.has("package-lock.json")) npm(item.dir, "ci");
  console.log(`Caught up with develop ${git(item.dir, "rev-parse", "--short", "develop")}.`);
  if (shared.length) console.log(`Both sides changed these. If the approved result looks or behaves differently now, show the user again before merging:\n${shared.join("\n")}`);
}

// Windows keeps a folder that a chat is working in. Git has then already emptied
// it and let go of it, so finish the cleanup and leave the shell to clearEmpty.
function removeFolder(item, ...flags) {
  try { git(mainRoot, "worktree", "remove", ...flags, item.dir); } catch (error) {
    if (fs.existsSync(path.join(item.dir, ".git"))) throw error;
    git(mainRoot, "worktree", "prune");
    console.log(`${item.dir} is still in use. It is removed the next time a task is started or listed.`);
  }
}
function clearEmpty() {
  if (!fs.existsSync(tasksRoot)) return;
  for (const entry of fs.readdirSync(tasksRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    // Only ever removes an empty folder; anything else is refused.
    try { fs.rmdirSync(path.join(tasksRoot, entry.name)); } catch { /* in use, or a task */ }
  }
}

function removeTask(item) {
  fs.rmSync(item.dataDir, { recursive: true, force: true });
  fs.rmSync(item.stateFile, { force: true });
  fs.rmSync(item.logFile, { force: true });
}

async function merge(name, messageFile) {
  const item = existingTask(name);
  if (!messageFile || !fs.existsSync(messageFile)) throw Error("Give the commit message: --message-file <path>");
  assertClean(item);
  const lock = path.join(mainRoot, "scripts", "release-lock.js");
  const useLock = fs.existsSync(lock);
  if (useLock) run(mainRoot, process.execPath, [lock, "acquire", `merge task ${name}`]);
  try {
    const develop = git(mainRoot, "rev-parse", "develop");
    const readyToLand = () => {
      if (git(mainRoot, "branch", "--show-current") !== "develop") throw Error(`${mainRoot} is not on develop.`);
      if (git(mainRoot, "rev-parse", "develop") !== develop) throw Error("develop moved during the merge. Run catch-up, then merge again.");
      if (!gitOk(item.dir, "merge-base", "--is-ancestor", develop, "HEAD")) throw Error("develop has newer work. Run catch-up first, then merge.");
      const unsaved = new Set(lines(git(mainRoot, "-c", "core.quotePath=false", "status", "--porcelain", "-uall", "--no-renames")).map((line) => line.replace(/^\s*\S+\s+/, "")));
      const overlap = changedFiles(item.dir, `${develop}..${item.branch}`).filter((file) => unsaved.has(file));
      if (overlap.length) throw Error(`These have uncommitted changes in ${mainRoot} from other work. Nothing was merged:\n${overlap.join("\n")}`);
    };
    readyToLand();
    const files = changedFiles(item.dir, `${develop}..${item.branch}`);
    if (!files.length) throw Error("This task changes nothing. Use drop instead.");

    npm(item.dir, "run", "build");
    if (git(item.dir, "status", "--porcelain")) throw Error("The build changed files in the task. Review and commit them, then merge again.");
    readyToLand();

    // Same files as the ones just tested, as a single commit on top of develop.
    const tested = git(item.dir, "rev-parse", "HEAD");
    git(item.dir, "reset", "--soft", develop);
    try {
      if (fs.existsSync(path.join(item.dir, "scripts", "workflow-check.js"))) run(item.dir, process.execPath, ["scripts/workflow-check.js", "staged", "--quiet"]);
      run(item.dir, "git", ["commit", "--quiet", "-F", messageFile]);
      if (git(item.dir, "rev-parse", "HEAD^{tree}") !== git(item.dir, "rev-parse", `${tested}^{tree}`)) throw Error("The commit differs from the tested files.");
      run(mainRoot, "git", ["merge", "--ff-only", "--quiet", item.branch]);
    } catch (error) {
      git(item.dir, "reset", "--soft", tested);
      throw error;
    }
    console.log(`Merged into develop: ${git(mainRoot, "log", "-1", "--format=%h %s")}`);

    const state = readState(item);
    const wasLive = previewRunning(state) && state.live;
    if (previewRunning(state)) await stopPort(state.port);
    const approvedUp = wasLive || listeners(APPROVED_PORT).length > 0;
    const otherLive = openTasks().some((other) => other.name !== name && readState(other).live && previewRunning(readState(other)));
    if (files.includes("package-lock.json")) {
      if (approvedUp && !otherLive) await stopPort(APPROVED_PORT);
      npm(mainRoot, "ci");
    }
    if (otherLive) console.log(`Port ${APPROVED_PORT} is running another task's live preview, so it was not restarted.`);
    else if (approvedUp && fs.existsSync(path.join(mainRoot, "scripts", "restart-server.js"))) {
      run(mainRoot, process.execPath, ["scripts/restart-server.js"]);
      console.log(`Approved build: ${await link(APPROVED_PORT)}`);
    }
  } finally {
    if (useLock) run(mainRoot, process.execPath, [lock, "release"]);
  }
  removeFolder(item);
  git(mainRoot, "branch", "-d", item.branch);
  removeTask(item);
  console.log(`Task "${name}" cleaned up.`);
}

async function drop(name, flags) {
  const item = existingTask(name);
  const unsaved = lines(git(item.dir, "status", "--porcelain")).length;
  const commits = lines(git(item.dir, "log", "--oneline", "develop..HEAD")).length;
  if ((unsaved || commits) && !flags.includes("--discard")) throw Error(`"${name}" has ${commits} unmerged commit(s) and ${unsaved} uncommitted file(s). Only if the user rejected this work, add --discard.`);
  if (previewRunning(readState(item))) await stop(name);
  removeFolder(item, ...(unsaved ? ["--force"] : []));
  git(mainRoot, "branch", "-D", item.branch);
  removeTask(item);
  console.log(`Task "${name}" removed.`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const fileFlag = rest.indexOf("--message-file");
  const messageFile = fileFlag >= 0 ? path.resolve(rest.splice(fileFlag, 2)[1] || "") : "";
  const flags = rest.filter((arg) => arg.startsWith("--"));
  const [name, extra] = rest.filter((arg) => !arg.startsWith("--"));
  // Windows cannot remove a folder that is some process's working directory.
  process.chdir(mainRoot);
  if (command === "start") return start(name);
  if (command === "preview") return preview(name, flags);
  if (command === "stop") return stop(name);
  if (command === "list") return list();
  if (command === "catch-up") return catchUp(name);
  if (command === "merge") return merge(name, messageFile);
  if (command === "drop") return drop(name, flags);
  if (command === "ready") {
    if (!extra) throw Error("Give a one-line summary of what to check.");
    writeState(existingTask(name), { readyAt: new Date().toISOString(), summary: extra });
    return list();
  }
  if (command === "url") {
    const forApproved = !name || !fs.existsSync(path.join(tasksRoot, name, ".git"));
    const port = forApproved ? APPROVED_PORT : readState(existingTask(name)).port;
    if (!port) throw Error("This task has no preview yet.");
    return console.log(await link(port, (forApproved ? name : extra) || "/"));
  }
  throw Error("Usage: task.js start|preview|stop|ready|list|url|catch-up|merge|drop");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
