import { fetchPlexMetadataItem } from "./plexClient.js";
import { fetchPlexWithRefresh } from "./plexFetch.js";

// Writing IMDb/TMDB/TVDB IDs onto one Plex movie (Push out, `push_ids`). Plex has no call that sets an external ID
// directly: its own Fix Match (`PUT /library/metadata/:id/match?guid=`) re-matches the item to a Plex agent guid, and the
// IDs follow from that guid. So the write is only made to a Plex candidate whose own IDs equal the approved ones, and
// the caller reads the item's Guids back afterwards.
//
//   plexIdsFromItem(item)                            Guids of a Plex item as { imdb, tmdb, tvdb } (lower case)
//   listPlexMatchCandidates(config, ratingKey, ...)  GET  /library/metadata/:id/matches  (read only)
//   fetchPlexCandidateIds(config, candidate)         GET  the candidate's metadata Guids (read only)
//   writePlexIds(config, ratingKey, ids, ...)        the one candidate that agrees, then PUT /library/metadata/:id/match
//
// Not verified against a live Plex server (see docs/scheduled-sync.md); every call takes an injectable `fetchImpl`.

const MOVIE_AGENT = "tv.plex.agents.movie";
const METADATA_HOST = "https://metadata.provider.plex.tv";
const MAX_CANDIDATES = 8;
const clean = (value) => String(value ?? "").trim();
const trim = (value) => clean(value).replace(/\/+$/, "");

export function plexIdsFromItem(item = {}) {
  const ids = {};
  for (const entry of Array.isArray(item?.Guid) ? item.Guid : []) {
    const match = clean(typeof entry === "string" ? entry : entry?.id).match(/^(imdb|tmdb|tvdb):\/\/(.+)$/i);
    if (match && !ids[match[1].toLowerCase()]) ids[match[1].toLowerCase()] = match[2].trim().toLowerCase();
  }
  return ids;
}

/** Wanted IDs the item does not hold yet (a held ID that differs counts as missing). */
export function missingPlexIds(have = {}, wanted = {}) {
  return ["imdb", "tmdb", "tvdb"].filter((name) => clean(wanted[name]) && clean(have[name]).toLowerCase() !== clean(wanted[name]).toLowerCase());
}

export async function listPlexMatchCandidates(config, ratingKey, { title = "", year = null, fetchImpl = fetchPlexWithRefresh, lane = "interactive" } = {}) {
  const url = new URL(`${trim(config.baseUrl)}/library/metadata/${encodeURIComponent(ratingKey)}/matches`);
  url.searchParams.set("manual", "1");
  url.searchParams.set("agent", MOVIE_AGENT);
  if (clean(title)) url.searchParams.set("title", clean(title));
  if (year) url.searchParams.set("year", String(year));
  const response = await fetchImpl(config, url, { lane });
  if (!response.ok) throw new Error(`Plex match lookup failed with status ${response.status} for ratingKey ${ratingKey}`);
  const body = await response.json();
  return (body?.MediaContainer?.SearchResult || []).map((entry) => ({ guid: clean(entry.guid), name: clean(entry.name), year: Number(entry.year) || null }))
    .filter((entry) => entry.guid);
}

