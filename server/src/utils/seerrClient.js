// The only place that calls Seerr (Overseerr, Jellyseerr or Seerr). Every call names who it acts
// as, and says what a real answer looks like. Anything else is a failure with a code and a
// message written here: Seerr's own text is never passed on, because it can repeat a key or
// show an internal page.
import { assertSafeOutboundUrl, fetchWithTimeout } from "./outbound.js";
import { describeNetworkFailure } from "./networkFailure.js";

const READ_TIMEOUT_MS = 8000;
const WRITE_TIMEOUT_MS = 10000;
// Seerr asks every Radarr and Sonarr server before it answers with its list of requests.
const LIST_TIMEOUT_MS = 30000;
// Seerr asks one Radarr or Sonarr for its profiles, folders and tags, and may give no answer at all when that one is down.
const SERVICE_TIMEOUT_MS = 12000;

/** The connection's own user: an API key without a user header acts as Seerr's main administrator. */
export const KEY_OWNER = "keyOwner";
/** Plekt's own checks, for the few addresses marked `system`. */
export const SYSTEM = "system";

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const positiveInteger = (value) => Number.isInteger(value) && value > 0;
const isTitle = (body, { mediaId }) => isObject(body) && Number(body.id) === Number(mediaId);

function isCreatedRequest(body, { payload }) {
  if (!isObject(body) || !positiveInteger(body.id) || !Number.isInteger(body.status)) return false;
  if (body.type !== undefined && body.type !== payload.mediaType) return false;
  return body.media?.tmdbId === undefined || Number(body.media.tmdbId) === payload.mediaId;
}

const isCreatedIssue = (body, { payload }) => isObject(body) && positiveInteger(body.id) && body.issueType === payload.issueType
  && (body.media?.id === undefined || body.media.id === payload.mediaId);

const USERS_PAGE_SIZE = 100;
const MAX_USER_PAGES = 200;
const isUserPage = (body) => isObject(body) && Number.isInteger(body.pageInfo?.results) && Array.isArray(body.results)
  && body.results.every((user) => positiveInteger(user?.id));

// Seerr's permission bits. An administrator (2) may do everything.
const allows = (permissions, ...bits) => [2, ...bits].some((bit) => (Number(permissions) & bit) !== 0);

// A name can be an email address, which is never shown.
const shownName = (user) => [user.username, user.plexUsername, user.jellyfinUsername]
  .map((name) => String(name || "").trim()).find((name) => name && !name.includes("@")) || `User ${user.id}`;

/** One Seerr account as Plekt uses it: who it is, and what it may do. Never its email address or its display name. */
export function readSeerrAccount(user) {
  return {
    id: user.id,
    name: shownName(user).slice(0, 200),
    createdAt: Date.parse(user.createdAt) || 0,
    userType: Number(user.userType) || 0,
    plexId: String(user.plexId || ""),
    mediaUserId: String(user.jellyfinUserId || "").replace(/-/g, "").toLowerCase(),
    managesRequests: allows(user.permissions, 16),
    choosesServer: allows(user.permissions, 16, 8192),
    movie4k: allows(user.permissions, 1024, 2048),
    tv4k: allows(user.permissions, 1024, 4096),
    reportsIssues: allows(user.permissions, 1048576, 4194304),
  };
}

/** How much of a request limit is left. `limit` 0 means that there is none. For shows it counts seasons. */
const readQuota = ({ limit, used, remaining, days }) => (positiveInteger(limit)
  ? { limit, remaining: Math.max(0, Number.isInteger(remaining) ? remaining : limit - (Number(used) || 0)), days: positiveInteger(days) ? days : 0 }
  : { limit: 0, remaining: 0, days: 0 });

// Radarr and Sonarr servers as Seerr lists them. The first one has the ID 0.
const isServer = (server) => isObject(server) && Number.isInteger(server.id) && typeof server.is4k === "boolean";
const readServer = ({ id, name, is4k, isDefault }) => ({ id, name: String(name || `Server ${id + 1}`).slice(0, 200), is4k, isDefault: isDefault === true });
const tagIds = (tags) => (Array.isArray(tags) ? tags : []).filter(Number.isInteger);

