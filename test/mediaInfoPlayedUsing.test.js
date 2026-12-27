import assert from "node:assert/strict";
import test from "node:test";
import "./domStubs.js";

const { infoWatchDetails } = await import("../public/modules/media-info-summary.js");
const how = (provenance, events = []) => infoWatchDetails({}, events, () => provenance).how;

test("Played using never shows an internal account ID", () => {
  assert.equal(how({ user: "0123456789abcdef0123456789abcdef", ingest_path: "emby_webhook" }), "Emby webhook");
  assert.equal(how({ user: "01234567-89ab-cdef-0123-456789abcdef", device: "Chrome" }), "on Chrome");
});

test("Played using falls back to a readable name from the activity log", () => {
  assert.equal(how({ user: "0123456789abcdef0123456789abcdef" }, [{ source: "emby", user: "Alex", timestamp: 1 }]), "for Alex");
  assert.equal(how({ client: "[object Object]", device: "Chrome", user: "Alex" }), "on Chrome for Alex");
});

test("Played using keeps real names and describes how the watch arrived", () => {
  assert.equal(how({ client: "Plex Web", device: "Apple TV", user: "Alex" }), "Plex Web on Apple TV for Alex");
  assert.equal(how({ ingest_path: "historical_import" }), "Historical import");
  assert.equal(how({ ingest_path: "unavailable" }), "Not recorded");
  assert.equal(how({ ingest_path: "unknown" }), "Not recorded");
});
