import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-migration-");
const { suggestedImport, setupGoal, destinationReview } = await import("../public/modules/setup-migration.js");
const migrationReviewModule = await import("../server/src/utils/migrationReview.js");
const { confirmedTargets, migrationReview } = migrationReviewModule;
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
  assert.match(setupGoal(owner), /<section class="settings-card setup-migration"/);
  assert.match(setupGoal(owner), /<h3 id="setup-goal-heading">What would you like to do\?<\/h3>/);
  assert.match(setupGoal(owner), /<div class="setup-migration-choices" role="radiogroup"/);
  assert.doesNotMatch(setupGoal(owner), /<fieldset|setup-migration--chosen|Change</);
  assert.doesNotMatch(setupGoal(owner), /Silo|Move from Plex|Keep using Plex|These suggestions change|Plex migration guide/);
  const unset = setupGoal({ onboarding: { initialSyncEligible: true } });
  assert.match(unset, /value="merge" checked/, "Full Plekt is the default goal");
  assert.match(unset, />Full Plekt</);
  assert.doesNotMatch(unset, /value="fresh" checked/);
  assert.doesNotMatch(unset, /value="migrate"|value="together"|Silo|setup-migration--chosen/);
  assert.match(unset, /value="merge"[\s\S]*value="fresh"/);
  const legacy = setupGoal({ onboarding: { initialSyncEligible: true, acknowledgements: { migration: { goal: "migrate" } } } });
  assert.doesNotMatch(legacy, /value="merge" checked|value="fresh" checked|setup-migration--chosen/);
});

test("a blocked Silo profile requires explicit exclusion and stale previews cannot start", () => {
  const silo = { provider: "silo", connectionId: "s", profileId: "profile", baseUrl: "https://silo.test", apiKey: "fake", writebackConfigured: false };
  const review = migrationReview({ connections: { s: silo } }, []);
  assert.match(review.targets[0].reason, /writeback/i);
  assert.throws(() => confirmedTargets(review, review.revision), /exclude/);
  assert.deepEqual(confirmedTargets(review, review.revision, ["server:s"]), []);
  assert.throws(() => confirmedTargets(review, "old", ["server:s"]), /changed/);
  assert.match(destinationReview({ onboarding: {}, migrationReview: review }), /data-destination-target="server:s"/);
  const markup = destinationReview({ onboarding: {}, migrationReview: review });
  assert.match(markup, /<details class="settings-card setup-migration setup-destination-review"/);
  assert.doesNotMatch(markup, /<details[^>]*\sopen[\s>]/);
  assert.match(markup, /Optional first push to your apps/);
  assert.match(markup, /setup-destination-list/);
  assert.match(markup, /Ticked apps get watches they are missing/);
  assert.match(markup, /outbound writeback/i);
  // The libraries the push covers are listed; the role is not, since only servers that can receive are offered unblocked.
  const libraries = destinationReview({ onboarding: {}, migrationReview: { targets: [{ key: "server:e", label: "Emby", role: "Two-way", libraries: ["Films", "TV <4K>"] }, { key: "tracker:trakt", label: "Trakt" }] } });
  assert.match(libraries, /<b>Emby<\/b><span class="muted-copy setup-destination-row-note">Films, TV &lt;4K&gt;<\/span>/);
  assert.match(libraries, /<b>Trakt<\/b><\/span>/);
  assert.doesNotMatch(markup + libraries, /Ready to receive|Two-way|settings-choice-grid/);
  assert.match(markup, /data-destination-target="server:s" checked/);
  assert.doesNotMatch(destinationReview({
    onboarding: { acknowledgements: { migration: { excluded: ["server:s"] } } },
    migrationReview: review,
  }), /data-destination-target="server:s" checked/);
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
  assert.equal(summary.holds[0].destination, "B");
  assert.equal(summary.items.length, 0);
});

