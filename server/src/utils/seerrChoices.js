// What a request can choose on Seerr besides the title: the Radarr or Sonarr server, its quality profile, root
// folder and tags. Seerr passes on a profile, folder or tag that the server does not have, and Overseerr takes
// all of them from any account, so both who may choose and what is chosen are checked here.
import { callSeerr, seerrTakesSpecials } from "./seerrClient.js";
import { seerrRefusal } from "./seerrAccess.js";

const serviceOf = (mediaType) => (mediaType === "tv" ? "sonarr" : "radarr");
// How Seerr tells anime apart, which has defaults of its own in Sonarr.
const ANIME_KEYWORD_ID = 210024;
// Seerr can tag what it sends with the number and the name of who asked. Those tags name other users.
const namesSomebody = ({ label }) => /^\d+\s*-/.test(label) || label.includes("@");
const isVisibleTag = (access) => (tag) => access.mode !== "shared" || !namesSomebody(tag);

/** The servers of one quality, as { ok, servers } or a failure. */
async function readServers({ seerr, actor }, { mediaType, is4k }) {
  const answer = await callSeerr(seerr, "servers", { actor, service: serviceOf(mediaType) });
  return answer.ok ? { ok: true, servers: answer.body.filter((server) => server.is4k === is4k) } : answer;
}

async function readServer({ seerr, actor }, { mediaType, is4k, serverId }) {
  const answer = await callSeerr(seerr, "server", { actor, service: serviceOf(mediaType), serverId });
  if (!answer.ok) return seerrRefusal(answer.code === "not_found" ? "choice_not_offered" : "choices_unavailable");
  return answer.body.is4k === is4k ? answer : seerrRefusal("choice_not_offered");
}

/** The defaults of `server` that Seerr can use for a title: one set, or both when Seerr does not say whether the show is anime. */
async function possibleDefaults({ seerr, actor }, { mediaType, mediaId }, { defaults, animeDefaults }) {
  if (mediaType !== "tv") return [defaults];
  const title = await callSeerr(seerr, "tv", { actor, mediaId });
  if (!title.ok) return [defaults, animeDefaults];
  return [Array.isArray(title.body.keywords) && title.body.keywords.some((keyword) => keyword?.id === ANIME_KEYWORD_ID) ? animeDefaults : defaults];
}

/** What `read` finds in every set of defaults, or null when they differ. */
function readAlike(sets, read) {
  const [first, ...others] = sets.map(read);
  return others.every((other) => JSON.stringify(other) === JSON.stringify(first)) ? first : null;
}

/** The limit of the account that asks, as { known, limit, remaining, days }. The key owner never has one. */
export async function readQuota({ mode, seerr, actor }, mediaType) {
  if (mode === "own") return { known: true, limit: 0, remaining: 0, days: 0 };
  const answer = await callSeerr(seerr, "quota", { actor, userId: actor });
  return answer.ok ? { known: true, ...answer.body[mediaType] } : { known: false, limit: 0, remaining: 0, days: 0 };
}

/** What the request dialog needs before it opens. Only who may choose gets to see the servers. */
export async function readRequestOptions(access, account, { mediaType, is4k }) {
  const [quota, list, specials] = await Promise.all([
    readQuota(access, mediaType),
    account.choosesServer ? readServers(access, { mediaType, is4k }) : { ok: true, servers: [] },
    mediaType === "tv" ? seerrTakesSpecials(access.seerr) : false,
  ]);
  const servers = list.ok ? list.servers.map(({ id, name, isDefault }) => ({ id, name, isDefault })) : [];
  return {
    quota,
    specials: specials === true,
    canChoose: account.choosesServer && (!list.ok || servers.length > 0),
    servers,
    ...(list.ok ? {} : { serversUnknown: true }),
  };
}

/** What one server offers, and which of it Seerr uses for this title when nothing is chosen. */
export async function readServerChoices(access, { mediaType, mediaId, is4k, serverId }) {
  const answer = await readServer(access, { mediaType, is4k, serverId });
  if (!answer.ok) return answer;
  const { profiles, folders, tags } = answer.body;
  const possible = await possibleDefaults(access, { mediaType, mediaId }, answer.body);
  const profileId = readAlike(possible, (used) => used.profileId);
  const folder = readAlike(possible, (used) => used.folder);
  const shownTags = tags.filter(isVisibleTag(access));
  return {
    ok: true,
    profiles,
    folders,
    tags: shownTags,
    // A default that the server no longer has, or that is not known, is left out, not shown as something else.
    // The tags are null when it is not known which ones Seerr adds.
    defaults: {
      profileId: profiles.some(({ id }) => id === profileId) ? profileId : 0,
      folder: folders.includes(folder) ? folder : "",
      tags: readAlike(possible, (used) => shownTags.map(({ id }) => id).filter((id) => used.tags.includes(id))),
    },
  };
}

const chosen = (value) => value !== undefined && value !== null;

/**
 * Checks what was chosen against what Seerr offers right now: { ok, fields } with the fields for Seerr, or a
 * refusal. The caller has checked that the account may choose. A server alone is a choice too.
 */
export async function checkChoices(access, { mediaType, mediaId, is4k }, choices) {
  const refused = seerrRefusal("choice_not_offered");
  const { serverId, profileId, rootFolder, tags } = choices;
  if (!Number.isInteger(serverId) || serverId < 0) return refused;
  if (chosen(profileId) && !Number.isInteger(profileId)) return refused;
  if (chosen(rootFolder) && typeof rootFolder !== "string") return refused;
  if (chosen(tags) && !(Array.isArray(tags) && tags.every(Number.isInteger))) return refused;

  const list = await readServers(access, { mediaType, is4k });
  if (!list.ok) return seerrRefusal("choices_unavailable");
  if (!list.servers.some((server) => server.id === serverId)) return refused;
  const fields = { serverId };
  if (![profileId, rootFolder, tags].some(chosen)) return { ok: true, fields };

  const server = await readServer(access, { mediaType, is4k, serverId });
  if (!server.ok) return server;
  if (chosen(profileId)) {
    if (!server.body.profiles.some((profile) => profile.id === profileId)) return refused;
    fields.profileId = profileId;
  }
  if (chosen(rootFolder)) {
    if (!server.body.folders.includes(rootFolder)) return refused;
    fields.rootFolder = rootFolder;
  }
  if (chosen(tags)) {
    const isVisible = isVisibleTag(access);
    if (!tags.every((id) => server.body.tags.some((tag) => tag.id === id && isVisible(tag)))) return refused;
    // Default tags that were not shown stay on: nobody took them off. They are not guessed either.
    const hidden = server.body.tags.filter((tag) => !isVisible(tag)).map(({ id }) => id);
    const kept = hidden.length ? readAlike(await possibleDefaults(access, { mediaType, mediaId }, server.body), (used) => hidden.filter((id) => used.tags.includes(id))) : [];
    if (!kept) return seerrRefusal("choices_unavailable");
    fields.tags = [...new Set([...tags, ...kept])];
  }
  return { ok: true, fields };
}
