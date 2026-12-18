// Show rewatch store (plan/active/show-rewatch, Step 1). Tenant-scoped through
// the routed `db` (each tenant has its own database file). This module owns
// run, episode and target rows and their state machine; it never deletes
// watch_history, never sends anything and never queues tracker work.
//
// Target fields are independent (desired_state, operation, status,
// settlement). The plan's labels are derived predicates, see targetState().
import crypto from "node:crypto";
import { bumpDataVersion, db } from "../db.js";

// Run and episode state feeds the Recently watched rail (recentWatchedRewatch.js),
// which is cached on the history version, so every state write bumps it.
const bumpRewatchRail = (reason) => bumpDataVersion(reason);

export const REWATCH_PROVIDERS = Object.freeze(["plex", "emby", "jellyfin", "silo"]);
// Later steps tag tracker intents created by a rewatch completion with this
// key in media_json, so a data wipe can fence them (fenceRewatchOutboundWork).
export const REWATCH_INTENT_MARKER = "rewatchRunId";

export class RewatchConflictError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.status = 409;
    this.detail = detail;
  }
}

const text = (value) => String(value ?? "").trim();
const idOrNull = (value) => text(value) || null;
const intOrNull = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));

// Rewatch reviews use a scoped media_key, like Full Sync wizard reviews, so the
// table's unique media_key index never collides with ordinary reviews and an
// earlier run's review never matches a later run.
export function rewatchReviewMediaKey(mediaKey, runId, connectionId) {
  return `${text(mediaKey)}|rewatch|${text(runId)}|${text(connectionId)}`;
}

// ---- Derived predicates --------------------------------------------------

// SQL form of "this target still protects its episode": not settled and not a
// confirmed restore. Kept identical to targetState().protects.
const PROTECTED_SQL = "t.settlement IS NULL AND NOT (t.operation = 'restore' AND t.status = 'confirmed')";

export function targetState(row = {}) {
  const settled = row.settlement != null;
  const restored = row.operation === "restore" && row.status === "confirmed";
  const quarantined = row.quarantined_at != null;
  const pendingRead = !settled && row.operation === "read" && row.baseline === "unread";
  const skippedUnknown = !settled && row.operation === "read" && row.baseline === "unknown";
  const baselineUnplayed = !settled && row.operation === "read" && row.baseline === "unplayed";
  const resetOutstanding = !settled && row.operation === "reset" && row.status !== "confirmed";
  const confirmedUnplayed = !settled && row.operation === "reset" && row.status === "confirmed";
  const restoring = !settled && row.operation === "restore" && row.status !== "confirmed";
  const protects = !settled && !restored;
  const needsRead = protects && (pendingRead || skippedUnknown || row.status === "uncertain" || quarantined);
  const writeAuthorized = protects && !quarantined && row.operation !== "read"
    && ["pending", "failed"].includes(row.status);
  return {
    pendingRead, skippedUnknown, baselineUnplayed, resetOutstanding, confirmedUnplayed,
    restoring, restored, settled, quarantined,
    settledRemoved: row.settlement === "removed",
    // Inbound automatic history deletion is blocked episode-wide while any
    // target protects; ordinary watched pushes are blocked per connection.
    protects,
    blocksWatchedPush: protects,
    acceptsAppWatchedFlag: confirmedUnplayed || baselineUnplayed,
    needsRead,
    writeAuthorized,
  };
}

// ---- Statements ------------------------------------------------------------

