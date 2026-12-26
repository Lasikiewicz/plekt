import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-silo-change-poller-");
const { pollSiloChanges } = await import("../server/src/utils/siloChangePoller.js");
const { createSiloRealtimeLaneListener } = await import("../server/src/utils/siloRealtimeListener.js");

const connection = { connectionId: "silo-user", baseUrl: "http://192.168.1.50:8080", apiKey: "fixture", profileId: "profile" };
const row = (id, second, extra = {}) => ({ media_item_id: id, position_seconds: 0, completed: true, updated_at: `2026-12-22T18:00:${String(second).padStart(2, "0")}Z`, ...extra });

function harness(pages) {
  const events = [], reconciles = [];
  const deps = {
    fetchSiloProgressList: async (args) => { assert.equal(args.status, ""); const page = pages.shift(); if (page instanceof Error) throw page; return page; },
    handleSiloUserStateEvent: async (_conn, event) => { events.push(event.content_id); return { ok: true }; },
    reconcileSiloStateForConnection: async () => { reconciles.push(1); return { ok: true }; },
  };
  const state = {}, authErrors = [];
  return { events, reconciles, authErrors, poll: () => pollSiloChanges(connection, {}, null, state, { deps, onAuthError: (error) => authErrors.push(error) }) };
}

test("a Full access Silo key's changes are found by comparing progress rows", async () => {
  const h = harness([
    { items: [row("old", 1)] },
    { items: [row("old", 1)] },
    { items: [row("resumed", 9, { completed: false, position_seconds: 90 }), row("watched", 8), row("old", 1)] },
    { items: [row("resumed", 9, { completed: false, position_seconds: 90 }), row("old", 1)] },
  ]);
  await h.poll();
  assert.equal(h.reconciles.length, 0, "the first look only records where things stand");
  assert.deepEqual(h.events, []);
  await h.poll();
  assert.deepEqual(h.events, []);
  await h.poll();
  assert.deepEqual(h.events.splice(0), ["resumed", "watched"]);
  await h.poll();
  assert.deepEqual(h.events, ["watched"], "a removed row is an unwatch");
});

test("rows moving over the page edge are not mistaken for changes", async () => {
  const h = harness([
    { items: [row("b", 5), row("a", 4)], nextCursor: "more" },
    { items: [row("c", 6), row("b", 5)], nextCursor: "more" },
    { items: [row("b", 5), row("a", 4)], nextCursor: "more" },
  ]);
  await h.poll();
  await h.poll();
  assert.deepEqual(h.events.splice(0), ["c"]);
  await h.poll();
  assert.deepEqual(h.events, ["c"]);
});

test("many changes run one full reconcile and a refused key is reported", async () => {
  const denied = Object.assign(new Error("denied"), { status: 401 });
  const h = harness([{ items: [] }, { items: Array.from({ length: 30 }, (_, i) => row(`e${i}`, i)) }, denied]);
  await h.poll();
  await h.poll();
  assert.equal(h.reconciles.length, 1);
  assert.deepEqual(h.events, []);
  assert.equal((await h.poll()).authError, true);
  assert.equal(h.authErrors.length, 1);
});

test("a refused realtime ticket switches to change checks without reporting a broken key", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
  const invalid = [];
  let polls = 0, tickets = 0;
  const listener = createSiloRealtimeLaneListener({
    lane: "profile", feedDeniedPollMs: 5, logger: () => {},
    getConfig: async () => connection,
    mintTicket: async () => { tickets += 1; throw Object.assign(new Error("scope required"), { status: 403 }); },
    onCredentialInvalid: () => invalid.push(1),
    onFeedDeniedPoll: async () => { polls += 1; return { ok: true }; },
  });
  t.after(() => listener.stop());
  listener.start();
  await flush();
  t.mock.timers.tick(5);
  await flush();
  t.mock.timers.tick(5);
  await flush();
  assert.ok(polls >= 2);
  assert.equal(tickets, 1);
  assert.equal(invalid.length, 0);
  assert.equal(listener.getStatus().feedDenied, true);
  listener.stop();
  const stoppedAt = polls;
  t.mock.timers.tick(30);
  await flush();
  assert.equal(polls, stoppedAt);
});
