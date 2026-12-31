import { db, parseJson } from "../db.js";
import { alternateOrderShowId, storedOrderIdentity, dvdToAired, readEpisodeOrder, orderLinks, episodeOrderError, episodeOrderRevision, assertNoDvdContainer, provenanceOrder } from "./episodeOrder.js";
import { AIRED_ORDER, isAlternateOrder } from "./tvdbOrderTypes.js";
export { assertOrderInsert } from "./episodeOrder.js";
import { getTvdbOrderCatalogue, getCachedTvdbOrderCatalogue } from "./tvdbOrderGateway.js";
import { readShowNumbering } from "./seasonSource.js";
import { resolveEpisodeOrderTargets, resolveSourceOrderEpisode } from "./episodeOrderTargets.js";
import { loadMediaConfig } from "./configStore.js";
import { enqueueEpisodeOrderConflict } from "./manualWatchReview.js";
import { getConnectionConfig, listEffectiveServerConnections, upNextMirrorServerId } from "./connectionConfig.js";
import { providerItemScopeKey } from "./providerItemIds.js";

const verifiedOrder = Symbol("verified episode-order dispatch");
// Compared in memory only, within seconds of being made; deliberately not hashed or stored.
const binding = section => JSON.stringify([section?.connectionId,section?.serverId,section?.baseUrl,section?.token,section?.apiKey,section?.userId,section?.disabled,section?.sync]);

function configWithConnectionOverlay(config = {}, provider = "", section = null, connectionId = "") {
  const conn = section || (connectionId ? getConnectionConfig(config, connectionId) : null);
  if (!provider || !conn) return config || {};
  const connId = String(connectionId || conn.connectionId || "").trim();
  return {
    ...(config || {}),
    [provider]: conn,
    ...(connId && connId !== `legacy:${provider}`
      ? { connections: { ...(config?.connections || {}), [connId]: conn } }
      : {}),
  };
}

function sourceConfigForOrder(record = {}, config = {}) {
  const source = String(record?.source || "").trim().toLowerCase();
  const provider = ["plex", "emby", "jellyfin"].find((p) => source.startsWith(p)) || "";
  const connId = String(record?.sourceConnectionId || record?.source_connection_id || record?.connectionId || record?.connection_id || "").trim();
  if (!provider || !connId) return config;
  const conn = getConnectionConfig(config, connId);
  if (!conn || (conn.provider && conn.provider !== provider)) return config;
  return { ...(config || {}), [provider]: conn };
}

function provenanceOf(record) {
  const value = record.watch_provenance || record.watchProvenance || {};
  return typeof value === "string" ? parseJson(value) || {} : value;
}
const idOf = record => String(record.tvdb_id || record.tvdbId || record.tvdb || record.ids?.tvdb || "");
const isEpisode = record => String(record.media_type || record.mediaType || record.type || "").toLowerCase() === "episode";
const code = (s,e) => `S${String(s).padStart(2,"0")}E${String(e).padStart(2,"0")}`;