const selectRunStmt = db.prepare("SELECT * FROM rewatch_runs WHERE id = ?");
const selectRunByRequestStmt = db.prepare("SELECT * FROM rewatch_runs WHERE request_id = ?");
const selectActiveRunStmt = db.prepare("SELECT * FROM rewatch_runs WHERE show_key = ? AND status = 'active'");
const selectUnresolvedForShowStmt = db.prepare(`
  SELECT t.* FROM rewatch_targets t JOIN rewatch_runs r ON r.id = t.run_id
  WHERE r.show_key = ? AND ${PROTECTED_SQL}
`);
const insertRunStmt = db.prepare(`
  INSERT INTO rewatch_runs (id, request_id, show_key, show_title, show_title_key, show_imdb_id, show_tmdb_id, show_tvdb_id,
    scope, scope_season, scope_episode, include_specials, status, original_episode_count, started_at, created_at, updated_at)
  VALUES (@id, @request_id, @show_key, @show_title, @show_title_key, @show_imdb_id, @show_tmdb_id, @show_tvdb_id,
    @scope, @scope_season, @scope_episode, @include_specials, 'active', @original_episode_count, @started_at, @now, @now)
`);
const insertEpisodeStmt = db.prepare(`
  INSERT INTO rewatch_episodes (run_id, episode_key, show_key, show_title_key, show_imdb_id, show_tmdb_id, show_tvdb_id,
    imdb_id, tmdb_id, tvdb_id, title, episode_title, season, episode, sort_order, status, created_at, updated_at)
  VALUES (@run_id, @episode_key, @show_key, @show_title_key, @show_imdb_id, @show_tmdb_id, @show_tvdb_id,
    @imdb_id, @tmdb_id, @tvdb_id, @title, @episode_title, @season, @episode, @sort_order, 'pending', @now, @now)
`);
const insertTargetStmt = db.prepare(`
  INSERT INTO rewatch_targets (id, run_id, episode_key, provider, connection_id, server_id, account_id, item_id, mapping_json, created_at, updated_at)
  VALUES (@id, @run_id, @episode_key, @provider, @connection_id, @server_id, @account_id, @item_id, @mapping_json, @now, @now)
`);
const selectTargetStmt = db.prepare("SELECT * FROM rewatch_targets WHERE id = ?");
const selectEpisodesStmt = db.prepare("SELECT * FROM rewatch_episodes WHERE run_id = ? ORDER BY sort_order");
const selectRunTargetsStmt = db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? ORDER BY episode_key, provider, connection_id");
const selectEpisodeTargetsStmt = db.prepare("SELECT * FROM rewatch_targets WHERE run_id = ? AND episode_key = ?");

// ---- Start -------------------------------------------------------------------

function assertProvider(provider) {
  if (!REWATCH_PROVIDERS.includes(provider)) throw new Error(`Unsupported rewatch target provider: ${provider}`);
}

function overlapFor(showKey) {
  if (selectActiveRunStmt.get(showKey)) {
    return new RewatchConflictError("active_run", "A rewatch is already running for this show.");
  }
  const unresolved = selectUnresolvedForShowStmt.all(showKey);
  if (unresolved.length) {
    return new RewatchConflictError("restore_unresolved", "An earlier rewatch of this show still has unresolved server changes.", { targetIds: unresolved.map((row) => row.id) });
  }
  return null;
}

