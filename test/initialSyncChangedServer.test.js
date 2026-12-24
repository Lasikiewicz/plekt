import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import "./domStubs.js";

makeTempDataDir("plekt-initial-sync-changed-");
const store = await import("../server/src/utils/initialSyncStore.js");
const { reviewServer } = await import("../server/src/utils/migrationReview.js");
const { listEffectiveServerConnections } = await import("../server/src/utils/connectionConfig.js");
const { runInitialDestination, resendInitialDestination, leaveOutInitialDestination } = await import("../server/src/utils/initialOutwardSync.js");
const { withDestinationChanges } = await import("../server/src/utils/initialSyncDestinationReview.js");
const { initialSyncHeldSkipReason, resetInitialSyncHeldGate } = await import("../server/src/utils/initialSyncHeldGate.js");
const { initialSyncPageMarkup, markInitialSyncFixEverywhere } = await import("../public/modules/initial-sync.js");

// Legacy connections need no stored account test, so the review itself has nothing to complain about.
const configWith = (patch = {}, monitor = ["1"]) => ({
  emby: { baseUrl: "https://emby.test", apiKey: "fake", userId: "u", serverName: "Home", sync: { preset: "bidirectional" }, ...patch },
  plex: { disabled: true }, jellyfin: { disabled: true },
  libraryMonitoring: { emby: { selectedIds: monitor, selectedLibraries: monitor.map((id) => ({ id, name: `Library ${id}` })) } },
});
const approved = (config) => {
  const conn = listEffectiveServerConnections(config, { includeDisabled: true }).find((entry) => entry.provider === "emby");
  return reviewServer(config, conn);
};
const missed = { id: "m1", title: "Heat", type: "movie", status: "review", reason: "interrupted_send", detail: "Not sent yet." };
const save = (destination, patch = {}) => store.saveInitialSync({ id: "job", status: "partial", startedAt: 1, completedAt: 2, error: "x",
  destinations: [{ ...destination, status: "partial", error: "", items: [missed] }], ...patch });
const shown = (config, options) => { const job = store.readInitialSync(); return withDestinationChanges(store.initialSyncSummary(job), job, config, options); };
const agree = (expected) => {
  assert.equal(store.readInitialSyncHeader().status, expected);
  assert.equal(store.initialSyncSummary().status, expected);
};
let before;
let key;
beforeEach(() => { before = configWith(); const target = approved(before); assert.equal(target.reason, ""); key = target.key; save(target); });
const runner = (config, sent) => (id, destination) => runInitialDestination(id, destination, {
  configRead: async () => config, backup: async () => ({ name: "x" }), verifyBackup() {}, loopStore: () => null,
  serverPush: async ({ current, setItems }) => { await current(); sent.push(destination.connectionId); setItems([], { already: 1, planned: 0 }); },
});

test("an unchanged server is rechecked as before and shows no change", async () => {
  assert.equal(shown(before).destinations[0].change, undefined);
  const sent = [];
  await resendInitialDestination(key, { config: before, run: runner(before, sent) }).done;
  assert.equal(sent.length, 1);
  agree("completed");
});

test("a server whose address changed is shown as it is now, and confirming it lets scheduled sync resume", async () => {
  const now = configWith({ baseUrl: "https://new.test" }, ["1", "2"]);
  const entry = shown(now).destinations[0];
  assert.equal(entry.change.state, "changed");
  assert.deepEqual(entry.change.libraries, ["Library 1", "Library 2"]);
  assert.throws(() => resendInitialDestination(key, { config: now }), /confirm it again or leave it out/);
  assert.throws(() => resendInitialDestination(key, { config: now, confirm: "an older revision" }), /changed again/);
  agree("partial");
  assert.equal(store.initialSyncHoldsScheduledSync(), true);
  const sent = [];
  await resendInitialDestination(key, { config: now, confirm: entry.change.revision, run: runner(now, sent) }).done;
  assert.equal(sent.length, 1);
  agree("completed");
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
  save(store.readInitialSyncHeader().destinations[0]);
  assert.equal(shown(now).destinations[0].change, undefined, "the confirmed server is the approved one from now on");
});

test("a role that no longer receives watches cannot be confirmed, only left out", async () => {
  const now = configWith({ sync: { preset: "source_only" } });
  const entry = shown(now).destinations[0];
  assert.equal(entry.change.state, "blocked");
  assert.match(entry.change.reason, /does not receive/);
  assert.throws(() => resendInitialDestination(key, { config: now, confirm: entry.change.revision }), /cannot receive/);
  leaveOutInitialDestination(key, { config: now });
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
  const after = shown(now);
  assert.equal(after.destinations[0].status, "skipped");
  assert.equal(after.destinations[0].leftOut, true);
  assert.equal(after.held + after.interrupted + after.remaining, 0);
  assert.equal(store.recoverInitialSync().status, store.readInitialSyncHeader().status, "a restart keeps it released");
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
});

