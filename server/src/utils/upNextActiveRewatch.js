// Up Next rewatch lane for an active show rewatch (plan/active/show-rewatch,
// Step 5). Pure selection over the run's pending episodes; upNextService.js
// supplies the availability check so this module never imports it.
//
// Decisions used here:
//   28  Season 0 never appears in Up Next (specials stay on Show Detail).
//   7   The run owns the rewatch lane. While a run is active, the automatic
//       rewatchPosition card for the show is suppressed. After Stop or
//       completion it stays suppressed until a genuine playback after the
//       run's end time qualifies for the automatic lane on its own.
import { db } from "../db.js";
import { getActiveRewatchRun, getRewatchRun, listRewatchEpisodes } from "./rewatchState.js";
import { rewatchShowKey } from "./rewatchRunner.js";
import { rewatchResumeRows } from "./rewatchResume.js";
import { rewatchPosition } from "./upNextRewatch.js";
import { recordUpNextDismissal } from "./upNextDismissals.js";
import { isPlayedFlagWatch } from "./watchProvenance.js";
import { isRestoreEcho, restoreEchoes } from "./rewatchCardRevival.js";

const latestRunStmt = db.prepare("SELECT * FROM rewatch_runs WHERE show_key = ? ORDER BY started_at DESC, created_at DESC LIMIT 1");

const text = (value) => String(value ?? "").trim();

// Pending, non-special episodes of the show's active run, in season/episode
// order. Returns an empty list when no run is active.
export function pendingRewatchEpisodes(show) {
  const run = getActiveRewatchRun(rewatchShowKey(show));
  if (!run) return { run: null, episodes: [] };
  const episodes = listRewatchEpisodes(run.id)
    .filter((episode) => episode.status === "pending" && Number(episode.season) > 0)
    .sort((left, right) => left.season - right.season || left.episode - right.episode);
  return { run, episodes };
}

// True while a run is active for the show. The automatic rewatch card is
// suppressed during the run (Decision 7).
export function automaticRewatchSuppressed(show) {
  return Boolean(getActiveRewatchRun(rewatchShowKey(show)));
}

// A play can anchor the automatic lane after a run only when its event time
// (not arrival time) is after the run ended, it is not a Plekt manual mark or
// an app "mark as played" flag (Decision 30 marker; older unmarked rows keep
// their old meaning), and it is not a restore echo. Delayed earlier plays fail
// the time test.
function qualifiesAfterRun(row, endedAt, echoes) {
  const at = Date.parse(row?.watched_at || "");
  if (!Number.isFinite(at) || at <= endedAt) return false;
  if (text(row.source).toLowerCase() === "manual" || isPlayedFlagWatch(row)) return false;
  return !isRestoreEcho(row, at, echoes);
}

// The automatic rewatch position (loose-ends step 20) with Decision 7 applied.
// No run for the show: unchanged. Active run: none (the run owns the lane).
// Ended run: rows that do not qualify still count toward the furthest episode
// watched but cannot be the most recent play, so the lane opens only when a
// qualifying play after the end time puts the viewer behind that frontier.
export function automaticRewatchAfterRun(show, watchedRows = []) {
  const run = latestRunStmt.get(rewatchShowKey(show));
  if (!run) return rewatchPosition(watchedRows);
  if (run.status === "active") return null;
  const endedAt = Number(run.ended_at) || 0;
  const echoes = restoreEchoes(run.id);
  return rewatchPosition(watchedRows.map((row) => (qualifiesAfterRun(row, endedAt, echoes) ? row : { ...row, watched_at: "" })));
}

// Walks the pending episodes in order and returns the first released one that
// resolves to a playable card. The caller supplies:
//   seasonEpisodes(season)        TMDB episode rows for that season
//   resolve(season, tmdbEpisode, true)  card | { covered } | null | undefined
//                                 (the same resolver the automatic card uses; the
//                                 third argument lets it build an episode Plekt
//                                 holds as watched, which every pending one is)
//   released(airDate)             whether the episode has aired
// Episodes that have not aired or are not available are skipped, not treated as
// complete. The run's total never changes (Step 5 UI rule).
// Returns { run, episode, card } for a playable card, { run, episode, covered }
// when a partly watched resume card holds it, or null. Both carry the lane and
// the run id, so a dismissal can be scoped to this run.
export async function activeRewatchCandidate(show, { seasonEpisodes, resolve, released }) {
  const { run, episodes } = pendingRewatchEpisodes(show);
  if (!run) return null;
  const lane = { up_next_lane: "rewatch", rewatch_run_id: run.id };
  // A part-watched pending episode takes the lane (the most recent first), as
  // any resume card does; otherwise the earliest pending episode.
  const resumed = rewatchResumeRows(run).map((row) => row.episodeKey);
  const rank = (episode) => { const index = resumed.indexOf(episode.episode_key); return index < 0 ? resumed.length : index; };
  for (const episode of [...episodes].sort((left, right) => rank(left) - rank(right))) {
    const tmdbEpisode = (seasonEpisodes(episode.season) || [])
      .find((row) => Number(row.episode_number) === episode.episode && released(row.air_date));
    if (!tmdbEpisode) continue;
    const resolved = await resolve(episode.season, tmdbEpisode, true);
    if (!resolved) continue;
    if (resolved.covered) return { run, episode, covered: { ...resolved.covered, ...lane } };
    if (resolved.unplayable) continue;
    return { run, episode, card: { ...resolved, ...lane } };
  }
  return null;
}

// Remove on a rewatch card (Up Next "Remove from up next" with
// dismissal_scope "rewatch"). Plekt-only: it records a dismissal keyed by the
// run id and nothing else. No unwatch, no app progress clearing, no removal
// propagation to media apps, and watch_history is never touched. The companion
// "new" card has no run id, so it stays. A later run gets a new id and shows its
// card again. Returns { status, body } for the route.
export async function dismissRewatchLaneCard(body = {}, { now = Date.now(), refresh = true } = {}) {
  const runId = text(body.rewatch_run_id ?? body.rewatchRunId);
  const run = runId ? getRewatchRun(runId) : null;
  if (!run) return { status: 400, body: { error: "A rewatch card needs its rewatch run" } };
  if (run.status !== "active") return { status: 409, body: { error: "This rewatch has ended. Refresh Up Next.", code: "REWATCH_ENDED" } };
  const dismissalId = recordUpNextDismissal({ ...body, up_next_lane: "rewatch", rewatch_run_id: run.id, dismissal_scope: "rewatch" }, { now, queueAutoSync: false });
  if (refresh) {
    const [{ loadMediaConfig }, { refreshUpNextAfterMutation }] = await Promise.all([import("./configStore.js"), import("./upNextCache.js")]);
    await refreshUpNextAfterMutation(await loadMediaConfig(), "dismissRewatchLaneCard");
  }
  return { status: dismissalId ? 200 : 400, body: { ok: Boolean(dismissalId), dismissalId, rewatchRunId: run.id, clearedResume: false, providerDismissals: [] } };
}