// Creates the run, its frozen episode list and one read-pending target per
// (episode, connection) in one transaction. Duplicate request IDs return the
// original run. Overlapping starts throw RewatchConflictError.
export function createRewatchRun({ requestId, show = {}, scope, season = null, episode = null, includeSpecials = false, episodes = [], targets = [], now = Date.now() } = {}) {
  const request = text(requestId);
  const showKey = text(show.key);
  if (!request) throw new Error("A rewatch start needs a request ID");
  if (!showKey) throw new Error("A rewatch start needs a show key");
  if (!["show", "season", "from_episode"].includes(scope)) throw new Error(`Unsupported rewatch scope: ${scope}`);
  if (!episodes.length) throw new Error("A rewatch start needs at least one episode");
  const episodeKeys = new Set(episodes.map((entry) => text(entry.key)));
  if (episodeKeys.has("") || episodeKeys.size !== episodes.length) throw new Error("Rewatch episodes need unique keys");
  for (const target of targets) {
    assertProvider(target.provider);
    if (!episodeKeys.has(text(target.episodeKey))) throw new Error("A rewatch target names an episode outside the run");
    if (!text(target.connectionId)) throw new Error("A rewatch target needs a connection ID");
  }
  const ids = show.ids || {};
  const showTitleKey = text(show.titleKey);
  const run = db.transaction(() => {
    const existing = selectRunByRequestStmt.get(request);
    if (existing) {
      if (existing.show_key !== showKey) throw new RewatchConflictError("request_conflict", "This request ID was already used for another show.");
      return { run: existing, duplicate: true };
    }
    const overlap = overlapFor(showKey);
    if (overlap) throw overlap;
    const id = crypto.randomUUID();
    insertRunStmt.run({
      id, request_id: request, show_key: showKey, show_title: text(show.title), show_title_key: showTitleKey,
      show_imdb_id: idOrNull(ids.imdb), show_tmdb_id: idOrNull(ids.tmdb), show_tvdb_id: idOrNull(ids.tvdb),
      scope, scope_season: intOrNull(season), scope_episode: intOrNull(episode), include_specials: includeSpecials ? 1 : 0,
      original_episode_count: episodes.length, started_at: now, now,
    });
    episodes.forEach((entry, index) => {
      const episodeIds = entry.ids || {};
      insertEpisodeStmt.run({
        run_id: id, episode_key: text(entry.key), show_key: showKey, show_title_key: showTitleKey,
        show_imdb_id: idOrNull(ids.imdb), show_tmdb_id: idOrNull(ids.tmdb), show_tvdb_id: idOrNull(ids.tvdb),
        imdb_id: idOrNull(episodeIds.imdb), tmdb_id: idOrNull(episodeIds.tmdb), tvdb_id: idOrNull(episodeIds.tvdb),
        title: text(entry.title), episode_title: idOrNull(entry.episodeTitle),
        season: intOrNull(entry.season) ?? 0, episode: intOrNull(entry.episode) ?? 0, sort_order: index, now,
      });
    });
    for (const target of targets) {
      insertTargetStmt.run({
        id: crypto.randomUUID(), run_id: id, episode_key: text(target.episodeKey), provider: target.provider,
        connection_id: text(target.connectionId), server_id: text(target.serverId), account_id: text(target.accountId),
        item_id: text(target.itemId), mapping_json: JSON.stringify(target.mapping || {}), now,
      });
    }
    bumpRewatchRail("rewatchRunStarted");
    return { run: selectRunStmt.get(id), duplicate: false };
  });
  try {
    return run.immediate();
  } catch (error) {
    // A concurrent start on another process can still win the partial unique
    // index between our check and insert; report it as the same overlap.
    if (error?.code === "SQLITE_CONSTRAINT_UNIQUE") {
      const existing = selectRunByRequestStmt.get(request);
      if (existing && existing.show_key === showKey) return { run: existing, duplicate: true };
      throw overlapFor(showKey) || new RewatchConflictError("active_run", "A rewatch is already running for this show.");
    }
    throw error;
  }
}

export const getRewatchRun = (runId) => selectRunStmt.get(text(runId)) || null;
export const getActiveRewatchRun = (showKey) => selectActiveRunStmt.get(text(showKey)) || null;
export const listRewatchEpisodes = (runId) => selectEpisodesStmt.all(text(runId));
export const listRewatchTargets = (runId) => selectRunTargetsStmt.all(text(runId));
export const getRewatchTarget = (targetId) => selectTargetStmt.get(text(targetId)) || null;

// ---- Target transitions ------------------------------------------------------
// Every transition is conditional on the generation the caller saw, so a late
// result after Stop, completion, removal, restore or wipe changes nothing.

function rejected(reason) {
  return { ok: false, reason };
}

function transitionTarget(targetId, generation, guard, apply) {
  return db.transaction(() => {
    const row = selectTargetStmt.get(text(targetId));
    if (!row) return rejected("missing");
    if (Number(generation) !== row.generation) return rejected("stale_generation");
    const reason = guard(row);
    if (reason) return rejected(reason);
    const patch = { ...apply(row), updated_at: Date.now() };
    const columns = Object.keys(patch);
    db.prepare(`UPDATE rewatch_targets SET ${columns.map((column) => `${column} = @${column}`).join(", ")} WHERE id = @id AND generation = @expected`)
      .run({ ...patch, id: row.id, expected: row.generation });
    return { ok: true, target: selectTargetStmt.get(row.id) };
  }).immediate();
}

