import { groupReconciliationRecords } from "./reconciliationIdentity.js";
import { reconciliationRecordsFromSnapshot } from "./reconciliationSnapshot.js";
import { plektStateOf, setStateOf, UNCERTAIN_FLAG_REASONS } from "./syncWizardPullIn.js";
import { makeUnknownDateFallback, newestUsableWatchedAt, plektFirstWatchedAt, plektWatchedAt } from "./plektWatchDates.js";
import { cleanTrackerIds } from "./syncWizardTrackerRead.js";
import { identityLabel } from "./syncWizardUnresolved.js";
export { plektFirstWatchedAt } from "./plektWatchDates.js";

// Pure tracker difference. Watched state only: an item counts as present when the tracker holds any play of
// it (no date matching, no rewatch counting). The only output is "add this missing play"; there is no
// removal, unwatch or date change anywhere in this module, and none can be expressed in its result.
//
// Matching uses verified ids only. Movies match on imdb, tmdb, tvdb or the tracker's own id; episodes match
// on SHOW ids plus season and episode, never on an episode-scope id, and every token is type scoped so a
// movie and a show that share a TMDB number never meet. A candidate whose ids contradict the item's is
// "uncertain", and uncertain or id-less items are reported unresolved, never sent.

export const TRACKER_UNRESOLVED_REASONS = Object.freeze(["no_verified_id", "no_watched_date", "implausible_watch_date", "ambiguous_identity", "tracker_ambiguous", "pending_write"]);
const ID_NAMESPACES = ["imdb", "tmdb", "tvdb"];
const TOKEN_NAMESPACES = ["imdb", "tmdb", "tvdb", "trakt", "simkl"];
const pad = (value) => String(value).padStart(2, "0");

const AMBIGUOUS_REASON_MAP = Object.freeze({
  missing_verified_id: "no_verified_id", invalid_episode_coordinate: "no_verified_id", episode_id_not_series_id: "ambiguous_identity",
  conflicting_verified_ids: "ambiguous_identity", unclassified_id_scope: "ambiguous_identity",
});

const tokenOf = (type, namespace, id, season, episode) => `${type}|${namespace}|${id}|${type === "episode" ? `${Number(season)}:${Number(episode)}` : ""}`;
export const tokensOf = (item) => TOKEN_NAMESPACES.filter((namespace) => item.ids?.[namespace]).map((namespace) => tokenOf(item.type, namespace, item.ids[namespace], item.season, item.episode));
const contradicts = (a = {}, b = {}) => ID_NAMESPACES.some((namespace) => a[namespace] && b[namespace] && String(a[namespace]) !== String(b[namespace]));

/** Presence index over a tracker read. `translate` maps tracker episode numbering to Plekt's stored numbering. */
export function buildPresenceIndex(read, translate = (media) => media) {
  const entries = (read.entries || []).map((entry) => (entry.type === "episode" ? translate({ ...entry, ids: { ...entry.ids } }) : entry));
  const byToken = new Map();
  entries.forEach((entry, index) => { for (const token of tokensOf(entry)) (byToken.get(token) || byToken.set(token, []).get(token)).push(index); });
  const uncertain = new Map();
  for (const entry of read.uncertain || []) for (const namespace of TOKEN_NAMESPACES) {
    if (entry.ids?.[namespace]) uncertain.set(`${entry.type}|${namespace}|${entry.ids[namespace]}`, entry.reason);
  }
  return { entries, byToken, uncertain };
}

/** "present" | "missing" | "uncertain" for one Plekt item. */
export function presenceOf(index, item) {
  const hits = new Set();
  for (const token of tokensOf(item)) for (const found of index.byToken.get(token) || []) hits.add(found);
  const showType = item.type === "episode" ? "show" : "movie";
  for (const namespace of TOKEN_NAMESPACES) if (item.ids?.[namespace] && index.uncertain.has(`${showType}|${namespace}|${item.ids[namespace]}`)) return "uncertain";
  if (!hits.size) return "missing";
  return [...hits].some((found) => contradicts(item.ids, index.entries[found].ids)) ? "uncertain" : "present";
}

/**
 * Why presenceOf said "uncertain" (reporting only, never read by a write decision): `cause` is "tracker_review"
 * when the tracker's own review list holds one of the item's ids, else "contradicts". `conflicts` lists the
 * ids behind it: { namespace, plekt, tracker } per disagreeing namespace, or tracker null for a review-list id.
 */
