// The Companion review page itself, over the real server functions: what stays on screen while
// an import runs, when it finishes, and after an answer. The browser is a small stand-in.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import "./domStubs.js";

makeTempDataDir("plekt-companion-page-");
const { browser, DAY, db, episode, film, items, jobOptions, record, reset, statuses } = await import("./companionHistoryHelpers.js");
const { importProgress } = await import("../server/src/utils/companion/progress.js");
const { approveItems, chooseMatch, dismissItems, reviewList } = await import("../server/src/utils/companion/review.js");

const START = Date.UTC(2020, 5, 1, 20);
const unknown = { progress: null };
const elements = new Map();
class Element {
  constructor() { Object.assign(this, { innerHTML: "", textContent: "", hidden: false, disabled: false, checked: false, dataset: {}, listeners: {}, classList: { toggle() {}, add() {}, remove() {} } }); }
  get parentElement() { this.parent ??= new Element(); return this.parent; }
  querySelector(selector) { return element(`${this.id}${selector}`); }
  querySelectorAll() { return []; }
  // What the page puts into place always counts as new here. A browser changes only what differs.
  get content() { return { childNodes: [{ html: this.innerHTML }] }; }
  get childNodes() { return []; }
  replaceChildren(...nodes) { this.innerHTML = nodes.map(({ html }) => html).join(""); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(type, run) { this.listeners[type] = run; }
  focus() {}
  append() {}
  appendChild() {}
  remove() {}
}
function element(id) {
  if (!elements.has(id)) elements.set(id, Object.assign(new Element(), { id }));
  return elements.get(id);
}
Object.assign(document, { body: new Element(), getElementById: element, createElement: () => new Element(), querySelector: () => null, querySelectorAll: () => [] });
const ticks = [];
Object.assign(window, { setInterval: (run) => { ticks.push(run); return ticks.length; }, clearInterval() {} });
globalThis.location = { search: "", origin: "http://localhost" };
globalThis.CSS = { escape: String };

// The page's requests, answered by the server's own functions.
const requests = [];
const metadata = { ...jobOptions, getDetails: async () => ({ id: 11, title: "Heat", release_date: "1995-12-15" }) };
const routes = {
  "/api/companion-review": () => reviewList(),
  "/api/companion-review?progress=1": () => ({ progress: importProgress() }),
  "/api/companion-review/approve": (body) => approveItems(body.items),
  "/api/companion-review/dismiss": (body) => dismissItems(body.ids),
  "/api/companion-review/match": (body) => chooseMatch(body, metadata),
};
globalThis.fetch = async (path, { body } = {}) => {
  requests.push(path);
  try {
    const answer = await routes[path](body && JSON.parse(body));
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(answer)) };
  } catch (error) {
    return { ok: false, status: error.status || 500, json: async () => ({ error: error.message, code: error.code }) };
  }
};
const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

const { state } = await import("../public/modules/state.js?v=2.7.1.3.0");
state.activeView = "companionReview";
const page = await import("../public/modules/companion-review.js");
page.initCompanionReview();

const list = () => element("companionReviewList").innerHTML;
const tabs = () => [...element("companionReviewFilters").innerHTML.matchAll(/data-review-filter="(\w+)"/g)].map(([, key]) => key);
const openTab = () => element("companionReviewFilters").innerHTML.match(/is-selected" type="button" data-review-filter="(\w+)"/)?.[1];
const progressText = () => element("companionReviewProgress").innerHTML;
const click = async (selector, dataset) => {
  element("companion-review-view").listeners.click({ target: { closest: (wanted) => (wanted === selector ? { dataset } : null) } });
  await settled();
};
/** Presses a button of the nth entry's card. */
const idOf = (index) => items()[index].id;
const answer = (action, index) => click("[data-review-action]", { reviewAction: action, reviewId: `item|${idOf(index)}#progress` });
const open = async () => { page.startCompanionReviewPage(); await settled(); };
const press = async (id) => { element(id).listeners.click(); await settled(); };
const confirmDialog = () => press("undefined.confirm-dialog-confirm");
const selectAll = () => element("companion-review-view").listeners.change({ target: { id: "companionReviewAll", checked: true, dataset: {} } });
const pageMessage = () => element("companionReviewMessage").textContent;
const mineIsEmpty = () => !element("companionReviewEmpty").hidden;
/** The step that runs now, as [name, "Now" or "Waiting"]. */
const step = () => progressText().match(/data-state="now"[^>]*><b>([^<]+)<\/b> <span>([^<]+)/)?.slice(1);
/** The page's own timer, which runs every 5 seconds. */
const tick = async () => { ticks.at(-1)(); await settled(); };
const importing = (extra) => browser({ mode: "importing", cutoff: Date.now(), ...extra });

test.after(() => { page.stopCompanionReviewPage(); db.close(); });
beforeEach(async () => { page.stopCompanionReviewPage(); await reset(); });

test("confirming a title keeps the other entries and their tabs on the page", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START, unknown), film("heat", START + DAY, unknown), episode(3, START, unknown)]);
  netflix.finish();
  await record();
  await open();
  assert.deepEqual([tabs(), openTab()], [["films", "tv"], "films"]);
  await answer("approve", 0);
  assert.equal(statuses()[0], "matched", "the answer is saved, and the job has not run yet");
  assert.deepEqual([tabs(), openTab()], [["films", "tv"], "films"], "right after the answer");
  assert.match(list(), /Heat/);
  assert.equal(element("companionReviewTools").hidden, false);
  await tick();
  assert.deepEqual([tabs(), openTab()], [["films", "tv"], "films"], "and at the next turn of the timer");
});

