import { db } from "../db.js";
import { assertTrackerGeneration, runInTrackerGeneration, trackerGenerationCurrent } from "./trackers/generation.js";
import { createTrackerWriteIntent, finishTrackerWriteIntent } from "./trackerWriteIntents.js";
import { getTrackerConnection } from "./trackerConnectionRepo.js";
import { freshTrackerConnection } from "./trackers/connections.js";
import { fetchTraktHistoryWindow } from "./trackers/traktClient.js";
import { dispatchTraktWatchStateBatch } from "./trackerDispatcher.js";
import { dispatchTrackerWatchBatch } from "./trackerBulkDispatch.js";
import { buildTraktInboundTranslator } from "./traktInboundNumbering.js";
import { rewriteTargetTelemetry } from "./syncHistoryTelemetry.js";
import { cleanTrackerIds, readSimklWatched, readTraktWatched, withTrackerBackoff } from "./syncWizardTrackerRead.js";
import { simklRequest } from "./trackers/simklClient.js";
import { tokensOf } from "./syncWizardTrackerDiff.js";

// Tracker operations the wizard's tracker stage shares. Tests inject fakes with the same shape; nothing in
// this file runs in them, so no test can reach a real tracker.
//
//   connection(provider) -> persisted connection (no credentials) | null
//   readWatched(provider, connection, options) -> { complete: true, entries, uncertain, ... } (throws if not provably complete)
//   readWindow(provider, connection, items) -> entries | null    (null: the API cannot read a window)
//   translator(provider) -> (media) => media                     (tracker numbering to Plekt's stored numbering)
//   write(provider, items, connectionId) -> [{ key, status: "success" | other, detail }]   (adds plays only)
//   openIntents(provider, connection) -> [media]                  (writes normal sync has open or just settled)

const SETTLED_HOLD_MS = 30 * 60_000;
const TELEMETRY_OPEN = new Set(["pending", "queued", "in_progress", "in progress", "error", "failed"]);
const PROVIDER_LABEL = { trakt: "Trakt", simkl: "Simkl" };

/** Writes normal sync has open (any state but settled, cancelled or rejected) or settled in the last 30 minutes. */
export function openTrackerIntents(provider, connection, now = Date.now()) {
  if (!connection?.id) return [];
  return db.prepare(`SELECT media_json FROM tracker_write_intents WHERE provider=? AND connection_id=? AND account_id=? AND action='watched'
      AND logical_key NOT LIKE 'wizard:%'
      AND (status NOT IN ('settled','cancelled','rejected') OR (status='settled' AND settled_at>?))`)
    .all(provider, connection.id, connection.remoteUserId || "", now - SETTLED_HOLD_MS).flatMap((row) => {
      try {
        const media = JSON.parse(row.media_json);
        const type = media.type || media.mediaType || media.media_type;
        return [{ type: type === "episode" ? "episode" : "movie", ids: cleanTrackerIds(media.ids), season: media.season, episode: media.episode }];
      } catch { return []; }
    });
}

/** Predicate over Plekt items: true when an open write shares a type-scoped verified id (and episode). */
export function makeHeld(openMedia) {
  const tokens = new Set(openMedia.flatMap((media) => tokensOf(media)));
  return (item) => tokensOf(item).some((token) => tokens.has(token));
}

// Wizard-owned intents: the logical key starts with "wizard:", so the normal worker never retries them.
const wizardKey = (connection, item) => `wizard:${connection.id}:${item.key}`;
export function ownedTrackerIntents(provider, connection, item) {
  // Settled ones are included: a settled intent is only believed when the tracker readback shows the play.
  return db.prepare(`SELECT id, status FROM tracker_write_intents WHERE provider=? AND connection_id=? AND logical_key=? AND status<>'cancelled'`)
    .all(provider, connection.id, wizardKey(connection, item));
}
// present -> settled, absent -> pending again (the wizard may send it), unknown -> review (never resent).
// A play the tracker accepted but the readback does not show is "failed" (rejected with the reason), never settled.
export function settleOwnedTrackerIntent(id, outcome, reason = "") {
  if (outcome === "present") { if (db.prepare("SELECT status FROM tracker_write_intents WHERE id=?").get(id)?.status !== "settled") finishTrackerWriteIntent(id, "settled", "Present on the tracker (Full Sync wizard readback)"); }
  else if (outcome === "absent") db.prepare("UPDATE tracker_write_intents SET status='pending', last_error='', settled_at=NULL, due_at=?, updated_at=? WHERE id=? AND status IN ('sending','uncertain','retry','review','pending','settled','rejected')").run(Date.now(), Date.now(), id);
  else if (outcome === "failed") finishTrackerWriteIntent(id, "rejected", reason || "The tracker did not show this play after the write");
  else finishTrackerWriteIntent(id, "review", reason || "Full Sync wizard could not confirm this play; it will not be sent again automatically");
}
function createOwnedIntent(provider, connection, item, media) {
  return createTrackerWriteIntent({ provider, connection: { id: connection.id, remoteUserId: connection.remoteUserId || "" }, media, action: "watched", logicalKey: wizardKey(connection, item), dueAt: Date.now() });
}