export function explainUncertain(index, item) {
  const showType = item.type === "episode" ? "show" : "movie";
  const review = TOKEN_NAMESPACES.filter((namespace) => item.ids?.[namespace] && index.uncertain.has(`${showType}|${namespace}|${item.ids[namespace]}`));
  if (review.length) return { cause: "tracker_review", conflicts: review.map((namespace) => ({ namespace, plekt: String(item.ids[namespace]), tracker: null })) };
  const conflicts = [];
  const seen = new Set();
  const hits = new Set();
  for (const token of tokensOf(item)) for (const found of index.byToken.get(token) || []) hits.add(found);
  for (const found of hits) {
    const other = index.entries[found].ids || {};
    for (const namespace of ID_NAMESPACES) {
      if (!item.ids?.[namespace] || !other[namespace] || String(item.ids[namespace]) === String(other[namespace])) continue;
      const key = `${namespace}|${other[namespace]}`;
      if (!seen.has(key)) { seen.add(key); conflicts.push({ namespace, plekt: String(item.ids[namespace]), tracker: String(other[namespace]) }); }
    }
  }
  return { cause: "contradicts", conflicts: conflicts.slice(0, 6) };
}

/** Items dated per the connection's setting: earliest Plekt watch when prefer-earliest is on, else the newest. */
export function datedForTracker(plekt, preferEarlier) {
  const items = plekt.items.map((item) => ({ ...item, watchedAt: preferEarlier ? item.firstWatchedAt || item.watchedAt : item.watchedAt }));
  items.sort((a, b) => a.watchedAt.localeCompare(b.watchedAt) || a.key.localeCompare(b.key));
  return { ...plekt, items };
}

const titleOf = (records) => String((records.find((record) => record.media?.title) || records[0])?.media?.title || "");

/**
 * Plekt's final watched items (one per verified identity) and the watched items that cannot be used
 * (no verified id, uncertain identity, no watched date). Items are the group's series/movie ids only.
 */
