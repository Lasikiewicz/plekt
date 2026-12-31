// Shared outbound pacing for media servers and providers. A configured media server is
// paced on its own address and port; every other host shares one state per hostname.
import { retryAfterMs } from "./retryAfter.js";
// The governor is deliberately small: callers await admission, then release
// in a finally block. Credentials and URL paths never enter its telemetry.

const PROFILES = {
  gentle: { sync: { concurrency: 2, intervalMs: 120 }, enrichment: { concurrency: 1, intervalMs: 300 }, interactive: { concurrency: 3, intervalMs: 60 } },
  standard: { sync: { concurrency: 4, intervalMs: 30 }, enrichment: { concurrency: 2, intervalMs: 120 }, interactive: { concurrency: 6, intervalMs: 15 } },
  fast: { sync: { concurrency: 8, intervalMs: 0 }, enrichment: { concurrency: 4, intervalMs: 30 }, interactive: { concurrency: 10, intervalMs: 0 } },
};
const LANES = ["interactive", "sync", "enrichment"];
// Requests from a visible page should get the next available slot ahead of
// work that can safely wait. Keep sync ahead of enrichment so a metadata
// warm-up cannot delay the normal background synchronisation loop either.
const LANE_PRIORITY = { interactive: 0, sync: 1, enrichment: 2 };
const PROFILE_SPEED = { gentle: 0, standard: 1, fast: 2 };
const hosts = new Map();
let profile = "standard";
let sequence = 0;

// Servers each user has set up: scope -> { owner, servers: [{ url, choice }] }.
const serversByScope = new Map();
// What those add up to: "host:port" -> profile.
let serverProfiles = new Map();

/**
 * What a server's own pacing setting asks for: a profile, "not-fast", or "" to follow the app-wide one.
 * The settings page used to save "standard" for every server whose fast switch was off, so an off switch
 * only means "not fast".
 */
export function pacingChoice(pacing) {
  if (pacing?.fastLocal === true) return "fast";
  if (pacing?.fastLocal === false) return "not-fast";
  return PROFILES[pacing?.profile] ? pacing.profile : "";
}

export function pacingProfile(choice, appWide = "standard") {
  const fallback = PROFILES[appWide] ? appWide : "standard";
  if (choice === "not-fast") return fallback === "fast" ? "standard" : fallback;
  return PROFILES[choice] ? choice : fallback;
}

// Waits are measured on a clock that only moves forward. The system clock can be set
// back, which would hold every call to a server until it caught up again.
const steadyClock = () => performance.now();
let elapsedMs = steadyClock;

function normalizedLane(lane) { return LANES.includes(lane) ? lane : "sync"; }
function laneConfig(state, lane) { return PROFILES[serverProfiles.get(state.key) || profile][normalizedLane(lane)]; }

// Accepts a URL, URL text or a bare hostname.
function destinationOf(target) {
  let url = target;
  if (!(target instanceof URL)) {
    const text = String(target || "").trim().toLowerCase();
    if (!text) return null;
    if (!text.includes("://")) return { hostname: text, address: text };
    try { url = new URL(text); } catch { return null; }
  }
  const hostname = url.hostname.toLowerCase();
  return { hostname, address: `${hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}` };
}

function stateFor(key) {
  if (!hosts.has(key)) hosts.set(key, {
    key,
    addresses: new Map(),
    running: new Set(),
    waiters: [],
    lastStartedAt: -Infinity,
    cooldownUntil: -Infinity,
    throttled: 0,
    retries: 0,
    cooldowns: 0,
    requests: 0,
    pumpTimer: null,
  });
  return hosts.get(key);
}

function stateKey({ hostname, address }) { return serverProfiles.has(address) ? address : hostname; }

function hostState(destination) {
  const state = stateFor(stateKey(destination));
  if (!state.addresses.has(destination.address)) {
    state.addresses.set(destination.address, { hostname: destination.hostname, cooldownUntil: -Infinity });
  }
  return state;
}

