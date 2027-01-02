// Small made-up libraries with conflicting, partial, missing and placeholder ids
// and namesakes, from a fixed seed. Whatever they hold, the safety rules of
// decision 96 must hold.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-title-random-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const planner = await import("../server/src/utils/forceSyncPlanner.js");
const { resolveTitles, compareIds, idsOf, showNameOf } = await import("../server/src/utils/titleResolver.js");
const { titleIdentityKey } = await import("../server/src/utils/titleMatch.js");
const { resolveWithPlekt } = await import("../server/src/utils/plannedItemState.js");

test.after(() => db.close());

const ROUNDS = 600;
const SERVERS = ["plex", "emby", "jellyfin", "silo"];
const NAMES = ["Alpha", "Alpha!", "Beta", "東京", "Gamma (2001)"];
const CONFIG = { silo: { writebackConfigured: true } };

function randomFrom(seed) {
  let state = seed;
  const next = () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
  return {
    next,
    chance: (odds) => next() < odds,
    pick: (list) => list[Math.floor(next() * list.length)],
    shuffle: (list) => list.map((value) => [next(), value]).sort((a, b) => a[0] - b[0]).map(([, value]) => value),
  };
}

function makeLibrary(seed) {
  const random = randomFrom(seed);
  const sides = random.shuffle(SERVERS).slice(0, 1 + Math.floor(random.next() * 3));
  const real = Array.from({ length: 2 + Math.floor(random.next() * 4) }, (_, at) => ({
    type: random.chance(0.3) ? "episode" : "movie",
    name: random.pick(NAMES),
    ids: { imdb: `tt${at + 1}`, tmdb: `${at + 1}`, tvdb: `${at + 11}` },
  }));
  const describe = (title) => {
    const ids = {};
    for (const kind of ["imdb", "tmdb", "tvdb"]) {
      if (!random.chance(0.6)) continue;
      ids[kind] = title.ids[kind];
      if (random.chance(0.08)) ids[kind] = random.pick(real).ids[kind];
      if (random.chance(0.06)) ids[kind] = random.pick(["0", "none", "000", "-1"]);
      else if (kind === "tmdb" && random.chance(0.05)) ids[kind] = `00${ids[kind]}`;
    }
    const name = random.chance(0.9) ? title.name : random.pick(NAMES);
    const number = title.type === "episode" ? 1 + Math.floor(random.next() * 2) : null;
    return {
      ids, type: title.type, season: number ? 1 : null, episode: number,
      title: number ? `${name} - S01E0${number}` : name,
    };
  };
  const servers = [];
  for (const side of sides) {
    for (const title of real) {
      if (!random.chance(0.7)) continue;
      const { ids, ...rest } = describe(title);
      servers.push({ ...rest, imdb: ids.imdb || null, tmdb: ids.tmdb || null, tvdb: ids.tvdb || null, source: side, targetKey: side, timestamp: new Date(Date.UTC(2026, 0, 1, 0, servers.length)), nativeItemId: `${side}-${servers.length}` });
    }
  }
  const rows = [];
  for (const title of real) {
    for (let copy = 0; copy < 2; copy += 1) {
      if (!random.chance(0.55)) continue;
      const media = describe(title);
      const { ids, type, ...rest } = media;
      rows.push({
        ...rest, id: `row-${rows.length}`, media_type: type, imdb_id: ids.imdb || null, tmdb_id: ids.tmdb || null, tvdb_id: ids.tvdb || null,
        media_key: repo.mediaKeyFor({ title: media.title, type, season: media.season, episode: media.episode, ids: idsOf(media) }),
        sync_action: random.chance(0.45) ? "unwatched" : "watched",
        watched_at: new Date(Date.UTC(2026, 1, 1, 0, rows.length)).toISOString(),
      });
    }
  }
  return { random, sides, servers, rows };
}

