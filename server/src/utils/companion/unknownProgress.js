import { db } from "../../db.js";
import { yieldToEventLoop } from "../eventLoop.js";
import { createPerUserState } from "../perUserState.js";
import { getTmdbTitle } from "../tmdbGateway.js";
import { isProviderOutage } from "./errors.js";
import { companionRestoreActive } from "./restoreGate.js";
import { createRuntimeLookup } from "./runtimes.js";
import { importedMatchIsWatched } from "./titleRows.js";

// A first sync brings many old titles the service no longer has any progress for
// (docs/companion.md, "Unknown progress"). This settles the ones Plekt can answer, once
// nothing else is left for the job. The rest stay on the review page as one question.
const MINUTE = 60_000;
export const NEXT_EPISODE_MS = { least: 15 * MINUTE, most: 30 * 24 * 60 * MINUTE };
const CHUNK_MS = 5_000;
// How long the profile stayed with an episode before anything else was started, as a share of its runtime.
const STAYED = { least: 0.9, most: 1.3 };

const WAITING = `status = 'needs_review' AND reasons = '["progress"]' AND sync_class = 'first_sync' AND match_json IS NOT NULL`;
const selectWaiting = db.prepare(`SELECT id FROM companion_observations WHERE ${WAITING} AND id > ? ORDER BY id`);
const selectRow = db.prepare(`SELECT * FROM companion_observations WHERE id = ? AND ${WAITING}`);
const selectEpisodes = db.prepare(`SELECT service, profile_id, watched_at, match_json FROM companion_observations
  WHERE kind = 'episode' AND match_json IS NOT NULL AND status <> 'dismissed'`);
// Changes when an item arrives or gets a match, which is all that can give a new answer.
const readMark = db.prepare("SELECT COUNT(match_json) || ':' || COALESCE(MAX(id), 0) AS mark FROM companion_observations").pluck();
const selectNextStart = db.prepare("SELECT MIN(watched_at) FROM companion_observations WHERE service = @service AND profile_id = @profileId AND watched_at > @at").pluck();
const settle = db.prepare(`UPDATE companion_observations SET status = @status, reasons = @reasons, match_attempts = 0, retry_at = NULL,
  revision = revision + 1, updated_at = @now WHERE id = @id`);

const progress = createPerUserState(() => ({ mark: "", checking: "", after: 0 }));

const showKey = (row, match) => `${row.service}|${row.profile_id}|${match.tmdbId}`;
const follows = (last, first) => (first.season === last.season ? first.episode === last.episode + 1 : first.season === last.season + 1 && first.episode === 1);

/** True when the next episode was started long enough after `at` to have seen this one, and soon enough to be the same run. */
export function wentOn({ at, episodes }, plays) {
  const last = episodes.at(-1);
  return plays.some((play) => follows(last, play.episodes[0]) && play.at - at >= NEXT_EPISODE_MS.least && play.at - at <= NEXT_EPISODE_MS.most);
}

/** How many episodes right before this one were started in order, each within a month of the next. Stops at two. */
function ledUp({ at, episodes }, plays) {
  const before = (first, time) => plays.find((play) => follows(play.episodes.at(-1), first) && play.at <= time && time - play.at < NEXT_EPISODE_MS.most);
  const one = before(episodes[0], at);
  return one ? 1 + Number(Boolean(before(one.episodes[0], one.at))) : 0;
}

/**
 * True when the profile started nothing else while the episode ran, and either the episode ended a season that was
 * being watched in order, or something was started right after it in a show that is being watched.
 * `nextStart` is when the profile next started anything, `runtimeMs` how long the item runs.
 */
