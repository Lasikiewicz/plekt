import { fetchPlexWithRefresh } from "./plexFetch.js";
import { resolvePlexAccountId } from "./plexClient.js";
import { watchedAtForPlexItem } from "./watchDates.js";
import { isAuthoritativeRestoreActive, loadRuntimeState, setRuntimeState } from "./configStore.js";
import { plexHistoryItemMatchesConfiguredUser } from "./recentWatchImport.js";
import { getProviderLibrarySelection } from "./librarySelection.js";

const DEFAULT_ACTIVE_INTERVAL_MS = 5000;
const DEFAULT_IDLE_INTERVAL_MS = 30000;
const DEFAULT_IDLE_THRESHOLD_MS = 15 * 60 * 1000;
const DEFAULT_UNWATCH_INTERVAL_MS = 10000;
const DEFAULT_CONNECTED_INTERVAL_MS = 60000;
const SECTIONS_PER_TICK = 4;
// Keep steady-state requests small. A burst can span multiple pages.
const POLL_WINDOW_SIZE = 10;

function trimTrailingSlash(value = "") {
  return String(value || "").replace(/\/+$/, "");
}

// The cursor belongs to one Plex server. Manual setups may have no server ID,
// so the server URL stands in for it.
function plexServerIdentity(config) {
  const serverId = String(config?.serverId || "").trim();
  return serverId ? `id:${serverId}` : `url:${trimTrailingSlash(config?.baseUrl).toLowerCase()}`;
}