const numeric = (value) => (/^\d+$/.test(String(value ?? "")) ? Number(value) : value);

// The media sent to a tracker dispatcher: Plekt's verified ids, Plekt's watched_at as the play date.
export function trackerWriteMedia(item) {
  const ids = Object.fromEntries(Object.entries(item.ids || {}).map(([namespace, value]) => [namespace, namespace === "imdb" ? value : numeric(value)]));
  const episode = item.type === "episode";
  return {
    type: item.type, mediaType: item.type, title: item.title, ...(episode ? { showTitle: item.showTitle, season: item.season, episode: item.episode } : {}),
    ids, imdb_id: item.ids?.imdb || null, tmdb_id: item.ids?.tmdb || null, tvdb_id: item.ids?.tvdb || null,
    watched_at: item.watchedAt, source: "full_sync", syncIntent: "historical", isValid: true,
  };
}

// Sent plays are settled facts: a history row whose tracker target was still pending or failed would
// otherwise be retried by the normal sync. Only that tracker's open target entry changes; no row is created.
export function settleTrackerTelemetry(provider, item) {
  const ids = Object.entries(item.ids || {}).filter(([namespace]) => ["imdb", "tmdb", "tvdb"].includes(namespace));
  if (!ids.length) return 0;
  const episode = item.type === "episode";
  const rows = db.prepare(`SELECT id, sync_dispatch_telemetry, sync_dispatch_json FROM watch_history
      WHERE media_type=? AND COALESCE(sync_action,'watched') NOT IN ('unwatched','unplayed') AND (${ids.map(([namespace]) => `${namespace}_id=?`).join(" OR ")})
      ${episode ? "AND season=? AND episode=?" : ""} AND COALESCE(sync_dispatch_telemetry,'')<>''`)
    .all(item.type, ...ids.map(([, value]) => String(value)), ...(episode ? [item.season, item.episode] : []));
  let settled = 0;
  for (const row of rows) {
    const next = rewriteTargetTelemetry(row, (entry) => entry.target === provider && TELEMETRY_OPEN.has(String(entry.status || "").toLowerCase()),
      () => ({ status: "success", detail: `Present on ${PROVIDER_LABEL[provider] || provider} (Full Sync wizard)` }));
    if (!next) continue;
    db.prepare("UPDATE watch_history SET sync_dispatch_telemetry=?, sync_dispatch_json=? WHERE id=?").run(next.text, next.json, row.id);
    settled += 1;
  }
  return settled;
}

async function readWindow(provider, connection, items) {
  if (provider !== "trakt") return null;
  const credentials = await freshTrackerConnection(provider);
  if (!credentials) return null;
  const entries = [];
  for (const type of ["movie", "episode"]) {
    const times = items.filter((item) => item.type === type).map((item) => Date.parse(item.watchedAt)).filter(Number.isFinite);
    if (!times.length) continue;
    const plays = await fetchTraktHistoryWindow(credentials, type, {
      startAt: new Date(Math.min(...times) - 60_000).toISOString(), endAt: new Date(Math.max(...times) + 60_000).toISOString(),
    });
    for (const play of plays) {
      const ids = cleanTrackerIds(play.media?.ids);
      if (Object.keys(ids).length) entries.push(type === "episode" ? { type, ids, season: Number(play.media.season), episode: Number(play.media.episode) } : { type, ids });
    }
  }
  return entries;
}

