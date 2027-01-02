import { feedOnlyPartWatchedEpisodes, visiblePlaybackProgress } from "../utils/titlePartWatched.js";
import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { db } from "../db.js";
import { createLoopStore } from "../utils/loopStore.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { syncMediaPlaystate } from "../utils/syncOrchestrator.js";
import { clearRewatchPosition } from "../utils/rewatchRunner.js";
import { getPosterCache } from "../utils/posterCache.js";
import { getTmdbDetails } from "../utils/tmdbGateway.js";
import { getCanonicalPosterUrl } from "../utils/mediaArtwork.js";
import {
  listUpNextDismissals, recordUpNextDismissal, restoreAllUpNextDismissals,
  restoreUpNextDismissalsSupersededByUnwatch, restoreUpNextDismissal,
} from "../utils/upNextDismissals.js";
import { hideUpNextAcrossAllConnections } from "../utils/upNextRemovalPropagation.js";
import { dismissRewatchLaneCard } from "../utils/upNextActiveRewatch.js";
import {
  countPlaybackProgressRows, deletePlaybackProgress, deleteWatchRecordById,
  invalidateHistoryDerivedCaches, insertWatchRecord, listPlaybackProgressRowsForReplay,
  mediaKeyFor, showTitleFrom, updateWatchTelemetry, upsertPlaystateForMedia,
  normalizeWatchRecordForInsert, getCachedShows, getKnownShowIdentityForTitle,
  findExistingWatch,
} from "../utils/dataRepo.js";
import { storedOrderFields } from "../utils/playbackProgressRepository.js";
import { acquirePendingDispatch } from "../utils/pendingDispatchGuard.js";
import { dispatchTelemetryByConnection, recordSyncHistory } from "./syncRecording.js";
import { manualWatchMediaFromRecord, applyManualUnwatch } from "./manualWatches.js";
import { getActiveUserName } from "../utils/userContext.js";

const progressWatchLocks = new Map();

function withProgressWatchLock(mediaKey, task) {
  const lockKey = `${getActiveUserName() || "admin"}\0${mediaKey}`;
  const previous = progressWatchLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const queued = previous.then(() => current, () => current);
  progressWatchLocks.set(lockKey, queued);
  return previous.then(task, task).finally(() => {
    release();
    if (progressWatchLocks.get(lockKey) === queued) progressWatchLocks.delete(lockKey);
  });
}

function showTitleFromProgressTitle(title = "") {
  const text = String(title || "").trim() || "Unknown Show";
  const seasonMatch = text.match(/^(.*?)(?:\s+-\s+S\d{1,2}E\d{1,2})(?:\s+-\s+.*)?$/i);
  if (seasonMatch?.[1]) return seasonMatch[1].trim() || "Unknown Show";
  return text.split(" - ")[0].trim() || "Unknown Show";
}

async function enrichProgressWatchRecordWithTmdb(record = {}, body = {}) {
  const mediaType = record.media_type === "episode" ? "tv" : record.media_type;
  if (!["movie", "tv"].includes(mediaType)) return record;

  const ids = {
    imdbId: body.imdb_id || body.imdbId || body.imdb || record.imdb_id,
    tvdbId: body.tvdb_id || body.tvdbId || body.tvdb || record.tvdb_id,
  };
  const title = mediaType === "tv" ? showTitleFromProgressTitle(record.title) : record.title;
  const tmdbId = body.tmdb_id || body.tmdbId || body.tmdb || record.tmdb_id;

  if (tmdbId && record.tmdb_id) return record;

  try {
    const details = await getTmdbDetails({ mediaType, tmdbId, title, ids });
    if (details?.id && !record.tmdb_id) record.tmdb_id = String(details.id);
    const externalIds = details?.external_ids || {};
    if (!record.imdb_id && externalIds.imdb_id) record.imdb_id = externalIds.imdb_id;
    if (!record.tvdb_id && externalIds.tvdb_id) record.tvdb_id = String(externalIds.tvdb_id);
  } catch (error) {
    console.warn("Progress watch TMDB enrichment skipped", {
      title: record.title,
      mediaType: record.media_type,
      reason: error.message || String(error),
    });
  }

  return record;
}

