import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { filterSetupManualWatchReviews } = await import("../public/modules/setup-manual-watch-review.js");

test("setup Manual Watch modal filters pending reviews to the selected connection", () => {
  const reviews = [
    { id: "1", connection_id: "emby-1", source: "emby", title: "A" },
    { id: "2", connection_id: "plex-1", source: "plex", title: "B" },
    { id: "3", connection_id: "emby-1", source: "emby", title: "C" },
  ];
  assert.deepEqual(
    filterSetupManualWatchReviews(reviews, { connectionId: "emby-1", provider: "emby" }).map((item) => item.id),
    ["1", "3"],
  );
  assert.deepEqual(
    filterSetupManualWatchReviews(reviews, { connectionId: "", provider: "plex" }).map((item) => item.id),
    ["2"],
  );
});
