import { plektStateOf } from "./syncWizardPullIn.js";
import { isImportDayDate } from "./unknownWatchDate.js";
import { implausibleWatchDateReason } from "./watchDatePlausibility.js";

// Which of Plekt's stored watch dates may be sent. One rule for trackers (syncWizardTrackerDiff.js) and media servers
// (syncWizardPushOut.js): placeholders and import-day dates are not real plays, and a title without a real date
// follows the setup choice "When a watch date is not known".

// A Plekt watch time trackers and media servers may be sent: a real timestamp that is not a placeholder (1 January of the
// release year, a midnight 1 January, the epoch) and not before the title's release when one is known.
// Placeholders reach Plekt from some imports (Futurama S02E20 was stored as 1999-01-01), so they never set
// a sent date, earliest or newest.
// releaseDate is the title's air or release date when known ("" when not). Observed plays on the air day are
// normal, so only a date before release or a placeholder is rejected.
// A play dated before the release (or on its day, at midnight) cannot be real, so it is clamped to the release
// day rather than dropped: the earliest date is never earlier than the release.
function usableWatchTime(record, releaseDate = "") {
  const time = Date.parse(record.media?.watched_at || "");
  if (!Number.isFinite(time) || time <= 0) return 0;
  // A date that is only the day the history was imported is not a known play date.
  if (isImportDayDate(record.media)) return 0;
  const reason = implausibleWatchDateReason(new Date(time).toISOString(), releaseDate, null, { observed: true });
  if (reason === "earlier_than_release" || reason === "release_day") {
    const release = Date.parse(`${String(releaseDate).slice(0, 10)}T00:00:00.000Z`);
    return Number.isFinite(release) ? release : 0;
  }
  return reason ? 0 : time;
}

const watchRecords = (records) => records.filter((record) => record.source === "plekt" && record.state === "watched" && ["history", "playstate"].includes(record.kind));

// The newest watched date Plekt stores for a group, believable or not. Only for telling "no date at all" from "a date
// that is a placeholder", and as the Full Sync wizard's last resort; sent dates come from newestUsableWatchedAt.
export function plektWatchedAt(records) {
  let newest = 0;
  for (const record of watchRecords(records)) newest = Math.max(newest, Date.parse(record.media?.watched_at || "") || 0);
  return newest > 0 ? new Date(newest).toISOString() : "";
}

// Plekt's earliest usable watched date for a group (the tracker connection's prefer-earliest setting picks it).
export function plektFirstWatchedAt(records, releaseDate = "") {
  let first = 0;
  for (const record of watchRecords(records)) {
    const time = usableWatchTime(record, releaseDate);
    if (time && (!first || time < first)) first = time;
  }
  return first ? new Date(first).toISOString() : "";
}

// Newest usable watched date, and whether the group has any watched date at all (so a placeholder-only title
// is reported as implausible rather than undated).
export function newestUsableWatchedAt(records, releaseDate = "") {
  let newest = 0;
  for (const record of watchRecords(records)) newest = Math.max(newest, usableWatchTime(record, releaseDate));
  return newest ? new Date(newest).toISOString() : "";
}

const SHOW_TOKEN_NAMESPACES = ["imdb", "tmdb", "tvdb"];
const showTokensOf = (ids = {}) => SHOW_TOKEN_NAMESPACES.filter((namespace) => ids[namespace]).map((namespace) => `${namespace}:${String(ids[namespace]).toLowerCase()}`);

/**
 * The date an unknown watch date is replaced with, per the setup choice. "release_date" uses the title's release
 * or air date; "neighbour_episode" lets an episode borrow the date of the nearest earlier (then later) watched
 * episode of the same show that has a known date, and otherwise uses the air date. Returns null when the policy
 * has nothing to offer, so the title stays held.
 */
export function makeUnknownDateFallback(groups, releaseDateOf, policy) {
  const position = (season, episode) => Number(season) * 100000 + Number(episode);
  const byShow = new Map();
  if (policy === "neighbour_episode") {
    for (const group of groups) {
      if (group.type !== "episode" || plektStateOf(group.records) !== "watched") continue;
      const at = Date.parse(newestUsableWatchedAt(group.records, releaseDateOf(group) || ""));
      if (!Number.isFinite(at) || at <= 0) continue;
      for (const token of showTokensOf(group.ids)) (byShow.get(token) || byShow.set(token, []).get(token)).push({ pos: position(group.season, group.episode), at });
    }
  }
  return (group, releaseDate) => {
    if (policy === "neighbour_episode" && group.type === "episode") {
      const mine = position(group.season, group.episode);
      const neighbours = [...new Set(showTokensOf(group.ids).flatMap((token) => byShow.get(token) || []))].filter((entry) => entry.pos !== mine);
      const before = neighbours.filter((entry) => entry.pos < mine).sort((a, b) => b.pos - a.pos)[0];
      if (before) return { at: new Date(before.at).toISOString(), source: "preceding_episode" };
      const after = neighbours.filter((entry) => entry.pos > mine).sort((a, b) => a.pos - b.pos)[0];
      if (after) return { at: new Date(after.at).toISOString(), source: "following_episode" };
    }
    const released = Date.parse(`${String(releaseDate || "").slice(0, 10)}T00:00:00.000Z`);
    return Number.isFinite(released) && released > 0 ? { at: new Date(released).toISOString(), source: "release_date" } : null;
  };
}