export async function handlePlaybackProgressList(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  try {
    const rows = await listPlaybackProgressRowsForReplay({ limit, offset });
    const total = await countPlaybackProgressRows();

    const decoratedRows = await Promise.all(rows.map(async (row) => {
      const mediaKey = row.media_key;
      let posterUrl = null;
      try {
        const cached = await getPosterCache(mediaKey);
        if (cached && (cached.url || cached.cached)) {
          posterUrl = cached.url || "/favicon.svg";
        }
      } catch (err) {
        // ignore
      }

      // Playback-progress rows can be title-only episode identities. They do
      // not have the watched-row artwork enrichment used by the History API,
      // so resolve the parent show poster here as well. Keep poster_url tied
      // to the episode/progress row; the dashboard consumes show_poster_url
      // for this card so episode artwork remains independent elsewhere.
      if (row.media_type === "episode") {
        const showTitle = row.show_title || showTitleFrom(row.title);
        const knownIdentity = showTitle
          ? await getKnownShowIdentityForTitle(showTitle).catch(() => ({}))
          : {};
        // Prefer the row's own resolved ids over a title-only "known show for
        // this title" guess. Episodes are keyed on the show's ids, so
        // row.tmdb_id/tvdb_id/imdb_id already identify the correct show; a
        // title match can point at the wrong same-titled show (e.g. a reboot)
        // when a different provider's library has that title mismatched.
        const showIdentity = {
          media_type: "tv",
          title: showTitle,
          tmdb_id: row.show_tmdb_id || row.tmdb_id || knownIdentity.tmdb_id || "",
          tvdb_id: row.show_tvdb_id || row.tvdb_id || knownIdentity.tvdb_id || "",
          imdb_id: row.show_imdb_id || row.imdb_id || knownIdentity.imdb_id || "",
        };
        const showPosterUrl = getCanonicalPosterUrl(showIdentity);
        return {
          ...row,
          poster_url: posterUrl,
          show_title: showTitle || row.show_title || null,
          show_poster_url: showPosterUrl || null,
          show_tmdb_id: showIdentity.tmdb_id || null,
          show_tvdb_id: showIdentity.tvdb_id || null,
          show_imdb_id: showIdentity.imdb_id || null,
        };
      }

      return { ...row, poster_url: posterUrl };
    }));

    // The show page asks for display rows: no position older than a finished
    // watch, plus the ones the dashboard knows only from a server's feed.
    if (String(req.query.display || "") === "1") {
      const visible = (await Promise.all(decoratedRows.map(visiblePlaybackProgress))).filter(Boolean);
      return sendJson(res, { progress: [...visible, ...await feedOnlyPartWatchedEpisodes(decoratedRows)], total });
    }
    return sendJson(res, { progress: decoratedRows, total });
  } catch (error) {
    console.error("Failed to list playback progress", error);
    return sendJson(res, { error: "Failed to list playback progress" }, 500);
  }
}

