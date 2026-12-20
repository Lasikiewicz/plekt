// Opt-in tracing for the chatty per-request paths (Plex GUID lookups, search
// fallbacks, per-item sync skips). These are useful when diagnosing a specific
// match failure but produce hundreds of lines per minute in normal operation,
// so they stay off unless LOG_VERBOSE is set.
//
// Deliberately dependency-free: plexClient/scheduled/tmdb modules all import
// this, and pulling in db.js or diagnosticLogger.js here would risk a cycle.

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

let verbose = truthy(process.env.LOG_VERBOSE);

export function isVerboseLogging() {
  return verbose;
}

// Exposed for tests and for a future runtime toggle in Settings.
export function setVerboseLogging(enabled) {
  verbose = Boolean(enabled);
}

// Drop-in replacement for console.log at trace call sites.
export function traceLog(...args) {
  if (!verbose) return;
  console.log(...args);
}

const repeatedLogAt = new Map();
const REPEATED_LOG_INTERVAL_MS = 60_000;
const REPEATED_LOG_MAX = 256;

// Returns true when this key should be logged now. Identical connection-error
// lines during a DNS blip would otherwise print on every 5-second retry.
export function shouldLogRepeated(key, { intervalMs = REPEATED_LOG_INTERVAL_MS, now = Date.now() } = {}) {
  const token = String(key || "");
  if (!token) return true;
  const previous = Number(repeatedLogAt.get(token) || 0);
  if (previous && now - previous < intervalMs) return false;
  repeatedLogAt.delete(token);
  repeatedLogAt.set(token, now);
  while (repeatedLogAt.size > REPEATED_LOG_MAX) {
    repeatedLogAt.delete(repeatedLogAt.keys().next().value);
  }
  return true;
}

export function resetRepeatedLogsForTests() {
  repeatedLogAt.clear();
}
