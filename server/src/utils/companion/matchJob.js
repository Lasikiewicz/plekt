import { enqueueBackgroundJob } from "../backgroundJobs.js";
import { yieldToEventLoop } from "../eventLoop.js";
import { createPerUserState } from "../perUserState.js";
import { matchByNumbers } from "./episodeNumbers.js";
import { readyImports } from "./importState.js";
import { createCompanionItemMatcher, EpisodesUnavailableError } from "./itemMatcher.js";
import { rememberedMatch, rememberedShow } from "./matches.js";
import { claimForMatching, matchingDue, postponeMatching, recheckMatchedReviews, releaseUnmatched, saveMatchResult, siblingItems, unmatchedSiblings } from "./matchStore.js";
import { metadataIsAway } from "./outage.js";
import { recordingDue } from "./recordJob.js";
import { companionRestoreActive } from "./restoreGate.js";
import { unknownProgressDue } from "./unknownProgress.js";

// The background job that matches stored items. Saving them as watches is the second
// half of the same job (recordJob.js, job.js). One run is one short chunk; the worker gives every other user's jobs a
// turn before the next (workerCoordinator.js).
export const COMPANION_MATCH_JOB = "companion_match";
export const MATCH_CHUNK_ITEMS = 40;
const MATCH_CHUNK_MS = 10_000;
const OUTAGE_PAUSE_MS = 5 * 60_000;

const pause = createPerUserState(() => ({ until: 0 }));

export const matchingPausedUntil = () => pause().until;
export const matchingPaused = (now = Date.now()) => now < pause().until;

/** Starts the job for the active user when an item or the end of an import is waiting. Also picks up what a crash or a cancelled job left. */
export function queueCompanionMatching(now = Date.now()) {
  const matching = !matchingPaused(now) && matchingDue(now);
  if (!(matching || recordingDue(now) || unknownProgressDue() || readyImports().length) || companionRestoreActive()) return false;
  try {
    enqueueBackgroundJob(COMPANION_MATCH_JOB, {}, now);
    return true;
  } catch (error) {
    if (["JOB_ACTIVE", "RESTORE_ACTIVE"].includes(error.code)) return false;
    throw error;
  }
}

export function createServiceMatchers(options = {}) {
  const matchers = new Map();
  return (service) => {
    if (!matchers.has(service)) {
      matchers.set(service, createCompanionItemMatcher({
        service,
        siblingsOf: (showTitle) => siblingItems(service, showTitle),
        chosenShow: (showTitle) => rememberedShow(service, showTitle),
        ...options,
      }));
    }
    return matchers.get(service);
  };
}

/**
 * Matches one chunk. `isCancelled` covers a cancelled job, a restore and a shutdown.
 * Returns counts and `more`, which asks the worker for another turn.
 */
export async function runCompanionMatchChunk({ isCancelled = async () => false, clock = Date.now, limit = MATCH_CHUNK_ITEMS, budgetMs = MATCH_CHUNK_MS, metadataAnswers, ...metadata } = {}) {
  const result = { success: true, matched: 0, review: 0, postponed: 0, more: false };
  const stopped = async () => companionRestoreActive() || await isCancelled();
  if (await stopped()) return result;
  const matcherFor = createServiceMatchers(metadata);
  const startedAt = clock();
  const rechecked = recheckMatchedReviews.immediate(limit, startedAt);
  const waiting = claimForMatching.immediate(limit - rechecked, startedAt);
  const count = (status) => {
    if (status === "matched") result.matched += 1;
    if (status === "needs_review") result.review += 1;
  };
  const shows = new Map();
  let halted = false;
  while (waiting.length) {
    halted = await stopped();
    if (halted || clock() - startedAt > budgetMs) break;
    const item = waiting[0];
    try {
      const remembered = rememberedMatch(item.service, item.serviceItemId);
      count(saveMatchResult.immediate(item.id, remembered ? { match: remembered } : await matcherFor(item.service).match(item), clock()));
      if (item.kind === "episode") shows.set(`${item.service} ${item.title}`, item);
    } catch (error) {
      if (await metadataIsAway(error, metadataAnswers)) {
        pause().until = clock() + OUTAGE_PAUSE_MS;
        result.success = false;
        result.error = error.message;
        halted = true;
        break;
      }
      if (!(error instanceof EpisodesUnavailableError)) console.error("Plekt Companion could not match an item", error);
      if (postponeMatching(item.id, clock())) result.postponed += 1;
      else count(saveMatchResult.immediate(item.id, { suggestions: { options: [] } }, clock()));
    }
    waiting.shift();
    await yieldToEventLoop();
  }
  releaseUnmatched.immediate(waiting.map((item) => item.id), clock());
  // Later episodes of a show can settle which show or season the earlier ones belong to.
  for (const { service, title } of halted ? [] : shows.values()) {
    for (const item of unmatchedSiblings(service, title)) {
      if (await stopped()) return result;
      const found = await matcherFor(service).match(item).catch(() => null);
      if (found?.match) count(saveMatchResult.immediate(item.id, found, clock(), "needs_review"));
      await yieldToEventLoop();
    }
    // A show whose episodes cannot be read now keeps waiting with what it has.
    (await matchByNumbers(service, title, matcherFor(service).episodeLists, clock()).catch(() => [])).forEach(count);
  }
  result.more = !halted && matchingDue(clock());
  return result;
}
