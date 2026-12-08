import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-removal-snapshot-");
const { fetchAllSiloProgress, fetchSiloContinueWatchingSection, fetchSiloHomeSectionItems } = await import("../server/src/utils/siloSyncClient.js");
const { reconcileSiloState, scopedNativeHomeIds } = await import("../server/src/utils/siloStateReconciler.js");
const { db } = await import("../server/src/db.js");
const { createUpNextRemovalSnapshotRecorder } = await import("../server/src/utils/upNextRemovalScan.js");

test("Silo snapshot capture requires a complete cursor chain and filters to scoped libraries", async () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  const requests = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const cursor = parsed.searchParams.get("cursor") || "";
    requests.push(cursor);
    if (!cursor) return Response.json({ items: [
      { content_id: "selected-1", profile_id: "profile", library_id: "selected" },
      { content_id: "other-1", profile_id: "profile", library_id: "unselected" },
    ], page: { has_more: true, next_cursor: "opaque-2" } });
    return Response.json({ items: [{ content_id: "selected-2", profile_id: "profile", library_id: "selected" }], page: { has_more: false } });
  };
  const completeRead = await fetchAllSiloProgress({
    baseUrl: "http://silo.test", apiKey: "fixture", profileId: "profile", limit: 1, fetchImpl,
  });
  assert.equal(completeRead.truncated, false);
  assert.deepEqual(requests, ["", "opaque-2"]);
  const ids = scopedNativeHomeIds(completeRead.items, { profileId: "profile", scopedLibraryIds: ["selected"] });
  assert.deepEqual(ids, ["selected-1", "selected-2"]);

  const params = {
    provider: "silo", connectionId: "silo-c",
    scope: { accountId: "profile", server: "silo.test", librarySelection: ["selected"], endpoint: "/api/v2/progress?status=in_progress" },
  };
  const record = createUpNextRemovalSnapshotRecorder(params);
  record({ items: ids, complete: true });

  const capped = await fetchAllSiloProgress({
    baseUrl: "http://silo.test", apiKey: "fixture", profileId: "profile", limit: 1, maxPages: 1, fetchImpl,
  });
  assert.equal(capped.truncated, true);
  const incomplete = createUpNextRemovalSnapshotRecorder(params);
  incomplete({ items: [], complete: false });
  const stored = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='silo' AND connection_id='silo-c'").get();
  assert.equal(stored.status, "partial");
  assert.equal(stored.continuity_valid, 0);
  assert.deepEqual(JSON.parse(stored.ids_json), ["selected-1", "selected-2"]);
});

test("Silo snapshot rows with malformed IDs, missing libraries, or another profile are ineligible", () => {
  const common = { profile_id: "profile", library_id: "selected" };
  const options = { profileId: "profile", scopedLibraryIds: ["selected"] };
  assert.equal(scopedNativeHomeIds([{ ...common, content_id: "" }], options), null);
  assert.equal(scopedNativeHomeIds([{ profile_id: "profile", content_id: "id" }], options), null);
  assert.equal(scopedNativeHomeIds([{ ...common, profile_id: "other", content_id: "id" }], options), null);
  assert.equal(scopedNativeHomeIds([{ ...common, content_id: "id" }, { ...common, content_id: "id" }], options), null);
});

test("Silo Home snapshot client resolves one Continue Watching row and rejects incomplete or ambiguous reads", async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.pathname);
    if (parsed.pathname.endsWith("/home/layout")) return Response.json({ sections: [
      { id: "cw-1", type: "continue_watching" }, { id: "trending", type: "trending" },
    ] });
    return Response.json({ items: [{ content_id: "movie-1", library_id: "selected" }], total_count: 1, item_limit: 100 });
  };
  const section = await fetchSiloContinueWatchingSection({ baseUrl: "http://silo.test", apiKey: "fixture", profileId: "profile", fetchImpl });
  assert.equal(section.sectionId, "cw-1");
  const complete = await fetchSiloHomeSectionItems({ baseUrl: "http://silo.test", apiKey: "fixture", profileId: "profile", sectionId: section.sectionId, fetchImpl });
  assert.equal(complete.complete, true);
  assert.deepEqual(requests, ["/api/v2/home/layout", "/api/v2/home/sections/cw-1/items"]);

  const capped = await fetchSiloHomeSectionItems({
    baseUrl: "http://silo.test", apiKey: "fixture", sectionId: "cw-1",
    fetchImpl: async () => Response.json({ items: [{ id: "1" }], total_count: 1, item_limit: 1 }),
  });
  assert.equal(capped.complete, false);
  const failed = await fetchSiloHomeSectionItems({
    baseUrl: "http://silo.test", apiKey: "fixture", sectionId: "cw-1",
    fetchImpl: async () => Response.json({ items: [{ id: "1" }, { id: "1" }], total_count: 2, item_limit: 100 }),
  });
  assert.equal(failed.complete, false);
  await assert.rejects(fetchSiloContinueWatchingSection({
    baseUrl: "http://silo.test", apiKey: "fixture",
    fetchImpl: async () => Response.json({ sections: [{ id: "a", type: "continue_watching" }, { id: "b", type: "continue_watching" }] }),
  }), /one Continue Watching section/);
});

