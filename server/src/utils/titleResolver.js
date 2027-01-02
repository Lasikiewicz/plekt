// Which items are one title. Force Sync, initial sync, Import Watched Status and
// Silo all ask here (decisions 95 and 96). Pure: no database and no network, and
// the answer never depends on the order of the items.
//
// 1. Ids are cleaned; placeholders are not ids.
// 2. Two items are "same", "different", "disputed" (one id agrees, another
//    differs) or "unknown" (no id type in common).
// 3. Episodes belong to a show first: shows are told apart from everything known
//    about them, then season and episode are compared.
// 4. Shared ids join items. A group never holds two items that clash. An item
//    that could belong to two clashing titles joins neither: it is "unclear".
// 5. Names join what ids cannot: only without a clash, and an item without ids
//    only when exactly one title fits.
// 6. Where one side lists two spellings of a name that are stored apart
//    ("けいおん!" and "けいおん!!") and no id joins them, names must be spelled alike.

import { titleIdentityKey, titleSharesStoredKey, unifyTitleText } from "./titleMatch.js";

export const ID_KINDS = ["imdb", "tmdb", "tvdb"];

// A real id, in one spelling, or "". "005" is 5; 0, "none" and the like are nothing.
export function cleanId(kind, value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (kind === "imdb") return /^tt\d+$/.test(text) && !/^tt0+$/.test(text) ? text : "";
  return /^\d+$/.test(text) ? text.replace(/^0+/, "") : "";
}

// The ids of a server item ({ tmdb }), planned media ({ ids }) or stored row ({ tmdb_id }).
export function idsOf(item = {}) {
  const ids = {};
  for (const kind of ID_KINDS) {
    const value = cleanId(kind, item?.[kind] ?? item?.ids?.[kind] ?? item?.[`${kind}_id`]);
    if (value) ids[kind] = value;
  }
  return ids;
}

export const hasIds = (ids = {}) => ID_KINDS.some((kind) => ids[kind]);

export function compareIds(left = {}, right = {}) {
  let agree = false;
  let differ = false;
  for (const kind of ID_KINDS) {
    if (!left[kind] || !right[kind]) continue;
    if (left[kind] === right[kind]) agree = true;
    else differ = true;
  }
  if (agree) return differ ? "disputed" : "same";
  return differ ? "different" : "unknown";
}

// The one table for ids that partly agree: which differing id still keeps two
// items apart. Force Sync and initial sync keep them together, Import Watched
// Status keeps two films apart, and a Silo write never picks between them.
const DISPUTED_APART = {
  sync: { movie: [], episode: [] },
  import: { movie: ["imdb", "tmdb"], episode: [] },
  silo: { movie: ID_KINDS, episode: ID_KINDS },
};

export function idsClash(left = {}, right = {}, { type = "movie", policy = "sync" } = {}) {
  const verdict = compareIds(left, right);
  if (verdict !== "disputed") return verdict === "different";
  const kinds = DISPUTED_APART[policy][type === "movie" ? "movie" : "episode"];
  return kinds.some((kind) => left[kind] && right[kind] && left[kind] !== right[kind]);
}

// A write may land on any of these copies, so no two may clash.
export function copiesClash(list = [], options = { policy: "silo" }) {
  return twoValues(list) && list.some((a, at) => list.slice(at + 1).some((b) => idsClash(a, b, options)));
}

// Copies found by name alone are one title only when every pair shares an id and none differs.
export function copiesAreOneTitle(list = [], keyOf = () => "") {
  return list.every((a, at) => list.slice(at + 1).every((b) => (keyOf(a) && keyOf(a) === keyOf(b)) || compareIds(idsOf(a), idsOf(b)) === "same"));
}

