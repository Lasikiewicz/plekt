import crypto from "node:crypto";
import { db, getDataVersion, parseJson, toJson } from "../db.js";
import { resolveDefaultConnectionId } from "./mediaConnectionRepo.js";
import {
  canonicalShowTitleKey,
  canonicalTitleKey,
  findWatchedByAnyMediaKeySync,
  getPlaystateForMediaSync,
  historyShowsWatchedSync,
  idsShareAny,
  mediaKeyFor,
  provenPlaystateAliasProfile,
  seriesIdentityProfilesForShowTitle,
  showTitleNamesSeveralShows,
} from "./dataRepo.js";
import { showKeyFor, getCachedShowProgress } from "./showProgressCache.js";
import { getCachedTmdbExternalIdKind } from "./tmdbGateway.js";
import { getCachedTvdbEpisodeKind } from "./tvdbGateway.js";
import { createPerUserState } from "./perUserState.js";
import { episodeTimingWatchMatch, watchedAtForPlexItem } from "./watchDates.js";
import { episodeRowsAtCoordinate } from "./historyTargetedReads.js";
import { wizardReviewAiredMedia } from "./syncWizardOrderCoordinates.js";
import { namesDifferToRecognise, namesDifferToChange, recognisedTitleKey } from "./mediaRecordIdentity.js";

const EXPLICIT_PLAYED_EVENT_KEYS = new Set([
  "itemmarkplayed",
  "itemmarkedplayed",
  "itemmarkedasplayed",
  "itemplayed",
]);

const selectPendingReviewsStmt = db.prepare(`
  SELECT * FROM manual_watch_reviews
  WHERE status = 'pending'
  ORDER BY created_at DESC, id DESC
`);
const selectManualUnwatchRowsStmt = db.prepare(`
  SELECT title, media_type, show_title, season, episode, imdb_id, tmdb_id, tvdb_id
  FROM watch_history
  WHERE source = 'manual'
    AND sync_action IN ('unwatched', 'unplayed')
`);
const isManualUnwatchRow = (row) => row.source === "manual" && ["unwatched", "unplayed"].includes(row.sync_action);
const selectWatchedEpisodesForTimingStmt = db.prepare(`
  SELECT title, show_title, season, episode, watched_at, sync_action
  FROM watch_history
  WHERE media_type = 'episode'
    AND watched_at IS NOT NULL
    AND COALESCE(NULLIF(LOWER(sync_action), ''), 'watched') = 'watched'
  ORDER BY watched_at DESC
`);
const selectReviewByIdStmt = db.prepare("SELECT * FROM manual_watch_reviews WHERE id = ?");
const selectReviewByMediaKeyStmt = db.prepare("SELECT * FROM manual_watch_reviews WHERE media_key = ?");
const insertReviewStmt = db.prepare(`
  INSERT INTO manual_watch_reviews (
    id, media_key, source, connection_id, server_id, source_item_id, title, media_type, show_title,
    episode_title, season, episode, release_date, observed_watched_at,
    source_fingerprint, media_json, status, decision_mode, created_at,
    updated_at, reviewed_at
  ) VALUES (
    @id, @media_key, @source, @connection_id, @server_id, @source_item_id, @title, @media_type, @show_title,
    @episode_title, @season, @episode, @release_date, @observed_watched_at,
    @source_fingerprint, @media_json, 'pending', NULL, @created_at,
    @updated_at, NULL
  )
`);
const updateReviewStmt = db.prepare(`
  UPDATE manual_watch_reviews
  SET source = @source,
      connection_id = @connection_id,
      server_id = @server_id,
      source_item_id = @source_item_id,
      title = @title,
      media_type = @media_type,
      show_title = @show_title,
      episode_title = @episode_title,
      season = @season,
      episode = @episode,
      release_date = @release_date,
      observed_watched_at = @observed_watched_at,
      source_fingerprint = @source_fingerprint,
      media_json = @media_json,
      -- created_at is the detection time: a repeat report of a waiting review
      -- keeps it, a decided review that comes back is a new detection.
      created_at = CASE WHEN status = 'pending' THEN created_at ELSE @updated_at END,
      status = 'pending',
      decision_mode = NULL,
      updated_at = @updated_at,
      reviewed_at = NULL
  WHERE id = @id
`);
const updateStatusStmt = db.prepare(`
  UPDATE manual_watch_reviews
  SET status = @status, decision_mode = @decision_mode,
      updated_at = @updated_at, reviewed_at = @reviewed_at
  WHERE id = @id
`);

function text(value = "") {
  return String(value ?? "").trim();
}

