import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const {
  SIMKL_LEGACY_ABSENT_REASON,
  SIMKL_LEGACY_RECEIPT_REASON,
  trackerWriteReviewReason,
} = await import("../server/src/utils/trackerWriteReasons.js");
const { syncAttentionItemMarkup } = await import("../public/modules/sync-activity.js");
const { renderBackgroundStrip, renderManualTrackerCard, renderTrackerWriteReview } = await import("../public/modules/sync-activity-issues.js");

const DUE = Date.now() + 2 * 3600_000;

test("a held Simkl write that was sent is rechecked at its due time with a plain reason", () => {
  const result = trackerWriteReviewReason({ last_error: "Simkl batch item was not confirmed by readback", attempts: 1, due_at: DUE }, { providerLabel: "Simkl" });
  assert.equal(result.reason, "Simkl didn’t confirm this watch yet. Plekt will check again.");
  assert.equal(result.automaticRecheck, true);
  assert.equal(result.nextCheckAt, DUE);
});

test("a write Plekt never sent gets a plain reason and no next check", () => {
  const result = trackerWriteReviewReason({ last_error: "Not sent: Trakt needs a Trakt, IMDb, TMDB, or TVDB ID for this item", attempts: 0, due_at: DUE }, { providerLabel: "Trakt", notSent: true });
  assert.equal(result.reason, "Plekt doesn’t have a matching ID for this title on Trakt, so it wasn’t sent.");
  assert.equal(result.automaticRecheck, false);
  assert.equal(result.nextCheckAt, null);
});

test("a Simkl audit hold is rechecked even before a recorded attempt", () => {
  const result = trackerWriteReviewReason({ last_error: "Not watched on Simkl current progress after the audit window", attempts: 0, due_at: DUE }, { providerLabel: "Simkl" });
  assert.equal(result.automaticRecheck, true);
  assert.equal(result.nextCheckAt, DUE);
});

test("unknown developer text never reaches the plain reason", () => {
  const result = trackerWriteReviewReason({ last_error: "SQLITE_BUSY: database is locked at 0x41", attempts: 2, due_at: DUE }, { providerLabel: "Trakt" });
  assert.equal(result.reason, "Trakt hasn’t confirmed this watch yet.");
  assert.doesNotMatch(result.reason, /SQLITE/);
});

test("the card shows the reason and next check time, and says when nothing is rechecked", () => {
  const base = { id: "a", provider: "simkl", source: "tracker_write", title: "Simkl: Example - S02E03", groupTitle: "Example", groupKey: "example", episodeCode: "S02E03" };
  const held = renderTrackerWriteReview([{ ...base, reasonText: "Simkl didn’t confirm this watch yet.", automaticRecheck: true, nextCheckAt: DUE }], syncAttentionItemMarkup);
  assert.match(held, /Simkl didn’t confirm this watch yet\./);
  assert.match(held, /Next check: /);
  const unsent = renderTrackerWriteReview([{ ...base, id: "b", reasonText: "Plekt paused this update before sending it to Simkl.", automaticRecheck: false, nextCheckAt: null }], syncAttentionItemMarkup);
  assert.match(unsent, /Won’t retry automatically/);
  assert.doesNotMatch(unsent, /Next check: /);
});

test("the title row shows the reason and the earliest next check without opening it", () => {
  const base = { provider: "simkl", source: "tracker_write", title: "Simkl: Example - S01E01", groupTitle: "Example", groupKey: "example-group", episodeCode: "S01E01", reasonText: "Simkl didn’t confirm this watch yet.", automaticRecheck: true };
  const html = renderTrackerWriteReview([
    { ...base, id: "x1", nextCheckAt: DUE + 3600_000 },
    { ...base, id: "x2", episodeCode: "S01E02", nextCheckAt: DUE },
  ], syncAttentionItemMarkup);
  const titleRow = html.slice(html.indexOf('class="tracker-review-group-title"'), html.indexOf("</summary>"));
  assert.match(titleRow, /Simkl didn’t confirm this watch yet\./);
  assert.match(titleRow, /Next check: /);
});

