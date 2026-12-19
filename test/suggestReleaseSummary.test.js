import test from "node:test";
import assert from "node:assert/strict";
import { suggestReleaseSummary } from "../scripts/suggest-release-summary.js";

test("suggestions group four sources, deduplicate and exclude stale ledger entries", () => {
  const suggestions = suggestReleaseSummary({
    alphaEntries: [{ sections: { newFeatures: ["Search by year."] } }],
    developEntries: [{ details: ["Tweak: Stats loads faster.", "Migrate your old backup before upgrading."] }],
    commits: [{ id: "abcdef0123", message: "feat: Search filters\n\n- Search by year\n- Search TV by title." }],
    ledger: "## Changelog-ready changes\n\n- Search by year. [abcdef0]\n- Faster imports. [abcdef0]\n- An old fix. [aaaaaaa]\n\n## Website check targets\n- Docs [abcdef0]\n",
  });
  assert.deepEqual(suggestions.features, [
    { id: 1, text: "Search by year.", sources: ["alpha", "git abcdef0", "updates ledger"] },
    { id: 2, text: "Search TV by title.", sources: ["git abcdef0"] },
  ]);
  assert.deepEqual(suggestions.alsoNew.map(({ text }) => text), ["Stats loads faster.", "Faster imports."]);
  assert.deepEqual(suggestions.worthKnowing.map(({ text }) => text), ["Migrate your old backup before upgrading."]);
});