export async function handlePlaybackProgressWatch(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req);
  const mediaKey = String(body.media_key || "").trim();
  if (!mediaKey) return sendJson(res, { error: "media_key is required" }, 400);

  // Keeps the pending sweep off the row until its result is saved.
  let releasePendingDispatch = null;
  try {
    return await withProgressWatchLock(mediaKey, async () => {
    const progressRow = db.prepare("SELECT * FROM playback_progress WHERE media_key = ?").get(mediaKey);
    if (!progressRow) return sendJson(res, { error: "Playback progress item not found" }, 404);

    const config = await loadMediaConfig();
    const loopStore = createLoopStore();

    const record = {
      title: progressRow.title,
      media_type: progressRow.media_type,
      source: "manual",
      imdb_id: body.imdb_id || body.imdbId || body.imdb || progressRow.imdb_id || null,
      tmdb_id: body.tmdb_id || body.tmdbId || body.tmdb || progressRow.tmdb_id || null,
      tvdb_id: body.tvdb_id || body.tvdbId || body.tvdb || progressRow.tvdb_id || null,
      season: progressRow.season ?? null,
      episode: progressRow.episode ?? null,
      ...storedOrderFields(progressRow),
      watched_at: body.watched_at || Date.now(),
      sync_action: "watched",
      sync_dispatch_telemetry: "Origin: progress_resolve\nLoop-check: Passed\nDispatch status: pending\nDetails: Manual watch propagation queued.",
    };
    await enrichProgressWatchRecordWithTmdb(record, body);

    const { data, record: normalizedRecord } = normalizeWatchRecordForInsert(record, "manual");
    const existing = await findExistingWatch(data.mediaKey || mediaKeyFor(normalizedRecord), data.watchedAt);
    const media = manualWatchMediaFromRecord(normalizedRecord);
    const exactExistingWatched = existing?.sync_action === "watched";
    let id = "";
    if (exactExistingWatched) {
      id = existing.id;
      releasePendingDispatch = acquirePendingDispatch(id);
    } else {
      if (existing) await deleteWatchRecordById(existing.id, { skipInvalidate: true }).catch(() => null);
      const insertResult = await insertWatchRecord(normalizedRecord, { skipInvalidate: true, id: existing?.id || "", watchlistConfig: config });
      id = insertResult.id;
      releasePendingDispatch = acquirePendingDispatch(id);
      await insertResult.assetPrefetch?.catch(() => null);
      media.ids = {
        imdb: insertResult.record.imdb_id || undefined,
        tmdb: insertResult.record.tmdb_id || undefined,
        tvdb: insertResult.record.tvdb_id || undefined,
      };
    }

    media.watchRecordId = id;
    await upsertPlaystateForMedia(media, "watched", record.watched_at, { skipInvalidate: true });

    await deletePlaybackProgress({ ...progressRow, media_key: mediaKey }).catch(() => null);
    await deletePlaybackProgress(media).catch(() => null);

    const summary = await syncMediaPlaystate(media, config, loopStore, { lane: "interactive" }).catch((error) => ({
      skipped: false,
      status: "error",
      details: `Watch propagation failed: ${error.message || String(error)}`,
      targetStates: [],
    }));
    try {
      await updateWatchTelemetry(id, dispatchTelemetryByConnection(summary, media, "watched"), { skipInvalidate: true });
      await recordSyncHistory(media, summary, "watched");
    } catch (error) {
      console.error("Progress watch sync bookkeeping failed:", error);
    } finally {
      await invalidateHistoryDerivedCaches("handlePlaybackProgressWatch").catch(() => null);
    }

    return sendJson(res, {
      ok: true,
      id,
      propagated: summary.status === "success" || summary.status === "partial",
      status: summary.status,
      targetStates: summary.targetStates || [],
    });
    });
  } catch (error) {
    console.error("Mark watch from progress failed", error);
    if (error.code === "EPISODE_MAPPING_REQUIRED") return sendJson(res, { error: error.message, code: error.code }, 409);
    return sendJson(res, { error: "Mark watch from progress failed" }, 500);
  } finally {
    releasePendingDispatch?.();
  }
}

