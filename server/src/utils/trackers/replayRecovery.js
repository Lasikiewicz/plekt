import { claimStoppedTrackerReplay, endTrackerReplay, listTrackerReplays, updateTrackerReplay } from "./direction.js";
import { fetchTraktHistoryWindow, setTraktWatchHistoryBatch, trackerMediaMatches } from "./traktClient.js";
import { withFreshTraktConnection } from "../trackerDispatcher.js";
import { withTraktRateLimitRetry } from "./traktWrites.js";
import { writeAuditLog } from "../../db.js";

// Plekt can stop, or an add can fail, after plays were removed from Trakt and before they were added back. Trakt is read
// first, so a play that did arrive is never added twice.
const WINDOW_MS = 60_000;

async function missingPlays(connection, items) {
  const missing = [];
  for (const media of items) {
    const at = Date.parse(media.watched_at);
    const plays = await fetchTraktHistoryWindow(connection, media.type || media.mediaType,
      { startAt: new Date(at - WINDOW_MS).toISOString(), endAt: new Date(at + WINDOW_MS).toISOString() });
    if (!plays.some((play) => trackerMediaMatches(media, play.media))) missing.push(media);
  }
  return missing;
}

/** Finishes replays whose process stopped. A replay that still cannot be finished stays, and keeps the direction as it is. */
export async function recoverTrackerReplays(provider = "trakt", { logger = () => {} } = {}) {
  let recovered = 0;
  for (const replay of listTrackerReplays(provider)) {
    if (!claimStoppedTrackerReplay(replay.id)) continue;
    const items = JSON.parse(replay.items_json || "[]");
    try {
      if (replay.kind === "show_replace") {
        // This one adds before it removes, so a stop leaves extra plays at the old numbers and none missing.
        const title = items[0]?.showTitle || "a show";
        logger(`Trakt replace for ${title} stopped part way. No play was lost; run the replace again to finish it.`);
        writeAuditLog("tracker-replay.interrupted", { detail: { provider, title } });
      } else {
        const connection = await withFreshTraktConnection();
        if (!connection || connection.id !== replay.connection_id) throw new Error("Trakt is not connected");
        // A mark without its own date was sent as "now", which was when the replacement started.
        const dated = items.map((media) => (Number.isFinite(Date.parse(media.watched_at)) ? media : { ...media, watched_at: new Date(replay.created_at).toISOString() }));
        const missing = await missingPlays(connection, dated);
        for (let start = 0; start < missing.length; start += 100) {
          await withTraktRateLimitRetry(() => setTraktWatchHistoryBatch(connection, missing.slice(start, start + 100), "watched", { lane: "sync", replay: true }));
        }
        logger(`Trakt: finished an interrupted replacement; added back ${missing.length} play(s).`);
      }
      endTrackerReplay(replay.id);
      recovered += 1;
    } catch (error) {
      updateTrackerReplay(replay.id, replay.stage, { release: true });
      logger(`Trakt: an interrupted replacement is not finished yet: ${error.message || error}`);
    }
  }
  return recovered;
}
