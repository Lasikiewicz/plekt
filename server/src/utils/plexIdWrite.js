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
const MAX_CANDIDATES = 20;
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

/**
 * Movie IDs Plex must carry to satisfy `wanted`: IMDb/TMDB when any is wanted (movie TVDB IDs on Plex are sparse),
 * still rejecting a conflicting TVDB ID when both carry one. Falls back to TVDB only when no IMDb/TMDB is wanted.
 */
export function missingPlexMovieIds(have = {}, wanted = {}) {
  const hasCore = ["imdb", "tmdb"].some((name) => clean(wanted[name]));
  if (!hasCore) return missingPlexIds(have, wanted);
  const missing = ["imdb", "tmdb"].filter((name) => clean(wanted[name]) && clean(have[name]).toLowerCase() !== clean(wanted[name]).toLowerCase());
  if (clean(wanted.tvdb) && clean(have.tvdb) && clean(have.tvdb).toLowerCase() !== clean(wanted.tvdb).toLowerCase()) missing.push("tvdb");
  return missing;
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

const agrees = (ids, wanted) => ["imdb", "tmdb", "tvdb"].some((name) => clean(wanted[name])) && !missingPlexMovieIds(ids, wanted).length;

/**
 * The Plex candidates whose own IDs agree with the approved ones (read only). Exactly one is needed to write.
 * Searches title+year first, then falls back to direct IMDb/TMDB ID queries and an unyeared title scan when ambiguous
 * titles (such as remakes or festival-year offsets) push the real match out of the initial filtered slice.
 */
export async function findAgreeingPlexCandidates(config, ratingKey, wanted, { title = "", year = null, searchTitle = "", searchYear = null, ...options } = {}) {
  const queryTitle = clean(searchTitle) || clean(title);
  const queryYear = searchYear ?? year;
  const checked = new Map();
  const inspect = async (list, nearYear = null) => {
    const near = (nearYear ? list.filter((entry) => !entry.year || Math.abs(entry.year - Number(nearYear)) <= 1) : list).slice(0, MAX_CANDIDATES);
    for (const candidate of near) {
      if (checked.has(candidate.guid)) continue;
      const ids = await fetchPlexCandidateIds(config, candidate, options);
      checked.set(candidate.guid, { candidate, ok: agrees(ids, wanted), ids });
    }
    return near.length;
  };
  const agreeing = () => [...checked.values()].filter((entry) => entry.ok).map((entry) => ({ ...entry.candidate, ids: entry.ids }));

  const firstCount = await inspect(await listPlexMatchCandidates(config, ratingKey, { title: queryTitle, year: queryYear, ...options }), queryYear);
  if (agreeing().length) return { candidates: checked.size, agreeing: agreeing() };

  // Fallback queries: Plex's /matches accepts `imdb-tt...` and `tmdb-...` directly and ignores year skew.
  const idQueries = [clean(wanted.imdb) ? `imdb-${clean(wanted.imdb)}` : "", clean(wanted.tmdb) ? `tmdb-${clean(wanted.tmdb)}` : ""].filter(Boolean);
  for (const idQuery of idQueries) {
    await inspect(await listPlexMatchCandidates(config, ratingKey, { title: idQuery, year: null, ...options }), null);
    if (agreeing().length) return { candidates: checked.size, agreeing: agreeing() };
  }
  if (queryYear && queryTitle) {
    await inspect(await listPlexMatchCandidates(config, ratingKey, { title: queryTitle, year: null, ...options }), null);
  }
  return { candidates: checked.size || firstCount, agreeing: agreeing() };
}

/**
 * Re-matches one Plex movie to the single candidate that carries the approved IDs. Refuses (and writes nothing) when the
 * item is gone, already holds the IDs, or no candidate or more than one candidate agrees. Returns { status, ... }.
 */
export async function writePlexIds(config, ratingKey, wanted, { title = "", year = null, searchTitle = "", searchYear = null, expectedIds, beforeWrite, fetchImpl = fetchPlexWithRefresh, lane = "interactive", readItem = fetchPlexMetadataItem } = {}) {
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
  if (!missingPlexMovieIds(before, wanted).length) return { platform: "plex", status: "already_has_ids", itemId: String(ratingKey) };
  if (expectedIds && !sameServerIds(before, expectedIds)) return changed;
  if (expectedIds && !Object.keys(before).length && (!clean(title) || !clean(year))) return changed;
  const { candidates, agreeing } = await findAgreeingPlexCandidates(config, ratingKey, wanted, { title: title || item.title, year: year || item.year, searchTitle: clean(searchTitle) || clean(title) || item.title, searchYear: searchYear ?? year ?? item.year, fetchImpl, lane });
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
