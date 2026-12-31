import { requireAdmin } from "../utils/auth.js";
import { loadMediaConfig, loadRuntimeState } from "../utils/configStore.js";
import { getCachedShows, getPlaystateForMediaSync } from "../utils/dataRepo.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { fetchSiloContinueWatchingSection, fetchSiloHomeSectionItems } from "../utils/siloSyncClient.js";
import { getUpNextCacheSnapshot } from "../utils/upNextCache.js";
import { configuredProvider, providerSeriesEpisodes, resolveUpNextProviderTargets, upNextLookupMedia } from "../utils/upNextLibraryLookup.js";
import { checkRailCopies, earlierUnwatchedRailReason } from "../utils/upNextRailCopies.js";
import { upNextMirrorsWaiting } from "../utils/upNextMirror.js";
import { buildUpNextRailReport } from "../utils/upNextRailReport.js";
import { readNativeRailSnapshot } from "../utils/upNextRailVerify.js";
import { buildUpNextProjection } from "../utils/upNextService.js";

const PROVIDERS = ["plex", "emby", "jellyfin"];
const MAX_ITEMS = 100;

function text(value = "") {
  return String(value ?? "").trim();
}

function numeric(value, fallback = NaN) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function episodeId(provider, episode = {}) {
  return text(provider === "plex" ? episode.ratingKey : episode.Id || episode.id);
}

function episodeCoord(episode = {}) {
  const season = numeric(episode.season ?? episode.ParentIndexNumber ?? episode.parentIndex, NaN);
  const ep = numeric(episode.episode ?? episode.IndexNumber ?? episode.index, NaN);
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(ep) || ep <= 0) return null;
  return { season, episode: ep };
}

function episodePlayed(provider, item = {}) {
  if (provider === "plex") return numeric(item.viewCount ?? item.ViewCount, 0) > 0 || item.isWatched === true;
  const val = item.UserData?.Played ?? item.Played ?? item.IsPlayed;
  return val === true || val === 1 || val === "1" || String(val).toLowerCase() === "true";
}

function episodePositionMs(provider, item = {}) {
  if (provider === "plex") return Math.max(0, Math.round(numeric(item.viewOffset, 0)));
  const ticks = numeric(item.UserData?.PlaybackPositionTicks ?? item.PlaybackPositionTicks, 0);
  return ticks > 0 ? Math.round(ticks / 10000) : 0;
}

function episodeReleased(provider, item = {}, now = Date.now()) {
  const raw = provider === "plex"
    ? item.originallyAvailableAt || item.originallyAvailableAtUtc
    : item.PremiereDate || item.PremiereDateUtc || item.premiereDate || "";
  if (!raw) return true;
  const ms = Date.parse(String(raw));
  return !Number.isFinite(ms) || ms <= now;
}

function activeSiloConnection(config = {}) {
  return Object.values(config?.connections || {}).find((conn) => (
    text(conn?.provider).toLowerCase() === "silo"
    && !conn?.disabled
    && conn?.status !== "disabled"
    && text(conn?.baseUrl)
    && text(conn?.apiKey || conn?.profileApiKey || conn?.credential)
  )) || null;
}

async function readSiloRailSnapshot(connection) {
  const baseUrl = text(connection.baseUrl);
  const apiKey = text(connection.apiKey || connection.profileApiKey || connection.credential);
  const profileId = text(connection.profileId || connection.remoteUserId || connection.userId);
  try {
    const section = await fetchSiloContinueWatchingSection({ baseUrl, apiKey, profileId });
    const home = await fetchSiloHomeSectionItems({ baseUrl, apiKey, profileId, sectionId: section.sectionId });
    if (home?.complete !== true) {
      return {
        provider: "silo",
        feed_kind: "resume",
        status: "incomplete",
        incomplete: true,
        items: [],
        error: "Silo Continue Watching readback was incomplete.",
      };
    }
    const items = (Array.isArray(home.items) ? home.items : []).map((row) => (
      row?.item && typeof row.item === "object" ? { ...row.item, ...row } : row
    ));
    return {
      provider: "silo",
      feed_kind: "resume",
      status: "succeeded",
      incomplete: false,
      items,
      error: null,
    };
  } catch (error) {
    return {
      provider: "silo",
      feed_kind: "resume",
      status: "failed",
      incomplete: false,
      items: [],
      error: text(error?.message || error) || "Silo Continue Watching read failed.",
    };
  }
}