const EPISODE_SUFFIX = /\s*-?\s*S(?:\d{1,4}|\?+)\s*E(?:\d{1,4}|\?+).*$/i;
// A title without "SxxEyy" ("Show - Pilot") names its show before the first dash.
export const showNameOf = (title) => {
  const text = String(title || "");
  return (EPISODE_SUFFIX.test(text) ? text.replace(EPISODE_SUFFIX, "") : text.split(" - ")[0]).trim();
};

const coordinate = (value) => (value === null || value === undefined || value === "" ? NaN : Number(value));
const typeOf = (item) => String(item?.type || item?.media_type || "movie").toLowerCase();

export function twoValues(idList) {
  return ID_KINDS.some((kind) => {
    let first = "";
    return idList.some((ids) => ids[kind] && (first ||= ids[kind]) !== ids[kind]);
  });
}

const push = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
const anyPair = (list, test) => list.some((a, at) => list.slice(at + 1).some((b) => test(a, b)));

function componentsOf(count, neighbours, skip) {
  const seen = new Set(skip);
  const components = [];
  for (let start = 0; start < count; start += 1) {
    if (seen.has(start)) continue;
    seen.add(start);
    const component = [start];
    for (let at = 0; at < component.length; at += 1) {
      for (const next of neighbours[component[at]]) {
        if (!seen.has(next)) { seen.add(next); component.push(next); }
      }
    }
    components.push(component);
  }
  return components;
}

// Marks the records of a name that one side spells two ways with no id in common.
function markSpellings(records) {
  const sides = new Map();
  for (const record of records) {
    record.spelling = "";
    record.evidence = false;
    if (!record.name || !titleSharesStoredKey(record.rawName)) continue;
    const key = JSON.stringify([record.side, record.name]);
    let spellings = sides.get(key);
    if (!spellings) sides.set(key, spellings = new Map());
    const spelling = unifyTitleText(record.rawName);
    let ids = spellings.get(spelling);
    if (!ids) spellings.set(spelling, ids = new Set());
    for (const kind of ID_KINDS) if (record.ids[kind]) ids.add(`${kind}:${record.ids[kind]}`);
  }
  const split = new Map();
  for (const [key, spellings] of sides) {
    const name = JSON.parse(key)[1];
    const list = [...spellings];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if ([...list[i][1]].some((id) => list[j][1].has(id))) continue;
        if (!split.has(name)) split.set(name, new Set());
        split.get(name).add(list[i][0]).add(list[j][0]);
      }
    }
  }
  for (const record of records) {
    if (!split.has(record.name)) continue;
    record.spelling = unifyTitleText(record.rawName);
    record.evidence = split.get(record.name).has(record.spelling);
  }
  return records;
}