// The one aired episode a record means, read from its stored identity or at its source. Null when its numbers are aired
// already (an aired-order show, or no episode). Throws when the episode is not proven.
async function resolveSourceIdentity(record, config, { display = false } = {}) {
  assertNoDvdContainer(record);
  if (!isEpisode(record)) return null;
  const provenance = provenanceOf(record);
  const identity = provenance.episode_order;
  const tvdbId = idOf(record) || String(identity?.tvdbId || "");
  if (!tvdbId && isAlternateOrder(record.numbering_source)) throw episodeOrderError("A verified TVDB show identity is required. No watched state was changed.");
  if (!tvdbId || (!identity && readEpisodeOrder(tvdbId).order === AIRED_ORDER && !isAlternateOrder(record.numbering_source))) return null;
  if (readShowNumbering(tvdbId).rowNumbering !== "tvdb") throw episodeOrderError("Episode order mapping requires verified local aired episode identities. This show's stored TMDB numbering needs review; nothing was changed.");
  // The order the record is read in: its stored identity, else the order the
  // client displayed it in, else the show's selected order.
  const order = identity ? provenanceOrder(identity) : isAlternateOrder(record.numbering_source) ? record.numbering_source : readEpisodeOrder(tvdbId).order;
  let dvd, aired;
  if (display && !identity && isAlternateOrder(order)) ({ dvd, aired } = await dvdToAired(tvdbId, record.season, record.episode, order));
  else {
    const catalogue = await getTvdbOrderCatalogue(tvdbId);
    const links = orderLinks(catalogue, readEpisodeOrder(tvdbId), order);
    if (!identity && (record.id || record.watchRecordId || record.watch_record_id)) throw episodeOrderError("This stored episode has no verified aired identity. No watched state was changed.");
    const sourceAired = !identity ? await resolveSourceOrderEpisode({media:record,config:sourceConfigForOrder(record, config),catalogue,order,links}) : null;
    if (identity && String(identity.tvdbId) !== tvdbId) throw episodeOrderError();
    const link = sourceAired ? links.find(m=>m.airedId === sourceAired.id) : links.find(m => m.dvdId === Number(identity.dvdId) && m.airedId === Number(identity.airedId));
    dvd = link && catalogue.orders[order]?.find(e=>e.id === link.dvdId);
    aired = link && catalogue.orders[AIRED_ORDER].find(e=>e.id === link.airedId);
    if (!aired || (identity && (Number(record.season) !== aired.season || Number(record.episode) !== aired.episode))) throw episodeOrderError();
  }
  return { tvdbId, provenance, order, dvd, aired };
}

// Existing unproven rows at the storage coordinate may mean a different
// episode under a media server's own order. Never merge or replace those.
async function assertNoUnprovenHistory(tvdbId, aired) {
  const collisions = db.prepare("SELECT * FROM watch_history WHERE media_type='episode' AND tvdb_id=? AND season=? AND episode=?").all(tvdbId, aired.season, aired.episode);
  const catalogue = await getTvdbOrderCatalogue(tvdbId);
  // Plex Personal Media rows are Plekt-only (never dispatched, placeholder dates) and are not an episode-order identity, so they never block a write.
  const conflicts = collisions.filter(row=>row.source !== "plex_personal_media" && Number(provenanceOf(row).episode_order?.airedId) !== aired.id);
  if (conflicts.length) {
    for (const row of conflicts.filter(row => !provenanceOf(row).episode_order)) enqueueEpisodeOrderConflict(row, { season: aired.season, episode: aired.episode, name: aired.name, id: aired.id }, episodeOrderRevision(catalogue, readEpisodeOrder(tvdbId)));
    throw episodeOrderError("Existing history at this coordinate needs episode identity review. No watched state was changed.");
  }
  return catalogue;
}

const airedTitle = (record, aired) => String(record.title || "").replace(/\bS\d+E\d+\b/i, code(aired.season, aired.episode));

/**
 * The aired numbers and proof for a resume position, read at its source only: no target is asked. Returns null when the
 * numbers are aired already; throws when the episode is not proven. Use resolveOrderProgress, which keeps the answer.
 */
export async function resolveOrderSource(record, config) {
  const source = await resolveSourceIdentity(record, config);
  if (!source) return null;
  const { tvdbId, order, dvd, aired } = source;
  await assertNoUnprovenHistory(tvdbId, aired);
  return { tvdbId, season: aired.season, episode: aired.episode, identity: { tvdbId, dvdId: dvd.id, airedId: aired.id, order } };
}