export async function fetchPlexCandidateIds(config, candidate, { fetchImpl = fetchPlexWithRefresh, lane = "interactive" } = {}) {
  const tail = clean(candidate.guid).replace(/^plex:\/\/movie\//, "");
  if (!tail) return {};
  const url = new URL(`${METADATA_HOST}/library/metadata/${encodeURIComponent(tail)}`);
  url.searchParams.set("includeGuids", "1");
  const response = await fetchImpl(config, url, { lane });
  if (!response.ok) return {};
  const body = await response.json();
  return plexIdsFromItem(body?.MediaContainer?.Metadata?.[0]);
}

export const sameServerIds = (left, right) => !missingPlexIds(left, right).length && !missingPlexIds(right, left).length;

const agrees = (ids, wanted) => ["imdb", "tmdb", "tvdb"].some((name) => clean(wanted[name])) && !missingPlexIds(ids, wanted).length;

/**
 * The Plex candidates whose own IDs agree with the approved ones (read only). Exactly one is needed to write.
 * `year` narrows the list to one year either side, the way Plex's own picker does.
 */
export async function findAgreeingPlexCandidates(config, ratingKey, wanted, { title = "", year = null, ...options } = {}) {
  const all = await listPlexMatchCandidates(config, ratingKey, { title, year, ...options });
  const near = all.filter((entry) => !year || !entry.year || Math.abs(entry.year - Number(year)) <= 1).slice(0, MAX_CANDIDATES);
  const found = [];
  for (const candidate of near) {
    const ids = await fetchPlexCandidateIds(config, candidate, options);
    if (agrees(ids, wanted)) found.push({ ...candidate, ids });
  }
  return { candidates: near.length, agreeing: found };
}

/**
 * Re-matches one Plex movie to the single candidate that carries the approved IDs. Refuses (and writes nothing) when the
 * item is gone, already holds the IDs, or no candidate or more than one candidate agrees. Returns { status, ... }.
 */
export async function writePlexIds(config, ratingKey, wanted, { title = "", year = null, expectedIds, beforeWrite, fetchImpl = fetchPlexWithRefresh, lane = "interactive", readItem = fetchPlexMetadataItem } = {}) {
  const item = await readItem(config, ratingKey, { lane });
  if (!item) return { platform: "plex", status: "not_found", itemId: String(ratingKey) };
  const before = plexIdsFromItem(item);
  const changed = { platform: "plex", status: "skipped", detail: "server_item_changed", itemId: String(ratingKey) };
  // The same rating key can be reused, and two unmatched movies can both have empty Guid lists.
  const expectedTitle = clean(title || item.title).toLowerCase();
  const expectedYear = clean(year || item.year);
  const wrongTarget = (row) => (row.ratingKey != null && String(row.ratingKey) !== String(ratingKey))
    || (row.type && row.type !== "movie")
    || clean(row.title).toLowerCase() !== expectedTitle || clean(row.year) !== expectedYear;
  if (wrongTarget(item)) return changed;
  if (!missingPlexIds(before, wanted).length) return { platform: "plex", status: "already_has_ids", itemId: String(ratingKey) };
  if (expectedIds && !sameServerIds(before, expectedIds)) return changed;
  if (expectedIds && !Object.keys(before).length && (!clean(title) || !clean(year))) return changed;
  const { candidates, agreeing } = await findAgreeingPlexCandidates(config, ratingKey, wanted, { title: title || item.title, year: year || item.year, fetchImpl, lane });
  if (agreeing.length !== 1) return { platform: "plex", status: "skipped", detail: agreeing.length ? "ambiguous_candidates" : "no_agreeing_candidate", candidates, itemId: String(ratingKey) };
  const [chosen] = agreeing;
  // Candidate lookups take multiple network round trips. Re-read the target before the PUT.
  const current = await readItem(config, ratingKey, { lane });
  if (!current || wrongTarget(current) || !sameServerIds(before, plexIdsFromItem(current)) || item.guid !== current.guid) return changed;
  const url = new URL(`${trim(config.baseUrl)}/library/metadata/${encodeURIComponent(ratingKey)}/match`);
  url.searchParams.set("guid", chosen.guid);
  url.searchParams.set("name", chosen.name);
  if (chosen.year) url.searchParams.set("year", String(chosen.year));
  beforeWrite?.();
  const response = await fetchImpl(config, url, { method: "PUT", lane });
  if (!response.ok) throw new Error(`Plex match write failed with status ${response.status} for ratingKey ${ratingKey}`);
  return { platform: "plex", status: "fulfilled", itemId: String(ratingKey), matchedTo: chosen.guid, httpStatus: response.status };
}
