import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { incompressibleText, makeTempDataDir } from "./helpers.js";

const dataDir = makeTempDataDir("plekt-storage-upgrade-");

const { adminDb, db } = await import("../server/src/db.js");
const { getSharedMetadataDb } = await import("../server/src/utils/sharedMetadataStore.js");
const {
  getPublicUpgradeStatus,
  getStorageStatus,
  hasPendingDatabaseUpgrade,
  isDatabaseUpgradeActive,
  markArtworkOptimizationComplete,
  resetStorageUpgradeForTests,
  runDatabaseCompactionTask,
  startArtworkOptimizationTask,
  startStartupDatabaseUpgrade,
} = await import("../server/src/utils/storageUpgrade.js");
const { saveUsersRegistry } = await import("../server/src/utils/tenancy.js");
const { getTenantDatabaseForUser } = await import("../server/src/utils/tenantDatabase.js");
const { renderUpgradeScreenHtml } = await import("../server/src/utils/upgradeScreenHtml.js");
const { isGzipBuffer } = await import("../server/src/utils/jsonCompression.js");

test("fresh or already-compacted databases skip the startup upgrading screen", () => {
  resetStorageUpgradeForTests();
  assert.equal(hasPendingDatabaseUpgrade(), false);
  assert.equal(startStartupDatabaseUpgrade(), null);
  assert.equal(isDatabaseUpgradeActive(), false);
});

test("startup database upgrade detects pending uncompressed rows, compacts in yielded batches, and clears active state", async () => {
  resetStorageUpgradeForTests();
  const shared = getSharedMetadataDb(dataDir);
  const big = JSON.stringify({
    id: 9001,
    name: "Upgrade Test Show",
    original_language: "en",
    external_ids: { tvdb_id: 12345 },
    overview: "Repeating overview text for upgrade test. ".repeat(40),
  });
  shared.prepare(
    "INSERT OR REPLACE INTO tmdb_metadata_cache (id, tmdb_id, media_type, title, details, updated_at_ms) VALUES ('tv_9001', '9001', 'tv', 'Upgrade Test Show', ?, ?)",
  ).run(big, Date.now());

  assert.equal(hasPendingDatabaseUpgrade(), true);

  const result = await runDatabaseCompactionTask({ showUpgradeScreen: true });
  assert.equal(result.ok, true);
  assert.equal(isDatabaseUpgradeActive(), false);
  assert.equal(getPublicUpgradeStatus().stage, "complete");
  assert.equal(getPublicUpgradeStatus().percent, 100);

  const row = shared.prepare("SELECT details, tvdb_id FROM tmdb_metadata_cache WHERE id = 'tv_9001'").get();
  assert.ok(isGzipBuffer(row.details));
  assert.equal(row.tvdb_id, "12345");
  assert.equal(hasPendingDatabaseUpgrade(), false);
});

test("a value the upgrade cannot shrink neither rewrites its file nor restarts the upgrade", async () => {
  resetStorageUpgradeForTests();
  const shared = getSharedMetadataDb(dataDir);
  const rewritten = [];
  for (const [name, database] of [["shared", shared], ["user", adminDb]]) {
    const exec = database.exec.bind(database);
    database.exec = (sql) => {
      if (/^VACUUM\b/.test(sql)) rewritten.push(name);
      return exec(sql);
    };
  }
  shared.prepare("INSERT INTO omdb_cache (id, data, updated_at_ms) VALUES ('tt-skip', ?, 1)").run(incompressibleText(1));
  const addPayload = (text) => db.prepare("INSERT INTO watch_audit_events (created_at, timestamp, event_type, payload) VALUES (?, 1, 'test', ?)").run(Date.now(), text);
  const compressible = JSON.stringify({ note: "diagnostic detail ".repeat(60) });
  addPayload(compressible);

  assert.equal((await startStartupDatabaseUpgrade()).ok, true);
  assert.deepEqual(rewritten, ["user"], "only the file with compressed rows is rewritten");
  assert.equal(shared.prepare("SELECT typeof(data) FROM omdb_cache WHERE id = 'tt-skip'").pluck().get(), "text");

  // Second start, nothing changed.
  resetStorageUpgradeForTests();
  assert.equal(hasPendingDatabaseUpgrade(), false);
  assert.equal(startStartupDatabaseUpgrade(), null);
  assert.equal(isDatabaseUpgradeActive(), false);
  assert.equal(getStorageStatus().pendingDbRows, 0);

  // A changed value counts again, and so does a new one beside a known one.
  shared.prepare("UPDATE omdb_cache SET data = ? WHERE id = 'tt-skip'").run(incompressibleText(2));
  assert.equal(hasPendingDatabaseUpgrade(), true);
  assert.equal((await startStartupDatabaseUpgrade()).ok, true);
  assert.equal(hasPendingDatabaseUpgrade(), false);
  shared.prepare("UPDATE omdb_cache SET data = ? WHERE id = 'tt-skip'").run(compressible);
  assert.equal(hasPendingDatabaseUpgrade(), true);
  assert.equal((await startStartupDatabaseUpgrade()).ok, true);
  assert.equal(shared.prepare("SELECT typeof(data) FROM omdb_cache WHERE id = 'tt-skip'").pluck().get(), "blob");
  assert.equal(hasPendingDatabaseUpgrade(), false);
});

