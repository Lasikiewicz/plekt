// Show rewatch runner (plan/active/show-rewatch, Step 4): Start, Stop, retry,
// background reads and writes, restart recovery and the shared summary.
//
// Order (plan.md "Recovery and event ordering"): rows are created in one
// transaction with unread baselines, then each connection is read once for
// the whole show, then each baseline is persisted, and only then may a reset
// be sent. Every write is claimed through a generation-checked transition, so
// a result arriving after Stop, completion, removal or a wipe changes nothing.
// Resets go only to media servers (includeTrackers: false); restores carry the
// target IDs in REWATCH_RESTORE_KEY so the central guard lets exactly them
// through. watch_history and playstate are never touched here.
import { bumpUpNextVersion, db } from "../db.js";
import {
  beginTargetWrite, createRewatchRun, getActiveRewatchRun, getRewatchRun, getRewatchTarget, listRewatchEpisodes,
  listRewatchTargets, noteRewatchTargetError, reconcileTarget, recordTargetAbsent, recordTargetBaseline, recordTargetProgress,
  recordTargetWriteResult, recoverRewatchAfterRestart, RewatchConflictError, REWATCH_PROVIDERS, snapshotEpisodeProgress,
  stopRewatchRun, targetState,
} from "./rewatchState.js";
import { LEFT_OUT_APPROVED_KEY, leftOutTitleReason } from "./leftOutTitles.js";
import { REWATCH_RESTORE_KEY, rewatchShowTitleKey } from "./rewatchShield.js";
export { markActiveRewatchRows } from "./recentWatchedRewatch.js";
import { REWATCH_BASELINE_READERS, coordinateKey } from "./rewatchBaseline.js";
import { readEpisodeOrder } from "./episodeOrder.js";
import { isAlternateOrder } from "./tvdbOrderTypes.js";
import { clearRewatchResumeRows, rewatchClearTarget, rewatchResumeRows } from "./rewatchResume.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { watchedPlayedSyncEnabled } from "./syncFlags.js";
import { targetsForMedia } from "./syncConnectionRouting.js";
import {
  completeDispatchTracking, dispatchProgressKey, finishDispatchTracking, markReservedDispatchStarted, reserveDispatchBatch,
  syncMediaPlaystate, syncMediaUnplayedPlaystate,
} from "./syncOrchestrator.js";
import { appendSyncHistory, loadMediaConfig } from "./configStore.js";
import { createLoopStore } from "./loopStore.js";
import { queryShowDetail } from "./dataRepo.js";
import { fetchLiveSessions, isTerminalLiveSession } from "./liveSessions.js";
import { withOutboundRequestGuard } from "./outbound.js";

export const REWATCH_RESTORE_ECHO_MS = 15 * 60 * 1000;
export const REWATCH_AUTO_RETRY_MS = 5 * 60 * 1000;
const PLAYBACK_WAIT = "Waiting for playback to finish on this server before restoring";

const text = (value) => String(value ?? "").trim();
const int = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

// ---- Show, episodes and connections -------------------------------------------

export function rewatchShowKey(show = {}) {
  for (const kind of ["tmdb", "tvdb", "imdb"]) if (text(show[`${kind}_id`])) return `${kind}:${text(show[`${kind}_id`]).toLowerCase()}`;
  const titleKey = rewatchShowTitleKey(show.title);
  return titleKey ? `title:${titleKey}` : "";
}

const isWatchedRow = (row = {}) => !["unwatched", "unplayed"].includes(text(row.sync_action || row.syncAction || "watched").toLowerCase());

// Specials (Season 0) are a whole-show choice only (plan Decision 1). For a season
// or from-episode scope the flag is ignored, so the API matches the dialog.
export function specialsRequested(scope, includeSpecials) {
  return scope === "show" && includeSpecials === true;
}

// Watched episodes of the show in scope, in season/episode order. Season 0 is
// included only for a whole-show run with Include specials, or when a from-episode
// run starts in it.
export function expandRewatchEpisodes(show = {}, { scope, season = null, episode = null, includeSpecials = false } = {}) {
  const fromSeason = int(season);
  const fromEpisode = int(episode);
  const specials = specialsRequested(scope, includeSpecials);
  const seen = new Set();
  const out = [];
  for (const row of show.episodes || []) {
    const s = int(row.season);
    const e = int(row.episode);
    const key = text(row.media_key || row.mediaKey);
    if (s == null || e == null || !key || !isWatchedRow(row)) continue;
    const coords = `${s}:${e}`;
    if (seen.has(coords) || seen.has(key)) continue;
    let inScope = false;
    if (scope === "show") inScope = s > 0 || specials;
    else if (scope === "season") inScope = s === fromSeason;
    else if (scope === "from_episode") inScope = (s === fromSeason && e >= fromEpisode) || (s > fromSeason && s > 0);
    if (!inScope) continue;
    seen.add(coords);
    seen.add(key);
    out.push({ key, title: text(row.title), episodeTitle: text(row.episode_title || row.episodeTitle) || null, season: s, episode: e });
  }
  return out.sort((a, b) => a.season - b.season || a.episode - b.episode);
}

