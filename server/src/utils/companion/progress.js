import { db } from "../../db.js";
import { getLatestBackgroundJob } from "../backgroundJobs.js";
import { isManagedMovePaused } from "../managedProfilePause.js";
import { COMPANION_MATCH_JOB, matchingPausedUntil } from "./matchJob.js";
import { matchingDue, MATCH_STALE_MS } from "./matchStore.js";
import { recordingDue, recordingPauses } from "./recordJob.js";
import { companionRestoreActive } from "./restoreGate.js";
import { unknownProgressDue } from "./unknownProgress.js";

// What an import is doing right now, for the Companion review page. Read only, and only
// what Plekt knows: the extension never learns how long a history is before its end.
export const BROWSER_QUIET_MS = 3 * 60_000;
export const TURN_QUIET_MS = 45_000;
const STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);
const HEARTBEAT_FRESH_MS = 45_000;
const SHOWN_AFTER_MS = 24 * 60 * 60_000;

const selectImports = db.prepare(`SELECT s.*, t.id AS browser, t.last_used_at FROM companion_first_syncs s
  LEFT JOIN companion_tokens t ON t.id = s.token_id WHERE s.state <> 'skipped' ORDER BY s.started_at DESC, s.service, s.profile_id`);
const selectCounts = db.prepare(`SELECT status, reasons = '["watched"]' AS known, reasons LIKE '%"progress"%' AS unknown, received_at < @startedAt AS earlier,
    COUNT(*) AS count, SUM(retry_at > @now) AS retrying, MIN(CASE WHEN retry_at > @now THEN retry_at END) AS retryAt
  FROM companion_observations WHERE service = @service AND profile_id = @profileId AND sync_class = 'first_sync' GROUP BY 1, 2, 3, 4`);
const newestImport = db.prepare("SELECT service, profile_id FROM companion_observations WHERE sync_class = 'first_sync' ORDER BY id DESC LIMIT 1");
const countPending = db.prepare("SELECT COUNT(*) FROM companion_observations WHERE status IN ('received', 'matching', 'matched')").pluck();
// The job always moves a row's updated_at past its arrival, so this is when it last did something.
const lastJobWrite = db.prepare("SELECT MAX(updated_at) FROM companion_observations WHERE updated_at > received_at").pluck();
const oldestDue = db.prepare(`SELECT MIN(received_at) FROM companion_observations
  WHERE status IN ('received', 'matching', 'matched') AND (retry_at IS NULL OR retry_at <= ?)`).pluck();

const PENDING = ["received", "matching", "matched"];
const RESULTS = { recorded: "added", duplicate: "already", below_threshold: "tooLittle", needs_review: "review" };

function countEntries(rows) {
  const counts = { total: 0, earlier: 0, left: 0, unmatched: 0, unsaved: 0, added: 0, already: 0, tooLittle: 0, leftOut: 0, review: 0, reviewUnknown: 0, retrying: 0 };
  let retryAt = null;
  for (const row of rows) {
    counts.total += row.count;
    if (row.earlier) counts.earlier += row.count;
    if (PENDING.includes(row.status)) {
      counts.left += row.count;
      counts[row.status === "matched" ? "unsaved" : "unmatched"] += row.count;
      counts.retrying += row.retrying || 0;
      if (row.retryAt) retryAt = Math.min(row.retryAt, retryAt ?? Infinity);
      continue;
    }
    counts[row.status === "ignored" && row.known ? "already" : RESULTS[row.status] || "leftOut"] += row.count;
    if (row.status === "needs_review" && row.unknown) counts.reviewUnknown += row.count;
  }
  return { counts, retryAt };
}

const latestClaim = db.prepare("SELECT MAX(updated_at) FROM companion_observations WHERE status = 'matching' AND service = ? AND profile_id = ? AND sync_class = 'first_sync'").pluck();

