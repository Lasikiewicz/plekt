import dns from "node:dns/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Agent, Dispatcher1Wrapper, WebSocket } from "undici";
import { outboundTimeoutMs } from "./tuning.js";
import { acquireOutboundSlot, noteOutboundResponse, configureOutboundGovernor } from "./outboundGovernor.js";
import { isDemoMode } from "./demoMode.js";
import { brandEnv } from "./brandEnv.js";

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const MAX_FETCH_TIMEOUT_MS = 120_000;
const MAX_OUTBOUND_REDIRECTS = 5;
const outboundRequestGuard = new AsyncLocalStorage();

// Refuses a write by throwing; set by managedProfilePause.js. Checked again right before every request leaves.
let outboundWriteCheck = null;
export function setOutboundWriteCheck(check) {
  outboundWriteCheck = check;
}

/** keepOuter also checks the guard this work already runs under, instead of replacing it. */
export function withOutboundRequestGuard(shouldDefer, work, { keepOuter = false } = {}) {
  const outer = keepOuter ? outboundRequestGuard.getStore() : null;
  return outboundRequestGuard.run(outer ? () => outer() || shouldDefer() : shouldDefer, work);
}

const OUTBOUND_POLICY_CODES = Object.freeze({
  INVALID_URL: "OUTBOUND_INVALID_URL",
  UNSUPPORTED_SCHEME: "OUTBOUND_UNSUPPORTED_SCHEME",
  CREDENTIALS: "OUTBOUND_CREDENTIALS",
  REDIRECT_BODY: "OUTBOUND_REDIRECT_BODY",
  METADATA: "OUTBOUND_METADATA",
  REDIRECT_LIMIT: "OUTBOUND_REDIRECT_LIMIT",
  DEMO_DISABLED: "OUTBOUND_DEMO_DISABLED",
});

// Keep transport failures safe to show in the UI without leaking a configured
// URL, credential, host name, or upstream stack. The old generic message was
// safe but useless: it erased the one piece of information an operator needs
// first - whether the service refused, reset, or never resolved the request.
const SAFE_NETWORK_FAILURES = Object.freeze({
  ECONNREFUSED: "connection refused",
  ENOTFOUND: "DNS lookup failed",
  EAI_AGAIN: "DNS lookup timed out",
  ETIMEDOUT: "connection timed out",
  ECONNRESET: "connection was reset",
  EHOSTUNREACH: "host unreachable",
  ENETUNREACH: "network unreachable",
  EPIPE: "connection closed unexpectedly",
  ECONNABORTED: "connection was aborted",
  EADDRNOTAVAIL: "no local network port was available",
  EPROTO: "secure connection failed",
  UND_ERR_SOCKET: "connection closed before the reply was complete",
  UND_ERR_CONNECT_TIMEOUT: "connection timed out",
  UND_ERR_HEADERS_TIMEOUT: "no reply before the time limit",
  UND_ERR_BODY_TIMEOUT: "the reply stopped part way",
  UND_ERR_HEADERS_OVERFLOW: "reply headers were too large",
  UND_ERR_DESTROYED: "Plekt closed the connection",
  UND_ERR_CLOSED: "Plekt closed the connection",
  CERT_HAS_EXPIRED: "security certificate has expired",
  CERT_NOT_YET_VALID: "security certificate is not valid yet",
  DEPTH_ZERO_SELF_SIGNED_CERT: "security certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN: "security certificate is self-signed",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "security certificate could not be verified",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "security certificate could not be verified",
  ERR_TLS_CERT_ALTNAME_INVALID: "security certificate is for another address",
  ERR_SSL_WRONG_VERSION_NUMBER: "secure connection failed, the server may only accept http",
  ERR_SSL_PACKET_LENGTH_TOO_LONG: "secure connection failed, the server may only accept http",
});
// Only the code is shown for anything not listed: error messages can hold an address.
const TRANSPORT_CODE = /^[A-Z][A-Z0-9_]{2,59}$/;

