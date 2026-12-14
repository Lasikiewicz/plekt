import { fetchTraktWatchedPage } from "./trackers/traktClient.js";
import { readSimklSnapshot } from "./trackers/simkl.js";

// Strict, fail-closed reads of a tracker's watched history for the Full Sync wizard. A read is either
// provably complete or it throws TRACKER_READ_INCOMPLETE: the caller then excludes that tracker and never
// treats the missing data as an empty history (an empty read would plan every Plekt watch as "missing").
//
// Only watched state is read: an item is present when the tracker holds any play of it. Dates, play counts
// and rewatches are deliberately ignored.

export const TRACKER_READ_INCOMPLETE = "TRACKER_READ_INCOMPLETE";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// Quota that resets in hours or days is never waited out inside a background job.
const NO_RETRY_CODES = new Set(["SIMKL_DAILY_LIMIT", "SIMKL_APP_LIMIT", "SIMKL_QUOTA_RESERVE", "SIMKL_QUOTA_UNKNOWN", "SIMKL_REQUEST_BUDGET"]);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const incomplete = (message, cause) => Object.assign(new Error(message), { code: TRACKER_READ_INCOMPLETE, status: 409, ...(cause ? { cause } : {}) });

export function backoffDelayMs(error, attempt, { baseMs = 1000, maxMs = 60_000 } = {}) {
  const retryAfter = Number(error?.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.max(10, retryAfter * 1000);
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
}

/**
 * Runs one request, retrying a rate limit (429) or transient failure with backoff that honours Retry-After.
 * A wait longer than `maxWaitMs`, an exhausted attempt budget or a daily quota stop throws the original error.
 */
export async function withTrackerBackoff(operation, { sleep = defaultSleep, maxAttempts = 5, maxWaitMs = 120_000, baseMs = 1000, onRetry = () => {} } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const retryable = (RETRYABLE_STATUS.has(Number(error?.status)) || error?.code === "UPSTREAM_TIMEOUT") && !NO_RETRY_CODES.has(error?.code);
      if (!retryable || attempt + 1 >= maxAttempts) throw error;
      const delay = backoffDelayMs(error, attempt, { baseMs, maxMs: maxWaitMs });
      if (delay > maxWaitMs) throw error;
      onRetry({ attempt: attempt + 1, delayMs: delay, status: error?.status, code: error?.code });
      await sleep(delay);
    }
  }
}

const idValue = (namespace, value) => {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text || text === "0" || text === "null") return "";
  if (namespace === "imdb") return /^tt\d+$/.test(text) ? text : "";
  return /^\d+$/.test(text) ? String(Number(text)) : "";
};

// Verified ids only: imdb, tmdb, tvdb plus the tracker's own id. Anything else is dropped.
export function cleanTrackerIds(ids = {}) {
  const out = {};
  for (const namespace of ["imdb", "tmdb", "tvdb", "trakt", "simkl"]) {
    const value = idValue(namespace, ids?.[namespace]);
    if (value) out[namespace] = value;
  }
  return out;
}

const MAX_PAGES = 10_000;

/**
 * Every page of one Trakt watched list. Proven complete only when the pagination headers are present and
 * consistent across pages, every page is an array, no row repeats and the row total equals the reported
 * item count. A missing header, a short page or any inconsistency means the tracker is excluded.
 */
export async function readTraktWatchedList(connection, type, { fetchPage = fetchTraktWatchedPage, sleep, limit = 250, log = () => {}, maxAttempts, maxWaitMs } = {}) {
  const rows = [];
  let pageCount = null;
  let itemCount = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await withTrackerBackoff(() => fetchPage(connection, type, page, { limit }), {
      sleep, maxAttempts, maxWaitMs, onRetry: (info) => log(`Trakt ${type} page ${page} backing off ${info.delayMs} ms (HTTP ${info.status || info.code})`),
    });
    if (!result || !Array.isArray(result.data)) throw incomplete(`Trakt returned an invalid ${type} watched page ${page}`);
    if (result.page && Number(result.page) !== page) throw incomplete(`Trakt returned page ${result.page} when page ${page} was requested`);
    const reportedPages = Number(result.pageCount) || 0;
    const reportedItems = Number(result.itemCount) || 0;
    if (pageCount === null) { pageCount = reportedPages; itemCount = reportedItems; }
    else if (reportedPages !== pageCount || (reportedItems && itemCount && reportedItems !== itemCount)) throw incomplete(`Trakt ${type} watched list changed while it was being read`);
    rows.push(...result.data);
    if (!pageCount) {
      // No page count: only an explicitly empty list is complete.
      if (page === 1 && !result.data.length && !itemCount) return [];
      throw incomplete(`Trakt did not report a page count for its ${type} watched list`);
    }
    if (page >= pageCount) break;
    if (!result.data.length) throw incomplete(`Trakt ${type} watched list ended at page ${page} of ${pageCount}`);
    if (page === MAX_PAGES) throw incomplete(`Trakt ${type} watched list exceeded the pagination safety limit`);
  }
  if (itemCount && rows.length !== itemCount) throw incomplete(`Trakt ${type} watched list returned ${rows.length} of ${itemCount} items`);
  return rows;
}

