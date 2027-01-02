import { state } from "./state.js?v=2.8.0.0.13";
import { sanitizeTitle, slug, showTitleFrom, seasonLabel, normalizePlatformSource } from "./utils.js?v=2.8.0.0.13";
import { hydratePosters } from "./images.js?v=2.8.0.0.13";
import { isWatchedHistoryAction, isMediaSyncing, mediaSyncNoticeHtml } from "./sync.js?v=2.8.0.0.13";
import { seasonsFromShowRecord } from "./explorer.js?v=2.8.0.0.13";
import { savingEpisodeKeysForShow, markSavingEpisodeComplete, hasSavingWatchActionForShow } from "./watch-action.js?v=2.8.0.0.13";
import { mediaDetailRoot } from "./media-detail-context.js?v=2.8.0.0.13";
import { replaceEpisodeCard } from "./rewatch-dialog.js?v=2.8.0.0.13";
import { updateNextSeason } from "./next-season-offers.js?v=2.8.0.0.13";
import { forgetPlaybackProgress, watchSummaryForRows, seasonEpisodeTotal, seasonCardSummary, updateSeasonCardSummary, showSeasonSummary, renderEpisodeRowHtml } from "./show-seasons.js?v=2.8.0.0.13";

function liveChangeField(change = {}, camelName, snakeName = camelName) {
  return change[camelName] ?? change[snakeName];
}

function liveEpisodeMatches(episode, { change = {}, row = null, progress = null } = {}) {
  const mediaKey = String(liveChangeField(change, "mediaKey", "media_key") || row?.media_key || progress?.media_key || "");
  const recordId = String(liveChangeField(change, "recordId", "record_id") || row?.id || "");
  if (mediaKey && [episode.watched?.media_key, episode.progress?.media_key].some((value) => String(value || "") === mediaKey)) return true;
  if (recordId && String(episode.watched?.id || "") === recordId) return true;

  const mediaType = String(liveChangeField(change, "mediaType", "media_type") || row?.media_type || progress?.media_type || "").toLowerCase();
  if (mediaType && mediaType !== "episode") return false;
  const season = liveChangeField(change, "season") ?? row?.season ?? progress?.season;
  const episodeNumber = liveChangeField(change, "episode") ?? row?.episode ?? progress?.episode;
  if (season == null || episodeNumber == null || state.activeShowRenderContext?.show?.season_numbering?.translate) return false; // translated: stored numbers, refetched
  if (Number(episode.seasonNumber) !== Number(season) || Number(episode.episodeNumber) !== Number(episodeNumber)) return false;

  const incomingShowTitle = row?.show_title
    || liveChangeField(change, "showTitle", "show_title")
    || (progress?.title ? showTitleFrom(progress.title) : "");
  const activeShowTitle = state.activeShowRenderContext?.show?.title || "";
  return Boolean(incomingShowTitle && activeShowTitle && slug(showTitleFrom(incomingShowTitle)) === slug(showTitleFrom(activeShowTitle)));
}