/** The media under its aired numbers. Native item IDs of other servers are dropped; Silo's are aired already. */
export function withOrderIdentity(media, { tvdbId, season, episode, identity }) {
  const items = Object.fromEntries(Object.entries(media.providerItems || media.provider_items || {}).filter(([key]) => key === "silo" || key.startsWith("silo:")));
  const watchProvenance = { ...provenanceOf(media), episode_order: identity };
  return { ...media, tvdb_id: tvdbId, ids: { ...media.ids, tvdb: tvdbId }, season, episode, numbering_source: undefined, media_key: undefined, mediaKey: undefined,
    title: airedTitle(media, { season, episode }), provider_items: items, providerItems: items, provider_item_id: undefined, providerItemId: undefined,
    watch_provenance: watchProvenance, watchProvenance };
}

export async function resolveOrderWatch(record, config, {
  display = false,
  stateType = /unwatch|unplayed/.test(record.sync_action || record.syncAction || record.phase || "") ? "unwatched" : "watched",
  connectionId = "",
  targetProvider = "",
  targetConfig = null,
} = {}) {
  const source = await resolveSourceIdentity(record, config, { display });
  if (!source) return record;
  const { tvdbId, provenance, order, dvd, aired } = source;
  const cleanConnId = String(connectionId || targetConfig?.connectionId || "").trim();
  const resolvedTargetSection = targetConfig || (cleanConnId ? getConnectionConfig(config, cleanConnId) : null);
  const resolvedTargetProvider = String(targetProvider || resolvedTargetSection?.provider || "").trim().toLowerCase();
  const effectiveConfig = resolvedTargetProvider && resolvedTargetSection
    ? configWithConnectionOverlay(config, resolvedTargetProvider, resolvedTargetSection, cleanConnId)
    : config;
  const resolved = await resolveEpisodeOrderTargets({ aired, media:record, config:effectiveConfig, stateType });
  const catalogue = await assertNoUnprovenHistory(tvdbId, aired);
  const finalProviderItems = { ...(resolved.providerItems || {}) };
  const bindings = Object.fromEntries(["plex","emby","jellyfin"].map(p=>[p,binding(effectiveConfig?.[p])]));
  for (const p of ["plex", "emby", "jellyfin"]) {
    const section = effectiveConfig?.[p];
    if (!section) continue;
    // The bare key is refused once the media names another server, so the verified item is also kept under the exact
    // server it was read from. A server entered by hand is `legacy:<provider>`, and its section may name only its server ID.
    const sectionConnId = upNextMirrorServerId(effectiveConfig, p);
    bindings[sectionConnId] = binding(section);
    if (!finalProviderItems[p]) continue;
    finalProviderItems[providerItemScopeKey(p, { connectionId: sectionConnId })] = [...finalProviderItems[p]];
    if (!section.connectionId && section.serverId) finalProviderItems[providerItemScopeKey(p, { serverId: section.serverId })] = [...finalProviderItems[p]];
  }
  // Silo addresses an episode by its aired numbers, so a Silo item is kept only when it names the resolved aired episode.
  const siloItem = `episode-tvdb-${tvdbId}-${aired.season}-${aired.episode}`;
  for (const [key, value] of Object.entries(record.providerItems || record.provider_items || {})) {
    if (key !== "silo" && !key.startsWith("silo:")) continue;
    const ids = (Array.isArray(value) ? value : [value]).map((id) => String(id ?? "").trim()).filter(Boolean);
    if (ids.length && ids.every((id) => id.toLowerCase() === siloItem)) finalProviderItems[key] = ids;
  }
  if (resolvedTargetProvider && resolvedTargetSection && cleanConnId) {
    bindings[cleanConnId] = binding(resolvedTargetSection);
    if (finalProviderItems[resolvedTargetProvider]) {
      const scopedKey = providerItemScopeKey(resolvedTargetProvider, { connectionId: cleanConnId });
      if (scopedKey) finalProviderItems[scopedKey] = [...finalProviderItems[resolvedTargetProvider]];
    }
  }
  return { ...record, tvdb_id:tvdbId, ...(record.ids ? {ids:{...record.ids,tvdb:tvdbId}} : {}), season:aired.season, episode:aired.episode, numbering_source:undefined,
    title:airedTitle(record, aired),
    provider_items:finalProviderItems, providerItems:finalProviderItems, provider_item_id:undefined, providerItemId:undefined,
    provider_overrides:resolved.targets.traktOverride ? {trakt:resolved.targets.traktOverride} : undefined,
    traktOverride:resolved.targets.traktOverride,
    watch_provenance:{...provenance, episode_order:{tvdbId,dvdId:dvd.id,airedId:aired.id,order}, ...(resolved.targets.traktOverride ? {provider_overrides:{trakt:resolved.targets.traktOverride}} : {})},
    watchProvenance:{...provenance,episode_order:{tvdbId,dvdId:dvd.id,airedId:aired.id,order}},
    [verifiedOrder]:{at:Date.now(),stateType,revision:episodeOrderRevision(catalogue,readEpisodeOrder(tvdbId)),season:aired.season,episode:aired.episode,items:finalProviderItems,bindings,traktProblem:resolved.traktProblem,
      skipped:Object.fromEntries(Object.entries(resolved.skipped || {}).map(([p, detail]) => [p, { detail, incomplete: Boolean(resolved.incomplete?.includes(p)), binding: binding(effectiveConfig?.[p]) }]))},
  };
}

