import { getCanonicalWatchState } from "./dataRepo.js";
import { trackerWritesAllowed } from "./trackers/direction.js";
import { wizardItemStateToken } from "./manualWatchReview.js";
import { assertWizardLease, getWizardRun } from "./syncWizardStore.js";
import { TRACKER_READ_INCOMPLETE } from "./syncWizardTrackerRead.js";
import { buildPresenceIndex, datedForTracker, planTrackerDiff, plektWatchedItems, presenceOf } from "./syncWizardTrackerDiff.js";
import { defaultTrackerOps, makeHeld, settleTrackerTelemetry } from "./syncWizardTrackerOps.js";
import { idMismatchCauseCounts, idMismatchCounts, isIdMismatch, plektRecordIndex, summarizeCouldntMatch, unresolvedSample } from "./syncWizardUnresolved.js";
import { reconciliationRecordsFromSnapshot } from "./reconciliationSnapshot.js";
import { cachedReleaseDateOf, fetchMissingSeasons, missingSeasonsFor } from "./syncWizardReleaseDates.js";
import { createBackgroundPacer } from "./eventLoop.js";
import { unknownWatchDatePolicy } from "./unknownWatchDate.js";

// Trackers stage (after push out): add the plays Trakt and Simkl are missing, never anything else.
//
//  - Plekt's final watched state is compared with each connected tracker's complete watch history. An item is
//    present when the tracker has any play of it; nothing is ever removed, unwatched or re-dated.
//  - A tracker whose history cannot be read completely is excluded from the run (never read as empty).
//  - Plays are sent in checkpointed batches (one action each) dated with Plekt's watched_at, then read back.
//  - Items normal sync already has open, or settled in the last 30 minutes, are held and reported, not sent.
//  - Sent plays settle the matching history rows' tracker telemetry and the dispatch path settles the write
//    intents, so normal sync never sends them again.

export const TRACKER_BATCH_SIZE = 100;
export const TRACKER_READ_CACHE_MS = 10 * 60_000;
const TRACKER_PROVIDERS = ["trakt", "simkl"];
const LABEL = { trakt: "Trakt", simkl: "Simkl" };
const DATE_NOTE = "Plays are dated with Plekt's watched date (earliest or newest per the connection's prefer-earliest setting).";

const mediaOf = (item) => ({ type: item.type, title: item.title, ...(item.type === "episode" ? { showTitle: item.showTitle, season: item.season, episode: item.episode } : {}), ids: item.ids, isValid: true });
const sameAccount = (connection, payload) => connection && connection.status === "connected" && connection.id === payload.trackerConnectionId && String(connection.remoteUserId || "") === String(payload.accountId || "");