// Persists the original state from the first successful read. A known
// snapshot (watched or unplayed) is never overwritten; an unknown read keeps
// the target read-only.
// Step 4: the first read also freezes the remote item ID and mapping when the
// row was created without them; a frozen ID is never replaced.
export function recordTargetBaseline(targetId, { generation, watched, observedAt = Date.now(), watchedAt = null, resumeMs = null, itemId = "", mapping = null, error = "" } = {}) {
  return transitionTarget(targetId, generation, (row) => {
    if (row.settlement) return "settled";
    if (row.operation !== "read") return "not_reading";
    if (["watched", "unplayed"].includes(row.baseline)) return "baseline_recorded";
    if (row.item_id && text(itemId) && row.item_id !== text(itemId)) return "item_changed";
    return null;
  }, (row) => ({ ...(!row.item_id && text(itemId) ? { item_id: text(itemId), ...(mapping ? { mapping_json: JSON.stringify(mapping) } : {}) } : {}), ...baselinePatch() }));
  function baselinePatch() {
    if (watched === true) {
      return {
        baseline: "watched", original_watched: 1, original_observed_at: observedAt, original_watched_at: idOrNull(watchedAt),
        original_resume_ms: intOrNull(resumeMs), latest_watched: 1, latest_observed_at: observedAt,
        operation: "reset", desired_state: "unplayed", status: "pending", error: "", quarantined_at: null,
      };
    }
    if (watched === false) {
      return {
        baseline: "unplayed", original_watched: 0, original_observed_at: observedAt, original_resume_ms: intOrNull(resumeMs),
        latest_watched: 0, latest_observed_at: observedAt, status: "confirmed", error: "", quarantined_at: null,
      };
    }
    return { baseline: "unknown", status: "failed", error: text(error) || "Current watched state could not be read" };
  }
}

// A server that was read cleanly and does not have the show or episode has
// nothing to reset: the target settles at once, gets no write and never blocks
// a later start. `progress_status = 'skipped'` marks it apart from a removal.
export function recordTargetAbsent(targetId, { generation, reason = "", now = Date.now() } = {}) {
  return transitionTarget(targetId, generation, (row) => {
    if (row.settlement) return "settled";
    return row.operation === "read" && ["unread", "unknown"].includes(row.baseline) ? null : "not_reading";
  }, () => ({ settlement: "removed", settled_at: now, progress_status: "skipped", status: "confirmed", error: text(reason), quarantined_at: null }));
}

// Step 4: records why outstanding work is waiting (offline, playback in
// progress) without changing its state or generation.
export function noteRewatchTargetError(targetId, { generation, error = "" } = {}) {
  return transitionTarget(targetId, generation, (row) => (row.status === "in_flight" ? "in_flight" : null), () => ({ error: text(error) }));
}

// Claims a reset or restore write. Unknown baselines, uncertain writes,
// quarantined targets and settled targets are never authorized.
export function beginTargetWrite(targetId, { generation } = {}) {
  return transitionTarget(targetId, generation, (row) => {
    const state = targetState(row);
    if (state.settled) return "settled";
    if (row.operation === "read") return "read_only";
    if (state.quarantined) return "quarantined";
    if (row.status === "uncertain") return "reconcile_first";
    if (!state.writeAuthorized) return "not_outstanding";
    return null;
  }, (row) => ({ status: "in_flight", generation: row.generation + 1, attempts: row.attempts + 1, error: "" }));
}

export function recordTargetWriteResult(targetId, { generation, outcome, error = "", echoExpiresAt = null, now = Date.now() } = {}) {
  if (!["confirmed", "failed", "uncertain"].includes(outcome)) throw new Error(`Unsupported write outcome: ${outcome}`);
  return transitionTarget(targetId, generation, (row) => (row.status === "in_flight" ? null : "not_in_flight"), (row) => {
    const patch = { status: outcome, error: outcome === "confirmed" ? "" : text(error) };
    if (outcome === "confirmed") {
      patch.latest_watched = row.operation === "restore" ? 1 : 0;
      patch.latest_observed_at = now;
      if (row.operation === "restore") Object.assign(patch, { settlement: "cancelled", settled_at: now, echo_expires_at: intOrNull(echoExpiresAt) });
    }
    return patch;
  });
}

