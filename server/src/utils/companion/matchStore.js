import { db } from "../../db.js";
import { READING } from "./importState.js";
import { companionDateProblem, reviewReasons } from "./reviewReasons.js";
import { importedMatchIsWatched } from "./titleRows.js";

// The matching job's reads and writes on stored items. Every write checks, under
// its own lock, that the item is still the job's to change.
export const MATCH_STALE_MS = 5 * 60_000;
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];

// Raise it when the rules can match more than before. Items still waiting without a match are then looked at once more.
export const MATCH_RULES = 4;
const MATCHED_REVIEW_RULES = 5;
// Recheck existing, already matched review entries without another metadata lookup.
const OLD_REVIEW = `status = 'needs_review' AND match_json IS NOT NULL AND match_rules < ${MATCHED_REVIEW_RULES}
  AND (sync_class = 'first_sync' OR (service = 'netflix' AND reasons LIKE '%"date"%'))`;
const selectOldReview = db.prepare(`SELECT * FROM companion_observations WHERE ${OLD_REVIEW} ORDER BY id LIMIT ?`);
const anyOldReview = db.prepare(`SELECT 1 FROM companion_observations WHERE ${OLD_REVIEW} LIMIT 1`);
const markReviewChecked = db.prepare(`UPDATE companion_observations SET match_rules = ${MATCHED_REVIEW_RULES} WHERE id = ?`);
const DUE = `((status = 'received' AND (retry_at IS NULL OR retry_at <= @now)) OR (status = 'matching' AND updated_at <= @stale)
  OR (status = 'needs_review' AND match_json IS NULL AND match_rules < ${MATCH_RULES}))`;
const anyDue = db.prepare(`SELECT 1 FROM companion_observations WHERE ${DUE} LIMIT 1`);
// One show's episodes stay together, so its lookups are shared. An import that is still being read comes last: its browser
// can send faster than titles are matched, and a finished import would then wait for it with only a few entries left.
const selectDue = db.prepare(`SELECT id FROM companion_observations WHERE ${DUE} ORDER BY EXISTS (SELECT 1 FROM companion_first_syncs s
  WHERE s.service = companion_observations.service AND s.profile_id = companion_observations.profile_id AND ${READING}), kind, title, id LIMIT @limit`);
const selectRow = db.prepare("SELECT * FROM companion_observations WHERE id = ?");
const markMatching = db.prepare("UPDATE companion_observations SET status = 'matching', updated_at = @now WHERE id = @id");
const release = db.prepare("UPDATE companion_observations SET status = 'received', updated_at = @now WHERE id = @id AND status = 'matching'");
const postpone = db.prepare("UPDATE companion_observations SET status = 'received', match_attempts = match_attempts + 1, retry_at = @retryAt, updated_at = @now WHERE id = @id AND status = 'matching'");
const saveResult = db.prepare(`UPDATE companion_observations SET status = @status, reasons = @reasons, match_json = @match, suggestions_json = @suggestions,
  match_rules = @rules, match_attempts = 0, retry_at = NULL, revision = revision + 1, updated_at = @now WHERE id = @id`);
const selectSiblings = db.prepare(`SELECT DISTINCT title, episode_title, season, episode FROM companion_observations
  WHERE service = ? AND kind = 'episode' AND title = ? AND content_type IN ('main', 'unknown')`);
const selectUnmatchedSiblings = db.prepare(`SELECT * FROM companion_observations
  WHERE service = ? AND kind = 'episode' AND title = ? AND status = 'needs_review' AND match_json IS NULL ORDER BY id LIMIT 500`);

const parse = (json) => (json ? JSON.parse(json) : null);

export function observationItem(row) {
  return {
    id: row.id,
    service: row.service,
    serviceItemId: row.service_item_id,
    kind: row.kind,
    title: row.title,
    episodeTitle: row.episode_title,
    season: row.season,
    episode: row.episode,
    year: row.year,
    watchedAt: row.watched_at,
    reasons: parse(row.reasons),
    match: parse(row.match_json),
    suggestions: parse(row.suggestions_json),
  };
}

export const readObservation = (id) => selectRow.get(id);

export function matchingDue(now = Date.now()) {
  return Boolean(anyDue.get({ now, stale: now - MATCH_STALE_MS }) || anyOldReview.get());
}

function saveReviewState(row, { match, suggestions, reasons, now, known = match && reasons.length && importedMatchIsWatched(row, match) }) {
  const status = known ? "ignored" : reasons.length ? "needs_review" : "matched";
  saveResult.run({
    id: row.id, status, reasons: JSON.stringify(known ? ["watched"] : reasons),
    match: match && JSON.stringify(match), suggestions: suggestions && JSON.stringify(suggestions),
    rules: match ? MATCHED_REVIEW_RULES : MATCH_RULES, now,
  });
  return status;
}

export const recheckMatchedReviews = db.transaction((limit, now) => {
  const rows = selectOldReview.all(limit);
  for (const row of rows) {
    const match = parse(row.match_json);
    const at = row.approved_watched_at ?? row.watched_at;
    const obsoleteDate = row.service === "netflix" && !companionDateProblem(at, match, now, row.service);
    const before = parse(row.reasons);
    const reasons = before.filter((reason) => reason !== "date" || !obsoleteDate);
    const known = importedMatchIsWatched(row, match);
    if (known || reasons.length !== before.length) saveReviewState(row, { match, suggestions: parse(row.suggestions_json), reasons, now, known });
    else markReviewChecked.run(row.id);
  }
  return rows.length;
});

export const claimForMatching = db.transaction((limit, now) => {
  const rows = selectDue.all({ now, stale: now - MATCH_STALE_MS, limit }).map(({ id }) => selectRow.get(id));
  for (const { id } of rows) markMatching.run({ id, now });
  return rows.map(observationItem);
});

export const releaseUnmatched = db.transaction((ids, now) => {
  for (const id of ids) release.run({ id, now });
});

/** Puts an item back for later. Returns false once it has been tried often enough to ask the user instead. */
export function postponeMatching(id, now) {
  const delay = RETRY_DELAYS_MS[selectRow.get(id)?.match_attempts ?? 0];
  if (!delay) return false;
  postpone.run({ id, now, retryAt: now + delay });
  return true;
}

/** Runs inside the caller's transaction. Reasons come from the row as it is now, not as it was read. */
export function writeMatch(row, { match = null, suggestions = null }, now) {
  const reasons = reviewReasons({ reported: parse(row.reasons), match, watchedAt: row.watched_at, now, service: row.service });
  return saveReviewState(row, { match, suggestions, reasons, now });
}

/** Saves the job's result unless the item was removed, settled or handled by the user meanwhile. */
export const saveMatchResult = db.transaction((id, result, now, expected = "matching") => {
  const row = selectRow.get(id);
  if (row?.status !== expected || (expected === "needs_review" && row.match_json)) return null;
  return writeMatch(row, result, now);
});

export function siblingItems(service, showTitle) {
  return selectSiblings.all(service, showTitle).map((row) => ({ title: row.title, episodeTitle: row.episode_title, season: row.season, episode: row.episode }));
}

export function unmatchedSiblings(service, showTitle) {
  return selectUnmatchedSiblings.all(service, showTitle).map(observationItem);
}
