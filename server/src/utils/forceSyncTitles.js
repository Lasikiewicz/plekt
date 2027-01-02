// How a Force Sync plan pairs server titles with Plekt's history, and which of its
// writes cancel each other. Identity itself is decided in titleResolver.js.

import { canonicalTitleKey, mediaKeyFor, showTitleFrom } from "./dataRepo.js";
import { itemKeyFor } from "./plannedItemState.js";
import { titleIdentityKey } from "./titleMatch.js";
import { compareIds, ID_KINDS, idsClash, idsOf, showNameOf } from "./titleResolver.js";
import { confusedWith, namesakeReason, notice, UNCLEAR_REASON, withheld } from "./withheldItems.js";

// A stored key written from an id spelled differently ("005") pairs under the clean one.
export function pairingKey(row) {
  const raw = { imdb: row.imdb_id, tmdb: row.tmdb_id, tvdb: row.tvdb_id };
  const ids = idsOf(row);
  if (ID_KINDS.every((kind) => String(raw[kind] ?? "").trim().toLowerCase() === (ids[kind] || ""))) return row.media_key;
  return mediaKeyFor({ title: row.title, type: row.media_type, season: row.season, episode: row.episode, ids });
}

// The server titles by the key their history rows use, and what was left out of them.
export function indexServerTitles(groups, skipped) {
  const watchedMap = new Map();
  const ambiguousKeys = new Set();
  const nameOf = (group) => titleIdentityKey(group.type === "episode" ? showNameOf(group.title) : group.title);
  const byName = new Map();
  for (const group of groups) {
    if (group.unclear) continue;
    const name = `${group.type}:${group.season}:${group.episode}:${nameOf(group)}`;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(group);
  }
  for (const group of groups) {
    const mediaObj = {
      title: group.title,
      type: group.type,
      season: group.season,
      episode: group.episode,
      ids: {
        imdb: group.imdb || undefined,
        tmdb: group.tmdb || undefined,
        tvdb: group.tvdb || undefined,
      },
      episodeTitle: group.episodeTitle || undefined,
    };
    const mediaKey = mediaKeyFor(mediaObj);
    if (group.unclear) {
      for (const target of group.watchedOnTargets) skipped.push(withheld("unclear_server_item", { mediaKey, title: group.title, side: target, target, confusedWith: confusedWith(group.candidates), reason: UNCLEAR_REASON }));
      continue;
    }
    const others = (byName.get(`${group.type}:${group.season}:${group.episode}:${nameOf(group)}`) || [])
      .filter((other) => other !== group && idsClash(idsOf(group), idsOf(other), { type: group.type }));
    if (others.length) skipped.push(notice("namesakes_kept_apart", { mediaKey, title: group.title, side: [...group.watchedOnTargets].sort().join(", "), confusedWith: confusedWith(others.map((other) => other.resolved)), reason: namesakeReason(group, others) }));
    const key = itemKeyFor(mediaKey, mediaObj);
    // Two titles under one key: neither is paired, so neither is unmarked.
    if (watchedMap.has(key)) ambiguousKeys.add(key);
    watchedMap.set(key, { media: mediaObj, group, mediaKey });
  }
  for (const key of ambiguousKeys) watchedMap.delete(key);
  return { watchedMap };
}

// The server item a write lands on: the target (plus connectionId when scoped)
// plus the title and, for an episode, its season and episode. Provider ids are
// left out on purpose, since the clash below comes from one item held under two
// different id sets.
function writeCoordinate(action = {}) {
  const media = action.media || {};
  if (!action.target) return "";
  const targetKey = action.connectionId ? `${action.target}:${action.connectionId}` : action.target;
  if (media.type === "episode") {
    const title = canonicalTitleKey(showTitleFrom(media.title));
    if (!title || media.season == null || media.episode == null) return "";
    return `${targetKey}|episode|${title}|${media.season}|${media.episode}`;
  }
  const title = canonicalTitleKey(media.title);
  return title ? `${targetKey}|${media.type || "movie"}|${title}` : "";
}

