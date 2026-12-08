import { getPlaybackProgressForMedia, getPlaystateForMedia } from "./dataRepo.js";
import { fetchEmbyItemState } from "./embyClient.js";
import { fetchJellyfinItemState } from "./jellyfinClient.js";
import { getProviderLibrarySelection, resolveItemLibraryMembership } from "./librarySelection.js";
import { fetchPlexMetadataItem } from "./plexClient.js";
import { attachNativeProviderItemId } from "./providerItemIds.js";
import { librarySeriesItemId, withSeriesIdentity } from "./seriesIdentity.js";
import { extractSiloItemLibraryMembership, fetchSiloCatalogItemDetail } from "./siloSyncClient.js";
import { listUpNextDismissals } from "./upNextDismissals.js";

const PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo"]);
const DEFAULT_PLEX_EXPIRY_WINDOW_MS = 15 * 7 * 86_400_000;
const YEAR_2000_MS = 946_684_800_000;

const DEFAULT_DEPS = Object.freeze({
  fetchPlexMetadataItem,
  fetchEmbyItemState,
  fetchJellyfinItemState,
  fetchSiloCatalogItemDetail,
  getPlaystateForMedia,
  getPlaybackProgressForMedia,
  resolveItemLibraryMembership,
  getProviderLibrarySelection,
  listUpNextDismissals,
  withSeriesIdentity,
});