export function createPlexAdaptivePoller({
  getPlexConfig,
  onLibraryItemChange,
  checkUnwatched,
  isNotificationConnected = () => false,
  persistCursor = true,
  logger = console.log,
  activeIntervalMs = DEFAULT_ACTIVE_INTERVAL_MS,
  idleIntervalMs = DEFAULT_IDLE_INTERVAL_MS,
  idleThresholdMs = DEFAULT_IDLE_THRESHOLD_MS,
  unwatchIntervalMs = DEFAULT_UNWATCH_INTERVAL_MS,
  connectedIntervalMs = DEFAULT_CONNECTED_INTERVAL_MS,
} = {}) {
  let stopped = true;
  let timer = null;
  let running = false;
  let hasStartedOnce = false;
  let hasLoadedPersistedCursor = false;
  let lastActivityAt = Date.now();
  let lastKnownViewedAt = null;
  let seedViewedAt = null;
  const sourceCursors = new Map();
  let sectionOffset = 0;
  let cursorServerIdentity = null;
  let lastPersistedCursorSig = "";
  let lastUnwatchCheckAt = 0;
  let errorBackoffMs = 0;
  let cachedSections = null;
  let cachedSectionsExpiresAt = 0;
  let cachedSectionsRevision = null;
  let lastConfig = null;

  async function maybeLoadPersistedCursor(config, serverIdentity) {
    if (!persistCursor || hasLoadedPersistedCursor) return;
    hasLoadedPersistedCursor = true;
    const connId = String(config?.connectionId || "").trim();
    if (!connId) return;
    try {
      const runtime = await loadRuntimeState();
      const saved = runtime?.plexAdaptivePollerCursors?.[connId];
      if (!saved || typeof saved !== "object") return;
      if (saved.cursorServerIdentity && saved.cursorServerIdentity !== serverIdentity) return;
      if (typeof saved.lastKnownViewedAt === "string" && saved.lastKnownViewedAt) {
        lastKnownViewedAt = saved.lastKnownViewedAt;
        seedViewedAt = typeof saved.seedViewedAt === "string" && saved.seedViewedAt
          ? saved.seedViewedAt
          : saved.lastKnownViewedAt;
        cursorServerIdentity = saved.cursorServerIdentity || serverIdentity;
      }
      if (saved.sourceCursors && typeof saved.sourceCursors === "object") {
        for (const [k, v] of Object.entries(saved.sourceCursors)) {
          if (typeof v === "string" && v) sourceCursors.set(k, v);
        }
      }
      if (Number.isInteger(Number(saved.sectionOffset)) && Number(saved.sectionOffset) >= 0) {
        sectionOffset = Number(saved.sectionOffset);
      }
      const cursorSig = [...sourceCursors.entries()].sort().map(([k, v]) => `${k}=${v}`).join(",");
      lastPersistedCursorSig = `${lastKnownViewedAt || ""}|${seedViewedAt || ""}|${cursorSig}|${sectionOffset}|${cursorServerIdentity || ""}`;
    } catch {
      // Best-effort hydration; fall back to in-memory seed if runtime_state is unavailable.
    }
  }

  async function maybePersistCursor(config) {
    if (!persistCursor) return;
    const connId = String(config?.connectionId || "").trim();
    if (!connId || !lastKnownViewedAt) return;
    const cursorSig = [...sourceCursors.entries()].sort().map(([k, v]) => `${k}=${v}`).join(",");
    const sig = `${lastKnownViewedAt}|${seedViewedAt || ""}|${cursorSig}|${sectionOffset}|${cursorServerIdentity || ""}`;
    if (sig === lastPersistedCursorSig) return;
    lastPersistedCursorSig = sig;
    try {
      const runtime = await loadRuntimeState();
      const existing = runtime?.plexAdaptivePollerCursors && typeof runtime.plexAdaptivePollerCursors === "object"
        ? { ...runtime.plexAdaptivePollerCursors }
        : {};
      existing[connId] = {
        lastKnownViewedAt,
        seedViewedAt: seedViewedAt || lastKnownViewedAt,
        sourceCursors: Object.fromEntries(sourceCursors),
        sectionOffset,
        cursorServerIdentity: cursorServerIdentity || "",
        updatedAt: Date.now(),
      };
      await setRuntimeState({ plexAdaptivePollerCursors: existing });
    } catch {
      // Best-effort persistence; never fail a poll tick on cursor write.
    }
  }

  async function fetchSections(plexConfig) {
    const selection = getProviderLibrarySelection(plexConfig, "plex");
    const enforced = Boolean(plexConfig?.libraryMonitoringEnforced || Array.isArray(plexConfig?.monitoredLibraryIds));
    if (enforced && !selection.hasSelectedLibraries) return [];
    const now = Date.now();
    // A saved library selection bumps the revision; reload so a library added
    // and selected mid-run is polled now, not when the hourly cache expires.
    if (cachedSectionsRevision !== selection.revision) cachedSections = null;
    let directories = cachedSections && now < cachedSectionsExpiresAt ? cachedSections : null;
    if (!directories) {
      const baseUrl = trimTrailingSlash(plexConfig.baseUrl);
      const url = new URL(`${baseUrl}/library/sections`);
      const res = await fetchPlexWithRefresh(plexConfig, url);
      if (!res.ok) throw new Error(`Plex sections request failed with status ${res.status}`);
      const body = await res.json();
      directories = (body?.MediaContainer?.Directory || []).filter(
        (dir) => dir.type === "movie" || dir.type === "show",
      );
      cachedSections = directories;
      cachedSectionsRevision = selection.revision;
      cachedSectionsExpiresAt = now + 60 * 60 * 1000;
    }
    if (!enforced) return directories;
    return directories.filter((dir) => selection.selectedIdSet.has(String(dir.key)));
  }

  async function pollPlexWatchedItems(plexConfig, targetAccountId) {
    const selection = getProviderLibrarySelection(plexConfig, "plex");
    const enforced = Boolean(plexConfig?.libraryMonitoringEnforced || Array.isArray(plexConfig?.monitoredLibraryIds));
    if (enforced && !selection.hasSelectedLibraries) return { candidates: [], succeededSources: new Set() };
    const baseUrl = trimTrailingSlash(plexConfig.baseUrl);
    const candidateItems = [];
    const succeededSources = new Set();
    let anySucceeded = false;
    let lastError = null;
    let incompletePage = false;

    const getSourceCutoff = (sourceKey) => {
      const raw = sourceCursors.get(sourceKey) ?? seedViewedAt ?? lastKnownViewedAt;
      return raw === null ? null : Date.parse(raw);
    };

    async function readRecentPages(url, cutoff) {
      const results = [];
      const pageEnds = new Set();
      for (let start = 0; ; start += POLL_WINDOW_SIZE) {
        try {
          url.searchParams.set("X-Plex-Container-Start", String(start));
          url.searchParams.set("X-Plex-Container-Size", String(POLL_WINDOW_SIZE));
          const response = await fetchPlexWithRefresh(plexConfig, url);
          if (!response.ok) throw new Error(`Plex watched query failed with status ${response.status}`);
          const items = (await response.json())?.MediaContainer?.Metadata || [];
          results.push(...items);
          if (cutoff === null || items.length < POLL_WINDOW_SIZE) return results;
          const last = items.at(-1);
          const time = Date.parse(watchedAtForPlexItem(last).watchedAt);
          if (time <= cutoff) return results;
          const pageEnd = JSON.stringify([last.historyKey, last.ratingKey, last.key, time]);
          if (pageEnds.has(pageEnd)) throw new Error("Plex repeated a watched results page");
          pageEnds.add(pageEnd);
        } catch (error) {
          if (start > 0) incompletePage = true;
          throw error;
        }
      }
    }

    // 1. Check recent playback history (skip for shared/non-owned Plex servers
    // where /status/sessions/history/all is empty or returns 403).
    if (plexConfig.serverOwned !== false) {
      try {
        const historyUrl = new URL(`${baseUrl}/status/sessions/history/all`);
        historyUrl.searchParams.set("sort", "viewedAt:desc");
        if (targetAccountId != null) {
          historyUrl.searchParams.set("accountID", String(targetAccountId));
        }
        const items = await readRecentPages(historyUrl, getSourceCutoff("history"));
        anySucceeded = true;
        succeededSources.add("history");
        for (const item of items) {
          if (enforced) {
            const sectionId = String(item?.librarySectionID ?? item?.librarySectionId ?? "").trim();
            if (sectionId && !selection.selectedIdSet.has(sectionId)) continue;
          }
          candidateItems.push({ item, accountScoped: targetAccountId != null, kind: "history", sourceKey: "history" });
        }
      } catch (error) {
        lastError = error;
      }
    }

    // 2. Check sections for manual marks, rotating through ALL monitored
    // sections across ticks instead of permanently truncating to the first 4.
    try {
      const sections = await fetchSections(plexConfig);
      if (sections.length > 0) {
        const batchSize = Math.min(SECTIONS_PER_TICK, sections.length);
        const startIdx = sectionOffset % sections.length;
        for (let offset = 0; offset < batchSize; offset++) {
          const section = sections[(startIdx + offset) % sections.length];
          const sourceKey = `section:${section.key}`;
          const sectionUrl = new URL(`${baseUrl}/library/sections/${section.key}/all`);
          sectionUrl.searchParams.set("unwatched", "0");
          sectionUrl.searchParams.set("sort", "lastViewedAt:desc");
          sectionUrl.searchParams.set("type", section.type === "movie" ? "1" : "4");
          if (targetAccountId != null) {
            sectionUrl.searchParams.set("accountID", String(targetAccountId));
          }
          const items = await readRecentPages(sectionUrl, getSourceCutoff(sourceKey));
          anySucceeded = true;
          succeededSources.add(sourceKey);
          for (const item of items) {
            candidateItems.push({ item: { ...item, librarySectionID: item?.librarySectionID ?? section.key }, accountScoped: targetAccountId != null, kind: "section", sourceKey });
          }
        }
        sectionOffset = (startIdx + batchSize) % sections.length;
      } else {
        anySucceeded = true;
        sectionOffset = 0;
      }
    } catch (error) {
      lastError = error;
    }

    if (incompletePage || (!anySucceeded && lastError)) throw lastError;
    return { candidates: candidateItems, succeededSources };
  }

  async function tick() {
    if (stopped) return;
    if (running) return;
    running = true;

    try {
      if (isAuthoritativeRestoreActive()) {
        scheduleNext(idleIntervalMs);
        return;
      }
      const config = await getPlexConfig();
      lastConfig = config || null;
      if (!config?.baseUrl || !config?.token || config.disabled) {
        scheduleNext(idleIntervalMs);
        return;
      }

      // A switch to a different Plex server reseeds the cursor; the same
      // server keeps it, so a settings-save restart does not skip new marks.
      const serverIdentity = plexServerIdentity(config);
      await maybeLoadPersistedCursor(config, serverIdentity);
      if (lastKnownViewedAt !== null && serverIdentity !== cursorServerIdentity) {
        lastKnownViewedAt = null;
        seedViewedAt = null;
        sourceCursors.clear();
        sectionOffset = 0;
      }

      const username = String(config.username || "").trim().toLowerCase();
      let targetAccountId = null;
      if (username) {
        targetAccountId = await resolvePlexAccountId(config).catch(() => null);
      }

      const { candidates, succeededSources } = await pollPlexWatchedItems(config, targetAccountId);
      if (isAuthoritativeRestoreActive()) {
        scheduleNext(idleIntervalMs);
        return;
      }
      const uniqueWatched = [];
      const seen = new Map();
      const isSharedPlex = config.serverOwned === false;

      for (const { item, accountScoped, kind, sourceKey } of candidates) {
        if (!item || (!item.ratingKey && !item.key)) continue;
        if (!plexHistoryItemMatchesConfiguredUser(item, {
          username,
          accountId: targetAccountId,
          accountScoped,
          tokenScoped: isSharedPlex && kind === "section",
        })) continue;
        if (kind === "section" && Number(item.viewCount || 0) <= 0) continue;

        const { watchedAt } = watchedAtForPlexItem(item);
        if (!watchedAt) continue;

        const ratingKey = String(item.ratingKey || item.key || "").trim();
        const dedupeKey = `${ratingKey}-${watchedAt}`;
        const existing = seen.get(dedupeKey);
        if (existing) {
          existing.sourceKeys.add(sourceKey);
          continue;
        }
        const entry = { item, ratingKey, watchedAt, timeMs: new Date(watchedAt).getTime(), sourceKeys: new Set([sourceKey]) };
        seen.set(dedupeKey, entry);
        uniqueWatched.push(entry);
      }

      uniqueWatched.sort((a, b) => b.timeMs - a.timeMs);

      if (lastKnownViewedAt === null) {
        // Initial seed on startup: take the newest timestamp without triggering historical bulk sync
        const initialIso = uniqueWatched[0]?.watchedAt || new Date().toISOString();
        lastKnownViewedAt = initialIso;
        seedViewedAt = initialIso;
        for (const sourceKey of succeededSources) {
          sourceCursors.set(sourceKey, initialIso);
        }
        cursorServerIdentity = serverIdentity;
      } else {
        const baseSeedTime = new Date(seedViewedAt || lastKnownViewedAt).getTime();
        const getSourceCursorTime = (sourceKey) => {
          const raw = sourceCursors.get(sourceKey);
          return raw ? new Date(raw).getTime() : baseSeedTime;
        };
        const maxTimeBySource = new Map();
        for (const sourceKey of succeededSources) {
          maxTimeBySource.set(sourceKey, getSourceCursorTime(sourceKey));
        }
        let maxNewTime = new Date(lastKnownViewedAt).getTime();
        const newWatches = uniqueWatched.filter((w) =>
          [...w.sourceKeys].some((sk) => w.timeMs > getSourceCursorTime(sk)),
        );
        const itemContext = {
          connectionId: String(config.connectionId || ""),
          serverId: String(config.serverId || ""),
          config,
        };

        for (const { item, ratingKey, timeMs, sourceKeys } of newWatches.reverse()) {
          if (isAuthoritativeRestoreActive()) break;
          if (timeMs > maxNewTime) maxNewTime = timeMs;
          for (const sk of sourceKeys) {
            if (maxTimeBySource.has(sk) && timeMs > maxTimeBySource.get(sk)) {
              maxTimeBySource.set(sk, timeMs);
            }
          }
          lastActivityAt = Date.now();
          if (onLibraryItemChange) {
            await onLibraryItemChange(ratingKey, item, itemContext).catch((err) =>
              logger(`Plex adaptive poller: handler failed for ${ratingKey}: ${err?.message || err}`),
            );
          }
        }

        for (const [sk, t] of maxTimeBySource.entries()) {
          sourceCursors.set(sk, new Date(t).toISOString());
        }
        if (maxNewTime > new Date(lastKnownViewedAt).getTime()) {
          lastKnownViewedAt = new Date(maxNewTime).toISOString();
        }
      }

      await maybePersistCursor(config);

      // Fast unwatch check. Shared/non-owner Plex WS emits 0 timeline frames on
      // manual watch/unwatch toggles, so never slow down to the 60s WS-connected
      // interval on shared servers solely because the WS is open.
      const now = Date.now();
      const isActive = now - lastActivityAt < idleThresholdMs;
      const connected = Boolean(isNotificationConnected(config.connectionId)) && !isSharedPlex;
      const unwatchInterval = Math.max(
        isActive ? unwatchIntervalMs : idleIntervalMs,
        connected ? connectedIntervalMs : 0,
      );

      if (now - lastUnwatchCheckAt >= unwatchInterval) {
        lastUnwatchCheckAt = now;
        if (!isAuthoritativeRestoreActive() && typeof checkUnwatched === "function") {
          const foundUnwatch = await checkUnwatched(config).catch(() => false);
          if (foundUnwatch) {
            lastActivityAt = Date.now();
          }
        }
      }

      errorBackoffMs = 0;
      const nextDelay = Math.max(
        Date.now() - lastActivityAt < idleThresholdMs ? activeIntervalMs : idleIntervalMs,
        connected ? connectedIntervalMs : 0,
      );
      scheduleNext(nextDelay);
    } catch (error) {
      errorBackoffMs = Math.min(errorBackoffMs ? errorBackoffMs * 2 : 5000, 60000);
      scheduleNext(errorBackoffMs);
    } finally {
      running = false;
    }
  }

  function scheduleNext(delayMs) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, delayMs);
  }

  return {
    start({ keepCursor = false } = {}) {
      if (!stopped) return;
      stopped = false;
      lastActivityAt = Date.now();
      if (!keepCursor) {
        lastKnownViewedAt = null;
        seedViewedAt = null;
        sourceCursors.clear();
        sectionOffset = 0;
        if (hasStartedOnce) hasLoadedPersistedCursor = true;
      }
      hasStartedOnce = true;
      lastUnwatchCheckAt = 0;
      errorBackoffMs = 0;
      scheduleNext(Math.min(1000, activeIntervalMs));
    },
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    // Settings saves restart the poller. Keep the cursor so a manual mark made
    // just before the restart is still handled; the next tick reseeds only if
    // the connection now points at a different Plex server.
    restart() {
      this.stop();
      this.start({ keepCursor: true });
    },
    poke() {
      lastActivityAt = Date.now();
      if (!stopped && !running) {
        scheduleNext(100);
      }
    },
    markActivity() {
      lastActivityAt = Date.now();
    },
    getStatus() {
      return {
        running: !stopped,
        inTick: running,
        connectionId: String(lastConfig?.connectionId || ""),
        serverId: String(lastConfig?.serverId || ""),
        serverOwned: lastConfig?.serverOwned ?? null,
        lastKnownViewedAt,
        sectionOffset,
        errorBackoffMs,
      };
    },
  };
}