test("Full Sync holds and unavailable readbacks get plain reasons", () => {
  const fullSync = trackerWriteReviewReason({ last_error: "Full Sync wizard could not confirm this play; it will not be sent again automatically", attempts: 0, due_at: DUE }, { providerLabel: "Simkl" });
  assert.match(fullSync.reason, /Waiting to check Simkl’s history.*only send this watch if it’s missing/);
  assert.equal(fullSync.automaticRecheck, true);
  assert.equal(fullSync.mayQueueAfterCheck, true);
  assert.equal(fullSync.nextCheckAt, DUE);
  const readback = trackerWriteReviewReason({ last_error: "Simkl readback was unavailable; the play is unconfirmed", attempts: 1, due_at: DUE }, { providerLabel: "Simkl" });
  assert.equal(readback.reason, "Couldn’t check Simkl’s watch history yet, so Plekt will check again automatically.");
  assert.equal(readback.automaticRecheck, true);
});

test("large Simkl reviews split background checks from duplicates and defer episode details", () => {
  const items = Array.from({ length: 547 }, (_, i) => ({
    provider: "simkl",
    source: "tracker_write",
    id: `watch-${i}`,
    groupKey: "test",
    title: "Test",
    automaticRecheck: i >= 94,
    duplicate: i < 94,
    mayQueueAfterCheck: i >= 94 && i < 100,
  }));
  const autoItems = items.filter((item) => item.automaticRecheck);
  const manualItems = items.filter((item) => !item.automaticRecheck);
  const bg = renderBackgroundStrip({ autoCheckTrackers: autoItems });
  assert.match(bg, /Checking 453 Simkl watches in the background/);
  assert.doesNotMatch(bg, /Cancel update/);
  const manual = renderManualTrackerCard(manualItems);
  assert.match(manual, /94 extra Simkl copies already synced/);
  assert.match(manual, /Clear 94 extra copies/);
  let rendered = 0;
  const html = renderTrackerWriteReview(autoItems, () => { rendered += 1; return ""; }, { lazy: true });
  assert.equal(rendered, 0);
  assert.match(html, /data-tracker-details/);
});

test("a removed local watch explains the hold without promising a retry", () => {
  const hold = trackerWriteReviewReason({ last_error: "Not sent: The linked local watch is missing. Check history before retrying.", attempts: 0, due_at: DUE }, { providerLabel: "Simkl", notSent: true });
  assert.match(hold.reason, /local watch is missing/);
  assert.equal(hold.nextCheckAt, null);
  assert.equal(hold.mayQueueAfterCheck, false);
});

test("legacy wizard receipt holds and stopped absent holds get accurate copy and recheck flags", () => {
  const receipt = trackerWriteReviewReason({ provider: "simkl", action: "watched", logical_key: "wizard:abc:1", last_error: SIMKL_LEGACY_RECEIPT_REASON, attempts: 0, due_at: DUE }, { providerLabel: "Simkl" });
  assert.equal(receipt.automaticRecheck, true);
  assert.equal(receipt.receiptOnly, true);
  assert.equal(receipt.legacyAbsent, false);
  assert.equal(receipt.mayQueueAfterCheck, false);
  assert.equal(receipt.nextCheckAt, DUE);
  assert.match(receipt.reason, /without resending.*24 hours.*Needs attention/);

  const absent = trackerWriteReviewReason({ provider: "simkl", action: "watched", logical_key: "wizard:abc:2", last_error: SIMKL_LEGACY_ABSENT_REASON, attempts: 2, due_at: DUE }, { providerLabel: "Simkl" });
  assert.equal(absent.automaticRecheck, false);
  assert.equal(absent.receiptOnly, false);
  assert.equal(absent.legacyAbsent, true);
  assert.equal(absent.mayQueueAfterCheck, false);
  assert.equal(absent.nextCheckAt, null);
  assert.match(absent.reason, /full history check.*stopped checking/i);

  const receiptStrip = renderBackgroundStrip({ autoCheckTrackers: [{ id: "r1", provider: "simkl", automaticRecheck: true, receiptOnly: true, nextCheckAt: DUE }] });
  assert.match(receiptStrip, /Checking existing history without resending/);
  assert.doesNotMatch(receiptStrip, /No action needed/);

  const mixedStrip = renderBackgroundStrip({
    autoCheckTrackers: [
      { id: "r1", provider: "simkl", automaticRecheck: true, receiptOnly: true, nextCheckAt: DUE },
      { id: "r2", provider: "simkl", automaticRecheck: true, receiptOnly: false, nextCheckAt: DUE },
    ],
  });
  assert.match(mixedStrip, /Some older holds are checked without resending/);
  assert.doesNotMatch(mixedStrip, /No action needed/);

  const normalStrip = renderBackgroundStrip({ autoCheckTrackers: [{ id: "r2", provider: "simkl", automaticRecheck: true, nextCheckAt: DUE }] });
  assert.match(normalStrip, /No action needed — Plekt clears these automatically once confirmed\./);
});