const planFor = (servers, rows, sides) => planner.buildForceSyncPlan({ itemsByServer: Object.fromEntries(SERVERS.map((side) => [side, servers.filter((item) => item.source === side)])), scannedServers: sides, historyRows: rows, config: CONFIG });
const shapeOfPlan = (plan) => ({
  actions: plan.actions.map((action) => `${action.kind} ${action.target} ${action.mediaKey} ${action.media.title} ${JSON.stringify(action.media.ids)} ${Boolean(action.media.sharedIdOnly)} ${action.identity.token}`).sort(),
  skipped: plan.skipped.map((entry) => `${entry.code} ${entry.title} ${entry.side} ${entry.target || ""} ${JSON.stringify(entry.confusedWith || [])}`).sort(),
});
const shapeOfTitles = (resolution) => [
  ...resolution.titles.map((title) => [...title.servers, ...title.plekt].map((item) => JSON.stringify(item)).sort().join(" + ")),
  ...resolution.unclear.map((entry) => `unclear ${JSON.stringify(entry.item)}`),
].sort();
const nameOf = (media) => titleIdentityKey(media.type === "episode" || media.media_type === "episode" ? showNameOf(media.title) : media.title);
const placeOf = (media) => `${media.type || media.media_type}:${media.season}:${media.episode}`;

test(`random libraries keep the safety rules (${ROUNDS} rounds, fixed seed)`, () => {
  const seen = { actions: 0, unplayed: 0, unclear: 0, blocked: 0 };
  for (let round = 1; round <= ROUNDS; round += 1) {
    const { random, sides, servers, rows } = makeLibrary(round * 7919);
    const note = `round ${round}`;
    const mixed = { servers: random.shuffle(servers), rows: random.shuffle(rows) };

    for (const policy of ["sync", "import", "silo"]) {
      const resolution = resolveTitles({ servers, plekt: rows }, { policy });
      assert.deepEqual(shapeOfTitles(resolveTitles({ servers: mixed.servers, plekt: mixed.rows }, { policy })), shapeOfTitles(resolution), `${note} ${policy}: order changes the titles`);
      for (const title of resolution.titles) {
        const members = [...title.servers, ...title.plekt];
        for (const [at, left] of members.entries()) {
          for (const right of members.slice(at + 1)) assert.notEqual(compareIds(idsOf(left), idsOf(right)), "different", `${note} ${policy}: ${JSON.stringify([left, right])}`);
        }
      }
      seen.unclear += resolution.unclear.length;
    }

    const plan = planFor(servers, rows, sides);
    assert.deepEqual(shapeOfPlan(planFor(mixed.servers, mixed.rows, sides)), shapeOfPlan(plan), `${note}: order changes the plan`);
    seen.blocked += plan.skipped.filter((entry) => entry.code === "unwatch_blocked").length;

    const resolution = resolveWithPlekt({ servers, plekt: rows });
    for (const action of plan.actions) {
      seen.actions += 1;
      const { media } = action;
      // Plekt rows that are this very title, judged from the rows alone.
      const proof = rows.filter((row) => placeOf(row) === placeOf(media) && row.media_key === action.mediaKey && compareIds(idsOf(row), idsOf(media)) !== "different");
      if (action.kind === "mark_played") {
        assert.ok(proof.some((row) => row.sync_action === "watched"), `${note}: marked watched without a watch of ${JSON.stringify(media)}`);
        continue;
      }
      seen.unplayed += 1;
      const row = rows.filter((entry) => entry.media_key === action.mediaKey).sort((a, b) => b.watched_at.localeCompare(a.watched_at))[0];
      const own = resolution.of(row).title;
      assert.ok(own, `${note}: unwatch for an unclear entry`);
      const doubts = resolution.blockers(own).filter((entry) => entry.plekt || entry.side === action.target);
      assert.deepEqual(doubts, [], `${note}: unwatch while an unclear entry could be ${media.title}`);
      // The same rule from the raw data: an entry without ids whose name two titles that differ share.
      const named = [...servers, ...rows].filter((entry) => placeOf(entry) === placeOf(media) && nameOf(entry) === nameOf(media));
      const differing = named.some((a) => named.some((b) => compareIds(idsOf(a), idsOf(b)) === "different"));
      const bare = named.filter((entry) => !Object.keys(idsOf(entry)).length && (entry.media_type || entry.source === action.target));
      assert.ok(!(differing && bare.length && !Object.keys(idsOf(media)).length), `${note}: unwatch by name beside an entry without ids`);
    }
  }
  // The rounds have to reach the cases they are for.
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 20, `${what}: only ${count}`);
});
