// The request state of many titles at once, for the watchlist cards. Only Seerr is asked, never the media servers,
// and only a few titles at a time, however many pages and people are asking.
import { runWithConcurrency } from "./concurrency.js";
import { seerrTitleChange } from "./mediaAppLinks.js";
import { callSeerr, readBlockedState, readRequestStates } from "./seerrClient.js";

export const MAX_TITLES = 20;
const CALLS_AT_ONCE = 4;
const KEPT_MS = 3 * 60 * 1000;
const MAX_KEPT = 2000;
// What can be wrong with one title. Any other failure goes for the rest as well, so those are not asked for.
const TITLE_FAILURES = new Set(["not_found", "server_error", "block_unknown", "timed_out", "unexpected_answer"]);
// Two titles like this in one list mean that Seerr itself has the problem.
const STOPS_AT_SECOND = new Set(["timed_out", "unexpected_answer"]);

const kept = new Map();
let running = 0;
const waiting = [];

async function inTurn(work) {
  if (running >= CALLS_AT_ONCE) await new Promise((resolve) => { waiting.push(resolve); });
  else running += 1;
  try {
    return await work();
  } finally {
    // The next one takes over this place.
    if (waiting.length) waiting.shift()();
    else running -= 1;
  }
}

/** Cuts `movie:603,tv:1399` into titles, or null when it is not a list Plekt would send. */
export function parseTitles(value) {
  const keys = [...new Set(String(value || "").split(","))];
  if (keys.length > MAX_TITLES || !keys.every((key) => /^(movie|tv):[1-9]\d{0,9}$/.test(key))) return null;
  return keys.map((key) => {
    const [mediaType, id] = key.split(":");
    return { key, mediaType, mediaId: Number(id) };
  });
}

async function readTitle({ seerr, actor }, account, { mediaType, mediaId }) {
  // A lane behind the one for what somebody has just pressed.
  const answer = await callSeerr(seerr, mediaType, { actor, mediaId, lane: "sync" });
  if (!answer.ok) return answer;
  const { mediaInfo, seasons } = answer.body;
  const blocked = await readBlockedState(seerr, mediaInfo);
  if (!blocked.known) return { ok: false, code: "block_unknown" };
  const { standard } = readRequestStates(mediaInfo, account);
  return {
    ok: true,
    // Partly or fully available, as far as Seerr knows. The media servers are asked when Request is pressed.
    inLibrary: [4, 5].includes(Number(mediaInfo?.status)),
    requestState: standard.state,
    canRetry: standard.canRetry,
    downloading: standard.downloading,
    blocked: blocked.standard,
    ...(mediaType === "tv" ? {
      seasons: (Array.isArray(seasons) ? seasons : []).map((season) => Number(season?.seasonNumber)).filter((number) => Number.isInteger(number) && number > 0).map((seasonNumber) => {
        const { state = "", canRetry = false, downloading = false, held = false } = standard.seasons.get(seasonNumber) || {};
        return { seasonNumber, requestState: state, canRetry, downloading, held };
      }),
    } : {}),
  };
}

/** Reads a title with the `change` it was at. One that is changed through Plekt meanwhile is read once more, and then left out. */
async function readUnchanged(access, account, title, isStopped) {
  for (let turn = 0; turn < 2; turn += 1) {
    let change;
    const answer = await inTurn(() => {
      change = seerrTitleChange(title.key);
      return isStopped() ? null : readTitle(access, account, title);
    });
    if (!answer?.ok || seerrTitleChange(title.key) === change) return { answer, change };
  }
  return { answer: null };
}

/** `{ titles, failure }`: the states by key, without the titles that could not be read, and what went wrong with Seerr itself, or null. */
export async function readTitleStates(access, account, titles) {
  const states = {};
  let failure = null;
  const troubled = [];
  await runWithConcurrency(titles, async (title) => {
    const key = `${access.connection}:${title.key}`;
    const known = kept.get(key);
    if (known && known.change === seerrTitleChange(title.key) && Date.now() - known.at < KEPT_MS) {
      states[title.key] = known.state;
      return;
    }
    const { answer, change } = await readUnchanged(access, account, title, () => Boolean(failure));
    if (!answer) return;
    if (!answer.ok) {
      if (answer.code === "server_error" || STOPS_AT_SECOND.has(answer.code)) troubled.push(answer);
      const isSecond = STOPS_AT_SECOND.has(answer.code) && troubled.filter(({ code }) => STOPS_AT_SECOND.has(code)).length > 1;
      if (!TITLE_FAILURES.has(answer.code) || isSecond) failure ||= answer;
      return;
    }
    const { ok, ...state } = answer;
    states[title.key] = state;
    kept.delete(key);
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
    kept.set(key, { state, change, at: Date.now() });
  }, CALLS_AT_ONCE);
  // Seerr answers every title with an error while it cannot reach TMDB. That must not look like nothing to show.
  if (!Object.keys(states).length && troubled.length > 1) failure ||= troubled[0];
  return { titles: states, failure };
}
