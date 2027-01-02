// Plekt's side of "is this the same title?": the one watched-state lookup for the
// preview, the check before sending, initial sync and import, and the resolver
// with Plekt's own proof that two shows differ. Rules: titleResolver.js.

import { db, getDataVersion } from "../db.js";
import { findWatchedByAnyMediaKey, getPlaystateForMediaSync, showTitleFrom } from "./dataRepo.js";
import { episodeRecordsNameDifferentShows, mediaIdsForShowMatch } from "./historySeriesIdentity.js";
import { historyRowsForStoredKey } from "./historyTargetedReads.js";
import { sameTitleIgnoringYear, titleIdentityKey, titleSharesStoredKey } from "./titleMatch.js";
import { compareIds, ID_KINDS, idsClash, idsOf, resolveTitles, showNameOf } from "./titleResolver.js";

const typeOf = (item) => (String(item?.type || item?.media_type || "") === "episode" ? "episode" : "movie");
const nameOf = (title, type) => (type === "episode" ? showTitleFrom(title) : String(title || ""));
const isWatchedRow = (row) => (row.sync_action || "watched") === "watched";

// Are two id sets proven to be two shows of one name? Plekt's rows can hold an episode's own ids, so differing ids alone are not proof.
export const plektShowsDiffer = (name, left, right) => episodeRecordsNameDifferentShows(name, mediaIdsForShowMatch({ ids: left }), mediaIdsForShowMatch({ ids: right }));

export function resolveWithPlekt(input, options = {}) {
  const proven = new Map();
  const showsDiffer = (name, left, right) => {
    const key = JSON.stringify([name, ...[left, right].map((ids) => JSON.stringify(ids)).sort()]);
    if (!proven.has(key)) proven.set(key, plektShowsDiffer(name, left, right));
    return proven.get(key);
  };
  return resolveTitles(input, { showsDiffer, ...options });
}

// Plekt's history rows plus the titles it knows only from a saved state. An
// import or an initial sync resolves against both, so a film known only as
// unwatched still counts as one of two of its name. The added entries are marked
// "playstate": they say who a title is, never that it was watched.
export function withSavedStateTitles(historyRows = []) {
  const keyOf = (row) => itemKeyFor(row.media_key, { title: row.title, type: row.media_type });
  const known = new Set(historyRows.map(keyOf));
  const states = db.prepare("SELECT media_key, title, media_type, season, episode, imdb_id, tmdb_id, tvdb_id FROM playstate WHERE media_type IN ('movie', 'episode') AND title <> ''").all();
  return [...historyRows, ...states.filter((row) => !known.has(keyOf(row))).map((row) => ({ ...row, sync_action: "playstate" }))];
}

// Titles without provider ids can share one stored key ("movie:none:none:title:-"
// from an older release). A plan that paired server items and history by that
// key alone would write one title's state to another, so the title is added.
// Plans and results still carry the stored key itself.
export function itemKeyFor(storedKey, { title = "", type = "" } = {}) {
  const key = String(storedKey || "");
  if (!key.includes(":title:")) return key;
  const name = nameOf(title, type);
  return titleSharesStoredKey(name) ? `${key}|${titleIdentityKey(name)}` : key;
}

// Is a saved state, or a history row, this title's? Ids decide; without an id in
// common the names must be one title, whatever key it was found under.
export function isStateOf(state, media = {}, storedKey = "", { sharedIdOnly = false, policy = "sync" } = {}) {
  if (!state) return false;
  const type = typeOf(media);
  const [left, right] = [idsOf(state), idsOf(media)];
  const verdict = compareIds(left, right);
  if (type === "movie" && (verdict === "different" || (policy !== "sync" && idsClash(left, right, { type, policy })))) return false;
  // Another title has this name: a state found by name alone could be the other one's.
  if (sharedIdOnly && verdict !== "same" && state.media_key !== storedKey) return false;
  if (verdict === "same") return true;
  if (!state.title) return itemKeyFor(storedKey, media) === String(storedKey || "");
  return sameTitleIgnoringYear(nameOf(state.title, type), nameOf(media.title, type));
}

