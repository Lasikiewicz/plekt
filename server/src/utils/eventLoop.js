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

// How long a background rebuild may hold the event loop before it lets queued
// requests, sockets and timers run.
export const LOOP_SLICE_MS = 25;

// Long loops are written once, as a generator that yields every few hundred
// rows. runToEnd gives the plain synchronous result; runInSlices gives the same
// result with the event loop free between slices.
export function runToEnd(steps) {
  for (;;) {
    const { value, done } = steps.next();
    if (done) return value;
  }
}

export async function runInSlices(steps, sliceMs = LOOP_SLICE_MS, { signal = null } = {}) {
  let sliceStart = performance.now();
  for (;;) {
    if (signal?.aborted) {
      steps.return?.();
      const error = new Error("Operation aborted");
      error.name = "AbortError";
      error.code = "ABORT_ERR";
      throw error;
    }
    const { value, done } = steps.next();
    if (done) return value;
    if (performance.now() - sliceStart < sliceMs) continue;
    await yieldToEventLoop();
    sliceStart = performance.now();
  }
}

// Iterates rows in batches: `for (const batch of batches(rows)) { ...; yield; }`.
export function* batches(rows, size = 256) {
  for (let start = 0; start < rows.length; start += size) yield rows.slice(start, start + size);
}

// For a loop that already runs in an async function: `await pause()` every few
// hundred rows gives the event loop a turn once the slice is used up. Workers
// that share one pause resume in separate turns: resumed together, they held
// the event loop for a full slice per worker.
export function createLoopPause(sliceMs = LOOP_SLICE_MS) {
  let sliceStart = performance.now();
  let lastTurn = Promise.resolve();
  return async function pause() {
    if (performance.now() - sliceStart < sliceMs) return;
    lastTurn = lastTurn.then(yieldToEventLoop);
    await lastTurn;
    sliceStart = performance.now();
  };
}
