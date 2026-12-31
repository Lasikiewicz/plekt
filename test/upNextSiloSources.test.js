import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir, setTestEnv } from "./helpers.js";

setTestEnv({
  PLEKT_CREDENTIAL_KEY: "68".repeat(32),
  ADMIN_PASSWORD: "admin-test-password-123",
});
makeTempDataDir("plekt-up-next-silo-sources-");

const { addSiloSources } = await import("../server/src/utils/upNextSiloSources.js");

const movie = {
  queue_kind: "resume", media_type: "movie", media_key: "movie:none:none:imdb:tt32141377",
  imdb_id: "tt32141377", tmdb_id: "1272837", sources: ["emby", "plex"],
};
const episode = {
  queue_kind: "resume", media_type: "episode", season: 1, episode: 2, media_key: "episode:1:2:imdb:tt9999",
  show_tmdb_id: "42", sources: ["plex"],
};

// Item 177: the Silo button left the card once Plex or Emby wrote the position.
test("a part-watched card names Silo while Silo holds its position", () => {
  const [result] = addSiloSources([movie], new Set(["movie:none:none:imdb:tt32141377"]));
  assert.deepEqual(result.sources, ["emby", "plex", "silo"]);
});

test("Silo is matched by any id the card carries, for the same episode only", () => {
  assert.deepEqual(addSiloSources([movie], new Set(["movie:none:none:tmdb:1272837"]))[0].sources, ["emby", "plex", "silo"]);
  assert.deepEqual(addSiloSources([episode], new Set(["episode:1:2:tmdb:42"]))[0].sources, ["plex", "silo"]);
  assert.deepEqual(addSiloSources([episode], new Set(["episode:1:3:tmdb:42"]))[0].sources, ["plex"]);
});

test("next up cards and titles Silo does not hold are unchanged", () => {
  const nextUp = { ...movie, queue_kind: "next_up" };
  assert.equal(addSiloSources([nextUp], new Set([movie.media_key]))[0], nextUp);
  assert.equal(addSiloSources([movie], new Set(["movie:none:none:imdb:tt0000001"]))[0], movie);
});