// Films or shows. `units` are distinct descriptions; returns the groups (lists of
// units) and the units that could belong to more than one of them.
function clusterTitles(units, clash) {
  const yearsClash = (a, b) => Boolean(a.year && b.year && a.year !== b.year);
  const idsMayClash = (list) => twoValues(list.map((unit) => unit.ids));
  const anyClash = (list) => idsMayClash(list) && anyPair(list, clash);
  const groupsClash = (left, right) => idsMayClash([...left, ...right]) && left.some((a) => right.some((b) => clash(a, b)));
  // Two titles names may never join: clashing ids, or two different years.
  const yearsMayClash = (list) => new Set(list.map((unit) => unit.year).filter(Boolean)).size > 1;
  const apart = (left, right) => (yearsMayClash([...left, ...right]) && left.some((a) => right.some((b) => yearsClash(a, b))))
    || groupsClash(left, right);

  // Shared ids.
  const byId = new Map();
  units.forEach((unit, index) => { for (const kind of ID_KINDS) if (unit.ids[kind]) push(byId, `${kind}:${unit.ids[kind]}`, index); });
  const neighbours = units.map(() => new Set());
  for (const members of byId.values()) {
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        if (clash(units[members[i]], units[members[j]])) continue;
        neighbours[members[i]].add(members[j]);
        neighbours[members[j]].add(members[i]);
      }
    }
  }
  const unclear = new Set();
  neighbours.forEach((near, index) => { if (anyClash([...near].map((at) => units[at]))) unclear.add(index); });
  const clusters = [];
  for (const component of componentsOf(units.length, neighbours, unclear)) {
    const members = component.map((index) => units[index]);
    if (anyClash(members)) for (const index of component) unclear.add(index);
    else if (members.some((unit) => hasIds(unit.ids))) clusters.push(members);
  }

  // Names, between titles with ids that have no id type in common.
  const clusterNames = (members) => new Set(members.map((unit) => unit.name).filter(Boolean));
  const names = clusters.map(clusterNames);
  const byName = new Map();
  clusters.forEach((_, at) => { for (const name of names[at]) push(byName, name, at); });
  const named = clusters.map(() => new Set());
  for (const list of byName.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const [left, right] = [clusters[list[i]], clusters[list[j]]];
        if (apart(left, right)) continue;
        if (!left.some((a) => right.some((b) => a.name === b.name && a.spelling === b.spelling))) continue;
        named[list[i]].add(list[j]);
        named[list[j]].add(list[i]);
      }
    }
  }
  const torn = new Set();
  named.forEach((near, index) => {
    const list = [...near];
    const members = list.flatMap((at) => clusters[at]);
    if ((idsMayClash(members) || yearsMayClash(members)) && anyPair(list, (a, b) => apart(clusters[a], clusters[b]))) torn.add(index);
  });
  const groups = [];
  const addUnclear = (members) => { for (const unit of members) unclear.add(unit.index); };
  for (const at of torn) addUnclear(clusters[at]);
  for (const component of componentsOf(clusters.length, named, torn)) {
    const members = component.flatMap((at) => clusters[at]);
    const clashes = (at) => component.some((other) => other !== at && apart(clusters[at], clusters[other]));
    if (!(idsMayClash(members) || yearsMayClash(members)) || !component.some(clashes)) { groups.push(members); continue; }
    // A chain of names that ends in a clash: the ends are their own titles, the links could be either.
    for (const at of component) {
      if (clashes(at)) groups.push(clusters[at]);
      else addUnclear(clusters[at]);
    }
  }

  // Items without ids.
  const groupsByName = new Map();
  for (const group of groups) for (const name of clusterNames(group)) push(groupsByName, name, group);
  const unclearNames = new Set([...unclear].map((index) => units[index].name).filter(Boolean));
  const bare = new Map();
  units.forEach((unit, index) => {
    if (hasIds(unit.ids) || unclear.has(index)) return;
    if (!unit.name) { groups.push([unit]); return; }
    const fits = (groupsByName.get(unit.name) || []).filter((group) => !group.some((other) => yearsClash(unit, other))
      && group.some((other) => other.name === unit.name && other.spelling === unit.spelling));
    // A third spelling of a name that is two titles could be either of them.
    const third = unit.spelling && !unit.evidence && !fits.length;
    if (unclearNames.has(unit.name) || fits.length > 1 || third) unclear.add(index);
    else if (fits.length === 1) fits[0].push(unit);
    else push(bare, JSON.stringify([unit.name, unit.spelling]), unit);
  });
  for (const list of bare.values()) {
    const years = new Set(list.map((unit) => unit.year).filter(Boolean));
    if (years.size < 2) { groups.push(list); continue; }
    for (const year of years) groups.push(list.filter((unit) => unit.year === year));
    addUnclear(list.filter((unit) => !unit.year));
  }
  return { groups, unclear: [...unclear].map((index) => units[index]) };
}