// The newest state saved for this very title.
export function savedItemStateSync(media = {}, storedKey = "", options = {}) {
  return getPlaystateForMediaSync(media, { accepts: (state) => isStateOf(state, media, storedKey, options) });
}

const momentOf = (row) => new Date(row.watched_at ?? row.watchedAt).getTime() || 0;
const saysUnwatched = (row) => ["unwatched", "unplayed"].includes(String(row.sync_action ?? row.syncAction ?? "").toLowerCase());

// Newest first, in the same order however the rows were read.
export const byNewest = (a, b) => momentOf(b) - momentOf(a) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);

// Rows of one moment that say opposite things: neither is the newer one.
export const newestDisagree = (sorted) => sorted.some((row) => momentOf(row) === momentOf(sorted[0]) && saysUnwatched(row) !== saysUnwatched(sorted[0]));

export const TIED_REASON = "Plekt's history says both watched and unwatched for the same moment, so nothing was changed. Mark it watched or unwatched again, then run the sync again.";

// The rows of one stored key, by the title each is for, newest first. Titles
// without ids can share a key, so it is indexed once for each data version and
// not scanned again for every title under it.
let readRows = { version: null, keys: new Map() };
function rowsForItem(storedKey, itemKey) {
  const version = getDataVersion({ fresh: true });
  if (readRows.version !== version) readRows = { version, keys: new Map() };
  let titles = readRows.keys.get(storedKey);
  if (!titles) {
    titles = new Map();
    for (const row of historyRowsForStoredKey(storedKey).sort(byNewest)) {
      const key = itemKeyFor(storedKey, { title: row.title, type: row.media_type });
      if (!titles.has(key)) titles.set(key, []);
      titles.get(key).push(row);
    }
    readRows.keys.set(storedKey, titles);
  }
  return titles.get(itemKey) || [];
}

// Plekt's state for one planned item: the saved state, else its newest history row.
export function plannedItemStateSync(media = {}, storedKey = "", options = {}) {
  const own = savedItemStateSync(media, storedKey, options);
  if (own) return own;
  const itemKey = itemKeyFor(storedKey, media);
  const matching = rowsForItem(String(storedKey || ""), itemKey).filter((row) => isStateOf(row, media, storedKey, options));
  const [newest] = matching;
  if (!newest) return null;
  const state = newestDisagree(matching) ? "unclear" : saysUnwatched(newest) ? "unwatched" : "watched";
  return { title: newest.title, state, watched_at: newest.watched_at || "", updated_at: Date.parse(newest.watched_at) || 0 };
}

// A watched history row found under any key of this media, if it really is this title.
async function watchedRowFor(media, options) {
  const row = await findWatchedByAnyMediaKey(media).catch(() => null);
  return row && isStateOf(row, media, row.media_key, options) ? row : null;
}

// The executor's re-check before each write.
export async function plannedWatchState(media = {}, storedKey = "") {
  const options = { sharedIdOnly: media.sharedIdOnly === true };
  const state = plannedItemStateSync(media, storedKey, options)?.state;
  if (state) return state;
  return !options.sharedIdOnly && await watchedRowFor(media, options) ? "watched" : null;
}

// The watched row an import would duplicate. With a namesake only the rows the
// resolver put under this very title count.
export async function existingWatch(media, title, { policy = "sync", sharedIdOnly = false, find = null } = {}) {
  if (!sharedIdOnly) {
    const row = find ? await find(media).catch(() => null) : await watchedRowFor(media, { policy });
    if (row) return row;
  }
  return title?.plekt.find((row) => row.media_type && isWatchedRow(row)) || null;
}

// --- The check before sending (decision 96) ----------------------------------

// A server item, cut down to what identity is decided from.
const packed = (item) => [typeOf(item), String(item.title || ""), item.season ?? null, item.episode ?? null,
  ...ID_KINDS.map((kind) => idsOf(item)[kind] || null), String(item.targetKey || item.connectionId || item.source || ""),
  String(item.nativeSeriesId || item.seriesItemId || "")];
const unpacked = ([type, title, season, episode, imdb, tmdb, tvdb, targetKey, seriesItemId]) => ({ type, title, season, episode, imdb, tmdb, tvdb, targetKey, seriesItemId });
const unique = (tuples) => [...new Map(tuples.map((tuple) => [JSON.stringify(tuple), tuple])).values()];

