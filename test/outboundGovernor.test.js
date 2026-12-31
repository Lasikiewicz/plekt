import test from "node:test";
import assert from "node:assert/strict";
import {
  acquireOutboundSlot, configureOutboundGovernor, moveOutboundServer, noteOutboundResponse, outboundGovernorTelemetry,
  pacingChoice, removeOutboundServers, resetOutboundGovernor, setOutboundServers,
} from "../server/src/utils/outboundGovernor.js";

test("outbound governor records host-only throttling telemetry", async () => {
  resetOutboundGovernor();
  configureOutboundGovernor("fast");
  const release = await acquireOutboundSlot("media.example.test", { lane: "sync" });
  release();
  noteOutboundResponse("media.example.test", 429, "2");
  const destination = outboundGovernorTelemetry().destinations[0];
  assert.equal(destination.host, "media.example.test");
  assert.equal(destination.throttled, 1);
  assert.equal(destination.cooldowns, 1);
  resetOutboundGovernor();
});

test("interactive lane can admit a request while sync slots are occupied", async () => {
  resetOutboundGovernor();
  configureOutboundGovernor("standard");
  const syncReleases = await Promise.all(
    Array.from({ length: 4 }, () => acquireOutboundSlot("media.example.test", { lane: "sync" })),
  );

  const interactiveRelease = await acquireOutboundSlot("media.example.test", { lane: "interactive" });
  interactiveRelease();
  syncReleases.forEach((release) => release());
  resetOutboundGovernor();
});

test("queued interactive requests overtake queued sync work", async () => {
  resetOutboundGovernor();
  configureOutboundGovernor("fast");

  const heldReleases = await Promise.all(
    Array.from({ length: 10 }, () => acquireOutboundSlot("media.example.test", { lane: "interactive" })),
  );
  const syncRequest = acquireOutboundSlot("media.example.test", { lane: "sync" })
    .then((release) => ({ lane: "sync", release }));
  const interactiveRequest = acquireOutboundSlot("media.example.test", { lane: "interactive" })
    .then((release) => ({ lane: "interactive", release }));

  heldReleases[0]();
  const first = await Promise.race([syncRequest, interactiveRequest]);
  assert.equal(first.lane, "interactive");
  first.release();
  heldReleases.slice(1).forEach((release) => release());
  (await syncRequest).release();
  resetOutboundGovernor();
});

test("setting the system clock back does not hold calls to a server", async (t) => {
  resetOutboundGovernor();
  const now = Date.now;
  t.after(() => { Date.now = now; resetOutboundGovernor(); });
  (await acquireOutboundSlot("media.example.test", { lane: "sync" }))();
  noteOutboundResponse("media.example.test", 429, "0.05");
  Date.now = () => now() - 3_600_000;
  const started = performance.now();
  const outcome = await Promise.race([
    acquireOutboundSlot("media.example.test", { lane: "sync" }).then((release) => { release(); return "admitted"; }),
    new Promise((resolve) => setTimeout(() => resolve("held"), 5_000).unref()),
  ]);
  assert.equal(outcome, "admitted");
  assert.ok(performance.now() - started >= 25, "the normal spacing still applies");
});

const HOME = "http://media.example.test:32400";
const SECOND = "http://media.example.test:8096";
const states = () => Object.fromEntries(outboundGovernorTelemetry().destinations.map(({ host, ...rest }) => [host, rest]));
// Starts `count` requests on a clock that stands still, and says how many were let through.
async function admitted(target, count) {
  const releases = [];
  for (let index = 0; index < count; index += 1) void acquireOutboundSlot(target).then((release) => releases.push(release));
  await new Promise((resolve) => setImmediate(resolve));
  return releases;
}

test("two servers on one machine keep their own pacing", async (t) => {
  t.after(() => resetOutboundGovernor());
  resetOutboundGovernor({ clock: () => 0 });
  setOutboundServers("admin", [{ url: `${HOME}/base/path`, choice: "fast" }, { url: SECOND, choice: "" }], { owner: true });
  assert.equal((await admitted(`${HOME}/library?X-Plex-Token=secret`, 9)).length, 8);
  assert.equal((await admitted(SECOND, 9)).length, 1, "standard spacing lets one request start");
  assert.equal((await admitted("http://media.example.test:7878/api", 2)).length, 1, "another app there follows the app-wide profile");
  assert.deepEqual(Object.keys(states()).sort(), ["media.example.test", "media.example.test:32400", "media.example.test:8096"]);
  assert.equal(states()["media.example.test:32400"].profile, "fast");
  assert.doesNotMatch(JSON.stringify(outboundGovernorTelemetry()), /secret|library|path/);
});

test("a server is recognised with a default port, another case and IPv6", async (t) => {
  t.after(() => resetOutboundGovernor());
  resetOutboundGovernor({ clock: () => 0 });
  setOutboundServers("admin", [
    { url: "HTTPS://Plex.Example.Test", choice: "fast" }, { url: "http://[FD00:0::1]:8096", choice: "gentle" }, { url: "not a url", choice: "fast" },
  ], { owner: true });
  (await admitted("https://plex.example.test:443/x", 1))[0]();
  (await admitted("http://[fd00::1]:8096/x", 1))[0]();
  assert.equal(states()["plex.example.test:443"].profile, "fast");
  assert.equal(states()["[fd00::1]:8096"].profile, "gentle");
});