export function plektWatchedItems(snapshot, { releaseDateOf = () => "", unknownDate = "hold" } = {}) {
  const grouped = groupReconciliationRecords(reconciliationRecordsFromSnapshot(snapshot));
  const dateFallback = unknownDate === "hold" ? null : makeUnknownDateFallback(grouped.groups, releaseDateOf, unknownDate);
  const flags = new Map();
  for (const flag of grouped.flagged) {
    if (!UNCERTAIN_FLAG_REASONS.includes(flag.reason)) continue;
    for (const group of flag.groups) (flags.get(group) || flags.set(group, new Set()).get(group)).add(flag.reason);
  }
  const items = [];
  const unresolved = [];
  const seen = new Set();
  // A media server can leave a second, id-less copy of a movie that Plekt already holds with ids (one
  // server matched it, the other did not). That copy is the same watch, not a missing verified id: the
  // id'd group carries the send, so the duplicate is not reported. Only an exact, unambiguous title
  // match counts; anything else stays a "no verified ID" hold.
  const normTitle = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  const idTitleCount = new Map();
  for (const group of grouped.groups) {
    if (group.type !== "movie" || plektStateOf(group.records) !== "watched") continue;
    if (!Object.keys(cleanTrackerIds(group.ids)).some((namespace) => ID_NAMESPACES.includes(namespace))) continue;
    const key = normTitle(titleOf(group.records));
    idTitleCount.set(key, (idTitleCount.get(key) || 0) + 1);
  }
  const report = (reason, detail, media, identity = "") => {
    // One watched item is one hold. "Same title" ambiguity lists every candidate show; they are still the
    // one watch, so the candidates' ids must not make it count twice.
    const key = `${reason}|${media.title}|${media.season ?? ""}|${media.episode ?? ""}|${reason === "ambiguous_identity" ? "" : identity}`;
    if (seen.has(key)) return;
    seen.add(key);
    const ids = identityLabel(media.ids);
    unresolved.push({ reason, detail, title: media.title || "", season: media.season ?? null, episode: media.episode ?? null, ...(ids ? { ids } : {}) });
  };
  for (const group of grouped.groups) {
    if (plektStateOf(group.records) !== "watched") continue;
    // Plekt episode titles often carry the "- S01E02" suffix already; the show name is what is kept.
    const title = group.type === "episode" ? titleOf(group.records).replace(/\s+-\s+S\d{1,3}E\d{1,3}.*$/i, "") : titleOf(group.records);
    const label = { title, season: group.season, episode: group.episode, ids: group.ids };
    const uncertain = [...(flags.get(group) || [])];
    if (uncertain.length) { report("ambiguous_identity", uncertain.join(","), label, JSON.stringify(group.ids)); continue; }
    const releaseDate = releaseDateOf(group) || "";
    let watchedAt = newestUsableWatchedAt(group.records, releaseDate);
    let dateSource = "plekt_watched_at";
    if (!watchedAt && dateFallback) {
      const fallback = dateFallback(group, releaseDate);
      if (fallback) ({ at: watchedAt, source: dateSource } = fallback);
    }
    if (!watchedAt) {
      if (plektWatchedAt(group.records)) report("implausible_watch_date", "plekt_watch_date_placeholder", label, JSON.stringify(group.ids));
      else report("no_watched_date", "plekt_has_no_watched_date", label, JSON.stringify(group.ids));
      continue;
    }
    const ids = Object.fromEntries(Object.entries(cleanTrackerIds(group.ids)).filter(([namespace]) => ID_NAMESPACES.includes(namespace)));
    if (!Object.keys(ids).length) {
      if (group.type === "movie" && idTitleCount.get(normTitle(title)) === 1) continue;
      report("no_verified_id", "no_usable_id", label);
      continue;
    }
    const episode = group.type === "episode";
    const media = {
      type: group.type, title: episode ? `${title} - S${pad(group.season)}E${pad(group.episode)}` : title,
      ...(episode ? { showTitle: title, season: Number(group.season), episode: Number(group.episode) } : {}),
      ids,
    };
    items.push({ ...media, watchedAt, dateSource, firstWatchedAt: plektFirstWatchedAt(group.records, releaseDate), label: episode ? `${title} S${pad(group.season)}E${pad(group.episode)}` : title,
      key: `${group.type}:${ID_NAMESPACES.filter((namespace) => ids[namespace]).map((namespace) => `${namespace}${ids[namespace]}`).join(",")}:${episode ? `${group.season}x${group.episode}` : ""}` });
  }
  for (const entry of grouped.ambiguous) {
    const reason = AMBIGUOUS_REASON_MAP[entry.reason];
    if (!reason || setStateOf(entry.records) !== "watched") continue;
    const media = entry.records[0]?.media || entry.records[0] || {};
    // Same rule as above: an id-less copy of a movie held once with ids is a duplicate, not a hold.
    if (reason === "no_verified_id" && String(media.media_type || media.type || "") === "movie"
      && idTitleCount.get(normTitle(media.title)) === 1) continue;
    report(reason, entry.reason, { title: media.title || media.show_title || "", season: media.season, episode: media.episode, ids: media.ids }, JSON.stringify(media.ids || {}));
  }
  items.sort((a, b) => a.watchedAt.localeCompare(b.watchedAt) || a.key.localeCompare(b.key));
  unresolved.sort((a, b) => `${a.reason}|${a.title}|${a.season}|${a.episode}`.localeCompare(`${b.reason}|${b.title}|${b.season}|${b.episode}`));
  return { items, unresolved };
}

/**
 * The plays one tracker is missing. `held` lists items with a write already open or just settled on that
 * tracker (an in-flight normal sync dispatch); they are reported, never sent, so nothing is sent twice.
 */
export function planTrackerDiff({ plekt, read, translate, held = () => false, chunkSize = 100 }) {
  const index = buildPresenceIndex(read, translate);
  const missing = [];
  const unresolved = plekt.unresolved.map((item) => ({ ...item }));
  let present = 0;
  for (const item of plekt.items) {
    const state = presenceOf(index, item);
    if (state === "present") { present += 1; continue; }
    if (state === "uncertain") { unresolved.push({ reason: "tracker_ambiguous", detail: "tracker_ids_conflict", title: item.label, showTitle: item.showTitle || "", season: item.season ?? null, episode: item.episode ?? null, ...explainUncertain(index, item) }); continue; }
    if (held(item)) { unresolved.push({ reason: "pending_write", detail: "tracker_write_already_open", title: item.label, showTitle: item.showTitle || "", season: item.season ?? null, episode: item.episode ?? null }); continue; }
    missing.push(item);
  }
  const unresolvedByReason = {};
  for (const entry of unresolved) unresolvedByReason[entry.reason] = (unresolvedByReason[entry.reason] || 0) + 1;
  const chunks = [];
  for (let start = 0; start < missing.length; start += chunkSize) chunks.push(missing.slice(start, start + chunkSize));
  return { missing, chunks, present, unresolved, unresolvedByReason, trackerItems: read.entries.length, plektWatched: plekt.items.length };
}
