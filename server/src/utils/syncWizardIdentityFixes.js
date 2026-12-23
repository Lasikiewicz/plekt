import { baseTitle, identityLabel } from "./syncWizardUnresolved.js";

// Pure helpers behind four Full Sync wizard cases (plan/active/full-sync-convergence/step6, 10 December 2026):
//  - wrongIdRecords: in a conflicting-ID set, the server copies that carry an ID belonging to another title
//    (Sketch on Emby carries Lilo & Stitch's TVDB 345428). Shown as "Wrong ID on [server]. Fix the match there."
//  - ownTitleWatches: the watched server copies of such a title, judged on the title's own IDs, so a set Plekt
//    holds watched for the other title no longer hides them. Pull in asks "Is this watched?".
//  - wrongMatchActions: a Plex movie matched to other IDs than every other copy of the same title and year.
//    Pull in offers "Fix match": the user picks a Plekt identity; no Plex match write is made.
//  - identityMergePlans: one episode held by Plekt under two identities, only one of which a server matches.
//    Pull in previews moving the other identity's rows onto it (Edit IDs path, updateWatchRecord).
// Nothing here reads or writes the database or a server.

const NAMESPACES = ["imdb", "tmdb", "tvdb"];
const clean = (value) => String(value ?? "").trim().toLowerCase();
const pickIds = (ids = {}) => Object.fromEntries(NAMESPACES.map((name) => [name, clean(ids?.[name])]).filter(([, value]) => value));
const typeOf = (record) => clean(record.media?.media_type || record.media?.type);
const isProvider = (record) => record.source === "provider" && record.kind === "playstate";
const isPlektState = (record) => record.source === "plekt" && (record.kind === "playstate" || record.kind === "history");
/** State of the newest Plekt playstate row among `records` of one item, or null. A tie counts as unwatched. */
export function newestPlaystate(records = []) {
  const rows = records.filter((record) => record.source === "plekt" && record.kind === "playstate" && ["watched", "unwatched"].includes(record.state));
  if (!rows.length) return null;
  const newest = Math.max(...rows.map((record) => Number(record.updatedAt) || 0));
  return rows.some((record) => (Number(record.updatedAt) || 0) === newest && record.state === "unwatched") ? "unwatched" : "watched";
}
const yearOf = (record) => Number.parseInt(String(record.releaseDate || record.media?.year || "").slice(0, 4), 10) || null;

/** A record's own IMDb/TMDB/TVDB, lower case (Plekt rows keep them as *_id columns). */
export function recordIds(record) {
  const media = record?.media || {};
  return record?.source === "plekt" ? pickIds({ imdb: media.imdb_id, tmdb: media.tmdb_id, tvdb: media.tvdb_id }) : pickIds(media.ids);
}

function displayTitle(record) {
  const media = record.media || {};
  return baseTitle(record.source === "plekt" && typeOf(record) === "episode" ? (media.show_title || media.title) : media.title);
}
const titleKey = (record) => displayTitle(record).toLowerCase();
/** Show title, season and episode of an episode record (Plekt or server), lower case. */
export const coordKey = (record) => [titleKey(record), typeOf(record) === "episode" ? Number(record.media?.season) : "", typeOf(record) === "episode" ? Number(record.media?.episode) : ""].join("|");

/**
 * In one conflicting-ID set: the server copies whose title is not the one an ID mostly belongs to. An ID carried
 * by two titles belongs to the title with more records in the set; a tie names nobody. Returns
 * [{ record, connectionId, title, namespace, value, ownerTitle }].
 */
export function wrongIdRecords(records = []) {
  const relevant = records.filter((record) => isProvider(record) || isPlektState(record));
  const titleCounts = new Map();
  const names = new Map();
  for (const record of relevant) {
    const key = titleKey(record);
    if (!key) continue;
    titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
    if (!names.has(key)) names.set(key, displayTitle(record));
  }
  if (titleCounts.size < 2) return [];
  const carriers = new Map();
  for (const record of relevant) {
    for (const [namespace, value] of Object.entries(recordIds(record))) {
      const token = `${namespace}:${value}`;
      (carriers.get(token) || carriers.set(token, new Set()).get(token)).add(titleKey(record));
    }
  }
  const found = [];
  for (const [token, titles] of carriers) {
    if (titles.size < 2) continue;
    const ranked = [...titles].sort((a, b) => titleCounts.get(b) - titleCounts.get(a));
    if (titleCounts.get(ranked[0]) === titleCounts.get(ranked[1])) continue;
    const owner = ranked[0];
    const [namespace, value] = [token.slice(0, token.indexOf(":")), token.slice(token.indexOf(":") + 1)];
    for (const record of relevant) {
      if (!isProvider(record) || titleKey(record) === owner || recordIds(record)[namespace] !== value) continue;
      found.push({ record, connectionId: record.connectionId, provider: record.provider || "", title: displayTitle(record), namespace, value, ownerTitle: names.get(owner) });
    }
  }
  return found;
}