function safeNetworkFailure(error = {}) {
  // With several addresses to try, the code can sit on the individual attempts.
  const code = String(error?.cause?.code || error?.cause?.errors?.find((attempt) => attempt?.code)?.code || error?.code || "").trim().toUpperCase();
  if (SAFE_NETWORK_FAILURES[code]) return { code, label: SAFE_NETWORK_FAILURES[code] };

  // Undici normally supplies a cause code, but keep a useful fallback for
  // fetch implementations that only expose TypeError("fetch failed").
  if (String(error?.name || "").toLowerCase() === "typeerror" && /fetch failed/i.test(String(error?.message || ""))) {
    if (code.startsWith("HPE_")) return { code, label: `the reply was not valid HTTP, ${code}` };
    if (TRANSPORT_CODE.test(code)) return { code, label: `connection failed before the service returned a response, ${code}` };
    return { code: "FETCH_FAILED", label: "connection failed before the service returned a response" };
  }
  return null;
}

function outboundPolicyError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function publicOutboundPolicyError(code) {
  const messages = {
    [OUTBOUND_POLICY_CODES.INVALID_URL]: "Outbound URL must be valid",
    [OUTBOUND_POLICY_CODES.UNSUPPORTED_SCHEME]: "Outbound URL must use http or https",
    [OUTBOUND_POLICY_CODES.CREDENTIALS]: "Outbound URL must not contain embedded credentials",
    [OUTBOUND_POLICY_CODES.REDIRECT_BODY]: "Cross-origin redirects cannot forward request bodies",
    [OUTBOUND_POLICY_CODES.METADATA]: "Outbound URL targets a blocked metadata endpoint",
    [OUTBOUND_POLICY_CODES.REDIRECT_LIMIT]: "Upstream request exceeded the redirect limit",
    [OUTBOUND_POLICY_CODES.DEMO_DISABLED]: "Outbound requests are disabled in demo mode",
  };
  return messages[code] ? outboundPolicyError(messages[code], code) : null;
}

export function createUpstreamTimeoutError(timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const error = new Error(`Upstream request timed out after ${timeoutMs}ms`);
  error.status = 504;
  error.code = "UPSTREAM_TIMEOUT";
  return error;
}

export function boundedFetchTimeoutMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_FETCH_TIMEOUT_MS;
  if (numeric <= 0) return 1;
  if (numeric > MAX_FETCH_TIMEOUT_MS) return MAX_FETCH_TIMEOUT_MS;
  return Math.trunc(numeric);
}

export function normalizeHttpUrl(value = "", { label = "URL", allowRelativeMedia = false } = {}) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (allowRelativeMedia && raw.startsWith("/media/")) return raw;

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  return url.toString().replace(/\/+$/, "");
}

// Cloud-metadata endpoints (AWS/GCP/Azure/etc.) are the one outbound target that is
// dangerous even in a self-hosted, admin-only context: a tricked request there can leak
// instance credentials. We intentionally do NOT block general private/LAN ranges because
// Plex/Emby/Jellyfin commonly run on localhost or the local network.
const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
]);
// AWS and Azure/GCP (169.254.169.254), AWS ECS task metadata, Alibaba, Oracle, and
// the Azure wire server.
const BLOCKED_IPV4 = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "192.0.0.192",
  "168.63.129.16",
]);
// AWS IPv6 metadata endpoint, as eight 16-bit groups.
const BLOCKED_IPV6_GROUPS = new Set(["fd00:ec2:0:0:0:0:0:254"]);

// Expands an IPv6 literal (no brackets) into eight hex groups, or null when it is
// not one. The URL parser already lowercases and compresses, but accept any valid form.
function ipv6Groups(host) {
  if (!host.includes(":")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parse = (part) => (part ? part.split(":") : []);
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const expandIpv4 = (groups) => {
    const last = groups[groups.length - 1];
    if (!last || !last.includes(".")) return groups;
    const octets = last.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return [...groups.slice(0, -1), ((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)];
  };
  const headGroups = expandIpv4(head);
  const tailGroups = expandIpv4(tail);
  if (!headGroups || !tailGroups) return null;
  const missing = 8 - headGroups.length - tailGroups.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...headGroups, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tailGroups];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16).toString(16));
}

