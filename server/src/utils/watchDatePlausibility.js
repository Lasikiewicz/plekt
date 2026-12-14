// One place for the "is this watch date believable?" rule (decision 74). A watch date that is
// really a library fallback (the title's release day, January 1 of its release year, or a
// generic placeholder) is never written automatically: every ingestion path sends it to
// Manual Review instead, and a person approves it later.

const DAY_MS = 86_400_000;

function parseTime(value) {
  if (value == null || value === "") return NaN;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : NaN;
}

function dayOf(ms) {
  return Math.floor(ms / DAY_MS);
}

function yearOf(releaseDate, releaseYear) {
  const explicit = Number.parseInt(String(releaseYear ?? ""), 10);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const release = parseTime(releaseDate);
  return Number.isFinite(release) ? new Date(release).getUTCFullYear() : NaN;
}

/**
 * Why a watch date is implausible, or "" when it is acceptable. Pure.
 * `observed: true` marks a timestamp a server really reported (not a fallback): a play on the release
 * day itself is then normal, so release_day only counts at exactly midnight UTC (a date-only value).
 * Reasons: unparseable, earlier_than_release, release_day, release_year_placeholder, placeholder.
 */
export function implausibleWatchDateReason(watchedAt, releaseDate = "", releaseYear = null, { observed = false } = {}) {
  const watched = parseTime(watchedAt);
  if (!Number.isFinite(watched)) return "unparseable";
  const release = parseTime(releaseDate);
  const year = yearOf(releaseDate, releaseYear);
  const when = new Date(watched);
  const isJanFirst = when.getUTCMonth() === 0 && when.getUTCDate() === 1;
  if (Number.isFinite(release)) {
    if (dayOf(watched) < dayOf(release)) return "earlier_than_release";
    if (dayOf(watched) === dayOf(release) && (!observed || watched % DAY_MS === 0)) return "release_day";
  }
  if (isJanFirst && Number.isFinite(year) && when.getUTCFullYear() === year) return "release_year_placeholder";
  // A midnight-UTC January 1 (or the Unix epoch) that matches no release year is a placeholder
  // some servers stamp on items with no real play date.
  if (watched === 0 || (isJanFirst && watched % DAY_MS === 0)) return "placeholder";
  return "";
}

export function isImplausibleWatchDate(watchedAt, releaseDate = "", releaseYear = null, options = {}) {
  return implausibleWatchDateReason(watchedAt, releaseDate, releaseYear, options) !== "";
}

export const IMPLAUSIBLE_DATE_REVIEW_NOTE = "The watch date matches the title's release date or a placeholder, so it needs a person to confirm it.";
