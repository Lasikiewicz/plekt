import { db } from "../../db.js";
import { getLatestBackgroundJob } from "../backgroundJobs.js";
import { getTmdbTitle } from "../tmdbGateway.js";
import { episodesInLists } from "../netflixEpisodes.js";
import { matchByNumbers, plainNumber, seasonBlock } from "./episodeNumbers.js";
import { invalid } from "./errors.js";
import { COMPANION_MATCH_JOB, createServiceMatchers } from "./matchJob.js";
import { episodeMatch, movieMatch } from "./itemMatcher.js";
import { rememberMatch } from "./matches.js";
import { observationItem, readObservation, writeMatch } from "./matchStore.js";
import { companionCounts } from "./observations.js";
import { importProgress } from "./progress.js";
import { assertNoRestoreForCompanion } from "./restoreGate.js";
import { companionDateProblem, REPORTED_REASONS } from "./reviewReasons.js";
import { watchedEpisodes } from "./titleRows.js";

// The user's decisions on items that wait for them. An approval is saved on the stored
// item and the Companion job then saves the watch. Nothing here is sent or unwatched.
export const MAX_REVIEW_ITEMS = 5000;
const MAX_EPISODES_PER_ITEM = 30;

const selectWaiting = db.prepare("SELECT * FROM companion_observations WHERE status = 'needs_review' ORDER BY title COLLATE NOCASE, season, episode, watched_at, id");
const selectSameItem = db.prepare("SELECT * FROM companion_observations WHERE service = ? AND service_item_id = ? AND status = 'needs_review' AND match_json IS NULL");
const anyImporting = db.prepare("SELECT 1 FROM companion_first_syncs WHERE state = 'importing' LIMIT 1");
const countInProgress = db.prepare("SELECT COUNT(*) AS count FROM companion_observations WHERE status IN ('received', 'matching')");
const approveRow = db.prepare(`UPDATE companion_observations SET status = 'matched', reasons = '[]', suggestions_json = NULL,
  approved_at = @now, approved_watched_at = COALESCE(@watchedAt, approved_watched_at), approved_reasons = @answered, revision = revision + 1, updated_at = @now WHERE id = @id`);
const dismissRow = db.prepare(`UPDATE companion_observations SET status = 'dismissed', reasons = '[]', suggestions_json = NULL,
  revision = revision + 1, updated_at = @now WHERE id = @id`);

// An item can come back with another question. Each answer is kept, so none is asked twice.
const answers = (row, extra = []) => JSON.stringify([...new Set([...extra, ...JSON.parse(row.approved_reasons || (row.approved_at === null ? "[]" : '["date"]')), ...JSON.parse(row.reasons)])]);

const waiting = (id) => {
  const row = readObservation(id);
  return row?.status === "needs_review" ? row : null;
};

export function reviewSummary() {
  const { waitingForReview, reviewReasons, unfinishedServices } = companionCounts();
  return { total: waitingForReview, unfinished: unfinishedServices.length > 0, reasons: reviewReasons };
}

// The job may still settle items by itself (unknownProgress.js).
const jobActive = () => ["queued", "running"].includes(getLatestBackgroundJob(COMPANION_MATCH_JOB)?.status);

export function reviewList(now = Date.now()) {
  const items = selectWaiting.all().map((row) => {
    const { serviceItemId, ...item } = observationItem(row);
    const watchedAt = row.approved_watched_at ?? row.watched_at;
    return { ...item, watchedAt: watchedAt || null, progress: row.progress, block: item.match ? "" : seasonBlock({ ...item, serviceItemId }), firstSync: row.sync_class === "first_sync", dateProblem: companionDateProblem(watchedAt, item.match, now, row.service) };
  });
  const shows = new Map(items.map((item) => (item.match?.mediaType === "episode" ? item.match : item.suggestions?.show)).filter(Boolean).map((show) => [String(show.tmdbId), show]));
  return { ...reviewSummary(), watched: watchedEpisodes([...shows.values()]), matching: countInProgress.get().count, importing: Boolean(anyImporting.get()), checking: jobActive(), progress: importProgress(now), items };
}

