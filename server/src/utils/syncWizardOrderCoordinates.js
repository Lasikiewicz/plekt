import { orderLinks, readEpisodeOrder } from "./episodeOrder.js";
import { getCachedTvdbOrderCatalogue, getTvdbOrderCatalogue } from "./tvdbOrderGateway.js";
import { AIRED_ORDER, isAlternateOrder } from "./tvdbOrderTypes.js";
import { loadMediaConfig } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { fetchEveryPlexCopyEpisodes } from "./plexSeriesCopies.js";

// Full Sync wizard, Pull in: a server numbers a show in an alternate order (such as DVD) by its own
// numbers, while Plekt stores aired numbers. Before the two are compared, each server episode of such a
// show is moved to its aired episode, found by the episode's own TVDB id (the same proof
// resolveSourceOrderEpisode uses). Read-only: it reads Plekt's saved order, the TVDB catalogue and,
// for Plex, one episode list per such show.
// Unproven episodes keep their server numbers, but push out must hold them for review.

const isEpisode = (media) => ["episode", "show"].includes(String(media?.type || media?.media_type || "").toLowerCase());
const showIdOf = (media) => String(media?.ids?.tvdb ?? "").trim();

/**
 * Plekt's saved order and the TVDB catalogue for every show in the inventories that Plekt keeps in an
 * alternate order. A null entry flags a show whose placement cannot be verified.
 * @returns Map tvdbId -> { order, catalogue, links } | null
 */
export async function loadAlternateOrders(inventories = [], deps = {}) {
  const d = { readOrder: readEpisodeOrder, getCatalogue: getTvdbOrderCatalogue, ...deps };
  const ids = new Set();
  for (const inventory of inventories) {
    for (const record of inventory.records || []) {
      const id = showIdOf(record.media);
      if (isEpisode(record.media) && /^[1-9]\d*$/.test(id)) ids.add(id);
    }
  }
  const orders = new Map();
  for (const id of ids) {
    orders.set(id, null);
    try {
      const saved = d.readOrder(id);
      if (!isAlternateOrder(saved.order)) { orders.delete(id); continue; }
      const catalogue = await d.getCatalogue(id);
      if (!Array.isArray(catalogue?.orders?.[AIRED_ORDER])) continue;
      orders.set(id, { order: saved.order, catalogue, links: orderLinks(catalogue, saved, saved.order) });
    } catch { /* Keep the hold when the saved order or catalogue is unreadable. */ }
  }
  return orders;
}

/**
 * The aired episode a server episode is, or null when it cannot be proven. Proof: the episode's own
 * TVDB id is listed once in TVDB's aired order for this show, Plekt's selected order links it uniquely,
 * and the server's numbers are that episode's slot in either the aired or Plekt's selected order.
 */
export function airedCoordinateFor(media, orders) {
  if (!orders?.size || !isEpisode(media)) return null;
  const showId = showIdOf(media);
  const entry = orders.get(showId);
  const episodeId = Number(media.episodeIds?.tvdb);
  if (!entry || !Number.isSafeInteger(episodeId) || episodeId <= 0) return null;
  const aired = entry.catalogue.orders[AIRED_ORDER].filter((e) => e.id === episodeId && String(e.seriesId ?? showId) === showId);
  if (aired.length !== 1) return null;
  const link = entry.links.find((m) => m.airedId === episodeId);
  const source = link && (entry.catalogue.orders[entry.order] || []).find((e) => e.id === link.dvdId);
  if (!source) return null;
  const season = Number(media.season);
  const episode = Number(media.episode);
  const at = (slot) => slot.season === season && slot.episode === episode;
  if (!at(aired[0]) && !at(source)) return null;
  return { season: aired[0].season, episode: aired[0].episode, identity: { tvdbId: showId, dvdId: source.id, airedId: episodeId, order: entry.order } };
}

const plexEpisodeTvdbId = (item) => {
  const ids = (item?.Guid || []).map((g) => String(g?.id || g || "").match(/^tvdb:\/\/(\d+)$/i)?.[1]).filter(Boolean);
  return ids.length === 1 ? ids[0] : "";
};

/**
 * Plex's library feeds carry no per-episode Guids, so a Plex episode of an alternate-order show has no
 * TVDB episode id from the scan. For those shows only, read the show's episode list once per server
 * (`allLeaves` with Guids, read-only) and fill `episodeIds.tvdb` by the item's ratingKey. An episode with
 * no single TVDB Guid, or a show that cannot be read, is left as it was.
 */