/** What one of them offers. `defaults` and `animeDefaults` are what Seerr uses for a request that does not say. */
function readServerDetails({ server, profiles, rootFolders, tags }) {
  const defaults = { profileId: Number(server.activeProfileId) || 0, folder: String(server.activeDirectory || ""), tags: tagIds(server.activeTags) };
  return {
    ...readServer(server),
    profiles: profiles.filter((profile) => positiveInteger(profile?.id)).map(({ id, name }) => ({ id, name: String(name || id) })),
    folders: rootFolders.map((folder) => folder?.path).filter((path) => path && typeof path === "string"),
    tags: (Array.isArray(tags) ? tags : []).filter((tag) => positiveInteger(tag?.id)).map(({ id, label }) => ({ id, label: String(label || id) })),
    defaults,
    animeDefaults: { profileId: Number(server.activeAnimeProfileId) || defaults.profileId, folder: String(server.activeAnimeDirectory || defaults.folder), tags: tagIds(server.activeAnimeTags) },
  };
}

const isRequest = (body) => isObject(body) && positiveInteger(body.id) && Number.isInteger(body.status);
const isRequestPage = (body) => isObject(body) && Number.isInteger(body.pageInfo?.results) && Array.isArray(body.results) && body.results.every(isRequest);
// Newer versions say which Radarr and Sonarr servers did not answer them.
const silentServices = (body) => ["radarr", "sonarr"].filter((service) => Array.isArray(body.serviceErrors?.[service]) && body.serviceErrors[service].length);
// A request that was sent on can have failed or finished by the time Seerr answers.
const isChangedRequest = (body, { requestId, action }) => isRequest(body) && body.id === requestId
  && (action === "decline" ? ["declined"] : ["approved", "failed", "completed"]).includes(REQUEST_STATES[body.status]);