function idList(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_REVIEW_ITEMS || !value.every((id) => Number.isInteger(id) && id > 0)) {
    throw invalid(`Choose between 1 and ${MAX_REVIEW_ITEMS} items`);
  }
  return [...new Set(value)];
}

const applyApproval = db.transaction((items, now) => {
  assertNoRestoreForCompanion();
  const skipped = [];
  let approved = 0;
  for (const [id, watchedAt] of items) {
    const row = waiting(id);
    const reason = !row ? "changed" : !row.match_json ? "match" : watchedAt === null && ["future", "missing"].includes(companionDateProblem(row.approved_watched_at ?? row.watched_at, null, now)) ? "date" : "";
    if (reason) skipped.push({ id, reason });
    else approved += approveRow.run({ id, watchedAt, answered: answers(row, watchedAt === null ? [] : ["date"]), now }).changes;
  }
  return { approved, skipped };
});

function checkDate(watchedAt, now) {
  if (watchedAt != null && (!Number.isInteger(watchedAt) || watchedAt <= 0 || watchedAt > now)) throw invalid("Choose a date that is not in the future");
}

/** Approves items at the date the service gave, or at `watchedAt`. An item without a match is skipped, never guessed. */
export function approveItems(items, now = Date.now()) {
  if (!Array.isArray(items)) throw invalid("Choose the items to approve");
  const ids = idList(items.map((item) => item?.id));
  for (const { watchedAt } of items) checkDate(watchedAt, now);
  const dates = new Map(items.map((item) => [item.id, item.watchedAt ?? null]));
  return applyApproval.immediate(ids.map((id) => [id, dates.get(id)]), now);
}

const applyDismissal = db.transaction((ids, now) => {
  assertNoRestoreForCompanion();
  return { dismissed: ids.reduce((sum, id) => sum + (waiting(id) ? dismissRow.run({ id, now }).changes : 0), 0) };
});

/** Discards the stored items. Watched marks, history and every connected app stay as they are. */
export function dismissItems(ids, now = Date.now()) {
  return applyDismissal.immediate(idList(ids), now);
}

/** With `confirm`, the user's match also says it was watched, at `confirm.watchedAt` or the service's own time. */
const saveChosen = db.transaction((results, now, confirm = null) => {
  assertNoRestoreForCompanion();
  const outcome = { matched: 0, unresolved: 0, changed: 0 };
  for (const { item, match, suggestions } of results) {
    const row = waiting(item.id);
    if (!row) { outcome.changed += 1; continue; }
    if (!match) {
      if (!row.match_json) writeMatch(row, { suggestions }, now);
      outcome.unresolved += 1;
      continue;
    }
    const chosen = { ...match, chosen: true };
    rememberMatch({ service: item.service, serviceItemId: item.serviceItemId, serviceTitle: item.title, match: chosen, now });
    // The same title watched at another time gets the same answer.
    const status = writeMatch(row, { match: chosen }, now);
    for (const same of selectSameItem.all(item.service, item.serviceItemId)) writeMatch(same, { match: chosen }, now);
    // The date and the progress were on the screen where it was confirmed. A possible duplicate can still be asked about.
    if (confirm && status !== "ignored") approveRow.run({ id: row.id, watchedAt: confirm.watchedAt, answered: answers(row, ["date", ...REPORTED_REASONS]), now });
    outcome.matched += 1;
  }
  return outcome;
});

/** One answer can settle more of the show: Netflix's own numbering then says the rest. */
async function settleRest(items, outcome, matcherFor, now) {
  if (!items.length) return outcome;
  const [{ service, title }] = items;
  const found = await matchByNumbers(service, title, matcherFor(service).episodeLists, now).catch(() => []);
  return { ...outcome, matched: outcome.matched + found.length, unresolved: items.filter(({ id }) => { const row = waiting(id); return row && !row.match_json; }).length };
}

/** Saves the episode Plekt suggested. An item without a suggestion keeps waiting. */
function useSuggestions(items, now) {
  return saveChosen.immediate(items.map((item) => {
    const { show, guess } = item.suggestions || {};
    return show && guess && !item.match ? { item, match: { ...show, mediaType: "episode", episodes: [guess] } } : { item, suggestions: item.suggestions };
  }), now);
}