/** Connection ids holding a wrong ID, per title key, for one set (used to keep those titles out of "Couldn't match"). */
export function wrongIdServersByTitle(records = []) {
  const byTitle = new Map();
  for (const entry of wrongIdRecords(records)) {
    const key = entry.title.toLowerCase();
    const servers = byTitle.get(key) || byTitle.set(key, new Set()).get(key);
    servers.add(entry.connectionId);
  }
  return byTitle;
}

// The one IMDb+TMDB identity a set of records agrees on (IDs unioned when they never disagree), or null.
function agreedIdentity(records) {
  const identities = [];
  for (const record of records) {
    const ids = recordIds(record);
    const own = { ...(ids.imdb ? { imdb: ids.imdb } : {}), ...(ids.tmdb ? { tmdb: ids.tmdb } : {}) };
    if (!own.imdb && !own.tmdb) continue;
    const known = identities.find((entry) => ["imdb", "tmdb"].every((name) => !entry.ids[name] || !own[name] || entry.ids[name] === own[name]));
    if (known) { known.support += 1; for (const name of ["imdb", "tmdb"]) known.ids[name] ||= own[name]; } else identities.push({ ids: { ...own }, support: 1 });
  }
  return identities.length === 1 && identities[0].ids.imdb && identities[0].ids.tmdb ? identities[0] : null;
}

const conflicts = (a, b) => ["imdb", "tmdb"].some((name) => a[name] && b[name] && a[name] !== b[name]);
/**
 * The Plekt rows of a set that are the same title as one server copy: the same IMDb or TMDB ID with neither disagreeing,
 * and for an episode the same numbers. A shared TVDB ID alone proves nothing here, and a title never does.
 */
export function ownPlektRecords(record, records = []) {
  const ids = recordIds(record);
  const position = (entry) => (typeOf(entry) === "movie" ? "movie" : `${Number(entry.media?.season)}:${Number(entry.media?.episode)}`);
  return records.filter((entry) => isPlektState(entry) && position(entry) === position(record)
    && ["imdb", "tmdb"].some((name) => ids[name] && recordIds(entry)[name] === ids[name]) && !conflicts(recordIds(entry), ids));
}
/**
 * Shared key of one title's match fix and its "Is this watched?" review: the title plus the agreed identity (IMDb,
 * else TMDB, else TVDB). Both sides build it the same way, so the render can put the two in one card.
 */
export const titleLink = (title, ids = {}) => clean(`${clean(title)}|${ids.imdb || ids.tmdb || ids.tvdb || ""}`);

// Media servers whose movies can be matched to a wrong identity (Plex, Emby, Jellyfin). Silo has no identity to fix.
const WRONG_MATCH_PROVIDERS = new Set(["plex", "emby", "jellyfin"]);

/**
 * Movies on a media server matched to other IDs than every other copy of the same title and year (at least two copies, on other
 * servers or in Plekt, agreeing on one IMDb+TMDB identity). One "match_server" action per server item with
 * `fix: "wrong_ids"`; the user picks the right film from Plekt's own sources, and nothing is written to the server
 * (Push out gives the approved IDs to it).
 */
export function wrongMatchActions(records = [], { kind = "match_server" } = {}) {
  const movies = records.filter((record) => (isProvider(record) || isPlektState(record)) && typeOf(record) === "movie" && titleKey(record));
  const actions = [];
  for (const record of movies) {
    if (!isProvider(record) || !WRONG_MATCH_PROVIDERS.has(record.provider)) continue;
    const own = recordIds(record);
    const year = yearOf(record);
    if (!year) continue; // same title and year only: a remake is never treated as a wrong match
    const others = movies.filter((other) => other !== record && titleKey(other) === titleKey(record) && !(isProvider(other) && other.connectionId === record.connectionId)
      && (!yearOf(other) || yearOf(other) === year));
    const agreed = agreedIdentity(others);
    if (!agreed || agreed.support < 2 || !conflicts(own, agreed.ids)) continue;
    const media = record.media || {};
    actions.push({ key: `match:${record.connectionId}:${record.itemId}`, connectionId: record.connectionId, kind, payload: {
      connectionId: record.connectionId, provider: record.provider, itemId: String(record.itemId), year, plektIds: { ...agreed.ids }, fix: "wrong_ids", serverIds: own, link: titleLink(media.title, agreed.ids),
      media: { type: "movie", title: String(media.title || "").trim(), ids: { ...agreed.ids }, isValid: true },
      wizard: { provider: record.provider, libraryIds: (record.libraryIds || []).map(String), itemIds: [String(record.itemId)], watchedItemIds: record.state === "watched" ? [String(record.itemId)] : [], copies: (record.copies || []).map(String) },
      observedWatchedAt: Number(record.lastPlayedAt) > 0 ? new Date(Number(record.lastPlayedAt)).toISOString() : null,
    } });
  }
  return actions;
}