test("rows compressed for one user do not rewrite another user's database", async () => {
  resetStorageUpgradeForTests();
  saveUsersRegistry({ version: 1, users: [{ name: "bob", role: "user", passwordHash: "x" }] }, dataDir);
  const bob = getTenantDatabaseForUser("bob");
  const rewritten = [];
  const exec = bob.exec.bind(bob);
  bob.exec = (sql) => {
    if (/^VACUUM\b/.test(sql)) rewritten.push("bob");
    return exec(sql);
  };
  db.prepare("INSERT INTO watch_audit_events (created_at, timestamp, event_type, payload) VALUES (?, 1, 'test', ?)")
    .run(Date.now(), JSON.stringify({ note: "diagnostic detail ".repeat(60) }));
  assert.equal((await startStartupDatabaseUpgrade()).ok, true);
  assert.equal(hasPendingDatabaseUpgrade(), false);
  assert.deepEqual(rewritten, []);
  saveUsersRegistry({ version: 1, users: [] }, dataDir);
});

test("background artwork optimization runs once automatically and records its completion marker", async () => {
  resetStorageUpgradeForTests();
  const statusBefore = getStorageStatus();
  assert.equal(statusBefore.artworkOptimizedVersion, 0);

  const first = await startArtworkOptimizationTask({ throttleMs: 0, background: true });
  assert.ok(first);
  const statusAfter = getStorageStatus();
  assert.equal(statusAfter.artworkOptimizedVersion, 1);

  // A second background attempt sees the version marker and skips immediately.
  assert.equal(startArtworkOptimizationTask({ throttleMs: 0, background: true }), null);

  // Explicit CLI marker (used by scripts/compact-storage.js) also prevents redundant background passes.
  db.prepare("DELETE FROM runtime_state WHERE id = 'storageUpgradeState'").run();
  assert.equal(getStorageStatus().artworkOptimizedVersion, 0);
  markArtworkOptimizationComplete();
  assert.equal(getStorageStatus().artworkOptimizedVersion, 1);
  assert.equal(startArtworkOptimizationTask({ throttleMs: 0, background: true }), null);
});

test("renderUpgradeScreenHtml uses external CSP-compliant scripts and reflects progress safely", () => {
  const html = renderUpgradeScreenHtml({ percent: 42, label: "Compressing <metadata> & cache…" });
  assert.match(html, /Upgrading Plekt/);
  assert.match(html, /src="\/theme-boot\.js"/);
  assert.match(html, /src="\/upgrade-status\.js"/);
  assert.match(html, /Compressing &lt;metadata&gt; &amp; cache…/);
  assert.match(html, /aria-valuenow="42"/);
  // Ensure no inline <script> blocks that CSP script-src 'self' would reject.
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.ok(fs.existsSync(path.resolve(import.meta.dirname, "../public/upgrade-status.js")));
});

test("tools-storage calls showConfirmModal with (message, onApprove, options)", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../public/modules/tools-storage.js"), "utf8");
  assert.match(
    source,
    /_showConfirmModal\(\s*`[^`]+`,\s*\(\)\s*=>\s*\{[\s\S]*?\/api\/storage\/recompress-backups[\s\S]*?\},\s*\{\s*title:\s*"Recompress Legacy Backups\?",\s*approveLabel:\s*"Recompress"\s*\},?\s*\);/,
  );
  assert.doesNotMatch(source, /\bbutton-secondary\b/, "button-secondary is undefined in styles.css; use button-ghost or button-primary");
  assert.match(source, /revealStorageDetails\(details\)/, "expanding Storage Optimization should scroll the expanded panel into view");
});