function requestProviderItems(value) {
  if (!value) return {};
  if (typeof value === "string") {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return typeof value === "object" ? value : {};
}

export function mediaFromProgressRequest(progressRow, body = {}, mediaKey = "") {
  const mediaType = String(body.media_type || body.mediaType || progressRow?.media_type || "").toLowerCase() === "movie"
    ? "movie"
    : "episode";
  const title = String(body.title || progressRow?.title || body.show_title || body.showTitle || "").trim();
  const seasonValue = body.season ?? progressRow?.season;
  const episodeValue = body.episode ?? progressRow?.episode;
  // An episode's media ids are its show's ids (the Trakt payload nests the
  // season/episode under the show). Up Next cards carry the episode's own ids
  // in tmdb_id/imdb_id/tvdb_id, so when any show id is sent use only those;
  // mixing in an episode id would send Trakt a show it cannot find.
  const showIds = mediaType === "episode" && ["imdb", "tmdb", "tvdb"].some((key) => body[`show_${key}_id`])
    ? {
        imdb: body.show_imdb_id || undefined,
        tmdb: body.show_tmdb_id || undefined,
        tvdb: body.show_tvdb_id || undefined,
      }
    : null;
  return {
    title,
    showTitle: String(body.show_title || body.showTitle || progressRow?.show_title || "").trim() || undefined,
    type: mediaType,
    source: "manual",
    media_key: mediaKey || progressRow?.media_key || undefined,
    ids: showIds || {
      imdb: body.imdb_id || body.imdbId || body.imdb || progressRow?.imdb_id || undefined,
      tmdb: body.tmdb_id || body.tmdbId || body.tmdb || progressRow?.tmdb_id || undefined,
      tvdb: body.tvdb_id || body.tvdbId || body.tvdb || progressRow?.tvdb_id || undefined,
    },
    season: seasonValue == null || seasonValue === "" ? undefined : Number(seasonValue),
    episode: episodeValue == null || episodeValue === "" ? undefined : Number(episodeValue),
    providerItems: requestProviderItems(body.provider_items || body.providerItems), watchProvenance: body.watchProvenance || body.watch_provenance || storedOrderFields(progressRow).watch_provenance,
    providerItemId: body.provider_item_id || body.providerItemId || undefined,
    positionMs: 0,
    offsetMs: 0,
    progress: 0,
    isValid: Boolean(title && ["movie", "episode"].includes(mediaType)),
  };
}

export async function handlePlaybackProgressUnwatch(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req);
  const mediaKey = String(body.media_key || "").trim();
  if (!mediaKey) return sendJson(res, { error: "media_key is required" }, 400);

  try {
    const progressRow = db.prepare("SELECT * FROM playback_progress WHERE media_key = ?").get(mediaKey);
    const media = mediaFromProgressRequest(progressRow, body, mediaKey);
    const rewatchClear = await clearRewatchPosition(media, progressRow); if (rewatchClear) return sendJson(res, rewatchClear); // Show rewatch: position only
    if (!media.isValid) return sendJson(res, { error: "A valid media item is required" }, 400);

    const config = await loadMediaConfig();
    const loopStore = createLoopStore();

    const { id: unwatchedId, summary } = await applyManualUnwatch(media, config, loopStore, "", { includeSourcePlatform: true, force: true, lane: "interactive" });
    // Clearing a resume point must also dismiss the native resume rail. The
    // unplayed transition above resets provider playback state, but Plex and
    // the other providers can retain the item in Continue Watching/Resume
    // until their separate rail-dismissal action is applied.
    const providerDismissals = await hideUpNextAcrossProviders(config, media, body, { lane: "interactive" });
    await import("../utils/upNextCache.js").then(({ refreshUpNextAfterMutation }) => refreshUpNextAfterMutation(config, "handlePlaybackProgressUnwatch"));
    return sendJson(res, {
      ok: true,
      id: unwatchedId,
      clearedResume: true,
      status: summary.status,
      queued: Boolean(summary.deferred),
      targetStates: summary.targetStates || [],
      providerDismissals,
    });
  } catch (error) {
    console.error("Playback progress unwatch failed", error);
    return sendJson(res, { error: error.code === "EPISODE_MAPPING_REQUIRED" ? error.message : "Playback progress unwatch failed", code: error.code }, error.code === "EPISODE_MAPPING_REQUIRED" ? 409 : 500);
  }
}

export async function hideUpNextAcrossProviders(config, media, body, options = {}) {
  const { results } = await hideUpNextAcrossAllConnections(config, media, body, options);
  return results;
}