const ENDPOINTS = {
  // Asked without the key, so it is not handed to a server that is not Seerr.
  status: { path: () => "/status", system: true, sendKey: false, valid: (body) => isObject(body) && typeof body.version === "string" },
  me: { path: () => "/auth/me", system: true, valid: (body) => isObject(body) && positiveInteger(body.id), pick: readSeerrAccount },
  publicSettings: { path: () => "/settings/public", system: true, sendKey: false, valid: (body) => isObject(body) && typeof body.movie4kEnabled === "boolean" && typeof body.series4kEnabled === "boolean" },
  movie: { path: ({ mediaId }) => `/movie/${mediaId}`, valid: isTitle },
  tv: { path: ({ mediaId }) => `/tv/${mediaId}`, valid: isTitle },
  // One page of accounts, and one account. Both answers are cut down to the fields a match needs.
  users: { path: ({ skip = 0 }) => `/user?take=${USERS_PAGE_SIZE}&skip=${skip}&sort=created`, system: true, valid: isUserPage, pick: (body) => ({ total: body.pageInfo.results, accounts: body.results.map(readSeerrAccount) }) },
  user: { path: ({ userId }) => `/user/${userId}`, system: true, valid: (body, { userId }) => isObject(body) && body.id === userId, pick: readSeerrAccount },
  // These two also hold keys and addresses. Only the media server's ID leaves this file.
  plexSettings: { path: () => "/settings/plex", system: true, valid: isObject, pick: (body) => ({ serverId: String(body.machineId || "") }) },
  jellyfinSettings: { path: () => "/settings/jellyfin", system: true, valid: isObject, pick: (body) => ({ serverId: String(body.serverId || "") }) },
  quota: { path: ({ userId }) => `/user/${userId}/quota`, valid: (body) => isObject(body) && isObject(body.movie) && isObject(body.tv), pick: (body) => ({ movie: readQuota(body.movie), tv: readQuota(body.tv) }) },
  // `service` is radarr or sonarr. Seerr answers every account here, so who may choose is for the caller to check.
  servers: { path: ({ service }) => `/service/${service}`, valid: (body) => Array.isArray(body) && body.every(isServer), pick: (body) => body.map(readServer) },
  server: {
    path: ({ service, serverId }) => `/service/${service}/${serverId}`, timeoutMs: SERVICE_TIMEOUT_MS, pick: readServerDetails,
    valid: (body, { serverId }) => isObject(body) && isServer(body.server) && body.server.id === serverId && Array.isArray(body.profiles) && Array.isArray(body.rootFolders),
  },
  createRequest: { method: "POST", path: () => "/request", timeoutMs: WRITE_TIMEOUT_MS, explain: explainRefusedRequest, valid: isCreatedRequest },
  createIssue: { method: "POST", path: () => "/issue", timeoutMs: WRITE_TIMEOUT_MS, explain: (status) => (status === 404 ? "no_record" : ""), valid: isCreatedIssue },
  // Newest first. `requestedBy` 0 asks for everybody's.
  requests: { path: ({ take, skip, filter, requestedBy }) => `/request?take=${take}&skip=${skip}&filter=${filter}${requestedBy ? `&requestedBy=${requestedBy}` : ""}`, timeoutMs: LIST_TIMEOUT_MS, valid: isRequestPage, pick: (body) => ({ total: body.pageInfo.results, requests: body.results.map(readSeerrRequest), silent: silentServices(body) }) },
  request: { path: ({ requestId }) => `/request/${requestId}`, explain: explainUnreadableRequest, valid: (body, { requestId }) => isRequest(body) && body.id === requestId, pick: readSeerrRequest },
  // `action` is approve, decline or retry.
  changeRequest: { method: "POST", path: ({ requestId, action }) => `/request/${requestId}/${action}`, timeoutMs: WRITE_TIMEOUT_MS, explain: explainRefusedChange, valid: isChangedRequest, pick: readSeerrRequest },
  cancelRequest: { method: "DELETE", path: ({ requestId }) => `/request/${requestId}`, timeoutMs: WRITE_TIMEOUT_MS, explain: explainRefusedChange, empty: true },
};

export const SEERR_MESSAGES = Object.freeze({
  not_configured: "Seerr is not configured or disabled.",
  refused: "Seerr refused the key. Check that it was copied in full and is still active.",
  not_found: "Seerr does not know this title.",
  rate_limited: "Seerr is refusing requests for now because of its rate limit. Try again later.",
  server_error: "Seerr answered with an error. Try again later, or check Seerr's own logs.",
  unexpected_answer: "Something other than Seerr answered at that address, such as a sign-in page. Check the Seerr address in Settings.",
  check_failed: "Plekt could not ask Seerr.",
  nothing_to_request: "Seerr has nothing to request here. It already has or is already getting what you chose.",
  already_requested: "This has already been requested on Seerr.",
  quota_reached: "The request limit for this Seerr account has been reached.",
  blocklisted: "This title is blocked on Seerr, so it cannot be requested.",
  nothing_to_retry: "This request is no longer marked as failed on Seerr.",
  list_changed: "Seerr's list of users could not be read in full. Try again.",
  no_permission: "This Seerr account is not allowed to make this request.",
  not_manager: "This Seerr account does not manage requests.",
  not_own_request: "Somebody else made this request, so it cannot be cancelled here.",
  request_changed: "This request has changed on Seerr since the page was loaded.",
  request_gone: "This request has changed: Seerr no longer has it.",
  no_record: "Seerr has no copy of this title to report a problem with.",
  not_reporter: "This Seerr account is not allowed to report issues.",
  specials_off: "Seerr does not take requests for specials, or Plekt could not check whether it does.",
  choice_not_offered: "Seerr does not offer the server, profile, folder or tag that was chosen. Open the request again to see what it offers now.",
  choices_unavailable: "Seerr could not list what Radarr or Sonarr offers, so what you chose under Advanced could not be checked. Try again later, or leave Advanced as it is.",
  list_timed_out: "Seerr did not answer in time. It asks every Radarr and Sonarr server for this list, so one of them may be slow or down.",
});

