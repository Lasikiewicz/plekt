// Reads one Plex managed profile through Plex's API, with the server owner's sign-in. Read-only: nothing here writes to
// Plex or to Plekt. Callers run it as the install administrator, whose Plex connection it uses.
import { fetchWithTimeout } from "./outbound.js";
import { ensurePlexServerOwnership, getValidPlexServerToken, getValidPlexToken } from "./plexTokenManager.js";
import { getMediaConnectionById, getOrCreatePlexAuthDevice, getPlexLegacyAuthDevice, listMediaConnections } from "./mediaConnectionRepo.js";
import { getCachedPlexConnectionUris } from "./plexConnectionFailover.js";
import { isPlexAccountAuthKind } from "./plexAccountLayout.js";
import { plexClientHeaders } from "./plexAuth.js";
import { plexRequestHeaders } from "./plexFetch.js";
import { parsePlexGuids } from "./parsers.js";
import { yieldToEventLoop } from "./eventLoop.js";

const HOME_USERS_URL = "https://clients.plex.tv/api/v2/home/users";
const PAGE_SIZE = 500;
const MAX_PASSES = 5;
const PAGE_ATTEMPTS = 3;
const PAGE_TIMEOUT_MS = 30_000;
// Any well-formed token Plex never issued. An address that accepts it answers everybody as the owner.
const INVALID_TOKEN = "plekt-invalid-token-check";

export class ManagedProfileError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "ManagedProfileError";
    this.code = code;
    this.status = status;
  }
}

// Unclear profiles are refused: reading a full account by mistake would move the wrong person's history.
export function isManagedProfile(user = {}) {
  return user?.restricted === true && user.guest === false && user.admin === false
    && !String(user.username ?? "").trim() && !String(user.email ?? "").trim()
    && Number.isSafeInteger(user.id) && user.id > 1;
}

export async function listOwnedPlexServers({ checkOwnership = ensurePlexServerOwnership } = {}) {
  const servers = [];
  for (const connection of listMediaConnections({ provider: "plex" })) {
    if (!isPlexAccountAuthKind(connection.authKind) || !connection.serverId) continue;
    if (await checkOwnership(connection.id) === true) servers.push({ connectionId: connection.id, serverId: connection.serverId, serverName: connection.serverName || "" });
  }
  return servers;
}

export async function ownedPlexConnection(connectionId, { checkOwnership = ensurePlexServerOwnership } = {}) {
  const connection = connectionId ? getMediaConnectionById(connectionId) : null;
  if (!connection || connection.provider !== "plex") throw new ManagedProfileError("NO_PLEX_SERVER", "Choose a connected Plex server.", 404);
  if (!isPlexAccountAuthKind(connection.authKind) || !connection.serverId) {
    throw new ManagedProfileError("PLEX_SIGN_IN_REQUIRED", "This Plex server was added by address and token. Sign in with Plex first.");
  }
  if (await checkOwnership(connection.id) !== true) throw new ManagedProfileError("NOT_SERVER_OWNER", "Only the owner of a Plex server can move a managed user from it.");
  return connection;
}

async function homeUsers(connection, { fetchImpl = fetchWithTimeout, accountToken = getValidPlexToken } = {}) {
  const row = connection.authKind === "plex_legacy" ? getPlexLegacyAuthDevice() : getOrCreatePlexAuthDevice();
  const device = row?.device_identifier ? { deviceIdentifier: row.device_identifier, deviceName: row.device_name } : row;
  const request = async (force) => fetchImpl(HOME_USERS_URL, { headers: plexClientHeaders(device, { token: await accountToken({ connectionId: connection.id, force }) }) });
  let response = await request(false);
  if (response.status === 401) response = await request(true);
  if (!response.ok) throw new ManagedProfileError("PLEX_HOME_UNAVAILABLE", `Plex did not return the Home users (HTTP ${response.status}).`, 502);
  const body = await response.json();
  if (!Array.isArray(body?.users)) throw new ManagedProfileError("PLEX_HOME_UNAVAILABLE", "Plex returned an unexpected list of Home users.", 502);
  return body.users;
}

