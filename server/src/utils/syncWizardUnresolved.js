// The unresolved sample a Full Sync preview keeps in its summary for the Settings item lists.
// Counts (`unresolvedCount`, `unresolvedByReason`) are always complete; only the listed sample is
// capped. Actionable items (something a person can look into) are kept first, all of them up to the
// cap. Items that need nothing (a server simply does not have the title) are counted, never stored.
// 1,000 entries are about 150 KB of JSON per preview; run descriptions omit the sample, so it is read
// only through the paged actions route.
export const MAX_STORED_UNRESOLVED = 1000;
export const NON_ACTIONABLE_UNRESOLVED = Object.freeze(["missing_item"]);

export const isActionableUnresolved = (entry) => !NON_ACTIONABLE_UNRESOLVED.includes(String(entry?.reason || ""));

// Plekt can hold two identities for one title (for example a show IMDb ID on one row and an episode
// IMDb ID on another). Their entries share title and coordinates, so each entry carries `ids`, a short
// label of the identity's IDs, which is what tells them apart in the list.
const ID_LABELS = Object.freeze([["imdb", "IMDb"], ["tmdb", "TMDB"], ["tvdb", "TVDB"]]);
export function identityLabel(ids = {}) {
  return ID_LABELS.filter(([key]) => ids?.[key]).map(([key, label]) => `${label} ${ids[key]}`).join(", ");
}

// One stored entry per connection (or tracker), item, identity and reason.
const sampleKey = (entry) => [entry.connectionId || entry.provider || "", entry.reason, entry.title, entry.season ?? "", entry.episode ?? "", entry.ids || ""].join("");

export function unresolvedSample(list = [], cap = MAX_STORED_UNRESOLVED) {
  const seen = new Set();
  const sample = [];
  // The planner's raw IDs and item IDs are for the first sync's held rows; the sample keeps the short label only.
  for (const { identity, itemIds, ...entry } of list) {
    if (sample.length >= cap) break;
    if (!isActionableUnresolved(entry)) continue;
    const key = sampleKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    sample.push(entry);
  }
  return sample;
}

export function countByReason(list = []) {
  const counts = {};
  for (const entry of list) counts[entry.reason] = (counts[entry.reason] || 0) + 1;
  return counts;
}

// ---- Couldn't match, per title ----
// The per-row list repeats one title on every server (and once per Plekt identity). The Settings list shows
// each title once: one entry per show-or-movie title and coordinate, with the servers (or trackers) it
// affects, a plain reason built from the data and the Tools repair that fixes it.
// "ID mismatch" (a tracker's own IDs disagree with Plekt's) is reported on its own line, never here.
export const ID_MISMATCH_DETAIL = "tracker_ids_conflict";
export const isIdMismatch = (entry) => entry?.reason === "tracker_ambiguous" && (entry.detail || ID_MISMATCH_DETAIL) === ID_MISMATCH_DETAIL;
export const isCouldntMatch = (entry) => isActionableUnresolved(entry) && !isIdMismatch(entry);

// Show name without a "- S01E02" (or " S01E02") suffix, lower case: Plekt, servers and trackers word it differently.
export const baseTitle = (title) => String(title || "").replace(/\s+(?:-\s+)?S\d{1,3}E\d{1,3}\b.*$/i, "").trim();
export const titleKeyOf = (title, season, episode) => [baseTitle(title).toLowerCase(), season ?? "", episode ?? ""].join("|");

/**
 * Distinct Plekt records (media keys) per title and coordinate, from the reconciliation snapshot records:
 * "Plekt has 3 records for Moana" counts imdb:tt27419466, imdb:tt3521164 and title:moana.
 */
export function plektRecordIndex(records = []) {
  const index = new Map();
  for (const record of records) {
    if (record.source !== "plekt" || !["playstate", "history"].includes(record.kind)) continue;
    const media = record.media || {};
    const type = String(media.media_type || media.type || "").toLowerCase();
    const episode = type === "episode" || type === "show";
    const title = episode ? (media.show_title || media.title) : media.title;
    const key = titleKeyOf(title, episode ? media.season : null, episode ? media.episode : null);
    const id = String(media.media_key || ["imdb", "tmdb", "tvdb"].map((namespace) => media[`${namespace}_id`] || "").join(":"));
    (index.get(key) || index.set(key, new Set()).get(key)).add(id);
  }
  return index;
}

