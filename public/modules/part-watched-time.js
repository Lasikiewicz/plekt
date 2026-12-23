// The moment an item was last part watched, offered as a watched date in the
// Watched dialog and as "Mark watched at that time instead" in Clear progress.
import { state } from "./state.js?v=2.7.1.0.3";
import { escapeHtml, formatDate } from "./utils.js?v=2.7.1.0.3";
import { buildAuthHeaders } from "./auth.js?v=2.7.1.0.3";
import { WATCH_ROUTE_MODULES, lazyExport } from "./route-modules.js?v=2.7.1.0.3";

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

export async function markWatchedWhenPartWatched(action) {
  state.pendingWatchAction = action;
  await applyWatchDateChoice("last_played");
}

const sameMovie = (row, movie) => row?.media_type === "movie" && [["tmdb_id", movie.tmdbId], ["imdb_id", movie.imdbId], ["tvdb_id", movie.tvdbId]]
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
