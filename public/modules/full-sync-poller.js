// Resilient poll loop for the Full Sync run list. Pure scheduling: the caller supplies the fetch
// (`refresh`), the "keep polling" test (`isActive`) and a status callback. Rules:
//  - the timer keeps running while the tab is hidden (browsers throttle it, they do not stop it);
//  - visibilitychange, focus and online trigger an immediate refresh;
//  - a failed poll keeps the last state, reports `checking`, and retries with backoff (3 s, 6 s ... 30 s);
//  - polling stops once the run is no longer active; the refresh that saw that state is the final fetch.
export const POLL_BASE_MS = 3000;
export const POLL_MAX_MS = 30000;

export function backoffDelay(failures, base = POLL_BASE_MS, max = POLL_MAX_MS) {
  return Math.min(max, base * 2 ** Math.max(0, failures - 1));
}

export function createRunPoller({
  refresh, isActive, onStatus = () => {}, doc = globalThis.document, win = globalThis.window,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id), baseMs = POLL_BASE_MS, maxMs = POLL_MAX_MS,
} = {}) {
  let timer = null;
  let failures = 0;
  let running = false;
  let wantsAnother = false;
  let started = false;

  function clear() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  function schedule() {
    clear();
    if (failures > 0) { timer = setTimer(tick, backoffDelay(failures, baseMs, maxMs)); return; }
    if (isActive()) timer = setTimer(tick, baseMs);
  }

  async function tick() {
    timer = null;
    if (running) { wantsAnother = true; return; }
    running = true;
    try {
      // A failed refresh keeps whatever was last published; only the "checking" flag changes.
      await refresh();
      failures = 0;
      onStatus(false);
    } catch {
      failures += 1;
      onStatus(true);
    } finally {
      running = false;
    }
    if (wantsAnother) { wantsAnother = false; await tick(); return; }
    schedule();
  }

  // Called after any publish of fresh state (poll or other source): start or stop the loop.
  function sync() {
    if (failures === 0 && !isActive()) { clear(); return; }
    if (timer === null && !running) schedule();
  }

  const wake = () => { if (failures > 0 || isActive()) { clear(); tick().catch(() => null); } };
  const onVisibility = () => { if (doc?.visibilityState !== "hidden") wake(); };

  function start() {
    if (started) return;
    started = true;
    doc?.addEventListener?.("visibilitychange", onVisibility);
    win?.addEventListener?.("focus", wake);
    win?.addEventListener?.("online", wake);
  }

  function stop() {
    started = false;
    clear();
    doc?.removeEventListener?.("visibilitychange", onVisibility);
    win?.removeEventListener?.("focus", wake);
    win?.removeEventListener?.("online", wake);
  }

  return { start, stop, sync, tick, wake, get failures() { return failures; } };
}