// The Tools > Check my library result (its settings anchor) that fixes a cause.
export const TITLE_FIXES = Object.freeze({
  duplicates: { id: "remove-duplicate-watches", label: "Duplicate watches" },
  aliases: { id: "playstate-aliases", label: "Episodes not linked to a show" },
  split: { id: "split-episode-repair", label: "Shows split into separate episodes" },
});

// Cause codes, as reported by the stages (a reason, or the flag kept in `detail`).
const CAUSE_ORDER = ["conflicting_own_ids", "ambiguous_same_title", "conflicting_verified_ids", "episode_series_id_mismatch", "unclassified_id_scope", "episode_id_not_series_id",
  "alternate_episode_order", "episode_order_unplaceable", "missing_verified_id", "no_verified_id", "invalid_episode_coordinate", "no_watched_date", "implausible_watch_date", "pending_write", "provider_limitation", "file_too_long"];
const DETAIL_CAUSES = { no_usable_id: "no_verified_id", plekt_has_no_watched_date: "no_watched_date", plekt_watch_date_placeholder: "implausible_watch_date", tracker_write_already_open: "pending_write", provider_cannot_mark_played: "provider_limitation" };

export function causesOf(entry) {
  const found = new Set();
  for (const part of String(entry?.detail || "").split(",").map((value) => value.trim()).filter(Boolean)) {
    const cause = DETAIL_CAUSES[part] || part;
    if (CAUSE_ORDER.includes(cause)) found.add(cause);
  }
  if (!found.size) found.add(CAUSE_ORDER.includes(entry?.reason) ? entry.reason : DETAIL_CAUSES[entry?.reason] || String(entry?.reason || "unknown"));
  return [...found];
}

/**
 * Plain words for one title's causes, the repair that fixes the first fixable one, and a hint saying which
 * side holds the fix. `missing_verified_id` is the media server's own copy (Pull in); `no_verified_id` is
 * Plekt's group (tracker diff). The hint is only set when a cause has one.
 */
export function describeTitleCauses(causes = [], { title = "", plektRecords = 0 } = {}) {
  const sorted = [...causes].sort((a, b) => (CAUSE_ORDER.indexOf(a) + 1 || 99) - (CAUSE_ORDER.indexOf(b) + 1 || 99));
  const name = baseTitle(title) || "this title";
  const words = [];
  let fix = null;
  let hint = "";
  // Conflicting IDs and an episode ID in the show's place name no Tools repair: Duplicate watches and Shows split
  // into separate episodes do not fix them (user decision, 10 December 2026).
  const add = (text, repair = null, note = "") => { if (!words.includes(text)) words.push(text); if (repair && !fix) fix = repair; if (note && !hint) hint = note; };
  for (const cause of sorted) {
    if (cause === "conflicting_own_ids") add("This title's IMDb and TMDB ids point to different films on this server");
    else if (cause === "ambiguous_same_title") {
      if (plektRecords > 1) add(`Plekt has ${plektRecords} records for ${name}`, TITLE_FIXES.duplicates);
      else add(`Another item has the same title as ${name}`);
    } else if (cause === "conflicting_verified_ids") add("Conflicting IDs", null, "a server copy of this title carries an ID that belongs to another title; fix the match on that server");
    else if (cause === "episode_series_id_mismatch") add("Episode stored under the show's ID and an episode ID", TITLE_FIXES.split);
    else if (cause === "unclassified_id_scope" || cause === "episode_id_not_series_id") add("Episode ID where the show's ID is expected", null, "Plekt holds this episode under more than one ID; Pull in offers to merge them when a server matches one");
    else if (cause === "alternate_episode_order" || cause === "episode_order_unplaceable") add("Alternate episode order", TITLE_FIXES.aliases);
    else if (cause === "missing_verified_id") add("No verified ID on the server", null, "the server's copy of this title has no IMDb, TMDB or TVDB ID; add one on the server");
    else if (cause === "no_verified_id") add("No usable ID in Plekt", null, "fix the item's IMDb, TMDB or TVDB ID in Plekt");
    else if (cause === "invalid_episode_coordinate") add("No verified ID");
    else if (cause === "no_watched_date") add("No watched date in Plekt");
    else if (cause === "implausible_watch_date") add("Watch date in Plekt is a placeholder");
    else if (cause === "pending_write") add("Already being sent by normal sync");
    else if (cause === "provider_limitation") add("The server cannot mark this item");
    else if (cause === "file_too_long") add("One file claims more than 10 episodes, so only the first was imported", null, "check the file's episode numbers on the server");
    else add(String(cause).replaceAll("_", " "));
  }
  return { reason: words.join("; "), fix, ...(hint ? { hint } : {}) };
}