const accountOf = (conn = {}) => text(conn.userId || conn.accountId || conn.plexAccountId || conn.profileId || conn.remoteUserId);

// Every enabled media server with an eligibility verdict. A blocked connection
// is never recorded as a target, so it can never be reported as reset.
export function rewatchConnectionChoices(config = {}) {
  const syncOn = watchedPlayedSyncEnabled();
  return listEffectiveServerConnections(config, { includeDisabled: false })
    .filter((conn) => REWATCH_PROVIDERS.includes(conn.provider))
    .map((conn) => {
      const probe = { type: "episode", source: "manual", isValid: true, syncTargetConnections: [{ connectionId: conn.connectionId, provider: conn.provider }] };
      let reason = "";
      if (!syncOn) reason = "Watched/played syncing is disabled.";
      else if (!targetsForMedia(probe, config, "unwatched").length) reason = "This server's sync settings do not accept unwatched state.";
      return {
        connectionId: conn.connectionId, provider: conn.provider, serverId: text(conn.serverId), serverName: text(conn.serverName),
        // Silo labels fall back to the profile name when there is no server name (rewatch-server-labels.js).
        profileName: text(conn.profileName),
        accountId: accountOf(conn), eligible: !reason, reason, connection: conn,
      };
    });
}

const publicChoice = ({ connection, ...rest }) => rest;

// ---- Local progress ---------------------------------------------------------------

function findLocalProgress(run, episode) {
  const byKey = db.prepare("SELECT * FROM playback_progress WHERE media_key = ?").get(episode.key);
  if (byKey) return byKey;
  const ids = [run.show_tvdb_id, run.show_tmdb_id, run.show_imdb_id].map(text);
  return db.prepare(`SELECT * FROM playback_progress WHERE media_type = 'episode' AND season = ? AND episode = ?
    AND ((? <> '' AND tvdb_id = ?) OR (? <> '' AND tmdb_id = ?) OR (? <> '' AND imdb_id = ?)) ORDER BY updated_at DESC LIMIT 1`)
    .get(episode.season, episode.episode, ids[0], ids[0], ids[1], ids[1], ids[2], ids[2]) || null;
}

const progressSourceMatches = (source, target) => Boolean(source) && (source === target.connection_id || source === target.provider);

// Clears Plekt's own resume row only after a confirmed reset on the
// connection that reported it, and only if the row is exactly the snapshot.
function clearLocalProgress(target, generation) {
  const cleared = db.transaction(() => {
    const row = getRewatchTarget(target.id);
    if (!row || row.generation !== generation || row.settlement) return false;
    const episode = db.prepare("SELECT * FROM rewatch_episodes WHERE run_id = ? AND episode_key = ?").get(row.run_id, row.episode_key);
    const snapshot = episode?.progress_snapshot_json ? JSON.parse(episode.progress_snapshot_json) : null;
    if (!snapshot?.media_key || !progressSourceMatches(text(episode.progress_snapshot_source), row)) return false;
    return db.prepare("DELETE FROM playback_progress WHERE media_key = ? AND updated_at IS ?").run(snapshot.media_key, snapshot.updated_at ?? null).changes > 0;
  }).immediate();
  if (cleared) bumpUpNextVersion();
  return cleared;
}

// ---- Dispatch media and outcomes ----------------------------------------------------

function targetMedia(run, episode, target, extra = {}) {
  return {
    type: "episode", source: "manual", isValid: true, title: episode.title || run.show_title, showTitle: run.show_title,
    ids: { imdb: run.show_imdb_id || undefined, tmdb: run.show_tmdb_id || undefined, tvdb: run.show_tvdb_id || undefined },
    season: episode.season, episode: episode.episode, media_key: episode.episode_key, itemId: target.item_id || undefined,
    syncTargetConnections: [{ connectionId: target.connection_id, provider: target.provider }],
    rewatchRunId: run.id, ...extra,
  };
}

const UNCERTAIN_ERROR = /timeout|timed out|abort|socket|econnreset|fetch failed|network/i;
const SILO_RESTORE_READBACK = /newer local state|did not reflect/i;

