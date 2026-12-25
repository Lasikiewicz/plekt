// Live checks of connection details: is it reachable, is it the right product, and does it
// accept the key. Every failure is a code and a message written here. Text from the other
// server is never passed on, because it can repeat a key or show an internal page.
import fs from "node:fs";
import { assertSafeOutboundUrl, fetchWithTimeout } from "./outbound.js";
import { jellyfinAuthHeaders } from "./jellyfinAuth.js";
import { createTautulliClient, tautulliApiUrl } from "./tautulliClient.js";
import { checkDetails } from "./connectionCheckStore.js";

const CHECK_TIMEOUT_MS = 8000;
export const CHECK_NAMES = Object.freeze({
  plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo", seerr: "Seerr", tautulli: "Tautulli",
  tmdb: "TMDB", omdb: "OMDb", youtube: "YouTube",
});
const METADATA_KEYS = new Set(["tmdb", "omdb", "youtube"]);
const INVALID_ADDRESS_CODES = new Set(["OUTBOUND_INVALID_URL", "OUTBOUND_UNSUPPORTED_SCHEME", "OUTBOUND_CREDENTIALS", "OUTBOUND_METADATA"]);

class CheckFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.checkFailure = true;
  }
}

let inContainer = null;
export function __setInContainerForTest(value) { inContainer = value; }
function runningInContainer() {
  if (inContainer === null) inContainer = fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");
  return inContainer;
}