/**
 * The plain lines a wrong-match action shows: what Plex holds and what the other copies agree on. The user fixes it by
 * searching Plekt's own sources in Fix match; Plex receives the IDs through Push out, never through a Plex match write.
 */
export function wrongMatchExplain(payload) {
  // Plex and the other copies share a title and year; the IDs say which film each one is.
  const name = payload.media?.title ? `"${payload.media.title}${payload.year ? ` (${payload.year})` : ""}"` : "this title";
  return [
    `Plex's copy is ${name}, with ${identityLabel(payload.serverIds) || "other IDs"}. The other copies are ${name}, with ${identityLabel(payload.plektIds)}. They disagree on which film it is.`,
    "Use Fix match to search Plekt's sources and pick the right film, or send it to Manual Review. Nothing is written to Plex here; Plex gets the IDs in Push out.",
  ];
}

/**
 * The watched server copies of a title that holds a wrong ID in a conflicting set, judged on the title's own IDs.
 * `allRecords` is every record of the run (Plekt and servers). Returns [{ side record, ids, evidence }] for copies
 * Plekt has no watch for. `ids` drops the wrong ID, so an approval never writes it into Plekt.
 */
export function ownTitleWatches(setRecords = [], allRecords = [], { wrongMatches = [] } = {}) {
  const wrong = wrongIdRecords(setRecords);
  if (!wrong.length) return [];
  const wrongTitles = new Map();
  for (const entry of wrong) {
    const key = entry.title.toLowerCase();
    (wrongTitles.get(key) || wrongTitles.set(key, []).get(key)).push(entry);
  }
  const results = [];
  for (const [key, entries] of wrongTitles) {
    const bad = new Set(entries.map((entry) => `${entry.namespace}:${entry.value}`));
    const sides = setRecords.filter((record) => isProvider(record) && titleKey(record) === key && record.state === "watched" && typeOf(record) === "movie");
    if (!sides.length) continue;
    const ownIds = (record) => Object.fromEntries(Object.entries(recordIds(record)).filter(([name, value]) => !bad.has(`${name}:${value}`)));
    const titleIds = agreedIdentity(setRecords.filter((record) => isProvider(record) && titleKey(record) === key).map((record) => ({ ...record, media: { ...record.media, ids: ownIds(record) } })));
    if (!titleIds) continue;
    const sameTitle = allRecords.filter((record) => titleKey(record) === key && typeOf(record) === "movie");
    const plekt = sameTitle.filter((record) => isPlektState(record) && !conflicts(recordIds(record), titleIds.ids));
    const plektState = newestPlaystate(plekt) === "unwatched" ? "unwatched" : plekt.some((record) => record.state === "watched") ? "watched" : "none";
    if (plektState === "watched") continue;
    const year = yearOf(sides[0]);
    const servers = sameTitle.filter((record) => isProvider(record) && (!year || !yearOf(record) || yearOf(record) === year))
      .map((record) => ({ connectionId: record.connectionId, provider: record.provider || "", itemId: String(record.itemId), state: record.state, ids: identityLabel(recordIds(record)) }))
      .sort((a, b) => `${a.connectionId}|${a.itemId}`.localeCompare(`${b.connectionId}|${b.itemId}`));
    const problems = [
      ...entries.map((entry) => ({ kind: "wrong_id", connectionId: entry.connectionId, namespace: entry.namespace, value: entry.value, ownerTitle: entry.ownerTitle })),
      ...wrongMatches.filter((action) => action.payload.fix === "wrong_ids" && clean(action.payload.media.title) === key && action.payload.plektIds.imdb === titleIds.ids.imdb)
        .map((action) => ({ kind: "wrong_match", connectionId: action.connectionId, serverIds: identityLabel(action.payload.serverIds), expected: identityLabel(action.payload.plektIds) })),
    ];
    for (const side of sides) {
      results.push({ side, ids: { ...titleIds.ids }, evidence: { question: "Is this watched?", plekt: plektState, title: displayTitle(side), ids: identityLabel(titleIds.ids), link: titleLink(key, titleIds.ids), servers, problems } });
    }
  }
  return results;
}