function outcomeOf(summary, thrown) {
  if (thrown) return { outcome: "uncertain", error: text(thrown.message || thrown) };
  const states = Array.isArray(summary?.targetStates) ? summary.targetStates : [];
  const settled = summary?.results?.[0];
  if (!states.length) return { outcome: "failed", error: text(summary?.details) || "No matching sync destination" };
  const state = states[0];
  if (state.status === "success") return { outcome: "confirmed", progressClearError: text(settled?.value?.progressClearError) };
  if (state.status === "error") {
    const reason = settled?.status === "rejected" ? settled.reason : null;
    const uncertain = reason?.uncertain === true || UNCERTAIN_ERROR.test(text(reason?.message || state.detail));
    return { outcome: uncertain ? "uncertain" : "failed", error: text(state.detail) || "Write failed" };
  }
  // Skipped (policy, not found, deferred) is a failure with its reason.
  return { outcome: "failed", error: text(state.detail) || "Skipped by sync settings" };
}

// ---- Run processing -----------------------------------------------------------------

const locks = new Map();
function withRunLock(runId, fn) {
  const key = `${text(db.name)}|${runId}`;
  const previous = locks.get(key) || Promise.resolve();
  const next = previous.catch(() => null).then(fn);
  const tail = next.catch(() => null);
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}

function defaultDeps(deps = {}) {
  return {
    loadConfig: loadMediaConfig, loadShow: (show) => queryShowDetail(show), readers: REWATCH_BASELINE_READERS,
    dispatchUnplayed: syncMediaUnplayedPlaystate, dispatchWatched: syncMediaPlaystate, appendHistory: appendSyncHistory,
    liveSessions: fetchLiveSessions, loopStore: createLoopStore, now: Date.now, ...deps,
  };
}

const recent = (row, d) => d.now() - Number(row.updated_at || 0) < REWATCH_AUTO_RETRY_MS;

// Exact connection ID only (never a server name). Identity is checked before
// every read and write; eligibility (settings) before every write.
function identityBlock(row, choice) {
  if (!choice) return "This server is not connected; the change waits until it is back or removed.";
  if (choice.provider !== row.provider) return "The connection now points at a different app; Stop the rewatch.";
  if (row.server_id && choice.serverId && row.server_id !== choice.serverId) return "The connection now points at a different server; Stop the rewatch.";
  if (row.account_id && choice.accountId && row.account_id !== choice.accountId) return "The server account changed; Stop the rewatch.";
  return "";
}
const revalidate = (row, choice) => identityBlock(row, choice) || (choice.eligible ? "" : choice.reason);

async function readConnection(run, rows, choice, episodes, d) {
  const reader = d.readers[rows[0].provider];
  let result = null;
  let error = "";
  const blocked = identityBlock(rows[0], choice);
  if (blocked) error = blocked;
  else {
    try { result = await reader(choice.connection, run); } catch (caught) { error = `Could not read this server: ${text(caught?.message || caught)}`; }
  }
  for (const row of rows) {
    const episode = episodes.get(row.episode_key);
    const state = result?.episodes?.get(coordinateKey(episode?.season, episode?.episode));
    const fresh = getRewatchTarget(row.id);
    if (!fresh || fresh.generation !== row.generation) continue;
    // A partial library scan can temporarily hide episodes. Only accept a
    // clean read with no fresh play or resume that the reset could erase.
    if (row.settlement === "removed") {
      if (!result?.found || result.conclusive === false || !state?.itemId || revalidate(row, choice)
        || isAlternateOrder(readEpisodeOrder(run.show_tvdb_id).order) || state.resumeMs > 0
        || !(state.watched === false || (state.watched === true && Date.parse(state.watchedAt) < run.started_at))) continue;
      db.transaction(() => {
        const changed = db.prepare(`UPDATE rewatch_targets SET settlement=NULL, settled_at=NULL, progress_status='none',
          generation=generation+1 WHERE id=? AND generation=? AND settlement='removed' AND progress_status='skipped'
          AND operation='read' AND baseline='unread' AND EXISTS (
            SELECT 1 FROM rewatch_runs r JOIN rewatch_episodes e ON e.run_id=r.id
            WHERE r.id=? AND r.status='active' AND e.episode_key=? AND e.status='pending')
          AND EXISTS (SELECT 1 FROM rewatch_targets t WHERE t.run_id=? AND t.connection_id=? AND t.settlement IS NULL)`)
          .run(row.id, row.generation, run.id, row.episode_key, run.id, row.connection_id).changes;
        if (changed) recordTargetBaseline(row.id, { generation: row.generation + 1, watched: state.watched,
          watchedAt: state.watchedAt, itemId: state.itemId, observedAt: d.now() });
      }).immediate();
      continue;
    }
    const reason = error || (!result?.found ? "The show was not found on this server" : !state ? "The episode was not found on this server" : "");
    // A clean "not there" skips the server. With another episode order selected
    // the server may hold the episode under other numbers, so that stays unknown.
    const absent = !error && result?.conclusive !== false && (!result?.found || (!state && !isAlternateOrder(readEpisodeOrder(run.show_tvdb_id).order)));
    if (row.operation === "read" && ["unread", "unknown"].includes(row.baseline)) {
      if (absent && reason) { recordTargetAbsent(row.id, { generation: row.generation, reason, now: d.now() }); continue; }
      recordTargetBaseline(row.id, reason
        ? { generation: row.generation, error: reason }
        : { generation: row.generation, watched: state.watched, watchedAt: state.watchedAt, resumeMs: state.resumeMs, itemId: state.itemId, observedAt: d.now() });
    } else if (reason || (row.item_id && state.itemId && !(state.itemIds || [state.itemId]).includes(row.item_id))) {
      noteRewatchTargetError(row.id, { generation: row.generation, error: reason || "The server item changed; Stop the rewatch." });
    } else {
      const watched = row.operation === "restore" ? state.watchedInAll ?? state.watched : state.watched;
      reconcileTarget(row.id, { generation: row.generation, watched, observedAt: d.now() });
    }
  }
}

