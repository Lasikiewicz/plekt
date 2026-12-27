import { db } from "../../db.js";
import { watchedThresholdPercent } from "../tuning.js";
import { CompanionError } from "./errors.js";
import { changeFirstSync, listFirstSyncs, uploadClassifier } from "./firstSync.js";
import { companionState, noteCompanionUpload } from "./history.js";
import { noteImportUpload, RUNNING_SERVICES, runningServices } from "./importState.js";
import { assertNoRestoreForCompanion } from "./restoreGate.js";
import { REPORTED_REASONS } from "./reviewReasons.js";
import { touchCompanionToken } from "./tokens.js";

// Safe storage of what the extension reports. The request only validates, stores and
// answers. Matching (matchJob.js) and saving watches (recordJob.js) happen afterwards.
const selectObservation = db.prepare("SELECT * FROM companion_observations WHERE service = ? AND profile_id = ? AND service_item_id = ? AND watched_at = ?");
const insertObservation = db.prepare(`INSERT INTO companion_observations
  (service, profile_id, service_item_id, watched_at, kind, content_type, title, episode_title, season, episode, year, progress, service_finished, session_ms, time_zone, sync_class, status, reasons, received_at, updated_at)
  VALUES (@service, @profileId, @serviceItemId, @watchedAt, @kind, @contentType, @title, @episodeTitle, @season, @episode, @year, @progress, @serviceFinished, @sessionMs, @timeZone, @syncClass, @status, @reasons, @now, @now)`);
const updateObservation = db.prepare(`UPDATE companion_observations SET content_type = @contentType, progress = @progress, service_finished = @serviceFinished,
  session_ms = @sessionMs, status = @status, reasons = @reasons, revision = revision + 1, updated_at = @now WHERE id = @id`);
// Carry a partial first-sync play forward until a later listing settles it as watched.
const unfinishedFirstSyncItem = db.prepare(`SELECT 1 FROM companion_observations partial
  WHERE service = ? AND profile_id = ? AND service_item_id = ? AND sync_class = 'first_sync' AND status = 'below_threshold'
  AND NOT EXISTS (SELECT 1 FROM companion_observations finished WHERE finished.service = partial.service
    AND finished.profile_id = partial.profile_id AND finished.service_item_id = partial.service_item_id
    AND finished.watched_at > partial.watched_at
    AND (finished.status IN ('recorded', 'duplicate') OR (finished.status = 'ignored' AND finished.reasons = '["watched"]')))
  LIMIT 1`);
// The user sees rows, not items: a film, or a show with all its episodes. What may only have been started (maybeUnfinished in
// companion-review-issues.js) is not in any count, because it may not have been watched at all. Neither is a service whose
// import is still running, because nobody can answer its entries yet.
const selectReviewRows = db.prepare(`SELECT CASE WHEN kind = 'episode' THEN 'show|' || service || '|' || title ELSE 'item|' || id END AS row, service, reasons,
  (reasons LIKE '%"progress"%' AND match_json IS NOT NULL) AS unfinished FROM companion_observations
  WHERE status = 'needs_review' AND service NOT IN (${RUNNING_SERVICES})`);
const countByStatus = db.prepare("SELECT status, COUNT(*) AS count FROM companion_observations GROUP BY status");
const selectServices = db.prepare(`SELECT service, MAX(received_at) AS lastReceivedAt, SUM(status = 'recorded') AS added,
    SUM(status = 'duplicate' OR (status = 'ignored' AND reasons = '["watched"]')) AS already, SUM(status IN ('received', 'matching', 'matched')) AS checking
  FROM companion_observations GROUP BY service`);

// Settled results. A later report of the same play never changes them.
const FINAL_STATUSES = new Set(["recorded", "duplicate", "ignored", "dismissed"]);

function assess({ contentType, progress, serviceFinished }) {
  if (contentType === "trailer" || contentType === "other") return { status: "ignored", reasons: [] };
  const type = contentType === "unknown" ? ["type"] : [];
  if (serviceFinished || (progress !== null && progress >= watchedThresholdPercent())) return { status: "received", reasons: type };
  if (progress === null) return { status: "received", reasons: ["progress", ...type] };
  return { status: "below_threshold", reasons: type };
}

// Prime Video lists short clips beside films and shows, with no type of their own but with "Clip:" in front of the name.
const isClip = (service, { contentType, title, episodeTitle }) => service === "primevideo" && contentType === "unknown" && [title, episodeTitle].some((name) => /^\s*clip:/i.test(name || ""));

const resultFor = (status) => (["below_threshold", "ignored"].includes(status) ? status : "accepted");

