import { db } from "../../db.js";
import { getLatestBackgroundJob } from "../backgroundJobs.js";
import { isManagedMovePaused } from "../managedProfilePause.js";
import { companionJobStatus } from "./history.js";
import { LATER_AFTER_TRIES, READING } from "./importState.js";
import { COMPANION_MATCH_JOB } from "./matchJob.js";
import { matchingDue, MATCH_STALE_MS } from "./matchStore.js";
import { recordingDue } from "./recordJob.js";
import { companionRestoreActive } from "./restoreGate.js";
import { unknownProgressDue, unknownProgressWaiting } from "./unknownProgress.js";

// What an import is doing right now, for the Companion review page. Read only, and only
// what Plekt knows: the extension never learns how long a history is before its end.
export const BROWSER_QUIET_MS = 3 * 60_000;
export const TURN_QUIET_MS = 45_000;
const STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);
const HEARTBEAT_FRESH_MS = 45_000;
const SHOWN_AFTER_MS = 24 * 60 * 60_000;

const selectImports = db.prepare(`SELECT s.*, ${READING} AS reading FROM companion_first_syncs s
  WHERE s.state <> 'skipped' ORDER BY s.started_at DESC, s.service, s.profile_id`);
const LATER = `(status IN ('received', 'matching') AND match_attempts >= ${LATER_AFTER_TRIES})`;
const selectCounts = db.prepare(`SELECT status, reasons = '["watched"]' AS known, received_at < @startedAt AS earlier, ${LATER} AS later,
    COUNT(*) AS count, SUM(retry_at > @now) AS retrying, MIN(CASE WHEN retry_at > @now THEN retry_at END) AS retryAt, MAX(updated_at) AS lastAt
  FROM companion_observations WHERE service = @service AND profile_id = @profileId AND sync_class = 'first_sync' GROUP BY 1, 2, 3, 4`);
// Entries the job still has to deal with, whatever brought them. Those it looks up again later are counted apart.
const selectPending = db.prepare(`SELECT service, SUM(NOT ${LATER}) AS count, SUM(${LATER}) AS later, MIN(CASE WHEN ${LATER} THEN retry_at END) AS laterAt
  FROM companion_observations WHERE status IN ('received', 'matching', 'matched') GROUP BY service ORDER BY service`);
// The job always moves a row's updated_at past its arrival, so this is when it last did something.
const lastJobWrite = db.prepare("SELECT MAX(updated_at) FROM companion_observations WHERE updated_at > received_at").pluck();
// Since when there is work. A retry or a claim that ran out is work from that moment.
const oldestDue = db.prepare(`SELECT MIN(MAX(received_at, COALESCE(retry_at, 0), CASE WHEN status = 'matching' THEN updated_at + ${MATCH_STALE_MS} ELSE 0 END)) FROM companion_observations
  WHERE status IN ('received', 'matching', 'matched') AND (retry_at IS NULL OR retry_at <= ?)`).pluck();

const PENDING = ["received", "matching", "matched"];
const RESULTS = { recorded: "added", duplicate: "already", below_threshold: "tooLittle", needs_review: "review" };

function countEntries(rows) {
  const counts = { total: 0, earlier: 0, left: 0, unmatched: 0, unsaved: 0, later: 0, added: 0, already: 0, tooLittle: 0, leftOut: 0, review: 0, retrying: 0 };
  let retryAt = null;
  for (const row of rows) {
    counts.total += row.count;
    if (row.earlier) counts.earlier += row.count;
    if (row.later) counts.later += row.count;
    else if (PENDING.includes(row.status)) {
      counts.left += row.count;
      counts[row.status === "matched" ? "unsaved" : "unmatched"] += row.count;
      counts.retrying += row.retrying || 0;
      if (row.retryAt) retryAt = Math.min(row.retryAt, retryAt ?? Infinity);
    } else counts[row.status === "ignored" && row.known ? "already" : RESULTS[row.status] || "leftOut"] += row.count;
  }
  return { counts, retryAt, lastAt: Math.max(0, ...rows.map((row) => row.lastAt)) };
}

const latestClaim = db.prepare("SELECT MAX(updated_at) FROM companion_observations WHERE status = 'matching' AND service = ? AND profile_id = ? AND sync_class = 'first_sync'").pluck();