async function playingOn(row, run, episode, d, cache) {
  if (!cache.sessions) {
    cache.sessions = d.liveSessions(cache.config).then((live) => live?.sessions || [], () => []);
  }
  const sessions = await cache.sessions;
  return sessions.some((session) => !isTerminalLiveSession(session)
    && (text(session.connectionId) ? text(session.connectionId) === row.connection_id : text(session.source) === row.provider)
    && int(session.season) === episode.season && int(session.episode) === episode.episode
    && rewatchShowTitleKey(session.showTitle || session.title) === run.show_title_key);
}

async function writeTarget(run, row, episode, choice, d, kv, config, cache, tracking) {
  const restore = row.operation === "restore";
  const blocked = revalidate(row, choice);
  if (blocked) { noteRewatchTargetError(row.id, { generation: row.generation, error: blocked }); return { status: "paused", error: blocked }; }
  if (restore && await playingOn(row, run, episode, d, cache)) {
    noteRewatchTargetError(row.id, { generation: row.generation, error: PLAYBACK_WAIT });
    return { status: "deferred", error: PLAYBACK_WAIT };
  }
  // Left out of this server after the rewatch was planned: it is not unmarked. One already unmarked is still restored.
  const leftOut = restore ? "" : leftOutTitleReason(targetMedia(run, episode, row), row, { itemIds: [row.item_id] });
  if (leftOut) { noteRewatchTargetError(row.id, { generation: row.generation, error: leftOut }); return { status: "paused", error: leftOut }; }
  const begun = beginTargetWrite(row.id, { generation: row.generation });
  if (!begun.ok) return { status: "skipped", error: begun.reason };
  const media = restore
    ? targetMedia(run, episode, row, { watched_at: row.original_watched_at || undefined, [REWATCH_RESTORE_KEY]: [row.id], [LEFT_OUT_APPROVED_KEY]: "restore", ...(row.provider === "plex" ? { syncIntent: "live" } : {}) })
    : targetMedia(run, episode, row, { positionMs: 0, progress: 0 });
  if (tracking) markReservedDispatchStarted(tracking, media);
  const generation = begun.target.generation;
  const shouldDefer = () => {
    const current = getRewatchTarget(row.id);
    return current?.generation !== generation || current.status !== "in_flight";
  };
  let summary = null;
  let thrown = null;
  try {
    const dispatch = restore ? d.dispatchWatched : d.dispatchUnplayed;
    summary = await withOutboundRequestGuard(shouldDefer, () => dispatch(media, config, kv, {
      includeTrackers: false, trackDispatch: false, lane: "sync", shouldDefer,
    }));
  } catch (caught) { thrown = caught; }
  if (tracking) completeDispatchTracking(tracking, media);
  const result = outcomeOf(summary, thrown);
  // Silo keeps a newer play's date, so a restore of an episode played again during the run
  // reads back as "newer local state" or "did not reflect". That is not a failure: an
  // uncertain write is reconciled by a fresh read, which confirms it when Silo shows played.
  // Only Silo's writeback (siloWriteback.js) reports these readback reasons.
  if (restore && result.outcome === "failed" && SILO_RESTORE_READBACK.test(result.error)) result.outcome = "uncertain";
  const recorded = recordTargetWriteResult(row.id, {
    generation, outcome: result.outcome, error: result.error, now: d.now(),
    ...(restore && result.outcome === "confirmed" ? { echoExpiresAt: d.now() + REWATCH_RESTORE_ECHO_MS } : {}),
  });
  // A wipe, Stop or completion moved on: ignore the late result entirely.
  if (!recorded.ok) return { status: "stale", error: recorded.reason };
  if (!restore && result.outcome === "confirmed") {
    recordTargetProgress(row.id, { generation, status: result.progressClearError ? "failed" : "cleared", error: result.progressClearError });
    if (!result.progressClearError) clearLocalProgress(row, generation);
  }
  return { status: result.outcome, error: result.error || result.progressClearError || "" };
}