const failure = (code, status = 0, error = SEERR_MESSAGES[code]) => ({ ok: false, code, status, error });

// Seerr answers 403 for a wrong key, a missing permission, a full quota and a blocked title, and
// tells them apart only by its text. The text is matched here and then dropped.
function explainRefusedRequest(status, body) {
  if (status === 202) return "nothing_to_request";
  if (status === 409) return "already_requested";
  if (status !== 403) return "";
  const text = String(body?.message || body?.error || "");
  if (/quota/i.test(text)) return "quota_reached";
  if (/blocklist|blacklist/i.test(text)) return "blocklisted";
  if (/access this endpoint/i.test(text)) return "refused";
  return "no_permission";
}

// Seerr has only one reason not to show a request: it is somebody else's.
function explainUnreadableRequest(status, body) {
  return status === 403 && explainRefusedRequest(status, body) !== "refused" ? "not_own_request" : "";
}

// 409 is Seerr's answer for a request that is in another state by now, and 401 the one for a cancel that is not allowed any more.
function explainRefusedChange(status) {
  return [401, 409].includes(status) ? "request_changed" : "";
}

function actorHeaders(actor, endpoint) {
  if (actor === KEY_OWNER) return {};
  if (actor === SYSTEM && endpoint.system) return {};
  // Seerr user 1 is the key owner, never somebody a Plekt user is matched to.
  if (positiveInteger(actor) && actor !== 1) return { "X-API-User": String(actor) };
  throw new TypeError("A Seerr call must name who it acts as.");
}

/**
 * Asks Seerr one thing. `actor` is KEY_OWNER, SYSTEM or a Seerr user ID; leaving it out is a
 * programming error and throws. Everything else resolves, to { ok: true, body } or
 * { ok: false, code, status, error }.
 */
export async function callSeerr(seerr, name, { actor, payload, lane = "interactive", ...target } = {}) {
  const endpoint = ENDPOINTS[name];
  if (!endpoint) throw new TypeError(`Unknown Seerr call: ${name}`);
  const headers = { Accept: "application/json", ...actorHeaders(actor, endpoint) };
  const baseUrl = String(seerr?.baseUrl || "").trim().replace(/\/+$/, "");
  const apiKey = String(seerr?.apiKey || "").trim();
  if (!baseUrl || (!apiKey && endpoint.sendKey !== false)) return failure("not_configured");
  if (endpoint.sendKey !== false) headers["X-Api-Key"] = apiKey;
  if (payload) headers["Content-Type"] = "application/json";

  let response;
  let text;
  try {
    const url = assertSafeOutboundUrl(`${baseUrl}/api/v1${endpoint.path(target)}`);
    response = await fetchWithTimeout(url, {
      method: endpoint.method || "GET",
      headers,
      lane,
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    }, endpoint.timeoutMs || READ_TIMEOUT_MS);
    text = await response.text();
  } catch (error) {
    const network = describeNetworkFailure(error, "Seerr", baseUrl);
    return network ? failure(network.code, 0, network.error) : failure("check_failed");
  }

  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const { status } = response;
  // A login page can answer with any status, so only a JSON answer is read as Seerr's own refusal.
  const explained = isObject(body) ? endpoint.explain?.(status, body) : "";
  if (explained) return failure(explained, status);
  if (status === 401 || status === 403) return failure("refused", status);
  if (status === 404) return failure(isObject(body) ? "not_found" : "unexpected_answer", status);
  if (status === 429) return failure("rate_limited", status);
  if (status >= 500) return failure("server_error", status);
  const isExpected = endpoint.empty ? status === 204 && !text : response.ok && endpoint.valid(body, { ...target, payload });
  if (!isExpected) return failure("unexpected_answer", status);
  return { ok: true, status, body: endpoint.pick ? endpoint.pick(body) : body };
}

/**
 * Every Seerr account. A list that changed while it was read, or that Seerr cut short, is a failure:
 * a missing account in it would look like a deleted one.
 */