test("changed, added and removed servers keep running requests, waiting ones and the 429 pause", async (t) => {
  t.after(() => resetOutboundGovernor());
  let now = 0;
  resetOutboundGovernor({ clock: () => now });
  // Not set up yet: counted under the hostname.
  const releases = await admitted(HOME, 3);
  assert.equal(releases.length, 1);
  noteOutboundResponse(HOME, 429, "10");
  setOutboundServers("admin", [{ url: HOME, choice: "gentle" }], { owner: true });
  assert.deepEqual(Object.keys(states()), ["media.example.test:32400"]);
  let state = states()["media.example.test:32400"];
  assert.deepEqual([state.active, state.queued, state.throttled, state.requests, state.profile], [1, 2, 1, 1, "gentle"]);
  assert.ok(state.cooldownUntil > Date.now());

  now = 20_000;
  setOutboundServers("admin", [{ url: HOME, choice: "fast" }], { owner: true });
  assert.equal(states()["media.example.test:32400"].active, 3, "faster pacing lets the waiting requests go at once");

  setOutboundServers("admin", [], { owner: true });
  state = states()["media.example.test"];
  assert.deepEqual([state.active, state.profile], [3, "standard"], "no profile is left behind for a removed server");
  releases[0]();
  assert.equal(states()["media.example.test"].active, 2, "an older request gives its slot back where it is counted now");
});

test("the app-wide profile reaches servers that follow it, and an off switch only means not fast", async (t) => {
  t.after(() => resetOutboundGovernor());
  resetOutboundGovernor({ clock: () => 0 });
  setOutboundServers("admin", [{ url: HOME, choice: "" }, { url: SECOND, choice: "not-fast" }], { owner: true });
  for (const [appWide, follows, notFast] of [["gentle", "gentle", "gentle"], ["fast", "fast", "standard"], ["standard", "standard", "standard"]]) {
    configureOutboundGovernor(appWide);
    await admitted(HOME, 1);
    await admitted(SECOND, 1);
    assert.deepEqual([states()["media.example.test:32400"].profile, states()["media.example.test:8096"].profile], [follows, notFast], appWide);
  }
  assert.equal(pacingChoice({ profile: "standard", fastLocal: false }), "not-fast");
  assert.equal(pacingChoice({ profile: "gentle", fastLocal: null }), "gentle");
  assert.equal(pacingChoice({ profile: null, fastLocal: true }), "fast");
  assert.equal(pacingChoice(undefined), "");
});

test("several users of one server: the install owner decides, otherwise the slower choice", async (t) => {
  t.after(() => resetOutboundGovernor());
  resetOutboundGovernor({ clock: () => 0 });
  const profileOf = async (url, key) => { await admitted(url, 1); return states()[key]?.profile; };
  setOutboundServers("bob", [{ url: HOME, choice: "fast" }]);
  assert.equal(await profileOf(HOME, "media.example.test:32400"), "fast");
  setOutboundServers("carol", [{ url: HOME, choice: "gentle" }, { url: SECOND, choice: "fast" }]);
  assert.equal(await profileOf(HOME, "media.example.test:32400"), "gentle");
  setOutboundServers("admin", [{ url: HOME, choice: "fast" }], { owner: true });
  assert.equal(await profileOf(HOME, "media.example.test:32400"), "fast");
  assert.equal(await profileOf(SECOND, "media.example.test:8096"), "fast", "another user's load leaves carol's own server alone");
  removeOutboundServers("carol");
  assert.equal(states()["media.example.test:8096"], undefined);
});

test("a server that moves to another address keeps its pacing", async (t) => {
  t.after(() => resetOutboundGovernor());
  resetOutboundGovernor({ clock: () => 0 });
  setOutboundServers("bob", [{ url: HOME, choice: "fast" }]);
  moveOutboundServer("bob", `${HOME}/`, "https://relay.example.test:8443");
  assert.equal((await admitted("https://relay.example.test:8443/identity", 9)).length, 8);
  moveOutboundServer("bob", "http://unknown.example.test", "http://other.example.test");
  assert.equal((await admitted("http://other.example.test", 9)).length, 1);
});

test("a request is never left without a timer when the clock has fractions", async (t) => {
  let now = 4194290.3567;
  resetOutboundGovernor({ clock: () => now });
  t.after(() => resetOutboundGovernor());
  configureOutboundGovernor("standard");
  (await acquireOutboundSlot("fraction.example.test", { lane: "sync" }))();
  now = 4194320.356699999;
  const lost = new AbortController();
  t.after(() => lost.abort());
  const second = acquireOutboundSlot("fraction.example.test", { lane: "sync", signal: lost.signal })
    .then((release) => { release(); return "sent"; }, () => "aborted");
  // The clock goes on now that the request waits.
  now = 4194321;
  assert.equal(await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 500, "lost"))]), "sent");
});