function isBlockedMetadataHost(rawHost) {
  // Trailing dots are the same host in DNS; bracketed IPv6 and case are cosmetic.
  const host = String(rawHost || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_IPV4.has(host)) return true;
  const groups = ipv6Groups(host);
  if (!groups) return false;
  if (BLOCKED_IPV6_GROUPS.has(groups.join(":"))) return true;
  // IPv4 carried inside an IPv6 address: IPv4-mapped (::ffff:a.b.c.d), the deprecated
  // IPv4-compatible form (::a.b.c.d) and the NAT64 prefix (64:ff9b::a.b.c.d).
  const zeroPrefix = groups.slice(0, 5).every((g) => g === "0");
  const mapped = zeroPrefix && (groups[5] === "ffff" || groups[5] === "0");
  const nat64 = groups.slice(0, 6).join(":") === "64:ff9b:0:0:0:0";
  if (mapped || nat64) {
    const high = parseInt(groups[6], 16);
    const low = parseInt(groups[7], 16);
    return BLOCKED_IPV4.has(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return false;
}

// Compares two server URLs after URL normalization (case of scheme and host,
// default ports, trailing slashes), falling back to exact text when unparsable.
export function sameServerUrl(a, b) {
  const normalize = (value) => {
    const textValue = String(value || "").trim().replace(/\/+$/, "");
    try {
      return new URL(textValue).href.replace(/\/+$/, "");
    } catch {
      return textValue;
    }
  };
  const left = normalize(a);
  return Boolean(left) && left === normalize(b);
}

export function assertSafeOutboundUrl(value, { label = "URL" } = {}) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw outboundPolicyError(`${label} must be a valid URL`, OUTBOUND_POLICY_CODES.INVALID_URL);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw outboundPolicyError(`${label} must use http or https`, OUTBOUND_POLICY_CODES.UNSUPPORTED_SCHEME);
  }
  if (url.username || url.password) {
    throw outboundPolicyError(`${label} must not contain embedded credentials`, OUTBOUND_POLICY_CODES.CREDENTIALS);
  }
  if (isBlockedMetadataHost(url.hostname)) {
    throw outboundPolicyError(`${label} targets a blocked metadata endpoint`, OUTBOUND_POLICY_CODES.METADATA);
  }
  return url;
}

function redirectRequestOptions(options, status, fromUrl, toUrl) {
  const redirected = { ...options };
  const method = String(redirected.method || "GET").toUpperCase();
  if ((status === 303 && method !== "GET" && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST")) {
    redirected.method = "GET";
    delete redirected.body;
  }

  if (fromUrl.origin !== toUrl.origin) {
    if (redirected.body != null) {
      throw outboundPolicyError("Cross-origin redirects cannot forward request bodies", OUTBOUND_POLICY_CODES.REDIRECT_BODY);
    }
    for (const name of [...toUrl.searchParams.keys()]) {
      if (/authorization|cookie|token|api[-_]?key|secret/i.test(name)) toUrl.searchParams.delete(name);
    }
  }
  if (fromUrl.origin !== toUrl.origin && redirected.headers) {
    const headers = new Headers(redirected.headers);
    for (const name of [...headers.keys()]) {
      if (/authorization|cookie|token|api[-_]?key|secret/i.test(name)) headers.delete(name);
    }
    redirected.headers = headers;
  }
  return redirected;
}

const NATIVE_FETCH = globalThis.fetch;
let customDnsLookup = null;

// Short-TTL cache of validated DNS answers, plus one keep-alive pinned Agent
// per host and address set. A fresh lookup and TCP/TLS handshake on every Plex
// request was flooding recursive resolvers (Pi-hole + Unbound) with
// *.plex.direct queries and dropping the notification WebSocket.
const DNS_CACHE_TTL_MS = 45_000;
const DNS_CACHE_MAX = 256;
const PINNED_DISPATCHER_MAX = 128;
const dnsCache = new Map();
const dnsInflight = new Map();
const pinnedDispatchers = new Map();
let dnsCacheTtlMs = DNS_CACHE_TTL_MS;
let pinnedDispatcherCreates = 0;

function outboundHostKey(host) {
  return String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function addressList(addresses) {
  return (Array.isArray(addresses) ? addresses : []).map((entry) => ({
    address: entry.address,
    family: entry.family || (net.isIPv6(entry.address) ? 6 : 4),
  }));
}

function pinnedAddressKey(host, addresses) {
  const parts = addressList(addresses).map((entry) => `${entry.address}/${entry.family}`).sort();
  return `${outboundHostKey(host)}|${parts.join(",")}`;
}

// `finish` lets requests already on it complete. An address refresh is no reason to cut them: the plugin feed's long
// poll waits 25 seconds, so it was killed whenever another request to that server refreshed the address meanwhile.
function closePinnedDispatcher(dispatcher, { finish = false } = {}) {
  if (!dispatcher) return;
  const closer = !finish && typeof dispatcher.destroy === "function" ? dispatcher.destroy : dispatcher.close;
  if (typeof closer === "function") void Promise.resolve(closer.call(dispatcher)).catch(() => {});
}

function evictOldest(map, max, onEvict) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    const value = map.get(oldest);
    map.delete(oldest);
    if (onEvict) onEvict(value, oldest);
  }
}

