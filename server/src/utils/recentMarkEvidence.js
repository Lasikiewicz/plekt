import { loadRuntimeState } from "./configStore.js";
import { pendingReviewUpdatedAt } from "./manualWatchReview.js";

// Emby and Jellyfin give a title marked watched by hand the same played date and play count as a real play, so the
// recently watched import cannot tell the two apart from the library alone. What Plekt heard as it happened can:
// - a review waiting for this title on this server is that mark, unless the server's date is later than the review;
// - while the server's event feed is behind, a recent date waits, because the feed will say which of the two it was.
// A mark Plekt never hears about still counts as a play, or plays made while Plekt was off would be lost.

// Emby drops fractions of a second and the two clocks can differ a little.
export const MARK_DATE_TOLERANCE_MS = 2 * 60_000;
// The plugin holds events for 15 minutes, so nothing older can still arrive.
export const FEED_BEHIND_WAIT_MS = 15 * 60_000;
// A dead connection is noticed after 40 seconds at most; until then the feed still reads as connected.
export const FEED_CONNECTED_WAIT_MS = 60_000;

/** Reads each connection's feed state once per import run. */
export async function feedStatesForImport() {
  return ((await Promise.resolve(loadRuntimeState()).catch(() => null)) || {}).pluginEventFeeds || {};
}

/** Why the import leaves a dated played title alone for now, or "". */
export function undecidedPlayedDate(media, { connectionId, watchedAt, feeds = {}, now = Date.now() }) {
  const playedAt = Date.parse(watchedAt);
  if (!playedAt) return "";
  if (playedAt <= pendingReviewUpdatedAt(media, connectionId) + MARK_DATE_TOLERANCE_MS) return "waiting for its Manual Watch review";
  const state = feeds[connectionId]?.state;
  const wait = state === "error" ? FEED_BEHIND_WAIT_MS : state === "connected" ? FEED_CONNECTED_WAIT_MS : 0;
  return Math.abs(now - playedAt) < wait ? "waiting for the server's event feed" : "";
}
