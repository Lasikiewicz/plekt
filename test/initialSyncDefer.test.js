import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

makeTempDataDir("plekt-initial-defer-");
setTestEnv({
  WATCHED_PLAYED_SYNC_ENABLED: "true",
  PLEKT_DISABLE_METADATA_PREFETCH: "1",
});

const { AUTH } = await import("../server/src/appConfig.js");
const store = await import("../server/src/utils/initialSyncStore.js");
const { handleInitialSyncDefer } = await import("../server/src/routes/initialSync.js");
const { initialSyncHeldSkipReason, resetInitialSyncHeldGate } = await import("../server/src/utils/initialSyncHeldGate.js");
const { trackerBacklogSkipReason } = await import("../server/src/utils/trackers/backlogGate.js");

function call(body) {
  const headers = { "x-api-key": AUTH.apiKey };
  let statusCode = 200;
  let payload = null;
  const req = { method: "POST", body, query: {}, headers, cookies: {}, get(name) { return headers[String(name).toLowerCase()] || ""; } };
  const res = { status(code) { statusCode = code; return this; }, set() { return this; }, send(value) { payload = typeof value === "string" && value ? JSON.parse(value) : value; return this; } };
  return handleInitialSyncDefer(req, res).then(() => ({ status: statusCode, body: payload }));
}

const server = (patch = {}) => ({ provider: "plex", kind: "server", label: "Plex", status: "completed", items: [], ...patch });
const tracker = (items) => ({ provider: "trakt", kind: "tracker", label: "Trakt", status: "partial", items });
const held = (id, title, reason, season = null, episode = null) => ({ id, title, showTitle: "", type: season != null ? "episode" : "movie", season, episode, status: "review", reason, detail: "held" });
const save = (destinations, status = "partial", extra = {}) => store.saveInitialSync({ id: "job", status, startedAt: 1, destinations, ...extra });

test("deferring is refused while a media app is not finished", async () => {
  save([server({ status: "partial", items: [held("s1", "Heat", "no_verified_id")] }), tracker([held("t1", "Heat", "no_verified_id")])]);
  const summary = store.initialSyncSummary();
  assert.equal(summary.deferrable, false);
  const refused = await call({ deferred: true });
  assert.equal(refused.status, 409);
  assert.equal(store.initialSyncHoldsScheduledSync(), true, "scheduled sync stays held");
});

test("once only trackers hold titles it can be deferred, which releases scheduled sync and can be undone", async () => {
  save([server(), tracker([held("t1", "Heat", "no_verified_id"), held("t2", "The Bay", "ambiguous_identity", 1, 1)])]);
  assert.equal(store.initialSyncSummary().deferrable, true);
  assert.equal(store.initialSyncHoldsScheduledSync(), true, "held until the person chooses");
  const done = await call({ deferred: true });
  assert.equal(done.status, 200);
  assert.equal(done.body.deferred, true);
  assert.equal(done.body.deferrable, false);
  assert.equal(done.body.status, "partial", "the list stays on the page");
  assert.equal(store.initialSyncHoldsScheduledSync(), false, "scheduled sync resumes");
  const undone = await call({ deferred: false });
  assert.equal(undone.body.deferred, false);
  assert.equal(store.initialSyncHoldsScheduledSync(), true, "taking it back holds sync again");
});

test("a media app that goes back to work takes the hold back automatically", async () => {
  save([server(), tracker([held("t1", "Heat", "no_verified_id")])]);
  await call({ deferred: true });
  assert.equal(store.initialSyncHoldsScheduledSync(), false);
  save([server({ status: "running" }), tracker([held("t1", "Heat", "no_verified_id")])], "running", { deferredTrackers: true });
  assert.equal(store.initialSyncHoldsScheduledSync(), true);
  save([server(), tracker([held("t1", "Heat", "no_verified_id")])], "running", { deferredTrackers: true });
  assert.equal(store.initialSyncHoldsScheduledSync(), false, "a tracker recheck running does not hold it");
});

test("held titles are kept out of the trackers while deferred, and only those titles", async () => {
  save([server(), tracker([
    held("t1", "Heat", "no_verified_id"),
    held("t2", "The Bay", "ambiguous_identity", 1, 1),
    held("t3", "Ronin", "interrupted_send"),
  ])]);
  resetInitialSyncHeldGate();
  const connection = { provider: "trakt", id: "c1", connectedAt: 0, syncDirection: "two_way" };
  const movie = (title) => ({ type: "movie", title });
  const episode = (show, season, number) => ({ type: "episode", showTitle: show, title: `${show} - S0${season}E0${number}`, season, episode: number });
  assert.equal(initialSyncHeldSkipReason(movie("Heat"), "Trakt"), "", "not deferred yet: nothing is withheld");
  await call({ deferred: true });
  resetInitialSyncHeldGate();
  assert.match(initialSyncHeldSkipReason(movie("Heat"), "Trakt"), /Held on the Initial sync page/);
  assert.match(initialSyncHeldSkipReason(movie("heat!"), "Trakt"), /Held on the Initial sync page/, "punctuation and case do not matter");
  assert.match(initialSyncHeldSkipReason(episode("The Bay", 1, 1), "Trakt"), /Held/);
  assert.equal(initialSyncHeldSkipReason(episode("The Bay", 1, 2), "Trakt"), "", "another episode of the show is not held");
  assert.equal(initialSyncHeldSkipReason(movie("Ronin"), "Trakt"), "", "a retryable interrupted send is not an identity hold");
  assert.equal(initialSyncHeldSkipReason(movie("Alien"), "Trakt"), "");
  assert.match(trackerBacklogSkipReason(connection, movie("Heat"), "Trakt"), /Held on the Initial sync page/);
  assert.equal(trackerBacklogSkipReason(connection, { ...movie("Heat"), syncTargets: ["trakt"] }, "Trakt"), "", "an explicit force sync is not blocked");
  await call({ deferred: false });
  resetInitialSyncHeldGate();
  assert.equal(initialSyncHeldSkipReason(movie("Heat"), "Trakt"), "", "taking the deferral back releases the titles");
});
