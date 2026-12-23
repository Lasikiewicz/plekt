// Which repeat watches may be removed: false "watched" flags only, never a
// possible rewatch. Runs the real scan and cleanup against a temporary library.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { classifyRepeatWatch } from "../server/src/utils/repeatWatchPolicy.js";

makeTempDataDir("plekt-repeat-watch-");
const repo = await import("../server/src/utils/dataRepo.js");
const { bumpDataVersion, db } = await import("../server/src/db.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleDuplicateWatchCleanup, handleDuplicateWatchScan } = await import("../server/src/routes/repeatWatches.js");

const FLAG = { source: "plex", ingest_path: "plex_notification", event: "notification.viewstate", played_flag: true };
const OLD_FLAG = { source: "plex", ingest_path: "plex_notification", event: "notification.viewstate", note: "Plex reported a watched library flag without a recent threshold-reaching playback session; the release date was used instead of the manual mark time." };
const none = { rewatchIds: new Set(), editedIds: new Set(), keptIds: new Set() };
const row = (provenance, extra = {}) => ({ id: "r", source: "plex", watch_provenance: provenance, ...extra });

test("only a watched flag with no playback is removable", () => {
  assert.equal(classifyRepeatWatch([row(FLAG)], none), "removable");
  assert.equal(classifyRepeatWatch([row(JSON.stringify(OLD_FLAG))], none), "removable", "rows from before the marker");
  assert.equal(classifyRepeatWatch([row({ ingest_path: "historical_import" }, { source: "trakt_import" })], none), "review");
  assert.equal(classifyRepeatWatch([row(null)], none), "review", "no evidence is not evidence of a mistake");
});

test("rewatches, watches added or approved by hand and real plays are protected", () => {
  assert.equal(classifyRepeatWatch([row(FLAG)], { ...none, rewatchIds: new Set(["r"]) }), "protected");
  assert.equal(classifyRepeatWatch([row(FLAG, { source: "manual" })], none), "protected");
  assert.equal(classifyRepeatWatch([row({ ...FLAG, ingest_path: "manual_watch_review" })], none), "protected");
  assert.equal(classifyRepeatWatch([row({ ingest_path: "live_session", event: "playback.complete" })], none), "protected");
  assert.equal(classifyRepeatWatch([row({ ingest_path: "plex_webhook", event: "media.scrobble" })], none), "protected");
  assert.equal(classifyRepeatWatch([row({ ingest_path: "jellyfin_webhook", event: "PlaybackStop" })], none), "protected");
  assert.equal(classifyRepeatWatch([row(FLAG)], { ...none, editedIds: new Set(["r"]) }), "review", "a date the user changed is theirs to judge");
});

test("an echo hidden behind the visible watch counts too", () => {
  assert.equal(classifyRepeatWatch([row(FLAG), row({ ingest_path: "live_session" }, { id: "echo" })], none), "protected");
  assert.equal(classifyRepeatWatch([row(FLAG), row(null, { id: "echo" })], none), "review");
  assert.equal(classifyRepeatWatch([row(FLAG), row(FLAG, { id: "echo" })], none), "removable");
});

async function call(handler, { query = {}, body } = {}) {
  const headers = { "x-api-key": AUTH.apiKey, "content-type": "application/json" };
  let result;
  const res = { status() { return res; }, set() { return res; }, setHeader() { return res; }, send(text) { result = typeof text === "string" ? JSON.parse(text) : text; }, json(value) { result = value; }, end() {} };
  await handler({ method: body ? "POST" : "GET", headers, get: (name) => headers[name.toLowerCase()] || "", query, ...(body ? { body: Buffer.from(JSON.stringify(body)) } : {}) }, res);
  return result;
}
const scan = () => call(handleDuplicateWatchScan, { query: { mediaType: "movie" } });
const cleanup = (ids) => call(handleDuplicateWatchCleanup, { body: { mediaType: "movie", ...(ids ? { ids } : {}) } });
const exists = (id) => Boolean(db.prepare("SELECT 1 FROM watch_history WHERE id = ?").get(id));

async function film(title, tmdb, watchedAt, provenance, source = "plex") {
  const { id } = await repo.insertWatchRecord({ title, media_type: "movie", tmdb_id: tmdb, watched_at: watchedAt, source, watch_provenance: provenance });
  return id;
}

test("a kept watch is protected in every cleanup", () => {
  assert.equal(classifyRepeatWatch([row(null), row(FLAG, { id: "echo" })], { ...none, keptIds: new Set(["echo"]) }), "protected");
});

test("the server deletes only false repeats, whatever it is asked to delete", async () => {
  const play = { source: "plex", ingest_path: "live_session", event: "playback.complete" };
  const imported = { source: "trakt_import", ingest_path: "historical_import" };
  const ids = {
    oldestFlag: await film("Flag First", "801", "2020-01-01T00:00:00.000Z", FLAG),
    laterPlay: await film("Flag First", "801", "2024-01-01T20:00:00.000Z", play),
    kept: await film("False Repeat", "802", "2024-01-01T20:00:00.000Z", play),
    falseRepeat: await film("False Repeat", "802", "2024-02-01T00:00:00.000Z", FLAG),
    falseEcho: await film("False Repeat", "802", "2024-02-01T00:03:00.000Z", FLAG, "emby"),
    otherKept: await film("Other False Repeat", "803", "2024-01-01T20:00:00.000Z", play),
    otherFalse: await film("Other False Repeat", "803", "2024-03-01T00:00:00.000Z", OLD_FLAG),
    importedFirst: await film("Imported Twice", "804", "2023-01-01T20:00:00.000Z", imported, "trakt_import"),
    importedAgain: await film("Imported Twice", "804", "2024-01-01T20:00:00.000Z", imported, "trakt_import"),
  };
  bumpDataVersion();

  const found = await scan();
  assert.deepEqual(new Set(found.removableIds), new Set([ids.falseRepeat, ids.otherFalse]));
  assert.deepEqual(found.reviewRows.map((entry) => entry.id), [ids.importedAgain]);
  assert.equal(found.reviewRows[0].oldestWatchedAt, "2023-01-01T20:00:00.000Z");
  assert.equal(found.protected, 1);

  assert.equal((await cleanup([ids.laterPlay, ids.importedAgain, ids.oldestFlag])).removed, 0);
  assert.equal((await cleanup([ids.falseRepeat])).removed, 1, "ids narrow the cleanup");
  assert.equal(exists(ids.falseEcho), false, "its hidden echo goes too, so it cannot come back");
  assert.ok(exists(ids.otherFalse));

  assert.equal((await cleanup()).removed, 1);
  for (const name of ["oldestFlag", "laterPlay", "kept", "otherKept", "importedFirst", "importedAgain"]) assert.ok(exists(ids[name]), name);
  assert.equal((await scan()).removable, 0);
});