function liveTimestamp(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function snapshotEpisodeForLive(showEpisodes, target, change, row) {
  const mediaKey = String(
    target.watched?.media_key
      || liveChangeField(change, "mediaKey", "media_key")
      || row?.media_key
      || "",
  );
  const season = liveChangeField(change, "season") ?? row?.season ?? target.seasonNumber;
  const episode = liveChangeField(change, "episode") ?? row?.episode ?? target.episodeNumber;
  const candidates = showEpisodes.filter((candidate) => (
    (mediaKey && String(candidate.media_key || "") === mediaKey)
      || (Number(candidate.season) === Number(season) && Number(candidate.episode) === Number(episode))
  ));
  return candidates.find((candidate) => !isWatchedHistoryAction(candidate)) || candidates[0] || null;
}

function liveWatchedRowShouldBeIgnored(row, snapshot, currentWatched) {
  if (!row || !isWatchedHistoryAction(row) || normalizePlatformSource(row.source) === "plembfin") return false;

  // A provider watched row must not replace a newer unwatch tombstone. It also
  // must not replace a current Plekt watch with an older/same-date echo,
  // because that changes the displayed source and can move the watch date.
  const comparison = snapshot && !isWatchedHistoryAction(snapshot)
    ? snapshot
    : normalizePlatformSource(currentWatched?.source) === "plembfin"
      ? currentWatched
      : null;
  if (!comparison) return false;
  const incomingTime = liveTimestamp(row.watched_at);
  const comparisonTime = liveTimestamp(comparison.watched_at);
  return incomingTime == null || comparisonTime == null || incomingTime <= comparisonTime;
}

function updateLiveShowSummaryDom(root, current, changedSeasonNumber) {
  if (!root?.querySelector) return;
  const show = current?.show || {};
  const tmdbData = current?.tmdbData || null;
  const seasonDetailsByNumber = current?.seasonDetailsByNumber || new Map();
  const showTitle = sanitizeTitle(show.title) || "Unknown Show";
  const seasonsMap = seasonsFromShowRecord(show);
  const tmdbSeasons = Array.isArray(tmdbData?.seasons) ? tmdbData.seasons : [];
  const seasonRecord = tmdbSeasons.find((season) => Number(season.season_number) === Number(changedSeasonNumber))
    || (seasonsMap.get(Number(changedSeasonNumber)) && {
      season_number: Number(changedSeasonNumber),
      episode_count: seasonsMap.get(Number(changedSeasonNumber)).length,
      name: seasonLabel(Number(changedSeasonNumber)),
    })
    || { season_number: Number(changedSeasonNumber), episode_count: 0 };
  const seasonEpisodes = state.showModalEpisodes.filter((episode) => Number(episode.seasonNumber) === Number(changedSeasonNumber));
  const summary = showSeasonSummary(Number(changedSeasonNumber), seasonEpisodes, seasonRecord, showTitle, tmdbData, seasonDetailsByNumber);
  const seasonBlock = root.querySelector(`#showSeason${Number(changedSeasonNumber)}`);
  const seasonRemoving = seasonEpisodes.some((episode) => episode.watched && state.savingUnwatchIds.has(episode.watched.id));
  const seasonLabelElement = seasonBlock?.querySelector(".show-season-label");
  if (seasonLabelElement && !seasonRemoving) {
    const watchCount = summary.totalWatches > summary.watchedInSeason ? ` · ${summary.totalWatches} actual watches` : "";
    seasonLabelElement.textContent = `${summary.watchedInSeason} of ${summary.seasonTotal || "?"} episodes watched${watchCount}`;
  }

  const accordion = root.querySelector(`[data-season-accordion="${Number(changedSeasonNumber)}"]`)?.closest(".season-accordion");
  if (accordion) {
    const nextCell = accordion.querySelector(".season-row-next");
    updateSeasonCardSummary(accordion, seasonCardSummary(summary.seasonTotal, summary.watchedInSeason, summary.totalWatches, "", !current.loading && summary.seasonTotal === 0));
    if (nextCell) nextCell.textContent = summary.nextAiringText || "";
  }

  const regularEpisodes = state.showModalEpisodes.filter((episode) => Number(episode.seasonNumber) > 0);
  const regularSeasons = tmdbSeasons.filter((season) => Number(season.season_number) > 0);
  const watchedEpisodes = regularEpisodes.filter((episode) => episode.watched);
  const metadataEpisodeCount = regularSeasons.reduce((total, season) => total + Number(season.episode_count || 0), 0);
  const totalCount = Math.max(regularEpisodes.length, metadataEpisodeCount, watchedEpisodes.length, 1);
  const watchedCount = watchedEpisodes.length;
  const totalWatches = watchSummaryForRows(regularEpisodes).totalWatches;
  const watchHistoryLabel = totalWatches > watchedCount ? ` · ${totalWatches} actual watches` : "";
  const progressPercent = Math.max(0, Math.min(100, Math.round((watchedCount / totalCount) * 100)));
  const progressSection = root.querySelector(".immersive-meta .progress-section");
  const watchTotal = progressSection?.querySelector("[data-show-watch-total]");
  const completion = progressSection?.querySelector("[data-show-watch-completion]");
  if (watchTotal) watchTotal.textContent = `${watchedCount} of ${totalCount} episodes watched${watchHistoryLabel}`;
  if (completion) completion.textContent = `${progressPercent}% complete`;
  const progressFill = progressSection?.querySelector(".progress-bar-fill");
  if (progressFill) progressFill.style.width = `${progressPercent}%`;
}

function episodeIsUnreleasedForWatchControl(episode) {
  if (episode?.watched || !episode?.airDate) return false;
  const parts = String(episode.airDate).split("-");
  if (parts.length !== 3) return false;
  const air = new Date(parts[0], parts[1] - 1, parts[2]);
  return !Number.isNaN(air.getTime()) && air > new Date();
}

// Keep the mounted action controls in step with the episode objects patched by
// SSE. This deliberately mutates only existing controls; it must not call
// renderShowModalContent, which would replace the season accordion and reset
// the user's scroll/artwork state while a bulk save is in flight.
export function syncShowModalWatchActionControls() {
  const current = state.activeShowRenderContext;
  const root = mediaDetailRoot();
  if (!current?.show || !root || current.watchHistoryLoading) return false;
  const actionRoot = typeof document?.getElementById === "function"
    ? document.getElementById("mediaDetailActions") || root
    : root;

  const episodes = Array.isArray(state.showModalEpisodes) ? state.showModalEpisodes : [];
  const showTitle = sanitizeTitle(current.show.title) || "Unknown Show";
  const savingEpisodeKeys = savingEpisodeKeysForShow(showTitle);
  const showBusy = savingEpisodeKeys.size > 0 || hasSavingWatchActionForShow(showTitle);
  const showRemoving = episodes.some((episode) => episode.watched && state.savingUnwatchIds.has(episode.watched.id));
  const syncingEpisodeKeys = new Set(episodes
    .filter((episode) => isMediaSyncing(episode.watched || episode))
    .map((episode) => episode.key));
  const showSyncing = syncingEpisodeKeys.size > 0;
  const regularEpisodes = episodes.filter((episode) => Number(episode.seasonNumber) > 0);
  const regularSeasons = (Array.isArray(current.tmdbData?.seasons) ? current.tmdbData.seasons : [])
    .filter((season) => Number(season.season_number) > 0);
  const episodeByKey = new Map(episodes.map((episode) => [String(episode.key || ""), episode]));
  const episodesBySeason = new Map();
  for (const episode of episodes) {
    const seasonNumber = Number(episode.seasonNumber);
    const seasonEpisodes = episodesBySeason.get(seasonNumber) || [];
    seasonEpisodes.push(episode);
    episodesBySeason.set(seasonNumber, seasonEpisodes);
  }
  const metadataEpisodeCount = regularSeasons.reduce((total, season) => total + Number(season.episode_count || 0), 0);
  const watchedCount = regularEpisodes.filter((episode) => episode.watched).length;
  const hasPotentialUnwatchedEpisodes = regularEpisodes.some((episode) => (
    !episode.watched && !episodeIsUnreleasedForWatchControl(episode)
  )) || watchedCount < metadataEpisodeCount;
  const canStartShowWatch = episodes.length > 0 || metadataEpisodeCount > 0;

  const showButton = actionRoot.querySelector?.('[data-watch-scope="show"]');
  if (showButton) {
    showButton.disabled = !canStartShowWatch || showBusy || showRemoving || showSyncing || !hasPotentialUnwatchedEpisodes;
    showButton.hidden = !hasPotentialUnwatchedEpisodes;
    const label = showButton.querySelector?.("span");
    if (label) label.textContent = showSyncing ? "Syncing…" : showBusy ? "Saving..." : "Mark watched";
  }

  const showUnwatchButton = actionRoot.querySelector?.('[data-unwatch-kind="show"]');
  if (showUnwatchButton) {
    showUnwatchButton.disabled = showBusy || showRemoving || showSyncing;
    const label = showUnwatchButton.querySelector?.("span");
    if (label) label.textContent = showSyncing ? "Syncing…" : showRemoving ? "Unwatching…" : "Mark unwatched";
  }

  const seasonMetadataByNumber = new Map(
    (Array.isArray(current.tmdbData?.seasons) ? current.tmdbData.seasons : [])
      .map((season) => [Number(season.season_number), season]),
  );
  const seasonStateCache = new Map();
  const seasonDisplayState = (seasonNumber) => {
    if (seasonStateCache.has(seasonNumber)) return seasonStateCache.get(seasonNumber);
    const seasonEpisodes = episodesBySeason.get(seasonNumber) || [];
    const seasonUnwatched = seasonEpisodes.filter((episode) => (
      !episode.watched && !episodeIsUnreleasedForWatchControl(episode)
    ));
    const seasonUnreleased = seasonEpisodes.filter((episode) => (
      !episode.watched && episodeIsUnreleasedForWatchControl(episode)
    ));
    const seasonBusy = hasSavingWatchActionForShow(showTitle, seasonNumber)
      || seasonEpisodes.some((episode) => savingEpisodeKeys.has(episode.key));
    const seasonSyncing = seasonEpisodes.some((episode) => syncingEpisodeKeys.has(episode.key));
    const seasonRemoving = seasonEpisodes.some((episode) => episode.watched && state.savingUnwatchIds.has(episode.watched.id));
    const watchedInSeason = seasonEpisodes.filter((episode) => episode.watched).length;
    const totalWatches = watchSummaryForRows(seasonEpisodes).totalWatches;
    const metadataTotal = Number(seasonMetadataByNumber.get(seasonNumber)?.episode_count || 0);
    const seasonTotal = seasonEpisodes.length || metadataTotal;
    const normalLabel = `${watchedInSeason} of ${seasonTotal || "?"} episodes watched${totalWatches > watchedInSeason ? ` · ${totalWatches} actual watches` : ""}`;
    const cardTotal = seasonEpisodeTotal(seasonNumber, seasonEpisodes, seasonMetadataByNumber.get(seasonNumber) || {}, current.seasonDetailsByNumber);
    const status = seasonSyncing ? "Syncing…" : seasonBusy ? "Saving…" : seasonRemoving ? "Removing…" : "";
    const cardSummary = seasonCardSummary(cardTotal, watchedInSeason, totalWatches, status, !current.loading && cardTotal === 0);
    const result = { seasonEpisodes, seasonUnwatched, seasonUnreleased, seasonBusy, seasonRemoving, seasonSyncing, normalLabel, cardSummary };
    seasonStateCache.set(seasonNumber, result);
    return result;
  };

  // Update both the mounted season panel and collapsed season rows. The latter
  // have no season button until expanded, so relying only on the action button
  // left their stale watched count and omitted the saving pulse entirely.
  root.querySelectorAll?.("[data-season-accordion]").forEach((trigger) => {
    const seasonNumber = Number(trigger.dataset?.seasonAccordion);
    const season = seasonDisplayState(seasonNumber);
    const accordion = trigger.closest?.(".season-accordion");
    if (!accordion) return;
    updateSeasonCardSummary(accordion, season.cardSummary);
    accordion.classList.toggle("is-saving", season.seasonBusy || season.seasonRemoving || season.seasonSyncing);
    if (season.seasonBusy || season.seasonRemoving || season.seasonSyncing) accordion.setAttribute("aria-busy", "true");
    else accordion.removeAttribute("aria-busy");
  });

  root.querySelectorAll?.('[data-watch-scope="season"]').forEach((button) => {
    const seasonNumber = Number(button.dataset?.seasonNumber);
    const season = seasonDisplayState(seasonNumber);
    button.disabled = !season.seasonEpisodes.length || season.seasonBusy || season.seasonRemoving || season.seasonSyncing;
    button.textContent = season.seasonSyncing ? "Syncing…" : season.seasonBusy ? "Saving…" : season.seasonUnwatched.length || season.seasonUnreleased.length ? "Mark season watched" : "Resync season";
    button.title = season.seasonUnreleased.length
      ? "Some episodes are unreleased and will require confirmation"
      : season.seasonUnwatched.length ? "" : "Re-push this season's watched state to Plex, Emby, Jellyfin & Trakt";

    const seasonBlock = button.closest?.(".show-season-block");
    const seasonLabel = seasonBlock?.querySelector?.(".show-season-label");
    if (seasonLabel) seasonLabel.textContent = season.seasonSyncing ? "Syncing…" : season.seasonBusy ? "Saving…" : season.seasonRemoving ? "Removing…" : season.normalLabel;
    const accordion = seasonBlock?.closest?.(".season-accordion");
    if (accordion) {
      accordion.classList.toggle("is-saving", season.seasonBusy || season.seasonRemoving || season.seasonSyncing);
      if (season.seasonBusy || season.seasonRemoving || season.seasonSyncing) accordion.setAttribute("aria-busy", "true");
      else accordion.removeAttribute("aria-busy");
    }
  });

  root.querySelectorAll?.("[data-immersive-episode-key]").forEach((article) => {
    const episode = episodeByKey.get(String(article.dataset.immersiveEpisodeKey || ""));
    if (!episode) return;
    const syncing = syncingEpisodeKeys.has(episode.key);
    const episodeBusy = savingEpisodeKeys.has(episode.key);
    const episodeUnwatching = Boolean(episode.watched && state.savingUnwatchIds.has(episode.watched.id));
    article.classList.toggle("is-syncing", syncing);
    if (syncing) article.setAttribute("aria-busy", "true");
    else if (!episodeBusy && !episodeUnwatching) article.removeAttribute("aria-busy");
    article.querySelectorAll?.('[data-watch-scope="episode"], [data-unwatch-kind="episode"]').forEach((button) => {
      button.disabled = syncing || episodeBusy || episodeUnwatching;
      if (syncing) button.title = "This episode is syncing; watch changes are paused until it completes.";
      else button.removeAttribute("title");
    });
  });

  const notice = root.querySelector?.("[data-media-detail-sync-notice]");
  if (showSyncing && !notice) {
    const page = root.querySelector?.(".media-detail-page");
    page?.insertAdjacentHTML("afterbegin", mediaSyncNoticeHtml(episodes.map((episode) => episode.watched || episode), "this show"));
  } else if (!showSyncing) {
    notice?.remove();
  }

  return true;
}

function patchShowModalEpisodeNode(target, { savingEpisodeKeys = null } = {}) {
  const current = state.activeShowRenderContext;
  const root = mediaDetailRoot();
  if (!current?.show || !root || !target) return false;
  const currentNode = [...(root.querySelectorAll?.("[data-immersive-episode-key]") || [])]
    .find((node) => node.dataset.immersiveEpisodeKey === target.key);
  if (!currentNode) return false;

  const showTitle = sanitizeTitle(current.show.title) || "Unknown Show";
  const tvSeerrTmdbId = current.tmdbData?.id || current.show.tmdb_id || "";
  const tvSeerrStatus = state.seerrMediaStatusCache.get(`tv:${tvSeerrTmdbId}`) || {};
  const isUnreleased = (episode) => {
    if (episode.watched || !episode.airDate) return false;
    const parts = String(episode.airDate).split("-");
    if (parts.length !== 3) return false;
    const air = new Date(parts[0], parts[1] - 1, parts[2]);
    return !Number.isNaN(air.getTime()) && air > new Date();
  };
  const template = document.createElement("template");
  template.innerHTML = renderEpisodeRowHtml(target, {
    showTitle,
    tvSeerrTmdbId,
    tvSeerrStatus,
    savingEpisodeKeys: savingEpisodeKeys || savingEpisodeKeysForShow(showTitle),
    isUnreleased,
    loading: Boolean(current.loading),
    hideSpoilers: state.hideEpisodeSpoilers,
    watchHistoryLoading: Boolean(current.watchHistoryLoading),
  }).trim();
  const replacement = template.content.firstElementChild;
  if (!replacement) return false;

  // The live row contains the watch metadata and action controls, but most
  // SSE changes do not change the episode artwork. Keep the mounted image
  // node when its source is unchanged; replacing it would make the browser
  // reconsider lazy loading and can flash or re-request the poster while the
  // rest of the page is correctly staying in place.
  const currentArtwork = currentNode.querySelector?.(".episode-thumb");
  const replacementArtwork = replacement.querySelector?.(".episode-thumb");
  const sameArtwork = currentArtwork?.tagName === "IMG"
    && replacementArtwork?.tagName === "IMG"
    && String(currentArtwork.getAttribute("src") || "") === String(replacementArtwork.getAttribute("src") || "")
    && String(currentArtwork.getAttribute("data-fallback") || "") === String(replacementArtwork.getAttribute("data-fallback") || "");
  if (sameArtwork) replacementArtwork.replaceWith(currentArtwork);
  replaceEpisodeCard(currentNode, replacement);
  if (!sameArtwork) hydratePosters(replacement);
  return true;
}

// Repaint only the episode articles covered by an in-flight manual action.
// This is intentionally separate from renderShowModalContent: replacing the
// full season accordion would discard every other mounted episode and its
// scroll/artwork state while the server-side sync is still in progress.
export function patchShowModalEpisodesSavingState({ episodes = [], saving = true } = {}) {
  const current = state.activeShowRenderContext;
  if (!current?.show || !Array.isArray(state.showModalEpisodes) || !episodes.length) {
    syncShowModalWatchActionControls();
    return false;
  }
  const requestedKeys = new Set(episodes.map((episode) => String(episode?.key || "")).filter(Boolean));
  const targets = state.showModalEpisodes.filter((target) => (
    requestedKeys.has(String(target.key || ""))
      || episodes.some((episode) => (
        Number(target.seasonNumber) === Number(episode?.seasonNumber)
          && Number(target.episodeNumber) === Number(episode?.episodeNumber)
      ))
  ));
  if (!targets.length) {
    syncShowModalWatchActionControls();
    return false;
  }

  const showTitle = sanitizeTitle(current.show.title) || "Unknown Show";
  const activeSavingKeys = savingEpisodeKeysForShow(showTitle);
  if (saving) targets.forEach((target) => activeSavingKeys.add(target.key));
  let patched = 0;
  for (const target of targets) {
    if (patchShowModalEpisodeNode(target, { savingEpisodeKeys: activeSavingKeys })) patched += 1;
  }
  syncShowModalWatchActionControls();
  return patched > 0;
}

// Apply a single SSE item update without calling renderShowModalContent. The
// episode object, its state-history entry, and the one mounted article are
// updated in place; all other episode nodes, artwork requests, and scroll
// positions remain mounted.
export function patchShowModalEpisodeFromLive({ change = {}, row = null, progress = null } = {}) {
  const current = state.activeShowRenderContext;
  if (!current?.show || !Array.isArray(state.showModalEpisodes) || !state.showModalEpisodes.length) return false;
  const target = state.showModalEpisodes.find((episode) => liveEpisodeMatches(episode, { change, row, progress }));
  if (!target) return false;

  const sourceTable = String(liveChangeField(change, "sourceTable", "source_table") || "");
  const progressOnly = sourceTable === "playback_progress";
  const activeShowTitle = sanitizeTitle(current.show.title) || "Unknown Show";
  const currentWatched = target.watched;
  const previousProgressKey = target.progress?.media_key || "";
  const previousMediaKey = String(currentWatched?.media_key || liveChangeField(change, "mediaKey", "media_key") || row?.media_key || "");
  const showEpisodes = Array.isArray(current.show.episodes) ? [...current.show.episodes] : [];
  const snapshotEpisode = snapshotEpisodeForLive(showEpisodes, target, change, row);
  const ignoredWatchedRow = liveWatchedRowShouldBeIgnored(row, snapshotEpisode, currentWatched);
  const acceptedWatchedRow = row && isWatchedHistoryAction(row) && !ignoredWatchedRow
    ? row
    : ignoredWatchedRow && normalizePlatformSource(currentWatched?.source) === "plembfin"
      ? currentWatched
      : null;
  if (!progressOnly) target.watched = acceptedWatchedRow;
  if (progressOnly) {
    target.progress = progress && Number(progress.progress || 0) > 0 ? progress : null;
  } else if (target.watched || progress) {
    // The server sends a position for a watched episode only while it is being rewatched.
    target.progress = Number(progress?.progress || 0) > 0 ? progress : null;
  }
  if (previousProgressKey && !target.progress) forgetPlaybackProgress(previousProgressKey);

  const existingIndex = showEpisodes.findIndex((episode) => (
    (previousMediaKey && String(episode.media_key || "") === previousMediaKey)
      || (Number(episode.season) === Number(target.seasonNumber) && Number(episode.episode) === Number(target.episodeNumber))
  ));
  if (target.watched) {
    if (existingIndex >= 0) showEpisodes[existingIndex] = target.watched;
    else showEpisodes.push(target.watched);
  } else if (ignoredWatchedRow) {
    // Leave the current tombstone in place. If a rematch changed its media key
    // but the episode coordinates still identify it, preserve that tombstone
    // rather than allowing the provider row to reintroduce the episode.
    if (existingIndex < 0 && snapshotEpisode && !isWatchedHistoryAction(snapshotEpisode)) showEpisodes.push(snapshotEpisode);
  } else if (existingIndex >= 0 && sourceTable === "watch_history") {
    // Keep the unwatch transition in the local show snapshot. It is a
    // tombstone, not a visible watched episode, but mergeShowWithLoadedHistory
    // needs it to prevent the older watched row in state.history from being
    // reintroduced by the next silent refresh.
    showEpisodes[existingIndex] = row || {
      ...showEpisodes[existingIndex],
      sync_action: "unwatched",
      syncAction: "unwatched",
    };
  } else if (row && sourceTable === "watch_history") {
    // A provider can report the unwatch under a rematched media key. Match by
    // season/episode above when possible; if the current snapshot did not
    // contain the old row, retain the tombstone so a later history merge still
    // cannot resurrect a stale watched alias.
    showEpisodes.push(row);
  }
  current.show = { ...current.show, episodes: showEpisodes };

  if (!progressOnly && row && isWatchedHistoryAction(row) && !ignoredWatchedRow) {
    markSavingEpisodeComplete(activeShowTitle, target.key);
  }

  // Keep the lightweight show summary in step with the detail context. This
  // matters after a local unwatch: a later navigation can otherwise seed the
  // modal from state.showsRaw, re-introduce the stale watched episode, and then
  // merge the fresh history snapshot without ever seeing an unwatched row.
  if (sourceTable === "watch_history" && Array.isArray(state.showsRaw)) {
    const activeShowTitle = slug(showTitleFrom(current.show.title || ""));
    const showIndex = state.showsRaw.findIndex((show) => (
      (current.show.tmdb_id && String(show.tmdb_id || "") === String(current.show.tmdb_id))
        || (current.show.tvdb_id && String(show.tvdb_id || "") === String(current.show.tvdb_id))
        || (activeShowTitle && slug(showTitleFrom(show.title || "")) === activeShowTitle)
    ));
    if (showIndex >= 0) {
      const summaryShow = state.showsRaw[showIndex];
      const summaryEpisodes = Array.isArray(summaryShow.episodes) ? [...summaryShow.episodes] : [];
      const summaryIndex = summaryEpisodes.findIndex((episode) => (
        (previousMediaKey && String(episode.media_key || "") === previousMediaKey)
          || (Number(episode.season) === Number(target.seasonNumber) && Number(episode.episode) === Number(target.episodeNumber))
      ));
      if (target.watched) {
        if (summaryIndex >= 0) summaryEpisodes[summaryIndex] = target.watched;
        else summaryEpisodes.push(target.watched);
      } else if (ignoredWatchedRow) {
        if (summaryIndex < 0 && snapshotEpisode && !isWatchedHistoryAction(snapshotEpisode)) summaryEpisodes.push(snapshotEpisode);
      } else if (summaryIndex >= 0) {
        summaryEpisodes[summaryIndex] = row || {
          ...summaryEpisodes[summaryIndex],
          sync_action: "unwatched",
          syncAction: "unwatched",
        };
      } else if (row) {
        summaryEpisodes.push(row);
      }
      state.showsRaw[showIndex] = { ...summaryShow, episodes: summaryEpisodes };
    }
  }

  const root = mediaDetailRoot();
  patchShowModalEpisodeNode(target);
  if (root) updateLiveShowSummaryDom(root, current, target.seasonNumber);
  if (!progressOnly) updateNextSeason(current.tmdbData?.id || current.show.tmdb_id, state.showModalEpisodes);
  syncShowModalWatchActionControls();
  return true;
}
