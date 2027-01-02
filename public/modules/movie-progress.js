// Part watched progress on a movie page: the bar, its clear button, and
// keeping it current while the page is open. The server decides what still
// counts as part watched (server/src/utils/titlePartWatched.js).
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, computeProgress, formatDate, formatRemainingDuration, openConfirmDialog } from "./utils.js?v=2.8.0.0.13";
import { authHeaders, setMessage } from "./media-detail-context.js?v=2.8.0.0.13";
import { PART_WATCHED_ALTERNATE, clearProgressBody, markWatchedWhenPartWatched, partWatchedAt, partWatchedClearOptions, sameMovie } from "./part-watched-time.js?v=2.8.0.0.13";

const PROGRESS_CLEAR_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

// The open movie page: { isCurrent(), progress(), movie(), refresh() }.
let page = null;
let refreshing = null;
let refreshQueued = false;

export function bindMovieProgressPage(next) {
  page = next;
}

const percentOf = (row) => (Number(row?.duration_ms) > 0
  ? computeProgress(row.position_ms, row.duration_ms)
  : Math.max(0, Math.min(100, Math.round(Number(row?.progress || 0)))));

// What is already known, so the first paint is right and nothing moves later:
// the open page's own row when the same movie is drawn again, else the
// dashboard card's row.
export function knownMovieProgress(movie = {}) {
  if (movie.tmdbId && page?.progress && String(page.movie().tmdbId || "") === String(movie.tmdbId)) return page.progress();
  const row = (state.upNextItems || []).find((item) => item.queue_kind === "resume" && sameMovie(item, movie));
  return row && percentOf(row) > 0 ? row : null;
}

function progressHtml(row) {
  const percent = Math.max(1, percentOf(row));
  const lastWatched = partWatchedAt(row);
  const details = [
    formatRemainingDuration(row.position_ms, row.duration_ms),
    lastWatched ? `Last watched ${formatDate(lastWatched)}` : "",
  ].filter(Boolean);
  return `
    <div class="episode-progress-inline">
      <div class="episode-progress-track"><div class="episode-progress-fill" style="width: ${percent}%;"></div></div>
      <span>${percent}% watched</span>
      <button class="episode-progress-clear" type="button" data-clear-movie-progress title="Clear progress" aria-label="${escapeAttribute(`Clear progress for ${row.title || "this movie"}`)}">${PROGRESS_CLEAR_ICON}</button>
    </div>
    ${details.length ? `<div class="movie-progress-details">${details.map((detail) => `<span>${escapeHtml(detail)}</span>`).join("")}</div>` : ""}`;
}

const UNWATCHED_HTML = `
    <div class="progress-label-row">
      <span>Unwatched (local archive)</span>
      <span>0% complete</span>
    </div>
    <div class="progress-bar-track">
      <div class="progress-bar-fill" style="width: 0%;"></div>
    </div>`;

// On an unwatched movie the progress takes the place of the empty "Unwatched"
// bar. On a watched one it sits under the earlier watch.
export function movieProgressSlotHtml(row, { watched = false } = {}) {
  const inner = row ? progressHtml(row) : watched ? "" : UNWATCHED_HTML;
  return `<div class="movie-progress-slot" data-movie-progress-slot="${watched ? "watched" : "unwatched"}">${inner}</div>`;
}

export function patchMovieProgressSlot(root, row) {
  const slot = root?.querySelector?.("[data-movie-progress-slot]");
  if (!slot) return false;
  const template = document.createElement("template");
  template.innerHTML = movieProgressSlotHtml(row, { watched: slot.dataset.movieProgressSlot === "watched" });
  slot.replaceWith(template.content.firstElementChild);
  return true;
}

// One request at a time; changes that arrive meanwhile share one more.
export function refreshMovieProgress() {
  if (!page?.isCurrent()) return Promise.resolve();
  if (refreshing) {
    refreshQueued = true;
    return refreshing;
  }
  refreshing = Promise.resolve(page.refresh()).catch(() => {}).finally(() => {
    refreshing = null;
    if (!refreshQueued) return;
    refreshQueued = false;
    return refreshMovieProgress();
  });
  return refreshing;
}

export async function clearMovieProgress(button, { confirm = openConfirmDialog, request = fetch } = {}) {
  const row = page?.isCurrent() ? page.progress() : null;
  if (!row || button.disabled) return false;
  const movie = page.movie();
  const title = row.title || movie.title || "this movie";
  const confirmed = await confirm({
    title: "Clear progress",
    mediaHtml: `<div class="confirm-modal-media-info"><span class="confirm-modal-media-title">${escapeHtml(title)}</span><span class="confirm-modal-media-meta"><span>${percentOf(row)}% watched</span></span></div>`,
    body: clearProgressBody({ kind: "movie", watchedBefore: movie.watched }),
    confirmLabel: "Clear progress",
    danger: true,
    ...partWatchedClearOptions(partWatchedAt(row)),
  });
  if (!confirmed) return false;
  if (confirmed === PART_WATCHED_ALTERNATE) {
    const watched = { tmdbId: movie.tmdbId, title: movie.title || title, posterUrl: movie.posterUrl, releaseDate: movie.releaseDate };
    await markWatchedWhenPartWatched({ scope: "movie", movie: watched, label: `Mark ${watched.title} watched`, showTitle: watched.title, countLabel: "1 movie", lastPlayedAt: partWatchedAt(row) });
    await refreshMovieProgress();
    return true;
  }

  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    const response = await request("/api/playback-progress/unwatch", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        media_key: row.media_key || row.id,
        media_type: "movie",
        title,
        tmdb_id: row.tmdb_id || "",
        imdb_id: row.imdb_id || "",
        tvdb_id: row.tvdb_id || "",
        provider_items: row.provider_items || {},
        watchProvenance: row.watchProvenance || row.watch_provenance,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    if (Array.isArray(state.upNextItems)) state.upNextItems = state.upNextItems.filter((item) => item.queue_kind !== "resume" || !sameMovie(item, movie));
    setMessage(body.queued
      ? `Progress cleared for "${title}"; unwatched sync queued until the current blocking operation completes`
      : `Progress cleared for "${title}"`, "success");
    await refreshMovieProgress();
    return true;
  } catch (error) {
    setMessage(`Failed to clear progress for "${title}": ${error.message}`, "error");
    return false;
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

if (typeof document !== "undefined" && !globalThis.__plektMovieProgressWired) {
  globalThis.__plektMovieProgressWired = true;
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-clear-movie-progress]");
    if (!button) return;
    event.preventDefault();
    void clearMovieProgress(button);
  });
}
