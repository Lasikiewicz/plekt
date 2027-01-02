// A watch that reached every server it was meant for is not "partial" because another one was left out on purpose (bug 216).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-intentional-skip-");

const { db } = await import("../server/src/db.js");
const { mergeTargetTelemetry, parseDispatchTelemetry, serializeDispatchTelemetry } = await import("../server/src/utils/syncHistoryTelemetry.js");
const { statusFromTargetStates } = await import("../server/src/routes/syncRetries.js");
const { summarizeTargetStates, updateSyncHistoryTargetOutcome } = await import("../server/src/utils/syncHistoryTargetUpdate.js");
const { summarizeProgressResults, summarizeResults } = await import("../server/src/utils/syncConnectionRouting.js");
const { appendCanonicalTrackerDispatch } = await import("../server/src/utils/syncOrchestrator.js");
const { appendSyncHistory } = await import("../server/src/utils/syncHistoryRepository.js");
const { saveTrackerConnection } = await import("../server/src/utils/trackerConnectionRepo.js");

test.after(() => db.close());

const sent = { target: "plex", connectionId: "c", status: "success" };
const refused = { target: "plex", connectionId: "b", status: "error", detail: "500" };
const leftOut = { target: "simkl", status: "skipped", decision: "skipped_by_policy", detail: "Simkl is Import only" };
const noMatch = { target: "emby", connectionId: "e", status: "skipped", decision: "unsupported", detail: "No matching item found" };

const CASES = [
  ["success plus an intentional skip", [sent, leftOut], "success"],
  ["success plus a server without the title", [sent, noMatch], "partial"],
  ["success plus both kinds of skip", [sent, leftOut, noMatch], "partial"],
  ["failure plus success", [refused, sent], "partial"],
  ["failure plus success plus an intentional skip", [refused, sent, leftOut], "partial"],
  ["every server failed", [refused, { ...refused, connectionId: "c" }], "error"],
  ["failure plus an intentional skip", [refused, leftOut], "error"],
  ["only an intentional skip", [leftOut], "skipped"],
];

for (const [name, targets, expected] of CASES) {
  test(`${name}: ${expected}`, () => {
    assert.equal(mergeTargetTelemetry({ v: 1 }, { targets }).structured.status, expected, "the watch row");
    assert.equal(statusFromTargetStates(targets), expected, "the retried Sync Activity entry");
    assert.equal(summarizeTargetStates(targets).status, expected, "the queued Simkl result");
  });
}

test("a saved row remembers that the skip was intentional until a later result replaces it", () => {
  const saved = { sync_dispatch_json: serializeDispatchTelemetry({ status: "partial", targets: [refused, leftOut] }).json };
  const retried = mergeTargetTelemetry(saved, { targets: [{ ...refused, status: "success", detail: "" }] });
  assert.equal(retried.structured.status, "success");
  const changed = mergeTargetTelemetry({ sync_dispatch_json: retried.json }, { targets: [{ target: "simkl", status: "skipped", detail: "No match" }] });
  assert.equal(changed.structured.status, "partial", "a newer skip without that decision is not intentional");
  assert.equal(parseDispatchTelemetry({ sync_dispatch_json: changed.json }).targets.find((entry) => entry.target === "simkl").decision, undefined);
});

// The first send: what each server answered, plus the destinations left out before sending.
const onPlex = { provider: "plex", connectionId: "c" };
const onEmby = { provider: "emby", connectionId: "e" };
const held = { provider: "jellyfin", connectionId: "j", decision: "skipped_by_policy", detail: "This title was left out" };
const took = { status: "fulfilled", value: { status: "fulfilled" } };
const answered = (status) => ({ status: "fulfilled", value: { status } });
const broke = { status: "rejected", reason: new Error("500") };
const FIRST_SENDS = [
  ["success plus a server left out", [onPlex], [took], [held], "success"],
  ["success plus a server without the title", [onPlex, onEmby], [took, answered("not_found")], [], "partial"],
  ["success plus both kinds of skip", [onPlex, onEmby], [took, answered("not_found")], [held], "partial"],
  ["success plus a failure plus a server left out", [onPlex, onEmby], [took, broke], [held], "partial"],
  ["a failure plus a server left out", [onEmby], [broke], [held], "error"],
  ["only a server left out", [], [], [held], "skipped"],
];

for (const [name, targets, results, leftOutTargets, expected] of FIRST_SENDS) {
  test(`first send, ${name}: ${expected}`, () => {
    assert.equal(summarizeResults(targets, results, leftOutTargets).status, expected, "watched and unwatched");
    assert.equal(summarizeProgressResults(targets, results, leftOutTargets).status, expected, "resume position");
  });
}

test("first send, a server that answers with an intentional skip is not partial", () => {
  const summary = summarizeResults([onPlex, onEmby], [took, answered("skipped_by_policy")]);
  assert.equal(summary.status, "success");
  assert.match(summary.details, /Synced to Plex.*Emby skipped by/, "the skip is still named");
});

test("first send, a resume position a server skipped for another reason stays partial", () => {
  assert.equal(summarizeProgressResults([onPlex, onEmby], [took, answered("skipped")]).status, "partial");
});

test("first send, adding an Import only tracker keeps the status the servers earned", async () => {
  saveTrackerConnection({ provider: "trakt", clientId: "client", clientSecret: "secret", remoteUserId: "user-1", accessToken: "access", refreshToken: "refresh",
    accessTokenExpiresAt: Date.now() + 86_400_000, baselineComplete: true, syncDirection: "import_only" });
  const media = { type: "movie", mediaType: "movie", title: "Heat", ids: { tmdb: "949" }, isValid: true, watched_at: "2026-12-01T20:00:00.000Z" };
  for (const [targetStates, expected] of [[[sent], "success"], [[sent, noMatch], "partial"], [[sent, refused], "partial"], [[refused], "error"], [[], "skipped"]]) {
    const summary = await appendCanonicalTrackerDispatch({ status: "success", details: "", targetStates }, media, "watched");
    const trakt = summary.targetStates.find((entry) => entry.target === "trakt");
    assert.deepEqual([trakt?.status, trakt?.decision], ["skipped", "skipped_by_policy"]);
    assert.equal(summary.status, expected, JSON.stringify(targetStates));
  }
});

test("a queued Simkl write that ends as an intentional skip settles the Sync Activity entry as success", async () => {
  const stored = () => db.prepare("SELECT status FROM sync_history ORDER BY id DESC LIMIT 1").get().status;
  const media = { type: "movie", title: "Ronin", ids: { tmdb: "8195" } };
  const intent = { provider: "simkl", action: "watched", created_at: Date.now(), media_json: JSON.stringify(media) };
  for (const [decision, expected] of [["skipped_by_policy", "success"], ["cancelled_by_user", "partial"]]) {
    db.prepare("DELETE FROM sync_history").run();
    await appendSyncHistory({ mediaType: "movie", title: media.title, source: "plex", status: "success", details: "", action: "watched",
      targetStates: [sent, { target: "simkl", status: "pending" }], rawPayloadDebug: { ids: media.ids } });
    assert.equal(updateSyncHistoryTargetOutcome(intent, { target: "simkl", status: "skipped", decision, dismissed: true }), true);
    assert.equal(stored(), expected, decision);
  }
});
