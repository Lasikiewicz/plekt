import { db } from "../../db.js";
import {
  deletePlaybackProgressSync, deleteWatchRecordByIdSync, insertWatchRecordSync, setPlaystateForMediaIdentitySync,
} from "../dataRepo.js";
import { completeRewatchPlay, rewatchCompletionDecision } from "../rewatchCompletion.js";
import { dropServerDispatches } from "../rewatchSupersede.js";
import { tagRewatchTrackerIntents } from "../rewatchTrackerPolicy.js";
import { settledDispatchTelemetry } from "../trackers/telemetry.js";
import { firstSyncNeedsBackup } from "./firstSyncBackup.js";
import { CURRENT_WATCH_MS, judgePlay } from "./playRules.js";
import { companionRestoreActive } from "./restoreGate.js";
import { companionDateProblem, SAVE_REASONS } from "./reviewReasons.js";
import { COMPANION_OLDER_SOURCE, COMPANION_SOURCE } from "./sources.js";
import { matchedMedia, storedTitle } from "./titleRows.js";

// Turns one matched item into watches. The rules, the watch rows, the playstate, the
// sending state and the item's new state are one transaction. Sending itself is the
// normal pending dispatch sweep's work, so a crash after the save loses nothing.
const POSTER_ROOT = "https://image.tmdb.org/t/p/w500";
const CLIENTS = { netflix: "Netflix", primevideo: "Prime Video" };
const KEPT_IN_PLEKT = "Older watch from Plekt Companion, kept in Plekt.";

const selectItem = db.prepare("SELECT * FROM companion_observations WHERE id = ?");
const finish = db.prepare("UPDATE companion_observations SET status = @status, reasons = @reasons, match_attempts = 0, retry_at = NULL, revision = revision + 1, updated_at = @now WHERE id = @id");
const link = db.prepare("INSERT OR IGNORE INTO companion_watch_links (watch_record_id, observation_id, relation, created_at) VALUES (?, ?, ?, ?)");
// Another finished listing of the same title: this one may only be a reopening.
const listedBefore = db.prepare(`SELECT 1 FROM companion_observations WHERE service = @service AND profile_id = @profile_id AND service_item_id = @service_item_id
  AND watched_at < @watched_at AND watched_at > 0 AND status <> 'below_threshold' LIMIT 1`);

const approvedReasons = (row) => new Set(row.approved_at === null ? [] : row.approved_reasons === null ? ["date"] : JSON.parse(row.approved_reasons));

function playOf(row, match, facts) {
  const total = (facts?.runtimes || []).reduce((sum, value) => (sum !== null && value ? sum + value : null), 0);
  return {
    at: row.approved_watched_at ?? row.watched_at,
    listedAt: row.watched_at,
    arrivedAt: Math.max(row.received_at, row.approved_at ?? 0),
    service: row.service,
    serviceItemId: row.service_item_id,
    sessionMs: row.session_ms,
    timeZone: row.time_zone,
    itemRuntimeMs: total,
    listedBefore: Boolean(listedBefore.get(row)),
  };
}

function watchRecord({ row, match, media, play, source }) {
  const at = new Date(play.at).toISOString();
  const settled = source === COMPANION_OLDER_SOURCE
    ? settledDispatchTelemetry(source, KEPT_IN_PLEKT, { targetDetail: "Kept in Plekt only, not re-propagated", ingestPath: "companion", action: "watched" }) : null;
  return {
    title: media.title,
    show_title: media.showTitle,
    episode_title: media.episodeTitle,
    media_type: media.type,
    watched_at: at,
    source,
    tmdb_id: media.ids.tmdb,
    // Known once Plekt already holds the title, so both watches share one identity.
    imdb_id: media.ids.imdb || null,
    season: media.season ?? null,
    episode: media.episode ?? null,
    poster_url: match.posterPath ? `${POSTER_ROOT}${match.posterPath}` : null,
    sync_action: "watched",
    sync_dispatch_telemetry: settled ? settled.text
      : `Origin: ${source}\nLoop-check: Pending\nDispatch status: pending\nDetails: Watched on ${CLIENTS[row.service]}; waiting to be sent.`,
    ...(settled ? { sync_dispatch_json: settled.json } : {}),
    watch_provenance: {
      source,
      ingest_path: "companion",
      event: "playback.complete",
      phase: "completed",
      item_id: row.service_item_id,
      client: CLIENTS[row.service],
      source_timestamp: at,
      captured_at: new Date(row.received_at).toISOString(),
      confidence: "exact",
      time_precision: "exact",
      // Evidence that this was a real play, so the repeat clean-up protects it (Decision 78).
      ...(row.progress === null ? {} : { percent_complete: row.progress }),
      source_title: [row.title, row.episode_title].filter(Boolean).join(": "),
    },
  };
}