// A server that was just added or removed changes the key its requests are counted under. Everything
// already running, waiting or cooling down moves along, so no limit is forgotten.
function regroupHosts() {
  for (const [key, state] of [...hosts]) {
    for (const [address, seen] of [...state.addresses]) {
      const nextKey = stateKey({ hostname: seen.hostname, address });
      if (nextKey === key) continue;
      const next = stateFor(nextKey);
      state.addresses.delete(address);
      next.addresses.set(address, seen);
      next.cooldownUntil = Math.max(next.cooldownUntil, seen.cooldownUntil);
      next.lastStartedAt = Math.max(next.lastStartedAt, state.lastStartedAt);
      for (const ticket of [...state.running, ...state.waiters]) {
        if (ticket.address !== address) continue;
        ticket.state = next;
        if (state.running.delete(ticket)) next.running.add(ticket);
        else next.waiters.push(ticket);
      }
      state.waiters = state.waiters.filter((waiter) => waiter.state === state);
      if (state.addresses.size) continue;
      for (const count of ["throttled", "retries", "cooldowns", "requests"]) next[count] += state[count];
      clearTimeout(state.pumpTimer);
      hosts.delete(key);
    }
  }
}

// The install owner's choice wins for a server they set up; between other users the slower one does.
function refreshServerProfiles() {
  const next = new Map();
  for (const owner of [true, false]) {
    const decided = new Set(next.keys());
    for (const scope of serversByScope.values()) {
      if (scope.owner !== owner) continue;
      for (const { url, choice } of scope.servers) {
        const address = destinationOf(url)?.address;
        if (!address || decided.has(address)) continue;
        const wanted = pacingProfile(choice, profile);
        const current = next.get(address);
        if (!current || PROFILE_SPEED[wanted] < PROFILE_SPEED[current]) next.set(address, wanted);
      }
    }
  }
  serverProfiles = next;
  regroupHosts();
  for (const state of [...hosts.values()]) if (state.waiters.length) pumpHost(state);
}

// How often a user's servers were removed. A config load that began before a removal must not add them again.
const removals = new Map();
export function outboundServersRevision(scope) { return removals.get(scope) || 0; }

/**
 * Replaces the servers of one user (`scope`). `servers` is a list of { url, choice }, see pacingChoice. With `revision`,
 * the outboundServersRevision() from before the servers were read, nothing changes when they were removed meanwhile.
 */
export function setOutboundServers(scope, servers = [], { owner = false, revision = null } = {}) {
  if (revision !== null && revision !== outboundServersRevision(scope)) return;
  const before = serversByScope.get(scope);
  if (before && before.owner === owner && before.servers.length === servers.length
    && servers.every((server, index) => server.url === before.servers[index].url && server.choice === before.servers[index].choice)) return;
  serversByScope.set(scope, { owner, servers });
  refreshServerProfiles();
}

/** A server answers on another address from now on. The next setOutboundServers drops the old one. */
export function moveOutboundServer(scope, fromUrl, toUrl) {
  const entry = serversByScope.get(scope);
  const from = destinationOf(fromUrl)?.address;
  const moved = entry?.servers.find((server) => destinationOf(server.url)?.address === from);
  if (!from || !moved) return;
  setOutboundServers(scope, [...entry.servers, { url: toUrl, choice: moved.choice }], { owner: entry.owner });
}

export function removeOutboundServers(scope) {
  removals.set(scope, outboundServersRevision(scope) + 1);
  if (serversByScope.delete(scope)) refreshServerProfiles();
}

function waiterSort(a, b) {
  return LANE_PRIORITY[a.lane] - LANE_PRIORITY[b.lane] || a.sequence - b.sequence;
}