// Collapses equal descriptions first, so the cost grows with titles, not copies.
function unitsFrom(records) {
  const units = new Map();
  markSpellings(records).forEach((record) => {
    const alone = !record.name && !hasIds(record.ids) ? `|${record.order}` : "";
    const signature = JSON.stringify([record.ids.imdb, record.ids.tmdb, record.ids.tvdb, record.name, record.year, record.plekt, record.spelling, record.evidence]) + alone;
    let unit = units.get(signature);
    if (!unit) units.set(signature, unit = { signature, ids: record.ids, name: record.name, rawName: record.rawName, spelling: record.spelling, evidence: record.evidence, year: record.year, plekt: record.plekt, records: [] });
    unit.records.push(record);
  });
  // A fixed order, whatever order the records came in.
  return [...units.values()].sort((a, b) => (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0))
    .map((unit, index) => Object.assign(unit, { index }));
}

function resolveKind(records, { type, policy, showsDiffer, held = [] }) {
  const units = unitsFrom(records);
  // Plekt's episode rows can hold an episode's own ids, so a caller may ask for proof.
  const clash = (a, b) => idsClash(a.ids, b.ids, { type, policy })
    && (type === "movie" || !showsDiffer || !(a.plekt || b.plekt) || showsDiffer(a.rawName, a.ids, b.ids));
  const { groups, unclear } = clusterTitles(units, clash);
  const titles = groups.map((members, at) => ({ id: `${type}:${at}`, units: members, names: new Set(members.map((unit) => unit.name).filter(Boolean)) }));
  const byName = new Map();
  const byId = new Map();
  for (const title of titles) {
    for (const name of title.names) push(byName, name, title);
    for (const unit of title.units) for (const kind of ID_KINDS) if (unit.ids[kind]) push(byId, `${kind}:${unit.ids[kind]}`, title);
  }
  const unclearByName = new Set([...unclear, ...held.flat()].map((unit) => unit.name).filter(Boolean));
  for (const title of titles) {
    title.namesake = [...title.names].some((name) => unclearByName.has(name) || byName.get(name).length > 1);
  }
  const fits = (unit, title) => !title.units.some((other) => clash(unit, other));
  const direct = (unit) => {
    const found = new Set();
    for (const kind of ID_KINDS) for (const title of byId.get(`${kind}:${unit.ids[kind]}`) || []) found.add(title);
    for (const title of byName.get(unit.name) || []) if (fits(unit, title)) found.add(title);
    return found;
  };
  const reached = throughLinks(unclear.filter((unit) => hasIds(unit.ids)), direct);
  const candidates = (unit) => {
    const found = direct(unit);
    for (const title of reached(unit)) if (fits(unit, title)) found.add(title);
    return [...found];
  };
  // A held series could be any show that one of its ids or names points at.
  const anyOf = (list) => [...new Set(list.flatMap((record) => [
    ...ID_KINDS.flatMap((kind) => byId.get(`${kind}:${record.ids[kind]}`) || []), ...(byName.get(record.name) || []),
  ]))];
  return {
    titles,
    unclear: [
      ...unclear.map((unit) => ({ unit, candidates: candidates(unit) })),
      ...held.map((list) => ({ unit: { records: list }, candidates: anyOf(list) })),
    ],
    byName,
    clash,
  };
}

const linkKeys = (unit) => [unit.name && `name:${unit.name}`, ...ID_KINDS.map((kind) => unit.ids[kind] && `${kind}:${unit.ids[kind]}`)].filter(Boolean);

// An unclear entry with ids may be what joins two titles, so an entry linked to
// it could be a title at the far end. `links` that share a name or an id are one
// set, and `direct` says which titles each of them touches. Returns, for any
// unit, the titles its sets reach.
function throughLinks(links, direct) {
  const parents = links.map((_, at) => at);
  const root = (at) => {
    while (parents[at] !== at) at = parents[at] = parents[parents[at]];
    return at;
  };
  const byKey = new Map();
  links.forEach((unit, at) => {
    for (const key of linkKeys(unit)) {
      if (byKey.has(key)) parents[root(at)] = root(byKey.get(key));
      else byKey.set(key, at);
    }
  });
  const ends = new Map();
  links.forEach((unit, at) => {
    const set = root(at);
    if (!ends.has(set)) ends.set(set, new Set());
    for (const title of direct(unit)) ends.get(set).add(title);
  });
  return (unit) => new Set(linkKeys(unit).filter((key) => byKey.has(key)).flatMap((key) => [...ends.get(root(byKey.get(key)))]));
}

