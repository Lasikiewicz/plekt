// Settings > Sync > Get watched from servers (public/modules/get-watched.js).
import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { createGetWatchedPanel, getWatchedMarkup } = await import("../public/modules/get-watched.js");
const { isSyncProgressActive, triggerCronSync } = await import("../public/modules/sync.js");

const PLEX_A = { connectionId: "a", provider: "plex", label: "Plex · Den · Anna", reason: "", note: "" };
const PLEX_B = { connectionId: "b", provider: "plex", label: "Plex · Loft · Anna", reason: "", note: "Its role keeps plays in Plekt only." };
const SILO = { connectionId: "s", provider: "silo", label: "Silo", reason: "Select monitored libraries.", note: "" };

const fakeHost = () => ({ innerHTML: "", addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
function fakeDetails() {
  const classes = new Set(["hidden"]);
  return { classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) }, hidden: () => classes.has("hidden") };
}

function setup(t, respond, servers = [PLEX_A, PLEX_B, SILO]) {
  const stored = new Map();
  const previous = { fetch: globalThis.fetch, localStorage: globalThis.localStorage };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem() {} };
  const posted = [];
  globalThis.fetch = async (_url, init = {}) => {
    if (init.method !== "POST") return Response.json({ servers });
    posted.push(JSON.parse(init.body));
    return respond();
  };
  const host = fakeHost();
  const details = fakeDetails();
  const log = { textContent: "" };
  return { stored, posted, host, details, log, panel: createGetWatchedPanel(host, { details, log }) };
}
const run = (result, lines = "Cron Sync queued...\nCron Sync started...\n") => new Response(`${lines}RESULT: ${JSON.stringify(result)}\n`);

test("each server shows its own result, and the output is under Details", async (t) => {
  let during = "";
  const { panel, host, posted, details, log } = setup(t, () => {
    during = host.innerHTML;
    return run({ servers: [{ connectionId: "a", found: 3, resumed: 1, error: "" }, { connectionId: "b", found: 0, resumed: 0, error: "HTTP 503" }] });
  });
  await panel.load();
  assert.equal(host.innerHTML.match(/role="switch"/g).length, 2, "a server that is not read has no switch");
  assert.match(host.innerHTML, /Select monitored libraries\.[\s\S]*Open Media servers/);
  assert.match(host.innerHTML, /Its role keeps plays in Plekt only/);
  assert.equal(details.hidden(), true);

  await panel.check();
  assert.equal(during.match(/data-tone="muted">\s*Checking\.\.\./g).length, 2);
  assert.match(during, /Waiting to start/);
  assert.equal(during.match(/role="switch"[^>]* disabled/g).length, 2, "switches are locked during a run");
  assert.deepEqual(posted, [{ excludedConnectionIds: [] }]);
  assert.match(host.innerHTML, /data-tone="ready">\s*3 found[\s\S]*1 resume position updated/);
  assert.match(host.innerHTML, /data-tone="error">\s*Could not finish\. HTTP 503/);
  assert.match(host.innerHTML, />Check again</);
  assert.equal(details.hidden(), false);
  assert.match(log.textContent, /Cron Sync started/);
});

test("a server switched off is excluded and remembered apart from Send watched; all off disables the check", async (t) => {
  const { panel, host, posted, stored } = setup(t, () => run({ servers: [{ connectionId: "b", found: 0, resumed: 0, error: "" }] }));
  await panel.load();
  panel.toggle("a");
  assert.deepEqual([...stored], [["plekt.getWatched.off", '["a"]']]);
  await panel.check();
  assert.deepEqual(posted, [{ excludedConnectionIds: ["a"] }]);
  assert.match(host.innerHTML, /Off/);
  assert.match(host.innerHTML, /Up to date/);
  panel.toggle("b");
  assert.match(host.innerHTML, /data-get-watched-check disabled/);
  await panel.check();
  assert.equal(posted.length, 1);
  const reopened = createGetWatchedPanel(fakeHost());
  await reopened.load();
  assert.deepEqual(reopened.view.servers.map((server) => server.off), [true, true, false]);
});

test("a failed or skipped run says why and leaves no row checking", async (t) => {
  const answers = [
    [() => Response.json({ error: "No background worker is available." }, { status: 503 }), /data-tone="error">No background worker is available\./],
    [() => run({ skipped: true, reason: "sync-operation-active" }), /data-tone="error">Another sync is running/],
    [() => new Response("Cron Sync queued...\n"), /data-tone="error">The connection closed before/],
    [() => run({ success: false, error: "database is locked" }), /data-tone="error">database is locked/],
  ];
  let respond;
  const { panel, host } = setup(t, () => respond());
  for (const [answer, expected] of answers) {
    respond = answer;
    await panel.check();
    assert.match(host.innerHTML, expected);
    assert.doesNotMatch(host.innerHTML, /Checking\.\.\.|Up to date/);
    assert.doesNotMatch(host.innerHTML, /data-get-watched-check disabled/);
  }
});

test("names and errors from a server are escaped", () => {
  const html = getWatchedMarkup({ servers: [{ ...PLEX_A, label: "Plex · <img src=x>", status: "done", error: "<b>x</b>" }], error: "", message: "" });
  assert.doesNotMatch(html, /<img src=x>|<b>x<\/b>/);
});

test("the check counts as an active sync only while it runs", async (t) => {
  setup(t, () => { assert.equal(isSyncProgressActive(), true); return run({ servers: [] }); });
  await triggerCronSync();
  assert.equal(isSyncProgressActive(), false);
});
