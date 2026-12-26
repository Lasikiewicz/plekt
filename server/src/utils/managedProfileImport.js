// Works out what a move would do with each held play, and writes the approved ones to watch history. The dedicated
// importer keeps every play Plex logged: same-day and close rewatches are never merged with each other.
import { createHash } from "node:crypto";
import { db } from "../db.js";
import { buildWatchProvenance } from "./watchProvenance.js";
import { yieldToEventLoop } from "./eventLoop.js";
import { getPlaystateForMediaSync, insertWatchRecordSync, invalidateHistoryDerivedCaches, supersedeUnwatchedTransitionsForRecordSync, upsertPlaystateForMediaSync } from "./dataRepo.js";
import { readEpisodeOrder } from "./episodeOrder.js";
import { enqueueManualWatchReview, hasPendingManualWatchReviewForMedia } from "./manualWatchReview.js";
import { MANAGED_IMPORT_SOURCE } from "./managedProfilePause.js";
import { settledDispatchTelemetry } from "./trackers/telemetry.js";
import { IMPLAUSIBLE_DATE_REVIEW_NOTE, implausibleWatchDateReason } from "./watchDatePlausibility.js";

const HOUR_MS = 60 * 60 * 1000;
// The user's rule: within 3 hours is the same play, up to 24 hours is asked about, further apart is a separate play.
export const SAME_PLAY_MS = 3 * HOUR_MS;
export const ASK_PLAY_MS = 24 * HOUR_MS;
export const IMPORT_BATCH = 100;
const CHUNK = 2000;
const WATCHED = "COALESCE(w.sync_action,'watched') NOT IN ('unwatched','unplayed')";
const NAMESPACES = ["imdb", "tmdb", "tvdb"];

const ledgerOf = db.prepare("SELECT history_key, outcome, watch_record_id FROM managed_profile_imported WHERE server_id=? AND account_id=?");
const inLedger = db.prepare("SELECT 1 FROM managed_profile_imported WHERE server_id=? AND account_id=? AND history_key=?");
const addLedger = db.prepare("INSERT INTO managed_profile_imported(server_id,account_id,history_key,outcome,watch_record_id,imported_at) VALUES(?,?,?,?,?,?)");
const heldPage = db.prepare(`SELECT history_key,rating_key,media_type,title,show_title,season,episode,release_date,viewed_at,match_state,imdb_id,tmdb_id,tvdb_id
  FROM managed_profile_plays WHERE move_id=? AND read_id=? AND history_key>? ORDER BY history_key LIMIT ${CHUNK}`);
const watchedPage = db.prepare(`SELECT w.rowid AS row_number,w.id,w.source,w.title,w.show_title,w.media_type,w.season,w.episode,w.watched_at,w.imdb_id,w.tmdb_id,w.tvdb_id
  FROM watch_history w WHERE w.rowid>? AND w.media_type IN ('movie','episode') AND w.watched_at IS NOT NULL AND ${WATCHED} ORDER BY w.rowid LIMIT ${CHUNK}`);
const watchedRow = db.prepare(`SELECT w.id FROM watch_history w WHERE w.id=? AND ${WATCHED}`);

