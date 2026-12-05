import { isVerboseLogging } from "./logVerbose.js";
import { refreshTenantLiveSessions } from "./liveSessionTenants.js";
import { recentNowPlayingViewers } from "./liveSessionViewers.js";

// Now Playing detection used to be gated entirely by the once-a-minute scheduled-sync
// tick (see docs/now-playing.md): a session starting or ending could take up to 60s to
// show up or clear. This runs refreshLiveSessions() on its own faster, activity-adaptive
// cadence instead - quick while something is actually playing, with a five-minute
// idle fallback. Plugins/webhooks provide prompt playback events without continuous
// idle requests. onPlaySessionActivity in plexNotificationListener.js pokes this poller the
// instant Plex's own "playing" WebSocket notification arrives, and handleNowPlaying pokes
// it when a viewer shows up after a gap - both cases collapse into an immediate re-run of
// the same tick this file already runs on a timer.
//
// While idle with a dashboard open (liveSessionViewers.js), short "viewer" ticks run
// every 30 seconds between the full ticks. They poll only Emby/Jellyfin connections
// that get no plugin or webhook events for that Plekt user; every other connection
// keeps the full-tick cadence above.
const DEFAULT_ACTIVE_INTERVAL_MS = 10_000;
const DEFAULT_IDLE_INTERVAL_MS = 300_000;
const DEFAULT_ERROR_INTERVAL_MS = 30_000;
const DEFAULT_VIEWER_IDLE_INTERVAL_MS = 30_000;

export function createLiveSessionPoller({
  logger = console.log,
  refresh = refreshTenantLiveSessions,
  hasViewer = () => recentNowPlayingViewers().size > 0,
} = {}) {
  let stopped = true;
  let timer = null;
  let running = false;
  let pokePending = false;
  let hasActiveSession = false;
  let lastStartedAt = 0;
  let fullDueAt = 0;
  let viewerConnections = 0;

  function nextDelay() {
    const untilFull = Math.max(50, fullDueAt - Date.now());
    if (hasActiveSession || viewerConnections <= 0 || !hasViewer()) return untilFull;
    return Math.min(untilFull, DEFAULT_VIEWER_IDLE_INTERVAL_MS);
  }

  async function tick() {
    if (stopped) return;
    if (running) return;
    const full = hasActiveSession || Date.now() >= fullDueAt;
    // A viewer tick with no dashboard open any more has nothing to do.
    if (!full && !hasViewer()) {
      scheduleNext(Math.max(50, fullDueAt - Date.now()));
      return;
    }
    running = true;
    lastStartedAt = Date.now();
    let fullDelay = DEFAULT_IDLE_INTERVAL_MS;

    try {
      const trace = isVerboseLogging() ? logger : () => {};
      const result = await refresh(full ? { logger, trace } : { logger, trace, viewerOnly: true });
      viewerConnections = Number(result?.viewerConnections || 0);
      if (full) {
        hasActiveSession = Boolean(result?.hasActiveSession);
        // Only fall back to the global 30s error interval when the refresh itself
        // failed (or every configured server failed). Individual offline servers
        // use isolated per-connection backoff in liveSessions.js.
        fullDelay = hasActiveSession
          ? DEFAULT_ACTIVE_INTERVAL_MS
          : result?.failed === true
            ? DEFAULT_ERROR_INTERVAL_MS
            : DEFAULT_IDLE_INTERVAL_MS;
      } else if (result?.hasActiveSession) {
        // Playback found on a viewer tick switches everything to the active cadence.
        hasActiveSession = true;
        fullDelay = DEFAULT_ACTIVE_INTERVAL_MS;
      }
    } catch (error) {
      logger(`Live session poller failed: ${error?.message || error}`);
      if (full) {
        hasActiveSession = false;
        fullDelay = DEFAULT_ERROR_INTERVAL_MS;
      }
    } finally {
      running = false;
      // A viewer tick only moves the next full tick earlier (playback found); a poke
      // during the run makes the follow-up tick a full one.
      const due = Date.now() + fullDelay;
      fullDueAt = pokePending ? 0 : full ? due : Math.min(fullDueAt, due);
      const delay = pokePending ? Math.max(50, 1000 - (Date.now() - lastStartedAt)) : nextDelay();
      pokePending = false;
      scheduleNext(delay);
    }
  }

  function scheduleNext(delayMs) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, delayMs);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      hasActiveSession = false;
      fullDueAt = 0;
      viewerConnections = 0;
      scheduleNext(1000);
    },
    stop() {
      stopped = true;
      pokePending = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    restart() {
      this.stop();
      this.start();
    },
    // Cuts the wait short so the next tick runs almost immediately - used when
    // something external (a Plex WebSocket "playing" notification, or a viewer
    // opening/returning to the Now Playing view) means the current cached state
    // is likely stale right now, without changing the steady-state interval.
    poke() {
      if (stopped) return;
      fullDueAt = 0;
      if (running) { pokePending = true; return; }
      scheduleNext(Math.max(50, 1000 - (Date.now() - lastStartedAt)));
    },
  };
}