function saveWatch({ row, match, media, stored, verdict, play, current, config, now }) {
  const source = current && !verdict.historyOnly ? COMPANION_SOURCE : COMPANION_OLDER_SOURCE;
  const older = source === COMPANION_OLDER_SOURCE;
  const record = watchRecord({ row, match, media, play, source });
  const known = { ...media, source, isValid: true, watched_at: record.watched_at };
  if (!older) {
    // An active show rewatch: only a current play can complete its episode.
    const decision = rewatchCompletionDecision(known, { now });
    const completed = decision?.ok ? completeRewatchPlay(decision, known, { config, record, now }) : null;
    if (completed?.inserted) return { id: completed.id, record: completed.record, older };
  }
  const { id, record: saved } = insertWatchRecordSync(record, { watchlistConfig: config, plektOnly: older });
  if (!older && verdict.repeat) tagRewatchTrackerIntents(id, `companion:${row.id}`, now);
  if (!verdict.historyOnly) {
    // The play is later than every unwatch of this title, whichever identity holds it.
    for (const unwatch of stored.unwatches) deleteWatchRecordByIdSync(unwatch.id);
    deletePlaybackProgressSync(known);
    if (verdict.newest) setPlaystateForMediaIdentitySync(known, "watched", record.watched_at);
  }
  // The media servers already show a later watch. Trackers keep every play.
  if (!older && !verdict.newest) dropServerDispatches(id, now);
  return { id, record: saved, older };
}

/**
 * Saves one matched item, if it has not changed since `revision` was read. `facts` holds
 * the runtimes and other ids. Returns { status, saved }, or what is needed first:
 * { needs: "facts" } or { needs: "backup" }. Null means the item is no longer waiting.
 */
export const saveMatchedItem = db.transaction((id, revision, { facts = null, config = null, now = Date.now() } = {}) => {
  const row = selectItem.get(id);
  if (row?.status !== "matched" || row.revision !== revision || !row.match_json || companionRestoreActive()) return null;
  const match = JSON.parse(row.match_json);
  const firstSync = row.sync_class === "first_sync";
  const approved = approvedReasons(row);
  const play = playOf(row, match, facts);
  const settle = (status, reasons = []) => {
    finish.run({ id, status, reasons: JSON.stringify(reasons), now });
    return { status, saved: [] };
  };
  const parts = matchedMedia(match, facts?.ids).map((media, index) => ({ media, stored: storedTitle(media), runtimeMs: facts?.runtimes[index] ?? null }));
  const alreadyWatched = ({ stored }) => firstSync && stored.watches.length > 0;
  if (parts.length && parts.every(alreadyWatched)) return settle("ignored", ["watched"]);
  if (!approved.has("date") && companionDateProblem(play.at, match, now, row.service)) return settle("needs_review", ["date"]);

  const needsFacts = (part) => {
    const { stored } = part;
    return !alreadyWatched(part) && (stored.watches.length || stored.unwatches.length || stored.deletedAt || stored.deletedWatches.length);
  };
  if (!facts && parts.some(needsFacts)) return { needs: "facts" };
  for (const part of parts) {
    part.verdict = alreadyWatched(part) ? { result: "ignored", reason: "watched" }
      : judgePlay({ ...play, runtimeMs: part.runtimeMs }, part.stored, approved);
  }

  const waiting = [...new Set(parts.filter(({ verdict }) => verdict.result === "review").map(({ verdict }) => verdict.reason))];
  if (waiting.length) return settle("needs_review", SAVE_REASONS.filter((reason) => waiting.includes(reason)));
  const fresh = parts.filter(({ verdict }) => verdict.result === "new");
  if (fresh.length && firstSync && firstSyncNeedsBackup(row.service, row.profile_id)) return { needs: "backup" };

  const same = parts.filter(({ verdict }) => verdict.result === "same");
  for (const { verdict } of same) for (const watchId of verdict.ids) link.run(watchId, id, "duplicate", now);
  const current = row.sync_class === "normal" && row.received_at - play.at <= CURRENT_WATCH_MS;
  const saved = fresh.map((part) => saveWatch({ ...part, row, match, play, current, config, now }));
  for (const watch of saved) link.run(watch.id, id, "recorded", now);
  const ignored = parts.filter(({ verdict }) => verdict.result === "ignored").map(({ verdict }) => verdict.reason);
  return { ...settle(saved.length ? "recorded" : same.length ? "duplicate" : "ignored", [...new Set(ignored)]), saved };
});