// Resolves an uncertain write or a quarantined target against a fresh server
// read. A quarantined target whose server state no longer matches what the
// run expects is paused (failed) for an explicit retry, never re-sent.
export function reconcileTarget(targetId, { generation, watched, observedAt = Date.now() } = {}) {
  return transitionTarget(targetId, generation, (row) => {
    if (row.status === "in_flight") return "in_flight";
    if (row.status !== "uncertain" && row.quarantined_at == null) return "nothing_to_reconcile";
    if (watched !== true && watched !== false) return "unknown";
    return null;
  }, (row) => {
    const patch = { latest_watched: watched ? 1 : 0, latest_observed_at: observedAt, quarantined_at: null, generation: row.generation + 1, error: "" };
    const wanted = row.operation === "restore";
    if (row.operation === "read") return patch;
    // A settled target only records what the server now shows.
    if (row.settlement) return { ...patch, status: watched === wanted ? "confirmed" : "failed" };
    if (watched === wanted) {
      patch.status = "confirmed";
      if (row.operation === "restore") Object.assign(patch, { settlement: "cancelled", settled_at: observedAt });
    } else if (row.quarantined_at != null) {
      Object.assign(patch, { status: "failed", error: "Server state changed since the backup; retry to continue" });
    } else {
      patch.status = "pending";
    }
    return patch;
  });
}

export function recordTargetProgress(targetId, { generation, status, error = "" } = {}) {
  if (!["pending", "cleared", "failed", "skipped"].includes(status)) throw new Error(`Unsupported progress status: ${status}`);
  return transitionTarget(targetId, generation, () => null, () => ({ progress_status: status, progress_error: status === "failed" ? text(error) : "" }));
}

// Local progress is snapshotted once per episode; later calls keep the first.
export function snapshotEpisodeProgress(runId, episodeKey, { progress = null, source = "", revision = null, now = Date.now() } = {}) {
  return db.prepare(`UPDATE rewatch_episodes SET progress_snapshot_json = ?, progress_snapshot_source = ?, progress_snapshot_revision = ?,
      progress_snapshot_at = ?, updated_at = ? WHERE run_id = ? AND episode_key = ? AND progress_snapshot_at IS NULL`)
    .run(JSON.stringify(progress), text(source), intOrNull(revision), now, now, text(runId), text(episodeKey)).changes === 1;
}

// ---- Completion and Stop -------------------------------------------------------

// Stop, and an explicit unwatch of one episode, close the matching pending
// rewatch reviews (Step 3), so a later approval or dismissal cannot act.
function invalidateRewatchReviews(runId, episodeKey, now) {
  db.prepare(`UPDATE manual_watch_reviews SET status = 'dismissed', decision_mode = 'rewatch_invalidated', updated_at = ?, reviewed_at = ?
    WHERE rewatch_run_id = ? AND status = 'pending' AND (? IS NULL OR rewatch_episode_key = ?)`).run(now, now, text(runId), episodeKey == null ? null : text(episodeKey), text(episodeKey));
}

// Conditional: only a pending episode of an active run completes. Its targets
// settle as completed and any in-flight write becomes uncertain. The run's
// original total never changes; the run completes once nothing is pending.
export function completeRewatchEpisode({ runId, episodeKey, watchRef = null, completedAt = Date.now() } = {}) {
  return db.transaction(() => {
    const run = selectRunStmt.get(text(runId));
    if (!run || run.status !== "active") return rejected("run_not_active");
    const changed = db.prepare(`UPDATE rewatch_episodes SET status = 'completed', completed_at = ?, watch_ref = ?, updated_at = ?
      WHERE run_id = ? AND episode_key = ? AND status = 'pending'`).run(completedAt, idOrNull(watchRef), completedAt, run.id, text(episodeKey)).changes;
    if (!changed) return rejected("episode_not_pending");
    db.prepare(`UPDATE rewatch_targets SET settlement = 'completed', settled_at = ?, generation = generation + 1,
        status = CASE WHEN status = 'in_flight' THEN 'uncertain' ELSE status END, updated_at = ?
      WHERE run_id = ? AND episode_key = ? AND settlement IS NULL`).run(completedAt, completedAt, run.id, text(episodeKey));
    const pending = db.prepare("SELECT COUNT(*) AS c FROM rewatch_episodes WHERE run_id = ? AND status = 'pending'").get(run.id).c;
    if (!pending) db.prepare("UPDATE rewatch_runs SET status = 'completed', ended_at = ?, updated_at = ? WHERE id = ?").run(completedAt, completedAt, run.id);
    bumpRewatchRail("rewatchEpisodeCompleted");
    return { ok: true, runCompleted: !pending };
  }).immediate();
}