// Simkl's own per-title watched lookup (the endpoint its batch readback uses). The all-items list can omit a title
// Simkl still reports watched (one removed from the list keeps its history), so this, not the list, decides
// whether a play exists. Returns the keys of the items it shows watched; throws when it cannot say.
function simklPlayed(row, item) {
  if (!row || row.result !== true) return false;
  if (item.type === "movie") return row.list === "completed";
  const season = (Array.isArray(row.seasons) ? row.seasons : []).filter((entry) => entry?.number === item.season);
  const episode = season.length === 1 && Array.isArray(season[0].episodes) ? season[0].episodes.filter((entry) => entry?.number === item.episode) : [];
  return episode.length === 1 && episode[0].watched === true;
}
export async function lookupSimklWatched(connection, items, { request = simklRequest, sleep } = {}) {
  const found = new Set();
  const idsOf = (item) => Object.fromEntries(Object.entries(item.ids || {}).filter(([namespace]) => ["imdb", "tmdb", "tvdb"].includes(namespace)));
  for (let start = 0; start < items.length; start += 100) {
    const chunk = items.slice(start, start + 100);
    const titles = [];
    for (const item of chunk) {
      const type = item.type === "movie" ? "movie" : "show";
      const ids = idsOf(item);
      if (!titles.some((title) => title.type === type && JSON.stringify(title.ids) === JSON.stringify(ids))) titles.push({ type, ids });
    }
    const rows = await withTrackerBackoff(() => request(connection, "/sync/watched", { body: titles, query: { extended: "episodes" }, arrayResponse: true, allowUnknownQuota: true }), { sleep });
    if (!Array.isArray(rows) || rows.length !== titles.length) throw new Error("Simkl returned an invalid watched lookup");
    rows.forEach((row, index) => {
      const echoed = row?.ids && typeof row.ids === "object" ? row.ids : {};
      if (Object.keys(echoed).some((key) => titles[index].ids[key] != null && String(echoed[key]) !== String(titles[index].ids[key]))) throw new Error("Simkl returned an invalid watched lookup");
    });
    for (const item of chunk) {
      const type = item.type === "movie" ? "movie" : "show";
      const index = titles.findIndex((title) => title.type === type && JSON.stringify(title.ids) === JSON.stringify(idsOf(item)));
      if (simklPlayed(rows[index], item)) found.add(item.key);
    }
  }
  return found;
}

function write(provider, items, connectionId) {
  return runInTrackerGeneration(provider, connectionId, () => writeBatch(provider, items));
}

async function writeBatch(provider, items) {
  assertTrackerGeneration(provider);
  const connection = getTrackerConnection(provider);
  const medias = items.map((item) => {
    const media = trackerWriteMedia(item);
    return { ...media, trackerWriteIntentId: createOwnedIntent(provider, connection, item, media).id };
  });
  if (provider === "trakt") {
    // canonicalReplay:false is what keeps this additive: the default for a watched state removes the play first.
    const summary = await dispatchTraktWatchStateBatch(medias, "watched", { canonicalReplay: false });
    return items.map((item, index) => ({ key: item.key, status: summary.results?.[index]?.status || "failed", detail: summary.results?.[index]?.detail || "Tracker returned no outcome" }));
  }
  const batch = await dispatchTrackerWatchBatch(medias.map((media) => ({ ...media, syncTargets: [provider] })), "watched", {
    lane: "sync", isCancelled: () => !trackerGenerationCurrent(provider),
  });
  return items.map((item, index) => {
    const target = batch.results?.[index]?.targetStates?.find((entry) => entry.target === provider);
    return { key: item.key, status: target?.status || "failed", detail: target?.detail || "Tracker returned no outcome" };
  });
}

export const defaultTrackerOps = Object.freeze({
  connection: (provider) => getTrackerConnection(provider),
  async readWatched(provider, connection, options) {
    if (provider === "trakt") {
      const credentials = await freshTrackerConnection(provider);
      if (!credentials) throw new Error("Trakt is not connected");
      return readTraktWatched(credentials, options);
    }
    return readSimklWatched(connection, options);
  },
  readWindow,
  async lookupWatched(provider, connection, items) { return provider === "simkl" ? lookupSimklWatched(await freshTrackerConnection(provider), items) : null; },
  translator: async (provider) => (provider === "trakt" ? buildTraktInboundTranslator() : (media) => media),
  write,
  openIntents: openTrackerIntents,
  ownedIntents: ownedTrackerIntents,
  settleOwnedIntent: settleOwnedTrackerIntent,
});
