// The red X beside "N% watched" on a TV Show episode card. It runs the same
// clear as the Up Next card: confirm, then POST /api/playback-progress/unwatch.
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, episodeCode, openConfirmDialog } from "./utils.js?v=2.8.0.0.13";
import { authHeaders, setMessage } from "./media-detail-context.js?v=2.8.0.0.13";
import { forgetPlaybackProgress } from "./show-seasons.js?v=2.8.0.0.13";
import { patchShowModalEpisodeFromLive } from "./show-live-updates.js?v=2.8.0.0.13";
import { PART_WATCHED_ALTERNATE, clearProgressBody, markWatchedWhenPartWatched, partWatchedAt, partWatchedClearOptions } from "./part-watched-time.js?v=2.8.0.0.13";
import { WATCH_ROUTE_MODULES, lazyExport } from "./route-modules.js?v=2.8.0.0.13";

const watchActionFromButton = lazyExport("watch-action", "watchActionFromButton", WATCH_ROUTE_MODULES);

const findEpisode = (key) => (state.showModalEpisodes || []).find((episode) => String(episode.key) === String(key)) || null;

export async function clearEpisodeProgress(button, { confirm = openConfirmDialog, request = fetch } = {}) {
  const episode = findEpisode(button.dataset.clearEpisodeProgress);
  const progress = episode?.progress;
  if (!progress?.media_key || button.disabled) return false;
  const code = episodeCode(episode.seasonNumber, episode.episodeNumber);
  const name = `${code} ${episode.title}`;
  const confirmed = await confirm({
    title: "Clear progress",
    mediaHtml: `<div class="confirm-modal-media-info"><span class="confirm-modal-media-title">${escapeHtml(episode.showTitle || "")}</span><span class="confirm-modal-media-meta"><span>${escapeHtml(name)}</span><span>${Math.round(Number(progress.progress || 0))}% watched</span></span></div>`,
    body: clearProgressBody({ kind: "episode", watchedBefore: Boolean(episode.watched), rewatchRun: progress.rewatch_run === true }),
    confirmLabel: "Clear progress",
    danger: true,
    ...partWatchedClearOptions(partWatchedAt(progress)),
  });
  if (!confirmed) return false;
  if (confirmed === PART_WATCHED_ALTERNATE) {
    try {
      const action = await watchActionFromButton({ dataset: { watchScope: "episode", episodeKey: episode.key } });
      if (!action?.lastPlayedAt) throw new Error("The part watched time is no longer available.");
      await markWatchedWhenPartWatched(action);
      return true;
    } catch (error) {
      setMessage(`Failed to mark "${name}" watched: ${error.message}`, "error");
      return false;
    }
  }

  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    // The saved row's own numbers and show ids, not the displayed ones: the
    // page can show a different episode order from the one that was stored.
    const response = await request("/api/playback-progress/unwatch", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        media_key: progress.media_key,
        media_type: "episode",
        title: progress.title || episode.title,
        show_title: episode.showTitle || "",
        tmdb_id: progress.tmdb_id || "",
        imdb_id: progress.imdb_id || "",
        tvdb_id: progress.tvdb_id || "",
        season: progress.season ?? "",
        episode: progress.episode ?? "",
        provider_items: progress.provider_items || {},
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    forgetPlaybackProgress(progress.media_key);
    patchShowModalEpisodeFromLive({ change: { mediaKey: progress.media_key, sourceTable: "playback_progress" } });
    setMessage(body.queued
      ? `Progress cleared for "${name}"; unwatched sync queued until the current blocking operation completes`
      : `Progress cleared for "${name}"`, "success");
    return true;
  } catch (error) {
    setMessage(`Failed to clear progress for "${name}": ${error.message}`, "error");
    return false;
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

if (typeof document !== "undefined" && !globalThis.__plektEpisodeProgressClearWired) {
  globalThis.__plektEpisodeProgressClearWired = true;
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-clear-episode-progress]");
    if (!button) return;
    event.preventDefault();
    void clearEpisodeProgress(button);
  });
}