// Stop ends the whole run. Only targets that were originally watched and that
// this run actually reset (confirmed) or may have reset (in flight or
// uncertain) move to restore; uncertain ones must be reconciled first. All
// other open targets of unfinished episodes are cancelled.
export function stopRewatchRun(runId, { now = Date.now() } = {}) {
  return db.transaction(() => {
    const run = selectRunStmt.get(text(runId));
    if (!run) return rejected("missing");
    if (run.status !== "active") return { ok: true, alreadyEnded: true, run };
    db.prepare("UPDATE rewatch_episodes SET status = 'cancelled', updated_at = ? WHERE run_id = ? AND status = 'pending'").run(now, run.id);
    db.prepare(`UPDATE rewatch_targets SET operation = 'restore', desired_state = 'watched',
        status = CASE WHEN status = 'confirmed' THEN 'pending' ELSE 'uncertain' END,
        generation = generation + 1, error = '', updated_at = ?
      WHERE run_id = ? AND settlement IS NULL AND operation = 'reset' AND baseline = 'watched'
        AND status IN ('confirmed', 'in_flight', 'uncertain')`).run(now, run.id);
    db.prepare(`UPDATE rewatch_targets SET settlement = 'cancelled', settled_at = ?, generation = generation + 1,
        status = CASE WHEN status = 'in_flight' THEN 'uncertain' ELSE status END, updated_at = ?
      WHERE run_id = ? AND settlement IS NULL AND operation <> 'restore'`).run(now, now, run.id);
    db.prepare("UPDATE rewatch_runs SET status = 'stopped', ended_at = ?, updated_at = ? WHERE id = ?").run(now, now, run.id);
    invalidateRewatchReviews(run.id, null, now);
    bumpRewatchRail("rewatchRunStopped");
    return { ok: true, alreadyEnded: false, run: selectRunStmt.get(run.id) };
  }).immediate();
}

// Explicit Plekt unwatch (Step 2): the user's decision ends this episode's
// rewatch work. Its targets settle as cancelled (no reset, read or restore is
// sent afterwards; an in-flight write becomes uncertain), the episode is
// cancelled if still pending, and an active run with nothing pending ends as
// `stopped` (Decision 12): the user ended it, so it is not reported completed.
// Nothing here touches watch_history.
export function cancelRewatchEpisodeWork({ runId, episodeKey, now = Date.now() } = {}) {
  return db.transaction(() => {
    const run = selectRunStmt.get(text(runId));
    if (!run) return rejected("missing");
    const episodeChanged = db.prepare(`UPDATE rewatch_episodes SET status = 'cancelled', updated_at = ?
      WHERE run_id = ? AND episode_key = ? AND status = 'pending'`).run(now, run.id, text(episodeKey)).changes;
    const targetsChanged = db.prepare(`UPDATE rewatch_targets SET settlement = 'cancelled', settled_at = ?, generation = generation + 1,
        status = CASE WHEN status = 'in_flight' THEN 'uncertain' ELSE status END, updated_at = ?
      WHERE run_id = ? AND episode_key = ? AND settlement IS NULL`).run(now, now, run.id, text(episodeKey)).changes;
    if (!episodeChanged && !targetsChanged) return rejected("nothing_outstanding");
    invalidateRewatchReviews(run.id, episodeKey, now);
    const pending = db.prepare("SELECT COUNT(*) AS c FROM rewatch_episodes WHERE run_id = ? AND status = 'pending'").get(run.id).c;
    const runEnded = run.status === "active" && !pending;
    if (runEnded) db.prepare("UPDATE rewatch_runs SET status = 'stopped', ended_at = ?, updated_at = ? WHERE id = ?").run(now, now, run.id);
    bumpRewatchRail("rewatchEpisodeCancelled");
    return { ok: true, runEnded };
  }).immediate();
}

// ---- Recovery ------------------------------------------------------------------

// Ordinary restart: a write that was in flight may or may not have landed.
export function recoverRewatchAfterRestart({ now = Date.now() } = {}) {
  return db.prepare(`UPDATE rewatch_targets SET status = 'uncertain', generation = generation + 1, updated_at = ?
    WHERE status = 'in_flight'`).run(now).changes;
}

// Backup restore: remote servers did not roll back with the database, so
// every open target is quarantined (reads only) until a fresh reconciliation.
export function quarantineRewatchAfterRestore({ now = Date.now() } = {}) {
  return db.transaction(() => {
    recoverRewatchAfterRestart({ now });
    return db.prepare(`UPDATE rewatch_targets SET quarantined_at = ?, generation = generation + 1, updated_at = ?
      WHERE settlement IS NULL`).run(now, now).changes;
  }).immediate();
}

