// Show rewatch routes (plan/active/show-rewatch, Step 4). Handler logic lives
// in utils/rewatchRunner.js; this file only parses requests and maps errors.
//   GET  /api/rewatch/show    summary (shared with Show Detail) + connections
//   POST /api/rewatch/start   { show, scope, season?, episode?, requestId, includeSpecials?, targetConnectionIds? }
//   POST /api/rewatch/stop    { runId } only
//   POST /api/rewatch/retry   { runId, targetId? }
//   POST /api/rewatch/mark-watched { runId, episodeKey, watchedAt? } (Decision 29)
// Writes answer at once; server reads and writes continue in the background.
import { requireAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { methodNotAllowed, sendJson, sendOptions } from "../utils/http.js";
import { loadMediaConfig } from "../utils/configStore.js";
import { invalidateHistoryDerivedCaches, mediaToWatchRecord, queryShowDetail } from "../utils/dataRepo.js";
import { createLoopStore } from "../utils/loopStore.js";
import { dispatchRewatchPlay, manualRewatchInsert } from "../utils/rewatchCompletion.js";
import { getRewatchRun, listRewatchEpisodes } from "../utils/rewatchState.js";
import {
  retryRewatch, rewatchConnectionsForResponse, rewatchSummaryForShow, startRewatch, stopRewatch,
} from "../utils/rewatchRunner.js";

const NO_STORE = { "Cache-Control": "no-store" };
const text = (value) => String(value ?? "").trim();

function sendError(res, error) {
  const status = Number(error?.status) || 500;
  if (status >= 500) console.error("Rewatch request failed", error);
  return sendJson(res, { ok: false, error: status >= 500 ? "Rewatch request failed" : error.message, ...(error?.code ? { code: error.code } : {}), ...(error?.detail ? { detail: error.detail } : {}) }, status, NO_STORE);
}

export function showQueryFrom(source = {}) {
  return { id: text(source.id), title: text(source.title), tmdbId: text(source.tmdbId), tvdbId: text(source.tvdbId), imdbId: text(source.imdbId) };
}

export async function handleRewatchShow(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  const query = showQueryFrom(req.query || {});
  if (!Object.values(query).some(Boolean)) return sendJson(res, { ok: false, error: "id, title, or provider id is required" }, 400, NO_STORE);
  try {
    const show = await queryShowDetail(query);
    if (!show) return sendJson(res, { ok: false, error: "not found" }, 404, NO_STORE);
    return sendJson(res, { ok: true, rewatch: rewatchSummaryForShow(show), connections: rewatchConnectionsForResponse(await loadMediaConfig()) }, 200, NO_STORE);
  } catch (error) {
    return sendError(res, error);
  }
}

// Callers check method and admin auth first (build-check requires the
// requireAdmin call inside each routed handler).
async function runPost(req, res, action) {
  try {
    const body = await readJson(req);
    const { body: response } = await action(body && typeof body === "object" ? body : {});
    return sendJson(res, response, 200, NO_STORE);
  } catch (error) {
    return sendError(res, error);
  }
}

export async function handleRewatchStart(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return runPost(req, res, (body) => startRewatch({ ...body, show: showQueryFrom(body.show || {}) }));
}

export async function handleRewatchStop(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return runPost(req, res, (body) => stopRewatch(body));
}

export async function handleRewatchRetry(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return runPost(req, res, (body) => retryRewatch(body));
}

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const pad = (value) => String(value).padStart(2, "0");

// Decision 29: Show Detail's "Mark watched (rewatch)" on a pending episode of
// the show's active run. The play goes through manualRewatchInsert, so the
// Decision 15 date rule applies (409 REWATCH_DATE_BEFORE_START, the episode
// stays pending), then propagates like any completed rewatch play.
export async function markRewatchEpisodeWatched(body = {}, deps = {}) {
  const d = { loadConfig: loadMediaConfig, loopStore: createLoopStore, send: undefined, now: Date.now, ...deps };
  const runId = text(body.runId);
  const episodeKey = text(body.episodeKey);
  if (!runId || !episodeKey) throw fail(400, "REWATCH_BAD_REQUEST", "runId and episodeKey are required.");
  const run = getRewatchRun(runId);
  if (!run) throw fail(404, "REWATCH_NOT_FOUND", "Rewatch run not found.");
  if (run.status !== "active") throw fail(409, "REWATCH_NOT_ACTIVE", "This rewatch has ended, so there is nothing to mark.");
  const episode = listRewatchEpisodes(run.id).find((row) => row.episode_key === episodeKey);
  if (!episode) throw fail(404, "REWATCH_EPISODE_NOT_FOUND", "This episode is not part of the rewatch.");
  if (episode.status !== "pending") throw fail(409, "REWATCH_EPISODE_NOT_PENDING", "This episode is not waiting to be rewatched.");
  const chosen = text(body.watchedAt);
  const chosenMs = chosen ? Date.parse(chosen) : d.now();
  if (!Number.isFinite(chosenMs) || chosenMs <= 0) throw fail(400, "REWATCH_BAD_DATE", "watchedAt is not a valid date.");
  const watchedAt = chosen && !/T/.test(chosen) ? chosen : new Date(chosenMs).toISOString(); // a date alone counts from midnight (Decision 20)
  const media = {
    type: "episode", source: "manual", isValid: true, showTitle: run.show_title, season: episode.season, episode: episode.episode,
    title: text(episode.title) || `${run.show_title} - S${pad(episode.season)}E${pad(episode.episode)}`, episodeTitle: episode.episode_title || undefined,
    ids: { imdb: run.show_imdb_id || undefined, tmdb: run.show_tmdb_id || undefined, tvdb: run.show_tvdb_id || undefined }, watched_at: watchedAt,
  };
  const config = await d.loadConfig();
  const inserted = manualRewatchInsert(media, mediaToWatchRecord(media, "manual"), config);
  if (!inserted) throw fail(409, "REWATCH_EPISODE_NOT_PENDING", "This episode could not be matched to a pending rewatch episode, so nothing was recorded.");
  await invalidateHistoryDerivedCaches("rewatchMarkWatched").catch(() => null);
  const summary = await dispatchRewatchPlay(inserted, media, config, d.loopStore(), { lane: "interactive", ...(d.send ? { send: d.send } : {}) });
  return { body: { ok: true, runId: run.id, episodeKey, id: inserted.id, watchedAt: inserted.record.watched_at, syncStatus: summary.status || "unknown", targetStates: summary.targetStates || [] } };
}

export async function handleRewatchMarkWatched(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireAdmin(req, res))) return;
  return runPost(req, res, (body) => markRewatchEpisodeWatched(body));
}