export async function listSeerrAccounts(seerr) {
  const accounts = new Map();
  let total = null;
  for (let page = 0; page < MAX_USER_PAGES; page += 1) {
    const answer = await callSeerr(seerr, "users", { actor: SYSTEM, skip: page * USERS_PAGE_SIZE });
    if (!answer.ok) return answer;
    if (total !== null && answer.body.total !== total) return failure("list_changed");
    total = answer.body.total;
    for (const account of answer.body.accounts) accounts.set(account.id, account);
    if (accounts.size >= total) return accounts.size === total ? { ok: true, accounts: [...accounts.values()] } : failure("list_changed");
    if (!answer.body.accounts.length) return failure("list_changed");
  }
  return failure("list_changed");
}

/** The media server Seerr signs people in with: { provider, serverId }, both empty when it cannot be told. */
export async function readSeerrMediaServer(seerr) {
  const settings = await callSeerr(seerr, "publicSettings", { actor: SYSTEM });
  if (!settings.ok) return { provider: "", serverId: "" };
  // Overseerr only knows Plex and does not say so.
  const provider = settings.body.mediaServerType === undefined ? "plex" : { 1: "plex", 2: "jellyfin", 3: "emby" }[settings.body.mediaServerType] || "";
  if (!provider) return { provider: "", serverId: "" };
  const answer = await callSeerr(seerr, provider === "plex" ? "plexSettings" : "jellyfinSettings", { actor: SYSTEM });
  return { provider, serverId: answer.ok ? answer.body.serverId : "" };
}

/** Whether Seerr takes 4K requests. Seerr turns 4K off unless a 4K server is also a default one. */
export async function seerr4kSupport(seerr, { lane } = {}) {
  const answer = await callSeerr(seerr, "publicSettings", { actor: SYSTEM, lane });
  return { movie4k: answer.ok && answer.body.movie4kEnabled, tv4k: answer.ok && answer.body.series4kEnabled };
}

/** Whether Seerr takes requests for specials: true, false, or null when it could not be asked. Overseerr has no such setting. */
export async function seerrTakesSpecials(seerr) {
  const answer = await callSeerr(seerr, "publicSettings", { actor: SYSTEM });
  return answer.ok ? answer.body.enableSpecialEpisodes === true : null;
}

/** Who Seerr says asked for a request it has just created. */
export const requesterId = (request) => Number(request?.requestedBy?.id) || 0;

/** Which of `candidates` has asked for this between two moments, the first one listed winning, or 0. For a request that got no usable answer. */
export function requesterBetween(mediaInfo, { is4k = false, seasons = [] }, [since, until], candidates) {
  const found = (Array.isArray(mediaInfo?.requests) ? mediaInfo.requests : [])
    .filter((request) => Boolean(request?.is4k) === is4k && !(Date.parse(request.createdAt) < since) && !(Date.parse(request.createdAt) > until)
      && (!seasons.length || !Array.isArray(request.seasons) || request.seasons.some((entry) => seasons.includes(Number(entry?.seasonNumber)))))
    .map(requesterId);
  return candidates.find((id) => found.includes(id)) || 0;
}

// Seerr's MediaStatus for a title it has in part or in full. Its own pages take a report only then.
const isInLibrary = (status) => [4, 5].includes(Number(status));

/** Whether `mediaInfo` is Seerr's record of exactly this title, and Seerr has something of it to report. */
export const isReportable = (mediaInfo, { mediaType, mediaId }) => positiveInteger(mediaInfo?.id) && mediaInfo.tmdbId === mediaId && mediaInfo.mediaType === mediaType
  && (isInLibrary(mediaInfo.status) || isInLibrary(mediaInfo.status4k));

export const ISSUE_TYPES = Object.freeze({ video: 1, audio: 2, subtitles: 3, other: 4 });
const issuesOf = (mediaInfo) => (Array.isArray(mediaInfo?.issues) ? mediaInfo.issues : []).filter((issue) => positiveInteger(issue?.id));
export const issueIds = (mediaInfo) => issuesOf(mediaInfo).map(({ id }) => id);

