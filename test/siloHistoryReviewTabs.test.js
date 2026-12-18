import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const {
  groupSiloReviewItemsByTab,
  siloReviewTabForReason,
  SILO_REVIEW_TABS,
} = await import("../public/modules/silo-history-import.js");

test("Silo review tabs map reasons into rewatches, ID mismatches, and other holds", () => {
  assert.equal(siloReviewTabForReason("possible_rewatch").id, "possible_rewatch");
  assert.equal(siloReviewTabForReason("provider_id_mismatch").id, "provider_id_mismatch");
  assert.equal(siloReviewTabForReason("manual_source").id, "other");
  assert.equal(siloReviewTabForReason("mirrored_import_source").id, "other");
  assert.equal(siloReviewTabForReason("unknown_reason").id, "other");
  assert.equal(SILO_REVIEW_TABS.length, 3);
});

test("groupSiloReviewItemsByTab only returns tabs that have items and keeps clearer labels", () => {
  const groups = groupSiloReviewItemsByTab([
    { reviewKey: "a", reason: "possible_rewatch" },
    { reviewKey: "b", reason: "possible_rewatch" },
    { reviewKey: "c", reason: "provider_id_mismatch" },
    { reviewKey: "d", reason: "manual_source" },
  ]);
  assert.deepEqual(groups.map((tab) => [tab.id, tab.items.length, tab.label]), [
    ["possible_rewatch", 2, "Possible rewatches"],
    ["provider_id_mismatch", 1, "ID mismatches"],
    ["other", 1, "Other holds"],
  ]);
  assert.match(groups[0].help, /Ready watches still import/i);
  assert.match(groups[1].help, /Ready watches still import/i);
});

test("groupSiloReviewItemsByTab hides empty reason tabs", () => {
  const groups = groupSiloReviewItemsByTab([
    { reviewKey: "only", reason: "possible_rewatch" },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, "possible_rewatch");
});
