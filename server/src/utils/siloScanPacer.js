import { retryAfterMs } from "./retryAfter.js";

// Paces the Silo requests of one Full Sync scan: at most `maxInFlight` requests at
// once, a minimum gap between request starts, and a 429 backs off (Retry-After when
// present, otherwise a doubling wait) before the same request is retried. It wraps a
// fetch function, so playback sync and normal sync keep their own unpaced behaviour.
// Silo refuses above about 20 requests a second per key (measured 23 December 2026); 75 ms
// (about 13 a second) leaves the rest for playback and normal sync.
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.trunc(ms))));

export function createSiloScanPacer({
  maxInFlight = 2,
  minGapMs = 75,
  baseBackoffMs = 2000,
  maxBackoffMs = 30_000,
  maxRateLimitRetries = 8,
  now = Date.now,
  sleep = realSleep,
} = {}) {
  let active = 0;
  let nextStartAt = 0;
  const waiting = [];

  async function acquire() {
    if (active < maxInFlight) { active += 1; return; }
    await new Promise((resolve) => waiting.push(resolve));
  }
  function release() {
    const next = waiting.shift();
    if (next) next(); else active -= 1;
  }
  // Reserve the next start slot synchronously so concurrent callers stay `minGapMs` apart.
  async function waitForStartSlot() {
    const startAt = Math.max(now(), nextStartAt);
    nextStartAt = startAt + minGapMs;
    const delay = startAt - now();
    if (delay > 0) await sleep(delay);
  }

  function wrap(fetchImpl) {
    return async function pacedFetch(...args) {
      await acquire();
      try {
        let backoff = baseBackoffMs;
        for (let retry = 0; ; retry += 1) {
          await waitForStartSlot();
          const response = await fetchImpl(...args);
          if (response?.status !== 429 || retry >= maxRateLimitRetries) return response;
          await response?.body?.cancel?.().catch?.(() => {});
          const header = response?.headers?.get?.("retry-after") || "";
          const waitMs = header ? retryAfterMs(header, { fallbackMs: backoff, maximumMs: maxBackoffMs }) : backoff;
          backoff = Math.min(maxBackoffMs, backoff * 2);
          await sleep(Math.min(maxBackoffMs, waitMs));
        }
      } finally {
        release();
      }
    };
  }

  return { wrap };
}