export function stayedToTheEnd(item, plays, { nextStart, runtimeMs, endsSeason }) {
  const stayed = runtimeMs > 0 ? (nextStart - item.at) / runtimeMs : 0;
  if (!(stayed >= STAYED.least)) return false;
  const before = ledUp(item, plays);
  if (endsSeason && before > 1) return true;
  const last = item.episodes.at(-1);
  const later = plays.some((play) => (play.episodes[0].season - last.season || play.episodes[0].episode - last.episode) > 0
    && play.at - item.at >= NEXT_EPISODE_MS.least && play.at - item.at < NEXT_EPISODE_MS.most);
  return stayed <= STAYED.most && (before > 0 || later);
}

function playsByShow() {
  const shows = new Map();
  for (const row of selectEpisodes.iterate()) {
    const match = JSON.parse(row.match_json);
    if (!match.episodes?.length) continue;
    const key = showKey(row, match);
    if (!shows.has(key)) shows.set(key, []);
    shows.get(key).push({ at: row.watched_at, episodes: match.episodes });
  }
  return shows;
}

const settleOne = db.transaction((id, shows, now, proven = false) => {
  const row = selectRow.get(id);
  if (!row || companionRestoreActive()) return "";
  const match = JSON.parse(row.match_json);
  if (importedMatchIsWatched(row, match)) {
    settle.run({ id, status: "ignored", reasons: '["watched"]', now });
    return "known";
  }
  if (!match.episodes?.length || !(proven || wentOn({ at: row.watched_at, episodes: match.episodes }, shows.get(showKey(row, match)) || []))) return "";
  // From here it is an ordinary finished play, and the recorder's own rules still apply.
  settle.run({ id, status: "matched", reasons: "[]", now });
  return "finished";
});

// Netflix gives the time a play started, Prime Video the time it ended, so only Netflix says how long somebody stayed.
async function proves(id, shows, runtimesOf) {
  const row = selectRow.get(id);
  if (row?.service !== "netflix" || row.kind !== "episode") return false;
  const match = JSON.parse(row.match_json);
  const nextStart = selectNextStart.get({ service: row.service, profileId: row.profile_id, at: row.watched_at + 1000 });
  if (!match.episodes?.length || !nextStart) return false;
  const { runtimes, endsSeason } = await runtimesOf(match);
  const runtimeMs = runtimes.every(Boolean) ? runtimes.reduce((sum, value) => sum + value, 0) : 0;
  return stayedToTheEnd({ at: row.watched_at, episodes: match.episodes }, shows.get(showKey(row, match)) || [], { nextStart, runtimeMs, endsSeason });
}

export function unknownProgressDue() {
  return readMark.get() !== progress().mark && Boolean(selectWaiting.get(0));
}

export async function runUnknownProgressChunk({ isCancelled = async () => false, clock = Date.now, settleBudgetMs = CHUNK_MS, ...metadata } = {}) {
  const result = { known: 0, finished: 0, more: false };
  const stopped = async () => companionRestoreActive() || await isCancelled();
  if (!unknownProgressDue() || await stopped()) return result;
  const state = progress();
  const mark = readMark.get();
  if (state.checking !== mark) Object.assign(state, { checking: mark, after: 0 });
  const shows = playsByShow();
  const runtimesOf = createRuntimeLookup({ getDetails: getTmdbTitle, ...metadata });
  let reachable = true;
  const startedAt = clock();
  for (const { id } of selectWaiting.all(state.after)) {
    if (await stopped()) return result;
    if (clock() - startedAt > settleBudgetMs) return { ...result, more: true };
    let outcome = settleOne.immediate(id, shows, clock());
    if (!outcome && reachable) {
      // Without the metadata service the rest simply keeps waiting, until the next item arrives.
      const proven = await proves(id, shows, runtimesOf).catch((error) => { if (!isProviderOutage(error)) throw error; reachable = false; return false; });
      if (proven) outcome = settleOne.immediate(id, shows, clock(), true);
    }
    if (outcome) result[outcome] += 1;
    state.after = id;
    await yieldToEventLoop();
  }
  Object.assign(state, { mark, after: 0 });
  return result;
}
