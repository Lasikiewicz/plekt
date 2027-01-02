import { db } from "../db.js";
import { fencedWizardWrite, wizardError } from "./syncWizardStore.js";
import { identityLabel } from "./syncWizardUnresolved.js";

// Step 7d: every thing that did not work in Push out is a Summary issue with one fix kind.
//   retry     repeating the write is safe: it is rechecked against Plekt and the server item first, so a write that
//             already landed is skipped. "Retry failed writes" plans a fresh preview of only these actions.
//   app_side  something Plekt cannot control (for example Silo holds newer state, or the server refuses the write).
//             Flagged for the user ("Fix in Silo"), never retried by Plekt.
//   decide    the user must decide again: the run goes back to Review.
// Issues are read from the run's actions on demand (newest action per idempotency key), so a write that a retry
// later landed is no longer an issue.
export const FIX_KINDS = Object.freeze(["retry", "app_side", "decide"]);

const PROVIDER_NAMES = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo" };
const providerName = (provider) => PROVIDER_NAMES[String(provider || "").toLowerCase()] || "the server";
const NEWER_STATE = /newer state|webhook delivery/i;
const SERVER_REFUSED = /unauthori[sz]ed|forbidden|permission|not allowed|read[- ]only|invalid (api )?(key|token)|\b40[13]\b/i;
// Skipped (never written) because Plekt or the server changed after the preview: the user decides again, or fixes the server.
const SKIP_REASONS = Object.freeze({
  plekt_changed_since_preview: { fix: "decide", message: "Plekt's copy changed after the preview was made." },
  plekt_no_longer_watched: { fix: "decide", message: "Plekt no longer has this item as watched." },
  server_item_missing: { fix: "app_side", message: "The item is no longer on the server." },
  shared_file_state: { fix: "decide", message: "Its file also holds an episode Plekt does not have as watched." },
  connection_unavailable: { fix: "app_side", message: "The server connection is not available." },
});
const READBACK_MESSAGE = "The server accepted the write but did not keep it.";

/** Fix kind and plain message for one failed push-out action. */
export function classifyFailedAction({ kind, provider, error }) {
  const text = String(error || "");
  const name = providerName(provider);
  if (kind === "retry_reject") return { fix: "decide", message: "Undoing the earlier decision on the server failed. Decide again on Review." };
  if (text === "no_agreeing_candidate") return { fix: "app_side", message: `${name} found no matching candidate with the chosen IDs. Fix the match in ${name}.` };
  if (NEWER_STATE.test(text)) return { fix: "app_side", message: `${name} holds newer state than this write, so it was refused. Fix it in ${name}.` };
  if (SERVER_REFUSED.test(text)) return { fix: "app_side", message: `${name} refused the write (${text.slice(0, 120)}). Fix it in ${name}.` };
  if (text === "readback_mismatch" && String(provider).toLowerCase() === "silo") return { fix: "app_side", message: `${READBACK_MESSAGE} Fix it in ${name}.` };
  if (text === "readback_mismatch") return { fix: "retry", message: READBACK_MESSAGE };
  if (text === "in_flight_unverified") return { fix: "retry", message: "The write was interrupted and could not be confirmed. It is checked again before it is repeated." };
  return { fix: "retry", message: text ? `The write failed: ${text.slice(0, 200)}` : "The write failed." };
}

const fixLabel = (fix, provider) => (fix === "retry" ? "Retry" : fix === "app_side" ? `Fix in ${providerName(provider)}` : "Decide on Review");
const json = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };

// The newest action of every idempotency key of the run's push out. Actions dropped from a retry preview (not_in_retry) are ignored.
const LATEST_PUSH_OUT = `SELECT a.* FROM sync_wizard_actions a WHERE a.run_id=@runId AND a.stage='push_out' AND a.error<>'not_in_retry'
  AND a.id=(SELECT MAX(b.id) FROM sync_wizard_actions b WHERE b.run_id=a.run_id AND b.stage='push_out' AND b.idempotency_key=a.idempotency_key AND b.error<>'not_in_retry')`;

function issueOf(row) {
  const payload = json(row.payload_json, {});
  const media = payload.media || {};
  const provider = String(payload.provider || "");
  return {
    title: String(media.title || payload.title || ""), season: media.season ?? null, episode: media.episode ?? null,
    ...(identityLabel(media.ids) ? { ids: identityLabel(media.ids) } : {}), provider, connectionId: row.connection_id || "", kind: row.kind,
  };
}

/**
 * Open issues of a run's Push out: { issues, counts: { retry, app_side, decide, total }, retryActionIds }.
 * Each issue: { id, type, fix, fixLabel, message, error, count, actionIds, provider, connectionId, kind, title, season, episode, ids? }.
 * `type` is write_failed, provider_limitation, changed or not_applied. Listed up to `limit`; counts are complete.
 */