function dropPinnedDispatchersForHost(host, options) {
  const prefix = `${outboundHostKey(host)}|`;
  for (const [key, entry] of [...pinnedDispatchers.entries()]) {
    if (!key.startsWith(prefix)) continue;
    pinnedDispatchers.delete(key);
    closePinnedDispatcher(entry.dispatcher, options);
  }
}

export function invalidateOutboundResolution(host) {
  const key = outboundHostKey(host);
  if (!key) return;
  dnsCache.delete(key);
  dnsInflight.delete(key);
  dropPinnedDispatchersForHost(key);
}

function assertCachedAddressesAllowed(addresses, label) {
  for (const entry of addressList(addresses)) {
    if (entry.address && isBlockedMetadataHost(entry.address)) {
      throw outboundPolicyError(`${label} resolves to a blocked metadata endpoint`, OUTBOUND_POLICY_CODES.METADATA);
    }
  }
}

export function __setOutboundDnsLookupForTest(fn) {
  customDnsLookup = typeof fn === "function" ? fn : null;
  __resetOutboundTransportForTest();
}

export function __resetOutboundTransportForTest() {
  dnsCache.clear();
  dnsInflight.clear();
  for (const entry of pinnedDispatchers.values()) closePinnedDispatcher(entry.dispatcher);
  pinnedDispatchers.clear();
  dnsCacheTtlMs = DNS_CACHE_TTL_MS;
  pinnedDispatcherCreates = 0;
}

export function __setOutboundDnsCacheTtlForTest(ms) {
  const numeric = Number(ms);
  dnsCacheTtlMs = Number.isFinite(numeric) && numeric >= 0 ? numeric : DNS_CACHE_TTL_MS;
}

export function __outboundTransportStatsForTest() {
  return {
    dnsCacheSize: dnsCache.size,
    dispatcherCount: pinnedDispatchers.size,
    dispatcherCreates: pinnedDispatcherCreates,
  };
}

async function lookupAndValidateOutboundHost(host, label) {
  const lookupFn = customDnsLookup || ((hostname, opts) => dns.lookup(hostname, opts));
  let addresses;
  try {
    addresses = await lookupFn(host, { all: true, verbatim: true });
  } catch {
    // Allow unresolvable test hostnames (e.g. *.test with stubbed fetch) or
    // real DNS failures to be handled by the underlying transport. Failures
    // are never cached as a successful resolution.
    return null;
  }
  const list = Array.isArray(addresses) ? addresses : addresses ? [addresses] : [];
  for (const entry of list) {
    const address = typeof entry === "string" ? entry : entry?.address;
    if (address && isBlockedMetadataHost(address)) {
      throw outboundPolicyError(`${label} resolves to a blocked metadata endpoint`, OUTBOUND_POLICY_CODES.METADATA);
    }
  }
  return list.filter((entry) => typeof entry === "object" && entry?.address);
}

