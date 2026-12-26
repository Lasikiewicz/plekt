import { implausibleWatchDateReason } from "../watchDatePlausibility.js";

// Why an item waits for the user. Pure. The first group is decided by what the
// service reported, the second by the match and the last by the watches Plekt already holds.
export const REPORTED_REASONS = ["progress", "type"];
// Found when the item was about to become a watch. "save" is a watch Plekt could not write.
export const SAVE_REASONS = ["duplicate", "repeat", "save"];
// The stored watch time of an item the service gave no date for.
export const NO_DATE = 0;
const DAY = 86_400_000;
const FUTURE_ALLOWANCE = 10 * 60_000;

const releaseDates = (match) => (match.mediaType === "movie" ? [match.releaseDate] : (match.episodes || []).map((episode) => episode.airDate));

/**
 * Why a watch time needs a look, or "". The rule is the shared one (Decision 74) for
 * exact, reported times: one day early is a time zone, and 1 January is only a
 * placeholder at exactly midnight UTC.
 */
export function companionDateProblem(watchedAt, match, now = Date.now(), service) {
  if (watchedAt === NO_DATE) return "missing";
  if (watchedAt > now + FUTURE_ALLOWANCE) return "future";
  // Once matched, Netflix's playback timestamp is stronger evidence than a catalogue date.
  if (service === "netflix" && match) return "";
  for (const release of match ? releaseDates(match) : [""]) {
    const reason = implausibleWatchDateReason(new Date(watchedAt), release, null, { observed: true });
    const dayEarly = reason === "earlier_than_release" && watchedAt >= Date.parse(release) - DAY;
    const realNewYear = reason === "release_year_placeholder" && watchedAt % DAY !== 0;
    if (reason && !dayEarly && !realNewYear) return reason;
  }
  return "";
}

export function reviewReasons({ reported, match, watchedAt, now, service }) {
  return [
    ...(match ? [] : ["match"]),
    ...(companionDateProblem(watchedAt, match, now, service) ? ["date"] : []),
    ...REPORTED_REASONS.filter((reason) => reported.includes(reason)),
  ];
}