export const listManagedProfiles = async (connection, deps = {}) => (await homeUsers(connection, deps)).filter(isManagedProfile)
  .map((user) => ({ id: user.id, title: String(user.friendlyName || user.title || "") }));

// The old profile's own token for this server, from the owner's list of shares. Never saved, logged or refreshed.
export async function managedProfileToken(connection, accountId, { fetchImpl = fetchWithTimeout, accountToken = getValidPlexToken } = {}) {
  const row = getPlexLegacyAuthDevice();
  const headers = { ...plexClientHeaders(row, { token: await accountToken({ connectionId: connection.id }) }), Accept: "application/xml" };
  const response = await fetchImpl(`https://plex.tv/api/servers/${encodeURIComponent(connection.serverId)}/shared_servers`, { headers });
  if (!response.ok) throw new ManagedProfileError("SEND_STOPPED", `Plex did not return the old profile's access (HTTP ${response.status}). Continue to try again.`, 502);
  const shares = (await response.text()).match(/<SharedServer\s[^>]*>/g) || [];
  const value = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] || "";
  const own = shares.filter((tag) => value(tag, "userID") === String(accountId));
  return own.length === 1 ? value(own[0], "accessToken") : "";
}

const origin = (url) => { try { return new URL(url).origin; } catch { return ""; } };

function candidateAddresses(connection) {
  const seen = new Set();
  return [connection.baseUrl, ...(getCachedPlexConnectionUris(connection.id)?.candidates || []).map((entry) => entry?.uri)]
    .map((url) => String(url || "").trim().replace(/\/+$/, ""))
    .filter((url) => origin(url) && !seen.has(url) && seen.add(url));
}

async function usableServerToken(connection, serverToken, force = false) {
  const token = String(await serverToken({ connectionId: connection.id, force }) || "");
  // The token lookup falls back to the account JWT, which Plex servers refuse.
  if (!token || token.split(".").length === 3) throw new ManagedProfileError("NO_SERVER_TOKEN", "Plex did not supply a token for this server. Sign in with Plex again.");
  return token;
}