async function inspectMissingProviderItems(provider, config, desiredItems = [], feedItems = []) {
  const presentIds = new Set((Array.isArray(feedItems) ? feedItems : []).map((item) => text(item?.provider_item_id)).filter(Boolean));
  const missing = desiredItems.filter((item) => {
    const ids = Array.isArray(item?.provider_items?.[provider]) ? item.provider_items[provider] : [];
    return !ids.some((id) => presentIds.has(text(id)));
  });
  if (!missing.length) return { targetsResult: null, railResults: [] };

  const targetsResult = await resolveUpNextProviderTargets({
    provider,
    config: config[provider],
    items: missing,
    limit: MAX_ITEMS,
  }).catch((error) => ({ provider, resolved: [], unresolved: [], lookupError: text(error?.message || error) || "Target lookup failed" }));

  const railResults = [...(targetsResult.unresolved || [])];
  for (const target of targetsResult.resolved || []) {
    const item = target.item || {};
    const title = text(item.title || item.episode_title || item.show_title || "Untitled");
    const itemKey = text(item.id || item.media_key);
    const providerItemId = text(target.providerItemId);
    if (presentIds.has(providerItemId)) continue;
    const coord = episodeCoord(item);
    if (text(item.media_type).toLowerCase() !== "episode") continue;
    if (item.up_next_lane === "new") {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "unsupported", provider_item_id: providerItemId, reason: "This show's rewatch card drives the app's own rail; the new episode stays in Plekt's Up Next." });
      continue;
    }
    if (numeric(item.position_ms ?? item.positionMs, 0) > 0 || numeric(item.progress, 0) > 0) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "protected", provider_item_id: providerItemId, reason: "The item has genuine resume progress." });
      continue;
    }
    if (!coord) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "conflict", provider_item_id: providerItemId, reason: "The item has no usable season and episode coordinates." });
      continue;
    }

    let episodes;
    try {
      const lookup = upNextLookupMedia(item);
      episodes = await providerSeriesEpisodes(provider, config, { ...lookup, title, type: "episode", media_type: "episode" });
    } catch (error) {
      railResults.push({ title, item_key: itemKey, status: "failed", outcome_hint: "unverified", provider_item_id: providerItemId, reason: `Could not verify ${provider}'s series inventory: ${text(error?.message || error) || "lookup failed"}.` });
      continue;
    }

    const targetEp = (Array.isArray(episodes) ? episodes : []).find((ep) => episodeId(provider, ep) === providerItemId);
    if (!targetEp) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "unavailable", provider_item_id: providerItemId, reason: `The resolved ${provider} episode was not returned by its series inventory.` });
      continue;
    }
    if (episodePositionMs(provider, targetEp) > 0) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "protected", provider_item_id: providerItemId, reason: `${provider} reports a genuine resume position; it was left untouched.` });
      continue;
    }
    if (episodePlayed(provider, targetEp)) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "conflict", provider_item_id: providerItemId, reason: `The target is already watched in ${provider}.` });
      continue;
    }
    if (!episodeReleased(provider, targetEp)) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "unsupported", provider_item_id: providerItemId, reason: "The target episode has not released yet." });
      continue;
    }

    const ordered = (Array.isArray(episodes) ? episodes : [])
      .map((ep) => ({ episode: ep, coordinate: episodeCoord(ep) }))
      .filter(({ coordinate }) => coordinate && coordinate.season > 0)
      .sort((a, b) => a.coordinate.season - b.coordinate.season || a.coordinate.episode - b.coordinate.episode);
    const targetIndex = ordered.findIndex(({ episode }) => episodeId(provider, episode) === providerItemId);
    if (targetIndex <= 0) {
      const seasonNote = coord.season > 1 && coord.episode === 1
        ? ` (new-season rule requires the prior season's finale in ${provider}'s library to be watched)`
        : "";
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "unsupported", provider_item_id: providerItemId, reason: `The target has no watched episode immediately before it to order from.${seasonNote}` });
      continue;
    }
    const targetCoord = ordered[targetIndex].coordinate;
    const earlier = ordered.filter(({ coordinate }) => coordinate.season < targetCoord.season
      || (coordinate.season === targetCoord.season && coordinate.episode < targetCoord.episode));
    const crossesSeasonBoundary = earlier.length > 0 && coord.season > earlier[earlier.length - 1].coordinate.season && coord.episode === 1;
    const predecessor = earlier[earlier.length - 1];
    const earlierReason = earlierUnwatchedRailReason({ provider, earlier, predecessor, crossesSeasonBoundary,
      played: episodePlayed, released: episodeReleased });
    if (earlierReason) {
      railResults.push({ title, item_key: itemKey, status: "skipped", outcome_hint: "unsupported", provider_item_id: providerItemId, reason: earlierReason });
      continue;
    }
    const copies = checkRailCopies({
      provider,
      item,
      coordinate: coord,
      ordered,
      target: ordered[targetIndex],
      predecessor,
      played: episodePlayed,
      position: episodePositionMs,
    });
    if (copies.reason) {
      railResults.push({
        title,
        item_key: itemKey,
        status: "skipped",
        outcome_hint: copies.reason.includes("resume progress") ? "protected" : "conflict",
        provider_item_id: providerItemId,
        target_item_ids: copies.targetIds,
        predecessor_item_ids: copies.predecessorIds,
        reason: copies.reason,
      });
      continue;
    }
    if (!predecessor || earlier.some(({ episode, coordinate }) => (
      coordinate.season === predecessor.coordinate.season
      && coordinate.episode === predecessor.coordinate.episode
      && !episodePlayed(provider, episode)
    ))) {
      const predState = predecessor ? getPlaystateForMediaSync({
        type: "episode",
        media_type: "episode",
        show_title: item.show_title,
        season: predecessor.coordinate.season,
        episode: predecessor.coordinate.episode,
        ids: { imdb: item.show_imdb_id, tmdb: item.show_tmdb_id, tvdb: item.show_tvdb_id },
      })?.state : null;
      railResults.push({
        title,
        item_key: itemKey,
        status: "skipped",
        outcome_hint: predState === "watched" ? "conflict" : "unsupported",
        provider_item_id: providerItemId,
        target_item_ids: copies.targetIds,
        predecessor_item_ids: copies.predecessorIds,
        reason: `The immediately preceding episode is not watched in ${provider}${crossesSeasonBoundary ? " (new-season rule requires the prior season's finale watched)" : ""}.`,
      });
      continue;
    }

    railResults.push({
      title,
      item_key: itemKey,
      status: "skipped",
      outcome_hint: "unsupported",
      provider_item_id: providerItemId,
      target_item_ids: copies.targetIds,
      predecessor_item_ids: copies.predecessorIds,
      reason: `Eligible for ${provider} native rail refresh (not currently listed on ${provider}'s native rail).`,
    });
  }

  return { targetsResult, railResults };
}

