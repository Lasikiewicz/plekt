// Which Companion plays become watches (docs/companion.md, "Which plays become
// watches"). Pure: no database and no clock. The recorder calls this inside its
// saving transaction, so the answer is still true when the watch is written.
const MINUTE = 60_000;
const DAY = 86_400_000;
export const SAME_PLAY_MS = 10 * MINUTE;
// With no runtime, a gap up to this may still be the start and the end of one viewing.
export const UNKNOWN_RUNTIME_MS = 180 * MINUTE;
export const CURRENT_WATCH_MS = 3 * DAY;
// The same title is rarely watched twice this close together, so the user is asked.
export const TOO_SOON_MS = DAY;
// "About as long as the title" for a Netflix session. A normal session is as long as
// the position reached, faster playback is shorter and pauses make it longer.
export const FULL_SESSION = { least: 0.75, most: 2 };

const formatters = new Map();
export function localDay(time, timeZone) {
  const key = timeZone || "";
  if (!formatters.has(key)) formatters.set(key, new Intl.DateTimeFormat("en-CA", { ...(timeZone ? { timeZone } : {}), year: "numeric", month: "2-digit", day: "2-digit" }));
  const parts = Object.fromEntries(formatters.get(key).formatToParts(time).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const utcDay = (time) => new Date(time).toISOString().slice(0, 10);
const gap = (a, b) => Math.abs(a - b);

/** Rows within ten minutes of each other are one viewing written down twice. */
function viewings(watches) {
  const groups = [];
  for (const watch of [...watches].sort((a, b) => a.at - b.at)) {
    const last = groups.at(-1);
    if (last && watch.at - last.at(-1).at <= SAME_PLAY_MS) last.push(watch);
    else groups.push([watch]);
  }
  return groups;
}

/**
 * Compares a play with the stored watches. Returns { ids } for the same play, with the
 * rows it now claims, { unsure: true } when the user has to say, or null for a new play.
 * A row another play has claimed can only be that play. `closeOnly` is for an item the
 * user has already called a separate play: only the same ten minutes still count.
 */
export function samePlay({ at, timeZone, runtimeMs }, watches, closeOnly = false) {
  const companion = watches.find((watch) => watch.companionAt !== null && gap(watch.companionAt, at) <= SAME_PLAY_MS);
  if (companion) return { ids: companion.link ? [] : [companion.id] };
  const free = watches.filter((watch) => watch.companionAt === null);
  const exact = viewings(free.filter((watch) => !watch.dayOnly));
  const away = (group) => Math.min(...group.map((watch) => gap(watch.at, at)));
  const close = exact.find((group) => away(group) <= SAME_PLAY_MS);
  if (close) return { ids: close.map((watch) => watch.id) };
  if (closeOnly) return null;
  const reach = runtimeMs ? runtimeMs + SAME_PLAY_MS : UNKNOWN_RUNTIME_MS;
  const day = localDay(at, timeZone);
  const possible = exact.filter((group) => away(group) <= reach);
  const sameDay = free.filter((watch) => watch.dayOnly && utcDay(watch.at) === day).map((watch) => [watch]);
  if (!possible.length && !sameDay.length) return null;
  const answers = [...possible, ...sameDay];
  if (answers.length > 1 || (possible.length && !runtimeMs)) return { unsure: true };
  return { ids: answers[0].map((watch) => watch.id) };
}

export function isFullSession(sessionMs, runtimeMs) {
  return sessionMs !== null && runtimeMs > 0 && sessionMs >= runtimeMs * FULL_SESSION.least && sessionMs <= runtimeMs * FULL_SESSION.most;
}

/**
 * Judges one film or episode. `play` is what the service reported, `stored` what Plekt
 * holds (titleRows.js) and `approved` the review reasons the user has already answered.
 */
export function judgePlay(play, stored, approved = new Set()) {
  const found = samePlay(play, stored.watches, approved.has("duplicate"));
  if (found?.ids) return { result: "same", ids: found.ids };

  // A play from before the user removed the title, or one that was already waiting then, changes nothing.
  const unwatchedAt = Math.max(0, ...stored.unwatches.map((unwatch) => unwatch.at));
  for (const [reason, time] of [["unwatched", unwatchedAt], ["deleted", stored.deletedAt]]) {
    if (time && (play.at <= time || play.arrivedAt <= time)) return { result: "ignored", reason };
  }
  const deleted = stored.deletedWatches.filter((row) => play.at <= row.deleted_at)
    .map((row) => ({ id: row.id, at: row.watched_at, link: null, companionAt: null, dayOnly: row.watched_at % DAY === DAY / 2 }));
  if (samePlay(play, deleted)?.ids) return { result: "ignored", reason: "deleted" };

  if (found?.unsure) return { result: "review", reason: "duplicate" };

  // A later listing of the same title in the same service says nothing about this earlier one.
  const earlier = stored.watches.filter((watch) => !(watch.link && watch.link.service === play.service && watch.link.service_item_id === play.serviceItemId && watch.link.listed_at > play.listedAt));
  const removed = Boolean(unwatchedAt || stored.deletedAt) && !stored.watches.length;
  if ((earlier.length || removed) && !approved.has("repeat")) {
    // Netflix moves the date when a finished title is opened for seconds. Prime Video starts a finished title again from zero.
    const reopened = play.service === "netflix" && !isFullSession(play.sessionMs, play.itemRuntimeMs);
    if (reopened || (removed && play.listedBefore)) return { result: "review", reason: "repeat" };
  }
  // Either answer above already says that this is a play of its own. A row that holds
  // only a day was compared by its day.
  const tooSoon = (watch) => (watch.companionAt === null
    ? !watch.dayOnly && gap(watch.at, play.at) <= TOO_SOON_MS
    : gap(watch.companionAt, play.at) <= TOO_SOON_MS);
  if (!approved.has("duplicate") && !approved.has("repeat") && stored.watches.some(tooSoon)) return { result: "review", reason: "duplicate" };
  return {
    result: "new",
    repeat: stored.watches.length > 0,
    newest: stored.watches.every((watch) => watch.at < play.at),
    // Partly watched again since: the play joins the history and the position stays (Decision 75).
    historyOnly: stored.partlyWatchedAt > play.at + (play.sessionMs || 0),
  };
}