// Work a runner may pick up: reads first (unread, unknown, uncertain or
// quarantined), then authorized writes.
export function listOutstandingRewatchTargets({ connectionId = null } = {}) {
  const rows = connectionId
    ? db.prepare("SELECT * FROM rewatch_targets WHERE settlement IS NULL AND connection_id = ? ORDER BY created_at, id").all(text(connectionId))
    : db.prepare("SELECT * FROM rewatch_targets WHERE settlement IS NULL ORDER BY created_at, id").all();
  return rows.map((row) => ({ row, state: targetState(row) }))
    .filter(({ state }) => state.needsRead || state.writeAuthorized)
    .map(({ row, state }) => ({ ...row, action: state.needsRead ? "read" : row.operation }));
}

// ---- Identity and protection ---------------------------------------------------
// Matching ignores run status: a stopped run with an unconfirmed restore still
// protects its episodes. `ids` are episode-level IDs; `showIds` are show IDs.

const matchSql = `
  SELECT e.*, r.status AS run_status FROM rewatch_episodes e JOIN rewatch_runs r ON r.id = e.run_id
  WHERE (@episode_key <> '' AND e.episode_key = @episode_key)
     OR (@imdb <> '' AND e.imdb_id = @imdb) OR (@tmdb <> '' AND e.tmdb_id = @tmdb) OR (@tvdb <> '' AND e.tvdb_id = @tvdb)
     OR (@season IS NOT NULL AND @episode IS NOT NULL AND e.season = @season AND e.episode = @episode AND (
          (@show_key <> '' AND e.show_key = @show_key) OR (@title_key <> '' AND e.show_title_key = @title_key)
       OR (@show_imdb <> '' AND e.show_imdb_id = @show_imdb) OR (@show_tmdb <> '' AND e.show_tmdb_id = @show_tmdb)
       OR (@show_tvdb <> '' AND e.show_tvdb_id = @show_tvdb)))
`;

export function findRewatchEpisodeMatches(media = {}) {
  const ids = media.ids || {};
  const showIds = media.showIds || {};
  return db.prepare(matchSql).all({
    episode_key: text(media.episodeKey), imdb: text(ids.imdb), tmdb: text(ids.tmdb), tvdb: text(ids.tvdb),
    season: intOrNull(media.season), episode: intOrNull(media.episode), show_key: text(media.showKey), title_key: text(media.showTitleKey),
    show_imdb: text(showIds.imdb), show_tmdb: text(showIds.tmdb), show_tvdb: text(showIds.tvdb),
  });
}

function protectingTargets(match, connectionId = null) {
  return selectEpisodeTargetsStmt.all(match.run_id, match.episode_key)
    .filter((row) => targetState(row).protects && (connectionId == null || row.connection_id === connectionId));
}

// Episode-wide: blocks automatic history deletion from any reporting connection.
export function isRewatchEpisodeInboundProtected(media = {}) {
  return findRewatchEpisodeMatches(media).some((match) => (match.status === "pending" && match.run_status === "active") || protectingTargets(match).length > 0);
}

// Per connection: blocks ordinary watched pushes to this connection only.
export function isRewatchConnectionProtected(media = {}, connectionId = "") {
  const id = text(connectionId);
  return Boolean(id) && findRewatchEpisodeMatches(media).some((match) => protectingTargets(match, id).length > 0);
}

export function rewatchRunProgress(runId) {
  const run = getRewatchRun(runId);
  if (!run) return null;
  const counts = { pending: 0, completed: 0, cancelled: 0 };
  for (const row of listRewatchEpisodes(run.id)) counts[row.status] += 1;
  const targets = listRewatchTargets(run.id).map((row) => targetState(row));
  return {
    runId: run.id, status: run.status, total: run.original_episode_count, ...counts,
    restorationPending: targets.filter((state) => state.restoring).length,
    unresolvedTargets: targets.filter((state) => state.protects).length,
  };
}

// ---- Connection removal ----------------------------------------------------------