test("a removed server can be left out, and an unchanged or sending one cannot", () => {
  const removed = { emby: { disabled: true }, plex: { disabled: true }, jellyfin: { disabled: true } };
  const gone = { ...removed, emby: {} };
  assert.equal(shown(gone).destinations[0].change.state, "removed");
  assert.throws(() => leaveOutInitialDestination(key, { config: before }), /has not changed/);
  store.patchInitialSync("job", { status: "running" });
  assert.throws(() => leaveOutInitialDestination(key, { config: gone }), /still running/);
  store.patchInitialSync("job", { status: "interrupted" });
  leaveOutInitialDestination(key, { config: gone });
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
});

test("leaving one server out keeps the hold another destination still needs", () => {
  const target = approved(before);
  save(target, { destinations: [{ ...target, status: "partial", items: [missed] }, { key: "server:b", connectionId: "b", kind: "server", provider: "plex", label: "Plex", status: "partial", items: [{ ...missed, id: "m2" }] }] });
  leaveOutInitialDestination(key, { config: { emby: {}, plex: {}, jellyfin: {} } });
  agree("partial");
  assert.equal(store.initialSyncHoldsScheduledSync(), true);
});

test("a tracker linked to another account can be confirmed; a removed one can be left out and keeps its held titles out", async () => {
  const tracker = { provider: "trakt", kind: "tracker", label: "Trakt", connectionId: "old", accountId: "a", status: "partial" };
  const held = { id: "t1", title: "Heat", type: "movie", status: "review", reason: "no_verified_id", detail: "held" };
  const saveTracker = () => store.saveInitialSync({ id: "job", status: "partial", startedAt: 1, destinations: [{ ...tracker, items: [held] }] });
  saveTracker();
  const relinked = { connectionRead: () => ({ id: "new", remoteUserId: "a", remoteUsername: "me", status: "connected" }) };
  const change = shown({}, relinked).destinations[0].change;
  assert.equal(change.state, "changed");
  assert.throws(() => leaveOutInitialDestination("trakt", { config: {}, ...relinked }), /Confirm it again/);
  let ran;
  await resendInitialDestination("trakt", { config: {}, ...relinked, confirm: change.revision, run: async (id, destination) => { ran = destination; } }).done;
  assert.equal(ran.connectionId, "new");

  saveTracker();
  const gone = { connectionRead: () => null };
  assert.equal(shown({}, gone).destinations[0].change.state, "removed");
  leaveOutInitialDestination("trakt", { config: {}, ...gone });
  resetInitialSyncHeldGate();
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
  assert.match(initialSyncHeldSkipReason({ type: "movie", title: "Heat" }), /Held on the Initial sync page/);
  assert.equal(initialSyncHeldSkipReason({ type: "movie", title: "Ronin" }), "");
});

test("the page shows the server as it is now, with both choices and no link away", () => {
  const now = configWith({ baseUrl: "https://new.test" });
  const summary = shown(now);
  const html = initialSyncPageMarkup(summary, "");
  assert.match(html, /This server changed after the first sync started/);
  assert.match(html, /<dt>Libraries<\/dt><dd>Library 1<\/dd>/);
  assert.match(html, new RegExp(`data-initial-sync-confirm="${key}" data-revision="${summary.destinations[0].change.revision}"`));
  assert.match(html, new RegExp(`data-initial-sync-leave-out="${key}"`));
  assert.doesNotMatch(html, /data-initial-sync-resend|<a /);
  const blocked = initialSyncPageMarkup(shown(configWith({ sync: { preset: "source_only" } })), "");
  assert.doesNotMatch(blocked, /data-initial-sync-confirm/);
  assert.match(blocked, /does not receive watches[\s\S]*Leave it out/);
});

test("two servers with the same name and account keep their own held titles", () => {
  const twin = (id, titles) => ({ key: `server:${id}`, connectionId: id, provider: "emby", kind: "server", label: "Emby · Home · me", status: "partial",
    items: titles.map((title) => ({ id: `${id}-${title}`, title, type: "movie", status: "review", reason: "ambiguous_identity", detail: "held" })) });
  const many = Array.from({ length: 40 }, (_, index) => `Film ${index}`);
  store.saveInitialSync({ id: "job", status: "partial", startedAt: 1, destinations: [twin("a", many), twin("b", ["Heat"])] });
  const summary = store.initialSyncSummary();
  assert.deepEqual(summary.holds.map((hold) => [hold.destinationKey, hold.count]), [["server:a", 40], ["server:b", 1]]);
  assert.ok(summary.items.some((item) => item.title === "Heat"), "one server's long list does not crowd out the other's");
  const cards = initialSyncPageMarkup(summary, "").split('data-initial-sync-destination="').slice(1);
  assert.match(cards[0], />40 held/);
  assert.doesNotMatch(cards[0], /Heat/);
  assert.match(cards[1], />1 held/);
  assert.match(cards[1], /Heat/);
  assert.doesNotMatch(cards[1], /Film 1/);
  assert.deepEqual(markInitialSyncFixEverywhere({ title: "Heat", type: "movie" }, "match", "", summary), ["server:b"]);
});