export async function fillPlexEpisodeIds(inventories = [], orders, deps = {}) {
  if (!orders?.size) return inventories;
  const d = { loadConfig: loadMediaConfig, connectionOf: getConnectionConfig, fetchEpisodes: fetchEveryPlexCopyEpisodes, ...deps };
  let config = null;
  const out = [];
  for (const inventory of inventories) {
    const wanted = new Map();
    if (inventory.provider === "plex") {
      for (const record of inventory.records || []) {
        const showId = showIdOf(record.media);
        if (isEpisode(record.media) && orders.get(showId) && !record.media.episodeIds?.tvdb) wanted.set(showId, record.media.title || "");
      }
    }
    if (!wanted.size) { out.push(inventory); continue; }
    const byItem = new Map();
    try {
      config ||= await d.loadConfig();
      const connection = d.connectionOf(config, inventory.connectionId);
      for (const [showId, title] of wanted) {
        try {
          const items = await d.fetchEpisodes(connection, { type: "episode", media_type: "episode", ids: { tvdb: showId }, tvdb_id: showId, title, lane: "sync" });
          for (const item of items || []) { const id = plexEpisodeTvdbId(item); if (item?.ratingKey && id) byItem.set(String(item.ratingKey), id); }
        } catch { /* this show keeps the server's numbers */ }
      }
    } catch { /* no connection: unchanged */ }
    out.push({ ...inventory, records: inventory.records.map((record) => {
      const id = byItem.get(String(record.itemId));
      return id && isEpisode(record.media) && !record.media.episodeIds?.tvdb ? { ...record, media: { ...record.media, episodeIds: { ...(record.media.episodeIds || {}), tvdb: id } } } : record;
    }) });
  }
  return out;
}

/**
 * A server record at its aired numbers, with the proven identity on media.episodeOrder (also when the
 * numbers did not move: a server in aired order). The server's own numbers stay on
 * media.serverSeason/serverEpisode when they differ. An unproven record is returned as it was.
 */
export function placeOnAired(record, orders) {
  const coordinate = airedCoordinateFor(record?.media, orders);
  if (!coordinate) return record;
  const moved = coordinate.season !== Number(record.media.season) || coordinate.episode !== Number(record.media.episode);
  return { ...record, media: { ...record.media, episodeOrder: coordinate.identity,
    ...(moved ? { season: coordinate.season, episode: coordinate.episode, serverSeason: Number(record.media.season), serverEpisode: Number(record.media.episode) } : {}) } };
}

/** True when a record is an episode of a show Plekt keeps in an alternate order (orders from loadAlternateOrders). */
export const isAlternateOrderEpisode = (media, orders) => Boolean(orders?.size) && isEpisode(media) && orders.has(showIdOf(media));

/**
 * A wizard review's item at Plekt's aired numbers, for the checks that compare it with Plekt's own state
 * (auto-close, reject, the Pull in recheck). Synchronous: Plekt's saved order and the cached catalogue.
 * Returns the media unchanged for a show in aired order, the media at its aired numbers when the review's
 * stored TVDB episode id proves them, else null (unknown: never treated as watched or in sync).
 */
export function wizardReviewAiredMedia(media = {}, meta = {}) {
  if (!isEpisode(media)) return media;
  const showId = showIdOf(media);
  if (!/^[1-9]\d*$/.test(showId)) return media;
  // Silo names an episode by its aired numbers, whatever order Plekt shows.
  if (meta?.provider === "silo" && Number(media.season) >= 0 && (meta.itemIds || []).includes(`episode-tvdb-${showId}-${media.season}-${media.episode}`)) return media;
  const saved = readEpisodeOrder(showId);
  if (!isAlternateOrder(saved.order)) return media;
  const catalogue = getCachedTvdbOrderCatalogue(showId);
  if (!Array.isArray(catalogue?.orders?.[AIRED_ORDER])) return null;
  const orders = new Map([[showId, { order: saved.order, catalogue, links: orderLinks(catalogue, saved, saved.order) }]]);
  const coordinate = airedCoordinateFor({ ...media, episodeIds: { tvdb: String(meta?.episodeTvdbId || "") } }, orders);
  return coordinate ? { ...media, season: coordinate.season, episode: coordinate.episode } : null;
}