// Removing or superseding a connection settles all of its open targets in
// every run. An offline connection is never passed here.
export function settleRewatchTargetsForConnections(connectionIds = [], { now = Date.now() } = {}) {
  const ids = [...new Set(connectionIds.map(text).filter(Boolean))];
  if (!ids.length) return 0;
  return db.transaction(() => {
    const marks = ids.map(() => "?").join(",");
    const runIds = db.prepare(`SELECT DISTINCT run_id FROM rewatch_targets WHERE settlement IS NULL AND connection_id IN (${marks})`).all(...ids).map((row) => row.run_id);
    const changes = db.prepare(`UPDATE rewatch_targets SET settlement = 'removed', settled_at = ?, generation = generation + 1,
        status = CASE WHEN status = 'in_flight' THEN 'uncertain' ELSE status END, quarantined_at = NULL, updated_at = ?
      WHERE settlement IS NULL AND connection_id IN (${marks})`).run(now, now, ...ids).changes;
    // Decision 24: removing the last active target of an active run ends it
    // (stopped). Nothing is restored on the removed servers (Decision 8).
    for (const runId of runIds) {
      const run = selectRunStmt.get(runId);
      if (run?.status !== "active") continue;
      const open = db.prepare("SELECT COUNT(*) AS c FROM rewatch_targets WHERE run_id = ? AND settlement IS NULL").get(runId).c;
      if (open) continue;
      db.prepare("UPDATE rewatch_episodes SET status = 'cancelled', updated_at = ? WHERE run_id = ? AND status = 'pending'").run(now, runId);
      db.prepare("UPDATE rewatch_runs SET status = 'stopped', ended_at = ?, updated_at = ? WHERE id = ?").run(now, now, runId);
      invalidateRewatchReviews(runId, null, now);
      bumpRewatchRail("rewatchRunEndedByRemoval");
    }
    return changes;
  }).immediate();
}

// ---- Data wipes ------------------------------------------------------------------

const REWATCH_WIPE_SCOPES = new Set(["history", "all", "factory"]);

// Runs a wipe would discard while they still matter: active, or with targets
// that still protect an episode (unresolved restores included).
export function rewatchWipeSummary(scope) {
  if (!REWATCH_WIPE_SCOPES.has(scope)) return null;
  const rows = db.prepare(`
    SELECT r.id, r.status, r.revision,
      (SELECT COUNT(*) FROM rewatch_targets t WHERE t.run_id = r.id AND ${PROTECTED_SQL}) AS unresolved
    FROM rewatch_runs r ORDER BY r.id
  `).all().filter((row) => row.status === "active" || row.unresolved > 0);
  const tenant = text(db.name);
  const revision = crypto.createHash("sha256")
    .update(JSON.stringify([tenant, scope, rows.map((row) => [row.id, row.revision])]))
    .digest("hex").slice(0, 32);
  return {
    activeRuns: rows.filter((row) => row.status === "active").length,
    unresolvedRuns: rows.filter((row) => row.status !== "active").length,
    unresolvedTargets: rows.reduce((sum, row) => sum + row.unresolved, 0),
    revision,
  };
}

// A missing revision is accepted only when nothing rewatch-related would be
// discarded; anything else must match the current preview exactly.
export function rewatchWipeRevisionMatches(scope, suppliedRevision) {
  const summary = rewatchWipeSummary(scope);
  if (!summary) return true;
  const supplied = text(suppliedRevision);
  if (!supplied) return summary.activeRuns === 0 && summary.unresolvedTargets === 0;
  return supplied === summary.revision;
}

// Called inside the wipe's write transaction, before the rewatch tables are
// cleared. Deleting the rows is itself the durable fence (every later result
// is generation-checked against a row that no longer exists); this also
// cancels unsent tracker intents that a rewatch completion queued.
export function fenceRewatchOutboundWork({ now = Date.now() } = {}) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tracker_write_intents'").get();
  if (!exists) return 0;
  return db.prepare(`UPDATE tracker_write_intents SET status = 'cancelled', settled_at = ?, updated_at = ?,
      last_error = 'Cancelled by a data wipe during a rewatch'
    WHERE settled_at IS NULL AND status IN ('pending', 'retry', 'review', 'uncertain')
      AND json_valid(media_json) AND json_extract(media_json, '$.${REWATCH_INTENT_MARKER}') IS NOT NULL`).run(now, now).changes;
}