/**
 * One episode held by Plekt under two or more identities (media keys), where servers match exactly one of them
 * by an ID the others do not share. Each unmatched identity with watch history becomes one "merge_identity" plan:
 * its history rows move onto the matched identity's IDs. Identities with resume positions, or with no history row,
 * are left alone (no Edit IDs path moves them).
 */
export function identityMergePlans(records = [], { kind = "merge_identity", coords = null } = {}) {
  const byCoord = new Map();
  for (const record of records) {
    if (record.source !== "plekt" || typeOf(record) !== "episode") continue;
    const key = coordKey(record);
    if (coords && !coords.has(key)) continue;
    (byCoord.get(key) || byCoord.set(key, []).get(key)).push(record);
  }
  const providerByCoord = new Map();
  for (const record of records) {
    if (!isProvider(record) || typeOf(record) !== "episode") continue;
    const key = coordKey(record);
    (providerByCoord.get(key) || providerByCoord.set(key, []).get(key)).push(record);
  }
  const plans = [];
  for (const [key, plekt] of byCoord) {
    const identities = new Map();
    for (const record of plekt) {
      const mediaKey = String(record.media?.media_key || "");
      if (!mediaKey) continue;
      const entry = identities.get(mediaKey) || identities.set(mediaKey, { mediaKey, ids: {}, history: [], playstate: [], progress: [], title: displayTitle(record), season: Number(record.media.season), episode: Number(record.media.episode) }).get(mediaKey);
      for (const [name, value] of Object.entries(recordIds(record))) entry.ids[name] ||= value;
      if (record.kind === "history") entry.history.push(String(record.media.id));
      else if (record.kind === "playstate") entry.playstate.push(mediaKey);
      else if (record.kind === "progress") entry.progress.push(mediaKey);
    }
    if (identities.size < 2) continue;
    const list = [...identities.values()];
    // Only the IMDb and TVDB values one identity holds alone tell them apart (they share the show's TMDB).
    const ownTokens = (identity) => ["imdb", "tvdb"].map((name) => identity.ids[name] && `${name}:${identity.ids[name]}`).filter(Boolean)
      .filter((token) => list.filter((other) => other !== identity && ["imdb", "tvdb"].some((name) => `${name}:${other.ids[name]}` === token)).length === 0);
    const servers = providerByCoord.get(key) || [];
    const serverTokens = (record) => new Set([record.media?.ids, record.media?.episodeIds].flatMap((ids) => Object.entries(pickIds(ids)).map(([name, value]) => `${name}:${value}`)));
    const matched = list.map((identity) => ({ identity, servers: servers.filter((record) => ownTokens(identity).some((token) => serverTokens(record).has(token))) }));
    const keep = matched.filter((entry) => entry.servers.length);
    if (keep.length !== 1) continue;
    const target = keep[0];
    for (const { identity, servers: none } of matched) {
      if (identity === target.identity || none.length || !identity.history.length || identity.progress.length) continue;
      const media = { type: "episode", title: `${identity.title} - S${String(identity.season).padStart(2, "0")}E${String(identity.episode).padStart(2, "0")}`, showTitle: identity.title, season: identity.season, episode: identity.episode, ids: { ...identity.ids }, isValid: true };
      const connections = [...new Set(target.servers.map((record) => record.connectionId))].sort();
      plans.push({ key: `merge:${identity.mediaKey}`, connectionId: "plekt", kind, payload: {
        media, drop: { mediaKey: identity.mediaKey, ids: { ...identity.ids } }, keep: { mediaKey: target.identity.mediaKey, ids: { ...target.identity.ids } },
        historyIds: [...new Set(identity.history)].sort(), playstateKeys: [...new Set(identity.playstate)], servers: connections,
        counts: { history: new Set(identity.history).size, playstate: new Set(identity.playstate).size },
      } });
    }
  }
  return plans.sort((a, b) => a.key.localeCompare(b.key));
}

/** The preview lines for one merge plan; server names come from the caller. */
export function mergeExplain(payload, serverName = (id) => id) {
  const history = payload.counts?.history || 0;
  const playstate = payload.counts?.playstate || 0;
  return [
    `Plekt holds this episode under two IDs. ${payload.servers.map(serverName).join(", ")} ${payload.servers.length === 1 ? "matches" : "match"} ${identityLabel(payload.keep.ids)}. No server matches ${identityLabel(payload.drop.ids)}.`,
    `Moves ${history} watch history ${history === 1 ? "row" : "rows"} and ${playstate} watch ${playstate === 1 ? "state" : "states"} from ${identityLabel(payload.drop.ids)} to ${identityLabel(payload.keep.ids)}. Nothing is sent to servers or trackers.`,
  ];
}