// Reads what needs reading, then sends what is authorized. `explicit` (Retry)
// also retries failed work at once; automatic passes wait REWATCH_AUTO_RETRY_MS.
export function processRewatchRun(runId, deps = {}, { targetIds = null, explicit = false, recheckSkipped = false } = {}) {
  const d = defaultDeps(deps);
  return withRunLock(runId, async () => {
    const run = getRewatchRun(runId);
    if (!run) return { ok: false, reason: "missing" };
    const config = await d.loadConfig();
    const choices = new Map(rewatchConnectionChoices(config).map((choice) => [choice.connectionId, choice]));
    const episodes = new Map(listRewatchEpisodes(run.id).map((row) => [row.episode_key, row]));
    const wanted = targetIds ? new Set(targetIds.map(text)) : null;
    const open = () => listRewatchTargets(run.id).filter((row) => row.settlement == null && (!wanted || wanted.has(row.id)));
    const eligible = (row) => row.status !== "failed" || explicit || !recent(row, d);

    const reads = open().filter((row) => targetState(row).needsRead && row.status !== "in_flight" && eligible(row));
    if (recheckSkipped && run.status === "active") {
      const connected = new Set(open().map((row) => row.connection_id));
      for (const row of listRewatchTargets(run.id)) {
        if (!connected.has(row.connection_id) || row.settlement !== "removed" || row.progress_status !== "skipped"
          || episodes.get(row.episode_key)?.status !== "pending" || recent(row, d) || revalidate(row, choices.get(row.connection_id))) continue;
        db.prepare("UPDATE rewatch_targets SET updated_at=? WHERE id=? AND generation=? AND settlement='removed'").run(d.now(), row.id, row.generation);
        reads.push(row);
      }
    }
    const byConnection = new Map();
    for (const row of reads) byConnection.set(row.connection_id, [...(byConnection.get(row.connection_id) || []), row]);
    await Promise.all([...byConnection.entries()].map(([connectionId, rows]) => readConnection(run, rows, choices.get(connectionId), episodes, d)));

    const writes = open().filter((row) => targetState(row).writeAuthorized && eligible(row)
      && (row.operation === "restore" || (getRewatchRun(run.id)?.status === "active" && episodes.get(row.episode_key)?.status === "pending")));
    if (!writes.length) return { ok: true, reads: reads.length, writes: [] };
    const kv = d.loopStore();
    const cache = { config };
    const tracking = reserveDispatchBatch(writes.length, { progressKeys: writes.map((row) => dispatchProgressKey(targetMedia(run, episodes.get(row.episode_key), row))) });
    const outcomes = [];
    try {
      const perConnection = new Map();
      for (const row of writes) perConnection.set(row.connection_id, [...(perConnection.get(row.connection_id) || []), row]);
      await Promise.all([...perConnection.values()].map(async (rows) => {
        for (const row of rows) {
          const result = await writeTarget(run, row, episodes.get(row.episode_key), choices.get(row.connection_id), d, kv, config, cache, tracking);
          outcomes.push({ row, ...result });
        }
      }));
    } finally {
      if (tracking) finishDispatchTracking(tracking);
    }
    await recordActivity(run, outcomes, episodes, d);
    return { ok: true, reads: reads.length, writes: outcomes.map(({ row, status, error }) => ({ targetId: row.id, status, error })) };
  });
}

