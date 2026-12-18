// Recently watched rule for show rewatch runs (plan/active/show-rewatch, Step 5).
//
// During an active run an episode's state is its run state, not whether a
// watch_history row exists: earlier watches stay in history but do not count for
// the run. A show with an active run is therefore left out of the TV "Recently
// watched" preview until at least one of its run episodes is completed or
// part-watched inside the run. Up Next and the rewatch card are not touched.
// A run that cannot progress (every pending episode is not in the library on any
// of its servers) does not hide its show. Pending episodes are always earlier
// watches, so they have aired; "not in library" uses the Show Detail chip's rule.
import { db } from "../db.js";
import { rewatchShowTitleKey } from "./rewatchShield.js";
import { minResumePositionMs, watchedThresholdPercent } from "./tuning.js";

const activeRunEpisodesStmt = db.prepare(`
  SELECT r.show_key, r.show_title_key, r.started_at, e.season, e.episode, e.status,
    NOT EXISTS (
      SELECT 1 FROM rewatch_targets t
      WHERE t.run_id = e.run_id AND t.episode_key = e.episode_key
        AND NOT ((t.settlement = 'removed' AND t.progress_status = 'skipped')
          OR (t.settlement IS NULL AND t.operation = 'read' AND t.baseline = 'unknown' AND LOWER(t.error) LIKE '%not found%'))
    ) AS not_in_library
  FROM rewatch_runs r JOIN rewatch_episodes e ON e.run_id = r.id
  WHERE r.status = 'active' AND e.status IN ('pending', 'completed')`);
const partWatchedStmt = db.prepare(`
  SELECT title, season, episode, position_ms, progress, updated_at FROM playback_progress
  WHERE media_type = 'episode' AND COALESCE(position_ms, 0) > 0`);

const text = (value) => String(value ?? "").trim();

// Partly watched by Up Next's rule (actionableResume in upNextService.js): resume
// past the minimum position and short of the watched threshold. Both numbers come
// from tuning.js, the same source Up Next reads.
export function isPartlyWatchedResume(resume = {}) {
  return Number(resume.position_ms || 0) >= minResumePositionMs()
    && Number(resume.progress || 0) < watchedThresholdPercent();
}

// Same priority as rewatchShowKey() in rewatchRunner.js: tmdb, tvdb, imdb, then title.
// Preview rows carry the series ids as show_*_id (tmdb_id may be the episode's).
function showKeyOf(row = {}) {
  for (const kind of ["tmdb", "tvdb", "imdb"]) {
    const id = text(row[`show_${kind}_id`]);
    if (id) return `${kind}:${id.toLowerCase()}`;
  }
  return "";
}

function titleKeyOf(title) {
  const key = rewatchShowTitleKey(title);
  return key ? `title:${key}` : "";
}

// Show keys (and title keys, which cover a show whose ids differ between the run
// and the preview row) of active runs with no completed or part-watched episode.
// Runs are read in one query and progress in one query, never per show.
export function rewatchRunsHiddenFromRecent({ showTitleOf = (row) => row.show_title || row.title } = {}) {
  const runs = new Map();
  for (const row of activeRunEpisodesStmt.all()) {
    const run = runs.get(row.show_key) || {
      titleKey: row.show_title_key, startedAt: Number(row.started_at) || 0, pending: [], done: false,
    };
    if (row.status === "completed") run.done = true;
    else run.pending.push(row);
    runs.set(row.show_key, run);
  }
  const hidden = new Set();
  if (!runs.size) return hidden;
  const progress = partWatchedStmt.all();
  for (const [showKey, run] of runs) {
    if (run.done) continue;
    if (!run.pending.some((episode) => !episode.not_in_library)) continue;
    const partWatched = progress.some((resume) => isPartlyWatchedResume(resume) && Number(resume.updated_at) >= run.startedAt
      && titleKeyOf(showTitleOf({ title: resume.title })) === `title:${run.titleKey}`
      && run.pending.some((episode) => episode.season === resume.season && episode.episode === resume.episode));
    if (partWatched) continue;
    hidden.add(showKey);
    hidden.add(`title:${run.titleKey}`);
  }
  return hidden;
}

// Predicate for preview rows (episode rows after show enrichment), or null when
// no run hides anything. A row is excluded when its show key or title key is hidden.
export function rewatchRecentExclusion({ showTitleOf } = {}) {
  const titleOf = showTitleOf || ((row) => row.show_title || row.title);
  const hidden = rewatchRunsHiddenFromRecent({ showTitleOf: titleOf });
  if (!hidden.size) return null;
  return (row) => hidden.has(showKeyOf(row)) || hidden.has(titleKeyOf(titleOf(row)));
}

const activeRunKeysStmt = db.prepare("SELECT show_key, show_title_key FROM rewatch_runs WHERE status = 'active'");

// Now Playing sessions (camelCase, ids under `ids`, title "Show - S01E02") of a show with an
// active run get `rewatch_active: true`, so the Now Playing card can show the rewatch banner.
export function markActiveRewatchSessions(sessions = []) {
  if (!Array.isArray(sessions) || !sessions.length) return sessions;
  const showTitleOf = (row) => text(row.show_title || row.title).replace(/\s+-\s+S\d+E\d+.*$/i, "");
  const rows = sessions.map((session) => ({
    media_type: session?.mediaType || session?.media_type || "",
    title: session?.title || "",
    show_tmdb_id: session?.ids?.tmdb, show_tvdb_id: session?.ids?.tvdb, show_imdb_id: session?.ids?.imdb,
  }));
  const marked = markActiveRewatchRows(rows, { showTitleOf });
  return sessions.map((session, index) => (marked[index]?.rewatch_active ? { ...session, rewatch_active: true } : session));
}

// Dashboard show cards (Up Next, Recently Watched, TV rail): an episode row whose
// show has an active rewatch run gets `rewatch_active: true`. The active runs are
// read in one query per call; other rows come back untouched. Applied at response
// time, never stored in a cache, so a run that starts or stops shows at once.
export function markActiveRewatchRows(rows = [], { showTitleOf = (row) => row.show_title || row.title } = {}) {
  if (!Array.isArray(rows)) return rows;
  const runs = activeRunKeysStmt.all();
  if (!runs.length) return rows;
  const active = new Set();
  for (const run of runs) {
    if (run.show_key) active.add(run.show_key);
    if (run.show_title_key) active.add(`title:${run.show_title_key}`);
  }
  return rows.map((row) => {
    if (!row || String(row.media_type || row.mediaType || "").toLowerCase() !== "episode") return row;
    return active.has(showKeyOf(row)) || active.has(titleKeyOf(showTitleOf(row))) ? { ...row, rewatch_active: true } : row;
  });
}