function isLoopback(baseUrl) {
  try {
    return /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

const localhostAdvice = (baseUrl) => isLoopback(baseUrl) && runningInContainer()
  ? " In Docker, localhost means the Plekt container itself. Use the server's network address or its container name instead."
  : "";

/** A network failure as { code, error }, or null when `error` is not one. */
export function describeNetworkFailure(error, name, baseUrl = "") {
  if (INVALID_ADDRESS_CODES.has(error?.code)) {
    return { code: "invalid_address", error: `That is not an address Plekt can use for ${name}. Enter it in full, such as http://192.168.1.10:8096, without a username or password in it.` };
  }
  if (error?.code === "UPSTREAM_TIMEOUT") {
    return { code: "timed_out", error: `${name} did not answer in time. Check the address, and that the server is running.${localhostAdvice(baseUrl)}` };
  }
  if (error?.code !== "UPSTREAM_REQUEST_FAILED") return null;
  // outbound.js writes this label from its own fixed list, so it is safe to show.
  const label = String(error.message || "").match(/\(([^()]+)\)$/)?.[1];
  return { code: "unreachable", error: `Plekt could not reach ${name} at that address${label ? ` (${label})` : ""}. Check the address, and that the server is running.${localhostAdvice(baseUrl)}` };
}

const refused = (name) => new CheckFailure("refused", `${name} refused the key. Check that it was copied in full and is still active.`);
const wrongProduct = (name) => new CheckFailure("wrong_product", `The server at that address is not ${name}. Check the address and port.`);

async function get(url, headers, lane) {
  return fetchWithTimeout(assertSafeOutboundUrl(url), { headers: { Accept: "application/json", ...headers }, lane }, CHECK_TIMEOUT_MS);
}

function requireAnswer(response, name) {
  if (response.status === 401 || response.status === 403) throw refused(name);
  if (response.status === 429) throw new CheckFailure("rate_limited", `${name} is refusing requests for now because of its rate limit. Try again later.`);
  if (response.status >= 500) throw new CheckFailure("server_error", `${name} answered with an error (HTTP ${response.status}).`);
}

const json = (response) => response.json().catch(() => null);

async function checkPlex({ baseUrl, key }, lane) {
  // Asked without the token, so it is not handed to a server that is not Plex.
  const identity = await get(`${baseUrl}/identity`, {}, lane);
  if (identity.status >= 500) requireAnswer(identity, "Plex");
  if (!(identity.ok && (await json(identity))?.MediaContainer?.machineIdentifier)) throw wrongProduct("Plex");
  const sections = await get(`${baseUrl}/library/sections`, { "X-Plex-Token": key }, lane);
  requireAnswer(sections, "Plex");
  if (!sections.ok) throw wrongProduct("Plex");
  return { detail: "Plex accepted the token" };
}

async function checkEmbyLike(type, { baseUrl, key, userId }, lane) {
  const name = CHECK_NAMES[type];
  const info = await get(`${baseUrl}/System/Info/Public`, {}, lane);
  if (info.status >= 500) requireAnswer(info, name);
  const product = info.ok ? await json(info) : null;
  // Jellyfin names itself here. Emby has the same page without a product name.
  const isJellyfin = /jellyfin/i.test(String(product?.ProductName || ""));
  if (!product?.Id || !product?.Version || isJellyfin !== (type === "jellyfin")) throw wrongProduct(name);
  const headers = type === "jellyfin" ? jellyfinAuthHeaders({ apiKey: key }) : { "X-Emby-Token": key, "X-MediaBrowser-Token": key };
  const user = await get(`${baseUrl}/Users/${encodeURIComponent(userId)}`, headers, lane);
  if (user.status !== 500) requireAnswer(user, name);
  const found = user.ok ? await json(user) : null;
  const plainId = (value) => String(value || "").replaceAll("-", "").toLowerCase();
  if (!found?.Id || plainId(found.Id) !== plainId(userId)) {
    throw new CheckFailure("unknown_user", `${name} did not find that user ID. Copy it from the user's page in ${name}.`);
  }
  return { detail: `${name} accepted the key for ${String(found.Name || "that user")}` };
}

async function checkSeerr({ baseUrl, key }, lane) {
  const status = await get(`${baseUrl}/api/v1/status`, {}, lane);
  if (status.status >= 500) requireAnswer(status, "Seerr");
  if (!(status.ok && typeof (await json(status))?.version === "string")) throw wrongProduct("Seerr");
  const headers = { "X-Api-Key": key };
  const me = await get(`${baseUrl}/api/v1/auth/me`, headers, lane);
  requireAnswer(me, "Seerr");
  const user = me.ok ? await json(me) : null;
  if (!user?.id) throw wrongProduct("Seerr");
  const has4k = async (app, listKey) => {
    const body = await get(`${baseUrl}/api/v1/settings/${app}`, headers, lane).then((res) => (res.ok ? json(res) : null)).catch(() => null);
    const servers = Array.isArray(body) ? body : (body?.[listKey] || body?.servers || []);
    return Array.isArray(servers) && servers.some((server) => Boolean(server?.is4k));
  };
  const [movie4k, tv4k] = await Promise.all([has4k("radarr", "radarrServers"), has4k("sonarr", "sonarrServers")]);
  return { detail: "Seerr accepted the key", applicationTitle: String(user.displayName || user.username || "Seerr"), capabilities: { movie4k, tv4k } };
}

async function checkTautulli({ baseUrl, key }) {
  const url = tautulliApiUrl(baseUrl);
  url.searchParams.set("apikey", key);
  url.searchParams.set("cmd", "get_server_info");
  const response = await get(url, {}, "interactive");
  const envelope = (await json(response))?.response;
  if (!envelope?.result) {
    if (response.status >= 500) requireAnswer(response, "Tautulli");
    throw wrongProduct("Tautulli");
  }
  if (/api ?key/i.test(String(envelope.message || ""))) throw refused("Tautulli");
  requireAnswer(response, "Tautulli");
  if (envelope.result !== "success") throw new CheckFailure("server_error", "Tautulli answered with an error.");
  const users = await createTautulliClient({ baseUrl, apiKey: key }).getUsers();
  return {
    detail: "Tautulli accepted the key",
    serverInfo: { pms_identifier: envelope.data?.pms_identifier || null, version: envelope.data?.version || null },
    users,
  };
}

async function checkMetadataKey(type, { key }, lane) {
  const name = CHECK_NAMES[type];
  const accepted = { detail: `${name} accepted the key` };
  if (type === "tmdb") {
    const response = await get(`https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(key)}`, {}, lane);
    requireAnswer(response, name);
    if (!response.ok) throw refused(name);
    return accepted;
  }
  if (type === "omdb") {
    const response = await get(`https://www.omdbapi.com/?i=tt0111161&apikey=${encodeURIComponent(key)}`, {}, lane);
    const body = await json(response);
    // OMDb answers 401 both for a bad key and for a good key that is out of requests.
    if (/limit/i.test(String(body?.Error || ""))) requireAnswer({ status: 429 }, name);
    requireAnswer(response, name);
    if (!response.ok || body?.Response !== "True") throw refused(name);
    return accepted;
  }
  const response = await get("https://www.googleapis.com/youtube/v3/videos?part=id&id=dQw4w9WgXcQ", { "X-goog-api-key": key }, lane);
  if (response.ok) return accepted;
  const reason = String((await json(response))?.error?.errors?.[0]?.reason || "");
  if (/quota|rateLimit/i.test(reason)) requireAnswer({ status: 429 }, name);
  if (response.status >= 500) requireAnswer(response, name);
  throw new CheckFailure("refused", "YouTube refused the key. Check that it was copied in full and that YouTube Data API v3 is switched on for its project.");
}

/** What is missing from the details before they can be checked, or "". */
export function missingConnectionDetail(type, source = {}) {
  const details = checkDetails(type, source);
  const name = CHECK_NAMES[type];
  if (METADATA_KEYS.has(type)) return details.key ? "" : `Enter the ${name} API key.`;
  if (!details.baseUrl) return `Enter the ${name} server URL.`;
  if (!details.key) return `Enter the ${name} ${type === "plex" ? "token" : "API key"}.`;
  if ((type === "emby" || type === "jellyfin") && !details.userId) return `Enter the ${name} user ID. Plekt needs it to check the key.`;
  return "";
}

/** Runs the live check. Always resolves, to { ok: true, detail, ... } or { ok: false, code, error }. */
export async function runConnectionCheck(type, source = {}, { lane = "interactive" } = {}) {
  const details = checkDetails(type, source);
  const missing = missingConnectionDetail(type, source);
  if (missing) return { ok: false, code: "missing", error: missing };
  try {
    if (!METADATA_KEYS.has(type)) assertSafeOutboundUrl(details.baseUrl);
    const result = type === "plex" ? await checkPlex(details, lane)
      : type === "emby" || type === "jellyfin" ? await checkEmbyLike(type, details, lane)
      : type === "seerr" ? await checkSeerr(details, lane)
      : type === "tautulli" ? await checkTautulli(details)
      : await checkMetadataKey(type, details, lane);
    return { ok: true, ...result };
  } catch (error) {
    if (error?.checkFailure) return { ok: false, code: error.code, error: error.message };
    const network = describeNetworkFailure(error, CHECK_NAMES[type], details.baseUrl);
    return { ok: false, ...(network || { code: "check_failed", error: `Plekt could not check ${CHECK_NAMES[type]}.` }) };
  }
}

/** A failed Silo request as { code, error, status }. A status below 500 keeps its meaning for the page. */
export function describeSiloFailure(error, baseUrl = "") {
  const network = describeNetworkFailure(error, "Silo", baseUrl);
  if (network) return { ...network, status: 0 };
  const status = Number(error?.status) || 0;
  const code = String(error?.code || "check_failed");
  if (code === "SILO_UNAUTHORIZED") return { code, status, error: "Silo rejected the API key (invalid or revoked)." };
  if (code === "SILO_FORBIDDEN") return { code, status, error: "The Silo API key is missing a permission Plekt needs." };
  if (code === "SILO_HTTP_ERROR") {
    return status === 404
      ? { code: "wrong_product", status: 0, error: wrongProduct("Silo").message }
      : { code: "server_error", status: 0, error: `Silo answered with an error (HTTP ${status}).` };
  }
  // Silo's client sets a status or code on every message it writes itself.
  if (status || error?.code) return { code, status, error: error.message };
  return { code: "check_failed", status: 0, error: "Plekt could not check Silo." };
}