/** True for an episode that already carries a verified episode-order identity. */
export function hasEpisodeOrderIdentity(media) {
  return Boolean(media && isEpisode(media) && provenanceOf(media).episode_order);
}

/** True when a resume position may be written only at a verified item: the numbers can name another episode on a server. */
export function isOrderProgress(media) {
  return hasEpisodeOrderIdentity(media) || Boolean(alternateOrderShowId(media));
}

/**
 * Gives a resume position the identity of the stored row it was read from: the same show, numbers and position. Rows
 * saved before the identity was stored have none, and their numbers can be a server's own, so those stay unproven.
 */
export function withStoredOrderIdentity(media) {
  if (!isEpisode(media) || hasEpisodeOrderIdentity(media)) return media;
  const tvdbId = alternateOrderShowId(media);
  if (!tvdbId) return media;
  const positionMs = Math.round(Number(media.positionMs ?? media.offsetMs ?? 0));
  const row = positionMs > 0 && db.prepare("SELECT season, episode, episode_order FROM playback_progress WHERE media_type='episode' AND tvdb_id=? AND season=? AND episode=? AND position_ms=? AND episode_order IS NOT NULL")
    .get(tvdbId, media.season, media.episode, positionMs);
  const identity = row && storedOrderIdentity(row);
  return identity ? withOrderIdentity(media, { tvdbId, season: row.season, episode: row.episode, identity }) : media;
}

export const UNPROVEN_PROGRESS = "This show uses another episode order in Plekt, and it is not proven which episode this position belongs to, so it was not sent";

/** True when a write may reach only the item IDs on the media, because its numbers can name another episode there. */
export function writesExactItems(media) {
  return Boolean(media?.exactProviderItems) || hasEpisodeOrderIdentity(media);
}

// A media server without the show or a file for the exact episode, or with an
// episode that cannot be told apart, is skipped (not_found) rather than written by
// its aired numbers, which under that server's own order can name a different
// episode. Call after prepareEpisodeOrderTarget with the same server section. When
// the server could not be read, the write to this app fails instead, so it can be retried.
export function episodeOrderSkipResult(media, provider, section) {
  const skip = media?.[verifiedOrder]?.skipped?.[provider];
  if (!skip || skip.binding !== binding(section)) return null;
  if (skip.incomplete) throw new Error(skip.detail);
  return { platform: provider, status: "not_found", detail: skip.detail };
}

/**
 * Why the verified episode was not found on Trakt, as an error, or null. Its aired numbers must then never be sent.
 * `not_found` when Trakt answered and has no such exact episode; otherwise the write failed and can be retried.
 */
