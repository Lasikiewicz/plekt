import { PAUSED_MESSAGE, isManagedMovePaused, managedMoveLeftOut } from "../utils/managedProfilePause.js";
import { isManagedImportOnly } from "../utils/managedProfileUnwatch.js";
import { isRestoredOnly } from "../utils/lostWatchHolds.js";
import { leftOutTitleReason } from "../utils/leftOutTitles.js";
import { REWATCH_WATCHED_SKIP, rewatchWatchedPushBlock } from "../utils/rewatchShield.js";
import { createLoopStore } from "../utils/loopStore.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { markPlexPlayed } from "../utils/plexClient.js";
import { fetchPlexSeriesCopies } from "../utils/plexSeriesCopies.js";
import { forgetReplacedEmbySeries, markEmbyPlayed } from "../utils/embyClient.js";
import { forgetReplacedJellyfinSeries, markJellyfinPlayed } from "../utils/jellyfinClient.js";
import { normalizeProviderIds, parsePlexGuids } from "../utils/parsers.js";
import { recordOutboundPlayedMarks } from "../utils/syncOrchestrator.js";
import { withSeriesIdentity } from "../utils/seriesIdentity.js";
import { getConnectionConfig } from "../utils/connectionConfig.js";
import { canReceiveState } from "../utils/syncRoles.js";
import { annotateWebhookMediaConnection } from "../utils/webhookConnectionScope.js";
import { findWatchedByAnyMediaKey, getCanonicalWatchState, getKnownShowIdentityForTitle, showTitleFrom } from "../utils/dataRepo.js";
import { readEpisodeOrder } from "../utils/episodeOrder.js";
import { EPISODE_LISTS, episodeListKey } from "../utils/episodeOrderTargets.js";
import { episodeOrderSkipResult, hasEpisodeOrderIdentity, resolveOrderWatch } from "../utils/episodeOrderWatch.js";
import { getActiveDataDir } from "../utils/userContext.js";
import { isAlternateOrder } from "../utils/tvdbOrderTypes.js";
import { TARGET_DECISIONS, watchTargetPolicy } from "../utils/watchSyncPolicy.js";
import { recordSyncHistory, platformLabel } from "./syncRecording.js";

const EMBY_LIKE_SOURCES = new Set(["emby", "jellyfin"]);

// How two Plex items compare as episodes: "same" when they share an episode ID and none differs, "different" when IDs
// differ and none is shared, else "" for not proven.
function comparePlexEpisodes(left, right) {
  const idsOf = (ep) => ({ ...parsePlexGuids(ep), plex: String(ep.guid || "").startsWith("plex://episode/") ? ep.guid : "" });
  const [a, b] = [idsOf(left), idsOf(right)];
  const known = Object.keys(a).filter((kind) => a[kind] && b[kind]);
  const shared = known.filter((kind) => a[kind] === b[kind]).length;
  if (shared) return shared === known.length ? "same" : "";
  return known.length ? "different" : "";
}

const plexNumbers = (ep) => (ep.parentIndex == null || ep.index == null ? "" : `${ep.parentIndex}:${ep.index}`);

// One write covers every Plex copy of an episode, so its copies are taken together, but only when an episode ID proves
// that they are the same. Libraries can number a show differently, and then the same numbers are another episode in each.
function groupPlexCopies(unplayed) {
  const groups = [];
  for (const ep of unplayed) {
    const numbers = plexNumbers(ep);
    const group = numbers && groups.find((items) => plexNumbers(items[0]) === numbers && items.every((item) => comparePlexEpisodes(item, ep) === "same"));
    if (group) group.push(ep);
    else groups.push([ep]);
  }
  return groups;
}