async function detailsFor(mediaType, tmdbId, getDetails) {
  const details = await getDetails({ mediaType, tmdbId: String(tmdbId), lane: "interactive" });
  if (String(details?.id) !== String(tmdbId)) throw invalid("That title could not be loaded");
  return details;
}

function pickEpisodes(lists, wanted) {
  if (!Array.isArray(wanted) || !wanted.length || wanted.length > MAX_EPISODES_PER_ITEM) throw invalid("Choose the episodes this item covers");
  const all = episodesInLists(lists);
  const picked = new Map();
  for (const { season, episode } of wanted.map((entry) => entry || {})) {
    const found = all.find((entry) => entry.season_number === season && entry.episode_number === episode);
    if (!found) throw invalid("Choose episodes from the list");
    picked.set(`${season}:${episode}`, found);
  }
  return [...picked.values()];
}

/**
 * Saves the user's match and remembers it for that service title. A film or named
 * episodes apply as chosen. A season gives "Episode 5" its fifth episode. A show alone matches each item to its episodes, and an
 * item that names none of them keeps waiting with that show's suggestions.
 * `watched` adds one item, matched to a film or named episodes, to the history with that same answer.
 */
export async function chooseMatch({ ids, mediaType, tmdbId, episodes, season, suggested, watched, watchedAt = null }, { getDetails = getTmdbTitle, now = Date.now(), ...metadata } = {}) {
  const items = idList(ids).map(waiting).filter(Boolean).map(observationItem);
  if (suggested === true) return settleRest(items, useSuggestions(items, now), createServiceMatchers(metadata), now);
  if (!["movie", "tv"].includes(mediaType)) throw invalid("Choose a film or a show");
  if (!/^\d+$/.test(String(tmdbId || ""))) throw invalid("Choose a title from the search results");
  if (!items.length) return { matched: 0, unresolved: 0, changed: ids.length };
  const confirm = watched === true ? { watchedAt } : null;
  if (confirm) {
    if (items.length > 1 || (mediaType === "tv" && !episodes)) throw invalid("Confirm one film or episode at a time");
    checkDate(watchedAt, now);
    if (watchedAt === null && ["future", "missing"].includes(companionDateProblem(items[0].watchedAt, null, now))) throw invalid("Choose a date first");
  }
  const details = await detailsFor(mediaType, tmdbId, getDetails);
  const matcherFor = createServiceMatchers(metadata);
  const results = [];
  if (mediaType === "movie") {
    for (const item of items) results.push({ item, match: movieMatch(details) });
  } else if (episodes) {
    const match = episodeMatch(details, pickEpisodes(await matcherFor(items[0].service).episodeLists(String(details.id)), episodes));
    for (const item of items) results.push({ item, match });
  } else if (season !== undefined) {
    const all = episodesInLists(await matcherFor(items[0].service).episodeLists(String(details.id)));
    if (!all.some((entry) => entry.season_number === season)) throw invalid("Choose a season from the list");
    for (const item of items) {
      const number = plainNumber(item.episodeTitle) ?? item.episode;
      const found = all.find((entry) => entry.season_number === season && entry.episode_number === number);
      results.push(found ? { item, match: episodeMatch(details, [found]) } : { item, suggestions: item.suggestions });
    }
  } else {
    for (const item of items) results.push({ item, ...await matcherFor(item.service).findInShow(details, item) });
  }
  const outcome = saveChosen.immediate(results, now, confirm);
  return mediaType === "tv" ? settleRest(items, outcome, matcherFor, now) : outcome;
}

/** Seasons and episodes of one show, for picking them by hand. */
export async function showEpisodes(tmdbId, { title = "", ...options } = {}) {
  if (!/^\d+$/.test(String(tmdbId || ""))) throw invalid("Choose a show first");
  const lists = await createServiceMatchers(options)("primevideo").episodeLists(String(tmdbId));
  return { watched: watchedEpisodes([{ tmdbId, title }])[tmdbId], episodes: episodesInLists(lists).map((episode) => ({ season: episode.season_number, episode: episode.episode_number, title: episode.name || "", airDate: episode.air_date || "" })) };
}