// Two Plekt identities for one server item (an episode stored under its own ids
// and under its series ids) can ask one target to mark it played and unplayed in
// the same plan. The executor runs actions concurrently, so whichever request
// landed last would decide (Emby item 1787031 was unplayed then played 1 ms
// apart). Neither write is evidence enough, so both are dropped and the item is
// listed as skipped for the identity split to be fixed.
// Movies are matched by provider id, so two same-titled movies with a differing
// IMDb/TMDB/TVDB id are different films (Moana 2016 and 2026), not one split
// item. Only ids that cannot tell them apart (one side lacks the kind) clash.
// Episodes keep the title/season/episode match: a split episode's two
// identities carry unrelated ids by definition.
function movieIdsCompatible(a = {}, b = {}) {
  return ["imdb", "tmdb", "tvdb"].every((kind) => !a[kind] || !b[kind] || String(a[kind]) === String(b[kind]));
}

// A server that already holds this title watched is not told so again, whatever
// spelling Plekt's row is stored under. This only recognises: an unwatch is still
// paired by the exact stored key. A title asked both ways is left as it is.
export function dropRecognisedPlays(actions, skipped, titleByAction, groups) {
  const groupByTitle = new Map(groups.filter((group) => !group.unclear).map((group) => [group.resolved, group]));
  const recognised = new Set();
  const dropped = new Set();
  for (const action of actions) {
    if (action.kind !== "mark_played") continue;
    const title = titleByAction.get(action);
    const group = groupByTitle.get(title);
    if (!group || !(action.connectionId ? group.watchedOnTargets.has(action.connectionId) : group.watchedOn.has(action.target))) continue;
    recognised.add(group);
    dropped.add(action);
    const opposite = actions.filter((other) => other.kind === "mark_unplayed" && titleByAction.get(other) === title
      && other.target === action.target && other.connectionId === action.connectionId);
    if (!opposite.length) continue;
    for (const other of opposite) dropped.add(other);
    skipped.push({
      code: "opposing_states",
      kind: "withheld",
      side: "plekt",
      mediaKey: action.mediaKey,
      title: action.media?.title,
      target: action.target,
      reason: `Plekt holds this title as watched under one spelling and unwatched under another, so ${action.target} was not changed. Remove one of the two entries, then run Force Sync again.`,
    });
  }
  return { actions: actions.filter((action) => !dropped.has(action)), recognised };
}

// Opposite states of two titles that are proven separate are both legitimate.
export function dropOpposingWrites(actions = [], skipped = [], titleByAction = new Map()) {
  const separate = (a, b) => {
    const [left, right] = [titleByAction.get(a), titleByAction.get(b)];
    return Boolean(left && right && left !== right && left.type === "episode" && compareIds(left.showIds, right.showIds) === "different");
  };
  const writesByCoordinate = new Map();
  for (const action of actions) {
    if (action.kind !== "mark_played" && action.kind !== "mark_unplayed") continue;
    const coordinate = writeCoordinate(action);
    if (!coordinate) continue;
    if (!writesByCoordinate.has(coordinate)) writesByCoordinate.set(coordinate, []);
    writesByCoordinate.get(coordinate).push(action);
  }
  const clashingActions = new Set();
  for (const writes of writesByCoordinate.values()) {
    const played = writes.filter((action) => action.kind === "mark_played");
    const unplayed = writes.filter((action) => action.kind === "mark_unplayed");
    for (const p of played) {
      for (const u of unplayed) {
        if (p.media?.type === "episode" ? !separate(p, u) : movieIdsCompatible(p.media?.ids, u.media?.ids)) {
          clashingActions.add(p);
          clashingActions.add(u);
        }
      }
    }
  }
  if (!clashingActions.size) return actions;
  // One notice per server item, named the same whatever order the writes came in.
  const named = (action) => `${action.media?.title || ""}\u0000${action.mediaKey}`;
  const reported = new Set();
  for (const action of [...clashingActions].sort((a, b) => (named(a) < named(b) ? -1 : named(a) > named(b) ? 1 : 0))) {
    const coordinate = writeCoordinate(action);
    if (reported.has(coordinate)) continue;
    reported.add(coordinate);
    skipped.push({
      code: "opposing_states",
      kind: "withheld",
      side: "plekt",
      mediaKey: action.mediaKey,
      title: action.media?.title,
      target: action.target,
      reason: `Plekt holds this item as both watched and unwatched under different identities, so ${action.target} was not asked to mark it played or unplayed. Fix the duplicate match, then run Force Sync again.`,
    });
  }
  return actions.filter((action) => !clashingActions.has(action));
}