// Fans a newly added show or season out to its episodes on the server that
// announced it. Only episodes that server currently reports as unplayed are
// considered, so nothing is re-marked, and each one still has to have a watched
// record in Plekt before anything is written. Plex is asked for every library
// that has the show, because the new one can be a second copy.
async function applyWatchedStateToNewContainer(media, config, target) {
  let episodes = [];
  let plexShowIds = null;
  const episodeLists = new Map();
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
      const read = media.itemId && await fetchPlexSeriesCopies(config.plex, media, { refresh: true, monitoredOnly: true, announcedKey: media.itemId });
      plexShowIds = parsePlexGuids(read?.announced || {});
      // With only a title it can be another show.
      if (!Object.values(plexShowIds).some(Boolean)) return { applied: false, reason: `Plex gave no IDs for the show of this new ${media.type}, so nothing was marked` };
      episodes = read.copies.flat();
      episodeLists.set(episodeListKey("plex", config.plex, true), Promise.resolve(read));
    }
  } catch (error) {
    return { applied: false, reason: `Could not read episodes of the new ${media.type}: ${error.message || String(error)}` };
  }

  const unplayed = episodes.filter((ep) => {
    // Plex leaves viewCount out for an episode that was never played.
    if (target === "plex") return Boolean(ep?.ratingKey) && !(Number(ep.viewCount || 0) > 0);
    return Boolean(ep?.UserData && typeof ep.UserData === "object")
      && ep.UserData.Played !== true
      && Number(ep.UserData.PlayCount || 0) <= 0;
  });
  const pending = target === "plex" ? groupPlexCopies(unplayed) : unplayed.map((ep) => [ep]);
  let applied = 0;
  for (const copies of pending) {
    const [ep] = copies;
    const season = ep.ParentIndexNumber ?? ep.parentIndex;
    const episodeNumber = ep.IndexNumber ?? ep.index;
    const showTitle = ep.SeriesName || ep.grandparentTitle || media.title || "Unknown Show";
    const itemId = ep.Id || ep.ratingKey;
    const itemIds = copies.map((copy) => copy.Id || copy.ratingKey).filter(Boolean).map(String);
    const episodeMedia = {
      title: `${showTitle} - S${String(season ?? "?").padStart(2, "0")}E${String(episodeNumber ?? "?").padStart(2, "0")}`,
      show_title: showTitle,
      showTitle,
      type: "episode",
      source: target,
      ids: plexShowIds || normalizeProviderIds({ ...(ep.ProviderIds || {}), ...(ep.SeriesProviderIds || {}) }),
      ...(plexShowIds ? { show_imdb_id: plexShowIds.imdb, show_tmdb_id: plexShowIds.tmdb, show_tvdb_id: plexShowIds.tvdb, showIdsProven: true } : {}),
      season,
      episode: episodeNumber,
      episodeTitle: ep.Name || ep.name || ep.title || null,
      itemId,
      seriesItemId: ep.grandparentRatingKey || ep.SeriesId || "",
      provider_item_id: itemId,
      provider_items: { [target]: itemIds },
      providerItems: { [target]: itemIds },
      exactProviderItems: true,
      // Another copy has a different episode at these numbers, so the numbers do not say which one this is.
      ambiguousNumbers: target === "plex" && Boolean(plexNumbers(ep)) && episodes.some((other) => plexNumbers(other) === plexNumbers(ep) && comparePlexEpisodes(other, ep) === "different"),
      [EPISODE_LISTS]: episodeLists,
      isValid: true,
    };
    annotateWebhookMediaConnection(episodeMedia, { connectionId: media.sourceConnectionId || "", serverId: media.sourceServerId || "" });
    // Plekt files an episode under its show's IDs, and the list gives the episode's own.
    const identified = plexShowIds ? episodeMedia : await withSeriesIdentity(episodeMedia, config).catch(() => episodeMedia);
    const result = await applyWatchedStateToNewItem(identified, config).catch(() => ({ applied: false }));
    if (result.applied) applied += 1;
  }

  return {
    applied: applied > 0,
    status: applied > 0 ? "success" : "skipped",
    reason: `Newly added ${media.type}: ${applied} of ${pending.length} unplayed episode(s) marked watched from existing history.`,
  };
}

// The show's episode order decides what the server's numbers mean. For a show in DVD or another order the episode is
// proven by its item and TVDB ID and gets its aired numbers; without that proof this throws, and nothing is marked.
async function resolveNewEpisodeOrder(media, config, target) {
  const isAlternate = (id) => Boolean(id) && isAlternateOrder(readEpisodeOrder(String(id)).order);
  // Without the show's own ID the event may carry the episode's, so the show is also looked up by its title.
  const candidates = media.show_tvdb_id
    ? [media.show_tvdb_id]
    : [media.ids?.tvdb, (await getKnownShowIdentityForTitle(media.show_title || media.showTitle || showTitleFrom(media.title)))?.tvdb_id];
  const showId = candidates.find(isAlternate);
  const forget = { emby: forgetReplacedEmbySeries, jellyfin: forgetReplacedJellyfinSeries }[target];
  const server = (media.sourceConnectionId && getConnectionConfig(config, media.sourceConnectionId)) || config[target];
  if (forget && server?.baseUrl) forget(server, { ...media, title: media.show_title || media.showTitle || media.title, ids: { ...media.ids, ...(showId ? { tvdb: String(showId) } : {}) } });
  if (!showId) return media;
  return resolveOrderWatch({ ...media, tvdb_id: String(showId), ids: { ...media.ids, tvdb: String(showId) }, syncTargets: [target] }, config, { stateType: "watched" });
}