/** Who Seerr says reported an issue. */
export const reporterId = (issue) => Number(issue?.createdBy?.id) || 0;

/** Which of `candidates` has reported something of this type before `until` that is not in `known`, or 0. For a report that got no usable answer. */
export function reporterOfNew(mediaInfo, { issueType }, { known, until }, candidates) {
  const found = issuesOf(mediaInfo).filter((issue) => issue.issueType === issueType && !known.includes(issue.id) && !(Date.parse(issue.createdAt) > until)).map(reporterId);
  return candidates.find((id) => found.includes(id)) || 0;
}

/** Seerr user 1 is who an API key acts as, and always manages requests. */
const KEY_OWNER_ACCOUNT = Object.freeze({ id: 1, managesRequests: true });

// Seerr's MediaRequestStatus. Pending, approved and failed requests block a new one.
const REQUEST_STATES = { 1: "pending", 2: "approved", 3: "declined", 4: "failed", 5: "completed" };
// "other" is a request by somebody else that stands in the way of a new one.
const STATE_ORDER = ["approved", "pending", "failed", "other", "declined", "completed"];
const FAILED = 4;

// Seerr's MediaStatus. 2 to 5 (pending, processing, partly available, available) mean Seerr takes no
// new request for a season. 7 is deleted, and a number Plekt does not know says nothing.
const MEDIA_BLOCKED_OR_DELETED = 6;
const holdsSeason = (status) => Number(status) >= 2 && Number(status) <= 5;

function requestState(request, account) {
  const state = REQUEST_STATES[Number(request?.status)] || "";
  if (Number(request?.requestedBy?.id) === account.id) return state;
  return ["pending", "approved", "failed"].includes(state) ? "other" : "";
}

/**
 * What Seerr says about a title as separate facts per quality, seen by `account`. The request state
 * is read only from the requests: the title's own status also covers titles nobody requested.
 * Returns { standard, fourK }, each { state, canRetry, downloading, seasons: Map } where a season
 * has { state, canRetry, downloading, held }. `held` means Seerr has it without a request.
 */
export function readRequestStates(mediaInfo, account = KEY_OWNER_ACCOUNT) {
  const list = (value) => (Array.isArray(value) ? value : []);
  const read = (is4k) => {
    const seasons = new Map();
    const season = (value) => {
      const number = Number(value);
      if (!Number.isInteger(number)) return {};
      if (!seasons.has(number)) seasons.set(number, { state: "", canRetry: false, downloading: false, held: false });
      return seasons.get(number);
    };
    const title = { state: "", canRetry: false };
    const note = (entry, state, canRetry) => {
      if (state && (!entry.state || STATE_ORDER.indexOf(state) < STATE_ORDER.indexOf(entry.state))) entry.state = state;
      if (canRetry) entry.canRetry = true;
    };
    for (const request of list(mediaInfo?.requests)) {
      if (Boolean(request?.is4k) !== is4k) continue;
      const state = requestState(request, account);
      const canRetry = account.managesRequests && Number(request.status) === FAILED;
      const isSpecialsOnly = list(request.seasons).length > 0 && request.seasons.every((entry) => Number(entry?.seasonNumber) === 0);
      if (!isSpecialsOnly) note(title, state, canRetry);
      for (const entry of list(request.seasons)) note(season(entry?.seasonNumber), state, canRetry);
    }
    for (const entry of list(mediaInfo?.seasons)) {
      if (holdsSeason(is4k ? entry?.status4k : entry?.status)) season(entry.seasonNumber).held = true;
    }
    // Processing does not mean downloading. Only an entry in the download list does.
    const downloads = list(is4k ? mediaInfo?.downloadStatus4k : mediaInfo?.downloadStatus);
    for (const entry of downloads) if (entry?.episode?.seasonNumber !== undefined) season(entry.episode.seasonNumber).downloading = true;
    // Specials have a row of their own and say nothing about the show.
    return { ...title, downloading: downloads.some((entry) => entry?.episode?.seasonNumber !== 0), seasons };
  };
  return { standard: read(false), fourK: read(true) };
}