// Up Next removal combines Plekt's canonical progress clear with Plex and
// Emby's native Continue Watching / Resume dismissal.
export async function handleUpNextRemove(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req).catch(() => ({}));
  const mediaKey = String(body.media_key || body.id || "").trim();
  if (body.dismissal_scope === "rewatch") return dismissRewatchLaneCard({ ...body, media_key: mediaKey }).then((out) => sendJson(res, out.body, out.status), (error) => sendJson(res, { error: error?.message || "Up Next clear failed" }, 500)); // Show rewatch: Plekt-only, no unwatch or app removal
  if (body.importLegacyDismissal === true) {
    const imported = Boolean(mediaKey && recordUpNextDismissal({ ...body, media_key: mediaKey }));
    return sendJson(res, { ok: imported, imported }, imported ? 200 : 400);
  }
  try {
    const config = await loadMediaConfig();
    const progressRow = mediaKey ? db.prepare("SELECT * FROM playback_progress WHERE media_key = ?").get(mediaKey) : null;
    const media = mediaFromProgressRequest(progressRow, body, mediaKey);
    if (!media.isValid) return sendJson(res, { error: "A valid media item is required" }, 400);
    const loopStore = createLoopStore();
    const interactiveMedia = { ...media, lane: "interactive" };
    const { id: unwatchedId, summary } = await applyManualUnwatch(
      interactiveMedia,
      config,
      loopStore,
      "",
      { includeSourcePlatform: true, force: true, lane: "interactive" },
    );
    const dismissalAt = Date.now(); const dismissalId = recordUpNextDismissal({ ...body, media_key: mediaKey || body.media_key }, { now: dismissalAt });
    const providerDismissals = await hideUpNextAcrossProviders(config, interactiveMedia, body, { lane: "interactive", dismissalId, dismissalAt });
    await import("../utils/upNextCache.js").then(({ refreshUpNextAfterMutation }) => refreshUpNextAfterMutation(config, "handleUpNextRemove"));
    return sendJson(res, {
      ok: true,
      id: unwatchedId,
      clearedResume: true,
      status: summary.status,
      queued: Boolean(summary.deferred),
      targetStates: summary.targetStates || [],
      providerDismissals,
    });
  } catch (error) {
    console.error("Up Next clear failed", error);
    return sendJson(res, { error: error.code === "EPISODE_MAPPING_REQUIRED" ? error.message : "Up Next clear failed", code: error.code }, error.code === "EPISODE_MAPPING_REQUIRED" ? 409 : 500);
  }
}

