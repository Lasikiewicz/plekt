import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-group1-");

const { parseJellyfinWebhook, parseEmbyWebhook, parsePlektVrWebhook } = await import("../server/src/utils/parsers.js");
const { resumeProgressEventTimestamp, resumeWebhookPhaseForPlaystate } = await import("../server/src/utils/resumeAuthority.js");
const { applyTuningConfig, resetTuningForTests } = await import("../server/src/utils/tuning.js");

test("Jellyfin bookkeeping cannot unwatch at either position", () => {
  for (const SaveReason of ["UpdateUserRating", "Import", "PlaybackStart", "PlaybackProgress"]) {
    for (const PlaybackPositionTicks of [0, 700000000]) {
      const media = parseJellyfinWebhook({ NotificationType: "UserDataSaved", SaveReason, Item: { Type: "Movie", Name: "Film", UserData: { Played: false, PlaybackPositionTicks } } });
      assert.notEqual(resumeWebhookPhaseForPlaystate(media, { state: "watched" }), "unplayed", `${SaveReason}@${PlaybackPositionTicks}`);
    }
  }
});

test("positive flag unwatch respects countable progress floor", () => {
  const media = { source: "jellyfin", phase: "ended", playedFlagOnly: true, offsetMs: 1000, durationMs: 100000 };
  assert.equal(resumeWebhookPhaseForPlaystate(media, { state: "watched" }), "ended");
});

test("flat provider ids and series ids are parsed with nested precedence", () => {
  const item = parseJellyfinWebhook({ NotificationType: "PlaybackStop", ItemType: "Episode", Name: "Episode", SeriesName: "Show", Provider_tmdb: "10", SeriesProvider_tvdb: "20", ProviderIds: { Tmdb: "30" } });
  assert.equal(item.ids.tmdb, "30");
  assert.equal(item.ids.tvdb, "20");
});

test("episode range is parsed from Emby and Jellyfin", () => {
  assert.equal(parseEmbyWebhook({ Event: "playback.stop", Item: { Type: "Episode", Name: "Ep", IndexNumber: 1, IndexNumberEnd: 3 } }).episodeEnd, 3);
  assert.equal(parseJellyfinWebhook({ NotificationType: "PlaybackStop", ItemType: "Episode", Name: "Ep", EpisodeNumber: 1, EpisodeNumberEnd: 3 }).episodeEnd, 3);
});

test("PlektVR stop uses receipt authority", () => {
  assert.equal(resumeProgressEventTimestamp({ source: "plektvr", event: "stop" }, 5000), 5000);
});

test("PlektVR uses configured precise threshold", () => {
  applyTuningConfig({ watchedThresholdPercent: 80 });
  try {
    assert.equal(parsePlektVrWebhook({ type: "movie", title: "Film", positionMs: 79999, durationMs: 100000 }).phase, "ended");
    assert.equal(parsePlektVrWebhook({ type: "movie", title: "Film", positionMs: 80000, durationMs: 100000 }).phase, "completed");
  } finally {
    resetTuningForTests();
  }
});