/**
 * Whether Seerr blocks the title. Status 6 is "blocked" on Seerr and Jellyseerr but "deleted" on
 * Overseerr, and only Overseerr's settings have no media server type. The settings are only asked
 * for when a title has that status. `known` is false when they could not be read.
 */
export async function readBlockedState(seerr, mediaInfo) {
  const standard = Number(mediaInfo?.status) === MEDIA_BLOCKED_OR_DELETED;
  const fourK = Number(mediaInfo?.status4k) === MEDIA_BLOCKED_OR_DELETED;
  if (!standard && !fourK) return { known: true, standard, fourK };
  const settings = await callSeerr(seerr, "publicSettings", { actor: SYSTEM });
  const isSeerr = settings.ok && settings.body.mediaServerType !== undefined;
  return { known: settings.ok, standard: standard && isSeerr, fourK: fourK && isSeerr };
}

/** What `readRequestStates` says about one season, in both qualities. Season 0 is the specials. */
export function seasonRequestStates({ standard, fourK }, seasonNumber) {
  const one = standard.seasons.get(seasonNumber) || {};
  const other = fourK.seasons.get(seasonNumber) || {};
  return {
    requestState: one.state || "", requestState4k: other.state || "",
    canRetry: Boolean(one.canRetry), canRetry4k: Boolean(other.canRetry),
    downloading: Boolean(one.downloading), downloading4k: Boolean(other.downloading),
    held: Boolean(one.held), held4k: Boolean(other.held),
  };
}

/** The IDs of a title's failed requests in one quality, for one season (0 is the specials) or, with `season` null, for all of it. */
export function failedRequestIds(mediaInfo, { is4k = false, season = null } = {}) {
  return (Array.isArray(mediaInfo?.requests) ? mediaInfo.requests : [])
    .filter((request) => Number(request?.status) === FAILED && Boolean(request.is4k) === is4k && positiveInteger(request.id)
      && (season === null || (Array.isArray(request.seasons) && request.seasons.some((entry) => Number(entry?.seasonNumber) === season))))
    .map((request) => request.id);
}

/** The state of a request Seerr has just created. It can already have failed, when its download server refused it. */
export const createdRequestState = (request) => ({ 2: "approved", 4: "failed" }[request?.status] || "pending");

/** One request as the Requests page uses it. `changedBy` is who Seerr says approved, declined or retried it last, or 0, and `changedAt` when it last changed. */
function readSeerrRequest(request) {
  const seasons = acceptedSeasons(request) || [];
  const downloads = request.is4k ? request.media?.downloadStatus4k : request.media?.downloadStatus;
  return {
    id: request.id,
    state: REQUEST_STATES[request.status] || "",
    mediaType: request.type === "tv" ? "tv" : "movie",
    tmdbId: Number(request.media?.tmdbId) || 0,
    is4k: Boolean(request.is4k),
    seasons,
    // Seerr lists the downloads of the whole title. Only those of a season in this request count.
    downloading: (Array.isArray(downloads) ? downloads : []).some((entry) => !seasons.length || entry?.episode?.seasonNumber === undefined || seasons.includes(entry.episode.seasonNumber)),
    requestedAt: Date.parse(request.createdAt) || 0,
    requester: isObject(request.requestedBy) ? { id: requesterId(request), name: shownName(request.requestedBy).slice(0, 200) } : { id: 0, name: "" },
    changedBy: Number(request.modifiedBy?.id) || 0,
    changedAt: Date.parse(request.updatedAt) || 0,
  };
}

/** The season numbers in a created request, or null when the answer does not list them. */
export function acceptedSeasons(request) {
  if (!Array.isArray(request?.seasons)) return null;
  return request.seasons.map((season) => Number(season?.seasonNumber)).filter(Number.isInteger).sort((a, b) => a - b);
}