/** Entries a stopped Plekt was working on are taken up again when their claim runs out. */
function claimWait(row, now) {
  const job = getLatestBackgroundJob(COMPANION_MATCH_JOB);
  if (["queued", "running"].includes(job?.status)) return null;
  const claimed = latestClaim.get(row.service, row.profile_id);
  return claimed && claimed + MATCH_STALE_MS > now ? { reason: "claimed", until: claimed + MATCH_STALE_MS } : null;
}

/** Why the job does nothing although it has work, or null. The same for every service. */
function jobWait(now) {
  if (companionRestoreActive()) return { reason: "restore" };
  if (isManagedMovePaused()) return { reason: "move" };
  if (!(matchingDue(now) || recordingDue(now) || unknownProgressDue())) return null;
  const job = getLatestBackgroundJob(COMPANION_MATCH_JOB);
  if (job?.status === "running" && now - job.heartbeatAt < HEARTBEAT_FRESH_MS) return null;
  // Time while Plekt was off is not waiting for a turn.
  const since = Math.max(lastJobWrite.get() || 0, oldestDue.get(now) || 0, STARTED_AT);
  return now - since >= TURN_QUIET_MS ? { reason: "turn", since } : null;
}

function stageOf(row, counts, rulesDue) {
  if (row.state === "importing") return "reading";
  if (counts.unmatched) return "matching";
  if (counts.unsaved) return "saving";
  return rulesDue && counts.reviewUnknown ? "rules" : "finished";
}

function waitsOf(row, counts, retryAt, { now, wait, stage }) {
  const waits = [];
  if (stage === "reading") {
    if (!row.browser) waits.push({ reason: "revoked" });
    else if (now - Math.max(row.last_used_at || 0, row.started_at) >= BROWSER_QUIET_MS) waits.push({ reason: "browser", since: Math.max(row.last_used_at || 0, row.started_at) });
  }
  if (!counts.left && stage !== "rules") return waits;
  if (wait && wait.reason !== "turn") return [...waits, wait];
  const paused = recordingPauses();
  const metadataUntil = Math.max(counts.unmatched ? matchingPausedUntil() : 0, counts.unsaved ? paused.until : 0);
  if (metadataUntil > now) waits.push({ reason: "metadata", until: metadataUntil });
  if (counts.unsaved && paused.firstSyncUntil > now) waits.push({ reason: "backup", until: paused.firstSyncUntil });
  if (counts.retrying) waits.push({ reason: "retry", until: retryAt, count: counts.retrying });
  if (wait && (stage === "rules" || counts.left > counts.retrying)) waits.push(wait);
  const claim = counts.unmatched && !waits.length ? claimWait(row, now) : null;
  return claim ? [claim] : waits;
}

/** Imports that run now or ended within a day, and how many other entries are still being checked. */
export function importProgress(now = Date.now()) {
  const wait = jobWait(now);
  const rows = selectImports.all();
  // The rules look at every import again, but only the one that brought the newest entries is waiting for them.
  const rulesFor = unknownProgressDue() ? newestImport.get() : null;
  let shownPending = 0;
  const imports = [];
  for (const row of rows) {
    const { counts, retryAt } = countEntries(selectCounts.all({ service: row.service, profileId: row.profile_id, startedAt: row.started_at, now }));
    const recent = now - (row.finished_at || 0) <= SHOWN_AFTER_MS;
    const stage = stageOf(row, counts, recent && rulesFor?.service === row.service && rulesFor.profile_id === row.profile_id);
    if (stage === "finished" && !recent) continue;
    shownPending += counts.left;
    imports.push({
      service: row.service, profile: { id: row.profile_id, name: row.profile_name }, stage, startedAt: row.started_at, finishedAt: row.finished_at ?? null,
      counts, waiting: waitsOf(row, counts, retryAt, { now, wait, stage }),
    });
  }
  return { imports, otherPending: countPending.get() - shownPending };
}