export function episodeOrderTraktError(media) {
  const problem = media?.[verifiedOrder]?.traktProblem;
  if (!problem) return null;
  return Object.assign(new Error(problem.detail), problem.retryable ? {} : { code: "not_found", episodeOrderUnmatched: true });
}

// Polling, notification and live-session paths build their own media and must
// translate a non-Aired order exactly as the webhook does, before any dedupe or
// playstate lookup: those lookups key on the coordinate, and a native coordinate
// could collide with a different real aired episode. A refusal writes nothing and
// is logged with its reason; the caller skips just this item.
export async function resolveOrderMediaForPolling(media, config, log = console.warn) {
  try {
    // The state follows the media's own phase (unplayed means an unwatch).
    return await resolveOrderWatch(media, config);
  } catch (error) {
    log(`Episode order: skipped "${media?.title || "unknown episode"}" (${media?.source || "unknown source"}); ${error?.message || String(error)}`);
    return null;
  }
}

// Up Next actions are manual, but their coordinates and native item hints came
// from a media server. Verify that episode before the local unwatch lookup or
// insertion, just as we do for a provider event. Keep manual dispatch semantics.
export async function resolveOrderUpNextAction(media, config) {
  if (isEpisode(media) && provenanceOf(media).episode_order) return resolveOrderWatch(media, config, { stateType: "unwatched" });
  if (!isEpisode(media) || readEpisodeOrder(idOf(media)).order === AIRED_ORDER
    ) return media;
  const items = media.providerItems || media.provider_items || {};
  let provider = ["plex", "emby", "jellyfin"].find(p => {
    const ids = items[p];
    return config?.[p]?.baseUrl && (Array.isArray(ids) ? ids.length : ids);
  });
  let sourceConnectionId = String(media.sourceConnectionId || media.connectionId || "").trim();
  if (!provider) {
    const matchedConn = listEffectiveServerConnections(config).find((conn) => {
      const scoped = items[providerItemScopeKey(conn.provider, { connectionId: conn.connectionId })] || items[conn.provider];
      return conn.baseUrl && (Array.isArray(scoped) ? scoped.length : scoped);
    });
    if (matchedConn) {
      provider = matchedConn.provider;
      sourceConnectionId = matchedConn.isLegacy ? "" : matchedConn.connectionId;
    }
  }
  if (!provider) throw episodeOrderError("This Up Next episode needs a verified media-server item before it can be removed. No watched state was changed.");
  const resolved = await resolveOrderWatch({ ...media, source: provider, ...(sourceConnectionId ? { sourceConnectionId } : {}) }, config, { stateType: "unwatched" });
  // A request-side key still names the displayed/native coordinates. Let local
  // state lookups derive their key from the verified aired identity instead.
  return { ...resolved, source: media.source, media_key: undefined };
}

// Which Plex item a stored watch row should be checked against for an unwatch.
// A row's season and episode are aired numbers, but Plex numbers a show in its
// own order, so a lookup by those numbers can return a different, unwatched
// episode (aired S02E05 is DVD S02E01) and the row is then wrongly unwatched
// everywhere. Use the Plex item the watch came from when the row stored it.
// With no stored Plex item id, a row with an alternate-order identity is not
// checked at all: no coordinate lookup can be trusted for it. Aired-order rows
// keep the coordinate lookup.
export function plexUnwatchCheckTarget(record) {
  const provenance = provenanceOf(record);
  const itemId = String(provenance.source || "").toLowerCase() === "plex" ? String(provenance.item_id || "").trim() : "";
  if (itemId) return { itemId };
  return { skip: isEpisode(record) && Boolean(provenance.episode_order) };
}