test("add-only transfer confirmation binds the selected account, libraries and native items", () => {
  const target = { connectionId: "A", revision: "original" };
  const data = { scope: [{ connectionId: "A", libraryIds: ["1"] }], plan: { writes: [{ key: "movie", payload: {} }], unresolved: [], servers: [] } };
  const preview = transferPreview(target, data);
  assert.equal(preview.missing, 1);
  const unresolved = ["missing_item", "server_item_missing", "ambiguous_identity"].map((reason) => ({ reason }));
  assert.equal(transferPreview(target, { ...data, plan: { ...data.plan, unresolved } }).held, 1, "a title the server lacks is not an uncertain match");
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
  assert.equal(summary.destinations[0].held, 0);
  assert.equal(summary.destinations[0].notInLibrary, 1);
  assert.equal(summary.destinations[0].interrupted, 1);
  const hold = summary.holds.find((row) => row.reason === "server_item_missing");
  assert.equal(hold.count, 1);
  assert.equal(hold.connectionId, "A");
  assert.equal(hold.provider, "emby");
  assert.equal(summary.items.some((row) => row.id === "1"), false);
  assert.equal(summary.items.some((row) => row.id === "2"), false);
});

test("bulk holds roll up by destination and reason without title samples", () => {
  saveInitialSync({
    id: "holds",
    status: "partial",
    destinations: [{
      kind: "server",
      key: "server:A",
      provider: "emby",
      label: "Emby · Home",
      connectionId: "A",
      status: "partial",
      items: [
        { id: "1", status: "review", reason: "missing_item", title: "Alpha", detail: "not found (not_on_server)" },
        { id: "2", status: "review", reason: "missing_item", title: "Beta", detail: "not found (not_on_server)" },
        { id: "3", status: "review", reason: "ambiguous_identity", title: "Gamma", detail: "two matches" },
      ],
    }],
  });
  const summary = initialSyncSummary(readInitialSync());
  // Not-in-library titles are information: counted apart, not as holds.
  assert.equal(summary.held, 1);
  assert.equal(summary.notInLibrary, 2);
  assert.deepEqual(summary.holds.map((row) => [row.reason, row.count]), [["missing_item", 2], ["ambiguous_identity", 1]]);
  assert.equal(summary.items.length, 1);
  assert.equal(summary.items[0].title, "Gamma");
  assert.equal(summary.status, "partial");
});

test("a transfer left with only not-in-library titles reads as complete", () => {
  saveInitialSync({
    id: "info-only",
    status: "partial",
    destinations: [{
      kind: "server", key: "server:A", provider: "emby", label: "Emby · Home", connectionId: "A", status: "partial",
      items: [
        { id: "1", status: "completed" },
        { id: "2", status: "review", reason: "missing_item" },
        { id: "3", status: "review", reason: "server_item_missing" },
      ],
    }],
  });
  const summary = initialSyncSummary(readInitialSync());
  assert.equal(summary.status, "completed");
  assert.equal(summary.held, 0);
  assert.equal(summary.notInLibrary, 2);
  assert.deepEqual(summary.destinations.map((d) => [d.key, d.status, d.pending]), [["server:A", "completed", 0]]);
});

test("the approval covers a manually pasted Silo webhook URL without exposing it", async () => {
  const { getOrCreateAuthDevice, saveMediaConnection } = await import("../server/src/utils/mediaConnectionRepo.js");
  const { saveManualSiloWriteback } = await import("../server/src/utils/siloWriteback.js");
  const silo = saveMediaConnection({ provider: "silo", baseUrl: "http://silo.test", serverId: "srv", serverName: "Den", authDeviceId: getOrCreateAuthDevice("silo").id, accountId: "acc", remoteUserId: "p", remoteUsername: "Anna", authKind: "silo_api_key", credential: "fake", isPrimary: true });
  const review = (token) => {
    saveManualSiloWriteback({ connectionId: silo.id, baseUrl: "http://silo.test" }, { webhookUrl: `http://silo.test/api/v2/webhook-sync/webhooks/${token}`, externalUserId: "u" });
    return migrationReviewModule.reviewServer({}, { provider: "silo", connectionId: silo.id, baseUrl: "http://silo.test", profileId: "p", writebackConfigured: true, writebackExternalUserId: "u" });
  };
  const first = review("one");
  assert.equal(review("one").revision, first.revision);
  assert.notEqual(review("two").revision, first.revision);
  assert.doesNotMatch(JSON.stringify(first), /webhooks/);
});