/** Stage handlers for trackers (see syncWizardApply for the contract). */
export function createTrackerHandlers(deps = {}) {
  const d = {
    ops: defaultTrackerOps, sleep: undefined, log: () => {}, now: Date.now, assertLease: assertWizardLease, loadRun: getWizardRun,
    batchSize: TRACKER_BATCH_SIZE, readCacheMs: TRACKER_READ_CACHE_MS, readOptions: {}, fetchMissingSeasons, unknownWatchDate: unknownWatchDatePolicy, ...deps,
  };
  const readOptions = () => ({ sleep: d.sleep, log: d.log, ...d.readOptions });

  // One complete tracker read per provider per stage run, reused for up to readCacheMs. Writes keep it current
  // by adding the verified plays; the age limit bounds anything that changed outside the wizard.
  async function trackerState(ctx, provider, connection, { fresh = false } = {}) {
    const cache = (ctx.trackerReads ||= new Map());
    const hit = cache.get(provider);
    if (!fresh && hit && d.now() - hit.at < d.readCacheMs) return hit;
    const read = await d.ops.readWatched(provider, connection, readOptions());
    const translate = await d.ops.translator(provider);
    const entry = { at: d.now(), read, translate, index: buildPresenceIndex(read, translate) };
    cache.set(provider, entry);
    return entry;
  }
  const addPresent = (ctx, provider, items) => {
    const hit = ctx.trackerReads?.get(provider);
    if (!hit) return;
    hit.read = { ...hit.read, entries: [...hit.read.entries, ...items.map((item) => ({ type: item.type, ids: item.ids, ...(item.type === "episode" ? { season: item.season, episode: item.episode } : {}) }))] };
    hit.index = buildPresenceIndex(hit.read, hit.translate);
  };

  // Whether one item (one action) is still safe to send right now, and why not.
  async function currentCheck(action, ctx) {
    const payload = action.payload;
    const item = payload.item;
    const connection = d.ops.connection(payload.provider);
    if (!sameAccount(connection, payload)) return { skip: "connection_changed" };
    const media = mediaOf(item);
    if (item.plektToken != null && wizardItemStateToken(media) !== item.plektToken) return { skip: "plekt_changed_since_preview" };
    if (await getCanonicalWatchState(media) !== "watched") return { skip: "plekt_no_longer_watched" };
    if (makeHeld(d.ops.openIntents(payload.provider, connection))(item)) return { skip: "pending_write" };
    let state;
    try { state = await trackerState(ctx, payload.provider, connection); } catch (error) {
      // Unknown: owned intents are held for review, never resent.
      for (const intent of d.ops.ownedIntents?.(payload.provider, connection, item) || []) d.ops.settleOwnedIntent(intent.id, "unknown");
      throw error;
    }
    // Wizard-owned intents left by a failure or restart are settled by this readback: present is settled,
    // absent is pending again, uncertain is held for review.
    const presence = presenceOf(state.index, item);
    for (const intent of d.ops.ownedIntents?.(payload.provider, connection, item) || []) d.ops.settleOwnedIntent(intent.id, presence === "present" ? "present" : presence === "missing" ? "absent" : "unknown");
    if (presence === "present") return { skip: "already_on_tracker" };
    if (presence !== "missing") return { skip: "tracker_ambiguous" };
    return { ok: true };
  }

  const byProvider = (actions) => {
    const groups = new Map();
    actions.forEach((action, index) => (groups.get(action.payload.provider) || groups.set(action.payload.provider, []).get(action.payload.provider)).push({ action, index }));
    return groups;
  };

  // A wizard-owned intent is never left settled for a play the tracker did not show.
  function failIntents(provider, item, status, reason) {
    const connection = d.ops.connection(provider);
    if (!connection) return;
    for (const intent of d.ops.ownedIntents?.(provider, connection, item) || []) d.ops.settleOwnedIntent(intent.id, status === "rejected" ? "failed" : "unknown", reason);
  }

  async function readbackBatch(actions, ctx) {
    const results = new Array(actions.length).fill(null).map(() => ({ applied: null }));
    for (const [provider, entries] of byProvider(actions)) {
      const connection = d.ops.connection(provider);
      if (!sameAccount(connection, entries[0].action.payload)) continue;
      const items = entries.map(({ action }) => action.payload.item);
      try {
        if (provider === "simkl" && d.ops.lookupWatched) {
          // Simkl: its own per-title watched lookup (one request per 100 plays), not the list snapshot.
          const found = await d.ops.lookupWatched(provider, connection, items);
          for (const entry of entries) results[entry.index] = found.has(entry.action.payload.item.key) ? { applied: true, outcome: { readback: "simkl_watched_lookup" } } : { applied: false, outcome: { readback: "simkl_watched_lookup" } };
          continue;
        }
        const translate = await d.ops.translator(provider);
        const window = await d.ops.readWindow(provider, connection, items);
        let remaining = entries;
        if (window) {
          const index = buildPresenceIndex({ entries: window, uncertain: [] }, translate);
          for (const entry of entries) if (presenceOf(index, entry.action.payload.item) === "present") results[entry.index] = { applied: true, outcome: { readback: "history_window" } };
          remaining = entries.filter((entry) => !results[entry.index].applied);
          addPresent(ctx, provider, entries.filter((entry) => results[entry.index].applied).map((entry) => entry.action.payload.item));
        }
        if (!remaining.length) continue;
        const state = await trackerState(ctx, provider, connection, { fresh: true });
        for (const entry of remaining) results[entry.index] = presenceOf(state.index, entry.action.payload.item) === "present" ? { applied: true, outcome: { readback: "full_history" } } : { applied: false, outcome: { readback: "full_history" } };
      } catch { /* unknown stays applied: null */ }
    }
    // Never settled without a readback success: demote anything the tracker did not show.
    actions.forEach((action, index) => {
      if (results[index].applied === true) return;
      const where = LABEL[action.payload.provider];
      failIntents(action.payload.provider, action.payload.item, results[index].applied === false ? "rejected" : "review",
        results[index].applied === false ? `${where} accepted the request but does not show this play (readback)` : `${where} readback was unavailable; the play is unconfirmed`);
    });
    return results;
  }

  async function applyBatch(actions, ctx) {
    const results = new Array(actions.length);
    for (const [provider, entries] of byProvider(actions)) {
      // The last look at normal sync's open writes before the only call that writes to a tracker.
      const connection = d.ops.connection(provider);
      if (!entries.every(({ action }) => sameAccount(connection, action.payload))) {
        for (const { index } of entries) results[index] = { error: "Tracker connection changed before sending" };
        ctx.trackerReads?.delete(provider);
        continue;
      }
      const held = makeHeld(d.ops.openIntents(provider, connection));
      const sendable = entries.filter((entry) => { if (held(entry.action.payload.item)) { results[entry.index] = { error: "pending_write" }; return false; } return true; });
      if (!sendable.length) continue;
      d.assertLease();
      let written;
      try { written = await d.ops.write(provider, sendable.map((entry) => entry.action.payload.item), connection.id); } catch (error) {
        ctx.trackerReads?.delete(provider);
        for (const entry of sendable) results[entry.index] = { error: `${LABEL[provider]} write failed: ${String(error?.message || error).slice(0, 200)}` };
        continue;
      }
      const byKey = new Map((written || []).map((result) => [result?.key, result]));
      let rejected = false;
      for (const entry of sendable) {
        const item = entry.action.payload.item;
        const outcome = byKey.get(item.key);
        if (outcome?.status === "success") { settleTrackerTelemetry(provider, item); results[entry.index] = { outcome: { provider, dateSource: "plekt_watched_at" } }; } else {
          rejected = true;
          const reason = outcome?.status === "not_found"
            ? `${LABEL[provider]} could not match this title by its ids (not in the ${LABEL[provider]} catalog)`
            : `${LABEL[provider]} did not accept this play: ${String(outcome?.detail || "no outcome").slice(0, 200)}`;
          results[entry.index] = { error: reason };
          failIntents(provider, item, "rejected", reason);
        }
      }
      if (rejected) ctx.trackerReads?.delete(provider);
    }
    return results;
  }

  return {
    // Drift never voids a trackers preview (held actions would be skipped with it): each action is rechecked
    // against Plekt, the open writes and the tracker immediately before its own send.
    itemScopedDrift: true,
    // One action per play; the executor groups approved pending actions into one request of up to this many.
    groupSize: d.batchSize,

    async buildPreview({ run, snapshot }) {
      // Air and release dates decide which Plekt dates are believable. Seasons not in the cache are fetched
      // once first; a season that fails to fetch keeps the placeholder check only.
      const groupsSeen = [];
      plektWatchedItems(snapshot, { releaseDateOf: (group) => { groupsSeen.push(group); return ""; } });
      const airDates = await d.fetchMissingSeasons(missingSeasonsFor(groupsSeen));
      const plektAll = plektWatchedItems(snapshot, { releaseDateOf: cachedReleaseDateOf, unknownDate: d.unknownWatchDate() });
      const ctx = {};
      const trackers = [];
      const excluded = [];
      const actions = [];
      const unresolved = [];
      for (const provider of TRACKER_PROVIDERS) {
        if (run.scope?.trackers?.[provider] !== true) continue;
        const connection = d.ops.connection(provider);
        if (!connection || connection.status !== "connected") { excluded.push({ provider, reason: "not_connected" }); continue; }
        if (connection.syncDirection && !trackerWritesAllowed(connection)) { excluded.push({ provider, reason: "import_only" }); continue; }
        if (!connection.baselineComplete) { excluded.push({ provider, reason: "baseline_pending" }); continue; }
        let state;
        try { state = await trackerState(ctx, provider, connection, { fresh: true }); } catch (error) {
          // Fail closed: an incomplete read is never an empty history.
          excluded.push({ provider, reason: error?.code === TRACKER_READ_INCOMPLETE ? "incomplete_read" : "read_failed", detail: String(error?.message || error).slice(0, 200) });
          continue;
        }
        const plekt = datedForTracker(plektAll, connection.preferEarlierWatchedDate !== false);
        const diff = planTrackerDiff({ plekt, read: state.read, translate: state.translate, held: makeHeld(d.ops.openIntents(provider, connection)), chunkSize: d.batchSize });
        // A title the list snapshot omits can still be watched (Simkl keeps history of a title removed from the
        // list). The tracker's per-title lookup decides; if it cannot answer the tracker is excluded.
        if (d.ops.lookupWatched && diff.missing.length) {
          let confirmed;
          try { confirmed = await d.ops.lookupWatched(provider, connection, diff.missing); } catch (error) {
            excluded.push({ provider, reason: "read_failed", detail: String(error?.message || error).slice(0, 200) });
            continue;
          }
          if (confirmed?.size) {
            diff.missing = diff.missing.filter((item) => !confirmed.has(item.key));
            diff.present += confirmed.size;
            diff.chunks = Array.from({ length: Math.ceil(diff.missing.length / d.batchSize) }, (_, index) => diff.missing.slice(index * d.batchSize, (index + 1) * d.batchSize));
          }
        }
        // One history lookup per planned item: thousands of them would hold the server for seconds at a time and
        // freeze every page request, so the loop works in short bursts and rests in between.
        const pace = createBackgroundPacer();
        for (const item of diff.missing) {
          await pace();
          actions.push({
            key: `tracker:${provider}:${item.key}`, connectionId: connection.id || provider, kind: "push_tracker_watched",
            payload: { provider, trackerConnectionId: connection.id, accountId: connection.remoteUserId || "", item: { ...item, plektToken: wizardItemStateToken(mediaOf(item)) } },
          });
        }
        unresolved.push(...diff.unresolved.map((entry) => ({ ...entry, provider })));
        trackers.push({
          provider, label: LABEL[provider], connectionId: connection.id || provider, account: connection.remoteUsername || "",
          trackerItems: diff.trackerItems, plektWatched: diff.plektWatched, present: diff.present, missing: diff.missing.length,
          batches: diff.chunks.length, unresolvedByReason: diff.unresolvedByReason, idMismatch: diff.unresolved.filter(isIdMismatch).length, dateNote: diff.missing.length ? DATE_NOTE : "", dateRule: connection.preferEarlierWatchedDate !== false ? "earliest" : "newest",
          // No item sample here: the plays are the stored actions, paged uncapped through GET .../actions.
        });
      }
      const byReason = {};
      for (const entry of unresolved) byReason[entry.reason] = (byReason[entry.reason] || 0) + 1;
      // A tracker ID mismatch (the tracker's own IDs for a title disagree with Plekt's) is its own line, not
      // "couldn't match"; couldn't-match rows are stored first so the cap never drops them for mismatches.
      const titles = summarizeCouldntMatch(unresolved, { plektIndex: plektRecordIndex(reconciliationRecordsFromSnapshot(snapshot)) });
      const ordered = [...unresolved.filter((entry) => !isIdMismatch(entry)), ...unresolved.filter(isIdMismatch)];
      return {
        actions,
        // Uncapped list for callers that report every held item (not stored by the wizard engine).
        unresolvedAll: ordered,
        summary: {
          writes: actions.length, removals: 0, trackers, excludedTrackers: excluded, airDates: { fetched: airDates.fetched, failed: airDates.failed },
          unresolvedCount: unresolved.length, unresolvedByReason: byReason, unresolved: unresolvedSample(ordered),
          unresolvedTitleCount: titles.count, unresolvedTitles: titles.titles, idMismatch: idMismatchCounts(unresolved), idMismatchByCause: idMismatchCauseCounts(unresolved),
        },
      };
    },

    async recheck(action, ctx) {
      const run = d.loadRun(ctx.runId);
      if (run?.scope?.trackers?.[action.payload.provider] !== true) return { skip: true, reason: "out_of_scope" };
      const current = await currentCheck(action, ctx);
      return current.skip ? { skip: true, reason: current.skip } : { ok: true };
    },

    applyBatch,
    readbackBatch,
    async apply(action, ctx) { const [result] = await applyBatch([action], ctx); if (result.error) throw new Error(result.error); return result; },
    async readback(action, ctx) { return (await readbackBatch([action], ctx))[0]; },
  };
}