// The value most items carry for each id type, then the lowest.
export function titleIds(members = []) {
  const ids = {};
  for (const kind of ID_KINDS) {
    const counts = new Map();
    for (const item of members) { const value = idsOf(item)[kind]; if (value) counts.set(value, (counts.get(value) || 0) + 1); }
    ids[kind] = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] || null;
  }
  return ids;
}

// Ids known for the whole series on one server, given to its episodes that lack
// them. One series that reports two different ids of a kind has no identity to
// trust (a scan first asks the series item itself, see seriesIdentity.js), so
// it is `held`: none of its episodes is placed, and it is not split into shows.
function withSeriesIds(records) {
  const series = new Map();
  for (const record of records) if (record.seriesKey) push(series, `${record.side}|${record.seriesKey}`, record);
  const held = [];
  for (const list of series.values()) {
    if (twoValues(list.map((record) => record.ids))) { held.push(list); continue; }
    const ids = Object.assign({}, ...list.map((record) => record.ids));
    for (const record of list) record.ids = ids;
  }
  const apart = new Set(held.flat());
  return { records: apart.size ? records.filter((record) => !apart.has(record)) : records, held };
}

/**
 * `servers` are server items and `plekt` Plekt's own rows or media. Returns:
 * - `titles`: one entry per film or episode: { key, type, season, episode, namesake, servers, plekt }
 * - `unclear`: { item, side, plekt, candidates: [title] }
 * - `of(item)`: { title, unclear, candidates } for any item that was passed in
 * - `blockers(title)`: the unclear entries that could be this title
 * - `hasNamesake(media)`: does another title carry this media's name?
 */
export function resolveTitles({ servers = [], plekt = [] } = {}, { policy = "sync", showsDiffer = null } = {}) {
  const nameKeys = new Map();
  const nameKey = (name) => {
    let key = nameKeys.get(name);
    if (key === undefined) nameKeys.set(name, key = titleIdentityKey(name));
    return key;
  };
  let order = 0;
  const recordOf = (item, isPlekt) => {
    const type = typeOf(item) === "episode" ? "episode" : "movie";
    const rawName = type === "episode" ? showNameOf(item.title) : String(item.title || "");
    return {
      item, type, plekt: isPlekt, order: order++, rawName, name: nameKey(rawName), ids: idsOf(item),
      year: Number(item.year) || 0,
      season: coordinate(item.season), episode: coordinate(item.episode),
      side: isPlekt ? "plekt" : String(item.targetKey || item.connectionId || item.source || ""),
      seriesKey: isPlekt || type !== "episode" ? "" : String(item.nativeSeriesId || item.seriesItemId || ""),
    };
  };
  const records = [...servers.map((item) => recordOf(item, false)), ...plekt.filter(Boolean).map((item) => recordOf(item, true))];
  const movies = resolveKind(records.filter((record) => record.type === "movie"), { type: "movie", policy });
  const episodeRecords = withSeriesIds(records.filter((record) => record.type === "episode"));
  const shows = resolveKind(episodeRecords.records, { type: "episode", policy, showsDiffer, held: episodeRecords.held });

  const titles = [];
  const entries = new Map();
  const blocked = new Map();
  const addTitle = (key, type, members, namesake, extra = {}) => {
    const title = {
      key, type, namesake, ...extra,
      servers: members.filter((record) => !record.plekt).map((record) => record.item),
      plekt: members.filter((record) => record.plekt).map((record) => record.item),
    };
    titles.push(title);
    for (const record of members) entries.set(record.item, { title, unclear: false, candidates: [title] });
    return title;
  };
  const unclear = [];
  const addUnclear = (record, candidates) => {
    const entry = { item: record.item, side: record.side, plekt: record.plekt, candidates };
    unclear.push(entry);
    entries.set(record.item, { title: null, unclear: true, candidates });
    for (const title of candidates) push(blocked, title, entry);
  };

  for (const group of movies.titles) addTitle(group.id, "movie", group.units.flatMap((unit) => unit.records), group.namesake);
  for (const { unit, candidates } of movies.unclear) {
    const found = candidates.map((group) => entries.get(group.units[0].records[0].item).title);
    for (const record of unit.records) addUnclear(record, found);
  }

  const episodes = new Map();
  const place = (record) => (Number.isNaN(record.season) || Number.isNaN(record.episode) ? "" : `${record.season}:${record.episode}`);
  for (const show of shows.titles) {
    const byPlace = new Map();
    for (const unit of show.units) for (const record of unit.records) push(byPlace, place(record) || `?${record.order}`, record);
    const showIds = titleIds(show.units.map((unit) => ({ ids: unit.ids })));
    for (const [at, members] of byPlace) {
      episodes.set(`${show.id}|${at}`, addTitle(`${show.id}|${at}`, "episode", members, show.namesake,
        { season: members[0].season, episode: members[0].episode, showIds }));
    }
  }
  for (const { unit, candidates } of shows.unclear) {
    for (const record of unit.records) {
      addUnclear(record, candidates.map((show) => episodes.get(`${show.id}|${place(record)}`)).filter(Boolean));
    }
  }

  return {
    titles,
    unclear,
    of: (item) => entries.get(item) || { title: null, unclear: false, candidates: [] },
    blockers: (title) => blocked.get(title) || [],
    hasNamesake(media) {
      const record = recordOf(media, true);
      const resolved = record.type === "movie" ? movies : shows;
      const named = resolved.byName.get(record.name) || [];
      return named.length > 1 || named.some((title) => title.units.some((unit) => resolved.clash(record, unit)));
    },
  };
}

