import test from "node:test";
import assert from "node:assert/strict";
import { fetchEmbyWatchedItems, fetchEmbyLibraryItems } from "../server/src/utils/embyClient.js";

const config = { baseUrl: "https://emby.example.test", apiKey: "fixture", userId: "fixture" };
const options = { strict: true, libraryIds: ["movies"] };

for (const scan of [fetchEmbyWatchedItems, fetchEmbyLibraryItems]) {
  test(`${scan.name} retains every ID after a late timeout on a large library`, async t => {
    const ids = Array.from({ length: 25000 }, (_, i) => String(i));
    const requests = [];
    t.mock.method(globalThis, "fetch", async input => {
      const params = new URL(input).searchParams;
      const start = Number(params.get("StartIndex"));
      const limit = Number(params.get("Limit"));
      requests.push([start, limit]);
      if (start === 24000 && limit === 500) return new Response(null, { status: 504 });
      return Response.json({ StartIndex: start, TotalRecordCount: ids.length,
        Items: ids.slice(start, start + limit).map(Id => ({ Id })) });
    });
    const rows = await scan(config, options);
    assert.deepEqual(rows.map(row => row.Id), ids);
    assert.deepEqual(requests.slice(48), [[24000, 500], ...Array.from({ length: 10 }, (_, i) => [24000 + i * 100, 100])]);
  });

  test(`${scan.name} refuses a truncated snapshot after replay and a smaller-page retry`, async t => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async input => {
      const params = new URL(input).searchParams;
      requests.push([params.get("StartIndex"), params.get("Limit")]);
      if (requests.length === 1) return new Response(null, { status: 504 });
      return Response.json({ StartIndex: 1, TotalRecordCount: 2, Items: [] });
    });
    const resumePage = ({ cursorIn }) => cursorIn === 0
      ? { StartIndex: 0, TotalRecordCount: 2, Items: [{ Id: "first" }] } : null;
    await assert.rejects(scan(config, { ...options, resumePage }), /completeness could not be verified/);
    assert.deepEqual(requests, [["1", "500"], ["1", "100"]]);
  });
}
