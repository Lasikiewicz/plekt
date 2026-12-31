import {
  normalizeRatingSyncConnections, normalizeSyncScopeWithConnections,
  normalizeUpNextMirrorByConnection,
} from "./connectionConfig.js";
import { getOnboardingState } from "./onboardingStore.js";

export const RATING_SYNC_PROVIDERS = ["plex", "emby", "jellyfin", "trakt", "simkl"];
export const RATING_SYNC_DIRECTIONS = ["off", "send", "receive", "bidirectional"];
export const DEFAULT_RATING_SYNC = Object.freeze({
  enabled: false,
  intervalMinutes: 5,
  initialSyncMode: "import",
  conflictPolicy: "local_wins",
  providers: Object.freeze({ plex: "bidirectional", emby: "bidirectional", jellyfin: "bidirectional", trakt: "bidirectional", simkl: "bidirectional" }),
});
// Watchlist sync is Plex-only. Plex has a real account-level watchlist that can
// hold anything in its catalog, which is what a watchlist means: titles you do
// not own yet. Emby and Jellyfin have no watchlist concept, and the closest
// stand-ins - a playlist or Favorites - can only reference items already in the
// library, so an entry for something unowned has nowhere to go. Verified against
// both live APIs: adding an id the library does not hold is accepted and then
// silently ignored (`ItemAddedCount: 0`), and a playlist cannot hold a series
// as a series, only its episodes.
export const WATCHLIST_SYNC_PROVIDERS = ["plex"];
export const WATCHLIST_SYNC_REPRESENTATIONS = Object.freeze({
  plex: ["native", "rss"],
});
export const DEFAULT_WATCHLIST_SYNC = Object.freeze({
  enabled: false,
  intervalMinutes: 5,
  importRemoteAdditions: false,
  providers: Object.freeze({
    plex: Object.freeze({ enabled: false, representation: "native", writeEnabled: false, publishConfirmedAt: 0 }),
  }),
});
// Up Next provider sync predates this setting, so keep it enabled when the
// section is absent from an existing installation. Users can opt out without
// changing Plekt's local Up Next view.
export const UP_NEXT_SORT_MODES = Object.freeze(["recently_watched", "newly_aired", "oldest_unwatched", "closest_to_finishing", "custom"]);
export const DEFAULT_UP_NEXT_SYNC = Object.freeze({ enabled: true, sort: "recently_watched", partWatchedFirst: true });
// Dashboard Now Playing / Up Next panel: whether Up Next fills the panel while
// idle, whether it trails live sessions, and the total number of cards shown.
export const DEFAULT_NOW_PLAYING = Object.freeze({ allowPartWatched: true, allowUpNext: true, itemCount: 3 });
export const NOW_PLAYING_ITEM_COUNT_MAX = 3;
export function normalizeSyncScope(scope = {}) {
  return normalizeSyncScopeWithConnections(scope);
}

export function normalizePacing(section = {}) {
  const profile = ["gentle", "standard", "fast"].includes(String(section.profile || "")) ? String(section.profile) : "standard";
  return { profile };
}

export function normalizeRatingSyncSection(section = {}) {
  const enabled = Boolean(section.enabled);
  // Rating sync is one policy: when it is on, every connected provider both
  // contributes observations and receives the canonical Plekt value.
  // Keep the legacy fields in the stored shape for backwards compatibility,
  // but do not allow an old per-provider direction to weaken that contract.
  const providers = Object.fromEntries(RATING_SYNC_PROVIDERS.map((provider) => [
    provider,
    enabled ? "bidirectional" : "off",
  ]));
  return {
    enabled,
    intervalMinutes: DEFAULT_RATING_SYNC.intervalMinutes,
    initialSyncMode: "import",
    conflictPolicy: "local_wins",
    providers,
    connections: normalizeRatingSyncConnections(section.connections || {}),
  };
}

export function normalizeWatchlistSyncSection(section = {}) {
  const enabled = Boolean(section.enabled);
  const providers = {};
  for (const provider of WATCHLIST_SYNC_PROVIDERS) {
    const raw = section.providers?.[provider] ?? section[provider] ?? {};
    const value = raw && typeof raw === "object" ? raw : {};
    const representation = DEFAULT_WATCHLIST_SYNC.providers[provider].representation;
    const confirmed = Number(value.publishConfirmedAt || value.publish_confirmed_at || 0);
    providers[provider] = {
      enabled,
      representation,
      // Enabling this domain is the user's authorization to keep every
      // connected provider in sync, including the Plex account watchlist.
      ...(provider === "plex" ? { writeEnabled: enabled } : {}),
      publishConfirmedAt: Number.isFinite(confirmed) && confirmed > 0 ? Math.round(confirmed) : 0,
    };
  }
  return {
    enabled,
    // Whether anyone chose on or off. Without it, guided setup cannot tell a saved "off" from a new install.
    chosen: section.chosen === true || enabled,
    intervalMinutes: DEFAULT_WATCHLIST_SYNC.intervalMinutes,
    importRemoteAdditions: enabled,
    providers,
  };
}