const text = (v = "") => String(v ?? "").trim();
const pad2 = (v) => String(Math.max(0, Math.trunc(Number(v) || 0))).padStart(2, "0");
const pick = (a, b) => (a !== undefined && a !== null && a !== "" ? a : b);

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.trunc(value > 1e11 ? value : value * 1000);
  }
  const raw = text(value);
  if (!raw) return 0;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return parseTimestampMs(Number(raw));
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanIdsObject(raw = {}) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = text(k).toLowerCase();
    const val = text(v);
    if (!val) continue;
    if (key === "imdb" || key === "imdb_id" || key === "imdbid") out.imdb = val.replace(/^imdb:\/\//i, "").toLowerCase();
    else if (key === "tmdb" || key === "tmdb_id" || key === "tmdbid" || key === "themoviedb" || key === "themoviedb_id") out.tmdb = val.replace(/^(?:tmdb|themoviedb):\/\//i, "");
    else if (key === "tvdb" || key === "tvdb_id" || key === "tvdbid" || key === "thetvdb" || key === "thetvdb_id") out.tvdb = val.replace(/^(?:tvdb|thetvdb):\/\//i, "");
  }
  return out;
}

function parsePlexGuids(values = []) {
  const out = {};
  for (const entry of values) {
    const match = text(entry?.id || entry).match(/(?:^|\.)(imdb|tmdb|tvdb|themoviedb|thetvdb):\/\/([^/?#]+)/i);
    if (!match) continue;
    const kind = match[1].toLowerCase().replace("themoviedb", "tmdb").replace("thetvdb", "tvdb");
    out[kind] = kind === "imdb" ? match[2].toLowerCase() : match[2];
  }
  return out;
}

function buildCanonicalMedia({ provider, id, type, title, showTitle, episodeTitle, season, episode, year, itemIds, showIds, extra = {} }) {
  const isEpisode = type === "episode";
  const cleanItemIds = cleanIdsObject(itemIds);
  const cleanShowIds = cleanIdsObject(showIds);
  const primaryIds = isEpisode && Object.keys(cleanShowIds).length ? cleanShowIds : cleanItemIds;
  const formattedTitle = isEpisode && showTitle && season !== null && episode !== null
    ? `${showTitle} - S${pad2(season)}E${pad2(episode)}`
    : (title || showTitle || id);
  return {
    type,
    media_type: type,
    title: formattedTitle,
    ...(year ? { year } : {}),
    ...(isEpisode ? {
      showTitle,
      show_title: showTitle,
      ...(episodeTitle ? { episodeTitle, episode_title: episodeTitle } : {}),
      ...(season !== null ? { season } : {}),
      ...(episode !== null ? { episode } : {}),
      show_imdb_id: cleanShowIds.imdb || "",
      show_tmdb_id: cleanShowIds.tmdb || "",
      show_tvdb_id: cleanShowIds.tvdb || "",
      episode_imdb_id: cleanItemIds.imdb || "",
      episode_tmdb_id: cleanItemIds.tmdb || "",
      episode_tvdb_id: cleanItemIds.tvdb || "",
    } : {}),
    ids: primaryIds,
    imdb_id: primaryIds.imdb || "",
    tmdb_id: primaryIds.tmdb || "",
    tvdb_id: primaryIds.tvdb || "",
    providerItemIds: id ? { [provider]: [id] } : {},
    ...extra,
  };
}

export function extractSnapshotItemMeta(provider, rawItem) {
  const normalized = text(provider).toLowerCase();
  if (!rawItem || typeof rawItem !== "object") return null;

  if (normalized === "plex") {
    const id = text(rawItem.ratingKey);
    const positionMs = Math.max(0, Math.round(Number(rawItem.viewOffset || 0) || 0));
    const viewCount = Math.max(0, Math.round(Number(rawItem.viewCount || 0) || 0));
    const lastViewedSec = Number(rawItem.lastViewedAt || 0);
    const sourceUpdatedAt = Number.isFinite(lastViewedSec) && lastViewedSec > 0 ? Math.round(lastViewedSec * 1000) : 0;
    const type = text(rawItem.type).toLowerCase() === "episode" ? "episode" : "movie";
    const itemIds = parsePlexGuids([...(Array.isArray(rawItem.Guid) ? rawItem.Guid : []), rawItem.guid]);
    const showIds = parsePlexGuids([
      ...(Array.isArray(rawItem.GrandparentGuid) ? rawItem.GrandparentGuid : []),
      ...(Array.isArray(rawItem.grandparentGuid) ? rawItem.grandparentGuid : []),
      rawItem.grandparentGuid, rawItem.GrandparentGuid, rawItem.grandparentGUID, rawItem.GrandparentGUID,
      rawItem.parentGuid, rawItem.ParentGuid,
    ]);
    const librarySectionId = text(rawItem.librarySectionID ?? rawItem.librarySectionId);
    const seriesItemId = text(librarySeriesItemId(rawItem, "plex"));
    const media = buildCanonicalMedia({
      provider: "plex", id, type, title: text(rawItem.title),
      showTitle: type === "episode" ? text(rawItem.grandparentTitle || rawItem.parentTitle) : "",
      episodeTitle: type === "episode" ? text(rawItem.title) : "",
      season: type === "episode" ? numberOrNull(rawItem.parentIndex) : null,
      episode: type === "episode" ? numberOrNull(rawItem.index) : null,
      year: numberOrNull(rawItem.year) || null, itemIds, showIds,
      extra: {
        ...(librarySectionId ? { librarySectionId } : {}),
        ...(seriesItemId ? { seriesItemId } : {}),
      },
    });
    return { id, isResume: positionMs > 0, positionMs, sourceUpdatedAt, played: viewCount > 0, playCount: viewCount, media };
  }

  if (normalized === "emby" || normalized === "jellyfin") {
    const id = text(rawItem.Id ?? rawItem.id);
    const ud = rawItem.UserData || {};
    const positionMs = Math.max(0, Math.round(Number(ud.PlaybackPositionTicks || 0) / 10_000));
    const sourceUpdatedAt = ud.LastPlayedDate ? parseTimestampMs(ud.LastPlayedDate) : 0;
    const played = Boolean(ud.Played);
    const playCount = Math.max(0, Math.round(Number(ud.PlayCount || 0) || 0));
    const type = text(rawItem.Type ?? rawItem.type).toLowerCase() === "episode" ? "episode" : "movie";
    const year = numberOrNull(rawItem.ProductionYear) || (rawItem.PremiereDate ? numberOrNull(String(rawItem.PremiereDate).slice(0, 4)) : null);
    const seriesItemId = text(librarySeriesItemId(rawItem, normalized) || rawItem.SeriesId || rawItem.seriesId);
    const media = buildCanonicalMedia({
      provider: normalized, id, type, title: text(rawItem.Name ?? rawItem.Title),
      showTitle: type === "episode" ? text(rawItem.SeriesName) : "",
      episodeTitle: type === "episode" ? text(rawItem.Name ?? rawItem.Title) : "",
      season: type === "episode" ? numberOrNull(rawItem.ParentIndexNumber) : null,
      episode: type === "episode" ? numberOrNull(rawItem.IndexNumber) : null,
      year: year && year > 0 ? year : null,
      itemIds: rawItem.ProviderIds || rawItem.providerIds || {},
      showIds: rawItem.SeriesProviderIds || rawItem.seriesProviderIds || {},
      extra: seriesItemId ? { seriesItemId } : {},
    });
    return { id, isResume: positionMs > 0, positionMs, sourceUpdatedAt, played, playCount, media };
  }

  if (normalized === "silo") {
    const row = rawItem.item && typeof rawItem.item === "object" ? { ...rawItem.item, ...rawItem } : rawItem;
    const id = text(row.content_id || row.contentId || row.media_item_id || row.mediaItemId || row.id);
    const posSec = Number(row.position_seconds ?? row.positionSeconds ?? row.user_data?.position_seconds ?? row.user_state?.position_seconds ?? 0);
    const positionMs = Math.max(0, Math.round((Number.isFinite(posSec) ? posSec : 0) * 1000));
    const itemSource = text(row.item_source || row.itemSource).toLowerCase();
    const isResume = itemSource === "in_progress" || (!itemSource && positionMs > 0) || (itemSource !== "next_up" && positionMs > 0);
    const sourceUpdatedAt = parseTimestampMs(
      row.progress_updated_at || row.progressUpdatedAt || row.updated_at || row.updatedAt
      || row.user_data?.updated_at || row.user_state?.progress_updated_at || row.user_state?.updated_at,
    );
    const played = Boolean(row.user_state?.played ?? row.userState?.played ?? row.played ?? row.completed);
    const playCount = Math.max(0, Math.round(Number(
      row.user_state?.play_count ?? row.user_state?.watched_count ?? row.play_count ?? row.watched_count ?? (played ? 1 : 0),
    ) || 0));
    const rawType = text(row.type || row.media_type || row.mediaType || row.kind).toLowerCase();
    const type = rawType === "episode" || rawType === "tv_episode" || rawType === "show_episode" ? "episode" : "movie";
    const libraryId = text(row.library_id ?? row.libraryId);
    const media = buildCanonicalMedia({
      provider: "silo", id, type, title: text(row.title ?? row.name),
      showTitle: type === "episode" ? text(row.series_title ?? row.seriesTitle ?? row.show_title ?? row.showTitle) : "",
      episodeTitle: type === "episode" ? text(row.title ?? row.name) : "",
      season: type === "episode" ? numberOrNull(row.season_number ?? row.seasonNumber ?? row.season) : null,
      episode: type === "episode" ? numberOrNull(row.episode_number ?? row.episodeNumber ?? row.episode) : null,
      year: numberOrNull(row.year) || null,
      itemIds: { ...(row.provider_ids || row.providerIds || {}), imdb: row.imdb_id ?? row.imdbId, tmdb: row.tmdb_id ?? row.tmdbId, tvdb: row.tvdb_id ?? row.tvdbId },
      showIds: { imdb: row.series_imdb_id ?? row.seriesImdbId ?? row.show_imdb_id ?? row.showImdbId, tmdb: row.series_tmdb_id ?? row.seriesTmdbId ?? row.show_tmdb_id ?? row.showTmdbId, tvdb: row.series_tvdb_id ?? row.seriesTvdbId ?? row.show_tvdb_id ?? row.showTvdbId },
      extra: libraryId ? { libraryId } : {},
    });
    return { id, isResume, positionMs, sourceUpdatedAt, played, playCount, media };
  }

  return null;
}

function resolveLibraryScope(provider, conn, config, context, deps) {
  if (Array.isArray(context?.scopedLibraryIds)) {
    const selectedIds = context.scopedLibraryIds.map((id) => text(id)).filter(Boolean);
    return { enforced: true, selectedIds, selectedIdSet: new Set(selectedIds) };
  }
  const connEnforced = Boolean(conn?.libraryMonitoringEnforced || Array.isArray(conn?.monitoredLibraryIds));
  if (connEnforced) {
    const sel = deps.getProviderLibrarySelection(conn, provider);
    const selectedIds = sel?.selectedIds?.length
      ? sel.selectedIds
      : (Array.isArray(conn?.monitoredLibraryIds) ? conn.monitoredLibraryIds.map((id) => text(id)).filter(Boolean) : []);
    return { enforced: true, selectedIds, selectedIdSet: new Set(selectedIds) };
  }
  const sel = deps.getProviderLibrarySelection(config, conn?.connectionId || provider);
  const selectedIds = sel?.selectedIds || [];
  return { enforced: Boolean(config?.libraryMonitoringEnforced || selectedIds.length), selectedIds, selectedIdSet: new Set(selectedIds) };
}

async function checkEmbyLikeLibrary(provider, conn, config, liveItem, scope, customResolve) {
  if (!scope.enforced) return true;
  if (!scope.selectedIds.length) return false;
  const directLib = text(liveItem?.LibraryId ?? liveItem?.libraryId ?? liveItem?.library_id);
  if (directLib) return scope.selectedIdSet.has(directLib);
  const ancestors = liveItem?.AncestorIds || liveItem?.ancestorIds;
  if (Array.isArray(ancestors) && ancestors.length) return ancestors.some((id) => scope.selectedIdSet.has(text(id)));
  if (typeof customResolve === "function") {
    const effectiveConfig = conn?.connectionId ? { ...config, connections: { ...(config?.connections || {}), [conn.connectionId]: conn } } : conn;
    return Boolean((await customResolve(provider, effectiveConfig, liveItem, { connectionId: conn?.connectionId, lane: "sync" }))?.allowed);
  }
  return true;
}

function mergeCandidateMedia(provider, conn, providerItemId, priorMedia = {}, liveMedia = {}) {
  const connectionId = text(conn?.connectionId || conn?.id);
  const serverId = text(conn?.serverId || conn?.siloServerId);
  const mergedIds = { ...(priorMedia?.ids || {}), ...(liveMedia?.ids || {}) };
  const type = pick(liveMedia?.media_type || liveMedia?.type, priorMedia?.media_type || priorMedia?.type) || "movie";
  const showTitle = pick(liveMedia?.show_title || liveMedia?.showTitle, priorMedia?.show_title || priorMedia?.showTitle) || "";
  const episodeTitle = pick(liveMedia?.episode_title || liveMedia?.episodeTitle, priorMedia?.episode_title || priorMedia?.episodeTitle) || "";
  const season = pick(liveMedia?.season, priorMedia?.season);
  const episode = pick(liveMedia?.episode, priorMedia?.episode);
  const year = pick(liveMedia?.year, priorMedia?.year);
  const base = {
    ...priorMedia, ...liveMedia, type, media_type: type,
    title: pick(liveMedia?.title, priorMedia?.title) || providerItemId,
    ids: mergedIds,
    imdb_id: pick(liveMedia?.imdb_id, priorMedia?.imdb_id) || mergedIds.imdb || "",
    tmdb_id: pick(liveMedia?.tmdb_id, priorMedia?.tmdb_id) || mergedIds.tmdb || "",
    tvdb_id: pick(liveMedia?.tvdb_id, priorMedia?.tvdb_id) || mergedIds.tvdb || "",
    ...(type === "episode" ? {
      showTitle, show_title: showTitle,
      ...(episodeTitle ? { episodeTitle, episode_title: episodeTitle } : {}),
      ...(season !== undefined && season !== null ? { season } : {}),
      ...(episode !== undefined && episode !== null ? { episode } : {}),
      show_imdb_id: pick(liveMedia?.show_imdb_id, priorMedia?.show_imdb_id) || "",
      show_tmdb_id: pick(liveMedia?.show_tmdb_id, priorMedia?.show_tmdb_id) || "",
      show_tvdb_id: pick(liveMedia?.show_tvdb_id, priorMedia?.show_tvdb_id) || "",
      episode_imdb_id: pick(liveMedia?.episode_imdb_id, priorMedia?.episode_imdb_id) || "",
      episode_tmdb_id: pick(liveMedia?.episode_tmdb_id, priorMedia?.episode_tmdb_id) || "",
      episode_tvdb_id: pick(liveMedia?.episode_tvdb_id, priorMedia?.episode_tvdb_id) || "",
      ...(pick(liveMedia?.seriesItemId, priorMedia?.seriesItemId) ? { seriesItemId: pick(liveMedia?.seriesItemId, priorMedia?.seriesItemId) } : {}),
    } : {}),
    ...(year ? { year } : {}),
    source: provider, provider, connectionId, sourceConnectionId: connectionId,
    serverId, sourceServerId: serverId, provider_item_id: providerItemId, providerItemId,
    providerItemIds: { [provider]: [providerItemId] },
  };
  return attachNativeProviderItemId(base, provider, providerItemId, { connectionId, serverId });
}

async function corroborateEmby(conn, config, candidate, scope, customDeps, deps) {
  let liveItem;
  try { liveItem = await deps.fetchEmbyItemState(conn, candidate.providerItemId, { lane: "sync" }); } catch { return { ok: false, reason: "provider_fetch_failed" }; }
  if (!liveItem) return { ok: false, reason: "item_missing" };
  if (!(await checkEmbyLikeLibrary("emby", conn, config, liveItem, scope, customDeps?.resolveItemLibraryMembership))) return { ok: false, reason: "outside_monitored_libraries" };
  const ud = liveItem.UserData || {};
  const ticks = Number(ud.PlaybackPositionTicks || 0);
  if (!candidate.priorItem?.played && ud.Played === true && ticks === 0) return { ok: false, reason: "completed_playback" };
  if (!(ticks > 0)) return { ok: false, reason: "resume_position_cleared" };
  return { ok: true, liveItem, reason: "emby_hidden_from_resume" };
}

async function corroboratePlex(conn, config, candidate, scope, context, customDeps, deps) {
  let liveItem;
  try { liveItem = await deps.fetchPlexMetadataItem(conn, candidate.providerItemId, { lane: "sync" }); } catch { return { ok: false, reason: "provider_fetch_failed" }; }
  if (!liveItem) return { ok: false, reason: "item_missing" };
  if (scope.enforced) {
    if (!scope.selectedIds.length) return { ok: false, reason: "outside_monitored_libraries" };
    const sectionId = text(liveItem.librarySectionID ?? liveItem.librarySectionId);
    if (sectionId) {
      if (!scope.selectedIdSet.has(sectionId)) return { ok: false, reason: "outside_monitored_libraries" };
    } else if (typeof customDeps?.resolveItemLibraryMembership === "function") {
      const effectiveConfig = conn?.connectionId ? { ...config, connections: { ...(config?.connections || {}), [conn.connectionId]: conn } } : conn;
      if (!(await customDeps.resolveItemLibraryMembership("plex", effectiveConfig, liveItem, { connectionId: conn?.connectionId, lane: "sync" }))?.allowed) {
        return { ok: false, reason: "outside_monitored_libraries" };
      }
    }
  }
  if (!(Number(liveItem.viewOffset || 0) > 0)) return { ok: false, reason: "resume_position_cleared" };
  const lastViewedAtMs = Number(liveItem.lastViewedAt || 0) > 0 ? Number(liveItem.lastViewedAt) * 1000 : Number(candidate.priorItem?.sourceUpdatedAt || 0);
  const expiryWindowMs = Number(context?.plexExpiryWindowMs) > 0 ? Number(context.plexExpiryWindowMs) : DEFAULT_PLEX_EXPIRY_WINDOW_MS;
  if (lastViewedAtMs > YEAR_2000_MS && (Number(candidate.scanEndedAt || Date.now()) - lastViewedAtMs) >= expiryWindowMs) {
    return { ok: false, reason: "possible_plex_expiry" };
  }
  return { ok: true, liveItem, reason: "plex_removed_from_continue_watching" };
}

async function corroborateJellyfin(conn, config, candidate, scope, customDeps, deps) {
  let liveItem;
  try { liveItem = await deps.fetchJellyfinItemState(conn, candidate.providerItemId, { lane: "sync" }); } catch { return { ok: false, reason: "provider_fetch_failed" }; }
  if (!liveItem) return { ok: false, reason: "item_missing" };
  if (!(await checkEmbyLikeLibrary("jellyfin", conn, config, liveItem, scope, customDeps?.resolveItemLibraryMembership))) return { ok: false, reason: "outside_monitored_libraries" };
  const ud = liveItem.UserData || {};
  if (Number(ud.PlaybackPositionTicks || 0) !== 0) return { ok: false, reason: "still_has_resume_position" };
  const livePlayed = Boolean(ud.Played);
  const priorPlayed = Boolean(candidate.priorItem?.played);
  if (livePlayed !== priorPlayed) return { ok: false, reason: livePlayed ? "completed_playback" : "unwatched_transition" };
  if (Number(ud.PlayCount || 0) > Number(candidate.priorItem?.playCount || 0)) return { ok: false, reason: "play_count_increased" };
  const lastPlayedMs = ud.LastPlayedDate ? parseTimestampMs(ud.LastPlayedDate) : 0;
  if (livePlayed && lastPlayedMs > Number(candidate.priorItem?.sourceUpdatedAt || 0)) return { ok: false, reason: "rewatch_completed" };
  return { ok: true, liveItem, reason: "jellyfin_resume_cleared" };
}

async function corroborateSilo(conn, candidate, scope, context, customDeps, deps) {
  const id = candidate.providerItemId;
  const inProgressRow = context?.inProgressById instanceof Map ? context.inProgressById.get(id) || null : (context?.inProgressById?.[id] || null);
  const apiKey = text(conn?.apiKey || conn?.profileApiKey || conn?.credential);
  const profileId = text(conn?.profileId || conn?.remoteUserId || conn?.userId);
  let detailItem = null;
  if (typeof customDeps?.fetchSiloCatalogItemDetail === "function" || Boolean(conn?.baseUrl && apiKey)) {
    let detailRes;
    try {
      detailRes = await deps.fetchSiloCatalogItemDetail({
        baseUrl: conn?.baseUrl, apiKey, profileId, contentId: id, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    } catch { return { ok: false, reason: "provider_fetch_failed" }; }
    if (detailRes?.notFound || !detailRes?.item) return { ok: false, reason: "item_missing" };
    detailItem = detailRes.item;
  } else if (!inProgressRow) {
    return { ok: false, reason: "item_missing" };
  }

  const catalogRow = context?.catalogByContentId instanceof Map ? context.catalogByContentId.get(id) || null : (context?.catalogByContentId?.[id] || null);
  const resolvedLibsRaw = context?.resolvedLibraryIds instanceof Map ? context.resolvedLibraryIds.get(id) || null : (context?.resolvedLibraryIds?.[id] || null);
  const resolvedLibs = resolvedLibsRaw instanceof Set ? [...resolvedLibsRaw] : (Array.isArray(resolvedLibsRaw) ? resolvedLibsRaw : []);

  if (scope.enforced) {
    if (!scope.selectedIds.length) return { ok: false, reason: "outside_monitored_libraries" };
    const membership = extractSiloItemLibraryMembership(detailItem || inProgressRow || catalogRow || {}, { selectedLibraryIds: scope.selectedIds });
    const rowLib = text(inProgressRow?.library_id ?? inProgressRow?.libraryId ?? catalogRow?.library_id ?? catalogRow?.libraryId);
    const inSelected = (membership.libraryIds.length && membership.libraryIds.some((lib) => scope.selectedIdSet.has(lib)))
      || (rowLib && scope.selectedIdSet.has(rowLib))
      || resolvedLibs.some((lib) => scope.selectedIdSet.has(text(lib)));
    if (!inSelected) return { ok: false, reason: "outside_monitored_libraries" };
  }

  const inProgressPos = inProgressRow ? Number(inProgressRow.position_seconds ?? inProgressRow.positionSeconds ?? inProgressRow.user_data?.position_seconds ?? inProgressRow.user_state?.position_seconds ?? 0) : null;
  const detailPos = detailItem ? Number(detailItem.user_state?.position_seconds ?? detailItem.user_state?.positionSeconds ?? detailItem.user_data?.position_seconds ?? detailItem.position_seconds ?? detailItem.positionSeconds ?? 0) : null;
  const positionSeconds = inProgressPos !== null && inProgressPos > 0 ? inProgressPos : (detailPos !== null ? detailPos : (inProgressPos ?? 0));
  const isInProgress = Boolean(detailItem?.user_state?.is_in_progress ?? detailItem?.is_in_progress ?? (inProgressRow && (inProgressPos === null || inProgressPos > 0)) ?? (positionSeconds > 0));
  const stateSource = detailItem || inProgressRow || catalogRow || {};
  const livePlayed = Boolean(stateSource.user_state?.played ?? stateSource.userState?.played ?? stateSource.played ?? stateSource.completed);
  const priorPlayed = Boolean(candidate.priorItem?.played);
  const playedAtMs = parseTimestampMs(
    stateSource.user_state?.played_at ?? stateSource.user_state?.last_played_at ?? stateSource.userState?.playedAt
    ?? stateSource.played_at ?? stateSource.last_played_at ?? stateSource.user_data?.last_played_at ?? stateSource.user_data?.updated_at,
  );
  const liveItem = { ...(catalogRow || {}), ...(inProgressRow || {}), ...(detailItem || {}) };

  if (positionSeconds > 0 || isInProgress) {
    return !priorPlayed && livePlayed ? { ok: false, reason: "completed_playback" } : { ok: true, liveItem, reason: "silo_home_dismissal" };
  }
  if (livePlayed !== priorPlayed) return { ok: false, reason: livePlayed ? "completed_playback" : "unwatched_transition" };
  if (livePlayed && playedAtMs > Number(candidate.priorItem?.sourceUpdatedAt || 0)) return { ok: false, reason: "rewatch_completed" };
  return { ok: true, liveItem, reason: "silo_resume_cleared" };
}

export async function corroborateRemovalCandidates({
  provider, conn = {}, candidates = [], config = {}, context = {}, deps: customDeps = {},
} = {}) {
  const normalizedProvider = text(provider).toLowerCase();
  const resolvedDeps = { ...DEFAULT_DEPS, ...(customDeps || {}) };
  const confirmed = [];
  const skipped = [];
  if (!Array.isArray(candidates) || !candidates.length) return { confirmed, skipped };
  const scope = resolveLibraryScope(normalizedProvider, conn, config, context, resolvedDeps);

  for (const candidate of candidates) {
    const connectionId = text(candidate?.connectionId || conn?.connectionId || conn?.id);
    const providerItemId = text(candidate?.providerItemId);
    const skip = (reason) => skipped.push({ provider: normalizedProvider, connectionId, providerItemId, reason });
    if (!PROVIDERS.has(normalizedProvider)) { skip("unsupported_provider"); continue; }
    if (candidate?.priorItem && candidate.priorItem.isResume === false) { skip("not_resumable_rail_item"); continue; }

    const outcome = normalizedProvider === "emby" ? await corroborateEmby(conn, config, candidate, scope, customDeps, resolvedDeps)
      : normalizedProvider === "plex" ? await corroboratePlex(conn, config, candidate, scope, context, customDeps, resolvedDeps)
        : normalizedProvider === "jellyfin" ? await corroborateJellyfin(conn, config, candidate, scope, customDeps, resolvedDeps)
          : await corroborateSilo(conn, candidate, scope, context, customDeps, resolvedDeps);
    if (!outcome.ok) { skip(outcome.reason); continue; }

    const liveMeta = extractSnapshotItemMeta(normalizedProvider, outcome.liveItem);
    let media = mergeCandidateMedia(normalizedProvider, conn, providerItemId, candidate?.priorItem?.media || {}, liveMeta?.media || {});
    if (media.type === "episode" && media.seriesItemId && ["plex", "emby", "jellyfin"].includes(normalizedProvider) && typeof resolvedDeps.withSeriesIdentity === "function") {
      const resolved = await resolvedDeps.withSeriesIdentity(media, config, {
        providerConfig: conn,
        connectionId: connectionId || undefined,
      }).catch(() => media);
      if (resolved && resolved !== media) {
        const resolvedIds = cleanIdsObject(resolved.ids || {});
        media = {
          ...resolved,
          ids: { ...(media.ids || {}), ...resolvedIds },
          imdb_id: resolvedIds.imdb || media.imdb_id || "",
          tmdb_id: resolvedIds.tmdb || media.tmdb_id || "",
          tvdb_id: resolvedIds.tvdb || media.tvdb_id || "",
          show_imdb_id: resolvedIds.imdb || media.show_imdb_id || "",
          show_tmdb_id: resolvedIds.tmdb || media.show_tmdb_id || "",
          show_tvdb_id: resolvedIds.tvdb || media.show_tvdb_id || "",
        };
      }
    }
    const priorSourceUpdatedAt = Number(candidate?.priorItem?.sourceUpdatedAt || 0);

    const playstate = await resolvedDeps.getPlaystateForMedia(media).catch(() => null);
    if ((playstate?.state === "watched" || playstate?.state === "unwatched")
      && Number(playstate.updated_at || playstate.updatedAt || 0) >= priorSourceUpdatedAt) {
      skip(playstate.state === "watched" ? "canonical_watched" : "canonical_unwatched");
      continue;
    }

    const progress = await resolvedDeps.getPlaybackProgressForMedia(media).catch(() => null);
    const previousLastSeenAt = Number(candidate?.previousLastSeenAt || 0);
    const progressUpdatedAt = Number(progress?.updated_at || progress?.updatedAt || 0);
    if (progress && Number(progress?.position_ms ?? progress?.positionMs ?? 0) > 0
      && progressUpdatedAt >= previousLastSeenAt && progressUpdatedAt > priorSourceUpdatedAt) {
      skip("newer_playback_in_interval");
      continue;
    }

    const scanEndedAt = Number(candidate?.scanEndedAt || Date.now());
    confirmed.push({
      provider: normalizedProvider, connectionId, providerItemId, media, priorSourceUpdatedAt,
      windowStartAt: previousLastSeenAt, windowEndAt: scanEndedAt, detectedAt: scanEndedAt, eventAt: null, reason: outcome.reason,
    });
  }
  return { confirmed, skipped };
}