test("while an import runs the page shows its steps and nothing to answer, and the list opens by itself", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START), film("heat", START + DAY, unknown), episode(3, START, unknown)]);
  await open();
  const nothingToAnswer = (when) => {
    assert.deepEqual([tabs(), list(), element("companionReviewTools").hidden, element("companionReviewEmpty").hidden], [[], "", true, true], when);
    assert.match(progressText(), /When it is finished, the list opens here by itself and you can answer/);
  };
  nothingToAnswer("reading");
  assert.deepEqual(step(), ["Reading from your browser", "Now"]);
  assert.match(element("companionReviewStep").textContent, /^Netflix import: Reading from your browser\.$/);
  await record();
  await tick();
  nothingToAnswer("everything received so far is checked");
  assert.match(progressText(), /3 entries received so far: 3 checked, 0 left/);
  assert.match(progressText(), /For you to answer<\/dt><dd><b>2<\/b>/);
  netflix.finish();
  await tick();
  nothingToAnswer("the last check");
  assert.deepEqual(step(), ["Checking entries without progress", "Now"]);
  await selectAll();
  await answer("approve", 1);
  assert.deepEqual(statuses(), ["recorded", "needs_review progress", "needs_review progress"], "a click from an older page does nothing");
  await record();
  await tick();
  assert.deepEqual([tabs(), openTab(), element("companionReviewTools").hidden], [["films", "tv"], "films", false], "no reload is needed");
  assert.equal(pageMessage(), "The Netflix import is finished. You can answer now.");
  assert.equal(element("companionReviewStep").textContent, "");
});

test("the page asks the server for the list only when a step ends, or every fourth time", async () => {
  importing().upload([film("arrival", START), film("heat", START, unknown)]);
  await open();
  requests.length = 0;
  for (let turn = 0; turn < 4; turn += 1) await tick();
  assert.deepEqual(requests, ["/api/companion-review?progress=1", "/api/companion-review?progress=1", "/api/companion-review?progress=1", "/api/companion-review"]);
});

test("after leaving out, a bulk answer or a match the page stays open, and an empty tab gives way to the next", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START, unknown), film("heat", START + DAY, unknown), film("unknown", START, unknown), episode(3, START, unknown), episode(9, START + DAY, unknown), film("arrival", START + 50 * DAY, unknown)]);
  netflix.finish();
  await record();
  await open();
  await answer("leave-out", 0);
  assert.deepEqual([statuses()[0], tabs(), openTab()], ["dismissed", ["films", "tv"], "films"]);
  // The same film again, matched by hand: it goes back to the job and the rest stays.
  chooseMatch({ ids: [idOf(1)], mediaType: "movie", tmdbId: "11", watched: true }, metadata);
  await settled();
  for (let turn = 0; turn < 4; turn += 1) await tick();
  assert.deepEqual([statuses()[1], tabs(), openTab(), step()], ["matched", ["films", "tv"], "films", undefined]);
  assert.equal(element("companionReviewMatching").textContent, "Plekt is working on 1 entry. You can go on here.");
  await record();
  selectAll();
  await press("companionReviewApprove");
  assert.deepEqual([tabs(), openTab()], [["tv"], "tv"], "the last film was answered");
  assert.equal(pageMessage(), "2 items approved for saving.");
  selectAll();
  await press("companionReviewDismiss");
  assert.deepEqual(tabs(), ["tv"], "a bulk Leave out asks first");
  await confirmDialog();
  assert.deepEqual([tabs(), mineIsEmpty(), statuses().slice(3, 5)], [[], true, ["dismissed", "dismissed"]]);
});

test("an answer from a page that did not know about a new import is refused and says why", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START, unknown), film("heat", START, unknown)]);
  netflix.finish();
  await record();
  await open();
  netflix.restart();
  await answer("approve", 0);
  assert.equal(pageMessage(), "The Netflix import is still running, so nothing was changed. You can answer when it is finished.");
  assert.deepEqual([statuses()[0], tabs(), step()], ["needs_review progress", [], ["Reading from your browser", "Now"]]);
});

test("one service can be answered while the other is locked", async () => {
  const netflix = importing();
  netflix.upload([film("arrival", START, unknown), film("heat", START, unknown)]);
  netflix.finish();
  await record();
  importing({ service: "primevideo" }).upload(film("heat", START, unknown));
  await open();
  assert.deepEqual([tabs(), step()], [["films"], undefined], "the page opens on the service that can be answered");
  await answer("approve", 0);
  assert.deepEqual([statuses()[0], tabs()], ["matched", ["films"]]);
  await click("[data-review-service]", { reviewService: "primevideo" });
  assert.deepEqual([tabs(), step()], [[], ["Reading from your browser", "Now"]]);
  await click("[data-review-service]", { reviewService: "netflix" });
  assert.deepEqual([tabs(), step()], [["films"], undefined]);
});