export function mergeWatchlistSyncSection(existing = {}, incoming) {
  if (!incoming) return existing;
  const existingProviders = existing.providers || {};
  const incomingProviders = incoming.providers || {};
  const providers = { ...existingProviders };
  for (const provider of WATCHLIST_SYNC_PROVIDERS) {
    const previous = existingProviders[provider] || {};
    const next = incomingProviders[provider];
    if (!next || typeof next !== "object") continue;
    const representationChanged = next.representation && next.representation !== previous.representation;
    const newlyEnabled = next.enabled === true && previous.enabled !== true;
    providers[provider] = {
      ...previous,
      ...next,
      ...(representationChanged || newlyEnabled ? { publishConfirmedAt: 0 } : {}),
    };
  }
  return {
    ...existing,
    ...incoming,
    // A saved on or off is a choice. A client sending back a config that says "not chosen" makes none.
    chosen: existing.chosen === true || incoming.chosen === true || incoming.enabled === true
      || (typeof incoming.enabled === "boolean" && incoming.chosen === undefined),
    providers,
  };
}

// Installs that finished setup before the choice was stored count as having chosen.
export function publicWatchlistSyncSection(section = {}) {
  const normalized = normalizeWatchlistSyncSection(section);
  if (normalized.chosen) return normalized;
  const setup = getOnboardingState();
  return { ...normalized, chosen: setup.runState === "completed" || Boolean(setup.completedAt) };
}

export function normalizeUpNextSyncSection(section = {}) {
  const raw = section && typeof section === "object" ? section : {};
  const rawEnabled = raw.enabled;
  const rawSort = String(raw.sort || "").trim();
  return {
    enabled: rawEnabled === undefined ? DEFAULT_UP_NEXT_SYNC.enabled : rawEnabled === true,
    sort: UP_NEXT_SORT_MODES.includes(rawSort) ? rawSort : DEFAULT_UP_NEXT_SYNC.sort,
    partWatchedFirst: raw.partWatchedFirst === undefined ? DEFAULT_UP_NEXT_SYNC.partWatchedFirst : raw.partWatchedFirst === true,
    customOrder: [...new Set((Array.isArray(raw.customOrder) ? raw.customOrder : [])
      .filter((key) => typeof key === "string" && key.length <= 250))].slice(0, 500),
    customFallbackSort: UP_NEXT_SORT_MODES.includes(raw.customFallbackSort) && raw.customFallbackSort !== "custom"
      ? raw.customFallbackSort : DEFAULT_UP_NEXT_SYNC.sort,
    showOverrides: (Array.isArray(raw.showOverrides) ? raw.showOverrides : []).slice(0, 500)
      .filter((row) => row && [row.tmdb_id, row.tvdb_id, row.imdb_id].some((id) => String(id ?? "").trim()))
      .map((row) => ({
        tmdb_id: String(row.tmdb_id || "").trim().slice(0, 40),
        tvdb_id: String(row.tvdb_id || "").trim().slice(0, 40),
        imdb_id: String(row.imdb_id || "").trim().slice(0, 40),
        episodeChoice: row.episodeChoice === "latest_released" ? "latest_released" : "next_in_order",
        placement: ["top", "bottom"].includes(row.placement) ? row.placement : "normal",
      })),
    mirror: Object.fromEntries(["plex", "emby", "jellyfin"].map((provider) => [provider, raw.mirror?.[provider] === true])),
    mirrorByConnection: normalizeUpNextMirrorByConnection(raw.mirrorByConnection || {}),
  };
}

/** `nextSeasons` offers a request for the next season of a finished show. It is on until somebody turns it off. */
export const normalizeRequestsSection = (section) => ({ nextSeasons: section?.nextSeasons !== false });

export function normalizeNowPlayingSection(section = {}) {
  const raw = section && typeof section === "object" ? section : {};
  const flag = (value, fallback) => (value === undefined ? fallback : value === true);
  const count = Math.round(Number(raw.itemCount));
  return {
    allowPartWatched: flag(raw.allowPartWatched, DEFAULT_NOW_PLAYING.allowPartWatched),
    allowUpNext: flag(raw.allowUpNext, DEFAULT_NOW_PLAYING.allowUpNext),
    itemCount: Number.isFinite(count) ? Math.min(NOW_PLAYING_ITEM_COUNT_MAX, Math.max(1, count)) : DEFAULT_NOW_PLAYING.itemCount,
  };
}