/**
 * Compares Plekt's Up Next projection against fresh read-only native rails
 * from every configured local app (Plex, Emby, Jellyfin, and Silo) with zero writes.
 */
export async function compareUpNextLocalRails({
  config,
  desiredItems = null,
  includeSilo = true,
  inspect = true,
} = {}) {
  const resolvedConfig = config || await loadMediaConfig();
  let items = desiredItems;
  if (!Array.isArray(items)) {
    const snapshot = await getUpNextCacheSnapshot(
      (context) => buildUpNextProjection({ mediaConfig: resolvedConfig, limit: MAX_ITEMS, ...context }),
      { trigger: "up-next report" },
    );
    items = (Array.isArray(snapshot?.items) ? snapshot.items : []).slice(0, MAX_ITEMS);
  }

  const activeProviders = PROVIDERS.filter((provider) => configuredProvider(resolvedConfig, provider));
  const siloConn = includeSilo ? activeSiloConnection(resolvedConfig) : null;
  const allProviders = [...activeProviders, ...(siloConn ? ["silo"] : [])];

  const feedResults = await Promise.all([
    ...activeProviders.map((provider) => readNativeRailSnapshot(provider, resolvedConfig, { recordFeed: false })),
    ...(siloConn ? [readSiloRailSnapshot(siloConn)] : []),
  ]);

  const unreachableProviders = new Set(
    feedResults.filter((feed) => feed.status !== "succeeded").map((feed) => feed.provider),
  );

  const targetsByProvider = {};
  const providerRails = [];
  if (inspect) {
    await Promise.all(activeProviders.map(async (provider) => {
      const feed = feedResults.find((f) => f.provider === provider);
      if (!feed || feed.status !== "succeeded") return;
      const inspected = await inspectMissingProviderItems(provider, resolvedConfig, items, feed.items);
      if (inspected.targetsResult) targetsByProvider[provider] = inspected.targetsResult;
      if (inspected.railResults.length) {
        providerRails.push({ provider, status: "skipped", results: inspected.railResults });
      }
    }));
  }

  const cachedShows = await getCachedShows().catch(() => []);
  return buildUpNextRailReport({
    desiredItems: items,
    providers: allProviders,
    feeds: feedResults,
    providerRails,
    targetsByProvider,
    unreachableProviders,
    mirrorWaiting: upNextMirrorsWaiting(resolvedConfig, await loadRuntimeState()),
    config: resolvedConfig,
    cachedShows,
  });
}

export async function handleUpNextReport(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  try {
    const inspect = String(req.query?.inspect || "1").toLowerCase() !== "0";
    const includeSilo = String(req.query?.silo || "1").toLowerCase() !== "0";
    const report = await compareUpNextLocalRails({ includeSilo, inspect });
    return sendJson(res, { ok: true, read_only: true, ...report }, 200, { "Cache-Control": "private, no-store", Vary: "Authorization" });
  } catch (error) {
    console.error("Up Next report failed", error);
    return sendJson(res, { error: error?.message || "Up Next report failed" }, error?.status || 500);
  }
}
