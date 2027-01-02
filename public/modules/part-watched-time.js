// The moment an item was last part watched, offered as a watched date in the
// Watched dialog and as "Mark watched at that time instead" in Clear progress.
import { state } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, formatDate } from "./utils.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { WATCH_ROUTE_MODULES, lazyExport } from "./route-modules.js?v=2.8.0.0.12";

const applyWatchDateChoice = lazyExport("watch-action", "applyWatchDateChoice", WATCH_ROUTE_MODULES);

export const PART_WATCHED_ALTERNATE = "alternate";

// `updated_at` on a saved position is when the media app reported the playback,
// not when Plekt last synced it. Rows without a real position have no such time.
export function partWatchedAt(row, { now = Date.now() } = {}) {
  if (!row || !(Number(row.position_ms || 0) > 0 || Number(row.progress || 0) > 0)) return 0;
  const raw = row.updated_at;
  const at = Number(raw) || Date.parse(raw || "");
  return Number.isFinite(at) && at > 0 && at <= now + 60_000 ? at : 0;
}

export function partWatchedPickHtml(at, { disabled = false } = {}) {
  if (!at) return "";
  return `
          <button class="watch-date-pick" type="button" data-watch-date-choice="last_played"${disabled ? " disabled" : ""}>
            <span class="watch-date-pick-title">When part watched</span>
            <span class="watch-date-pick-sub">${escapeHtml(formatDate(at))}</span>
          </button>
          `;
}

// Extra options for openConfirmDialog(); it resolves PART_WATCHED_ALTERNATE when this button is chosen.
export function partWatchedClearOptions(at) {
  return at ? {
    note: `When part watched: ${formatDate(at)}`,
    alternateLabel: "Mark watched at that time instead",
  } : {};
}

// What Clear progress asks. A title watched before loses those watches too, so
// the question says so; an active show rewatch only loses the position.
export function clearProgressBody({ kind = "episode", watchedBefore = false, rewatchRun = false } = {}) {
  if (rewatchRun) return "Clear the saved position? The episode stays in your rewatch and your watch history stays.";
  const question = `Mark this ${kind} unwatched and remove it from Resume across connected apps?`;
  return watchedBefore
    ? `${question} You have watched it before: those watches are removed from your history, and it is marked unwatched on your servers, and on Trakt if connected.`
    : question;
}

export async function markWatchedWhenPartWatched(action) {
  state.pendingWatchAction = action;
  await applyWatchDateChoice("last_played");
}

export const sameMovie = (row, movie) => row?.media_type === "movie" && [["tmdb_id", movie.tmdbId], ["imdb_id", movie.imdbId], ["tvdb_id", movie.tvdbId]]
  .some(([key, id]) => id && String(row[key] || "").toLowerCase() === String(id).toLowerCase());

// A movie page does not carry its saved position, so look it up when the dialog opens.
export async function loadMoviePartWatchedAt(movie = {}, { request = fetch } = {}) {
  const known = partWatchedAt((state.upNextItems || []).find((row) => sameMovie(row, movie)));
  if (known) return known;
  try {
    const response = await request("/api/playback-progress?limit=100", { headers: buildAuthHeaders(state.token), cache: "no-store" });
    const body = response.ok ? await response.json() : {};
    return partWatchedAt((body.progress || []).find((row) => sameMovie(row, movie)));
  } catch {
    return 0;
  }
}