export function listSummaryIssues(runId, { limit = 500 } = {}) {
  const issues = [];
  const retryActionIds = [];
  const rows = db.prepare(`SELECT * FROM (${LATEST_PUSH_OUT}) ORDER BY id`).all({ runId });
  const unapplied = new Map();
  for (const row of rows) {
    if (row.status === "failed") {
      const base = issueOf(row);
      const verdict = classifyFailedAction({ kind: row.kind, provider: base.provider, error: row.error });
      if (verdict.fix === "retry" && row.kind !== "retry_reject") retryActionIds.push(row.id);
      issues.push({ id: `action-${row.id}`, type: "write_failed", fix: verdict.fix, fixLabel: fixLabel(verdict.fix, base.provider), message: verdict.message, error: row.error || "", count: 1, actionIds: [row.id], ...base });
    } else if (row.status === "succeeded" && row.kind === "push_watched") {
      // Silo: the write landed but other native copies of the group still read unwatched. Provider limit, never retried.
      const limited = json(row.outcome_json, null)?.providerLimitation;
      if (Array.isArray(limited) && limited.length) {
        const base = issueOf(row);
        issues.push({ id: `action-${row.id}`, type: "provider_limitation", fix: "app_side", fixLabel: fixLabel("app_side", base.provider),
          message: `${providerName(base.provider)} kept the write on one copy only (${limited.length} other ${limited.length === 1 ? "copy" : "copies"} still unwatched). Fix it in ${providerName(base.provider)}.`,
          error: "provider_limitation", count: limited.length, actionIds: [row.id], ...base });
      }
    } else if (row.status === "skipped" && SKIP_REASONS[row.error]) {
      const base = issueOf(row);
      const verdict = SKIP_REASONS[row.error];
      issues.push({ id: `action-${row.id}`, type: "changed", fix: verdict.fix, fixLabel: fixLabel(verdict.fix, base.provider), message: verdict.message, error: row.error, count: 1, actionIds: [row.id], ...base });
    } else if (row.status === "skipped" && row.error === "not_applied") {
      // Left unsent because it was never approved: one grouped issue per server.
      const key = row.connection_id || "";
      const entry = unapplied.get(key) || { provider: String(json(row.payload_json, {}).provider || ""), actionIds: [] };
      entry.actionIds.push(row.id);
      unapplied.set(key, entry);
    }
  }
  for (const [connectionId, entry] of unapplied) {
    issues.push({ id: `not-applied-${connectionId || "all"}`, type: "not_applied", fix: "decide", fixLabel: fixLabel("decide"), count: entry.actionIds.length,
      message: `${entry.actionIds.length} write${entry.actionIds.length === 1 ? " was" : "s were"} not approved, so nothing was sent. Decide on Review.`,
      error: "not_applied", actionIds: entry.actionIds.slice(0, 200), provider: entry.provider, connectionId, kind: "push_watched", title: "", season: null, episode: null });
  }
  const counts = { retry: 0, app_side: 0, decide: 0, total: issues.length };
  for (const issue of issues) counts[issue.fix] += 1;
  return { issues: issues.slice(0, Math.max(Number(limit) || 500, 1)), counts, retryActionIds };
}

/** Failed actions that are safe to repeat, optionally limited to the given action ids. */
export function retryableActionIds(runId, onlyIds = null) {
  const { retryActionIds } = listSummaryIssues(runId, { limit: 1 });
  const wanted = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds.map(Number)) : null;
  return wanted ? retryActionIds.filter((id) => wanted.has(id)) : retryActionIds;
}

/** Idempotency keys of the given actions (the identity a rebuilt preview matches them by). */
export function idempotencyKeysOf(actionIds) {
  const keys = new Set();
  for (const id of actionIds) {
    const row = db.prepare("SELECT idempotency_key FROM sync_wizard_actions WHERE id=?").get(Number(id));
    if (row?.idempotency_key) keys.add(row.idempotency_key);
  }
  return keys;
}

/**
 * After a retry preview is planned from fresh server state: a failed write whose item is no longer in the plan (the server now
 * has it watched, for example after the user fixed it) is settled as "no_longer_needed", so it stops being an issue.
 */
export function settleFailedWritesNotPlanned(runId, plannedKeys) {
  const planned = plannedKeys instanceof Set ? plannedKeys : new Set(plannedKeys);
  const settle = db.prepare("UPDATE sync_wizard_actions SET status='skipped', error='no_longer_needed', updated_at=? WHERE id=? AND status='failed'");
  let settled = 0;
  fencedWizardWrite(() => {
    for (const row of db.prepare(`SELECT id, idempotency_key FROM (${LATEST_PUSH_OUT}) WHERE status='failed'`).all({ runId })) {
      if (!planned.has(row.idempotency_key)) settled += settle.run(Date.now(), row.id).changes;
    }
  });
  return settled;
}

/**
 * Makes a finished (completed) run active again at Review, so a retry can plan and apply its failed writes. Refused while
 * another run is active or any write is still in flight. Returns the stage it was reopened from.
 */
export function reopenWizardRun(runId) {
  return db.transaction(() => {
    const run = db.prepare("SELECT id, stage, active FROM sync_wizard_runs WHERE id=?").get(runId);
    if (!run) throw wizardError("Wizard run not found.", "RUN_NOT_FOUND", 404);
    if (run.stage !== "completed") throw wizardError(`This run is ${run.stage}; failed writes cannot be retried.`, "RETRY_NOT_AVAILABLE");
    if (db.prepare("SELECT 1 FROM sync_wizard_runs WHERE active=1").get()) throw wizardError("A Full Sync wizard run is already active.", "RUN_ACTIVE");
    if (db.prepare("SELECT 1 FROM sync_wizard_actions WHERE run_id=? AND status='in_flight'").get(runId)) throw wizardError("A batch is still running; wait for it or cancel it first.", "ACTIONS_IN_FLIGHT");
    db.prepare("UPDATE sync_wizard_runs SET stage='review', stage_status='queued', active=1, finished_at=NULL, updated_at=? WHERE id=?").run(Date.now(), runId);
    return "completed";
  }).immediate();
}
