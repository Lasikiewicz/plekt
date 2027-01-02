import { countPlexWatchedItems, fetchPlexMetadataItem, markPlexPlayedByRatingKey, markPlexUnplayedByRatingKey } from "./plexClient.js";
import { heldSend, isRestoredOnly } from "./lostWatchHolds.js";
import { countEmbyWatchedItems, fetchEmbyItemState, markEmbyPlayedById, markEmbyUnplayedById } from "./embyClient.js";
import { countJellyfinWatchedItems, fetchJellyfinItemState, markJellyfinPlayedById, markJellyfinUnplayedById } from "./jellyfinClient.js";
import { plexIdsFromItem, writePlexIds } from "./plexIdWrite.js";
import { readSiloAuthoritativeItemState, markSiloPlayed, markSiloUnplayed } from "./siloWriteback.js";
import { fetchAllSiloProgress } from "./siloSyncClient.js";
import { isEmbyLikePlayed } from "./watchDates.js";
import { fileEpisodes } from "./sharedEpisodeFiles.js";
import { embyMatchAdapter } from "./syncWizardMatchEmby.js";
import { jellyfinMatchAdapter } from "./syncWizardMatchJellyfin.js";
import { decideEmbyLikeMatch, idsFromProviderIds } from "./syncWizardMatchEmbyLike.js";
import { MATCH_VERDICTS } from "./syncWizardMatchCore.js";

// Native, per-item provider operations the wizard stages share. Every function takes the
// connection's own config and a native item id, never a title, so a write lands on exactly the
// item the scan recorded. Tests inject fakes with the same shape; nothing here runs in them.
//
//   readPlayed(provider, config, itemId) -> true | false | null   (null: item missing or unknown)
//   readState(provider, config, itemId) -> { played, positionMs, durationMs, file? }   (file: the numbers of an Emby or Jellyfin file holding several episodes)
//   markUnplayed(provider, config, { itemId, media, appConfig }) -> { status, ... }
//   readIds(provider, config, itemId) -> { imdb, tmdb, tvdb } | null   (null: item missing; Plex only)
//   writeIds(provider, config, { itemId, ids, title, year }) -> { status, ... }   (Plex only; Emby and Jellyfin get IDs
//                                                                  through their own match path, see syncWizardMatch*.js)
//   libraryFingerprint(provider, config, libraryId) -> string     ("" when no cheap probe exists)

const clean = (value) => String(value ?? "").trim();

export async function readPlayed(provider, config, itemId) {
  return (await readState(provider, config, itemId)).played;
}

// The same read with the saved position in milliseconds and the running time (0 when not known). Silo's item answer
// often leaves the position out; keptPositions.js reads its progress list for that.
export async function readState(provider, config, itemId) {
  const id = clean(itemId);
  const missing = { played: null, positionMs: 0, durationMs: 0 };
  if (!id) return missing;
  if (provider === "plex") {
    const item = await fetchPlexMetadataItem(config, id, { lane: "interactive" });
    return item ? { played: Number(item.viewCount || 0) > 0, positionMs: Number(item.viewOffset) || 0, durationMs: Number(item.duration) || 0 } : missing;
  }
  if (provider === "emby" || provider === "jellyfin") {
    const fetchState = provider === "emby" ? fetchEmbyItemState : fetchJellyfinItemState;
    const item = await fetchState(config, id, { lane: "interactive" });
    return item ? { played: isEmbyLikePlayed(item), positionMs: (Number(item.UserData?.PlaybackPositionTicks) || 0) / 10_000, durationMs: (Number(item.RunTimeTicks) || 0) / 10_000,
      ...(fileEpisodes(item).length > 1 ? { file: { ParentIndexNumber: item.ParentIndexNumber, IndexNumber: item.IndexNumber, IndexNumberEnd: item.IndexNumberEnd } } : {}) } : missing;
  }
  if (provider === "silo") {
    const state = await readSiloAuthoritativeItemState({ ...siloAccess(config), contentId: id });
    return state.notFound ? missing : { played: state.playedKnown ? state.played === true : null, positionMs: (Number(state.positionSeconds) || 0) * 1000, durationMs: (Number(state.durationSeconds) || 0) * 1000 };
  }
  throw new Error(`Unsupported provider ${provider}`);
}

const siloAccess = (config) => ({
  baseUrl: clean(config?.baseUrl || config?.url), apiKey: clean(config?.apiKey || config?.credential),
  profileId: clean(config?.profileId || config?.userId || config?.remoteUserId),
});

// What a Silo profile is part way through: item id to { positionMs, durationMs }.
export async function readSiloPositions(config) {
  const { items, truncated } = await fetchAllSiloProgress({ ...siloAccess(config), status: "in_progress" });
  if (truncated) throw new Error("Silo's progress list did not reach its last page");
  return new Map(items.map((row) => [clean(row.media_item_id ?? row.content_id), {
    positionMs: Number(row.position_ms) || (Number(row.position_seconds) || 0) * 1000, durationMs: (Number(row.duration_seconds) || 0) * 1000,
  }]));
}