const SOURCE_ORDER = ["plex", "emby", "jellyfin", "silo"];
const rank = (item) => [SOURCE_ORDER.indexOf(item.source) + 10, item.targetKey || "", item.title || "", item.nativeItemId || ""].join("\u0000");
const ranked = (items) => [...items].sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));

// The resolution's server items as one entry per title, in the order of each
// title's first item. The name shown does not depend on which server answered
// first. An unclear entry is its own group and says what it could be.
export function serverGroups(resolution, items = []) {
  const position = new Map(items.map((item, at) => [item, at]));
  const found = resolution.titles.filter((title) => title.servers.length).map((title) => ({ title, members: title.servers }));
  const unclear = new Map();
  for (const entry of resolution.unclear) {
    if (entry.plekt) continue;
    const { item } = entry;
    const signature = JSON.stringify([typeOf(item), item.title, item.season, item.episode, idsOf(item)]);
    const group = unclear.get(signature);
    if (group) group.members.push(item);
    else unclear.set(signature, { title: null, members: [item], candidates: entry.candidates });
  }
  return [...found, ...unclear.values()]
    .map((group) => ({ ...group, at: Math.min(...group.members.map((item) => position.get(item) ?? Infinity)) }))
    .sort((a, b) => a.at - b.at)
    .map(({ title, members, candidates }) => {
      const list = ranked(members);
      const [first] = list;
      return {
        title: first.title,
        type: first.type,
        season: first.season,
        episode: first.episode,
        ...titleIds(list),
        timestamp: list.reduce((latest, item) => (item.timestamp && (!latest || item.timestamp > latest) ? item.timestamp : latest), first.timestamp),
        episodeTitle: list.find((item) => item.episodeTitle)?.episodeTitle || null,
        watchedOn: new Set(list.map((item) => item.source)),
        watchedOnTargets: new Set(list.map((item) => item.targetKey || item.connectionId || item.source).filter(Boolean)),
        items: list,
        resolved: title,
        ...(title ? {} : { unclear: true, candidates }),
      };
    });
}