const plain = (value) => String(value || "").toLowerCase().replace(/\(\d{4}\)\s*$/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const showOf = (row) => row.show_title || String(row.title || "").replace(/\s*-?\s*S\d+E\d+.*$/i, "");
const nameKey = (row) => (row.media_type === "movie" ? `m|${plain(row.title)}` : `e|${plain(showOf(row))}|${row.season}|${row.episode}`);
export const idKeys = (row) => NAMESPACES.filter((name) => row[`${name}_id`])
  .map((name) => `${row.media_type}|${name}|${String(row[`${name}_id`]).toLowerCase()}|${row.media_type === "movie" ? "" : `${row.season}|${row.episode}`}`);

// "same": a shared verified ID and none that differs. "different": no match and one differs (decision 73). Otherwise "unsure".
// Movie TVDB IDs are too patchy to prove two films different.
export function compareIdentity(a, b) {
  let same = false;
  let differs = false;
  for (const name of NAMESPACES) {
    const left = String(a[`${name}_id`] || "").toLowerCase();
    const right = String(b[`${name}_id`] || "").toLowerCase();
    if (!left || !right) continue;
    if (left === right) same = true;
    else if (!(name === "tvdb" && a.media_type === "movie")) differs = true;
  }
  if (same && !differs) return "same";
  return !same && differs ? "different" : "unsure";
}

async function readAll(page, args, cursorOf, start) {
  const rows = [];
  for (let cursor = start; ;) {
    const found = page.all(...args, cursor);
    rows.push(...found);
    if (found.length < CHUNK) return rows;
    cursor = cursorOf(found.at(-1));
    await yieldToEventLoop();
  }
}

const push = (map, key, value) => (map.get(key) || map.set(key, []).get(key)).push(value);
const summaryOf = (row, at) => ({ title: row.title, showTitle: row.show_title || "", type: row.media_type, season: row.season, episode: row.episode, watchedAt: new Date(at).toISOString() });

function addPlaysInRange(rows, earliest, latest, candidates, byDate) {
  // Keep the original order for title suggestions. Sort long rewatch histories once for date lookup.
  let ordered = byDate.get(rows);
  if (!ordered) {
    ordered = rows.toSorted((a, b) => a.at - b.at);
    byDate.set(rows, ordered);
  }
  let first = 0;
  let end = ordered.length;
  while (first < end) {
    const middle = first + Math.floor((end - first) / 2);
    if (ordered[middle].at < earliest) first = middle + 1;
    else end = middle;
  }
  for (let index = first; index < ordered.length && ordered[index].at <= latest; index++) candidates.add(ordered[index]);
}

// `move`: { id, serverId, accountId, readId }. `answers`: { [historyKey]: { recordId, answer: "same" | "separate" | "use" } }.
// An answer counts only for the Plekt play it was given about.
export async function planManagedImport(move, answers = {}) {
  const done = new Map(ledgerOf.all(move.serverId, move.accountId).map((row) => [row.history_key, row]));
  const usedRows = new Set([...done.values()].map((row) => row.watch_record_id).filter(Boolean));
  const held = await readAll(heldPage, [move.id, move.readId], (row) => row.history_key, "");
  const history = (await readAll(watchedPage, [], (row) => row.row_number, 0)).filter((row) => !usedRows.has(row.id));
  await yieldToEventLoop();

  const byId = new Map();
  const byName = new Map();
  for (const row of history) {
    row.at = Date.parse(row.watched_at);
    if (!Number.isFinite(row.at)) continue;
    for (const key of idKeys(row)) push(byId, key, row);
    push(byName, nameKey(row), row);
  }

  const plan = { already: 0, done: [], reviewed: [], add: [], same: [], questions: [], unidentified: [], dateReview: [], otherOrder: [] };
  const open = [];
  let checked = 0;
  for (const play of held) {
    if (++checked % 500 === 0) await yieldToEventLoop();
    if (done.has(play.history_key)) { plan.already += 1; plan[done.get(play.history_key).outcome === "review" ? "reviewed" : "done"].push(play); continue; }
    if (play.match_state !== "matched") {
      // Nothing proves what a deleted title was. One already in this history can be suggested, never assumed.
      const named = (byName.get(nameKey(play)) || []).filter((row) => idKeys(row).length);
      const suggestion = named.length && named.every((row) => compareIdentity(row, named[0]) === "same") ? named[0] : null;
      const given = answers[play.history_key];
      if (!suggestion || given?.answer !== "use" || given.recordId !== suggestion.id) {
        plan.unidentified.push({ historyKey: play.history_key, reason: play.match_state, ...summaryOf(play, play.viewed_at || 0),
          ...(suggestion ? { suggestion: { recordId: suggestion.id, ...summaryOf(suggestion, suggestion.at) } } : {}) });
        continue;
      }
      play.accepted = suggestion.id;
      for (const name of NAMESPACES) play[`${name}_id`] = suggestion[`${name}_id`];
    }
    if (!Number.isFinite(play.viewed_at) || play.viewed_at <= 0) { plan.unidentified.push({ historyKey: play.history_key, reason: "no_date", ...summaryOf(play, 0) }); continue; }
    if (play.media_type === "episode" && play.tvdb_id && readEpisodeOrder(play.tvdb_id).order !== "official") { plan.otherOrder.push(play); continue; }
    open.push(play);
  }
  await yieldToEventLoop();

  // Pair one to one, certain matches before unsure ones and the nearest first.
  const pairs = [];
  const byDate = new Map();
  for (const play of open) {
    if (++checked % 500 === 0) await yieldToEventLoop();
    const rows = new Set();
    const lists = idKeys(play).map((key) => byId.get(key));
    lists.push(byName.get(nameKey(play)));
    for (const list of lists) {
      if (!list) continue;
      if (list.length <= 16) {
        for (const row of list) rows.add(row);
      } else {
        addPlaysInRange(list, play.viewed_at - ASK_PLAY_MS, play.viewed_at + ASK_PLAY_MS, rows, byDate);
      }
    }
    for (const row of rows) {
      const gap = Math.abs(row.at - play.viewed_at);
      if (gap > ASK_PLAY_MS) continue;
      const identity = compareIdentity(play, row);
      if (identity === "different") continue;
      pairs.push({ play, row, gap, certain: identity === "same" && gap <= SAME_PLAY_MS });
    }
  }
  pairs.sort((a, b) => Number(b.certain) - Number(a.certain) || a.gap - b.gap || a.play.history_key.localeCompare(b.play.history_key) || a.row.id.localeCompare(b.row.id));
  const partner = new Map();
  const taken = new Set();
  for (const pair of pairs) {
    if (partner.has(pair.play) || taken.has(pair.row)) continue;
    partner.set(pair.play, pair);
    taken.add(pair.row);
  }

  for (const play of open) {
    const pair = partner.get(play);
    const given = answers[play.history_key];
    const answer = pair && !pair.certain && given?.recordId === pair.row.id ? given.answer : "";
    if (pair && (pair.certain || answer === "same")) { plan.same.push({ play, recordId: pair.row.id }); continue; }
    if (pair && answer !== "separate") {
      plan.questions.push({ historyKey: play.history_key, recordId: pair.row.id, hoursApart: Math.round(pair.gap / HOUR_MS * 10) / 10,
        plex: summaryOf(play, play.viewed_at), plekt: { ...summaryOf(pair.row, pair.row.at), source: pair.row.source } });
      continue;
    }
    if (implausibleWatchDateReason(new Date(play.viewed_at).toISOString(), play.release_date, null, { observed: true })) plan.dateReview.push(play);
    else plan.add.push(play);
  }

  // New plays that only add keep the revision; a changed match, question or accepted suggestion does not.
  plan.revision = createHash("sha256").update(JSON.stringify([
    plan.same.map(({ play, recordId }) => `${play.history_key}|${recordId}`).sort(),
    [...plan.questions.map((q) => `${q.historyKey}|${q.recordId}`),
      ...open.filter((play) => partner.get(play) && !partner.get(play).certain && answers[play.history_key]?.answer === "separate").map((play) => `${play.history_key}|separate`)].sort(),
    open.filter((play) => play.accepted).map((play) => `${play.history_key}|${play.accepted}`).sort(),
  ])).digest("hex");
  plan.counts = {
    total: held.length, already: plan.already, add: plan.add.length, same: plan.same.length, questions: plan.questions.length,
    unidentified: plan.unidentified.length, dateReview: plan.dateReview.length, otherOrder: plan.otherOrder.length,
  };
  return plan;
}

const mediaOf = (play) => ({
  title: play.title, type: play.media_type, source: MANAGED_IMPORT_SOURCE, isValid: true, showTitle: play.show_title || undefined,
  ids: { imdb: play.imdb_id || undefined, tmdb: play.tmdb_id || undefined, tvdb: play.tvdb_id || undefined },
  season: play.season ?? undefined, episode: play.episode ?? undefined,
});

export const managedPlayMedia = (play) => ({ ...mediaOf(play), title: fullTitle(play) });

function fullTitle(play) {
  if (play.media_type !== "episode") return play.title;
  const two = (value) => String(value).padStart(2, "0");
  return `${play.show_title || play.title} - S${two(play.season)}E${two(play.episode)}`;
}

// Writes one play with settled telemetry, so nothing ever sends it, and moves the title's state only forwards.
// Call inside a transaction.
export function insertManagedPlay(play) {
  const watchedAt = new Date(play.viewed_at).toISOString();
  const media = { ...mediaOf(play), title: fullTitle(play), watched_at: watchedAt };
  const state = getPlaystateForMediaSync(media);
  // A play from before the title was marked unwatched is history only.
  const historyOnly = state?.state === "unwatched" && play.viewed_at <= (Number(state.updated_at) || 0);
  const telemetry = settledDispatchTelemetry(MANAGED_IMPORT_SOURCE, historyOnly
    ? "Imported as history only; the title was marked unwatched after this play" : "Imported from a Plex managed user", {
    targetDetail: "Moved from a Plex managed user, not re-propagated", ingestPath: MANAGED_IMPORT_SOURCE, action: "watched",
  });
  const result = insertWatchRecordSync({
    title: media.title, show_title: play.show_title || undefined, media_type: play.media_type, watched_at: watchedAt, source: MANAGED_IMPORT_SOURCE,
    ...(play.media_type === "episode" && play.show_title ? { episode_title: play.title || undefined } : {}),
    imdb_id: play.imdb_id || undefined, tmdb_id: play.tmdb_id || undefined, tvdb_id: play.tvdb_id || undefined,
    season: play.season ?? undefined, episode: play.episode ?? undefined, sync_action: "watched",
    sync_dispatch_telemetry: telemetry.text, sync_dispatch_json: telemetry.json,
    watch_provenance: buildWatchProvenance({ source: MANAGED_IMPORT_SOURCE, event: "managed_profile_play", phase: "completed", plexRatingKey: play.rating_key }, {
      ingestPath: MANAGED_IMPORT_SOURCE, sourceTimestamp: watchedAt, note: "Played by the Plex managed user this person moved from.",
    }),
  }, { keepWatchlist: true });
  const known = state?.state === "watched" ? Date.parse(state.watched_at) : NaN;
  if (!historyOnly && !(known >= play.viewed_at)) {
    upsertPlaystateForMediaSync(media, "watched", watchedAt);
    if (state?.state === "unwatched") supersedeUnwatchedTransitionsForRecordSync({ ...result.record, id: result.id });
  }
  return result.id;
}

export const reviewFingerprint = (move, play) => `${MANAGED_IMPORT_SOURCE}|${move.serverId}|${move.accountId}|${play.history_key}`;

// One review per title is all Manual Review can hold, so a second doubtful play stays listed instead of replacing the first.
function queueDateReview(move, play) {
  const media = { ...mediaOf(play), title: fullTitle(play), watched_at: new Date(play.viewed_at).toISOString() };
  if (hasPendingManualWatchReviewForMedia(media)) return false;
  return enqueueManualWatchReview(media, {
    releaseDate: play.release_date || "", observedWatchedAt: media.watched_at, sourceFingerprint: reviewFingerprint(move, play),
    reason: IMPLAUSIBLE_DATE_REVIEW_NOTE, allowWhenUnwatched: true,
  }).queued === true;
}

// Each batch saves its history rows, newest states and ledger entries together, so a stop anywhere loses and doubles nothing.
// `mayContinue` is asked inside every transaction.
export async function writeManagedImport(move, plan, { mayContinue = () => true, batchSize = IMPORT_BATCH, onBatch = () => {} } = {}) {
  const work = [
    ...plan.same.map(({ play, recordId }) => ({ play, recordId, kind: "existing" })),
    ...plan.add.map((play) => ({ play, kind: "added" })),
    ...plan.dateReview.map((play) => ({ play, kind: "review" })),
  ];
  const result = { added: 0, existing: 0, review: 0, notQueued: 0, stopped: false };
  try {
    for (let index = 0; index < work.length; index += batchSize) {
      const batch = work.slice(index, index + batchSize);
      const counts = db.transaction(() => {
        if (!mayContinue()) return null;
        const saved = { added: 0, existing: 0, review: 0, notQueued: 0 };
        for (const { play, recordId, kind } of batch) {
          if (inLedger.get(move.serverId, move.accountId, play.history_key)) continue;
          if (kind === "review") {
            if (!queueDateReview(move, play)) { saved.notQueued += 1; continue; }
            addLedger.run(move.serverId, move.accountId, play.history_key, "review", "", Date.now());
            saved.review += 1;
            continue;
          }
          // The matching Plekt play can be gone by now, for example after an unwatch during the pause.
          const existing = kind === "existing" && watchedRow.get(recordId);
          const id = existing ? recordId : insertManagedPlay(play);
          addLedger.run(move.serverId, move.accountId, play.history_key, existing ? "existing" : "added", id, Date.now());
          saved[existing ? "existing" : "added"] += 1;
        }
        return saved;
      }).immediate();
      if (!counts) { result.stopped = true; break; }
      for (const name of Object.keys(counts)) result[name] += counts[name];
      await onBatch({ done: Math.min(index + batch.length, work.length), total: work.length });
      await yieldToEventLoop();
    }
  } finally {
    await invalidateHistoryDerivedCaches("managedProfileImport", { skipUpNextAutoSync: true }).catch(() => null);
  }
  return result;
}
