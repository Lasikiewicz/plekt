import { db } from "../../db.js";
import { discardTrackerWritesReplacedByRestore } from "../trackerWriteIntents.js";
import { rewriteTargetTelemetry } from "../syncHistoryTelemetry.js";
import { trackerMediaIdentityKeys, trackerMediaKey } from "./traktClient.js";

// What a watch-history restore may send to Trakt (decision 84). A restore only adds plays, so nothing here can express
// a removal. Titles are compared as the Trakt card's compare does (compareTrackerItems): any shared provider id, with
// episodes on show id, season and episode, and any play on Trakt means Trakt already has the title.
const SAME_PLAY_MS = 60_000;
const near = (plays, at) => plays.some((play) => Math.abs(play.at - at) <= SAME_PLAY_MS);

function playIndex(plays = []) {
  const byKey = new Map();
  const add = (media, play) => {
    for (const key of trackerMediaIdentityKeys(media)) byKey.set(key, [...(byKey.get(key) || []), play]);
  };
  for (const { media, ...play } of plays) add(media, play);
  return { add, of: (media) => [...new Set(trackerMediaIdentityKeys(media).flatMap((key) => byKey.get(key) || []))] };
}

// Plays an earlier restore sent to this Trakt account. They let a restore that stopped part way finish a title whose
// first play already landed, which on its own looks like a title Trakt had all along. A write closed by a later restore
// counts too, because it may have landed before its response was lost.
export function earlierRestoreSends(connection = {}) {
  return db.prepare(`SELECT media_json, watched_at, status FROM tracker_write_intents
    WHERE provider='trakt' AND connection_id=? AND account_id=? AND action='watched' AND status<>'rejected' AND attempts>0
      AND json_extract(media_json,'$.source')='restore_replay'`)
    .all(connection.id || "", connection.remoteUserId || "")
    .map((row) => ({ media: JSON.parse(row.media_json), at: Date.parse(row.watched_at), accepted: row.status === "settled" }));
}

/**
 * Splits the backup's plays, already in Trakt's numbering, into the ones Trakt is missing and the ones to leave.
 * `existing` is Trakt's play history. A title Trakt has never seen gets every play in the backup. A title it already
 * has gets nothing, unless all its plays came from an earlier restore: then the plays that restore did not get accepted
 * are still missing. One that was accepted but is not there is not sent again, because an account with multiple plays
 * turned off keeps a single date and would change it on every restore.
 */
export function planMissingRestorePlays({ desired = [], existing = [], earlierSends = [] } = {}) {
  const onTrakt = playIndex(existing.map((entry) => ({ media: entry.media, at: Number(entry.watchedAt) })));
  const sends = playIndex(earlierSends);
  const planned = playIndex();
  const missing = [];
  let alreadyOnTrakt = 0;
  let leftOnOtherDate = 0;
  for (const media of desired) {
    const at = Date.parse(String(media.watched_at || ""));
    const present = onTrakt.of(media);
    if (near(present, at) || near(planned.of(media), at)) { alreadyOnTrakt += 1; continue; }
    if (present.length) {
      const sent = sends.of(media);
      const unfinished = present.every((play) => near(sent, play.at)) && !near(sent.filter((play) => play.accepted), at);
      if (!unfinished) { leftOnOtherDate += 1; continue; }
    }
    missing.push(media);
    planned.add(media, { at });
  }
  return { missing, alreadyOnTrakt, leftOnOtherDate };
}

/**
 * The stored Trakt snapshot after a restore: every title it already held, Trakt-only ones included, plus the plays just
 * added. Leaving a Trakt-only title out would make the next check import it as a new watch and send it everywhere.
 */
export function snapshotAfterRestore({ states = [], existing = [], added = [] } = {}) {
  const latest = new Map();
  for (const media of added) {
    const keys = new Set(trackerMediaIdentityKeys(media));
    const held = existing.filter((entry) => trackerMediaIdentityKeys(entry.media).some((key) => keys.has(key)));
    const mediaKey = trackerMediaKey(held[0]?.media || media);
    const watchedAt = Math.max(Date.parse(String(media.watched_at || "")) || 0, latest.get(mediaKey)?.watchedAt || 0, ...held.map((entry) => Number(entry.watchedAt) || 0));
    latest.set(mediaKey, { mediaKey, media: held[0]?.media || media, watchedAt });
  }
  const addedKeys = new Set([...latest.values()].flatMap((item) => [item.mediaKey, ...trackerMediaIdentityKeys(item.media)]));
  const kept = states
    .filter((item) => ![item.mediaKey, ...trackerMediaIdentityKeys(item.media)].some((key) => addedKeys.has(key)))
    .map((item) => ({ mediaKey: item.mediaKey, media: item.media, watchedAt: item.remoteWatchedAt }));
  return { items: [...kept, ...latest.values()], added: [...latest.values()] };
}

/**
 * Closes tracker writes that were still waiting for the history this restore replaced, and failed Trakt removals recorded
 * on restored unwatched rows. The background retry would otherwise send them afterwards. A full Plekt restore passes
 * queued: false, because it already holds its queued writes for review.
 */
export function closeTrackerWritesForRestore({ queued = true, now = Date.now() } = {}) {
  const detail = "Not sent: a watch-history restore never removes plays from Trakt";
  const update = db.prepare("UPDATE watch_history SET sync_dispatch_telemetry=?, sync_dispatch_json=CASE WHEN sync_dispatch_json IS NULL THEN NULL ELSE ? END WHERE id=?");
  return db.transaction(() => {
    for (const row of db.prepare(`SELECT * FROM watch_history WHERE sync_action IN ('unwatched','unplayed')
      AND (sync_dispatch_telemetry LIKE '%trakt%' OR sync_dispatch_json LIKE '%trakt%')`).all()) {
      const next = rewriteTargetTelemetry(row, (entry) => entry.target === "trakt" && !["success", "fulfilled", "loop", "skipped"].includes(entry.status), () => ({ status: "skipped", detail }));
      if (next) update.run(next.text, next.json, row.id);
    }
    if (queued) discardTrackerWritesReplacedByRestore(now);
  }).immediate();
}
