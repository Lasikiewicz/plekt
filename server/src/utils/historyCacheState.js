import { createPerUserState } from "./perUserState.js";
import { rewatchRecentExclusion } from "./recentWatchedRewatch.js";

// Every history-derived cache belongs to one user's data folder. Each user has
// its own data-version counter, so a slot keyed only by the version let the
// admin and an added user at the same number read each other's rows (app audit,
// 5 November 2026). Functions take this object once at their start, so a build
// that yields still stores its result for the user it was built for.
const HISTORY_CACHE_RESIDENT_USERS = 8;
export const historyCaches = createPerUserState(() => ({
  historyCache: { version: null, rows: [] },
  // History pages return episode rows, but each row also needs the canonical
  // artwork and series identity from its show. Build that lookup once per
  // history generation instead of regrouping the entire episode library for
  // every page, filter, or pagination request.
  historyArtworkCache: { version: null, byId: null, byMediaKey: null, byCoordinate: null },
  historyArtworkBuilds: new Map(),
  showCache: { version: null, shows: [] },
  detailEpisodes: null,
  historyPreviewCache: { version: null, rows: new Map() },
  historyPreviewBuilds: new Map(),
  // The includeScheduledLibraryHistory variant returns a different show set, so it
  // needs its own slot. Without one it was recomputed from the full watch history
  // on every call - the Upcoming calendar asks for it once per month requested.
  scheduledShowCache: { version: null, shows: [] },
  movieCache: { version: null, rows: null },
  movieSummaryCache: { version: null, rows: null },
  statsCache: { version: null, stats: null },
  // A cache invalidation can wake several API requests at once (for example while
  // a Plex season notification is updating sibling episodes). Keep one rebuild in
  // flight per show-set variant so those requests share the expensive synchronous
  // per-show work instead of multiplying it and starving the HTTP health check.
  showCacheBuilds: new Map(),
}), { maxEntries: HISTORY_CACHE_RESIDENT_USERS });

// Chooses which deduped episode rows the dashboard history preview sends.
//
// The TV Shows "Recently watched" rail folds consecutive episodes of one show
// into a single run card in posters-only mode. A fixed window of the newest
// episodes therefore collapses to one card after a long binge, so the preview
// keeps scanning until it has enough runs to fill the rail, while capping the
// entries sent for each run to keep the payload small.

// Matches getRowFitLimit() for the dashboard history rows in
// public/modules/dashboard.js.
const TV_PREVIEW_MIN_RUNS = 24;
// Episodes sent per run beyond the base window; a full-card row shows at most
// this many cards, so the first run still fills it.
const TV_PREVIEW_RUN_ENTRY_CAP = 24;

function previewShowName(title) {
  const text = String(title || "").trim();
  const seasonMatch = text.match(/^(.*?)(?:\s+-\s+S\d{1,2}E\d{1,2})(?:\s+-\s+.*)?$/i);
  if (seasonMatch?.[1]) return seasonMatch[1].trim();
  const alternateMatch = text.match(/^(.*?)(?:\s+-\s+Season\s+\d+.*)$/i);
  if (alternateMatch?.[1]) return alternateMatch[1].trim();
  return text.split(" - ")[0].trim();
}

// Mirrors runShowKey() in public/modules/dashboard-modern.js.
function previewRunShowKey(row = {}) {
  const id = row.show_tmdb_id || row.show_tvdb_id;
  if (id) return `id:${id}`;
  const title = String(row.show_title || previewShowName(row.title) || "").trim().toLowerCase();
  return title ? `title:${title}` : "";
}

// rows: deduped episode rows in any order. Returns the rows to send, newest
// first. Every row of the newest `limit` is kept (the previous fixed window);
// past that, each run keeps at most TV_PREVIEW_RUN_ENTRY_CAP entries and the
// scan stops once TV_PREVIEW_MIN_RUNS runs are complete. When a run has more
// episodes than were sent, its newest row carries `run_episode_total` so the
// run badge still shows the real length of the run.
// Shows with an active rewatch run that has no completed or part-watched episode
// yet are left out (recentWatchedRewatch.js): their history rows do not count.
export function selectTvPreviewRows(rows = [], limit = 120, {
  minRuns = TV_PREVIEW_MIN_RUNS,
  runEntryCap = TV_PREVIEW_RUN_ENTRY_CAP,
  keyFor = previewRunShowKey,
  exclude = rewatchRecentExclusion({ showTitleOf: (row) => previewShowName(row.show_title || row.title) }),
} = {}) {
  const visible = exclude ? rows.filter((row) => !exclude(row)) : rows;
  const newestFirst = [...visible].sort((a, b) => String(b.watched_at || "").localeCompare(String(a.watched_at || "")));
  const selected = [];
  let run = null;
  let runCount = 0;
  const closeRun = () => {
    if (run && run.total > run.sent) run.head.run_episode_total = run.total;
  };
  for (const row of newestFirst) {
    const key = keyFor(row);
    const continuesRun = Boolean(run && key && run.key === key);
    if (!continuesRun) {
      if (runCount >= minRuns && selected.length >= limit) break;
      closeRun();
      run = { key, head: null, total: 0, sent: 0 };
      runCount += 1;
    }
    run.total += 1;
    if (selected.length < limit || run.sent < runEntryCap) {
      const copy = { ...row };
      if (!run.head) run.head = copy;
      run.sent += 1;
      selected.push(copy);
    }
  }
  closeRun();
  return selected;
}