async function recordActivity(run, outcomes, episodes, d) {
  for (const operation of ["reset", "restore"]) {
    const rows = outcomes.filter((entry) => entry.row.operation === operation && entry.status !== "stale");
    if (!rows.length || !getRewatchRun(run.id)) continue;
    const ok = rows.filter((entry) => entry.status === "confirmed").length;
    const status = ok === rows.length ? "success" : ok ? "partial" : "error";
    await d.appendHistory({
      mediaType: "episode", title: run.show_title || "Rewatch", source: "manual", status, action: operation === "reset" ? "rewatch_reset" : "rewatch_restore",
      details: `${operation === "reset" ? "Rewatch reset" : "Rewatch restore"}: ${ok} of ${rows.length} server changes confirmed`,
      targetStates: rows.map(({ row, status: outcome, error }) => {
        const episode = episodes.get(row.episode_key);
        return { target: row.provider, provider: row.provider, connectionId: row.connection_id, status: outcome === "confirmed" ? "success" : outcome === "deferred" ? "skipped" : "error",
          detail: `S${String(episode?.season).padStart(2, "0")}E${String(episode?.episode).padStart(2, "0")}${error ? `: ${error}` : ""}` };
      }),
      rawPayloadDebug: { event: `rewatch_${operation}`, runId: run.id },
    }).catch(() => null);
  }
}

// ---- Start, Stop, retry ------------------------------------------------------------

export async function startRewatch(body = {}, deps = {}) {
  const d = defaultDeps(deps);
  const requestId = text(body.requestId);
  if (!requestId) throw badRequest("A request ID is required.");
  const scope = text(body.scope);
  if (!["show", "season", "from_episode"].includes(scope)) throw badRequest("Scope must be show, season or from_episode.");
  if (scope !== "show" && int(body.season) == null) throw badRequest("A season is required for this scope.");
  if (scope === "from_episode" && int(body.episode) == null) throw badRequest("An episode is required for this scope.");
  const existing = db.prepare("SELECT * FROM rewatch_runs WHERE request_id = ?").get(requestId);
  if (existing) return { body: { ok: true, duplicate: true, runId: existing.id, rewatch: rewatchRunSummary(existing) }, work: Promise.resolve() };

  const show = await d.loadShow(body.show || {});
  if (!show) throw Object.assign(new Error("Show not found."), { status: 404 });
  const showKey = rewatchShowKey(show);
  const includeSpecials = specialsRequested(scope, body.includeSpecials);
  const episodes = expandRewatchEpisodes(show, { scope, season: body.season, episode: body.episode, includeSpecials });
  if (!episodes.length) throw badRequest("No watched episodes in this scope.");

  const config = await d.loadConfig();
  const choices = rewatchConnectionChoices(config);
  let selected;
  if (Array.isArray(body.targetConnectionIds)) {
    const ids = [...new Set(body.targetConnectionIds.map(text).filter(Boolean))];
    selected = ids.map((id) => {
      const choice = choices.find((entry) => entry.connectionId === id);
      if (!choice) throw badRequest(`Unknown media server connection: ${id}`);
      if (!choice.eligible) throw badRequest(`${choice.serverName || choice.provider} cannot be reset: ${choice.reason}`);
      return choice;
    });
  } else {
    selected = choices.filter((choice) => choice.eligible);
  }
  if (!selected.length) throw badRequest("Select at least one eligible media server.");
  // An episode left out of a server on the Initial sync page is neither unmarked nor marked again there.
  const planned = { show_title: show.title, show_imdb_id: show.imdb_id, show_tmdb_id: show.tmdb_id, show_tvdb_id: show.tvdb_id };
  const targets = episodes.flatMap((episode) => selected
    .filter((choice) => !leftOutTitleReason(targetMedia(planned, { ...episode, episode_key: episode.key }, { connection_id: choice.connectionId, provider: choice.provider }), choice))
    .map((choice) => ({
      episodeKey: episode.key, provider: choice.provider, connectionId: choice.connectionId, serverId: choice.serverId, accountId: choice.accountId,
      mapping: { season: episode.season, episode: episode.episode, serverName: choice.serverName },
    })));
  if (!targets.length) throw badRequest("These episodes were left out of the selected media servers on the Initial sync page.");

  const created = createRewatchRun({
    requestId, scope, season: body.season, episode: body.episode, includeSpecials, now: d.now(),
    show: { key: showKey, title: show.title, titleKey: rewatchShowTitleKey(show.title), ids: { imdb: show.imdb_id, tmdb: show.tmdb_id, tvdb: show.tvdb_id } },
    episodes,
    targets,
  });
  const run = created.run;
  if (!created.duplicate) {
    for (const episode of episodes) {
      const progress = findLocalProgress(run, episode);
      snapshotEpisodeProgress(run.id, episode.key, { progress, source: progress ? text(progress.source_connection_id) || text(progress.source) : "", revision: progress?.updated_at ?? null, now: d.now() });
    }
  }
  const work = created.duplicate ? Promise.resolve() : processRewatchRun(run.id, deps).catch((error) => console.error("Rewatch start processing failed", { runId: run.id, error: error?.message }));
  return { body: { ok: true, duplicate: created.duplicate, runId: run.id, rewatch: rewatchRunSummary(getRewatchRun(run.id)) }, work };
}