/** Entries a stopped Plekt was working on are taken up again when their claim runs out. */
function claimWait(row, now) {
  const job = getLatestBackgroundJob(COMPANION_MATCH_JOB);
  if (["queued", "running"].includes(job?.status)) return null;
  const claimed = latestClaim.get(row.service, row.profile_id);
  return claimed && claimed + MATCH_STALE_MS > now ? { reason: "claimed", until: claimed + MATCH_STALE_MS } : null;
}

/** What holds the job up for every service, or null: { reason } or, with `since`, that it has work and does nothing. */
function jobWait(now, status, checking) {
  if (companionRestoreActive()) return { reason: "restore" };
  if (isManagedMovePaused()) return { reason: "move" };
  if (!(checking || matchingDue(now) || recordingDue(now) || unknownProgressDue())) return null;
  const job = getLatestBackgroundJob(COMPANION_MATCH_JOB);
  if (job?.status === "failed") return { reason: "error" };
  if (job?.status === "running" && now - job.heartbeatAt < HEARTBEAT_FRESH_MS) return null;
  // Time while Plekt was off, or paused for a known reason, is not waiting for a turn.
  const pauses = [status.matchingUntil, status.recordingUntil, status.firstSyncUntil].filter((until) => until <= now);
  return { reason: "turn", since: Math.max(status.at || 0, lastJobWrite.get() || 0, oldestDue.get(now) || 0, STARTED_AT, ...pauses) };
}

function stageOf(row, counts, check) {
  if (row.settled_at !== null) return "finished";
  if (row.reading) return "reading";
  if (counts.unmatched) return "matching";
  // The last check finds watches of its own, which are saved while it goes on.
  return counts.unsaved && !check ? "saving" : "rules";
}

function waitsOf(row, counts, retryAt, { now, wait, stage, status }) {
  const waits = [];
  if (stage === "finished") return waits;
  if (stage === "reading") {
    const since = Math.max(row.updated_at, row.started_at);
    if (now - since >= BROWSER_QUIET_MS) waits.push({ reason: "browser", since });
    if (!counts.left) return waits;
  }
  if (wait && !wait.since) return [...waits, wait];
  const metadataUntil = Math.max(counts.unmatched ? status.matchingUntil || 0 : 0, counts.unsaved ? status.recordingUntil || 0 : 0);
  if (metadataUntil > now) waits.push({ reason: "metadata", until: metadataUntil });
  if (counts.unsaved && status.firstSyncUntil > now) waits.push({ reason: "backup", until: status.firstSyncUntil, problem: status.backupProblem || "" });
  if (counts.retrying) waits.push({ reason: "retry", until: retryAt, count: counts.retrying });
  if (wait && (stage === "rules" || counts.left > counts.retrying)) {
    const since = Math.max(wait.since, row.finished_at || 0);
    if (now - since >= TURN_QUIET_MS) waits.push({ ...wait, since });
  }
  const claim = counts.unmatched && !waits.length ? claimWait(row, now) : null;
  return claim ? [claim] : waits;
}

/**
 * Every import that runs, and those that ended within a day. One whose browser was disconnected stays, because the rest of that
 * history is still missing (`unread`). `pending` is what the job works on besides, for each service.
 */
export function importProgress(now = Date.now()) {
  const status = companionJobStatus();
  const rows = selectImports.all();
  const wait = jobWait(now, status, rows.some((row) => row.settled_at === null && !row.reading));
  const imports = [];
  for (const row of rows) {
    const unread = row.state === "importing" && !row.reading;
    if (row.settled_at !== null && !unread && now - row.settled_at > SHOWN_AFTER_MS) continue;
    const { counts, retryAt, lastAt } = countEntries(selectCounts.all({ service: row.service, profileId: row.profile_id, startedAt: row.started_at, now }));
    const check = status.checks?.[row.import_id];
    const stage = stageOf(row, counts, check);
    const total = stage === "rules" && !check ? unknownProgressWaiting(row) : 0;
    imports.push({
      service: row.service, profile: { id: row.profile_id, name: row.profile_name }, stage, unread, startedAt: row.started_at, finishedAt: row.settled_at,
      lastAt: Math.max(row.updated_at, lastAt, check?.at || 0), counts,
      check: stage === "rules" ? { total: check?.total ?? total, left: check?.left ?? total } : null,
      waiting: waitsOf(row, counts, retryAt, { now, wait, stage, status }),
    });
  }
  return { now, imports, pending: selectPending.all() };
}
