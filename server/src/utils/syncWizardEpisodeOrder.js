import { loadMediaConfig } from "./configStore.js";
import { getConnectionConfig } from "./connectionConfig.js";
import { orderLabel, orderLinks, readEpisodeOrder, simklConnected } from "./episodeOrder.js";
import { getTvdbOrderCatalogue } from "./tvdbOrderGateway.js";
import { AIRED_ORDER, ALTERNATE_ORDERS, isAlternateOrder } from "./tvdbOrderTypes.js";
import { fetchPlexMetadataItem } from "./plexClient.js";
import { fetchEmbyItemState } from "./embyClient.js";
import { fetchJellyfinItemState } from "./jellyfinClient.js";

// Full Sync wizard, Pull in step: explains "episode order doesn't match" rows. For each show with
// such rows it works out the order Plekt uses and the order each server's own episodes follow, from
// the server item's TVDB episode id (or its title) set against TVDB's episode lists. Read-only: it
// reads Plekt's saved order and one item per server and show, and writes nothing anywhere.
export const EPISODE_ORDER_REASONS = Object.freeze(["episode_order_unplaceable", "alternate_episode_order"]);
const SAMPLES_PER_SHOW = 3;
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

const code = (season, episode) => `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
const norm = (value) => String(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Which TVDB order a server item with these facts belongs to: "official", an alternate order id, or null
// when the facts do not point to exactly one (`preferred`, Plekt's order, wins a tie it is part of). The server's own season and episode numbers pick the slot
// in each order; the TVDB episode id (else the title) must be the episode TVDB lists in that slot.
export function classifyServerOrder(catalogue, { season, episode, tvdbEpisodeId = "", name = "" }, preferred = "") {
  const at = (order) => (catalogue?.orders?.[order] || []).find((e) => e.season === Number(season) && e.episode === Number(episode));
  const id = Number(tvdbEpisodeId);
  const title = norm(name);
  const same = Number.isSafeInteger(id) && id > 0 ? (e) => e?.id === id : title ? (e) => Boolean(e) && norm(e.name) === title : null;
  if (!same) return null;
  const via = Number.isSafeInteger(id) && id > 0 ? "id" : "title";
  if (same(at(AIRED_ORDER))) return { order: AIRED_ORDER, via };
  const matches = ALTERNATE_ORDERS.filter((order) => same(at(order)));
  // Several orders can hold the same episode in the same slot; when Plekt's own order is one of them the two agree.
  if (matches.includes(preferred)) return { order: preferred, via };
  return matches.length === 1 ? { order: matches[0], via } : null;
}

// What a server's slot turns into in aired order, as one concrete example for the explanation.
export function exampleFor(catalogue, saved, order, season, episode) {
  if (!isAlternateOrder(order)) return null;
  const source = (catalogue.orders[order] || []).find((e) => e.season === Number(season) && e.episode === Number(episode));
  const link = source && orderLinks(catalogue, saved, order).find((m) => m.dvdId === source.id);
  const aired = link && catalogue.orders[AIRED_ORDER].find((e) => e.id === link.airedId);
  if (!aired || (aired.season === source.season && aired.episode === source.episode)) return null;
  return { serverCode: code(source.season, source.episode), airedCode: code(aired.season, aired.episode), title: source.name || "" };
}

export async function readServerItem(review, ctx) {
  const meta = review.media?.wizardReview || {};
  const itemId = (meta.itemIds || [])[0];
  const provider = String(meta.provider || review.source || "").toLowerCase();
  if (!itemId) return null;
  const config = await (ctx.config ||= loadMediaConfig());
  const connection = getConnectionConfig(config, meta.connectionId);
  if (!connection) return null;
  if (provider === "plex") {
    const item = await fetchPlexMetadataItem(connection, itemId, { lane: "interactive" });
    if (!item) return null;
    const guid = (item.Guid || []).map((g) => String(g?.id || g || "")).find((value) => /^tvdb:\/\//i.test(value));
    return { tvdbEpisodeId: guid ? guid.replace(/^tvdb:\/\//i, "") : "", name: item.title || "" };
  }
  if (provider === "emby" || provider === "jellyfin") {
    const item = await (provider === "emby" ? fetchEmbyItemState : fetchJellyfinItemState)(connection, itemId, { lane: "interactive" });
    if (!item) return null;
    return { tvdbEpisodeId: item.ProviderIds?.Tvdb || item.ProviderIds?.tvdb || "", name: item.Name || "" };
  }
  return null;
}

/**
 * @param reviews pending wizard reviews (listPendingWizardReviews shape)
 * @returns one entry per show with an alternate order (such as DVD) on either side. `same` servers use Plekt's own order:
 *   { tvdbId, showTitle, plektOrder, plektLabel, servers: [{ connectionId, provider, order, label, example, via }],
 *     switchTo: alternate order id the user may switch Plekt to, or null (explanation only), simklConnected }
 */
export async function detectEpisodeOrderPrompts(reviews = [], deps = {}) {
  const d = { getCatalogue: getTvdbOrderCatalogue, readOrder: readEpisodeOrder, readItem: readServerItem, simkl: simklConnected, cacheMs: CACHE_MS, ...deps };
  const ctx = {};
  const groups = new Map();
  for (const review of reviews) {
    if (review.media_type !== "episode" && review.media?.type !== "episode") continue;
    if (!(review.media?.wizardReview?.reasons || []).some((reason) => EPISODE_ORDER_REASONS.includes(reason))) continue;
    const tvdbId = String(review.media?.showIds?.tvdb || review.media?.ids?.tvdb || "");
    if (!/^[1-9]\d*$/.test(tvdbId)) continue;
    const connectionId = review.media.wizardReview.connectionId || review.connectionId || "";
    const key = `${tvdbId}|${connectionId}`;
    if (!groups.has(key)) groups.set(key, { tvdbId, connectionId, provider: review.media.wizardReview.provider || review.source, showTitle: review.show_title || review.media.showTitle || "", rows: [] });
    groups.get(key).rows.push(review);
  }
  const shows = new Map();
  for (const group of groups.values()) {
    try {
      const saved = d.readOrder(group.tvdbId);
      const catalogue = await d.getCatalogue(group.tvdbId);
      let found = null;
      for (const review of group.rows.slice(0, SAMPLES_PER_SHOW)) {
        const season = Number(review.season ?? review.media.season);
        const episode = Number(review.episode ?? review.media.episode);
        const cacheKey = `${group.connectionId}|${group.tvdbId}|${season}x${episode}|${saved.order}`;
        let hit = cache.get(cacheKey);
        if (!hit || Date.now() - hit.at > d.cacheMs) {
          let verdict = null;
          try {
            const item = await d.readItem(review, ctx);
            verdict = item ? classifyServerOrder(catalogue, { season, episode, ...item }, saved.order) : null;
          } catch { verdict = null; }
          hit = { at: Date.now(), verdict };
          cache.set(cacheKey, hit);
        }
        if (hit.verdict) { found = { ...hit.verdict, season, episode }; break; }
      }
      // Only an alternate order is worth explaining; aired against aired never is. The same alternate order on both
      // sides is explained too (`same`): the numbers agree but the import still has no verified aired episode.
      if (!found || (!isAlternateOrder(found.order) && !isAlternateOrder(saved.order))) continue;
      if (found.order === saved.order && !group.rows.some((r) => r.media.wizardReview.reasons.includes("episode_order_unplaceable"))) continue;
      const entry = shows.get(group.tvdbId) || shows.set(group.tvdbId, {
        tvdbId: group.tvdbId, showTitle: group.showTitle, plektOrder: saved.order, plektLabel: orderLabel(catalogue, saved.order), servers: [], simklConnected: d.simkl(),
      }).get(group.tvdbId);
      entry.servers.push({
        connectionId: group.connectionId, provider: group.provider, order: found.order, same: found.order === saved.order, label: orderLabel(catalogue, found.order), via: found.via,
        example: exampleFor(catalogue, saved, found.order, found.season, found.episode),
      });
    } catch { /* an unreadable show is left unexplained */ }
  }
  return [...shows.values()].map((entry) => {
    const alternates = [...new Set(entry.servers.filter((s) => !s.same).map((s) => s.order).filter(isAlternateOrder))];
    // A switch is offered only when every server differs from Plekt and they all agree on one alternate order.
    const agree = alternates.length === 1 && entry.servers.every((s) => !s.same && s.order === alternates[0]);
    return { ...entry, switchTo: agree ? alternates[0] : null, switchLabel: agree ? entry.servers[0].label : "" };
  }).sort((a, b) => a.showTitle.localeCompare(b.showTitle));
}

export const clearEpisodeOrderCache = () => cache.clear();