function compactEventKey(value = "") {
  return text(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isExplicitPlayedMedia(media = {}) {
  const provenance = media.watchProvenance || media.watch_provenance || {};
  return [media.event, provenance.event, provenance.source_event, provenance.sourceEvent]
    .some((event) => EXPLICIT_PLAYED_EVENT_KEYS.has(compactEventKey(event)));
}

function integerOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : null;
}

function showTitleFromMedia(media = {}) {
  const explicit = text(media.showTitle || media.show_title);
  if (explicit) return explicit;
  const title = text(media.title);
  return title.match(/^(.*?)(?:\s+-\s+S\d{1,2}E\d{1,2})(?:\s+-\s+.*)?$/i)?.[1]?.trim() || "";
}

function reviewShowProgress(media = {}) {
  const showTitle = showTitleFromMedia(media);
  if (!showTitle) return null;
  const keys = [...new Set([
    canonicalTitleKey(showTitle),
    canonicalShowTitleKey(showTitle),
    showKeyFor(showTitle),
  ].filter(Boolean))];
  for (const key of keys) {
    const progress = getCachedShowProgress(key);
    if (progress) return progress;
  }
  return null;
}

function truthyReviewFlag(value) {
  return value === true || ["true", "1", "yes"].includes(text(value).toLowerCase());
}

function reviewShowMarkedWatched(media = {}) {
  if (text(media.type || media.media_type).toLowerCase() !== "episode") return false;

  // Keep this compatible with callers that already carry a show-level result
  // (for example a detail-page or container action), while treating the local
  // progress cache as the normal source of truth for provider callbacks.
  const explicitShowFlag = [
    media.showWatched,
    media.show_watched,
    media.showCompleted,
    media.show_completed,
    media.completedShow,
    media.completed_show,
    media.showAlreadyWatched,
    media.show_already_watched,
  ].some(truthyReviewFlag);
  if (explicitShowFlag) return true;

  const explicitWatchedCount = Number(
    media.showWatchedEpisodes
      ?? media.show_watched_episodes
      ?? media.watchedEpisodes
      ?? media.watched_episodes,
  );
  const explicitTotal = Number(
    media.showTotalEpisodes
      ?? media.show_total_episodes
      ?? media.totalEpisodes
      ?? media.total_episodes,
  );
  if (Number.isFinite(explicitWatchedCount) && Number.isFinite(explicitTotal) && explicitTotal > 0) {
    return explicitWatchedCount >= explicitTotal;
  }

  const progress = reviewShowProgress(media);
  const watchedCount = Number(progress?.episode_count || 0);
  const totalEpisodes = Number(progress?.total_episodes || 0);
  return totalEpisodes > 0 && watchedCount >= totalEpisodes;
}

function reviewShowWatchState(media = {}) {
  const progress = reviewShowProgress(media);
  const watchedCount = Number(
    media.showWatchedEpisodes
      ?? media.show_watched_episodes
      ?? media.watchedEpisodes
      ?? media.watched_episodes
      ?? progress?.episode_count
      ?? 0,
  );
  const totalEpisodes = Number(
    media.showTotalEpisodes
      ?? media.show_total_episodes
      ?? media.totalEpisodes
      ?? media.total_episodes
      ?? progress?.total_episodes
      ?? 0,
  );
  const watched = reviewShowMarkedWatched(media);
  return {
    watched,
    status: watched ? "watched" : totalEpisodes > 0 && watchedCount > 0 ? "partial" : "unknown",
    watched_count: Number.isFinite(watchedCount) ? watchedCount : 0,
    total_episodes: Number.isFinite(totalEpisodes) ? totalEpisodes : 0,
  };
}

function reviewEpisodeCode(season, episode) {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function reviewSiblingMedia(media = {}, season, episode) {
  const showTitle = showTitleFromMedia(media) || "Unknown show";
  // Webhook parsers put the resolved series identity in `ids`, while a few
  // callers pass it in the explicit `showIds` fields. Preserve either shape
  // so a sibling lookup can use provider identity before falling back to its
  // show title and coordinates.
  const showIds = media.showIds || media.show_ids || media.ids || {};
  return {
    title: `${showTitle} - ${reviewEpisodeCode(season, episode)}`,
    showTitle,
    show_title: showTitle,
    type: "episode",
    media_type: "episode",
    ids: {
      imdb: text(showIds.imdb || media.showImdbId || media.show_imdb_id) || undefined,
      tmdb: text(showIds.tmdb || media.showTmdbId || media.show_tmdb_id) || undefined,
      tvdb: text(showIds.tvdb || media.showTvdbId || media.show_tvdb_id) || undefined,
    },
    season,
    episode,
    isValid: true,
  };
}

function reviewSiblingWatchState(media = {}, season, episode) {
  const sibling = reviewSiblingMedia(media, season, episode);
  let playstate = null;
  try {
    playstate = getPlaystateForMediaSync(sibling);
  } catch {
    playstate = null;
  }
  let watched = null;
  if (playstate?.state === "watched") watched = playstate;
  if (!playstate) {
    try {
      watched = findWatchedByAnyMediaKeySync(sibling);
    } catch {
      watched = null;
    }
  }
  const state = playstate?.state === "unwatched"
    ? "unwatched"
    : watched
      ? "watched"
      : "unknown";
  return {
    season,
    episode,
    code: reviewEpisodeCode(season, episode),
    state,
    watched: state === "watched",
    known: state !== "unknown",
    watched_at: watched?.watched_at || null,
  };
}

export function manualWatchReviewWatchContext(review = {}) {
  const media = manualWatchReviewMedia(review);
  if (text(media.type || media.media_type).toLowerCase() !== "episode") return null;
  const season = integerOrNull(review.season ?? media.season);
  const episode = integerOrNull(review.episode ?? media.episode);
  if (season === null || episode === null) return null;
  return {
    show: reviewShowWatchState(media),
    before: episode > 1 ? reviewSiblingWatchState(media, season, episode - 1) : null,
    after: reviewSiblingWatchState(media, season, episode + 1),
  };
}

function serializableMedia(media = {}) {
  const showIds = media.showIds || media.show_ids || {};
  const provenance = media.watchProvenance || media.watch_provenance || null;
  const connectionId = text(
    media.sourceConnectionId
    || media.source_connection_id
    || media.connectionId
    || media.connection_id
    || provenance?.connectionId
    || provenance?.connection_id,
  ) || undefined;
  const serverId = text(
    media.sourceServerId
    || media.source_server_id
    || media.serverId
    || media.server_id
    || provenance?.serverId
    || provenance?.server_id,
  ) || undefined;
  const normalized = {
    title: text(media.title),
    showTitle: showTitleFromMedia(media),
    type: text(media.type || media.media_type).toLowerCase(),
    source: text(media.source),
    ids: {
      imdb: text(media.ids?.imdb || media.imdb_id) || undefined,
      tmdb: text(media.ids?.tmdb || media.tmdb_id) || undefined,
      tvdb: text(media.ids?.tvdb || media.tvdb_id) || undefined,
    },
    showIds: {
      imdb: text(showIds.imdb || media.showImdbId || media.show_imdb_id) || undefined,
      tmdb: text(showIds.tmdb || media.showTmdbId || media.show_tmdb_id) || undefined,
      tvdb: text(showIds.tvdb || media.showTvdbId || media.show_tvdb_id) || undefined,
    },
    season: integerOrNull(media.season),
    episode: integerOrNull(media.episode),
    episodeTitle: text(media.episodeTitle || media.episode_title) || undefined,
    itemId: text(media.itemId || media.item_id || provenance?.item_id || provenance?.itemId) || undefined,
    posterUrl: text(media.posterUrl || media.poster_url) || undefined,
    showPosterUrl: text(media.showPosterUrl || media.show_poster_url) || undefined,
    providerItemId: text(media.providerItemId || media.provider_item_id) || undefined,
    providerItems: media.providerItems || media.provider_items || undefined,
    librarySectionId: text(media.librarySectionId || media.librarySectionID) || undefined,
    libraryId: text(media.libraryId || media.library_id) || undefined,
    connectionId,
    sourceConnectionId: connectionId,
    serverId,
    sourceServerId: serverId,
    libraryContext: media.libraryContext || media.library_context || undefined,
    event: text(media.event) || undefined,
    playedFlagOnly: Boolean(media.playedFlagOnly),
    showWatched: [
      media.showWatched,
      media.show_watched,
      media.showCompleted,
      media.show_completed,
      media.completedShow,
      media.completed_show,
      media.showAlreadyWatched,
      media.show_already_watched,
    ].some(truthyReviewFlag),
    showWatchedEpisodes: Number.isFinite(Number(
      media.showWatchedEpisodes
        ?? media.show_watched_episodes
        ?? media.watchedEpisodes
        ?? media.watched_episodes,
    ))
      ? Number(media.showWatchedEpisodes
        ?? media.show_watched_episodes
        ?? media.watchedEpisodes
        ?? media.watched_episodes)
      : undefined,
    showTotalEpisodes: Number.isFinite(Number(
      media.showTotalEpisodes
        ?? media.show_total_episodes
        ?? media.totalEpisodes
        ?? media.total_episodes,
    ))
      ? Number(media.showTotalEpisodes
        ?? media.show_total_episodes
        ?? media.totalEpisodes
        ?? media.total_episodes)
      : undefined,
    releaseDate: text(media.releaseDate || media.release_date) || undefined,
    runtimeMinutes: Number.isFinite(Number(media.runtimeMinutes ?? media.runtime_minutes))
      ? Number(media.runtimeMinutes ?? media.runtime_minutes)
      : undefined,
    watched_at: text(media.watched_at),
    watchProvenance: media.watchProvenance || media.watch_provenance || null,
    manualReviewAllowWhenUnwatched: Boolean(media.manualReviewAllowWhenUnwatched),
    isValid: true,
  };
  return normalized;
}

function rowToReview(row, { includeWatchContext = true } = {}) {
  if (!row) return null;
  const media = parseJson(row.media_json, {}) || {};
  const review = {
    id: row.id,
    media_key: row.media_key,
    source: row.source,
    connectionId: row.connection_id || "",
    serverId: row.server_id || "",
    source_item_id: row.source_item_id || null,
    ...(row.rewatch_run_id ? { rewatchRunId: row.rewatch_run_id, rewatchEpisodeKey: row.rewatch_episode_key || "" } : {}),
    title: row.title,
    media_type: row.media_type,
    show_title: row.show_title || null,
    episode_title: row.episode_title || null,
    season: row.season ?? null,
    episode: row.episode ?? null,
    release_date: row.release_date || null,
    observed_watched_at: row.observed_watched_at || null,
    source_fingerprint: row.source_fingerprint,
    status: row.status,
    decision_mode: row.decision_mode || null,
    created_at: Number(row.created_at || 0),
    updated_at: Number(row.updated_at || 0),
    reviewed_at: Number(row.reviewed_at || 0) || null,
    media,
    review_kind: ["source_mismatch", "episode_order_conflict"].includes(media.reviewKind) ? media.reviewKind : "manual_watch",
    reason: text(media.reason),
  };
  if (review.review_kind === "manual_watch" && includeWatchContext && review.media_type === "episode") {
    review.watch_context = manualWatchReviewWatchContext(review);
    Object.assign(review, reviewShowIdentity(review));
  }
  return review;
}

// The page looks each show group's poster and episode catalog up by title
// when a review carries no show ids, and a title shared by two shows resolved
// the 2001 Scrubs group to the 2026 reboot. Name the proven profile the review
// belongs to (its own ids, or the playstate alias proof for Emby's episode
// ids), and flag a title history proves is shared so the page never trusts a
// title-only lookup for it (decision 15).
function reviewShowIdentity(review = {}) {
  const media = manualWatchReviewMedia(review);
  const profiles = seriesIdentityProfilesForShowTitle(media.showTitle);
  if (!profiles.length) return {};
  const ambiguous = profiles.length > 1;
  const showIds = { imdb: text(media.showIds?.imdb), tmdb: text(media.showIds?.tmdb), tvdb: text(media.showIds?.tvdb) };
  const ids = { imdb: text(media.ids?.imdb), tmdb: text(media.ids?.tmdb), tvdb: text(media.ids?.tvdb) };
  let matches = profiles.filter((candidate) => idsShareAny(showIds, candidate.ids));
  if (!matches.length) matches = profiles.filter((candidate) => idsShareAny(ids, candidate.ids));
  let profile = matches.length === 1 ? matches[0] : null;
  if (!matches.length && (ids.imdb || ids.tvdb) && media.season != null && media.episode != null) {
    profile = provenPlaystateAliasProfile({
      imdb_id: ids.imdb,
      tvdb_id: ids.tvdb,
      season: media.season,
      episode: media.episode,
    }, profiles, reviewAliasProof());
  }
  if (!profile && !matches.length && !ambiguous) [profile] = profiles;
  const provenIds = profile
    ? Object.fromEntries(Object.entries(profile.ids).filter(([, value]) => value))
    : null;
  return {
    ...(provenIds && Object.keys(provenIds).length ? { proven_show_ids: provenIds } : {}),
    ...(ambiguous ? { show_title_ambiguous: true } : {}),
  };
}

// A review that Plembfin's own state already answers is closed rather than
// hidden, so the queue never holds invisible pending rows (user decision,
// 24 September 2026). Status only: nothing is written to history or sent. The
// same provider snapshot stays suppressed (dismissed + same fingerprint); a
// changed snapshot can queue a fresh review.
export const RESOLVED_BY_LOCAL_STATE = "resolved_by_local_state";

export function listPendingManualWatchReviews({ includeWatchContext = true } = {}) {
  const pending = [];
  for (const row of selectPendingReviewsStmt.all()) {
    const review = rowToReview(row, { includeWatchContext });
    if (review.review_kind !== "manual_watch") { pending.push(review); continue; }
    if (reviewIsAlreadyWatched(review)) setManualWatchReviewStatus(review.id, "dismissed", RESOLVED_BY_LOCAL_STATE);
    else pending.push(review);
  }
  if (includeWatchContext && pending.some((review) => review.review_kind === "manual_watch" && review.media_type === "episode")) {
    const watchedEpisodes = selectWatchedEpisodesForTimingStmt.all();
    for (const review of pending) {
      if (review.review_kind !== "manual_watch" || review.media_type !== "episode") continue;
      review.episode_timing = episodeTimingWatchMatch(manualWatchReviewMedia(review), watchedEpisodes);
    }
  }
  return pending;
}

// The GET listing (sidebar badge on every page load, a 30 s poll, and the
// review page) rebuilt every review's watch context synchronously - about
// 400 ms of blocked event loop per request on a real library. The result only
// changes when watch history/playstate moves (the shared data version) or a
// pending review is added, edited, or decided (the signature below). The
// short ceiling covers inputs neither tracks, such as show episode totals.
// Decision paths keep calling listPendingManualWatchReviews() directly.
const selectPendingSignatureStmt = db.prepare(`
  SELECT COUNT(*) AS count, MAX(updated_at) AS updated, MAX(created_at) AS created
  FROM manual_watch_reviews
  WHERE status = 'pending'
`);
const PENDING_LIST_CACHE_MS = 15_000;
// One slot per user's data folder: each user has its own reviews table and data
// version, so a shared slot could hand one user another user's matching list.
const pendingListCacheFor = createPerUserState(() => ({ entry: null }), { maxEntries: 8 });

export function listPendingManualWatchReviewsCached({ now = Date.now(), includeWatchContext = true } = {}) {
  const signature = selectPendingSignatureStmt.get() || {};
  const key = `${getDataVersion()}|${signature.count}|${signature.updated}|${signature.created}|context:${includeWatchContext ? "full" : "summary"}`;
  const slot = pendingListCacheFor();
  const cached = slot.entry;
  if (cached && cached.key === key && now - cached.builtAt < PENDING_LIST_CACHE_MS) {
    return cached.reviews;
  }
  const reviews = listPendingManualWatchReviews({ includeWatchContext });
  slot.entry = { key, builtAt: now, reviews };
  return reviews;
}

export function countPendingManualWatchReviews() {
  return listPendingManualWatchReviews().length;
}

function reviewDisplayKey(review = {}) {
  if (review.review_kind === "source_mismatch") {
    const media = review.media || {};
    const ids = media.showIds || media.show_ids || media.ids || {};
    const identity = text(ids.tmdb || ids.tvdb || ids.imdb)
      || recognisedTitleKey(review.show_title || media.showTitle || media.show_title || review.id);
    return `source-mismatch:${identity}`;
  }
  const type = text(review.media_type || review.media?.type || review.media?.media_type).toLowerCase();
  if (type !== "episode") return `review:${review.id || review.media_key || recognisedTitleKey(review.title || "unknown")}`;

  const media = review.media || {};
  const showIds = media.showIds || media.show_ids || {};
  const showIdentity = text(
    showIds.tvdb
      || showIds.tmdb
      || showIds.imdb
      || media.showTvdbId
      || media.show_tvdb_id
      || media.showTmdbId
      || media.show_tmdb_id
      || media.showImdbId
      || media.show_imdb_id,
  // Keep the year, as the review page does: Scrubs and Scrubs (2026) at the
  // same coordinate are two items, not one.
  ) || recognisedTitleKey(review.show_title || media.showTitle || media.show_title || showTitleFromMedia(review));
  const season = integerOrNull(review.season ?? media.season);
  const episode = integerOrNull(review.episode ?? media.episode);
  if (showIdentity && season != null && episode != null) return `episode:${showIdentity}:s${season}:e${episode}`;
  return `episode:${recognisedTitleKey(review.title || media.title || review.id || "unknown")}`;
}

export function countPendingManualWatchReviewItems(reviews = null) {
  const pending = Array.isArray(reviews) ? reviews : listPendingManualWatchReviews();
  return new Set(pending.map(reviewDisplayKey)).size;
}

export function getManualWatchReview(id) {
  return rowToReview(selectReviewByIdStmt.get(text(id)));
}

function resolveReviewConnectionAndServer(source, media = {}, options = {}) {
  const provenance = media.watchProvenance || media.watch_provenance || {};
  const explicitConnection = options.connectionId != null && text(options.connectionId)
    ? text(options.connectionId)
    : text(
      media.sourceConnectionId
      || media.source_connection_id
      || media.connectionId
      || media.connection_id
      || provenance.connectionId
      || provenance.connection_id,
    );
  const connectionId = explicitConnection || resolveDefaultConnectionId(source);
  const serverId = options.serverId != null && text(options.serverId)
    ? text(options.serverId)
    : text(
      media.sourceServerId
      || media.source_server_id
      || media.serverId
      || media.server_id
      || provenance.serverId
      || provenance.server_id,
    );
  return { connectionId, serverId };
}

// Plex's clock may run behind Plekt's, and its view time is in whole seconds.
const PLEX_CLOCK_TOLERANCE_MS = 2 * 60_000;

/**
 * True when a repeat watched mark puts an approved review back in front of the person. Only while the title is
 * unwatched in Plekt. `reopenApproved` is true for a server event that says the person marked it played, or the raw
 * Plex item of a live notification. Plex never says who set the flag, so its view count or view time must differ from
 * the approved evidence and the view must not be older than the unwatch.
 */
function repeatMarkReopens(existing, media, reopenApproved) {
  if (!reopenApproved || !plektHasUnwatch(media)) return false;
  if (reopenApproved === true) return true;
  const viewedAt = Date.parse(watchedAtForPlexItem(reopenApproved).watchedAt);
  let unwatchedAt = 0;
  try { unwatchedAt = Number(getPlaystateForMediaSync(media)?.updated_at || 0); } catch { unwatchedAt = 0; }
  if (!Number.isFinite(viewedAt) || !unwatchedAt || viewedAt < unwatchedAt - PLEX_CLOCK_TOLERANCE_MS) return false;
  // The parts providerWatchFingerprint() writes: the path the evidence came by (part 1) is not compared.
  const approved = text(existing.source_fingerprint).split("|");
  return approved[0] !== "plex"
    || approved[3] !== text(reopenApproved.lastViewedAt ?? reopenApproved.viewedAt)
    || approved[7] !== text(reopenApproved.viewCount);
}

// A scan can find a mark a server event reported first. Dated before the review was dismissed, it is the same mark.
function dismissedEvidence(existing, source, observedWatchedAt) {
  const observedAt = Date.parse(text(observedWatchedAt));
  return existing.source === source && observedAt < Number(existing.reviewed_at || 0) - PLEX_CLOCK_TOLERANCE_MS;
}

export const LEFT_OUT_IN_SETUP = "left_out_in_setup";

export function enqueueManualWatchReview(media = {}, {
  releaseDate = "",
  observedWatchedAt = "",
  sourceFingerprint = "",
  reason = "",
  allowWhenUnwatched = false,
  reopenApproved = false,
  reopenDeleted = false, // the approved watch was deleted and the title marked again since
  connectionId = null,
  serverId = null,
} = {}) {
  const normalizedMedia = serializableMedia({
    ...media,
    ...(allowWhenUnwatched ? { manualReviewAllowWhenUnwatched: true } : {}),
  });
  const mediaKey = mediaKeyFor(normalizedMedia);
  const source = text(normalizedMedia.source) || "unknown";
  const existing = selectReviewByMediaKeyStmt.get(mediaKey);

  // A whole-show mark from Plembfin writes the episode history and can race a
  // provider's flag-only callback. The callback is not a new watch decision;
  // do not create (or refresh) a review for a show that is already complete
  // locally. The per-episode guard below still handles identity matches when
  // the show is only partially watched.
  if (reviewShowMarkedWatched(normalizedMedia)) {
    return {
      queued: false,
      status: "already_watched",
      suppressed: true,
      review: existing ? rowToReview(existing) : null,
    };
  }

  // A generic provider flag arriving after an explicit local unwatch is almost
  // always the provider acknowledging the old watched state. Do not turn that
  // acknowledgement into a new manual decision. Explicit provider "Mark
  // played" events remain eligible because they carry a distinct user action.
  if (
    !allowWhenUnwatched
    && plektHasUnwatch(normalizedMedia)
    && !isExplicitPlayedMedia(normalizedMedia)
  ) {
    return {
      queued: false,
      status: "unwatched",
      suppressed: true,
      review: existing ? rowToReview(existing) : null,
    };
  }

  const fingerprint = text(sourceFingerprint)
    || `${source}:${text(normalizedMedia.itemId)}:${text(observedWatchedAt)}:${text(releaseDate)}:${text(reason)}`;
  const now = Date.now();

  // A dismissed flag should not come back every minute while the provider's
  // snapshot is unchanged. A changed provider fingerprint is a new decision.
  if (existing?.status === "approved" && !reopenDeleted && !repeatMarkReopens(existing, normalizedMedia, reopenApproved)) return { queued: false, status: "approved", review: rowToReview(existing) };
  // Emby and Jellyfin repeat the same evidence for every mark, so the event itself says the person marked it again.
  if (existing?.status === "dismissed" && reopenApproved !== true
    && (existing.source_fingerprint === fingerprint || dismissedEvidence(existing, source, observedWatchedAt))) {
    return { queued: false, status: "dismissed", review: rowToReview(existing) };
  }
  // A title left out during setup stays out when a later check finds the same old mark. A new mark or play asks again.
  if (existing?.status === "dismissed" && existing.decision_mode === LEFT_OUT_IN_SETUP && reopenApproved !== true
    && !isExplicitPlayedMedia(normalizedMedia)
    && !(Date.parse(text(observedWatchedAt) || text(normalizedMedia.watched_at)) > Number(existing.reviewed_at || 0))) {
    return { queued: false, status: "dismissed", review: rowToReview(existing) };
  }
  if (existing?.status === "pending") {
    const existingReview = rowToReview(existing);
    if (reviewIsAlreadyWatched(existingReview)) {
      return { queued: false, status: "already_watched", review: existingReview };
    }
  }

  const targetIds = resolveReviewConnectionAndServer(source, media, { connectionId, serverId });
  if (targetIds.connectionId) {
    normalizedMedia.connectionId = targetIds.connectionId;
    normalizedMedia.sourceConnectionId = targetIds.connectionId;
  }
  if (targetIds.serverId) {
    normalizedMedia.serverId = targetIds.serverId;
    normalizedMedia.sourceServerId = targetIds.serverId;
  }
  const values = {
    id: existing?.id || crypto.randomUUID(),
    media_key: mediaKey,
    source,
    connection_id: targetIds.connectionId,
    server_id: targetIds.serverId,
    source_item_id: text(
      normalizedMedia.itemId
      || normalizedMedia.providerItemId
      || normalizedMedia.watchProvenance?.item_id
      || normalizedMedia.watchProvenance?.itemId,
    ) || null,
    title: normalizedMedia.title || "Unknown media",
    media_type: normalizedMedia.type,
    show_title: normalizedMedia.showTitle || null,
    episode_title: normalizedMedia.episodeTitle || null,
    season: normalizedMedia.season,
    episode: normalizedMedia.episode,
    release_date: text(releaseDate || normalizedMedia.releaseDate) || null,
    observed_watched_at: text(observedWatchedAt) || null,
    source_fingerprint: fingerprint,
    media_json: toJson(normalizedMedia),
    updated_at: now,
  };
  if (existing) updateReviewStmt.run(values);
  else insertReviewStmt.run({ ...values, created_at: now });
  const review = getManualWatchReview(values.id);
  if (reviewIsAlreadyWatched(review)) {
    return { queued: false, status: "already_watched", review };
  }
  return { queued: true, status: "pending", review };
}

// Source mismatch notifications share the inbox table and sidebar count, but
// never enter the watched/unwatched decision guards above.
const sourceMismatchByKeyStmt = db.prepare("SELECT * FROM manual_watch_reviews WHERE media_key = ?");
export function enqueueSourceMismatchReview(media = {}, { fingerprint = "", connectionId = null, serverId = null } = {}) {
  const ids = media.ids || {};
  const tmdb = text(ids.tmdb || ids.tmdbId);
  const tvdb = text(ids.tvdb || ids.tvdbId);
  const mediaKey = `source-mismatch:${tmdb}:${tvdb}`;
  const existing = sourceMismatchByKeyStmt.get(mediaKey);
  const currentFingerprint = text(fingerprint) || `${tmdb}:${tvdb}`;
  if (existing?.status === "dismissed" && existing.source_fingerprint === currentFingerprint) {
    return { queued: false, status: "dismissed", review: rowToReview(existing) };
  }
  const now = Date.now();
  const source = text(media.source) || "metadata";
  const targetIds = resolveReviewConnectionAndServer(source, media, { connectionId, serverId });
  const serialized = serializableMedia({
    ...media,
    ...(targetIds.connectionId ? { connectionId: targetIds.connectionId, sourceConnectionId: targetIds.connectionId } : {}),
    ...(targetIds.serverId ? { serverId: targetIds.serverId, sourceServerId: targetIds.serverId } : {}),
  });
  const values = {
    id: existing?.id || crypto.randomUUID(), media_key: mediaKey,
    source, connection_id: targetIds.connectionId, server_id: targetIds.serverId,
    source_item_id: text(media.itemId) || null,
    title: text(media.title) || "Episode source mismatch", media_type: "episode",
    show_title: text(media.showTitle || media.show_title) || null,
    episode_title: text(media.episodeTitle || media.episode_title) || null,
    season: integerOrNull(media.season), episode: integerOrNull(media.episode),
    release_date: null, observed_watched_at: null, source_fingerprint: currentFingerprint,
    media_json: toJson({ ...serialized, reviewKind: "source_mismatch", reason: "source_mismatch", mismatch: media.mismatch, showIds: media.showIds || ids }), updated_at: now,
  };
  if (existing) updateReviewStmt.run(values);
  else insertReviewStmt.run({ ...values, created_at: now });
  return { queued: true, status: "pending", review: getManualWatchReview(values.id) };
}

export function enqueueEpisodeOrderConflict(row, incoming, revision) {
  const mediaKey = `episode-order-conflict:${row.id}`;
  const existing = sourceMismatchByKeyStmt.get(mediaKey);
  const fingerprint = `${row.updated_at}:${revision}`;
  if (existing?.status === "dismissed" && existing.source_fingerprint === fingerprint) return;
  const now = Date.now();
  const source = row.source || "unknown";
  const connectionId = text(row.source_connection_id || row.connection_id) || resolveDefaultConnectionId(source);
  const serverId = text(row.source_server_id || row.server_id);
  const values = { id: existing?.id || crypto.randomUUID(), media_key: mediaKey, source,
    connection_id: connectionId, server_id: serverId,
    source_item_id: null, title: row.title || "Episode order conflict", media_type: "episode", show_title: row.show_title || null,
    episode_title: row.episode_title || null, season: row.season, episode: row.episode, release_date: null,
    observed_watched_at: null, source_fingerprint: fingerprint,
    media_json: toJson({ reviewKind: "episode_order_conflict", rowId: row.id, incoming }), updated_at: now };
  if (existing) updateReviewStmt.run(values); else insertReviewStmt.run({ ...values, created_at: now });
}

export function setManualWatchReviewStatus(id, status, decisionMode = null) {
  const normalizedStatus = ["pending", "approved", "dismissed"].includes(String(status || ""))
    ? String(status)
    : "pending";
  const now = Date.now();
  updateStatusStmt.run({
    id: text(id),
    status: normalizedStatus,
    decision_mode: text(decisionMode) || null,
    updated_at: now,
    reviewed_at: normalizedStatus === "pending" ? null : now,
  });
  return getManualWatchReview(id);
}

export function manualWatchReviewMedia(review = {}) {
  const raw = review.media || review;
  const connectionId = text(
    raw.sourceConnectionId
    || raw.source_connection_id
    || raw.connectionId
    || raw.connection_id
    || review.connectionId
    || review.connection_id,
  );
  const serverId = text(
    raw.sourceServerId
    || raw.source_server_id
    || raw.serverId
    || raw.server_id
    || review.serverId
    || review.server_id,
  );
  return serializableMedia({
    ...raw,
    ...(connectionId ? { connectionId, sourceConnectionId: connectionId } : {}),
    ...(serverId ? { serverId, sourceServerId: serverId } : {}),
  });
}

function mediaProviderIds(media = {}) {
  const ids = media.ids || {};
  return [
    ids.imdb || media.imdb_id,
    ids.tmdb || media.tmdb_id,
    ids.tvdb || media.tvdb_id,
  ].map((value) => text(value)).filter(Boolean);
}

// Episode rows and reviews carry the show's ids, so an id match alone names the
// show, not the episode: a Futurama S02E05 unwatch closed the S02E01 to S02E04
// reviews (18 December 2026). Episodes also need the same season and episode.
function mediaMatchesReviewByIdentity(left = {}, right = {}) {
  if (mediaKeyFor(left) === mediaKeyFor(right)) return true;
  const type = text(left.type || left.media_type).toLowerCase();
  if (type === "episode" && (Number(left.season) !== Number(right.season) || Number(left.episode) !== Number(right.episode))) return false;
  const rightIds = new Set(mediaProviderIds(right));
  return mediaProviderIds(left).some((id) => rightIds.has(id));
}

function mediaMatchesReview(left = {}, right = {}, namesDiffer = namesDifferToRecognise) {
  const leftType = text(left.type || left.media_type).toLowerCase();
  const rightType = text(right.type || right.media_type).toLowerCase();
  if (!leftType || leftType !== rightType) return false;

  if (mediaMatchesReviewByIdentity(left, right)) return true;

  if (leftType === "episode") {
    const sameCoordinates = Number(left.season) === Number(right.season)
      && Number(left.episode) === Number(right.episode);
    if (!sameCoordinates) return false;
    const leftShow = canonicalShowTitleKey(showTitleFromMedia(left));
    const rightShow = canonicalShowTitleKey(showTitleFromMedia(right));
    return Boolean(leftShow && rightShow && leftShow === rightShow)
      && !namesDiffer({ title: showTitleFromMedia(left), ids: left.ids }, { title: showTitleFromMedia(right), ids: right.ids }, true);
  }

  return leftType === "movie"
    && canonicalTitleKey(left.title) === canonicalTitleKey(right.title)
    && !namesDiffer(left, right)
    && Boolean(canonicalTitleKey(left.title));
}

function watchRowMedia(row = {}) {
  return {
    title: row.title,
    showTitle: row.show_title,
    type: row.media_type,
    ids: {
      imdb: row.imdb_id,
      tmdb: row.tmdb_id,
      tvdb: row.tvdb_id,
    },
    season: row.season,
    episode: row.episode,
  };
}

/** True when Plekt currently holds this title as unwatched, by playstate or by a history-only manual unwatch. */
export function plektHasUnwatch(media = {}) {
  let playstate = null;
  try { playstate = getPlaystateForMediaSync(media); } catch { playstate = null; }
  return playstate ? playstate.state === "unwatched" : hasManualUnwatchForMedia(media);
}

/**
 * Decisions 64 and 72: an imported watch never undoes an unwatch in Plekt. The title stays unwatched and a person
 * decides in Manual Watch review; a dismissed one is not asked again while the source's date is unchanged.
 * Returns true when the title was held back.
 */
export function queueUnwatchedImportReview(media = {}) {
  if (!plektHasUnwatch(media)) return false;
  const from = { trakt: "Trakt", simkl: "Simkl" }[media.source] || "The server";
  enqueueManualWatchReview(media, {
    releaseDate: media.releaseDate || "",
    observedWatchedAt: media.watched_at || "",
    sourceFingerprint: `import_unwatched:${media.source || ""}:${media.itemId || media.title}:${media.watched_at || ""}`,
    reason: `${from} says this was watched, but it is marked unwatched in Plekt. Approve it to mark it watched again.`,
    allowWhenUnwatched: true,
  });
  return true;
}

function hasManualUnwatchForMedia(media = {}) {
  // Two episodes only match at the same coordinates, which are indexed.
  const byCoordinate = text(media.type || media.media_type).toLowerCase() === "episode"
    && [media.season, media.episode].every((value) => value != null && Number.isFinite(Number(value)));
  const rows = byCoordinate ? episodeRowsAtCoordinate(media.season, media.episode).filter(isManualUnwatchRow) : selectManualUnwatchRowsStmt.all();
  return rows.some((row) => mediaMatchesReview(media, watchRowMedia(row)));
}

function pendingReviewsMatchingMedia(media = {}, { before = Number.POSITIVE_INFINITY, namesDiffer } = {}) {
  const normalizedMedia = serializableMedia(media);
  const matches = [];
  for (const row of selectPendingReviewsStmt.all()) {
    // The watch context is for display, and building it for every pending review
    // made each episode of a bulk change cost the whole queue.
    const review = rowToReview(row, { includeWatchContext: false });
    if (Number(review.updated_at || 0) > Number(before)) continue;
    if (!mediaMatchesReview(normalizedMedia, review.media, namesDiffer)) continue;
    // A title and coordinate match cannot tell two same-title shows apart: a
    // 2001 Scrubs S01E05 unwatch retired the reboot's S01E05 reviews. Leave
    // such a review pending when history proves the title names two shows.
    if (text(review.media?.type || review.media?.media_type).toLowerCase() === "episode"
      && !mediaMatchesReviewByIdentity(normalizedMedia, review.media)
      && showTitleNamesSeveralShows(showTitleFromMedia(review.media) || showTitleFromMedia(normalizedMedia))) continue;
    matches.push(review);
  }
  return matches;
}

// True when a provider watched flag for this item is still waiting for a
// decision. A provider unwatch that follows it supersedes that flag, so it is
// evidence the item was touched even though no watch was ever recorded.
export function hasPendingManualWatchReviewForMedia(media = {}) {
  return pendingReviewsMatchingMedia(media).length > 0;
}

/** When the newest review waiting for this item on this server was reported, or 0. */
export function pendingReviewUpdatedAt(media = {}, connectionId = "") {
  const plain = (id) => text(id).replace(/^legacy:.*/, "");
  return Math.max(0, ...pendingReviewsMatchingMedia(media)
    .filter((review) => plain(review.connectionId || review.media?.sourceConnectionId) === plain(connectionId))
    .map((review) => Number(review.updated_at) || 0));
}

// Explicit manual unwatches should retire any review rows that refer to the
// same item. `before` keeps a provider callback that races after the click from
// being mistaken for an older pending decision; the queue guard above handles
// that callback separately.
export function dismissPendingManualWatchReviewsForMedia(media = {}, { before = Number.POSITIVE_INFINITY } = {}) {
  const now = Date.now();
  let dismissed = 0;
  for (const review of pendingReviewsMatchingMedia(media, { before, namesDiffer: namesDifferToChange })) {
    updateStatusStmt.run({
      id: review.id,
      status: "dismissed",
      decision_mode: "unwatched",
      updated_at: now,
      reviewed_at: now,
    });
    dismissed += 1;
  }
  return dismissed;
}

function reviewAliasProof() {
  return {
    findCached: getCachedTmdbExternalIdKind,
    tvdbCached: getCachedTvdbEpisodeKind,
    pendingLookups: new Map(),
    pendingTvdbLookups: new Map(),
  };
}

// Emby's episode review carries only the episode's own IMDb/TVDB ids, which
// share nothing with the show's ids, so the title match above cannot reach the
// show's rows (decision 34). The playstate alias repair's cached proof places
// those ids on one profile; the watched checks then run under its ids. Hides
// only. Uncached ids are collected for the repair's lookup job.
function provenProfileShowsWatched(media, proof) {
  if (media.type !== "episode" || media.season == null || media.episode == null) return false;
  const ids = { imdb: text(media.ids?.imdb), tmdb: text(media.ids?.tmdb), tvdb: text(media.ids?.tvdb) };
  if (!ids.imdb && !ids.tvdb) return false;
  const profiles = seriesIdentityProfilesForShowTitle(media.showTitle);
  if (!profiles.length || profiles.some((profile) => idsShareAny(ids, profile.ids))) return false;
  const profile = provenPlaystateAliasProfile({
    imdb_id: ids.imdb,
    tvdb_id: ids.tvdb,
    season: media.season,
    episode: media.episode,
  }, profiles, proof);
  if (!profile) return false;
  const showIds = Object.fromEntries(Object.entries(profile.ids).filter(([, value]) => value));
  const showMedia = { ...media, ids: showIds, showIds };
  // No legacy any-watched-row fallback here: it ignores a newer unwatch, and
  // history's newest transition already answers under the proven ids.
  return historyShowsWatchedSync(showMedia) || getPlaystateForMediaSync(showMedia)?.state === "watched";
}

// Ids pending reviews need looked up before provenProfileShowsWatched can
// place them; the playstate alias repair job looks them up with its own.
export function pendingManualWatchReviewAliasLookups() {
  const proof = reviewAliasProof();
  for (const row of selectPendingReviewsStmt.all()) {
    reviewIsAlreadyWatched(rowToReview(row, { includeWatchContext: false }), proof);
  }
  return {
    pendingLookups: [...proof.pendingLookups.values()],
    pendingTvdbLookups: [...proof.pendingTvdbLookups.values()],
  };
}

const rewatchReviewOpenStmt = db.prepare(`SELECT 1 FROM rewatch_episodes e JOIN rewatch_runs r ON r.id = e.run_id
  WHERE e.run_id = ? AND e.episode_key = ? AND r.status = 'active' AND e.status = 'pending'`);
function reviewIsAlreadyWatched(review = {}, proof = reviewAliasProof()) {
  // A rewatch review's episode keeps its watched history during the run by design, so it
  // stays open while its run is active and the episode pending; after that it closes as usual.
  if (review.rewatchRunId) return !rewatchReviewOpenStmt.get(review.rewatchRunId, review.rewatchEpisodeKey || "");
  // A wizard review follows playstate before history, by verified IDs and never by title: it is
  // resolved only when Plekt's playstate for that exact item became watched (an approved import,
  // or a watch recorded another way). A stale watched history row under an unwatched playstate is
  // exactly the conflict the review exists for. An uncertain identity is only ever decided by a person.
  if (review.media?.wizardReview) {
    return review.media.wizardReview.kind === "uncertain_identity" ? false : wizardReviewPlaystateWatched(manualWatchReviewMedia(review), review.media.wizardReview);
  }
  try {
    const media = manualWatchReviewMedia(review);
    if (reviewShowMarkedWatched(media)) return true;
    // An episode the show page shows as watched is not a decision to make,
    // even when its playstate row is a stale unwatched.
    if (historyShowsWatchedSync(media)) return true;
    const playstate = getPlaystateForMediaSync(media);
    // Plembfin's canonical watched state is authoritative for this queue. A
    // provider flag is not a new manual decision when the item is already
    // marked watched locally, even if the review row predates that state.
    if (playstate?.state === "watched") return true;
    // A generic/stale provider review is resolved by a local unwatch and must
    // not suddenly become visible merely because the canonical state changed
    // from watched to unwatched. Explicit provider Mark played events are the
    // exception: they represent a new user decision and may remain reviewable.
    if (playstate?.state === "unwatched") {
      if (!isExplicitPlayedMedia(media) && !media.manualReviewAllowWhenUnwatched) return true;
      return provenProfileShowsWatched(media, proof);
    }
    if (!playstate && hasManualUnwatchForMedia(media) && !isExplicitPlayedMedia(media)) {
      if (!media.manualReviewAllowWhenUnwatched) return true;
      return provenProfileShowsWatched(media, proof);
    }

    // Keep legacy databases safe too: a watched history row is still a local
    // Plembfin watch even when its playstate pointer has not been rebuilt yet.
    if (findWatchedByAnyMediaKeySync(media)) return true;
    return provenProfileShowsWatched(media, proof);
  } catch {
    // A malformed legacy review should remain visible so it can be corrected
    // manually instead of disappearing because a read-only filter failed.
    return false;
  }
}

// ---- Full Sync wizard reviews ----
// The wizard queues one review per (item, server): the media_key carries the connection so two
// servers' watches of one item never overwrite each other. Wizard metadata (source items, reason,
// reject failures) lives under media_json.wizardReview. A wizard review is created even while the
// item is unwatched in Plekt (that is the conflict it exists for), so it opts out of the
// "answered by local state" auto-close.
const wizardReviewKey = (media, connectionId) => `${mediaKeyFor(media)}|wizard|${connectionId}`;

function pendingReviewForConnection(plainKey, connectionId) {
  const row = selectReviewByMediaKeyStmt.get(plainKey);
  return row?.status === "pending" && text(row.connection_id) === text(connectionId) ? row : null;
}

// True when a pending review (wizard or ordinary) already covers this item on this server.
export function hasPendingReviewForConnection(media = {}, connectionId = "") {
  const normalized = serializableMedia(media);
  const wizard = selectReviewByMediaKeyStmt.get(wizardReviewKey(normalized, connectionId));
  return wizard?.status === "pending" || Boolean(pendingReviewForConnection(mediaKeyFor(normalized), connectionId));
}

export function enqueueWizardManualWatchReview(media = {}, { connectionId = "", serverId = "", wizard = {}, observedWatchedAt = "", reason = "" } = {}) {
  const normalized = serializableMedia({
    ...media, manualReviewAllowWhenUnwatched: true,
    connectionId, sourceConnectionId: connectionId, ...(serverId ? { serverId, sourceServerId: serverId } : {}),
  });
  const mediaKey = wizardReviewKey(normalized, connectionId);
  const existing = selectReviewByMediaKeyStmt.get(mediaKey);
  if (existing?.status === "pending" || pendingReviewForConnection(mediaKeyFor(normalized), connectionId)) {
    return { queued: false, status: "already_pending", review: existing ? rowToReview(existing) : null };
  }
  const now = Date.now();
  const source = text(normalized.source) || "unknown";
  const values = {
    id: existing?.id || crypto.randomUUID(), media_key: mediaKey, source, connection_id: connectionId, server_id: serverId,
    source_item_id: text(wizard.itemIds?.[0]) || null, title: normalized.title || "Unknown media", media_type: normalized.type,
    show_title: normalized.showTitle || null, episode_title: null, season: normalized.season, episode: normalized.episode,
    release_date: null, observed_watched_at: text(observedWatchedAt) || null,
    source_fingerprint: `wizard:${wizard.runId || ""}:${connectionId}:${text(observedWatchedAt)}`,
    media_json: toJson({ ...normalized, reason: text(reason), wizardReview: { ...wizard, connectionId } }), updated_at: now,
  };
  if (existing) updateReviewStmt.run(values); else insertReviewStmt.run({ ...values, created_at: now });
  return { queued: true, status: "pending", review: getManualWatchReview(values.id) };
}

// Exact, ID-and-coordinate lookup of Plekt's current playstate for an item (newest row wins). A row that shares one ID
// but has another IMDb or TMDB ID is a different title (a wrong TVDB ID on a server), so it is left out.
// Never a title match, and history is not consulted.
export function wizardPlaystateWatched(media = {}) {
  const namespaces = ["imdb", "tmdb", "tvdb"].filter((namespace) => media.ids?.[namespace]);
  if (!namespaces.length || !["movie", "episode"].includes(media.type)) return false;
  const differs = (row) => ["imdb", "tmdb"].some((n) => media.ids[n] && row[`${n}_id`] && String(row[`${n}_id`]).toLowerCase() !== String(media.ids[n]).toLowerCase());
  const rows = db.prepare(`SELECT state, season, episode, updated_at, imdb_id, tmdb_id, tvdb_id FROM playstate WHERE media_type = ? AND (${namespaces.map((n) => `${n}_id = ?`).join(" OR ")})`)
    .all(media.type, ...namespaces.map((namespace) => String(media.ids[namespace]))).filter((row) => !differs(row))
    .filter((row) => media.type !== "episode" || (Number(row.season) === Number(media.season) && Number(row.episode) === Number(media.episode)));
  const newest = rows.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))[0];
  return newest?.state === "watched";
}

