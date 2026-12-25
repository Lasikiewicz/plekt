import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { initialSyncPageMarkup, initialSyncHoldsSync, holdReasonCopy, transferLineMarkup } = await import("../public/modules/initial-sync.js");
const { handleLeftOutClick, heldTitlesMarkup, refreshHeldTitleLists } = await import("../public/modules/initial-sync-left-out.js");
const { sendHistoryServerText } = await import("../public/modules/user-setup-logic.js");

const emby = (patch = {}) => ({ key: "server:a", connectionId: "a", provider: "emby", kind: "server", label: "Emby · Home", status: "partial", confirmed: 3, already: 10, held: 2, leftOutTitles: 0, leaveOut: { offered: true, reason: "" }, ...patch });
const page = (destinations, patch = {}) => initialSyncPageMarkup({ status: "partial", destinations, holds: [], items: [], ...patch }, "");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a server that finished with held titles offers to leave them out", () => {
  const html = page([emby()]);
  assert.match(html, /Leave these out and resume sync/);
  assert.match(html, /data-initial-sync-left-out="on" data-destination="server:a"/);
  assert.match(html, /Retry held/);
  assert.match(html, /Show all 2 titles/);
  assert.doesNotMatch(html, /Hold sync again/);
  const listed = ["Heat", "Ronin"].map((title) => ({ title, type: "movie", reason: "no_watched_date", destinationKey: "server:a" }));
  assert.doesNotMatch(page([emby()], { items: listed }), /Show all/, "not offered when the titles above are already all of them");
  assert.doesNotMatch(page([emby({ leaveOut: { offered: false, reason: "" } })]), /Leave these out/);
  assert.match(page([emby({ leaveOut: { offered: false, reason: "Recheck this server first." } })]), /Recheck this server first\./);
  assert.doesNotMatch(page([emby({ status: "running" })]), /Leave these out/);
});

test("an answered server still shows its left-out titles, Retry held and Hold sync again", () => {
  const html = page([emby({ status: "completed", held: 0, leftOutTitles: 2, leaveOut: undefined }), emby({ key: "server:b", status: "completed", held: 0 }), emby({ key: "server:c", status: "completed", held: 0 })], { status: "completed" });
  assert.match(html, /3 added · 10 already there\. 2 left out\./);
  assert.match(html, /Hold sync again/);
  assert.match(html, /Retry held/);
  assert.doesNotMatch(html, /Leave these out and resume sync/);
  assert.match(page([emby({ status: "completed", held: 0, leftOutTitles: 1, retryError: "No space <left>" })]), /The last retry stopped before it sent anything: No space &lt;left&gt;/);
  assert.match(transferLineMarkup(emby({ status: "completed", held: 0, leftOutTitles: 2 }), [], { links: false }), /2 left out/);
});

test("the sidebar follows the server's own answer about the hold", () => {
  assert.equal(initialSyncHoldsSync({ status: "partial", holdsSync: false }), false);
  assert.equal(initialSyncHoldsSync({ status: "partial", holdsSync: true }), true);
  assert.equal(initialSyncHoldsSync({ status: "partial" }), true, "a summary without it keeps the old rule");
});

test("a choice on the page updates the sidebar at once, for leaving titles out and for Come back later", async (t) => {
  const { applyInitialSyncSummary, setInitialSyncDeferred } = await import("../public/modules/initial-sync.js");
  const realFetch = globalThis.fetch;
  const realDispatch = document.dispatchEvent;
  const realQuery = document.querySelector;
  document.querySelector = () => null;
  t.after(() => { globalThis.fetch = realFetch; document.dispatchEvent = realDispatch; document.querySelector = realQuery; });
  const events = [];
  document.dispatchEvent = (event) => { events.push([event.type, event.detail.summary.holdsSync]); return true; };
  applyInitialSyncSummary({ status: "completed", holdsSync: false, destinations: [] });
  globalThis.fetch = async () => Response.json({ ok: true, status: "partial", holdsSync: true, destinations: [] });
  await setInitialSyncDeferred(false);
  assert.deepEqual(events, [["plekt:initial-sync-updated", false], ["plekt:initial-sync-updated", true]]);
});

test("held writes say why in plain words", () => {
  assert.equal(holdReasonCopy("write_not_confirmed"), "not confirmed by the server");
  assert.equal(holdReasonCopy("check_failed"), "could not be checked on the server");
  assert.equal(holdReasonCopy("newer_state_kept"), "the server has a newer change of its own");
});

test("a later transfer says how many titles were not sent because they were left out", () => {
  assert.match(sendHistoryServerText({ status: "ready", missing: 1, already: 2, leftOut: 3 }), /3 not sent because you left them out on the Initial sync page/);
  assert.doesNotMatch(sendHistoryServerText({ status: "ready", missing: 1, already: 2 }), /Initial sync page/);
});

test("the full list opens, pages, refreshes after a change, and the button posts the choice", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const titles = Array.from({ length: 60 }, (_, n) => ({ label: `Film ${n}`, reason: "The server did not confirm it as watched.", leftOut: false }));
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push([String(url), options.body ? JSON.parse(options.body) : null]);
    if (options.method === "POST") return Response.json({ ok: true, holdsSync: false, destinations: [] });
    const query = new URL(url, "http://x").searchParams;
    const offset = Number(query.get("offset"));
    return Response.json({ total: titles.length, offset, items: titles.slice(offset, offset + Number(query.get("limit"))) });
  };
  const destination = emby({ held: 60 });
  const seen = { applied: null, notes: [] };
  const context = { destinationFor: () => destination, repaint() {}, apply: (body) => { seen.applied = body; }, notify: (...note) => seen.notes.push(note) };
  const click = async (dataset) => {
    const control = { dataset: { destination: "server:a", ...dataset } };
    const handled = handleLeftOutClick({ closest: () => control }, context);
    await tick(); await tick();
    return handled;
  };
  const html = () => heldTitlesMarkup(destination, "server:a");
  assert.equal(await click({ initialSyncHeldList: "" }), true);
  assert.equal(html().match(/<li>/g).length, 50);
  assert.match(html(), /Show more \(50 of 60\)/);
  assert.match(html(), /The server did not confirm it as watched\./);
  await click({ initialSyncHeldMore: "" });
  assert.equal(html().match(/<li>/g).length, 60);
  assert.doesNotMatch(html(), /Show more/);
  const before = requests.length;
  refreshHeldTitleLists([destination], () => "server:a", () => {});
  assert.equal(requests.length, before, "nothing changed, nothing read");
  destination.held = 0; destination.leftOutTitles = 60;
  for (const title of titles) title.leftOut = true;
  refreshHeldTitleLists([destination], () => "server:a", () => {});
  await tick(); await tick();
  assert.equal(html().match(/Left out\. /g).length, 60, "still 60 on screen, now marked left out");
  await click({ initialSyncLeftOut: "on" });
  assert.deepEqual(requests.at(-1), ["/api/setup/initial-sync/left-out", { destination: "server:a", leftOut: true }]);
  assert.equal(seen.applied.ok, true);
  assert.match(seen.notes[0][0], /Scheduled sync has resumed/);
  assert.equal(handleLeftOutClick({ closest: () => null }, context), false);
});