function pumpHost(state) {
  if (state.pumpTimer) {
    clearTimeout(state.pumpTimer);
    state.pumpTimer = null;
  }

  const now = elapsedMs();
  let selected = null;
  let nextWakeAt = Infinity;
  for (const waiter of state.waiters) {
    if (waiter.signal?.aborted) continue;
    const limits = laneConfig(state, waiter.lane);
    // One value decides both whether it may go and when to look again. Two sums of the same times can differ in the last
    // digit, and then a request was neither ready nor given a timer.
    const eligibleAt = Math.max(state.cooldownUntil, state.lastStartedAt + limits.intervalMs);
    if (state.running.size < limits.concurrency && eligibleAt <= now) {
      if (!selected || waiterSort(waiter, selected) < 0) selected = waiter;
      continue;
    }

    // A capacity-only wait is woken by releaseSlot. Time-based waits need a
    // single timer for the host; polling once per waiter made a busy sync scan
    // unnecessarily expensive and still did not provide real lane priority.
    if (state.running.size < limits.concurrency && eligibleAt < nextWakeAt) nextWakeAt = eligibleAt;
  }

  if (selected) {
    const index = state.waiters.indexOf(selected);
    if (index !== -1) state.waiters.splice(index, 1);
    selected.signal?.removeEventListener("abort", selected.onAbort);
    state.running.add(selected);
    state.lastStartedAt = now;
    state.requests += 1;
    selected.resolve(() => {
      if (selected.state.running.delete(selected)) pumpHost(selected.state);
    });
    // The selected request may be followed by another request that is ready
    // under the current lane's limits. Let pumpHost schedule the next slot and
    // preserve the configured inter-request interval.
    pumpHost(state);
    return;
  }

  if (nextWakeAt !== Infinity && state.waiters.length) {
    state.pumpTimer = setTimeout(() => {
      state.pumpTimer = null;
      pumpHost(state);
    }, Math.max(1, Math.ceil(nextWakeAt - now)));
  }
}

export function configureOutboundGovernor(nextProfile = "standard") {
  const next = PROFILES[nextProfile] ? nextProfile : "standard";
  if (next === profile) return profile;
  profile = next;
  refreshServerProfiles();
  return profile;
}
// `clock` is for tests that move time themselves.
export function resetOutboundGovernor({ clock } = {}) {
  hosts.clear();
  serversByScope.clear();
  serverProfiles = new Map();
  profile = "standard";
  elapsedMs = clock || steadyClock;
}

export async function acquireOutboundSlot(target, { lane = "sync", signal } = {}) {
  const destination = destinationOf(target);
  if (!destination) return () => {};
  if (signal?.aborted) throw signal.reason || new Error("Outbound request cancelled");
  const state = hostState(destination);

  return new Promise((resolve, reject) => {
    // `state` changes when the server's own pacing appears or goes away meanwhile.
    const waiter = {
      state,
      address: destination.address,
      lane: normalizedLane(lane),
      signal,
      sequence: sequence++,
      resolve,
      reject,
      onAbort: null,
    };
    waiter.onAbort = () => {
      const index = waiter.state.waiters.indexOf(waiter);
      if (index === -1) return;
      waiter.state.waiters.splice(index, 1);
      reject(signal.reason || new Error("Outbound request cancelled"));
      pumpHost(waiter.state);
    };
    state.waiters.push(waiter);
    signal?.addEventListener("abort", waiter.onAbort, { once: true });
    pumpHost(state);
  });
}

export function noteOutboundResponse(target, status, retryAfter = "") {
  const destination = destinationOf(target);
  if (!destination || ![429, 502, 503, 504].includes(Number(status))) return;
  const state = hostState(destination);
  state.throttled += Number(status) === 429 ? 1 : 0;
  const seen = state.addresses.get(destination.address);
  seen.cooldownUntil = Math.max(seen.cooldownUntil, elapsedMs() + retryAfterMs(retryAfter));
  state.cooldownUntil = Math.max(state.cooldownUntil, seen.cooldownUntil);
  state.cooldowns += 1;
}
export function noteOutboundRetry(target) {
  const destination = destinationOf(target);
  if (destination) hostState(destination).retries += 1;
}
export function outboundGovernorTelemetry() {
  // Reported as system time, so the values can be read as dates.
  const offset = Date.now() - elapsedMs();
  const wallTime = (value) => Number.isFinite(value) ? Math.round(value + offset) : 0;
  return {
    profile,
    destinations: [...hosts.values()].map((state) => ({
      host: state.key,
      profile: serverProfiles.get(state.key) || profile,
      requests: state.requests,
      throttled: state.throttled,
      retries: state.retries,
      cooldowns: state.cooldowns,
      active: state.running.size,
      queued: state.waiters.length,
      cooldownUntil: wallTime(state.cooldownUntil),
      nextEligibleAt: wallTime(Math.max(state.cooldownUntil, state.lastStartedAt + laneConfig(state, "sync").intervalMs)),
    })),
  };
}