export async function markUnplayed(provider, config, { itemId, media, appConfig }) {
  if (provider === "plex") return markPlexUnplayedByRatingKey(config, itemId, { lane: "interactive" });
  if (provider === "emby") return markEmbyUnplayedById(config, itemId, { lane: "interactive" });
  if (provider === "jellyfin") return markJellyfinUnplayedById(config, itemId, { lane: "interactive" });
  // Silo writeback resolves the item by provider ids through its own webhook path; the caller
  // reads the native item back afterwards, so a copy it did not reach shows as a failure.
  if (provider === "silo") return markSiloUnplayed(media, config, { config: appConfig });
  throw new Error(`Unsupported provider ${provider}`);
}

// The clients report `datePlayed` only when the request that carried it was the one the server accepted.
const withDateApplied = (result) => ({ ...result, dateApplied: Boolean(result?.datePlayed) });

// Mark one native item played. `playedAt` (ISO) is Plekt's own watched date: Emby and Jellyfin
// take it (DatePlayed), Silo takes it as the writeback source timestamp, Plex's scrobble cannot
// carry one and stamps the server's current time (the result says "datePlayed: false").
export async function markPlayed(provider, config, { itemId, media, playedAt = "", appConfig }) {
  if (isRestoredOnly({ ...media, watched_at: playedAt || media?.watched_at })) return heldSend(provider);
  if (provider === "plex") return { ...(await markPlexPlayedByRatingKey(config, itemId, { lane: "interactive" })), dateApplied: false };
  if (provider === "emby") return withDateApplied(await markEmbyPlayedById(config, itemId, { lane: "interactive", playedAt }));
  if (provider === "jellyfin") return withDateApplied(await markJellyfinPlayedById(config, itemId, { lane: "interactive", playedAt }));
  if (provider === "silo") return markSiloPlayed({ ...media, watched_at: playedAt || media?.watched_at }, config, { config: appConfig });
  throw new Error(`Unsupported provider ${provider}`);
}

// Emby and Jellyfin keep IDs in the item's ProviderIds; the write is their identify API (Apply), not a plain setter.
const embyLikeMatch = {
  emby: { fetchState: fetchEmbyItemState, adapter: embyMatchAdapter },
  jellyfin: { fetchState: fetchJellyfinItemState, adapter: jellyfinMatchAdapter },
};

export async function readIds(provider, config, itemId) {
  if (embyLikeMatch[provider]) {
    const item = await embyLikeMatch[provider].fetchState(config, clean(itemId), { lane: "interactive" });
    return item ? idsFromProviderIds(item.ProviderIds) : null;
  }
  if (provider !== "plex") throw new Error(`Reading IDs is not supported for ${provider}`);
  const item = await fetchPlexMetadataItem(config, clean(itemId), { lane: "interactive" });
  return item ? plexIdsFromItem(item) : null;
}

// Emby and Jellyfin: one identify candidate that agrees with Plekt's IDs is applied, the same rule as Pull in
// (decideEmbyLikeMatch). Zero or several agreeing candidates write nothing and return the verdict.
export async function writeIds(provider, config, { itemId, ids, expectedIds, title = "", year = null, searchTitle = "", searchYear = null }, beforeWrite) {
  if (embyLikeMatch[provider]) {
    const { adapter } = embyLikeMatch[provider];
    const id = clean(itemId);
    const candidates = await adapter.ops.candidates(config, id, { title: clean(searchTitle) || clean(title), year: searchYear ?? year });
    const decision = decideEmbyLikeMatch({ plektIds: ids, candidates });
    if (decision.verdict !== MATCH_VERDICTS.match) return { status: "not_applied", verdict: decision.verdict, error: `identify found ${decision.verdict === MATCH_VERDICTS.none ? "no candidate" : "no single candidate that agrees"}` };
    beforeWrite?.();
    await adapter.apply({ config, itemId: id, candidate: decision.chosen });
    return { status: "fulfilled", matchedTo: decision.chosen.ids };
  }
  if (provider !== "plex") throw new Error(`Writing IDs is not supported for ${provider}`);
  return writePlexIds(config, clean(itemId), ids, { title, year, searchTitle, searchYear, expectedIds, beforeWrite, lane: "interactive" });
}

// Watched-item count of one library: one request per library for Plex, Emby and Jellyfin.
// Silo has no count endpoint (it would be a full scan), so it reports "" and is not compared;
// the per-item read in each stage's recheck covers it.
export async function libraryFingerprint(provider, config, libraryId) {
  const count = { plex: countPlexWatchedItems, emby: countEmbyWatchedItems, jellyfin: countJellyfinWatchedItems }[provider];
  if (!count) return "";
  return `watched:${await count(config, { libraryIds: [libraryId] })}`;
}

export const defaultProviderOps = Object.freeze({ readPlayed, readState, readSiloPositions, markPlayed, markUnplayed, readIds, writeIds, libraryFingerprint });