function pollerPoolKey(cfg = {}) {
  return String(cfg.key || cfg.connectionId || cfg.serverId || cfg.baseUrl || "").trim();
}

function pollerPoolSignature(cfg = {}) {
  return [
    String(cfg.baseUrl || "").replace(/\/+$/, ""),
    String(cfg.token || ""),
    String(cfg.serverId || ""),
    String(cfg.serverOwned ?? ""),
    Boolean(cfg.disabled) ? "1" : "0",
  ].join("|");
}

export function createPlexAdaptivePollerPool({
  getPlexConfigs,
  isNotificationConnected = () => false,
  onLibraryItemChange,
  checkUnwatched,
  runInContext = (_cfg, fn) => fn(),
  logger = console.log,
  ...pollerOptions
} = {}) {
  const pollers = new Map(); // poolKey -> { poller, config, signature }
  let stopped = true;
  let syncing = null;

  function makePoller(poolKey) {
    return createPlexAdaptivePoller({
      ...pollerOptions,
      getPlexConfig: async () => {
        try {
          const fresh = await getPlexConfigs();
          const match = (Array.isArray(fresh) ? fresh : []).find((item) => pollerPoolKey(item) === poolKey);
          if (match) {
            const existing = pollers.get(poolKey);
            if (existing) {
              existing.config = match;
              existing.signature = pollerPoolSignature(match);
            }
            return match;
          }
        } catch {
          // Fall back to last known config if discovery fails transiently.
        }
        return pollers.get(poolKey)?.config || null;
      },
      isNotificationConnected: () => {
        const current = pollers.get(poolKey)?.config || null;
        return Boolean(isNotificationConnected(poolKey, current));
      },
      onLibraryItemChange: typeof onLibraryItemChange === "function"
        ? (ratingKey, item, context) => {
            const current = pollers.get(poolKey)?.config || context?.config || null;
            return runInContext(current, () => onLibraryItemChange(ratingKey, item, {
              ...(context || {}),
              connectionId: String(current?.connectionId || context?.connectionId || ""),
              serverId: String(current?.serverId || context?.serverId || ""),
              config: current || context?.config || null,
            }));
          }
        : undefined,
      checkUnwatched: typeof checkUnwatched === "function"
        ? (cfg) => {
            const current = pollers.get(poolKey)?.config || cfg || null;
            return runInContext(current, () => checkUnwatched(current));
          }
        : undefined,
      logger,
    });
  }

  async function syncConnections({ forceRestart = false } = {}) {
    if (stopped) return;
    if (syncing) return syncing;
    syncing = (async () => {
      let configs = [];
      try {
        configs = (await getPlexConfigs()) || [];
      } catch (error) {
        logger(`Plex adaptive poller pool: failed to load Plex connections: ${error?.message || error}`);
        return;
      }
      if (stopped) return;

      const activeConfigs = new Map();
      for (const cfg of Array.isArray(configs) ? configs : []) {
        if (!cfg?.baseUrl || !cfg?.token || cfg.disabled) continue;
        const key = pollerPoolKey(cfg);
        if (!key) continue;
        activeConfigs.set(key, cfg);
      }

      for (const [key, entry] of [...pollers.entries()]) {
        if (activeConfigs.has(key)) continue;
        entry.poller.stop();
        pollers.delete(key);
      }

      for (const [key, cfg] of activeConfigs.entries()) {
        const signature = pollerPoolSignature(cfg);
        const existing = pollers.get(key);
        if (!existing) {
          const poller = makePoller(key);
          pollers.set(key, { poller, config: cfg, signature });
          poller.start();
          continue;
        }
        const changed = existing.signature !== signature;
        existing.config = cfg;
        existing.signature = signature;
        if (changed || forceRestart) {
          existing.poller.restart();
        }
      }
    })();
    try {
      await syncing;
    } finally {
      syncing = null;
    }
  }

  function matchEntries(connectionId = "") {
    const needle = String(connectionId || "").trim();
    if (!needle) return [...pollers.values()];
    if (pollers.has(needle)) return [pollers.get(needle)];
    return [...pollers.values()].filter((entry) => String(entry.config?.connectionId || "") === needle);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      syncConnections().catch((error) => logger(`Plex adaptive poller pool start failed: ${error?.message || error}`));
    },
    stop() {
      stopped = true;
      for (const entry of pollers.values()) {
        entry.poller.stop();
      }
      pollers.clear();
    },
    restart({ forceRestart = false } = {}) {
      if (stopped) {
        this.start();
        return;
      }
      syncConnections({ forceRestart }).catch((error) => logger(`Plex adaptive poller pool restart failed: ${error?.message || error}`));
    },
    syncConnections,
    poke(connectionId = "") {
      for (const entry of matchEntries(connectionId)) entry.poller.poke();
    },
    markActivity(connectionId = "") {
      for (const entry of matchEntries(connectionId)) entry.poller.markActivity();
    },
    getStatus() {
      const connections = [...pollers.entries()].map(([key, entry]) => ({
        key,
        ...entry.poller.getStatus(),
      }));
      return {
        running: !stopped,
        total: connections.length,
        connections,
      };
    },
  };
}