// The Emby and Jellyfin unwatch polls find an item by a row's stored season and
// episode, which are aired numbers, while those servers can number the show in
// another order. They store no provider item id for a row that came from elsewhere,
// so a row with an alternate-order identity is left out of those polls instead of
// being unwatched because a different episode sits at its aired numbers.
export function isAlternateOrderEpisodeRow(record) {
  return isEpisode(record) && Boolean(provenanceOf(record).episode_order);
}

// Provenance builders replace media.watchProvenance wholesale; this carries the
// verified episode_order identity (and any provider overrides) across, since the
// insert guard refuses a translated row that has lost it.
export function keepOrderProvenance(previous, next) {
  const kept = previous && typeof previous === "object" ? previous : {};
  return {
    ...next,
    ...(kept.episode_order ? { episode_order: kept.episode_order } : {}),
    ...(kept.provider_overrides ? { provider_overrides: kept.provider_overrides } : {}),
  };
}

// Also protects Force Sync and Up Next callers of the low-level adapters.
// This short-lived in-process proof is never serialized into a queue or row.
export async function prepareEpisodeOrderTarget(media, provider, section, stateType, options = {}) {
  assertNoDvdContainer(media);
  if (stateType === "progress" && !hasEpisodeOrderIdentity(media) && alternateOrderShowId(media)) {
    // Never read a position's own numbers as this show's order: a stored row does not say whose numbers it has.
    media = withStoredOrderIdentity(media);
    if (!hasEpisodeOrderIdentity(media)) return media.exactProviderItems ? media : { ...media, [verifiedOrder]: { skipped: { [provider]: { detail: UNPROVEN_PROGRESS, binding: binding(section) } } } };
  }
  const connId = String(options?.connectionId || section?.connectionId || "").trim();
  const proof = media[verifiedOrder];
  const expectedBinding = binding(section);
  const bindingMatched = Boolean(
    proof && (
      (connId && proof.bindings?.[connId] === expectedBinding)
      || proof.bindings?.[provider] === expectedBinding
    ),
  );
  if (proof && proof.stateType === stateType && Date.now()-proof.at < 10000 && media.season === proof.season && media.episode === proof.episode && media.providerItems === proof.items && media.provider_items === proof.items && bindingMatched && proof.revision === episodeOrderRevision(getCachedTvdbOrderCatalogue(idOf(media)),readEpisodeOrder(idOf(media)))) return media;
  if (!isEpisode(media) || (!provenanceOf(media).episode_order && readEpisodeOrder(idOf(media)).order === AIRED_ORDER)) return media;
  const baseConfig = options?.config || await loadMediaConfig();
  const resolvedSection = section || (connId ? getConnectionConfig(baseConfig, connId) : baseConfig?.[provider]);
  const nextConfig = configWithConnectionOverlay(baseConfig, provider, resolvedSection, connId);
  return resolveOrderWatch(media, nextConfig, {
    stateType,
    connectionId: connId,
    targetProvider: provider,
    targetConfig: resolvedSection,
  });
}

// All mapping checks complete before a batch can enter its mutation loop.
export async function preflightOrderRecords(records, config) {
  const prepared = [];
  for (let record of records) {
    // Manual actions must check every configured destination; a request-side
    // allowlist cannot suppress a mapping check before intents are captured.
    record = {...record,syncTargets:undefined};
    if (isEpisode(record) && !idOf(record) && !isAlternateOrder(record.numbering_source)) {
      const {getKnownShowIdentityForTitle,showTitleFrom} = await import("./dataRepo.js");
      const known = await getKnownShowIdentityForTitle(showTitleFrom(record.title));
      if (known?.tvdb_id && readEpisodeOrder(known.tvdb_id).order !== AIRED_ORDER) {
        if (record.tmdb_id && known.tmdb_id && String(record.tmdb_id) !== String(known.tmdb_id)) throw episodeOrderError();
        record = {...record,tvdb_id:known.tvdb_id};
      }
    }
    prepared.push(await resolveOrderWatch(record, config, {display:true,stateType:"watched"}));
  }
  return prepared;
}