// Progress only goes up, serviceFinished only turns on, and an unknown type can
// become known. Everything else about a stored play is fixed.
function mergeObservation(row, item, now) {
  if (FINAL_STATUSES.has(row.status)) return row.status === "ignored" ? "ignored" : "duplicate";
  const merged = {
    contentType: row.content_type === "unknown" ? item.contentType : row.content_type,
    progress: item.progress === null ? row.progress : Math.max(item.progress, row.progress ?? 0),
    serviceFinished: Boolean(row.service_finished) || item.serviceFinished,
    sessionMs: item.sessionMs == null ? row.session_ms : Math.max(item.sessionMs, row.session_ms ?? 0),
  };
  // A new session length can answer whether a finished title was really watched again, so that is judged afresh.
  const reasons = JSON.parse(row.reasons).filter((reason) => reason !== "repeat" || merged.sessionMs === row.session_ms || row.approved_at !== null);
  const wasFinished = row.status !== "below_threshold" && !reasons.includes("progress");
  const next = assess(merged);
  let { status, reasons: nextReasons } = next;
  let result = resultFor(status);
  if (row.approved_at !== null || (status === "below_threshold" && wasFinished)) {
    // The user approved this play, or the threshold was raised after it counted as finished.
    status = row.status;
    result = "duplicate";
    nextReasons = reasons;
  } else if (status === "received" && row.status !== "below_threshold") {
    // It keeps its place. A reason the upload answers goes, and one the match gave stays.
    nextReasons = reasons.filter((reason) => !REPORTED_REASONS.includes(reason) || next.reasons.includes(reason));
    status = row.status === "needs_review" && !nextReasons.length ? "matched" : row.status;
    if (wasFinished || next.reasons.includes("progress")) result = "duplicate";
  }
  const changed = status !== row.status || merged.contentType !== row.content_type || merged.progress !== row.progress
    || merged.serviceFinished !== Boolean(row.service_finished) || merged.sessionMs !== row.session_ms || JSON.stringify(nextReasons) !== row.reasons;
  if (changed) {
    updateObservation.run({ id: row.id, contentType: merged.contentType, progress: merged.progress, serviceFinished: merged.serviceFinished ? 1 : 0, sessionMs: merged.sessionMs, status, reasons: JSON.stringify(nextReasons), now });
  }
  return result;
}

function storeItem(upload, sent, classify, now) {
  const item = isClip(upload.service, sent) ? { ...sent, contentType: "other" } : sent;
  const syncClass = classify(item.watchedAt);
  if (syncClass === "ignored") return "ignored";
  const identity = [upload.service, upload.profileId, item.serviceItemId];
  const row = selectObservation.get(...identity, item.watchedAt);
  if (row) return mergeObservation(row, item, now);
  const { status, reasons } = assess(item);
  insertObservation.run({
    ...item,
    service: upload.service,
    profileId: upload.profileId,
    timeZone: upload.timeZone,
    serviceFinished: item.serviceFinished ? 1 : 0,
    sessionMs: item.sessionMs ?? null,
    syncClass: syncClass === "normal" && unfinishedFirstSyncItem.get(...identity) ? "first_sync" : syncClass,
    status,
    reasons: JSON.stringify(reasons),
    now,
  });
  return resultFor(status);
}

// Every check a write depends on runs under its write lock, so a wipe, restore,
// takeover or revoked token cannot slip in between the check and the save.
function assertWritable(request, token, now) {
  if (!touchCompanionToken(token.id, request.client, now)) throw new CompanionError(401, "COMPANION_TOKEN_INVALID", "This browser is no longer connected to Plekt");
  assertNoRestoreForCompanion();
  if (request.historyId !== companionState().history_id) {
    throw new CompanionError(409, "COMPANION_HISTORY_CHANGED", "The watch history in Plekt was replaced");
  }
}

const storeUpload = db.transaction((upload, token, now) => {
  assertWritable(upload, token, now);
  const classify = uploadClassifier(upload);
  noteImportUpload(upload, token.id, now);
  const results = upload.items.map(({ item, reason }, index) => (item
    ? { index, result: storeItem(upload, item, classify, now) }
    : { index, result: "rejected", reason }));
  noteCompanionUpload(now);
  return results;
});

export function storeCompanionUpload(upload, token, now = Date.now()) {
  return storeUpload.immediate(upload, token, now);
}

const applyFirstSync = db.transaction((request, token, now) => {
  assertWritable(request, token, now);
  return changeFirstSync(request, token.id, now);
});

export function applyCompanionFirstSync(request, token, now = Date.now()) {
  return applyFirstSync.immediate(request, token, now);
}

/** Counts the rows of the review page, the same way it groups them (companion-review-view.js). */
function reviewCounts() {
  const items = selectReviewRows.all();
  const all = new Set();
  const unfinished = new Set();
  const byReason = new Map();
  const byService = new Map();
  for (const item of items) {
    const { row } = item;
    if (item.unfinished) {
      unfinished.add(item.service);
      continue;
    }
    all.add(row);
    byService.set(item.service, (byService.get(item.service) || new Set()).add(row));
    for (const reason of JSON.parse(item.reasons)) byReason.set(reason, (byReason.get(reason) || new Set()).add(row));
  }
  const sizes = (map) => Object.fromEntries([...map].map(([key, rows]) => [key, rows.size]));
  return { waitingForReview: all.size, reviewReasons: sizes(byReason), reviewServices: sizes(byService), unfinishedServices: [...unfinished] };
}

export function companionCounts() {
  const byStatus = Object.fromEntries(countByStatus.all().map((row) => [row.status, row.count]));
  return {
    stored: Object.values(byStatus).reduce((sum, count) => sum + count, 0),
    ...reviewCounts(),
  };
}

/** What each service has brought, for the Settings card. */
export function companionServices() {
  const { reviewServices, unfinishedServices } = reviewCounts();
  const importing = runningServices();
  return selectServices.all().map((row) => ({ ...row, importing: importing.has(row.service), waiting: reviewServices[row.service] || 0, unfinished: unfinishedServices.includes(row.service) }));
}

export function companionStatus() {
  const state = companionState();
  const { waitingForReview, reviewReasons } = companionCounts();
  return {
    historyId: state.history_id,
    firstSyncs: listFirstSyncs(),
    review: { total: waitingForReview, reasons: reviewReasons },
    lastUploadAt: state.last_upload_at ?? null,
  };
}
