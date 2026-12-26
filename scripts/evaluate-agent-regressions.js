// Replay three observed fixture failures without editing the checkout under evaluation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(script));
const cases = {
  simkl: { file: "test/simklFailureReleaseGate.test.js", pattern: "Simkl 429 Retry-After|replay: no pending HTTP cooldown", failures: ["replay: no pending HTTP cooldown"] },
  emby: { file: "test/continueWatchingRemovalSync.test.js", pattern: "duplicate native item IDs|one-connection outage", failures: ["duplicate native item IDs", "one-connection outage"] },
  trackers: { file: "test/syncWizardTrackers.test.js", failures: ["diff: id-less, undated, unwatched and uncertain-identity"] },
};

function replaceOnce(source, from, to) {
  const index = source.indexOf(from);
  assert.ok(index >= 0 && source.indexOf(from, index + from.length) === -1, `Expected one replay anchor: ${from}`);
  return source.replace(from, () => to);
}

const sourceText = (source) => typeof source === "string" ? source : Buffer.from(source).toString("utf8");

function loadReplay(name, broken) {
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.startsWith("file:")) return loaded;
      const file = path.relative(root, fileURLToPath(url)).split(path.sep).join("/");
      if (name === "trackers" && file === "server/src/utils/syncWizardStore.js") {
        return { ...loaded, source: replaceOnce(sourceText(loaded.source), "const WIZARD_TRACKERS_ENABLED = false;", "const WIZARD_TRACKERS_ENABLED = true;") };
      }
      if (file !== cases[name].file) return loaded;
      let source = sourceText(loaded.source).replaceAll("\r\n", "\n");
      if (name === "simkl") {
        if (broken) source = replaceOnce(source, "    resetOutboundGovernor();", "");
        source += `\ntest("replay: no pending HTTP cooldown", async () => {
  const { outboundGovernorTelemetry } = await import("../server/src/utils/outboundGovernor.js");
  assert.equal(outboundGovernorTelemetry().destinations.some(({ cooldownUntil }) => cooldownUntil > Date.now()), false);
});\n`;
      }
      if (name === "emby") {
        const configure = "  saveConnectionLibraryMonitoring(plex.id, { serverId: \"plex-srv\", selectedIds: [\"plex-lib\"] });";
        source = replaceOnce(source, configure, `  db.prepare("UPDATE media_connections SET created_at = 1 WHERE id = ?").run(embySecondary.id);\n${configure}`);
        if (broken) {
          const anchor = "  return { embyPrimary, embySecondary };";
          source = replaceOnce(source, anchor, `  await saveProviderLibraryMonitoring("emby", { serverId: "emby-srv-1", selectedIds: ["emby-lib"] });\n${anchor}`);
        }
      }
      if (name === "trackers" && broken) {
        source = replaceOnce(source, 'ambiguous_identity, 1, "the same-title candidates count as one held item"', "ambiguous_identity, 2");
      }
      return { ...loaded, source };
    },
  });
}

function runReplay(name, fixture, broken) {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "plekt-agent-replay-"));
  try {
    const args = ["--import", import.meta.url, "--import", "./scripts/test-data-setup.js", "--test", "--test-reporter=tap"];
    if (fixture.pattern) args.push(`--test-name-pattern=${fixture.pattern}`);
    const run = spawnSync(process.execPath, [...args, fixture.file], {
      cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PLEKT_AGENT_REGRESSION: name, PLEKT_AGENT_REGRESSION_BROKEN: broken ? "1" : "0", TEMP: temporary, TMP: temporary, TMPDIR: temporary },
    });
    if (run.error) throw run.error;
    const summary = Object.fromEntries([...run.stdout.matchAll(/^# (tests|pass|fail|skipped) (\d+)\r?$/gm)].map(([, key, count]) => [key, Number(count)]));
    const failed = [...run.stdout.matchAll(/^not ok \d+ - ([^\r\n]+)/gm)].map(([, label]) => label);
    const expected = broken ? fixture.failures : [];
    const valid = run.status === (broken ? 1 : 0) && summary.tests > 0 && summary.skipped === 0 && summary.fail === expected.length
      && summary.pass + summary.fail === summary.tests
      && failed.length === expected.length && expected.every((prefix) => failed.some((label) => label.startsWith(prefix)));
    assert.ok(valid, `${name} ${broken ? "regressed" : "fixed"} replay differed from expectation.\n${run.stdout}${run.stderr}`);
    return { ...summary, failed };
  } finally {
    assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
    rmSync(temporary, { recursive: true, force: true });
  }
}

const replay = process.env.PLEKT_AGENT_REGRESSION;
if (replay) {
  assert.ok(Object.hasOwn(cases, replay), `Unknown regression: ${replay}`);
  loadReplay(replay, process.env.PLEKT_AGENT_REGRESSION_BROKEN === "1");
} else {
  const names = process.argv.slice(2);
  for (const name of names) assert.ok(Object.hasOwn(cases, name), `Unknown regression: ${name}`);
  const results = {};
  for (const name of names.length ? names : Object.keys(cases)) {
    const fixture = cases[name];
    results[name] = { regressed: runReplay(name, fixture, true), fixed: runReplay(name, fixture, false) };
    assert.equal(results[name].regressed.tests, results[name].fixed.tests, `${name} must exercise the same tests`);
  }
  console.log(JSON.stringify(results, null, 2));
}