// A show or season is written one episode at a time, which can take minutes. The server gets its answer before that,
// and shows added together are done one after another. The caller's user context goes along with the promise.
// `loadConfig` runs when the turn comes, because the settings can change meanwhile; without a result nothing is marked.
// The same show or season announced again while it still waits is done once.
let containerQueue = Promise.resolve();
const waitingContainers = new Map();
export function queueNewContainer(media, loadConfig) {
  const key = JSON.stringify([getActiveDataDir(), media?.source, media?.sourceConnectionId || media?.sourceServerId || "", media?.type, media?.itemId]);
  if (media?.itemId && waitingContainers.has(key)) return waitingContainers.get(key);
  containerQueue = containerQueue.then(async () => {
    waitingContainers.delete(key);
    const config = await loadConfig();
    const result = config ? await applyWatchedStateToNewItem(media, config) : { applied: false, reason: "The server is no longer set up" };
    console.log("New show or season checked against history", { source: media.source, title: media.title, applied: result.applied, reason: result.reason });
  }).catch((error) => { console.error("New-item watched-state apply failed", error); });
  waitingContainers.set(key, containerQueue);
  return containerQueue;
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

  // Checked before anything is claimed as Plekt's own write: a mark that is never sent would hide a real play.
  const policy = watchTargetPolicy({ target, connectionId: media.sourceConnectionId || config[target]?.connectionId || "", config, intent: "historical", state: "watched" });
  if (policy.decision !== TARGET_DECISIONS.SEND) return { applied: false, reason: policy.detail };

  // Adding a show or a season announces the container, not the episodes. Walk
  // its children so a series you have already watched arrives watched, and
  // apply each one through this same function so every guard below still holds.
  if (media.type === "series" || media.type === "season") {
    return applyWatchedStateToNewContainer(media, config, target);
  }

  if (media.type === "episode") {
    try {
      media = await resolveNewEpisodeOrder(media, config, target);
      // Throws when the episode may be in a copy that could not be read. Checked here, before a mark is claimed.
      const server = (media.sourceConnectionId && getConnectionConfig(config, media.sourceConnectionId)) || config[target];
      const orderSkip = episodeOrderSkipResult(media, target, server);
      if (orderSkip) throw new Error(orderSkip.detail);
      if (media.ambiguousNumbers && !hasEpisodeOrderIdentity(media)) throw new Error("Its copies have a different episode at the same season and episode number");
    } catch (error) {
      console.warn(`New episode not marked watched: "${media.title}" on ${platformLabel(target)}; ${error.message || error}`);
      return { applied: false, reason: error.message || String(error) };
    }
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
  // History is also matched by title, and another show can have the same one.
  const sharedKinds = media.showIdsProven ? ["imdb", "tmdb", "tvdb"].filter((kind) => media.ids[kind] && existing[`${kind}_id`]) : [];
  if (sharedKinds.length && !sharedKinds.some((kind) => String(media.ids[kind]) === String(existing[`${kind}_id`]))) {
    return { applied: false, reason: "The watched record is of another show with the same title" };
  }

  if (isManagedMovePaused()) return { applied: false, reason: PAUSED_MESSAGE };
  if (isRestoredOnly(media)) return { applied: false, reason: "Restored in Plekt only, so it is not sent by itself" };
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
    const outboundMedia = { ...media, syncIntent: "historical", watched_at: existing.watched_at || media.watched_at,
      ...(target === "plex" ? { targetHistoricalWatchedSync: true } : {}) }; // The policy check above allowed it
    let targetResult = null;
    if (target === "plex") targetResult = await markPlexPlayed(config.plex, outboundMedia);
    if (target === "emby") targetResult = await markEmbyPlayed(config.emby, outboundMedia);
    if (target === "jellyfin") targetResult = await markJellyfinPlayed(config.jellyfin, outboundMedia);
    await recordOutboundPlayedMarks(media, markTargets, loopStore).catch(() => null);
    if (targetResult?.status === "skipped_by_policy") {
      return { applied: false, reason: targetResult.detail || "Skipped by the historical sync policy" };
    }
    if (["not_found", "skipped"].includes(targetResult?.status)) {
      return { applied: false, reason: targetResult.detail || `${platformLabel(target)} does not have this item` };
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
