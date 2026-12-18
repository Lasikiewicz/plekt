// Revives a hidden rewatch card on genuine playback of its episode
// (plan/active/show-rewatch, Decision 31; same rule as Up Next's superseded
// dismissals). A rewatch hide is keyed by run id (upNextDismissals.js), so the
// playback check here looks at the episode itself. A played flag, a Plekt
// manual mark or a restore echo never revives it. Kept apart from
// upNextActiveRewatch.js, which imports upNextDismissals.js.
import { listRewatchEpisodes, listRewatchTargets } from "./rewatchState.js";
import { findRewatchCardDismissalsForEpisode, isDismissalSupersededByPlayback, retireUpNextDismissals } from "./upNextDismissals.js";

const text = (value) => String(value ?? "").trim();

// Restore targets of an ended run. A watch row they could have produced on a
// media server (Plex shows the restore time as its last-viewed date) is an
// echo of the restore, never a new play.
export function restoreEchoes(runId) {
  const episodes = new Map(listRewatchEpisodes(runId).map((episode) => [episode.episode_key, episode]));
  return listRewatchTargets(runId).filter((target) => target.operation === "restore").map((target) => ({
    season: Number(episodes.get(target.episode_key)?.season),
    episode: Number(episodes.get(target.episode_key)?.episode),
    provider: text(target.provider).toLowerCase(),
    connectionId: text(target.connection_id),
    // Unconfirmed restores may still land, so any row from them is suspect.
    until: target.status === "confirmed" ? Math.max(Number(target.echo_expires_at) || 0, Number(target.updated_at) || 0) : Infinity,
  }));
}

export function isRestoreEcho(row, at, echoes) {
  const source = text(row.source).toLowerCase();
  const connectionId = text(row.source_connection_id);
  return echoes.some((echo) => echo.season === Number(row.season) && echo.episode === Number(row.episode)
    && (connectionId ? connectionId === echo.connectionId : source === echo.provider || source.startsWith(`${echo.provider}_`))
    && at <= echo.until);
}

// Manual Plekt marks and app "mark as played" flags are not playback.
function isNonPlaybackEvent(item = {}) {
  const source = text(item.source ?? item.source_provider ?? item.sourceProvider).toLowerCase();
  return source === "manual" || item.playedFlagOnly === true || item.played_flag === true;
}

// Called from the playback guard with the same arguments. Retires the run-scoped
// rewatch dismissals for this episode that real playback has superseded, so the
// card comes back on the next Up Next build. Other episodes of the run stay hidden
// by the run-scoped hide only while no such playback has happened. Returns
// { revived, dismissalIds }.
export function reviveRewatchCardForPlayback(item = {}, { sourceUpdatedAt = 0, hasRealProgress = true, now = Date.now(), queueAutoSync = false } = {}) {
  const none = { revived: 0, dismissalIds: [] };
  if (!hasRealProgress || isNonPlaybackEvent(item)) return none;
  const playAt = Number(sourceUpdatedAt);
  if (!Number.isFinite(playAt) || playAt <= 0) return none;
  const playRow = {
    season: Number(item.season),
    episode: Number(item.episode),
    source: text(item.source_provider ?? item.source ?? item.provider),
    source_connection_id: text(item.source_connection_id ?? item.sourceConnectionId),
  };
  const dismissals = findRewatchCardDismissalsForEpisode(item).filter((dismissal) => {
    if (!isDismissalSupersededByPlayback(dismissal, { sourceUpdatedAt: playAt, hasRealProgress })) return false;
    const runId = text(dismissal.snapshot?.rewatch_run_id ?? dismissal.snapshot?.rewatchRunId);
    return !runId || !isRestoreEcho(playRow, playAt, restoreEchoes(runId));
  });
  if (!dismissals.length) return none;
  const { retired, dismissalIds } = retireUpNextDismissals(dismissals, { now, queueAutoSync, reason: "Rewatch card revived by playback" });
  return { revived: retired, dismissalIds };
}