test("scheduled-style Silo reconciliation snapshots only complete native Home membership", async () => {
  db.prepare("DELETE FROM up_next_removal_snapshots").run();
  const connection = {
    provider: "silo", connectionId: "silo-reconcile", serverId: "silo-server", profileId: "profile",
    apiKey: "fixture", baseUrl: "http://silo.test", monitoredLibraryIds: ["selected"],
  };
  let home = { items: [{ content_id: "native-1", profile_id: "profile", library_id: "selected" }], complete: true };
  const options = {
    connections: [connection], skipLibraryDiscovery: true,
    deps: {
      isAuthoritativeRestoreActive: () => false,
      fetchAllSiloProgress: async () => ({ items: [], truncated: false }),
      fetchSiloContinueWatchingSection: async () => ({ sectionId: "section-1" }),
      fetchSiloHomeSectionItems: async () => home,
      fetchSiloCatalogItemMembership: async () => ({ libraryId: "" }),
      fetchSiloPaged: async () => ({
        items: [{ content_id: "native-1", type: "movie", title: "Fixture movie" }],
        nextCursor: "",
      }),
    },
    onNativeResumeSnapshotStart: (details) => createUpNextRemovalSnapshotRecorder({
      provider: "silo", connectionId: details.connectionId,
      scope: {
        accountId: details.profileId, server: details.serverId,
        librarySelection: details.scopedLibraryIds,
        homeSectionId: details.homeSectionId,
        endpoint: `/api/v2/home/sections/${details.homeSectionId}/items`,
      },
    }),
  };
  const first = await reconcileSiloState({}, null, options);
  assert.equal(first.connections[0].ok, true);
  let stored = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='silo' AND connection_id='silo-reconcile'").get();
  assert.equal(stored.status, "succeeded");
  assert.equal(stored.continuity_valid, 1);
  assert.deepEqual(JSON.parse(stored.ids_json), ["native-1"]);

  home = { items: [], complete: false };
  const capped = await reconcileSiloState({}, null, options);
  assert.equal(capped.connections[0].ok, true);
  stored = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='silo' AND connection_id='silo-reconcile'").get();
  assert.equal(stored.status, "partial");
  assert.equal(stored.continuity_valid, 0);
  assert.deepEqual(JSON.parse(stored.ids_json), ["native-1"]);

  home = { items: [{ content_id: "unknown-without-library", profile_id: "profile" }], complete: true };
  await reconcileSiloState({}, null, options);
  stored = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='silo' AND connection_id='silo-reconcile'").get();
  assert.equal(stored.status, "partial");
  assert.equal(stored.continuity_valid, 0);

  home = { items: [{ content_id: "membership-resolved", profile_id: "profile" }], complete: true };
  const membershipOptions = {
    ...options,
    deps: { ...options.deps, fetchSiloCatalogItemMembership: async () => ({ libraryId: "selected" }) },
  };
  await reconcileSiloState({}, null, membershipOptions);
  stored = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='silo' AND connection_id='silo-reconcile'").get();
  assert.equal(stored.status, "succeeded");
  assert.deepEqual(JSON.parse(stored.ids_json), ["membership-resolved"]);

  home = { items: [{ content_id: "native-2", profile_id: "profile", library_id: "selected" }], complete: true };
  const changedSectionOptions = {
    ...options,
    deps: { ...options.deps, fetchSiloContinueWatchingSection: async () => ({ sectionId: "section-2" }) },
    onNativeResumeSnapshotStart: (details) => createUpNextRemovalSnapshotRecorder({
      provider: "silo", connectionId: details.connectionId,
      scope: { accountId: details.profileId, server: details.serverId, librarySelection: details.scopedLibraryIds, homeSectionId: details.homeSectionId, endpoint: `/api/v2/home/sections/${details.homeSectionId}/items` },
    }),
  };
  await reconcileSiloState({}, null, changedSectionOptions);
  stored = db.prepare("SELECT status, continuity_valid, ids_json FROM up_next_removal_snapshots WHERE provider='silo' AND connection_id='silo-reconcile'").get();
  assert.equal(stored.status, "succeeded");
  assert.equal(stored.continuity_valid, 1);
  assert.deepEqual(JSON.parse(stored.ids_json), ["native-2"]);
});
