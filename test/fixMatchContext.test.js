import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-fix-match-context-");

const { buildFixMatchContext } = await import("../server/src/utils/fixMatchContext.js");
const { resetOutboundGovernor } = await import("../server/src/utils/outboundGovernor.js");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("buildFixMatchContext enriches a Tautulli-imported watch with Plex library, year, resolution, and file path", async () => {
  resetOutboundGovernor();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/library/metadata/424242") {
      return json({
        MediaContainer: {
          Metadata: [{
            ratingKey: "424242",
            type: "movie",
            title: "Moana",
            year: 2016,
            librarySectionTitle: "Movies (4K)",
            Media: [{
              videoResolution: "4k",
              Part: [{ file: "/media/movies-4k/Moana (2016)/Moana.2016.2160p.mkv" }],
            }],
          }],
        },
      });
    }
    return json({ MediaContainer: { Metadata: [] } }, 404);
  };

  try {
    const record = {
      id: "rec-moana-1",
      title: "Moana",
      media_type: "movie",
      source: "tautulli_import",
      watched_at: "2025-03-05T02:14:40.000Z",
      watch_provenance: {
        source: "tautulli_import",
        plex_rating_key: "424242",
        user: "NW-Media",
      },
    };
    const config = {
      plex: {
        baseUrl: "http://127.0.0.1:32400",
        token: "token",
        name: "Main Plex",
      },
    };
    const ctx = await buildFixMatchContext(record, config);
    assert.equal(ctx.title, "Moana");
    assert.equal(ctx.year, "2016");
    assert.equal(ctx.library, "Movies (4K)");
    assert.equal(ctx.resolution, "4K");
    assert.equal(ctx.filePath, "/media/movies-4k/Moana (2016)/Moana.2016.2160p.mkv");
    assert.equal(ctx.source, "tautulli_import");
    assert.equal(ctx.watchedAt, "2025-03-05T02:14:40.000Z");
    assert.equal(ctx.itemId, "424242");
  } finally {
    globalThis.fetch = originalFetch;
    resetOutboundGovernor();
  }
});

test("buildFixMatchContext falls back cleanly to local watch record fields when Plex is unavailable", async () => {
  resetOutboundGovernor();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("ECONNREFUSED");
  };

  try {
    const record = {
      id: "rec-moana-2",
      title: "Moana",
      media_type: "movie",
      source: "tautulli_import",
      watched_at: "2024-11-10T18:00:00.000Z",
      watch_provenance: { plex_rating_key: "999999" },
    };
    const config = {
      plex: { baseUrl: "http://127.0.0.1:32400", token: "token" },
    };
    const ctx = await buildFixMatchContext(record, config);
    assert.equal(ctx.title, "Moana");
    assert.equal(ctx.year, "");
    assert.equal(ctx.library, "");
    assert.equal(ctx.filePath, "");
    assert.equal(ctx.source, "tautulli_import");
    assert.equal(ctx.watchedAt, "2024-11-10T18:00:00.000Z");
    assert.equal(ctx.itemId, "999999");
  } finally {
    globalThis.fetch = originalFetch;
    resetOutboundGovernor();
  }
});
