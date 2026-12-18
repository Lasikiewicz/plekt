// Give timers, HTTP requests, and lease renewals a chance to run between
// bounded synchronous batches of maintenance work.
export function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Long background jobs (tracker imports) work in short bursts and then rest,
// so they use at most about half a core and requests stay quick meanwhile.
export const BACKGROUND_BURST_MS = 15;
export const BACKGROUND_REST_MS = 15;
export function createBackgroundPacer({ burstMs = BACKGROUND_BURST_MS, restMs = BACKGROUND_REST_MS, now = () => performance.now(), rest = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let sliceStart = now();
  return async function pace() {
    if (now() - sliceStart < burstMs) return false;
    await rest(restMs);
    sliceStart = now();
    return true;
  };
}
