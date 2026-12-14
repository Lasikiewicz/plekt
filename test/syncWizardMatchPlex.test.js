import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-wizard-match-plex-");
const { db } = await import("../server/src/db.js");
const {
  idsFromPlexGuids, plektIdsForMovie, createMatchHandlers, matchOnServerAction, normalizePickedIdentity, comparePickToPlekt,
} = await import("../server/src/utils/syncWizardMatchPlex.js");
const { planPullIn } = await import("../server/src/utils/syncWizardPullIn.js");
test.after(() => db.close());

const plekt = { imdb: "tt6723592", tmdb: "577922" };

test("Plex Guid lists parse to lower-case IDs", () => {
  assert.deepEqual(idsFromPlexGuids([{ id: "imdb://TT6723592" }, { id: "tmdb://577922" }, { id: "plex://movie/x" }]), { imdb: "tt6723592", tmdb: "577922" });
  assert.deepEqual(idsFromPlexGuids(undefined), {});
});

test("Plekt IDs for a movie: one identity only, year respected, remakes are left alone", () => {
  const rows = (...list) => list.map((media) => ({ source: "plekt", kind: "playstate", media: { media_type: "movie", ...media } }));
  assert.deepEqual(plektIdsForMovie(rows({ title: "Tenet", imdb_id: "tt6723592", tmdb_id: "577922" }, { title: "tenet", imdb_id: "tt6723592", tmdb_id: "577922" }), { title: "Tenet", year: 2020 }), plekt);
  assert.equal(plektIdsForMovie(rows({ title: "Tenet", imdb_id: "tt6723592", tmdb_id: "577922" }, { title: "Tenet", imdb_id: "tt1", tmdb_id: "2" }), { title: "Tenet" }), null);
  assert.equal(plektIdsForMovie(rows({ title: "Tenet", imdb_id: "tt6723592", tmdb_id: "577922", year: 2020 }), { title: "Tenet", year: 1999 }), null);
  assert.equal(plektIdsForMovie(rows({ title: "Tenet", imdb_id: "tt6723592" }), { title: "Tenet" }), null, "needs IMDb and TMDB to confirm a readback");
});

test("planner: a Jellyfin movie with no server ID gets a match action; Plex, unknown titles and unsupported providers do not", () => {
  const snapshot = { tenantId: "t", playstate: [{ media_type: "movie", title: "Tenet", imdb_id: "tt6723592", tmdb_id: "577922", state: "watched", last_source: "emby", updated_at: 5 }], history: [], progress: [], queryCount: 3 };
  const record = (connectionId, itemId, title = "Tenet") => ({ source: "provider", kind: "playstate", connectionId, itemId, state: "watched", copies: [itemId], lastPlayedAt: 1_600_000_000_000, releaseDate: "2020-08-26", libraryIds: ["1"], media: { type: "movie", title, ids: {} } });
  const result = planPullIn({ snapshot, inventories: [
    { connectionId: "p1", provider: "plex", records: [record("p1", "5406"), record("p1", "9", "Unknown Film")] },
    { connectionId: "j1", provider: "jellyfin", records: [record("j1", "abc")] },
    { connectionId: "s1", provider: "silo", records: [record("s1", "zzz")] },
  ] });
  assert.deepEqual(result.matches.map((m) => m.payload.provider), ["jellyfin"], "Plex is never given a match write, so no match action is planned for it");
  const action = result.matches[0];
  assert.equal(action.kind, "match_server");
  assert.equal(action.connectionId, "j1");
  assert.equal(action.payload.itemId, "abc");
  assert.deepEqual(action.payload.plektIds, plekt);
  assert.equal(result.unresolved.length, 4, "unresolved reporting is unchanged");
  assert.equal(matchOnServerAction({ provider: "plex", connectionId: "p1", itemIds: ["1", "2"], record: { media: { type: "movie", title: "Tenet" } } }, []), null);
});

// ---- Plex handlers: the pick is Plekt's identity, and nothing is ever written to Plex ----
function fake({ guids = undefined, gone = false, rows = [{ id: "r1", imdb_id: "tt6723592", tmdb_id: "577922", tvdb_id: "" }] } = {}) {
  const calls = { reads: 0, writes: [], updates: [] };
  return { calls, rows, ops: {
    // Plekt's own rows and the media page's Fix Match write (updateWatchRecord), both faked.
    plektRows: () => rows,
    updateWatch: async (id, fields) => { calls.updates.push([id, fields]); const row = rows.find((entry) => entry.id === id); for (const [key, value] of Object.entries(fields)) row[key] = value; return { ok: true }; },
    readItem: async () => { calls.reads += 1; return gone ? null : { title: "Tenet", year: 2020, Guid: guids }; },
    // Any of these would be a write or a Plex candidate lookup; they must never be reached.
    write: async (...args) => { calls.writes.push(args); },
    candidates: async () => { calls.writes.push(["candidates"]); return []; },
    candidateIds: async () => { calls.writes.push(["candidateIds"]); return {}; },
  } };
}
const action = (extra = {}) => ({ id: 7, kind: "match_server", payload: { connectionId: "p1", itemId: "5406", plektIds: plekt, year: 2020, fix: "wrong_ids", media: { type: "movie", title: "Tenet", ids: plekt }, ...extra } });
const handlers = (fakePlex) => createMatchHandlers({ connectionOf: async () => ({ baseUrl: "http://x", token: "t" }), ops: fakePlex.ops });