/**
 * Couldn't match, one entry per title: { key, title, season, episode, servers, causes, rows, plektRecords,
 * reason, fix }. `count` is complete; `titles` is capped like the per-row sample. `plektIndex` comes from
 * plektRecordIndex over the same snapshot.
 */
export function summarizeCouldntMatch(list = [], { plektIndex = new Map(), cap = MAX_STORED_UNRESOLVED } = {}) {
  const byTitle = new Map();
  // A title whose conflict comes from a wrong ID on a server is not a Plekt repair: one line per title, kept apart.
  const wrong = new Map();
  for (const entry of list) {
    if (!isCouldntMatch(entry)) continue;
    const key = titleKeyOf(entry.title, entry.season, entry.episode);
    if (Array.isArray(entry.wrongIdOn) && entry.wrongIdOn.length) {
      const item = wrong.get(key) || wrong.set(key, { key, title: baseTitle(entry.title) || "Unknown title", season: entry.season ?? null, episode: entry.episode ?? null, servers: [] }).get(key);
      for (const server of entry.wrongIdOn) if (!item.servers.includes(server)) item.servers.push(server);
      continue;
    }
    const group = byTitle.get(key) || byTitle.set(key, { key, title: baseTitle(entry.title) || "Unknown title", season: entry.season ?? null, episode: entry.episode ?? null, servers: [], causes: new Set(), rows: 0 }).get(key);
    group.rows += 1;
    const server = entry.connectionId || entry.provider || "";
    if (server && !group.servers.includes(server)) group.servers.push(server);
    for (const cause of causesOf(entry)) group.causes.add(cause);
  }
  const titles = [...byTitle.values()].sort((a, b) => a.key.localeCompare(b.key)).map((group) => {
    const plektRecords = plektIndex.get(group.key)?.size || 0;
    const causes = [...group.causes];
    return { ...group, servers: group.servers.sort(), causes, plektRecords, ...describeTitleCauses(causes, { title: group.title, plektRecords }) };
  });
  const wrongIds = [...wrong.values()].sort((a, b) => a.key.localeCompare(b.key)).map((item) => ({ ...item, servers: item.servers.sort() }));
  return { count: titles.length, titles: titles.slice(0, cap), wrongIds: wrongIds.slice(0, cap) };
}

// ---- read-only title lists (reporting only; no count or write decision reads them) ----
// "Not on server": missing_item is counted but never in the per-row sample, so its titles are kept here,
// up to MAX_STORED_UNRESOLVED per server (a few dozen bytes per title). Counts stay complete in the summary.
export function notOnServerSample(list = [], cap = MAX_STORED_UNRESOLVED) {
  const perServer = new Map();
  const sample = [];
  for (const entry of list) {
    if (entry?.reason !== "missing_item") continue;
    const server = entry.connectionId || "";
    const used = perServer.get(server) || 0;
    if (used >= cap) continue;
    perServer.set(server, used + 1);
    sample.push({ connectionId: server, title: entry.title || "", season: entry.season ?? null, episode: entry.episode ?? null });
  }
  return sample;
}

// Why a tracker reported an ID mismatch: a shared ID disagrees on another namespace ("contradicts"), or the
// tracker's own review list holds the title ("tracker_review").
export function idMismatchCauseCounts(list = []) {
  const counts = {};
  for (const entry of list) {
    if (!isIdMismatch(entry)) continue;
    const tracker = entry.provider || entry.connectionId || "";
    const byCause = counts[tracker] || (counts[tracker] = {});
    const cause = entry.cause || "contradicts";
    byCause[cause] = (byCause[cause] || 0) + 1;
  }
  return counts;
}

/** Tracker ID mismatches per tracker (complete counts); their rows stay in the stored per-row sample. */
export function idMismatchCounts(list = []) {
  const counts = {};
  for (const entry of list) if (isIdMismatch(entry)) counts[entry.provider || entry.connectionId || ""] = (counts[entry.provider || entry.connectionId || ""] || 0) + 1;
  return counts;
}
