import test from "node:test";
import assert from "node:assert/strict";
import { unmonitoredLibraryIds, unmonitoredLibraryDetail } from "../server/src/utils/unmonitoredLibraryDetail.js";

test("names unmonitored libraries only when every denial is an unselected library", () => {
  assert.deepEqual(unmonitoredLibraryIds([{ status: "unselected", libraryId: "7" }, { status: "unselected", libraryId: "7" }]), ["7"]);
  assert.deepEqual(unmonitoredLibraryIds([{ status: "unselected", libraryId: "7" }, { status: "unresolved" }]), []);
  assert.deepEqual(unmonitoredLibraryIds([{ status: "unselected" }]), []);
  assert.deepEqual(unmonitoredLibraryIds([]), []);
});

test("keeps the not-found opening that review and suppression checks accept", () => {
  const episode = unmonitoredLibraryDetail("Plex", { type: "episode" }, ["7"]);
  assert.equal(episode, "No matching episode was found in monitored libraries; it is only in Plex library 7, which is not monitored");
  assert.match(episode.toLowerCase(), /no matching episode was found/);
  assert.equal(unmonitoredLibraryDetail("Emby", { type: "movie" }, ["a", "b"]), "No matching item found in monitored libraries; it is only in Emby libraries a, b, which are not monitored");
  assert.equal(unmonitoredLibraryDetail("Plex", { type: "episode" }, []), "");
});
