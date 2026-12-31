import { alternateOrderShowId, episodeOrderRevision, readEpisodeOrder } from "./episodeOrder.js";
import { hasEpisodeOrderIdentity, resolveOrderSource, resolveOrderWatch, withOrderIdentity, withStoredOrderIdentity } from "./episodeOrderWatch.js";
import { getCachedTvdbOrderCatalogue } from "./tvdbOrderGateway.js";
import { createPerUserState } from "./perUserState.js";

// Resume positions of shows in an alternate order (such as DVD). A server reports a position under its own episode
// numbers, so the position is given its proven aired episode once, where it comes in, exactly as a watch is. Shows in
// aired order and movies pass through as the same object, without any request.

// A server reports the same item again and again while it is played, so the proven episode of an item is kept for a while.
const PROOF_MS = 15 * 60_000;
const PROOF_MAX = 500;
const proofsForUser = createPerUserState(() => new Map());

function proofKey(media, showId) {
  const itemId = String(media.itemId || media.providerItemId || media.provider_item_id || "").trim();
  if (!itemId) return ""; // Without an item, the numbers have to be read again: another file can have them now.
  const catalogue = getCachedTvdbOrderCatalogue(showId);
  return catalogue ? JSON.stringify([media.source, media.sourceConnectionId || media.source_connection_id || media.connectionId || "", itemId, showId,
    media.season, media.episode, episodeOrderRevision(catalogue, readEpisodeOrder(showId))]) : "";
}

/**
 * Null when the episode is not proven: the position is then neither stored nor sent, because its numbers can name
 * another episode on every other server. The reason is logged.
 */
export async function resolveOrderProgress(media, config, log = console.warn) {
  const showId = hasEpisodeOrderIdentity(media) ? "" : alternateOrderShowId(media);
  if (!showId) return media;
  const own = { ...media, tvdb_id: showId, ids: { ...media.ids, tvdb: showId } };
  try {
    const proofs = proofsForUser();
    const key = proofKey(own, showId);
    const kept = key && proofs.get(key);
    if (kept && Date.now() - kept.at < PROOF_MS) return withOrderIdentity(own, kept.source);
    const source = await resolveOrderSource(own, config);
    if (!source) return media;
    // The first read can be the one that saved the catalogue.
    const saveKey = key || proofKey(own, showId);
    if (saveKey) {
      if (proofs.size >= PROOF_MAX) proofs.clear();
      proofs.set(saveKey, { at: Date.now(), source });
    }
    return withOrderIdentity(own, source);
  } catch (error) {
    log(`Episode order: resume position of "${media?.title || "unknown episode"}" (${media?.source || "unknown source"}) was not used; ${error?.message || String(error)}`);
    return null;
  }
}

/** The media with the verified item of every target, or null when its episode is not proven and nothing may be sent. */
export async function orderProgressForDispatch(media, config) {
  const proven = withStoredOrderIdentity(media);
  if (hasEpisodeOrderIdentity(proven)) return resolveOrderWatch(proven, config, { stateType: "progress" });
  return alternateOrderShowId(proven) ? null : media;
}

export const __clearOrderProgressProofs = () => proofsForUser().clear();
