// Tautulli history as play evidence for pending Plex manual watch reviews
// (server/src/utils/tautulliReviewEvidence.js).
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-tautulli-review-evidence-");
const { db } = await import("../server/src/db.js");
const { enqueueManualWatchReview, getManualWatchReview } = await import("../server/src/utils/manualWatchReview.js");
const { getCachedHistory, getPlaystateForMedia, insertWatchRecord, invalidateHistoryDerivedCaches, mediaToWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { isTargetSynced } = await import("../server/src/utils/syncHistoryTelemetry.js");
const {
  __resetTautulliReviewEvidenceState,
  __setTautulliReviewEvidenceHooks,
  recheckPendingPlexReviewsFromTautulli,
  resolvePlexReviewFromTautulli,
} = await import("../server/src/utils/tautulliReviewEvidence.js");

test.after(() => db.close());

const SERVER_ID = "plex-machine-1";
const ACCOUNT_ID = "1001";
const CONFIG = { plex: { baseUrl: "http://127.0.0.1:32400", token: "t", serverId: SERVER_ID, remoteUserId: ACCOUNT_ID } };
const PLAYED_AT = "2026-11-20T21:14:05.000Z";
const stopped = (iso) => Math.floor(Date.parse(iso) / 1000);
const silent = () => {};

let historyRows = [];
let tautulliConfigured = true;
let requests = [];
let dispatched = [];
test.beforeEach(() => {
  historyRows = [];
  tautulliConfigured = true;
  requests = [];
  dispatched = [];
});

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

__setTautulliReviewEvidenceHooks({
  loadAdmin: async () => ({ tautulli: { configured: tautulliConfigured, baseUrl: "http://127.0.0.1:8181", apiKey: "TAUTULLI-KEY" } }),
  linksForUser: () => [],
  // Stands in for syncMediaPlaystate: records the call, returns the targets a
  // Plex-sourced watch reaches (never Plex itself).
  dispatch: async (media) => {
    dispatched.push(media);
    return {
      skipped: false, status: "success", details: "Dispatched",
      targetStates: ["emby", "jellyfin", "trakt"].map((target) => ({ target, status: "success" })),
    };
  },
  fetcher: async (url) => {
    const parsed = new URL(String(url));
    const cmd = parsed.searchParams.get("cmd");
    requests.push(Object.fromEntries(parsed.searchParams));
    if (cmd === "get_server_info") return json({ response: { result: "success", data: { pms_identifier: SERVER_ID } } });
    if (cmd === "get_history") {
      const userId = parsed.searchParams.get("user_id");
      const ratingKey = parsed.searchParams.get("rating_key");
      // Deliberately unfiltered by user, so the client-side scope is tested.
      void userId;
      return json({ response: { result: "success", data: { data: historyRows.filter((row) => String(row.rating_key) === ratingKey) } } });
    }
    return json({ response: { result: "error", message: "unknown" } });
  },
});

function movieRow(overrides = {}) {
  return {
    media_type: "movie", watched_status: 1, user_id: Number(ACCOUNT_ID), rating_key: 501,
    title: "Arrival", year: 2016, guid: "plex://movie/abc", stopped: stopped(PLAYED_AT), percent_complete: 98,
    ...overrides,
  };
}

function queueReview(itemId = "501", title = "Arrival", imdb = "tt2543164") {
  const media = { title, type: "movie", source: "plex", itemId, ids: { imdb }, isValid: true };
  return { media, review: enqueueManualWatchReview(media, { reason: "flag_only", allowWhenUnwatched: true }).review };
}

async function reset() {
  db.prepare("DELETE FROM manual_watch_reviews").run();
  db.prepare("DELETE FROM watch_history").run();
  db.prepare("DELETE FROM playstate").run();
  await invalidateHistoryDerivedCaches("test").catch(() => null);
  historyRows = [];
  tautulliConfigured = true;
  requests = [];
  dispatched = [];
  __resetTautulliReviewEvidenceState();
}

test("a completed Tautulli play of the same item by the same account resolves the review into a watch sent on once", async () => {
  await reset();
  historyRows = [movieRow()];
  const { media, review } = queueReview();
  const result = await resolvePlexReviewFromTautulli(review, { config: CONFIG, logger: silent });
  assert.equal(result.status, "resolved");
  assert.equal(result.watchedAt, PLAYED_AT);

  const current = getManualWatchReview(review.id);
  assert.equal(current.status, "approved");
  assert.equal(current.decision_mode, "tautulli_play");

  const rows = (await getCachedHistory()).filter((row) => row.sync_action === "watched");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "tautulli_import");
  assert.equal(rows[0].watched_at, PLAYED_AT);
  const telemetry = rows[0].sync_dispatch_telemetry;
  assert.doesNotMatch(telemetry, /Dispatch status: pending/);
  assert.match(telemetry, /Dispatch status: success/);
  for (const target of ["plex", "emby", "jellyfin", "trakt"]) {
    assert.equal(isTargetSynced(telemetry, target, rows[0].source), true, `${target} is settled`);
  }
  // Dispatched exactly once, as a Plex-sourced watch so Plex is never a target
  // and the echo ledger treats the returning webhooks like a manual approval.
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].source, "plex");
  assert.equal(dispatched[0].watched_at, PLAYED_AT);
  assert.equal(dispatched[0].watchRecordId, rows[0].id);
  // A second recheck finds nothing pending and sends nothing.
  __resetTautulliReviewEvidenceState();
  assert.equal(await recheckPendingPlexReviewsFromTautulli(CONFIG, silent), 0);
  assert.equal(dispatched.length, 1);
  assert.equal((await getPlaystateForMedia(media))?.state, "watched");

  const historyRequest = requests.find((entry) => entry.cmd === "get_history");
  assert.equal(historyRequest.user_id, ACCOUNT_ID);
  assert.equal(historyRequest.rating_key, "501");
});