// Cheap digest of Plekt's own state for one item (playstate rows and history rows by verified IDs
// and coordinates). A wizard preview records it per action so later drift can be judged per item.
// The same check for a wizard review's item, at Plekt's aired numbers: a DVD-order server's S02E05 is
// another episode than Plekt's aired S02E05. Unknown aired numbers are never "watched".
export function wizardReviewPlaystateWatched(media = {}, meta = {}) {
  const aired = wizardReviewAiredMedia(media, meta);
  return aired ? wizardPlaystateWatched(aired) : false;
}

export function wizardItemStateToken(media = {}) {
  const namespaces = ["imdb", "tmdb", "tvdb"].filter((namespace) => media.ids?.[namespace]);
  if (!namespaces.length || !["movie", "episode"].includes(media.type)) return "none";
  const where = `media_type = ? AND (${namespaces.map((n) => `${n}_id = ?`).join(" OR ")})`;
  const args = [media.type, ...namespaces.map((namespace) => String(media.ids[namespace]))];
  const coords = (row) => media.type !== "episode" || (Number(row.season) === Number(media.season) && Number(row.episode) === Number(media.episode));
  const play = db.prepare(`SELECT state, season, episode, updated_at FROM playstate WHERE ${where}`).all(...args).filter(coords)
    .map((row) => `${row.state}@${row.updated_at}`).sort();
  const history = db.prepare(`SELECT id, season, episode FROM watch_history WHERE ${where}`).all(...args).filter(coords).map((row) => row.id).sort();
  return `p:${play.join(",")}|h:${history.join(",")}`;
}

export function getPendingWizardReview(media = {}, connectionId = "") {
  const row = selectReviewByMediaKeyStmt.get(wizardReviewKey(serializableMedia(media), connectionId));
  return row?.status === "pending" ? rowToReview(row, { includeWatchContext: false }) : null;
}

export function listPendingWizardReviews() {
  return selectPendingReviewsStmt.all().filter((row) => row.media_json.includes('"wizardReview"'))
    .map((row) => rowToReview(row, { includeWatchContext: false })).filter((review) => review.media?.wizardReview);
}

// Merge a patch into the stored wizard metadata (for example a failed reject), which also
// refreshes updated_at so cached review listings are rebuilt.
export function updateWizardReviewMeta(id, patch = {}) {
  const row = selectReviewByIdStmt.get(text(id));
  if (!row) return null;
  const media = parseJson(row.media_json, {}) || {};
  if (!media.wizardReview) return null;
  media.wizardReview = { ...media.wizardReview, ...patch };
  db.prepare("UPDATE manual_watch_reviews SET media_json = ?, updated_at = ? WHERE id = ?").run(toJson(media), Date.now(), row.id);
  return getManualWatchReview(row.id);
}
