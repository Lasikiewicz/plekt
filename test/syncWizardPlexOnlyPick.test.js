import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// Plex-only Fix match (16 December 2026): Plekt holds the title only as unwatched, so it has no watched copy to change.
// Picking the right film records the fix for the media server alone: Plekt's rows are not written, and Push out gives the
// Plex item the picked IDs (`push_ids`). The rebuild does not list the title again.
makeTempDataDir("plekt-sync-wizard-plexonly-");
const { db } = await import("../server/src/db.js");
const store = await import("../server/src/utils/syncWizardStore.js");
const { pickWizardCandidate } = await import("../server/src/utils/syncWizardRuntime.js");
const { lockedMatchKeys } = await import("../server/src/utils/syncWizardLockIn.js");
const { createPullInHandlers } = await import("../server/src/utils/syncWizardPullIn.js");
const { planPushOut, approvedIdFixes } = await import("../server/src/utils/syncWizardPushOut.js");
test.after(() => db.close());

const PLEX = "plex1"; const JELLY = "jelly1";
const OBS = { imdb: "tt37287335", tmdb: "1339713" };
const server = (connectionId, itemId, state, media, releaseDate) => ({ itemId, copies: [itemId], lastPlayedAt: null, releaseDate, media, source: "provider", kind: "playstate", connectionId, state, libraryIds: ["lib"] });
const inv = (connectionId, provider, records) => ({ connectionId, provider, libraryIds: ["lib"], records });
const obsession = (ids) => ({ type: "movie", title: "Obsession", ids });
// Plekt knows the film only from its unwatched playstate row: no watched watch_history row exists.
const snapshot = () => ({ tenantId: "t", history: [], progress: [], playstate: [{ media_type: "movie", title: "Obsession", year: 2026, imdb_id: OBS.imdb, tmdb_id: OBS.tmdb, tvdb_id: null, state: "unwatched", updated_at: "2026-09-17T10:00:00.000Z", last_source: "manual" }] });
const inventories = () => [
  inv(JELLY, "jellyfin", [server(JELLY, "j1", "unwatched", obsession(OBS), "2026-03-01")]),
  inv(PLEX, "plex", [server(PLEX, "1169", "unwatched", obsession({ imdb: "tt99999999" }), "2026-02-01")]),
];
const handlers = createPullInHandlers({ loadConfig: async () => ({ connections: { [PLEX]: { provider: "plex" } } }), loadOrders: async () => null, loadBlockedOwnIds: () => [], hasPendingReview: () => false });
const scope = { servers: [{ connectionId: PLEX, libraryIds: ["1"] }], trackers: { trakt: false, simkl: false } };

async function newRun() {
  const active = store.getActiveWizardRun();
  if (active) store.cancelWizardRun(active.id);
  const run = store.createWizardRun({ scope });
  store.setWizardStage(run.id, "pull_in", "queued");
  return run;
}
async function build(run) {
  const built = await handlers.buildPreview({ run: store.getWizardRun(run.id), inventories: inventories(), snapshot: snapshot() });
  return { built, preview: store.createPreview(run.id, "pull_in", { plektRevision: 1, actions: built.actions, summary: built.summary }) };
}
const obsessionRows = () => db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE media_type = 'movie' AND (imdb_id = ? OR tmdb_id = ?)").get(OBS.imdb, OBS.tmdb).n;

test("a pick with no watched Plekt copy is the Plex fix: Plekt is untouched and Push out writes the IDs to Plex", async () => {
  assert.equal(obsessionRows(), 0, "precondition: Plekt holds no watched copy");
  const run = await newRun();
  const { preview } = await build(run);
  const [row] = store.listActionsByStatus(preview.id, "pending").filter((action) => action.kind === "match_server");
  assert.ok(row, "the wrong Plex match is listed");
  assert.equal(row.payload.itemId, "1169");

  const result = await pickWizardCandidate(run.id, preview.id, row.id, { tmdb: OBS.tmdb, imdb: OBS.imdb, title: "Obsession", year: "2026" });
  assert.equal(result.lockedIn, true);
  assert.equal(result.plexOnly, true);
  assert.deepEqual(result.approvedIds, OBS);
  assert.equal(obsessionRows(), 0, "nothing is written to Plekt");
  const [done] = store.listActionsByStatus(preview.id, "succeeded");
  assert.equal(done.outcome.plexOnly, true);
  assert.equal(done.outcome.plexWrite, false);
  assert.equal(store.listActionsByStatus(preview.id, "pending").length, 0);

  const fixes = approvedIdFixes(store.getWizardRun(run.id));
  assert.deepEqual(fixes.map((fix) => [fix.itemId, fix.ids, fix.plexOnly]), [["1169", OBS, true]]);
  const push = planPushOut({ snapshot: snapshot(), inventories: inventories(), idFixes: fixes });
  assert.deepEqual(push.idWrites.map((action) => [action.kind, action.payload.connectionId, action.payload.itemId, action.payload.plexOnly]), [["push_ids", PLEX, "1169", true]]);

  const again = await pickWizardCandidate(run.id, preview.id, row.id, { tmdb: OBS.tmdb, imdb: OBS.imdb, title: "Obsession", year: "2026" });
  assert.equal(again.repeated, true);
  assert.deepEqual([...lockedMatchKeys(run.id)], [`match:${PLEX}:1169`]);
  const rebuilt = await handlers.buildPreview({ run: store.getWizardRun(run.id), inventories: inventories(), snapshot: snapshot() });
  assert.equal(rebuilt.actions.filter((action) => action.kind === "match_server").length, 0, "not listed again");
});
