// Setup counts the Manual Watch reviews each server's import left, so its row can say Needs review and offer them.
import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-setup-review-count-");
const { enqueueManualWatchReview, listPendingManualWatchReviews } = await import("../server/src/utils/manualWatchReview.js");
const { pendingManualWatchReviewsByConnection } = await import("../server/src/routes/onboarding.js");
const { filterSetupManualWatchReviews } = await import("../public/modules/setup-manual-watch-review.js");

test("a waiting review is counted for the server it came from", () => {
  const queued = enqueueManualWatchReview(
    { title: "Odd Date", type: "movie", source: "emby", ids: { tmdb: "880011" }, itemId: "e-1", sourceConnectionId: "conn-emby" },
    { allowWhenUnwatched: true, sourceFingerprint: "date_review:emby:Odd Date" },
  );
  assert.ok(queued);
  assert.deepEqual(
    pendingManualWatchReviewsByConnection([{ provider: "emby", connectionId: "conn-emby" }, { provider: "jellyfin", connectionId: "conn-jf" }]),
    { "conn-emby": 1, "conn-jf": 0 },
  );
});

test("the setup review window lists the reviews the server sends for that server only", () => {
  const sent = JSON.parse(JSON.stringify(listPendingManualWatchReviews()));
  assert.deepEqual(filterSetupManualWatchReviews(sent, { connectionId: "conn-emby", provider: "emby" }).map((review) => review.title), ["Odd Date"]);
  assert.deepEqual(filterSetupManualWatchReviews(sent, { connectionId: "conn-jf", provider: "jellyfin" }), []);
});