// The records that can bear on one another: linked by a name or an id. Each such
// set is one `component`, found once however many actions ask about it.
export function identityIndex(servers = [], rows = []) {
  const parents = new Map();
  const names = new Map();
  const root = (link) => {
    if (!parents.has(link)) parents.set(link, link);
    while (parents.get(link) !== link) {
      parents.set(link, parents.get(parents.get(link)));
      link = parents.get(link);
    }
    return link;
  };
  const linksOf = (record) => {
    const type = typeOf(record);
    const name = type === "episode" ? showNameOf(record.title) : String(record.title || "");
    let key = names.get(name);
    if (key === undefined) names.set(name, key = titleIdentityKey(name));
    const ids = idsOf(record);
    return [key && `${type}:name:${key}`, ...ID_KINDS.map((kind) => ids[kind] && `${type}:${kind}:${ids[kind]}`)].filter(Boolean);
  };
  const link = (record) => {
    const [first, ...rest] = linksOf(record).map(root);
    for (const other of rest) parents.set(root(other), root(first));
    return first;
  };
  const records = [...servers.map((record) => [record, true, link(record)]), ...rows.map((record) => [record, false, link(record)])];
  const components = new Map();
  for (const [record, server, first] of records) {
    if (!first) continue;
    const key = root(first);
    if (!components.has(key)) components.set(key, { servers: [], plekt: [] });
    components.get(key)[server ? "servers" : "plekt"].push(record);
  }
  // The set a media belongs to; one that links two sets gets both.
  return (media) => {
    const keys = [...new Set(linksOf(media).map(root))].sort();
    const found = keys.map((key) => components.get(key)).filter(Boolean);
    return {
      key: keys.join("|"),
      servers: found.flatMap((component) => component.servers),
      plekt: found.flatMap((component) => component.plekt),
    };
  };
}

// What decides where a write may go: the title's ids, its namesakes and whether
// an unclear entry could be it.
function tokenOf(resolution, media) {
  const { title, unclear } = resolution.of(media);
  if (unclear || !title) return "unclear";
  const ids = new Set();
  for (const item of [...title.servers, ...title.plekt]) for (const [kind, value] of Object.entries(idsOf(item))) ids.add(`${kind}:${value}`);
  return JSON.stringify([[...ids].sort(), title.namesake, resolution.blockers(title).length > 0]);
}

// Groups the medias by component and resolves each component once.
function tokensFor(index, medias) {
  const groups = new Map();
  medias.forEach((media, at) => {
    const component = index(media);
    if (!groups.has(component.key)) groups.set(component.key, { component, asked: [] });
    groups.get(component.key).asked.push({ at, media: { ...media } });
  });
  const tokens = new Array(medias.length);
  for (const { component, asked } of groups.values()) {
    const servers = unique(component.servers.map(packed)).map(unpacked);
    const resolution = resolveWithPlekt({ servers, plekt: [...component.plekt, ...asked.map((entry) => entry.media)] });
    for (const entry of asked) tokens[entry.at] = tokenOf(resolution, entry.media);
  }
  return tokens;
}

// The servers about to receive a write. Only they are read again before sending,
// so only their items count in the answer. Takes a connection or a scanned item.
export function onWriteTargets(actions = []) {
  const writes = actions.filter((action) => action.kind === "mark_played" || action.kind === "mark_unplayed");
  const connections = new Set(writes.map((action) => action.connectionId).filter(Boolean));
  const providers = new Set(writes.filter((action) => !action.connectionId).map((action) => action.target));
  return (entry) => connections.has(entry.targetKey) || connections.has(entry.connectionId) || providers.has(entry.provider || entry.source);
}

// Stored with each action: the answer its write was decided from.
export function actionIdentities(index, medias = []) {
  return tokensFor(index, medias).map((token) => ({ token }));
}

// The actions whose answer differs from the preview's. `index` holds what the
// servers and Plekt report now.
export function changedIdentities(index, actions = []) {
  const checked = actions.filter((action) => action.identity);
  const tokens = tokensFor(index, checked.map((action) => action.media));
  return new Set(checked.filter((action, at) => tokens[at] !== action.identity.token));
}