async function resolveAndCheckOutboundHost(url, { label = "Outbound URL" } = {}) {
  const host = String(url?.hostname || "").replace(/^\[|\]$/g, "");
  if (!host || net.isIP(host) !== 0) return null;
  const key = outboundHostKey(host);
  const cached = dnsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    dnsCache.delete(key);
    dnsCache.set(key, cached);
    try {
      // Re-check cached answers so a blocked address can never be served as allowed.
      assertCachedAddressesAllowed(cached.addresses, label);
      return cached.addresses;
    } catch (error) {
      invalidateOutboundResolution(key);
      throw error;
    }
  }
  if (cached) {
    dnsCache.delete(key);
    dropPinnedDispatchersForHost(key, { finish: true });
  }

  if (dnsInflight.has(key)) return dnsInflight.get(key);

  const pending = lookupAndValidateOutboundHost(host, label)
    .then((addresses) => {
      if (addresses?.length) {
        dnsCache.set(key, { addresses, expiresAt: Date.now() + dnsCacheTtlMs });
        evictOldest(dnsCache, DNS_CACHE_MAX, (_entry, evictedKey) => dropPinnedDispatchersForHost(evictedKey, { finish: true }));
      }
      return addresses;
    })
    .finally(() => {
      if (dnsInflight.get(key) === pending) dnsInflight.delete(key);
    });
  dnsInflight.set(key, pending);
  return pending;
}

function createPinnedDispatcher(addresses) {
  if (!addresses?.length) return null;
  // Node's bundled fetch can use the legacy dispatcher handler interface.
  return new Dispatcher1Wrapper(new Agent({
    keepAliveTimeout: 15_000,
    connections: 8,
    connect: {
      lookup: (_hostname, options, callback) => {
        if (options?.all) return callback(null, addresses);
        const first = addresses[0];
        return callback(null, first.address, first.family || (net.isIPv6(first.address) ? 6 : 4));
      },
    },
  }));
}

function getPinnedDispatcher(host, addresses) {
  if (!addresses?.length) return null;
  const key = pinnedAddressKey(host, addresses);
  const existing = pinnedDispatchers.get(key);
  if (existing) {
    pinnedDispatchers.delete(key);
    pinnedDispatchers.set(key, existing);
    existing.lastUsed = Date.now();
    return existing.dispatcher;
  }
  dropPinnedDispatchersForHost(host, { finish: true });
  const dispatcher = createPinnedDispatcher(addresses);
  pinnedDispatcherCreates += 1;
  pinnedDispatchers.set(key, { dispatcher, lastUsed: Date.now() });
  evictOldest(pinnedDispatchers, PINNED_DISPATCHER_MAX, (entry) => closePinnedDispatcher(entry?.dispatcher, { finish: true }));
  return dispatcher;
}

export const OUTBOUND_SOCKET_OPEN = WebSocket.OPEN;

export async function openOutboundWebSocket(value, protocols) {
  if (isDemoMode()) throw outboundPolicyError("Outbound web sockets are disabled in the public demo", OUTBOUND_POLICY_CODES.DEMO_DISABLED);
  const socketUrl = new URL(value);
  if (socketUrl.protocol !== "ws:" && socketUrl.protocol !== "wss:") {
    throw outboundPolicyError("WebSocket URL must use ws or wss", OUTBOUND_POLICY_CODES.UNSUPPORTED_SCHEME);
  }
  const httpUrl = new URL(socketUrl);
  httpUrl.protocol = socketUrl.protocol === "wss:" ? "https:" : "http:";
  assertSafeOutboundUrl(httpUrl, { label: "WebSocket URL" });
  const addresses = await resolveAndCheckOutboundHost(httpUrl, { label: "WebSocket URL" });
  if (!addresses?.length && !net.isIP(httpUrl.hostname.replace(/^\[|\]$/g, ""))) {
    throw new Error("WebSocket host could not be resolved");
  }
  const dispatcher = getPinnedDispatcher(httpUrl.hostname, addresses);
  try {
    const socket = new WebSocket(socketUrl, { protocols, ...(dispatcher ? { dispatcher } : {}) });
    socket.addEventListener("error", () => {
      invalidateOutboundResolution(httpUrl.hostname);
    }, { once: true });
    return socket;
  } catch (error) {
    invalidateOutboundResolution(httpUrl.hostname);
    throw error;
  }
}