/**
 * Trakt's full watched state as presence entries: { type, ids, season?, episode? }. Movies carry their own
 * ids; episodes carry only the SHOW ids plus season and episode numbers (Trakt reports no episode ids here,
 * and episode-scope ids are never compared with series ids). Rows without a usable id are counted, not guessed.
 */
export async function readTraktWatched(connection, options = {}) {
  const [movies, shows] = await Promise.all([
    readTraktWatchedList(connection, "movies", options),
    readTraktWatchedList(connection, "shows", options),
  ]);
  const entries = [];
  let unidentified = 0;
  const seen = new Set();
  for (const row of movies) {
    const ids = cleanTrackerIds(row?.movie?.ids);
    if (!Object.keys(ids).length) { unidentified += 1; continue; }
    const key = `m:${ids.trakt || JSON.stringify(ids)}`;
    if (seen.has(key)) throw incomplete("Trakt returned the same movie twice in its watched list");
    seen.add(key);
    entries.push({ type: "movie", ids });
  }
  for (const row of shows) {
    if (!Array.isArray(row?.seasons)) throw incomplete("Trakt watched-show response did not include season progress");
    const ids = cleanTrackerIds(row?.show?.ids);
    if (!Object.keys(ids).length) { unidentified += 1; continue; }
    const key = `s:${ids.trakt || JSON.stringify(ids)}`;
    if (seen.has(key)) throw incomplete("Trakt returned the same show twice in its watched list");
    seen.add(key);
    for (const season of row.seasons) {
      if (!Array.isArray(season?.episodes) || !Number.isInteger(Number(season.number))) throw incomplete("Trakt watched-show season data was malformed");
      for (const episode of season.episodes) {
        if (!Number.isInteger(Number(episode?.number))) throw incomplete("Trakt watched-show episode data was malformed");
        entries.push({ type: "episode", ids, season: Number(season.number), episode: Number(episode.number) });
      }
    }
  }
  return { provider: "trakt", complete: true, entries, unidentified, uncertain: [] };
}

/**
 * Simkl's full watched state. The existing snapshot reader rejects any partition it cannot prove complete;
 * this adds the explicit completeness flag. Items Simkl itself marks ambiguous (anime numbering, specials,
 * partial episode coverage, a rating that may have manufactured a completed movie) are returned as
 * `uncertain` so the diff reports them unresolved instead of guessing they are absent.
 */
export async function readSimklWatched(connection, { readSnapshot = readSimklSnapshot, sleep, log = () => {}, maxAttempts, maxWaitMs } = {}) {
  const snapshot = await withTrackerBackoff(() => readSnapshot(connection, { trigger: "user" }), {
    sleep, maxAttempts, maxWaitMs, onRetry: (info) => log(`Simkl read backing off ${info.delayMs} ms (HTTP ${info.status || info.code})`),
  });
  if (!snapshot || snapshot.complete !== true || !Array.isArray(snapshot.watched)) throw incomplete("Simkl did not return a complete watched snapshot");
  const entries = [];
  const seen = new Set();
  for (const item of snapshot.watched) {
    const media = item?.media || {};
    const ids = cleanTrackerIds(media.ids);
    const type = media.type || media.mediaType;
    if (!Object.keys(ids).length || !["movie", "episode"].includes(type)) continue;
    if (type === "episode" && (!Number.isInteger(media.season) || !Number.isInteger(media.episode))) continue;
    const key = `${type}:${JSON.stringify(ids)}:${media.season ?? ""}:${media.episode ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(type === "episode" ? { type, ids, season: media.season, episode: media.episode } : { type, ids });
  }
  const uncertain = [];
  for (const review of snapshot.review || []) {
    const media = review?.media || {};
    const ids = cleanTrackerIds(media.ids);
    const type = media.type || media.mediaType;
    if (Object.keys(ids).length && ["movie", "episode", "show"].includes(type)) uncertain.push({ type: type === "movie" ? "movie" : "show", ids, reason: review.reason || "tracker_ambiguous" });
  }
  return { provider: "simkl", complete: true, entries, unidentified: 0, uncertain };
}