// Chooses one address, then returns a reader fixed to it. A later failure ends the read; it never moves to another address.
export async function openPinnedPlexServer(connection, { fetchImpl = fetchWithTimeout, serverToken = getValidPlexServerToken, addresses = candidateAddresses(connection), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let token = await usableServerToken(connection, serverToken);
  const send = async (base, path, withToken) => {
    const headers = withToken ? plexRequestHeaders({ token: withToken }) : { Accept: "application/json" };
    const response = await fetchImpl(`${base}${path}`, { headers }, PAGE_TIMEOUT_MS);
    if (response.url && origin(response.url) !== origin(base)) throw new ManagedProfileError("ADDRESS_REDIRECTED", "The Plex server's address redirects elsewhere, so it was not used.");
    return response;
  };
  let open = false;
  let base = "";
  for (const candidate of addresses) {
    try {
      const identity = await send(candidate, "/identity");
      if (!identity.ok || String((await identity.json())?.MediaContainer?.machineIdentifier || "") !== String(connection.serverId)) continue;
      const unproven = [await send(candidate, "/library/sections"), await send(candidate, "/library/sections", INVALID_TOKEN)].filter((response) => response.status !== 401);
      if (unproven.length) { open = open || unproven.some((response) => response.ok); continue; }
      if (!(await send(candidate, "/library/sections", token)).ok) continue;
      base = candidate;
      break;
    } catch { /* unreachable or unsafe: try the next address before anything has been read */ }
  }
  if (!base) {
    throw open
      ? new ManagedProfileError("ADDRESS_WITHOUT_SIGN_IN", "This Plex address answers without checking who is asking, so one person's history cannot be read safely. Use an address that requires sign-in, or remove this network from Plex's \"List of IP addresses and networks that are allowed without auth\".")
      : new ManagedProfileError("PLEX_UNREACHABLE", "Plekt could not reach this Plex server at an address that checks sign-in.", 502);
  }
  let refreshed = false;
  const get = async (path) => {
    for (let attempt = 1; ; attempt += 1) {
      let status = 0;
      try {
        const response = await send(base, path, token);
        status = response.status;
        if (response.ok) {
          const container = (await response.json())?.MediaContainer;
          if (container && typeof container === "object") return container;
        }
      } catch (error) {
        if (error instanceof ManagedProfileError) throw error;
      }
      if (status === 401 && !refreshed) { refreshed = true; token = await usableServerToken(connection, serverToken, true); continue; }
      if (attempt >= PAGE_ATTEMPTS || (status >= 400 && status < 500 && status !== 429)) {
        throw new ManagedProfileError("PLEX_READ_FAILED", `Plex stopped answering part way through${status ? ` (HTTP ${status})` : ""}. The last complete read was kept.`, 502);
      }
      await wait(500 * attempt);
    }
  };
  // One request with no retry and no judgement of the answer.
  return { base, get, raw: (path) => send(base, path, token) };
}

// Reads a whole paged list. Each page starts on the last row already read, so a row removed or moved between two pages
// shows up as a mismatch; the list is then read again from the start until one pass finds it unchanged.
export async function readWholeList(get, path, { keyOf, checkRow = () => {}, convert = (row) => row, pageSize = PAGE_SIZE, onProgress = () => {} }) {
  const separator = path.includes("?") ? "&" : "?";
  for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
    const rows = new Map();
    let total = null;
    let lastKey = "";
    let count = 0;
    let steady = true;
    for (;;) {
      const start = Math.max(0, count - 1);
      const page = await get(`${path}${separator}X-Plex-Container-Start=${start}&X-Plex-Container-Size=${pageSize}`);
      const pageTotal = page.totalSize;
      if (!Number.isSafeInteger(pageTotal) || pageTotal < 0) throw new ManagedProfileError("PLEX_READ_INCOMPLETE", "Plex did not say how long the list is, so the read could not be checked.", 502);
      if (total !== null && pageTotal !== total) { steady = false; break; }
      total = pageTotal;
      let items = page.Metadata ?? [];
      if (!Array.isArray(items)) throw new ManagedProfileError("PLEX_READ_INCOMPLETE", "Plex returned an unexpected page.", 502);
      for (const item of items) checkRow(item);
      if (count) {
        if (!items.length || keyOf(items[0]) !== lastKey) { steady = false; break; }
        items = items.slice(1);
      }
      for (const item of items) {
        const key = keyOf(item);
        if (!key) throw new ManagedProfileError("PLEX_READ_INCOMPLETE", "Plex returned a row without its identifier.", 502);
        rows.set(key, convert(item));
        lastKey = key;
      }
      count += items.length;
      onProgress({ rows: count, total, pass });
      await yieldToEventLoop();
      if (count >= total) break;
      if (!items.length) { steady = false; break; }
    }
    if (steady && rows.size === total && count === total) return [...rows.values()];
  }
  throw new ManagedProfileError("PLEX_LIST_CHANGING", "The list kept changing while it was read. Try again when nothing is playing.");
}

const text = (value) => String(value ?? "").trim();
const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

function toPlay(row) {
  const episode = row.type === "episode";
  return {
    historyKey: text(row.historyKey),
    ratingKey: text(row.ratingKey),
    type: text(row.type),
    title: text(row.title),
    showTitle: episode ? text(row.grandparentTitle) : "",
    season: episode ? whole(row.parentIndex) : null,
    episode: episode ? whole(row.index) : null,
    releaseDate: text(row.originallyAvailableAt),
    viewedAt: Number.isSafeInteger(row.viewedAt) && row.viewedAt > 0 ? row.viewedAt * 1000 : null,
  };
}

// Oldest first: a play that lands during the read goes on the end. Every row must name this exact account.
export function readProfileHistory(get, accountId, options = {}) {
  if (!Number.isSafeInteger(accountId) || accountId <= 1) throw new ManagedProfileError("NOT_A_MANAGED_PROFILE", "Choose a managed profile.", 400);
  return readWholeList(get, `/status/sessions/history/all?sort=viewedAt:asc&accountID=${accountId}`, {
    ...options,
    keyOf: (row) => text(row?.historyKey),
    checkRow: (row) => {
      if (row?.accountID !== accountId) throw new ManagedProfileError("WRONG_ACCOUNT_IN_HISTORY", "Plex returned a play that is not confirmed as this profile's, so nothing from this read was kept.", 502);
    },
    convert: toPlay,
  });
}