// Push Plekt's authoritative Up Next snapshot to every configured media
// server. The native target rails are Plex Continue Watching, Emby Continue
// Watching/Resume, and Jellyfin Next Up; each calculated rail is refreshed
// from a verified watched predecessor, while the managed provider playlist
// remains the exact writable mirror.
// Intentional provider removal is also handled by handleUpNextRemove after
// confirmation.
// Dismissed items that Plekt still considers unwatched, so they can be put
// back into the queue. The stored snapshot is what the card looked like when
// it was removed; it is enough to render the list without a second lookup.
export async function handleUpNextDismissed(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  try {
    restoreUpNextDismissalsSupersededByUnwatch();
    // Older dismissal snapshots can be title-only and therefore have no
    // artwork or trusted provider id of their own. The cached TV library has
    // already resolved those shows from watch history, so use it as the same
    // source of truth as the main TV grid before falling back to direct
    // canonical-artwork lookup.
    const cachedShows = await getCachedShows();
    const showByTitle = Map.groupBy(cachedShows, (show) => showTitleFrom(show.title || "").toLowerCase());
    const items = listUpNextDismissals().map((dismissal) => {
      const snapshot = dismissal.snapshot && typeof dismissal.snapshot === "object"
        ? dismissal.snapshot
        : {};
      const showTitle = dismissal.show_title || snapshot.show_title || snapshot.showTitle || "";
      // Older dismissal snapshots were intentionally small and did not carry
      // artwork. Resolve the canonical show poster while projecting the list
      // so the dismissed-card view can use the same cached artwork as the
      // rest of the app without mutating the stored dismissal.
      const isEpisode = dismissal.media_type === "episode";
      const matchingShows = isEpisode ? showByTitle.get(showTitleFrom(showTitle).toLowerCase()) || [] : [];
      const snapshotIds = ["tmdb", "tvdb", "imdb"].map((kind) => [kind, snapshot[`show_${kind}_id`] || snapshot[`show${kind[0].toUpperCase()}${kind.slice(1)}Id`]]).filter(([, id]) => id);
      const compatible = matchingShows.filter((show) => !snapshotIds.some(([kind, id]) => show[`${kind}_id`] && String(show[`${kind}_id`]) !== String(id)));
      const cachedShow = compatible.length === 1 ? compatible[0] : null;
      const showIdentity = {
        media_type: isEpisode ? "tv" : "movie",
        title: isEpisode ? showTitle : (snapshot.title || dismissal.title || ""),
        tmdb_id: isEpisode
          ? (snapshot.show_tmdb_id || snapshot.showTmdbId || cachedShow?.tmdb_id || "")
          : (snapshot.tmdb_id || snapshot.tmdbId || ""),
        tvdb_id: isEpisode
          ? (snapshot.show_tvdb_id || snapshot.showTvdbId || cachedShow?.tvdb_id || "")
          : (snapshot.tvdb_id || snapshot.tvdbId || ""),
        imdb_id: isEpisode
          ? (snapshot.show_imdb_id || snapshot.showImdbId || cachedShow?.imdb_id || "")
          : (snapshot.imdb_id || snapshot.imdbId || ""),
      };
      const poster = getCanonicalPosterUrl(showIdentity)
        || (isEpisode
          ? (cachedShow?.show_poster_url || cachedShow?.canonical_poster_url || cachedShow?.poster_url || "")
          : "");
      const item = {
        ...snapshot,
        ...(showTitle ? { show_title: showTitle } : {}),
        ...(poster && !snapshot.poster_url ? { poster_url: poster } : {}),
        ...(isEpisode && poster && !snapshot.show_poster_url ? {
          show_poster_url: poster,
          canonical_poster_url: poster,
        } : {}),
      };
      return {
        id: dismissal.id,
        media_key: dismissal.media_key,
        media_type: dismissal.media_type,
        title: dismissal.title,
        show_title: showTitle,
        episode_title: dismissal.episode_title,
        season: dismissal.season,
        episode: dismissal.episode,
        dismissed_at: dismissal.dismissed_at,
        item,
      };
    });
    return sendJson(res, { items });
  } catch (error) {
    console.error("Up Next dismissed listing failed", error);
    return sendJson(res, { error: "Up Next dismissed listing failed" }, 500);
  }
}

export async function handleUpNextRestore(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const body = await readJson(req).catch(() => ({}));
  try {
    const restored = body.all === true
      ? restoreAllUpNextDismissals()
      : (restoreUpNextDismissal(body.id) ? 1 : 0);
    if (restored > 0) {
      await invalidateHistoryDerivedCaches("handleUpNextRestore").catch(() => null);
    }
    return sendJson(res, { ok: true, restored });
  } catch (error) {
    console.error("Up Next restore failed", error);
    return sendJson(res, { error: "Up Next restore failed" }, 500);
  }
}

export async function handleUpNextSync(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;

  const body = await readJson(req).catch(() => ({}));
  if (!Array.isArray(body.items) && !body.previewMirror) return sendJson(res, { error: "Up Next items are required" }, 400);

  try {
    const config = await loadMediaConfig();
    const { pushCurrentUpNextQueue, recordManualUpNextSyncResult } = await import("../utils/upNextAutoSync.js");
    const { items, summary, preview, finished } = await pushCurrentUpNextQueue(config, { previewMirror: body.previewMirror });
    if (body.previewMirror) return sendJson(res, preview || { error: "Connect this media server first." }, preview ? 200 : 400);
    const syncStatus = await recordManualUpNextSyncResult(config, items, summary, finished)
      .catch((error) => {
        console.error(`[up-next] Failed to record manual sync: ${error?.message || error}`);
        return null;
      });
    return sendJson(res, syncStatus ? { ...summary, syncStatus } : summary);
  } catch (error) {
    console.error("Up Next provider sync failed", error);
    return sendJson(res, { error: "Up Next provider sync failed" }, 500);
  } finally {
    if (!body.previewMirror) await invalidateHistoryDerivedCaches("handleUpNextSync", { skipUpNextAutoSync: true }).catch(() => null);
  }
}