const getActiveRun = (runId) => { const run = getRewatchRun(runId); return run?.status === "active" ? run : null; };

// "Clear" on a rewatch resume card: only the position goes, from Plekt and from
// the selected apps still unwatched for this run (the same write as the reset).
// Watch history and the run stay. Null: not a rewatch episode.
export async function clearRewatchPosition(media, progressRow = null, deps = {}) {
  const found = rewatchClearTarget(media, progressRow);
  if (!found) return null;
  const d = defaultDeps(deps);
  clearRewatchResumeRows(found.rows);
  const config = await d.loadConfig();
  const choices = new Map(rewatchConnectionChoices(config).map((choice) => [choice.connectionId, choice]));
  const kv = d.loopStore();
  const targets = listRewatchTargets(found.run.id).filter((row) => row.episode_key === found.episode.episode_key
    && targetState(row).acceptsAppWatchedFlag && !revalidate(row, choices.get(row.connection_id)));
  const targetStates = await Promise.all(targets.map(async (row) => {
    const shouldDefer = () => {
      const current = getRewatchTarget(row.id);
      return current?.generation !== row.generation || !targetState(current).acceptsAppWatchedFlag;
    };
    let summary = null;
    let thrown = null;
    try {
      const target = targetMedia(found.run, found.episode, row, { positionMs: 0, progress: 0 });
      summary = await withOutboundRequestGuard(shouldDefer, () => d.dispatchUnplayed(target, config, kv, {
        includeTrackers: false, trackDispatch: false, lane: "interactive", shouldDefer,
      }));
    } catch (caught) { thrown = caught; }
    const result = outcomeOf(summary, thrown);
    const error = result.error || result.progressClearError || "";
    return { target: row.provider, connectionId: row.connection_id, status: error ? "error" : "success", detail: error };
  }));
  bumpUpNextVersion();
  return { ok: true, clearedResume: true, rewatch: true, status: targetStates.some((state) => state.status === "error") ? "partial" : "success", targetStates, providerDismissals: [] };
}

// Stop accepts only a run ID. Pending episodes are cancelled at once
// (Decision 25); restores run in the background and wait for playback.
export async function stopRewatch(body = {}, deps = {}) {
  const runId = text(body.runId);
  if (!runId || Object.keys(body).some((key) => key !== "runId")) throw badRequest("Stop accepts only a runId.");
  const resume = rewatchResumeRows(getActiveRun(runId)); // read while the episodes are still pending
  const stopped = stopRewatchRun(runId, { now: defaultDeps(deps).now() });
  if (!stopped.ok) throw Object.assign(new Error("Rewatch run not found."), { status: 404 });
  clearRewatchResumeRows(resume);
  const work = processRewatchRun(runId, deps).catch((error) => console.error("Rewatch stop processing failed", { runId, error: error?.message }));
  return { body: { ok: true, alreadyEnded: stopped.alreadyEnded, runId, rewatch: rewatchRunSummary(getRewatchRun(runId)) }, work };
}

export async function retryRewatch(body = {}, deps = {}) {
  const runId = text(body.runId);
  const targetId = text(body.targetId);
  const run = getRewatchRun(runId);
  if (!run) throw Object.assign(new Error("Rewatch run not found."), { status: 404 });
  let targetIds = null;
  if (targetId) {
    const target = getRewatchTarget(targetId);
    if (!target || target.run_id !== run.id) throw Object.assign(new Error("Rewatch target not found."), { status: 404 });
    const state = targetState(target);
    if (state.settled || state.restored) throw new RewatchConflictError("target_settled", "This server change is already settled.");
    if (!(state.needsRead || (state.writeAuthorized && target.status === "failed") || target.status === "pending")) {
      throw new RewatchConflictError("not_retryable", "This server change is not waiting for a retry.");
    }
    targetIds = [target.id];
  }
  const work = processRewatchRun(run.id, deps, { targetIds, explicit: true });
  return { body: { ok: true, runId: run.id }, work };
}

// Scheduler tick: once per process and tenant, in-flight writes become
// uncertain (they are reconciled before any resend); then outstanding work of
// every run is picked up, including offline restores and setup reads.
const recoveredTenants = new Set();
export async function runRewatchMaintenance(deps = {}) {
  const open = db.prepare("SELECT DISTINCT run_id FROM rewatch_targets WHERE settlement IS NULL").all().map((row) => row.run_id);
  const tenant = text(db.name);
  if (!recoveredTenants.has(tenant)) {
    recoveredTenants.add(tenant);
    if (![...locks.keys()].some((key) => key.startsWith(`${tenant}|`))) recoverRewatchAfterRestart();
  }
  const results = [];
  for (const runId of open) results.push(await processRewatchRun(runId, deps, { recheckSkipped: true }).catch((error) => ({ ok: false, error: error?.message })));
  return { runs: open.length, results };
}
export const __resetRewatchRecovery = () => recoveredTenants.clear();

