// Show rewatch resume positions. During a run the episode's playstate stays
// "watched" (history is kept), so the ordinary "item is watched" rule would
// refuse every part-watched rewatch play. A position reported for a pending
// episode after the run started is the run's own: it is stored, sent only to
// the apps selected for the run, and shown as the run's resume card. Nothing
// here touches watch_history or playstate.
import { bumpUpNextVersion, db } from "../db.js";
import { resumeProgressBlockedByPlaystate } from "./resumeAuthority.js";
import { hasAnyRewatchState, rewatchEpisodesFor } from "./rewatchShield.js";
import { getRewatchRun } from "./rewatchState.js";

const text = (value) => String(value ?? "").trim();

// The pending episode of an active run this media names, or null.
export function pendingRewatchMedia(media) {
  if (!media || !hasAnyRewatchState()) return null;
  return rewatchEpisodesFor(media).find((episode) => episode.status === "pending" && episode.run_status === "active") || null;
}

// As above, but only for a position from after the run started. An undated or
// earlier position is the pre-rewatch one and never becomes the rewatch's.
export function rewatchResumeEpisode(media, updatedAt) {
  const episode = pendingRewatchMedia(media);
  if (!episode) return null;
  return Number(updatedAt) > Number(getRewatchRun(episode.run_id)?.started_at) ? episode : null;
}

export function rewatchResumeBlockReason(media, playstate, updatedAt) {
  const reason = resumeProgressBlockedByPlaystate(playstate, updatedAt);
  return reason === "item is watched" && rewatchResumeEpisode(media, updatedAt) ? "" : reason;
}

export function rewatchResumeBlocksStored(media, playstate, progress) {
  return Boolean(progress) && Boolean(rewatchResumeBlockReason(media, playstate, progress.updated_at));
}

// A rewatch position goes to the run's selected apps only; an unticked app
// still holds the episode as watched and is left alone.
export function rewatchResumeTargets(media, targets = []) {
  const episode = rewatchResumeEpisode(media, media?.updatedAt);
  if (!episode) return targets;
  const rows = episode.targets.filter((row) => row.settlement !== "removed");
  return targets.filter((target) => {
    const connectionId = text(target?.connectionId);
    const provider = text(typeof target === "string" ? target : target?.provider || target?.target);
    return rows.some((row) => (connectionId ? row.connection_id === connectionId : row.provider === provider));
  });
}

const progressSince = (startedAt) => db.prepare(`SELECT * FROM playback_progress
  WHERE media_type = 'episode' AND position_ms > 0 AND updated_at > ? ORDER BY updated_at DESC`).all(Number(startedAt) || 0);
const rowMedia = (row) => ({
  type: "episode", title: row.title, season: row.season, episode: row.episode, media_key: row.media_key,
  ids: { imdb: row.imdb_id || undefined, tmdb: row.tmdb_id || undefined, tvdb: row.tvdb_id || undefined },
});

// The pending rewatch episode a Plekt "Clear" names, with the stored rows to
// remove, or null. Clear must never unwatch such an episode.
export function rewatchClearTarget(media, progressRow = null) {
  const episode = pendingRewatchMedia(media) || (progressRow ? pendingRewatchMedia(rowMedia(progressRow)) : null);
  if (!episode) return null;
  const run = getRewatchRun(episode.run_id);
  return { episode, run, rows: rewatchResumeRows(run).filter((row) => row.episodeKey === episode.episode_key) };
}

// Stored positions of the run's pending episodes, newest first.
export function rewatchResumeRows(run) {
  if (!run) return [];
  return progressSince(run.started_at).flatMap((row) => {
    const episode = rewatchEpisodesFor(rowMedia(row)).find((entry) => entry.run_id === run.id && entry.status === "pending");
    return episode ? [{ episodeKey: episode.episode_key, mediaKey: row.media_key }] : [];
  });
}

// Stop: the run's own positions leave Plekt with it. Apps restored to watched
// drop theirs with that write.
export function clearRewatchResumeRows(rows = []) {
  const remove = db.prepare("DELETE FROM playback_progress WHERE media_key = ?");
  const removed = rows.reduce((count, row) => count + remove.run(row.mediaKey).changes, 0);
  if (removed) bumpUpNextVersion();
  return removed;
}
