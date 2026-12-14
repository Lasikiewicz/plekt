import test from "node:test";
import assert from "node:assert/strict";
import { fetchEmbyWatchedItems, fetchEmbyLibraryItems } from "../server/src/utils/embyClient.js";
import { fetchJellyfinWatchedItems, fetchJellyfinLibraryItems } from "../server/src/utils/jellyfinClient.js";
import { fetchPlexWatchedItems, fetchPlexLibraryItems } from "../server/src/utils/plexClient.js";

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const plexConfig = { baseUrl: "https://plex-recon.example.test", token: "t" };
const embyConfig = { baseUrl: "https://emby-recon.example.test", apiKey: "k", userId: "u" };
const jellyfinConfig = { baseUrl: "https://jf-recon.example.test", apiKey: "k", userId: "u" };

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => handler(new URL(String(input)));
  try { await run(); } finally { globalThis.fetch = original; }
}
const plexFetch = (container) => (url) => url.pathname === "/library/sections"
  ? json({ MediaContainer: { Directory: [{ key: "1", type: "movie" }] } }) : json({ MediaContainer: container });

for (const [label, watched, library, config] of [
  ["Emby", fetchEmbyWatchedItems, fetchEmbyLibraryItems, embyConfig],
  ["Jellyfin", fetchJellyfinWatchedItems, fetchJellyfinLibraryItems, jellyfinConfig],
]) {
  for (const [feed, fn] of [["watched", watched], ["unplayed", library]]) {
    test(`${label} strict ${feed} scan fails closed on missing total, repeated and truncated pages`, async () => {
      const strict = { strict: true, libraryIds: ["lib"] };
      await withFetch(() => json({ Items: [{ Id: "1" }] }), async () => {
        await assert.rejects(fn(config, strict), /completeness|paging/);
      });
      await withFetch(() => json({ Items: [{ Id: "1" }], TotalRecordCount: 5 }), async () => {
        await assert.rejects(fn(config, strict), /completeness|paging/);
      });
      // Truncated: the server claims 3 rows but ends after 2.
      await withFetch((url) => json({ Items: Number(url.searchParams.get("StartIndex")) === 0 ? [{ Id: "1" }, { Id: "2" }] : [], TotalRecordCount: 3 }), async () => {
        await assert.rejects(fn(config, strict), /completeness/);
      });
    });

    test(`${label} strict ${feed} scan accepts a complete empty library and reports page checkpoints`, async () => {
      const pages = [];
      await withFetch((url) => {
        const start = Number(url.searchParams.get("StartIndex") || 0);
        return json({ Items: start === 0 ? [{ Id: "a" }, { Id: "b" }] : [{ Id: "c" }], TotalRecordCount: 3, StartIndex: start });
      }, async () => {
        const items = await fn(config, { strict: true, libraryIds: ["lib"], onPage: (page) => pages.push(page) });
        assert.equal(items.length, 3);
      });
      assert.deepEqual(pages.map((p) => [p.libraryId, p.cursorIn, p.cursorOut]), [["lib", 0, 2], ["lib", 2, 3]]);
      await withFetch(() => json({ Items: [], TotalRecordCount: 0 }), async () => {
        assert.deepEqual(await fn(config, { strict: true, libraryIds: ["lib"] }), []);
      });
    });
  }
}

test("Plex strict scans fail closed on an empty container and expose page checkpoints", async () => {
  await withFetch(plexFetch({}), async () => {
    await assert.rejects(fetchPlexLibraryItems(plexConfig, { libraryIds: ["1"], strict: true }), /completeness/);
  });
  // Truncated: totalSize says 3 but only 1 item is ever returned.
  await withFetch(plexFetch({ totalSize: 3, Metadata: [{ ratingKey: "1", viewCount: 1 }] }), async () => {
    await assert.rejects(fetchPlexWatchedItems(plexConfig, { libraryIds: ["1"], strict: true }), /invalid item state|incomplete|advance/);
  });
  const pages = [];
  await withFetch(plexFetch({ totalSize: 1, Metadata: [{ ratingKey: "1", viewCount: 1 }] }), async () => {
    await fetchPlexWatchedItems(plexConfig, { libraryIds: ["1"], strict: true, onPage: (p) => pages.push(p) });
    await fetchPlexLibraryItems(plexConfig, { libraryIds: ["1"], strict: true, onPage: (p) => pages.push(p) });
  });
  assert.deepEqual(pages.map((p) => [p.libraryId, p.cursorIn, p.cursorOut]), [["1", 0, 1], ["1", 0, 1]]);
  await withFetch(plexFetch({ totalSize: 0, Metadata: [] }), async () => {
    assert.deepEqual(await fetchPlexLibraryItems(plexConfig, { libraryIds: ["1"], strict: true }), []);
  });
});
