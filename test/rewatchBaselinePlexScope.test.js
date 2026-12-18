// Show rewatch (plan/active/show-rewatch, Step 4): the Plex baseline reader
// uses the same monitored-library scope as the write, so a copy of the show in
// an unmonitored section reads as "not on this server".
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-rewatch-baseline-plex-");
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { plexSectionMonitored } = await import("../server/src/utils/plexClient.js");
const { REWATCH_BASELINE_READERS } = await import("../server/src/utils/rewatchBaseline.js");

const CONFIG = { baseUrl: "http://plex.test:32400", token: "t", libraryMonitoringEnforced: true, monitoredLibraryIds: ["2", "1"] };
const RUN = { show_title: "Brothers", show_tvdb_id: "250203", show_tmdb_id: "448114", show_imdb_id: "tt6773088" };

function mockPlex(sectionId) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input?.url || input));
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/library/all") return json({ MediaContainer: { Metadata: [{ ratingKey: "8727", type: "show", librarySectionID: sectionId }] } });
    if (url.pathname.endsWith("/allLeaves")) {
      return json({ MediaContainer: { librarySectionID: sectionId, Metadata: [{ ratingKey: "8728", parentIndex: 1, index: 1, viewCount: 1 }] } });
    }
    return json({ MediaContainer: {} });
  };
  return () => { globalThis.fetch = original; };
}

test("plexSectionMonitored honours enforced monitored libraries", () => {
  assert.equal(plexSectionMonitored(CONFIG, "2"), true);
  assert.equal(plexSectionMonitored(CONFIG, 1), true);
  assert.equal(plexSectionMonitored(CONFIG, "4"), false);
  assert.equal(plexSectionMonitored(CONFIG, undefined), true, "an unknown section is kept");
  assert.equal(plexSectionMonitored({ baseUrl: "x" }, "4"), true, "no enforcement keeps everything");
});

test("a show only in an unmonitored Plex section reads as not found", async () => {
  const restore = mockPlex(4);
  try {
    const read = await REWATCH_BASELINE_READERS.plex(CONFIG, RUN);
    assert.equal(read.found, false);
    assert.equal(read.episodes.size, 0);
  } finally { restore(); }
});

test("a show in a monitored Plex section still reads its episodes", async () => {
  const restore = mockPlex(2);
  try {
    const read = await REWATCH_BASELINE_READERS.plex(CONFIG, { ...RUN, show_title: "Brothers 2" });
    assert.equal(read.found, true);
    assert.equal(read.episodes.get("1:1")?.watched, true);
    assert.equal(read.episodes.get("1:1")?.itemId, "8728");
  } finally { restore(); }
});
