import test from "node:test";
import assert from "node:assert/strict";
import {
  beginButtonBusy,
  describeDvdOrderWarning,
  extractShowAndEpisode,
  formatCount,
  hasSimklEpisodeOrderSkip,
  plainActionLabel,
  plainActivitySummary,
  plainDiagnosis,
  plainProviderLabel,
  plainStatusLabel,
  plainTargetReason,
  plainTargetStatus,
} from "../public/modules/sync-activity-copy.js";

test("formatCount pluralizes singular and plural labels cleanly", () => {
  assert.equal(formatCount(0, "update"), "0 updates");
  assert.equal(formatCount(1, "update"), "1 update");
  assert.equal(formatCount(5, "copy", "copies"), "5 copies");
});

test("plainProviderLabel and plainActionLabel translate internal names", () => {
  assert.equal(plainProviderLabel("manual"), "Plekt");
  assert.equal(plainProviderLabel("force_sync"), "Plekt");
  assert.equal(plainProviderLabel("trakt"), "Trakt");
  assert.equal(plainProviderLabel("simkl"), "Simkl");
  assert.equal(plainActionLabel({ action: "watched" }), "Watched");
  assert.equal(plainActionLabel({ action: "unwatched" }), "Unwatched");
  assert.equal(plainActionLabel({ action: "progress" }), "Resume point");
  assert.equal(plainActionLabel({ action: "mapping" }), "Episode order");
  assert.equal(plainActionLabel({ action: "rewatch_reset" }), "Rewatch reset");
  assert.equal(plainActionLabel({ action: "rewatch_restore" }), "Rewatch restore");
});

test("plainStatusLabel and plainTargetStatus translate status values", () => {
  assert.equal(plainStatusLabel("success"), "Synced");
  assert.equal(plainStatusLabel("error"), "Failed");
  assert.equal(plainStatusLabel("success", { hasIssues: true }), "Failed");
  assert.equal(plainStatusLabel("pending", { awaitingRetry: true }), "Waiting to retry");
  assert.equal(plainStatusLabel("queued"), "Syncing…");
  assert.equal(plainTargetStatus("not_found"), "Skipped");
  assert.equal(plainTargetStatus("deferred"), "Waiting");
});

test("plainTargetReason translates common technical errors into plain English", () => {
  assert.equal(plainTargetReason({ status: "skipped", detail: "No matching item found" }), "Not in library");
  assert.equal(plainTargetReason({ status: "error", detail: "HTTP 401 Unauthorized" }), "Sign-in expired");
  assert.equal(plainTargetReason({ status: "error", detail: "HTTP 403 Forbidden" }), "Access denied");
  assert.equal(plainTargetReason({ status: "error", detail: "HTTP 429 Too Many Requests" }), "Temporarily rate-limited");
  assert.equal(plainTargetReason({ status: "error", detail: "HTTP 503 ETIMEDOUT" }), "Didn’t respond");
  assert.equal(plainTargetReason({ status: "error", detail: "Trakt not_found: {\"shows\":[]}" }), "Not found");
  assert.equal(plainTargetReason({ status: "success", detail: "200 OK" }), "");
});

test("extractShowAndEpisode parses show title and coordinates", () => {
  assert.deepEqual(
    extractShowAndEpisode({
      mediaType: "episode",
      title: "Futurama - S02E06",
      rawPayloadDebug: { showTitle: "Futurama", season: 2, episode: 6 },
    }),
    { showTitle: "Futurama", episodeCode: "S02E06", season: 2, episode: 6 },
  );
  assert.deepEqual(
    extractShowAndEpisode({ mediaType: "movie", title: "Arrival" }),
    { showTitle: "", episodeCode: "", season: null, episode: null },
  );
});

test("hasSimklEpisodeOrderSkip and plainActivitySummary clarify technical notes", () => {
  const entry = {
    action: "watched",
    details: "DVD order mapping warning: jellyfin cannot safely match TVDB episode 888 (S2E20): no unique episode",
    targetStates: [
      { target: "simkl", status: "skipped", detail: "Simkl does not support alternate episode orders" },
    ],
  };
  assert.equal(hasSimklEpisodeOrderSkip(entry), true);
  assert.equal(
    plainActivitySummary(entry),
    "Jellyfin couldn’t match S02E20 using DVD order. Link it to the aired episode.",
  );
  assert.equal(
    plainActivitySummary({ details: "No enabled sync destinations" }),
    "No other apps needed updating.",
  );
});

test("plainDiagnosis produces user-actionable guidance per error class", () => {
  const auth = plainDiagnosis({ provider: "trakt", reason: "HTTP 401 unauthorized" });
  assert.equal(auth.cause, "login");
  assert.equal(auth.href, "/settings/connections");
  assert.match(auth.heading, /Trakt sign-in expired/);

  const offline = plainDiagnosis({ provider: "jellyfin", reason: "fetch failed ECONNREFUSED" });
  assert.equal(offline.cause, "offline");
  assert.equal(offline.href, "/settings/media-servers");
  assert.match(offline.label, /Test connection/);
});

test("describeDvdOrderWarning distinguishes duplicate, missing, multi-episode, and legacy mismatches", () => {
  const duplicate = describeDvdOrderWarning("DVD order mapping warning: jellyfin cannot safely match TVDB episode 131202 (S2E20): multiple episodes in the verified series share the same TVDB episode id (duplicate or misidentified files)");
  assert.match(duplicate.summary, /more than one episode matching S02E20 \(TVDB #131202\)/);
  assert.match(duplicate.cardMessage, /multiple episodes with the same TVDB ID/);

  const missing = describeDvdOrderWarning("DVD order mapping warning: emby cannot safely match TVDB episode 131202 (S2E20): no episode with an exact matching TVDB episode id was found in the verified series");
  assert.match(missing.summary, /Emby has no episode with TVDB ID #131202 for S02E20/);
  assert.match(missing.cardMessage, /Refresh metadata in Emby/);

  const multi = describeDvdOrderWarning("DVD order mapping warning: plex cannot safely match TVDB episode 131202 (S2E20): the matched item spans multiple episodes and cannot be updated individually");
  assert.match(multi.summary, /multi-episode file for S02E20/);
  assert.match(multi.cardMessage, /combines this episode into a multi-episode file/);

  const legacy = describeDvdOrderWarning("DVD order mapping warning: jellyfin cannot safely match TVDB episode 131202 (S2E20): no unique, single-episode exact TVDB-id match was found in the verified series");
  assert.match(legacy.summary, /duplicate or missing TVDB episode metadata/);
  assert.match(legacy.cardMessage, /duplicate or missing TVDB episode metadata/);
});

test("beginButtonBusy disables the button, sets aria-busy and busy label, and restores state idempotently", () => {
  const attrs = new Map();
  const button = {
    disabled: false,
    textContent: "Cancel copy",
    isConnected: true,
    hasAttribute: (name) => attrs.has(name),
    getAttribute: (name) => attrs.get(name),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: (name) => attrs.delete(name),
  };

  const restore = beginButtonBusy(button, "Cancelling…");
  assert.equal(button.disabled, true);
  assert.equal(attrs.get("aria-busy"), "true");
  assert.equal(button.textContent, "Cancelling…");

  restore();
  restore();
  assert.equal(button.disabled, false);
  assert.equal(attrs.has("aria-busy"), false);
  assert.equal(button.textContent, "Cancel copy");
});