async function fetchFollowingSafeRedirects(url, options) {
  let currentUrl = assertSafeOutboundUrl(url, { label: "Outbound URL" });
  let currentOptions = { ...options, redirect: "manual" };

  for (let redirects = 0; redirects <= MAX_OUTBOUND_REDIRECTS; redirects += 1) {
    // The URL and every redirect target are validated immediately above/below. This
    // application deliberately permits configured LAN media servers, while blocking
    // cloud-metadata endpoints and unsafe URL forms at this shared request boundary.
    // CodeQL's js/request-forgery query is excluded repo-wide in
    // .github/codeql/codeql-config.yml for this exact reason - see that file for why.
    const resolvedAddresses = await resolveAndCheckOutboundHost(currentUrl, {
      label: redirects === 0 ? "Outbound URL" : "Outbound redirect URL",
    });
    const usePinned = Boolean(resolvedAddresses?.length && !currentOptions.dispatcher && globalThis.fetch === NATIVE_FETCH);
    const pinnedDispatcher = usePinned ? getPinnedDispatcher(currentUrl.hostname, resolvedAddresses) : null;
    let response;
    try {
      const requestOptions = pinnedDispatcher ? { ...currentOptions, dispatcher: pinnedDispatcher } : currentOptions;
      // Recheck after waiting for a slot and resolving DNS, including on retries
      // and redirects. Requests already sent keep their ordinary response path.
      if (outboundRequestGuard.getStore()?.()) {
        throw new Error("The outbound request is no longer authorized.");
      }
      outboundWriteCheck?.(currentUrl, currentOptions);
      response = await fetch(currentUrl, requestOptions);
    } catch (error) {
      if (safeNetworkFailure(error)) invalidateOutboundResolution(currentUrl.hostname);
      throw error;
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;

    const location = response.headers.get("location");
    if (!location) return response;
    if (redirects === MAX_OUTBOUND_REDIRECTS) throw outboundPolicyError("Upstream request exceeded the redirect limit", OUTBOUND_POLICY_CODES.REDIRECT_LIMIT);

    const nextUrl = assertSafeOutboundUrl(new URL(location, currentUrl), { label: "Outbound redirect URL" });
    await response.body?.cancel();
    currentOptions = { ...redirectRequestOptions(currentOptions, response.status, currentUrl, nextUrl), redirect: "manual" };
    currentUrl = nextUrl;
  }

  throw outboundPolicyError("Upstream request exceeded the redirect limit", OUTBOUND_POLICY_CODES.REDIRECT_LIMIT);
}

// Set PLEKT_DEBUG_OUTBOUND=1 to log a per-host outbound request count once
// a minute (visible in Settings → Logs via the diagnostic logger). Useful for
// measuring how much traffic each upstream (TMDB, TVDB, fanart.tv, media
// servers) actually receives before/after a caching change.
const DEBUG_OUTBOUND = ["1", "true"].includes(String(brandEnv("DEBUG_OUTBOUND") || "").toLowerCase());
const outboundCounts = new Map();
let outboundWindowStartedAt = 0;

function trackOutbound(url) {
  if (!DEBUG_OUTBOUND) return;
  let host = "";
  try {
    host = new URL(String(url)).host;
  } catch {
    host = "unparsed";
  }
  const now = Date.now();
  if (!outboundWindowStartedAt) outboundWindowStartedAt = now;
  outboundCounts.set(host, (outboundCounts.get(host) || 0) + 1);
  if (now - outboundWindowStartedAt >= 60_000) {
    const summary = [...outboundCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name}=${count}`)
      .join(" ");
    console.log(`[outbound] last ${Math.round((now - outboundWindowStartedAt) / 1000)}s: ${summary}`);
    outboundCounts.clear();
    outboundWindowStartedAt = now;
  }
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = undefined) {
  if (isDemoMode() && options.allowDemoAnalytics !== true) {
    const error = outboundPolicyError("Outbound requests are disabled in demo mode", OUTBOUND_POLICY_CODES.DEMO_DISABLED);
    error.status = 503;
    error.expose = true;
    throw error;
  }
  // Explicit overrides are used by a few short interactive and upload calls,
  // but they must remain bounded even if a future caller wires this helper to
  // request data. A long-lived timer is an easy resource-exhaustion footgun.
  const resolvedTimeoutMs = boundedFetchTimeoutMs(timeoutMs ?? options.timeoutMs ?? outboundTimeoutMs());
  const safeUrl = assertSafeOutboundUrl(url, { label: "Outbound URL" });
  const host = safeUrl.hostname.toLowerCase();
  const metadataHost = /themoviedb|thetvdb|fanart|omdbapi|youtube|googlevideo/i.test(host);
  const lane = options.lane || (metadataHost ? "enrichment" : "sync");
  // longPoll: a request the server deliberately holds open (the plugin event feed's
  // 25-second wait) takes no per-host slot and leaves the host's 429 cooldown alone,
  // so it never blocks ordinary requests to that server.
  const releaseSlot = options.longPoll ? () => {} : await acquireOutboundSlot(safeUrl, { lane, signal: options.signal });
  trackOutbound(safeUrl);
  const controller = new AbortController();
  const upstreamSignal = options.signal;
  const timeoutError = createUpstreamTimeoutError(resolvedTimeoutMs);
  const timeout = setTimeout(() => controller.abort(timeoutError), resolvedTimeoutMs);
  const abortFromUpstream = () => controller.abort(upstreamSignal.reason);
  const cleanup = () => {
    clearTimeout(timeout);
    if (upstreamSignal) upstreamSignal.removeEventListener("abort", abortFromUpstream);
    controller.signal.removeEventListener("abort", cleanup);
  };
  controller.signal.addEventListener("abort", cleanup, { once: true });
  if (upstreamSignal) {
    if (upstreamSignal.aborted) abortFromUpstream();
    else upstreamSignal.addEventListener("abort", abortFromUpstream, { once: true });
  }

  let responseBodyOwnsTimeout = false;
  try {
    const { lane: _lane, allowDemoAnalytics: _allowDemoAnalytics, longPoll, timeoutMs: _timeoutMs, ...fetchOptions } = options;
    const response = await fetchFollowingSafeRedirects(safeUrl, { ...fetchOptions, signal: controller.signal });
    if (!longPoll) noteOutboundResponse(safeUrl, response.status, response.headers.get("retry-after") || "");
    if (!response.body) return response;

    // Preserve streaming: a caller may use text/json, a reader, or clone().
    // The timer stays attached to the underlying fetch until its body ends or
    // is cancelled, even when a caller abandons an error response unread.
    const reader = response.body.getReader();
    const body = new ReadableStream({
      async pull(stream) {
        try {
          const { value, done } = await reader.read();
          if (done) { cleanup(); stream.close(); }
          else stream.enqueue(value);
        } catch (error) {
          cleanup();
          stream.error(controller.signal.reason === timeoutError ? timeoutError : error);
        }
      },
      async cancel(reason) {
        cleanup();
        await reader.cancel(reason);
      },
    });
    const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    Object.defineProperties(wrapped, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type },
    });
    timeout.unref?.();
    responseBodyOwnsTimeout = true;
    return wrapped;
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason === timeoutError) throw timeoutError;
    if (error?.code === "MANAGED_MOVE_PAUSED") throw error;
    const policyError = publicOutboundPolicyError(error?.code);
    if (policyError) throw policyError;
    if (controller.signal.aborted) {
      const cancelled = new Error("Upstream request cancelled");
      cancelled.name = "AbortError";
      throw cancelled;
    }
    const networkFailure = safeNetworkFailure(error);
    // A connection Plekt closed itself says nothing about the address, and dropping it again would cut newer requests.
    if (networkFailure && !["UND_ERR_DESTROYED", "UND_ERR_CLOSED"].includes(networkFailure.code)) invalidateOutboundResolution(safeUrl.hostname);
    const safeError = new Error(networkFailure
      ? `Upstream request failed (${networkFailure.label})`
      : "Upstream request failed");
    safeError.code = "UPSTREAM_REQUEST_FAILED";
    if (networkFailure) {
      safeError.failureCode = networkFailure.code;
      safeError.failureReason = networkFailure.label;
    }
    throw safeError;
  } finally {
    if (!responseBodyOwnsTimeout) cleanup();
    // The governor limits request starts, not unread responses; callers often
    // discard error bodies, so holding slots here could block a whole host.
    releaseSlot();
  }
}

const UPLOAD_RESPONSE_TEXT_LIMIT = 64 * 1024;

// Streams a local file as a request body with node:http(s). Node's fetch keeps
// every chunk of a streamed body alive until the request ends, which for a
// multi-hundred-MB backup costs as much memory as reading it whole. Same policy
// as fetchWithTimeout (demo mode, URL safety, per-host slot), but no redirects
// are followed, and the timeout restarts whenever a chunk is sent or received,
// so a large file can take as long as it needs while a stalled one still fails.
// Resolves to { ok, status, text } with the response text capped at 64 KB.
export async function uploadFileWithTimeout(url, { method = "PUT", headers = {}, filePath, start = undefined, end = undefined, lane = "sync" } = {}, timeoutMs = undefined) {
  if (isDemoMode()) {
    const error = outboundPolicyError("Outbound requests are disabled in demo mode", OUTBOUND_POLICY_CODES.DEMO_DISABLED);
    error.status = 503;
    error.expose = true;
    throw error;
  }
  const resolvedTimeoutMs = boundedFetchTimeoutMs(timeoutMs ?? outboundTimeoutMs());
  const safeUrl = assertSafeOutboundUrl(url, { label: "Outbound URL" });
  const releaseSlot = await acquireOutboundSlot(safeUrl, { lane });
  trackOutbound(safeUrl);
  const timeoutError = createUpstreamTimeoutError(resolvedTimeoutMs);
  const emptyBody = !filePath || (start != null && end != null && end < start);
  const streamOptions = {};
  if (start != null) streamOptions.start = start;
  if (end != null) streamOptions.end = end;
  const file = emptyBody ? null : fs.createReadStream(filePath, streamOptions);
  const transport = safeUrl.protocol === "https:" ? https : http;
  const request = transport.request(safeUrl, { method, headers });
  let timer = null;

  try {
    return await new Promise((resolve, reject) => {
      const fail = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      const restartTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(timeoutError), resolvedTimeoutMs);
      };
      const networkFail = (error) => {
        const networkFailure = safeNetworkFailure(error);
        const safeError = new Error(networkFailure
          ? `Upstream request failed (${networkFailure.label})`
          : "Upstream request failed");
        safeError.code = "UPSTREAM_REQUEST_FAILED";
        if (networkFailure) {
          safeError.failureCode = networkFailure.code;
          safeError.failureReason = networkFailure.label;
        }
        fail(safeError);
      };

      restartTimer();
      file?.on("data", restartTimer);
      file?.on("error", fail);
      request.on("error", networkFail);
      request.on("response", (response) => {
        restartTimer();
        const chunks = [];
        let kept = 0;
        response.on("data", (chunk) => {
          restartTimer();
          if (kept < UPLOAD_RESPONSE_TEXT_LIMIT) {
            chunks.push(chunk);
            kept += chunk.length;
          }
        });
        response.on("error", networkFail);
        response.on("end", () => {
          clearTimeout(timer);
          noteOutboundResponse(safeUrl, response.statusCode, response.headers["retry-after"] || "");
          resolve({
            ok: response.statusCode >= 200 && response.statusCode < 300,
            status: response.statusCode,
            text: Buffer.concat(chunks).toString("utf8").slice(0, UPLOAD_RESPONSE_TEXT_LIMIT),
          });
        });
      });
      if (file) file.pipe(request);
      else request.end();
    });
  } finally {
    clearTimeout(timer);
    file?.destroy();
    // An early answer (an error before the body was sent) or a failure leaves
    // the request unfinished; drop its socket rather than reuse it.
    if (!request.writableFinished) request.destroy();
    releaseSlot();
  }
}

export { configureOutboundGovernor };