test("a row for another Plex user, an incomplete play or another rating key leaves the review pending", async () => {
  await reset();
  historyRows = [
    movieRow({ user_id: 2002 }),
    movieRow({ watched_status: 0.5 }),
    movieRow({ rating_key: 999 }),
  ];
  const { review } = queueReview();
  const result = await resolvePlexReviewFromTautulli(review, { config: CONFIG, logger: silent });
  assert.equal(result.status, "no_play");
  assert.equal(getManualWatchReview(review.id).status, "pending");
  assert.equal((await getCachedHistory()).length, 0);
});

test("no Tautulli row leaves the review pending", async () => {
  await reset();
  const { review } = queueReview();
  const result = await resolvePlexReviewFromTautulli(review, { config: CONFIG, logger: silent });
  assert.equal(result.status, "no_play");
  assert.equal(getManualWatchReview(review.id).status, "pending");
});

test("Tautulli not configured or an unknown Plex account is a quiet no-op", async () => {
  await reset();
  tautulliConfigured = false;
  historyRows = [movieRow()];
  const { review } = queueReview();
  assert.equal((await resolvePlexReviewFromTautulli(review, { config: CONFIG, logger: silent })).status, "not_configured");
  assert.equal(await recheckPendingPlexReviewsFromTautulli(CONFIG, silent), 0);
  tautulliConfigured = true;
  const noAccount = { plex: { ...CONFIG.plex, remoteUserId: "" } };
  assert.equal((await resolvePlexReviewFromTautulli(review, { config: noAccount, logger: silent })).status, "account_unknown");
  assert.equal(requests.length, 0, "nothing was requested from Tautulli");
  assert.equal(getManualWatchReview(review.id).status, "pending");
});

test("a Tautulli instance watching another Plex server is never used", async () => {
  await reset();
  historyRows = [movieRow()];
  const { review } = queueReview();
  const otherServer = { plex: { ...CONFIG.plex, serverId: "another-server" } };
  assert.equal((await resolvePlexReviewFromTautulli(review, { config: otherServer, logger: silent })).status, "not_configured");
  assert.equal(getManualWatchReview(review.id).status, "pending");
});

test("an existing watch inside the merge window closes the review without adding a watch", async () => {
  await reset();
  // The review was queued first; a watch of the same viewing (an hour
  // earlier, from Trakt) was recorded after it, racing the review.
  const { review } = queueReview();
  const existing = mediaToWatchRecord({ title: "Arrival", type: "movie", ids: { imdb: "tt2543164" }, watched_at: "2026-11-20T20:00:00.000Z" }, "trakt");
  existing.sync_dispatch_telemetry = ["Origin: trakt", "Dispatch status: skipped"].join("\n");
  await insertWatchRecord(existing, { prefetch: false });
  historyRows = [movieRow()];
  const result = await resolvePlexReviewFromTautulli(review, { config: CONFIG, logger: silent });
  assert.equal(result.status, "duplicate");
  assert.equal(getManualWatchReview(review.id).status, "dismissed");
  assert.equal(getManualWatchReview(review.id).decision_mode, "tautulli_play_already_recorded");
  const watched = (await getCachedHistory()).filter((row) => row.sync_action === "watched");
  assert.equal(watched.length, 1, "no second watch row");
  assert.equal(watched[0].source, "trakt");
  assert.equal(dispatched.length, 0, "a duplicate close sends nothing");
});

test("the periodic pass is rate limited and picks up a play logged after the review was queued", async () => {
  await reset();
  const { review } = queueReview();
  assert.equal(await recheckPendingPlexReviewsFromTautulli(CONFIG, silent), 0);
  assert.equal(getManualWatchReview(review.id).status, "pending");
  historyRows = [movieRow()];
  const before = requests.length;
  assert.equal(await recheckPendingPlexReviewsFromTautulli(CONFIG, silent), 0, "a second pass inside the interval does nothing");
  assert.equal(requests.length, before);
  __resetTautulliReviewEvidenceState();
  assert.equal(await recheckPendingPlexReviewsFromTautulli(CONFIG, silent), 1);
  assert.equal(getManualWatchReview(review.id).status, "approved");
});

test("a play older than the item's newest unwatch leaves the review pending", async () => {
  await reset();
  const { upsertPlaystateForMedia } = await import("../server/src/utils/dataRepo.js");
  const { media, review } = queueReview();
  await upsertPlaystateForMedia(media, "unwatched", undefined, { skipInvalidate: true });
  historyRows = [movieRow()];
  const result = await resolvePlexReviewFromTautulli(review, { config: CONFIG, logger: silent });
  assert.equal(result.status, "older_than_unwatch");
  assert.equal(getManualWatchReview(review.id).status, "pending");
  assert.equal((await getCachedHistory()).filter((row) => row.sync_action === "watched").length, 0);
});
