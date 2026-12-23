// Old Settings anchors that still have to open the right item after boxes were
// merged or renamed. Anchors whose element kept its id need no entry here.
const ANCHOR_ALIASES = new Map([
  // Both poster tools became one.
  ["repair-history-rows", "fix-missing-posters"],
  ["backfill-trakt-imports", "fix-missing-posters"],
  // Legacy Force Sync was removed; its jobs moved to the other Sync tools.
  ["force-sync", "sync-tools"],
  ["forceSyncDetails", "sync-tools"],
  ["sync-tools-push", "sync-tools"],
  ["sync-tools-pull", "sync-tools"],
  // The per-scope wipe anchors are still the ids of the tick boxes.
  ["wipe-everything-tracked", "wipe-tracked-data"],
  // Published names that never matched the rendered field ids.
  ["sync-field-watched_threshold", "sync-field-watchedThresholdPercent"],
  ["sync-field-min_resume_position", "sync-field-minResumePositionSec"],
  ["sync-field-active_session_ttl", "sync-field-activeSessionTtlMin"],
  ["sync-field-request_timeout", "sync-field-outboundTimeoutSec"],
]);

// Anchors inside a box that is listed under another id, by the section it is in.
export const NESTED_ANCHOR_SECTIONS = Object.freeze({
  "sync-field-up_next_sync": "what-syncs",
  "wipe-watch-history": "wipe-data",
  "wipe-personal-watchlist": "wipe-data",
  "wipe-sync-logs": "wipe-data",
  "sync-tools": "sync-tools",
  "sync-tools-initial-sync": "sync-tools",
  // Results of Check my library, once separate repair boxes.
  "phantom-watch-audit": "database-repairs",
  "remove-duplicate-watches": "database-repairs",
  "episode-title-gap-fix": "database-repairs",
  "playstate-aliases": "database-repairs",
  "split-episode-repair": "database-repairs",
  "identity-repair": "database-repairs",
});

export function currentSettingsAnchor(anchor = "") {
  return ANCHOR_ALIASES.get(anchor) || anchor;
}
