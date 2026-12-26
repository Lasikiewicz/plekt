import { PAUSED_MESSAGE, isManagedMovePaused, managedMoveLeftOut } from "../utils/managedProfilePause.js";
import { isManagedImportOnly } from "../utils/managedProfileUnwatch.js";
import { leftOutTitleReason } from "../utils/leftOutTitles.js";
import { REWATCH_WATCHED_SKIP, rewatchWatchedPushBlock } from "../utils/rewatchShield.js";
import { createLoopStore } from "../utils/loopStore.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { markPlexPlayed, fetchPlexSeriesEpisodes } from "../utils/plexClient.js";
import { markEmbyPlayed } from "../utils/embyClient.js";
import { markJellyfinPlayed } from "../utils/jellyfinClient.js";
import { normalizeProviderIds, parsePlexMediaIds } from "../utils/parsers.js";
import { recordOutboundPlayedMarks } from "../utils/syncOrchestrator.js";
import { canReceiveState } from "../utils/syncRoles.js";
import { annotateWebhookMediaConnection } from "../utils/webhookConnectionScope.js";
import { findWatchedByAnyMediaKey, getCanonicalWatchState } from "../utils/dataRepo.js";
import { recordSyncHistory, platformLabel } from "./syncRecording.js";

const EMBY_LIKE_SOURCES = new Set(["emby", "jellyfin"]);

// Fans a newly added show or season out to its episodes on the server that
// announced it. Only episodes that server currently reports as unplayed are
// considered, so nothing is re-marked, and each one still has to have a watched
// record in Plekt before anything is written.
async function applyWatchedStateToNewContainer(media, config, target) {
  let episodes = [];
  try {
    if (target === "jellyfin") {
      const { fetchJellyfinEpisodes, fetchJellyfinEpisodesForSeries } = await import("../utils/jellyfinClient.js");
      episodes = media.type === "series"
        ? await fetchJellyfinEpisodesForSeries(config.jellyfin, media.itemId)
        : await fetchJellyfinEpisodes(config.jellyfin, media.itemId);
    } else if (target === "emby") {
      const { fetchEmbyEpisodes } = await import("../utils/embyClient.js");
      episodes = await fetchEmbyEpisodes(config.emby, media.itemId);
    } else if (target === "plex") {
      episodes = await fetchPlexSeriesEpisodes(config.plex, media);
    }
  } catch (error) {
    return { applied: false, reason: `Could not read episodes of the new ${media.type}: ${error.message || String(error)}` };
  }

  const pending = episodes.filter((ep) => {
    if (target === "plex") {
      return Object.prototype.hasOwnProperty.call(ep || {}, "viewCount") && Number(ep.viewCount || 0) <= 0;
    }
    return Boolean(ep?.UserData && typeof ep.UserData === "object")
      && ep.UserData.Played !== true
      && Number(ep.UserData.PlayCount || 0) <= 0;
  });
  let applied = 0;
  for (const ep of pending) {
    const season = ep.ParentIndexNumber ?? ep.parentIndex;
    const episodeNumber = ep.IndexNumber ?? ep.index;
    const showTitle = ep.SeriesName || ep.grandparentTitle || media.title || "Unknown Show";
    const itemId = ep.Id || ep.ratingKey;
    const rawIds = target === "plex"
      ? parsePlexMediaIds(ep, "episode")
      : { ...(ep.ProviderIds || {}), ...(ep.SeriesProviderIds || {}) };
    const episodeMedia = {
      title: `${showTitle} - S${String(season ?? "?").padStart(2, "0")}E${String(episodeNumber ?? "?").padStart(2, "0")}`,
      show_title: showTitle,
      showTitle,
      type: "episode",
      source: target,
      ids: target === "plex" ? rawIds : normalizeProviderIds(rawIds),
      season,
      episode: episodeNumber,
      episodeTitle: ep.Name || ep.name || ep.title || null,
      itemId,
      provider_item_id: itemId,
      provider_items: { [target]: itemId ? [String(itemId)] : [] },
      providerItems: { [target]: itemId ? [String(itemId)] : [] },
      isValid: true,
    };
    annotateWebhookMediaConnection(episodeMedia, { connectionId: media.sourceConnectionId || "", serverId: media.sourceServerId || "" });
    const result = await applyWatchedStateToNewItem(episodeMedia, config).catch(() => ({ applied: false }));
    if (result.applied) applied += 1;
  }

  return {
    applied: applied > 0,
    status: applied > 0 ? "success" : "skipped",
    reason: `Newly added ${media.type}: ${applied} of ${pending.length} unplayed episode(s) marked watched from existing history.`,
  };
}

