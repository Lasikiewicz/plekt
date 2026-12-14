import test from "node:test";
import assert from "node:assert/strict";
import { plektFirstWatchedAt } from "../server/src/utils/syncWizardTrackerDiff.js";

// A Plekt history or playstate record as the tracker stage reads it.
const rec = (watched_at, extra = {}) => ({ source: "plekt", state: "watched", kind: "history", media: { watched_at, ...extra } });

test("placeholder 1 January dates never set the earliest tracker date", () => {
  // Futurama S02E20 was stored as 1999-01-01 by a Plex import; the real play came later.
  const records = [rec("1999-01-01T00:00:00.000Z"), rec("2024-03-05T10:00:00.000Z")];
  assert.equal(plektFirstWatchedAt(records), "2024-03-05T10:00:00.000Z");
});

test("a title whose only date is a placeholder has no usable tracker date", () => {
  assert.equal(plektFirstWatchedAt([rec("1999-01-01T00:00:00.000Z")]), "");
});

test("a play before the known air date is clamped to the air day, so the earliest date is never before release", () => {
  const records = [rec("2001-06-01T10:00:00.000Z"), rec("2024-03-05T10:00:00.000Z")];
  assert.equal(plektFirstWatchedAt(records, "2002-04-05"), "2002-04-05T00:00:00.000Z");
});

test("a placeholder 1999 date with a known 2000 air date is dated to the air day", () => {
  assert.equal(plektFirstWatchedAt([rec("1999-01-01T00:00:00.000Z")], "2000-05-21"), "2000-05-21T00:00:00.000Z");
});

test("a play on the air day itself is a real play and stays usable", () => {
  const records = [rec("2000-05-21T18:30:00.000Z")];
  assert.equal(plektFirstWatchedAt(records, "2000-05-21"), "2000-05-21T18:30:00.000Z");
});

test("an ordinary earliest date is still chosen", () => {
  const records = [rec("2024-03-09T10:00:00.000Z"), rec("2024-03-02T10:00:00.000Z"), rec("2024-03-05T10:00:00.000Z")];
  assert.equal(plektFirstWatchedAt(records), "2024-03-02T10:00:00.000Z");
});