test("a pick is normalised to Plekt's identity: lower-case IDs, only the IDs the result carries", () => {
  assert.deepEqual(normalizePickedIdentity({ tmdb: "577922", tvdb: "", imdb: "TT6723592", title: " Tenet ", year: "2020" }), { tmdb: "577922", imdb: "tt6723592", title: "Tenet", year: 2020 });
  assert.deepEqual(normalizePickedIdentity({ tmdb_id: 5 }), { tmdb: "5", title: "", year: null });
  assert.equal(normalizePickedIdentity({ title: "No IDs" }), null);
  assert.equal(normalizePickedIdentity(undefined), null);
});

test("a pick is compared with Plekt's copies: same film, another film, or nothing in common", () => {
  assert.equal(comparePickToPlekt({ tmdb: "577922" }, plekt), "same");
  assert.equal(comparePickToPlekt({ tmdb: "1" }, plekt), "differs");
  assert.equal(comparePickToPlekt({ tvdb: "9" }, plekt), "unknown");
});

test("recheck needs a pick of the same film; no Plex candidate lookup or write is made", async () => {
  const f = fake({ guids: [{ id: "imdb://tt0000001" }] });
  const h = handlers(f);
  assert.deepEqual(await h.recheck(action(), {}), { skip: true, reason: "no_identity_picked" });
  assert.deepEqual(await h.recheck(action({ pickedIdentity: { tmdb: "1", title: "Other" } }), {}), { skip: true, reason: "pick_differs_from_plekt_copies" });
  assert.deepEqual(await h.recheck(action({ pickedIdentity: { tvdb: "9", title: "Tenet" } }), {}), { skip: true, reason: "pick_cannot_be_compared" });
  assert.deepEqual(await h.recheck(action({ pickedIdentity: { tmdb: "577922", title: "Tenet", year: 2020 } }), {}), { ok: true });
  assert.deepEqual(await handlers(fake({ gone: true })).recheck(action({ pickedIdentity: { tmdb: "577922" } }), {}), { skip: true, reason: "server_item_gone" });
  assert.equal(f.calls.writes.length, 0);
});

test("apply writes the picked IDs into Plekt's copy through the media page's write, never to Plex; a repeat writes nothing", async () => {
  const f = fake({ guids: [{ id: "imdb://tt0000001" }] });
  const h = handlers(f);
  const picked = action({ pickedIdentity: { tmdb: "577922", tvdb: "99", title: "Tenet", year: 2020 } });
  const result = await h.apply(picked, {});
  assert.deepEqual(result.outcome.verifiedIdentity, { tmdb: "577922", tvdb: "99", title: "Tenet", year: 2020 });
  assert.deepEqual(f.calls.updates, [["r1", { tvdb_id: "99" }]], "only the ID Plekt's copy lacks is written");
  assert.deepEqual(result.outcome.approvedIds, { imdb: "tt6723592", tmdb: "577922", tvdb: "99" });
  assert.equal(result.outcome.plexWrite, false);
  await assert.rejects(() => h.apply(action(), {}), /No Plekt identity was picked/);
  const again = await h.apply(picked, {});
  assert.equal(f.calls.updates.length, 1, "idempotent: the row already holds the IDs");
  assert.deepEqual(again.outcome.plektRowsUpdated, []);
  const back = await h.readback(picked, {});
  assert.equal(back.applied, true);
  assert.deepEqual(back.outcome.serverIds, { imdb: "tt0000001" });
  assert.equal(f.calls.writes.length, 0, "no Plex match write, no Plex candidate search");
});

test("a conflicting history copy blocks the pick before even the first watch is edited", async () => {
  const f = fake({ rows: [
    { id: "target", imdb_id: "tt6723592", tmdb_id: "577922" },
    { id: "neighbor", imdb_id: "tt6723592", tmdb_id: "42" },
  ] });
  const before = structuredClone(f.rows);
  await assert.rejects(() => handlers(f).apply(action({ pickedIdentity: { tmdb: "577922", tvdb: "99" } })), /conflicting IDs/);
  assert.deepEqual(f.calls.updates, []);
  assert.deepEqual(f.rows, before);
});

test("readback fails when Plekt's copy does not hold the approved IDs", async () => {
  const f = fake({ rows: [{ id: "r1", imdb_id: "tt6723592", tmdb_id: "577922", tvdb_id: "" }] });
  assert.equal((await handlers(f).readback(action({ pickedIdentity: { tmdb: "577922", tvdb: "99" } }), {})).applied, false);
});

test("the Plex match write path is gone: no fetch, write or readback of Plex candidates is exported", async () => {
  const module = await import("../server/src/utils/syncWizardMatchPlex.js");
  for (const name of ["writePlexMatch", "applyPlexMatch", "readbackPlexMatch", "fetchPlexMatchCandidates", "fetchPlexCandidateIds", "recheckPlexMatch", "decideMatch"]) assert.equal(module[name], undefined, name);
});