function externalIds(item) {
  const ids = parsePlexGuids(item);
  return {
    imdb: /^tt\d+$/i.test(ids.imdb || "") ? ids.imdb.toLowerCase() : "",
    tmdb: /^\d+$/.test(ids.tmdb || "") ? ids.tmdb : "",
    tvdb: /^\d+$/.test(ids.tvdb || "") ? ids.tvdb : "",
  };
}

// The server's current titles for the wanted rating keys, listed once with the owner's token.
// Episodes carry their show's IDs, never their own (decision 15).
export async function readLibraryMap(get, plays, options = {}) {
  const wanted = new Set(plays.map((play) => play.ratingKey).filter(Boolean));
  const map = new Map();
  if (!wanted.size) return map;
  const list = (section, type, convert) => readWholeList(get, `/library/sections/${encodeURIComponent(section)}/all?type=${type}&includeGuids=1`, { ...options, keyOf: (row) => text(row?.ratingKey), convert });
  for (const section of (await get("/library/sections")).Directory || []) {
    if (section?.type === "movie") {
      for (const item of await list(section.key, 1, (row) => (wanted.has(text(row.ratingKey)) ? { ...toPlay({ ...row, type: "movie" }), ids: externalIds(row) } : null))) {
        if (item) map.set(item.ratingKey, item);
      }
    } else if (section?.type === "show") {
      const episodes = (await list(section.key, 4, (row) => (wanted.has(text(row.ratingKey)) ? { ...toPlay({ ...row, type: "episode" }), showKey: text(row.grandparentRatingKey) } : null))).filter(Boolean);
      if (!episodes.length) continue;
      const shows = new Map(await list(section.key, 2, (row) => [text(row.ratingKey), externalIds(row)]));
      for (const item of episodes) map.set(item.ratingKey, { ...item, ids: shows.get(item.showKey) || {} });
    }
  }
  return map;
}

const sameText = (a, b) => Boolean(a) && a.normalize("NFKC").toLowerCase() === b.normalize("NFKC").toLowerCase();
const yearOf = (date) => Number(/^(\d{4})-/.exec(date)?.[1]) || 0;
const datesAgree = (a, b) => !yearOf(a) || !yearOf(b) || Math.abs(yearOf(a) - yearOf(b)) <= 1;

// Plex can give a deleted title's rating key to something else, so the key alone proves nothing.
function stillSameTitle(play, item) {
  if (play.type !== item.type || !datesAgree(play.releaseDate, item.releaseDate)) return false;
  if (play.type === "movie") return sameText(play.title, item.title);
  return play.season !== null && play.episode !== null && play.season === item.season && play.episode === item.episode && sameText(play.showTitle, item.showTitle);
}

// `play` is a held row; `item` is what an account sees under its rating key now.
export const isSameServerTitle = (play, item) => stillSameTitle({ type: play.media_type, title: play.title, showTitle: play.show_title || "", season: play.season, episode: play.episode, releaseDate: play.release_date || "" }, toPlay(item));

// Every item the token's own profile is part way through, with whether it had finished it before.
export async function readProfilePositions(get, options = {}) {
  const found = [];
  for (const section of (await get("/library/sections")).Directory || []) {
    const type = { movie: 1, show: 4 }[section?.type];
    if (!type) continue;
    found.push(...(await readWholeList(get, `/library/sections/${encodeURIComponent(section.key)}/all?type=${type}`, { ...options, keyOf: (row) => text(row?.ratingKey),
      convert: (row) => (Number(row.viewOffset) > 0 ? { ...toPlay({ ...row, type: type === 1 ? "movie" : "episode" }), viewOffset: Number(row.viewOffset), viewCount: Number(row.viewCount || 0) } : null) })).filter(Boolean));
  }
  return found;
}

export function identifyPlay(play, library) {
  const item = play.ratingKey ? library.get(play.ratingKey) : null;
  if (!item) return { match: "deleted", ids: {} };
  if (!stillSameTitle(play, item)) return { match: "changed", ids: {} };
  return { match: Object.values(item.ids).some(Boolean) ? "matched" : "no_ids", ids: item.ids };
}