// Applies an existing watched record to the single server that just reported
// the item as newly added. Deliberately narrow: it marks played on that one
// server and writes no watch history, so a library scan can never manufacture a
// play. The outbound mark is recorded in the loop ledger, which is what stops
// the resulting played webhook from coming back as a fresh watch or a rewatch.
export async function applyWatchedStateToNewItem(media, loadedConfig = null) {
  const target = String(media.source || "").toLowerCase();
  if (!["plex", "emby", "jellyfin"].includes(target)) {
    return { applied: false, reason: "Unknown source platform" };
  }

  const config = loadedConfig || await loadMediaConfig();
  if (!canReceiveState(config, media.sourceConnectionId || target, "watched")) {
    return { applied: false, reason: `${platformLabel(target)} is not configured to receive watched state` };
  }

  // Adding a show or a season announces the container, not the episodes. Walk
  // its children so a series you have already watched arrives watched, and
  // apply each one through this same function so every guard below still holds.
  if (media.type === "series" || media.type === "season") {
    return applyWatchedStateToNewContainer(media, config, target);
  }

  // Current playstate is authoritative over historical watch rows. This keeps
  // a delayed library-added event from reviving an older watch after the user
  // explicitly marked the item unwatched.
  const canonicalState = await getCanonicalWatchState(media).catch(() => null);
  if (canonicalState !== "watched") {
    return {
      applied: false,
      reason: canonicalState === "unwatched"
        ? "Current canonical state is unwatched"
        : "No watched record for this item",
    };
  }

  // Keep the matching history row for its original watched timestamp, which is
  // included in the sync telemetry below.
  const existing = await findWatchedByAnyMediaKey(media).catch(() => null);
  if (!existing) {
    return { applied: false, reason: "No watched record for this item" };
  }

  if (isManagedMovePaused()) return { applied: false, reason: PAUSED_MESSAGE };
  if (isManagedImportOnly(media) || managedMoveLeftOut(existing.watched_at).includes(media.sourceConnectionId || config[target]?.connectionId)) {
    return { applied: false, reason: "Watched before this person moved from a Plex managed user, so it is not sent by itself" };
  }
  const loopStore = createLoopStore();
  const markTargets = [media.sourceConnectionId ? { provider: target, connectionId: media.sourceConnectionId } : target];
  if (rewatchWatchedPushBlock(media, markTargets[0])) return { applied: false, reason: REWATCH_WATCHED_SKIP };
  const leftOut = leftOutTitleReason(media, { provider: target, connectionId: media.sourceConnectionId || config[target]?.connectionId, isPrimary: true }, { itemIds: [media.itemId] });
  if (leftOut) return { applied: false, reason: leftOut };
  let summary;
  try {
    // Prime the durable echo ledger before the media-server request. Jellyfin
    // can deliver UserDataSaved synchronously while the mark-played request is
    // still in flight; writing only after the request leaves a race where the
    // callback is recorded as a fresh watch.
    await recordOutboundPlayedMarks(media, markTargets, loopStore).catch(() => null);
    // This projects a watch Plekt already recorded onto a library item that
    // has only just appeared - a historical backfill, not a new event. Naming
    // the intent lets the provider matrix apply the Plex historical policy, and
    // carrying the original watched_at is what lets Emby and Jellyfin record
    // the real date rather than today.
    const outboundMedia = { ...media, syncIntent: "historical", watched_at: existing.watched_at || media.watched_at };
    let targetResult = null;
    if (target === "plex") targetResult = await markPlexPlayed(config.plex, outboundMedia);
    if (target === "emby") targetResult = await markEmbyPlayed(config.emby, outboundMedia);
    if (target === "jellyfin") targetResult = await markJellyfinPlayed(config.jellyfin, outboundMedia);
    await recordOutboundPlayedMarks(media, markTargets, loopStore).catch(() => null);
    if (targetResult?.status === "skipped_by_policy") {
      return { applied: false, reason: targetResult.detail || "Skipped by the historical sync policy" };
    }
    if (targetResult?.status === "already_matching") {
      return { applied: false, reason: `${platformLabel(target)} already has this item watched` };
    }
    summary = {
      skipped: false,
      status: "success",
      details: `Newly added item marked watched on ${platformLabel(target)} from existing history (watched ${existing.watched_at}).`,
      targetStates: [{ target, status: "success", detail: "Marked watched on add", itemId: targetResult?.itemId || "", itemIds: targetResult?.itemIds || undefined, httpStatus: targetResult?.httpStatus || null }],
    };
  } catch (error) {
    summary = {
      skipped: false,
      status: "error",
      details: `Could not mark newly added item watched on ${platformLabel(target)}: ${error.message || String(error)}`,
      targetStates: [{ target, status: "error", detail: error.message || "Mark failed" }],
    };
  }

  await recordSyncHistory(media, summary, "watched").catch(() => null);
  console.log("New item caught up from history", {
    source: target,
    title: media.title,
    status: summary.status,
  });
  return { applied: summary.status === "success", status: summary.status, reason: summary.details };
}

export { EMBY_LIKE_SOURCES };