// ---- Summary (GET /api/rewatch/show and Show Detail) ---------------------------------

function targetLabel(row) {
  const state = targetState(row);
  if (state.settled) return row.settlement === "removed" ? (row.progress_status === "skipped" ? "not_found" : "removed") : row.settlement;
  if (state.restored) return "restored";
  if (state.quarantined) return "paused";
  if (row.status === "uncertain") return "checking";
  if (state.pendingRead) return "reading";
  if (state.skippedUnknown) return "unknown";
  if (state.baselineUnplayed) return "already_unplayed";
  if (state.resetOutstanding) return row.status === "failed" ? "reset_failed" : "resetting";
  if (state.confirmedUnplayed) return row.progress_status === "failed" ? "reset_progress_failed" : "reset";
  if (state.restoring) return row.status === "failed" ? "restore_failed" : "restoring";
  return "unknown";
}

export function rewatchRunSummary(run) {
  if (!run) return null;
  const episodes = listRewatchEpisodes(run.id);
  const targets = listRewatchTargets(run.id);
  const states = targets.map((row) => ({ row, state: targetState(row) }));
  const unresolved = states.filter(({ state }) => state.protects);
  if (run.status !== "active" && !unresolved.length) return null;
  const counts = { pending: 0, completed: 0, cancelled: 0 };
  for (const episode of episodes) counts[episode.status] += 1;
  const bySeason = new Map();
  for (const episode of episodes) {
    const entry = { key: episode.episode_key, season: episode.season, episode: episode.episode, title: episode.title, episodeTitle: episode.episode_title || "", status: episode.status,
      targets: targets.filter((row) => row.episode_key === episode.episode_key).map((row) => ({ id: row.id, provider: row.provider, connectionId: row.connection_id, state: targetLabel(row), error: row.error || row.progress_error || "" })) };
    bySeason.set(episode.season, [...(bySeason.get(episode.season) || []), entry]);
  }
  const connections = new Map();
  for (const { row } of states) {
    const entry = connections.get(row.connection_id) || { connectionId: row.connection_id, provider: row.provider, states: {} };
    const label = targetLabel(row);
    entry.states[label] = (entry.states[label] || 0) + 1;
    connections.set(row.connection_id, entry);
  }
  const retryable = unresolved.filter(({ row, state }) => state.needsRead || row.status === "failed" || (state.writeAuthorized && row.status === "pending"));
  const known = states.some(({ row }) => ["watched", "unplayed"].includes(row.baseline));
  return {
    active: run.status === "active", runId: run.id, status: run.status, showKey: run.show_key, showTitle: run.show_title,
    scope: run.scope, season: run.scope_season, episode: run.scope_episode, includeSpecials: Boolean(run.include_specials),
    startedAt: run.started_at, endedAt: run.ended_at, total: run.original_episode_count, ...counts,
    // Decision 23: no server has been read yet, so nothing has been reset.
    setupPending: run.status === "active" && !known && states.some(({ state }) => !state.settled),
    restorationPending: states.filter(({ state }) => state.restoring).length,
    outstandingTargetIds: unresolved.map(({ row }) => row.id),
    errors: unresolved.filter(({ row }) => row.error || row.progress_error).map(({ row }) => ({ targetId: row.id, connectionId: row.connection_id, provider: row.provider, episodeKey: row.episode_key, operation: row.operation, error: row.error || row.progress_error })),
    retryEligible: retryable.length > 0, retryTargetIds: retryable.map(({ row }) => row.id),
    seasons: [...bySeason.entries()].sort((a, b) => a[0] - b[0]).map(([season, list]) => ({ season, episodes: list })),
    connections: [...connections.values()],
  };
}

// Active run, else the latest run of the show whose restores are unresolved.
export function rewatchSummaryForShow(show) {
  if (!show) return null;
  const showKey = rewatchShowKey(show);
  const active = getActiveRewatchRun(showKey);
  if (active) return rewatchRunSummary(active);
  for (const run of db.prepare("SELECT * FROM rewatch_runs WHERE show_key = ? ORDER BY started_at DESC").all(showKey)) {
    const summary = rewatchRunSummary(run);
    if (summary) return summary;
  }
  return null;
}

export function rewatchConnectionsForResponse(config) {
  return rewatchConnectionChoices(config).map(publicChoice);
}
