import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-migration-");
const { suggestedImport, setupGoal, destinationReview } = await import("../public/modules/setup-migration.js");
const { confirmedTargets, migrationReview } = await import("../server/src/utils/migrationReview.js");
const { saveInitialSync, readInitialSync, initialSyncSummary } = await import("../server/src/utils/initialSyncStore.js");
const { transferPreview } = await import("../server/src/utils/migrationBackfill.js");
const { db } = await import("../server/src/db.js");
test.after(() => db.close());

test("setup goals suggest sources without changing permissions or leaking choices", () => {
  const sources = goal => ["plex", "emby", "jellyfin", "trakt"].filter(p => suggestedImport(goal, p));
  assert.deepEqual(sources("migrate"), ["plex"]);
  assert.deepEqual(sources("together"), ["plex"]);
  assert.equal(sources("merge").length, 4);
  assert.deepEqual(sources("fresh"), []);
  assert.equal(setupGoal({ onboarding: {} }), "");
  const owner = { onboarding: { initialSyncEligible: true, acknowledgements: { migration: { goal: "fresh" } } } };
  assert.match(setupGoal(owner), /value="fresh" checked/);
  assert.doesNotMatch(setupGoal({ onboarding: { initialSyncEligible: true } }), /value="fresh" checked/);
});

test("a blocked Silo profile requires explicit exclusion and stale previews cannot start", () => {
  const silo = { provider: "silo", connectionId: "s", profileId: "profile", baseUrl: "https://silo.test", apiKey: "fake", writebackConfigured: false };
  const review = migrationReview({ connections: { s: silo } }, []);
  assert.match(review.targets[0].reason, /writeback/i);
  assert.throws(() => confirmedTargets(review, review.revision), /exclude/);
  assert.deepEqual(confirmedTargets(review, review.revision, ["server:s"]), []);
  assert.throws(() => confirmedTargets(review, "old", ["server:s"]), /changed/);
  assert.match(destinationReview({ onboarding: {}, migrationReview: review }), /data-exclude-target="server:s"/);
});

test("send-only and untested connections cannot receive an initial transfer", () => {
  const server = { provider: "emby", connectionId: "a", serverId: "one", baseUrl: "https://emby.test", userId: "test", apiKey: "fake" };
  const connections = { a: { ...server, sync: { preset: "source_only" } }, b: { ...server, connectionId: "b", serverId: "two" } };
  const review = migrationReview({ connections }, []);
  assert.match(review.targets.find(t => t.connectionId === "a").reason, /role/);
  assert.match(review.targets.find(t => t.connectionId === "b").reason, /reconnect/);
  assert.throws(() => confirmedTargets(review, review.revision, ["server:b"]), /exclude/);
});

test("two destinations on one provider have independent outcomes and counts", () => {
  const destinations = ["A", "B"].map((label, i) => ({ key: "server:" + label, label, provider: "emby", kind: "server",
    counts: { already: 2, planned: 1 }, items: [{ id: "same", status: i ? "review" : "completed" }] }));
  saveInitialSync({ id: "migration", status: "partial", destinations });
  const summary = initialSyncSummary(readInitialSync());
  assert.deepEqual(summary.destinations.map(d => [d.confirmed, d.held, d.already]), [[1, 0, 2], [0, 1, 2]]);
  assert.equal(summary.items[0].destination, "B");
});

test("add-only transfer confirmation binds the selected account, libraries and native items", () => {
  const target = { connectionId: "A", revision: "original" };
  const data = { scope: [{ connectionId: "A", libraryIds: ["1"] }], plan: { writes: [{ key: "movie", payload: {} }], unresolved: [], servers: [] } };
  const preview = transferPreview(target, data);
  assert.equal(preview.missing, 1);
  assert.notEqual(transferPreview({ ...target, revision: "new" }, data).revision, preview.revision);
  data.plan.writes[0].key = "other";
  assert.notEqual(transferPreview(target, data).revision, preview.revision);
  data.scope[0].connectionId = "B";
  assert.throws(() => transferPreview(target, data), /libraries/);
});

test("review retains the specific server and cause without exposing raw media", async () => {
  const { updateInitialSyncItems, recoverInitialSync } = await import("../server/src/utils/initialSyncStore.js");
  saveInitialSync({ id: "restart", status: "running", destinations: [{
    kind: "server", key: "server:A", provider: "emby", connectionId: "A", status: "running",
    items: [{ id: "1", media: { private: true } }, { id: "2", status: "pending" }],
  }] });
  updateInitialSyncItems("restart", "server:A", [{ id: "1", status: "review", reason: "server_item_missing" }]);
  const summary = initialSyncSummary(recoverInitialSync());
  assert.equal(summary.destinations[0].held, 2);
  const item = summary.items.find(i => i.id === "1");
  assert.equal(item.reason, "server_item_missing");
  assert.equal(item.connectionId, "A");
  assert.equal(item.provider, "emby");
  assert.equal("media" in item, false);
});
