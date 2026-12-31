import { assetVersion } from "./assetVersion.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

// A small stand-in for the page: elements remember their HTML, and selectors are answered only
// for the parts the season picker reads.
class FakeElement {
  constructor() { this.dataset = {}; this.listeners = {}; this.parts = new Map(); this.isConnected = false; this.disabled = false; this.innerHTML = ""; this.textContent = ""; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  getAttribute() { return null; }
  remove() { this.isConnected = false; overlays.delete(this); }
  querySelector(selector) {
    if (selector === "span") return null;
    if (selector.includes(":not(:disabled)")) return this.checkboxes().find((box) => !box.disabled) || null;
    if (!this.parts.has(selector)) this.parts.set(selector, new FakeElement());
    return this.parts.get(selector);
  }
  querySelectorAll(selector) {
    if (selector.endsWith(":checked")) return this.checkboxes().filter((box) => box.checked);
    return this.checkboxes().filter((box) => !box.disabled);
  }
  checkboxes() {
    const html = this.parts.get(".seerr-season-list")?.innerHTML || "";
    return [...html.matchAll(/<input type="checkbox"[^>]*value="(\d+)"([^>]*)>/g)].map((match) => ({ value: match[1], checked: match[2].includes("checked"), disabled: match[2].includes("disabled") }));
  }
}
const overlays = new Set();
document.createElement = () => new FakeElement();
document.querySelectorAll = (selector) => (/\.(edit-dialog|seerr-request)-overlay/.test(selector) ? [...overlays] : []);
document.body = { appendChild(element) { element.isConnected = true; overlays.add(element); } };
let container = null;
document.getElementById = (id) => (id === "seerrRequestContainer" ? container : null);

const pageEvents = new Map();
document.addEventListener = (name, listener) => pageEvents.set(name, [...(pageEvents.get(name) || []), listener]);
globalThis.requestAnimationFrame ??= () => 0;
globalThis.CustomEvent ??= class { constructor(type) { this.type = type; } };
document.dispatchEvent = (event) => { for (const listener of pageEvents.get(event.type) || []) listener(event); return true; };

const { state } = await import("../public/modules/state.js");
const seerr = await import(`../public/modules/seerr-requests.js?v=${assetVersion}`);
const { bumpMediaRenderToken, currentMediaRenderToken } = await import(`../public/modules/media-detail-context.js?v=${assetVersion}`);
await (await import(`../public/modules/route-modules.js?v=${assetVersion}`)).loadRouteModule("media-detail");
const messages = [];
seerr.initSeerrRequests({ setMessage: (...args) => messages.push(args) });

const season = (seasonNumber, extra = {}) => ({ seasonNumber, total: 10, released: 10, available: 0, available4k: 0, requestState: "", requestState4k: "", ...extra });
const tvStatus = (seasons, extra = {}) => ({ ok: true, checked: true, available: false, available4k: false, unknown: false, unknown4k: false, sources: [], seerrReachable: true, requestState: "", requestState4k: "", seasons, ...extra });
const movieStatus = (extra = {}) => { const { seasons, ...status } = tvStatus([], extra); return status; };
let nextId = 100;
const pill = (mediaType, status, options) => {
  nextId += 1;
  state.seerrMediaStatusCache.set(`${mediaType}:${nextId}`, { ...status, connection: state.seerrConnection });
  return seerr.renderSeerrRequestPill(mediaType, nextId, false, options);
};
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const textOf = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
// Every dialog asks what the account can choose and has left. Here it has no limit and nothing to choose, whatever
// a test answers otherwise. test/seerrMorePlacesUi.test.js is about the rest.
const realFetch = globalThis.fetch;
let handler = realFetch;
const PLAIN_OPTIONS = { ok: true, quota: { known: true, limit: 0, remaining: 0, days: 0 }, specials: false, canChoose: false, servers: [] };
const answer = async (url, options) => (String(url).startsWith("/api/seerr/request-options") ? { json: async () => PLAIN_OPTIONS } : handler(url, options));
Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => answer, set: (next) => { handler = next; } });
test.after(() => { Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: realFetch }); });
test.beforeEach(() => {
  state.seerrConfigured = true;
  state.seerrMode = "own";
  state.seerrConnection = "c1";
  state.seerrActsFor = "";
  state.currentUser = { username: "admin", activeUser: "admin" };
  state.seerrSupports4k = { movie: true, tv: true };
  state.activeShowRenderContext = null;
  container = null;
  messages.length = 0;
  for (const overlay of [...overlays]) overlay.remove();
});

test("a requested or failed title is a label, and only an open one is a button", () => {
  const cases = [
    [{ requestState: "pending", requestState4k: "approved" }, "Awaiting approval 4K approved", 0],
    [{ requestState: "failed", requestState4k: "failed", canRetry4k: true }, "Request failed 4K request failed Retry 4K request", 1],
    [{ requestState: "declined", requestState4k: "completed" }, "Request declined Request again Request 4K", 2],
    [{ requestState: "other", requestState4k: "other", canRetry4k: true }, "Already requested 4K already requested Retry 4K request", 1],
    [{ requestState: "approved", downloading: true, downloading4k: true }, "Downloading 4K downloading", 0],
    [{ blocked: true, requestState: "declined" }, "Blocked on Seerr Request 4K", 1],
    [{ available: true, resolution: "1080p", requestState: "completed" }, "Available in 1080p Request 4K", 1],
    [{ available: true, downloading: true, requestState4k: "pending" }, "Available 4K awaiting approval", 0],
    [{ unknown: true, unknown4k: true }, "Availability not known", 0],
    [{ unknown: true, unknown4k: true, requestState: "approved" }, "Approved on Seerr 4K not known", 0],
    [{ seerrReachable: false, seerrCode: "timed_out" }, "Seerr is not answering", 0],
    [{ seerrReachable: false, seerrCode: "unexpected_answer" }, "Seerr check failed", 0],
    [{ seerrReachable: false, seerrCode: "timed_out", available: true }, "Available Seerr is not answering", 0],
    [{ seerrReachable: false, seerrCode: "timed_out", unknown: true, unknown4k: true }, "Availability not known Seerr is not answering", 0],
  ];
  for (const [status, text, buttons] of cases) {
    const html = pill("movie", movieStatus(status));
    assert.deepEqual([textOf(html), (html.match(/<button/g) || []).length], [text, buttons]);
  }
  state.seerrSupports4k = { movie: false, tv: false };
  assert.equal(textOf(pill("movie", movieStatus())), "Request on Seerr");
  const old = { seerrReachable: false, seerrCode: "timed_out", requestsAt: 1 };
  assert.equal(textOf(pill("movie", movieStatus({ ...old, requestState4k: "pending" }))), "4K awaiting approval (last known) Seerr is not answering", "4K support cannot be asked for either");
  assert.equal(textOf(pill("movie", movieStatus({ requestState4k: "pending" }))), "Request on Seerr");
  assert.match(pill("movie", movieStatus({ seerrUrl: "https://seerr.example/movie/1?a=\"b" })), /href="https:\/\/seerr\.example\/movie\/1\?a=&quot;b" target="_blank" rel="noopener noreferrer">.*<span>Open in Seerr/s);
  assert.match(pill("movie", movieStatus({ requestState: "failed" })), /Ask your Seerr administrator/);
  state.savedConfig = { ...state.savedConfig, seerr: { baseUrl: "http://seerr.internal:5055" } };
  const html = pill("movie", movieStatus());
  assert.match(html, /src="\/icons\/seerr\.svg/);
  assert.doesNotMatch(html, /seerr\.internal/);
});

test("a page drawn before the settings arrive is filled in once they do", async () => {
  const { refreshSeerrCapabilities } = await import("../public/modules/seerr-capabilities.js");
  state.seerrConfigured = false;
  assert.equal(textOf(seerr.renderSeerrRequestPill("movie", 77)), "");
  assert.match(seerr.renderSeerrRequestPill("movie", 77), /id="seerrRequestContainer" style="display: none/);
  const attributes = { "data-media-type": "movie", "data-tmdb-id": "77", "data-local-available": "false", "data-compact-tv-summary": "false" };
  container = { getAttribute: (name) => attributes[name], outerHTML: "" };
  globalThis.fetch = async (url) => ({ json: async () => (String(url).includes("/seerr/status") ? { ok: true, capabilities: { movie4k: true, tv4k: false } } : movieStatus({ requestState: "pending" })) });
  state.seerrConfigured = true;
  let passedOn = 0;
  document.addEventListener("plekt:settings-saved", () => { passedOn += 1; });
  document.dispatchEvent(new CustomEvent("plembfin:config-changed"));
  document.dispatchEvent(new CustomEvent("plekt:seerr-capabilities"));
  assert.equal(passedOn, 1, "the next season offers hear of saved settings, and only of those");
  await refreshSeerrCapabilities();
  await settle();
  assert.equal(textOf(container.outerHTML), "Awaiting approval Request 4K");
  assert.match(fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8"), /applySeerrAccess\(body\.seerr\);/);
});

test("a show says when some, all or none of its seasons are requested", () => {
  state.seerrSupports4k = { movie: false, tv: false };
  const label = (seasons, extra) => textOf(pill("tv", tvStatus(seasons, extra)));
  const approved = { requestState: "approved" };
  for (const [seasons, expected, extra] of [
    [[season(1), season(2)], "Request on Seerr"],
    [[season(1, approved), season(2)], "Request more seasons"],
    [[season(1, approved), season(2, { requestState: "declined" })], "Request more seasons"],
    [[season(1, approved), season(2, { requestState: "failed" })], "Approved on Seerr"],
    [[season(1, { requestState: "failed", canRetry: true }), season(2, { requestState: "other" }), season(3)], "Request failed Retry request Request more seasons"],
    [[season(1, { requestState: "failed" }), season(2)], "Request failed Request more seasons"],
    [[season(1, { available: 10 }), season(2)], "10/20 Available Blocked on Seerr", { blocked: true, availableEpisodes: 10, totalEpisodes: 20 }],
    [[season(1, { held: true }), season(2)], "Seerr is not answering", { seerrReachable: false, seerrCode: "timed_out", requestsAt: 1 }],
    [[season(1, { requestState: "failed", canRetry: true })], "Request failed Retry request"],
    [[season(1, approved), season(2, { ...approved, downloading: true })], "Downloading"],
    [[season(1, approved)], "Downloading", { downloading: true }],
    [[season(1, { held: true })], "Already in Seerr"],
    [[season(1, { requestState: "declined" })], "Request declined Request again"],
    [[season(1), season(2, { requestState: "declined" })], "Request on Seerr"],
    [[season(1)], "Blocked on Seerr", { blocked: true }],
    [[season(1)], "Availability not known", { unknown: true, unknown4k: true }],
    [[season(1, approved), season(2)], "Request more seasons", { unknown: true, unknown4k: true }],
  ]) assert.equal(label(seasons, extra), expected);
});

test("season rows show the request state of their own quality", () => {
  const row = (extra, status) => textOf(seerr.renderSeasonSeerrControls(5, 1, tvStatus([season(1, extra)], status)));
  assert.equal(row({}), "Request season Request 4K");
  assert.equal(row({ requestState: "pending" }), "Awaiting approval Request 4K");
  assert.equal(row({ requestState4k: "failed" }), "Request season 4K request failed");
  assert.equal(row({ available: 10, requestState4k: "approved" }), "4K approved");
  assert.equal(row({ available: 3 }, { unknown: true, unknown4k: true }), "Availability not known");
  assert.equal(row({ released: 0 }, { unknown: true, unknown4k: true }), "Request season Request 4K", "nobody can own a season that has not aired");
  assert.equal(row({ held: true, held4k: true }), "Already in Seerr 4K already in Seerr");
  assert.equal(row({ requestState: "declined", requestState4k: "failed", canRetry4k: true }), "Request declined Request again 4K request failed Retry 4K request");
  assert.equal(row({}, { blocked: true, blocked4k: true }), "", "a blocked title says so once, above");
  assert.equal(row({}, { seerrReachable: false }), "");
});

test("a failed first check is tried again when the page renders again", async (t) => {
  let now = 1_000_000_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let answers = 0;
  let body = null;
  globalThis.fetch = async () => { answers += 1; if (!body) throw new Error("offline"); return { json: async () => body }; };
  await seerr.refreshSeerrStatus("tv", 900);
  await seerr.refreshSeerrStatus("tv", 900);
  assert.equal(answers, 1, "renders in quick succession do not each ask");
  now += 11_000;
  body = tvStatus([season(1)]);
  await seerr.refreshSeerrStatus("tv", 900);
  assert.equal(answers, 2);
  assert.equal(state.seerrMediaStatusCache.get("tv:900").ok, true);
  now += 60_000;
  await seerr.refreshSeerrStatus("tv", 900);
  assert.equal(answers, 2, "a good answer stands");
  now += 180_000;
  body = tvStatus([season(1)], { seerrReachable: false });
  await seerr.refreshSeerrStatus("tv", 900);
  now += 11_000;
  await seerr.refreshSeerrStatus("tv", 900);
  assert.equal(answers, 4, "an answer with a gap is asked for again");
});

test("an older check never overwrites the one made after a request", async () => {
  const waiting = [];
  globalThis.fetch = () => new Promise((resolve) => { waiting.push((status) => resolve({ json: async () => status })); });
  const early = seerr.loadSeerrStatus("movie", 901);
  const late = seerr.loadSeerrStatus("movie", 901, { force: true });
  waiting[1](movieStatus({ requestState: "pending" }));
  await late;
  waiting[0](movieStatus());
  await early;
  assert.equal(state.seerrMediaStatusCache.get("movie:901").requestState, "pending");
});

test("the picker loads the show that was pressed, not the one that is open", async () => {
  state.activeShowRenderContext = { renderToken: currentMediaRenderToken(), show: { title: "Show A", tmdb_id: "1" }, tmdbData: { id: 1, seasons: [{ season_number: 1, name: "Season 1" }] } };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  state.tmdbDetailsCache.set("tv|2|show b||", held);
  state.seerrMediaStatusCache.set("tv:2", { ...tvStatus([season(1, { available: 10 }), season(2, { requestState: "approved" }), season(3), season(4, { released: 0 })]), _cachedAt: Date.now() });
  const button = new FakeElement();
  button.dataset = { discoverSeerrRequest: "1", discoverMediaType: "tv", discoverTmdbId: "2", discoverTitle: "Show B" };
  const opening = seerr.requestFromSeerrButton(button);
  const [overlay] = overlays;
  assert.match(overlay.innerHTML, /seasons of Show B/);
  assert.match(overlay.innerHTML, /Loading seasons/);
  release({ id: 2, seasons: [4, 3, 2, 1, 0].map((number) => ({ season_number: number, name: `Season ${number}` })) });
  await opening;
  const rows = textOf(overlay.querySelector(".seerr-season-list").innerHTML);
  assert.equal(rows, "Season 1 All 10 available Season 2 Approved on Seerr Season 3 0/10 available Season 4 Not aired yet");
  assert.deepEqual(overlay.checkboxes().map((box) => [box.value, box.checked, box.disabled]), [["1", false, true], ["2", false, true], ["3", false, false], ["4", true, false]]);

  const posts = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") { posts.push(JSON.parse(options.body)); return { json: async () => ({ ok: true, seasons: [4], refusedSeasons: [] }) }; }
    return { json: async () => tvStatus([]) };
  };
  await overlay.querySelector(".seerr-season-submit").listeners.click();
  assert.deepEqual(posts, [{ mediaType: "tv", mediaId: 2, is4k: false, seasons: [4], account: "admin", connection: "c1" }]);
  assert.equal(overlay.isConnected, false);
  assert.deepEqual(messages, [["Requested season 4 on Seerr.", "success"]]);
  await settle();
});

test("the picker sends nothing while Seerr is down", async () => {
  state.tmdbDetailsCache.set("tv|33|down||", Promise.resolve({ id: 33, seasons: [{ season_number: 1 }] }));
  globalThis.fetch = async () => ({ json: async () => tvStatus([season(1)], { seerrReachable: false, seerrCode: "timed_out", seerrError: "Seerr did not answer in time." }) });
  await seerr.openSeerrSeasonPicker(33, { title: "Down" });
  const [overlay] = overlays;
  assert.deepEqual([".seerr-season-submit", ".seerr-season-select-all"].map((part) => overlay.querySelector(part).disabled), [true, true]);
  assert.equal(overlay.querySelector(".edit-dialog-status").textContent, "Seerr did not answer in time.");
});

test("a second picker replaces one that is still loading", async () => {
  let release;
  state.tmdbDetailsCache.set("tv|31|first||", new Promise((resolve) => { release = resolve; }));
  state.tmdbDetailsCache.set("tv|32|second||", Promise.resolve({ id: 32, seasons: [{ season_number: 1 }] }));
  for (const id of [31, 32]) state.seerrMediaStatusCache.set(`tv:${id}`, { ...tvStatus([season(1)]), _cachedAt: Date.now() });
  const first = seerr.openSeerrSeasonPicker(31, { title: "First" });
  const [firstOverlay] = overlays;
  await seerr.openSeerrSeasonPicker(32, { title: "Second" });
  release({ id: 31, seasons: [{ season_number: 1 }] });
  await first;
  assert.equal(overlays.size, 1);
  assert.doesNotMatch(firstOverlay.querySelector(".seerr-season-list").innerHTML, /checkbox/);
});

test("a created request stays shown when the check after it fails", async () => {
  state.seerrMediaStatusCache.set("tv:60", { ...tvStatus([season(1), season(2)]), _cachedAt: Date.now() });
  let posts = 0;
  let answer;
  globalThis.fetch = async (url, options) => {
    if (options?.method !== "POST") throw new Error("offline");
    posts += 1;
    return new Promise((resolve) => { answer = () => resolve({ json: async () => ({ ok: true, seasons: [1], refusedSeasons: [2] }) }); });
  };
  const first = seerr.sendSeerrRequest({ mediaType: "tv", mediaId: 60, seasons: [1, 2] });
  assert.equal(await seerr.sendSeerrRequest({ mediaType: "tv", mediaId: 60, seasons: [1, 2] }), false, "a second press while the first is on its way");
  answer();
  assert.equal(await first, true);
  await settle();
  const status = state.seerrMediaStatusCache.get("tv:60");
  assert.deepEqual([posts, status.stale, status.seasons.map((entry) => entry.requestState)], [1, true, ["pending", ""]]);
});

test("a show's late answer is not drawn over the page opened after it", async () => {
  const contextFor = (id) => ({ renderToken: currentMediaRenderToken(), show: { title: "Show", tmdb_id: id }, tmdbData: { id }, loading: false });
  const source = fs.readFileSync(new URL("../public/modules/seerr-requests.js", import.meta.url), "utf8");
  assert.match(source, /activeShowRenderContext\?\.renderToken === currentMediaRenderToken\(\)/);
  // The picker reads the open show the same way, so it shows whether the page still counts as open.
  state.activeShowRenderContext = contextFor(61);
  state.seerrMediaStatusCache.set("tv:61", { ...tvStatus([season(1)]), _cachedAt: Date.now() });
  await seerr.openSeerrSeasonPicker(61);
  assert.match([...overlays][0].innerHTML, /seasons of Show/);
  bumpMediaRenderToken();
  state.tmdbDetailsCache.set("tv|61|other||", Promise.resolve({ id: 61, seasons: [{ season_number: 1 }] }));
  await seerr.openSeerrSeasonPicker(61, { title: "Other" });
  assert.match([...overlays][0].innerHTML, /seasons of Other/);
});

test("4K support is asked for when no page load did, and a failure is tried again later", async (t) => {
  const { ensureSeerrCapabilities, refreshSeerrCapabilities } = await import("../public/modules/seerr-capabilities.js");
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; state.seerrCapabilitiesKnown = false; });
  let asked = 0;
  let reply = { ok: false };
  globalThis.fetch = async () => { asked += 1; return { json: async () => reply }; };
  await refreshSeerrCapabilities();
  ensureSeerrCapabilities();
  assert.equal(asked, 1);
  Date.now = () => realNow() + 31_000;
  reply = { ok: true, capabilities: { movie4k: true, tv4k: true } };
  ensureSeerrCapabilities();
  await settle();
  ensureSeerrCapabilities();
  assert.deepEqual([asked, state.seerrCapabilitiesKnown, state.seerrSupports4k], [2, true, { movie: true, tv: true }]);
});

test("the result message says what Seerr took and what it refused", async () => {
  const replies = [
    [{ ok: true, seasons: [1, 3], refusedSeasons: [2] }, true, "Requested seasons 1 and 3 on Seerr. Seerr did not take season 2, because it already has or is getting it."],
    [{ ok: true, state: "failed", seasons: [1], refusedSeasons: [] }, true, "Requested season 1 on Seerr. Seerr could not send it on, so it is marked as failed there."],
    [{ ok: false, code: "quota_reached", error: "The request limit for this Seerr account has been reached." }, false, "The request limit for this Seerr account has been reached."],
  ];
  for (const [reply, expected, text] of replies) {
    globalThis.fetch = async (url, options) => ({ json: async () => (options?.method === "POST" ? reply : tvStatus([])) });
    const button = new FakeElement();
    button.textContent = "Request season";
    assert.equal(await seerr.sendSeerrRequest({ mediaType: "tv", mediaId: 50, seasons: [1, 2, 3], button }), expected);
    assert.equal(messages.pop()[0], text);
    assert.deepEqual([button.disabled, button.textContent], expected ? [true, "Requested"] : [false, "Request season"]);
    await settle();
  }
});

test("the Discover menu offers a request only with Seerr and a TMDB ID", () => {
  const source = fs.readFileSync(new URL("../public/modules/poster-menu.js", import.meta.url), "utf8");
  assert.match(source, /if \(state\.seerrConfigured && discoverItem\.discoverTmdbId\) \{\s+dropdown\.appendChild\(menuItem\("", `Request on Seerr\$\{[^\n]+`, \{\s+discoverSeerrRequest: "1",\s+\.\.\.discoverItem,/);
});

test("nothing is offered before the first answer, and a first check that fails says so", async () => {
  assert.equal(textOf(seerr.renderSeerrRequestPill("movie", 950)), "");
  const attributes = { "data-media-type": "movie", "data-tmdb-id": "950", "data-local-available": "false", "data-compact-tv-summary": "false" };
  container = { getAttribute: (name) => attributes[name], outerHTML: "" };
  globalThis.fetch = async () => { throw new Error("offline"); };
  await seerr.loadSeerrStatus("movie", 950);
  assert.equal(textOf(container.outerHTML), "Seerr check failed");
});

test("with Seerr down, the last known request is shown as old next to fresh availability", async () => {
  const answers = [
    tvStatus([season(1, { requestState: "approved", downloading: true }), season(2), season(3, { requestState: "pending" })], { requestState: "approved", seerrUrl: "https://seerr.example/tv/951" }),
    tvStatus([season(1, { available: 10 }), season(2), season(3)], { seerrReachable: false, seerrCode: "timed_out", seerrError: "Seerr did not answer in time." }),
  ];
  answers.push(answers[1], tvStatus([season(1, { available: 10 }), season(2), season(3)]));
  globalThis.fetch = async (url) => ({ json: async () => (String(url).includes("media-status") ? answers.shift() : { ok: false }) });
  await seerr.loadSeerrStatus("tv", 951);
  const { requestsAt } = state.seerrMediaStatusCache.get("tv:951");
  const row = (number) => textOf(seerr.renderSeasonSeerrControls(951, number, state.seerrMediaStatusCache.get("tv:951")));
  for (let round = 0; round < 2; round += 1) {
    await seerr.loadSeerrStatus("tv", 951, { force: true });
    assert.equal(state.seerrMediaStatusCache.get("tv:951").requestsAt, requestsAt, "it keeps the time Seerr last answered");
    assert.deepEqual([row(1), row(2), row(3)], ["", "", "Awaiting approval (last known)"]);
    const html = seerr.renderSeerrRequestPill("tv", 951);
    assert.equal(textOf(html), "Some seasons requested (last known) Seerr is not answering");
    assert.doesNotMatch(html, /<button|Open in Seerr/);
  }
  await seerr.loadSeerrStatus("tv", 951, { force: true });
  assert.deepEqual([row(3), state.seerrMediaStatusCache.get("tv:951").seerrReachable], ["Request season Request 4K", true], "a new answer replaces the old state");
});

test("a retry goes out once, and the season it covers reads as approved", async () => {
  state.seerrMediaStatusCache.set("tv:952", { ...tvStatus([season(1, { requestState: "failed", canRetry: true }), season(2, { requestState: "failed", canRetry: true })]), _cachedAt: Date.now() });
  const posts = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method !== "POST") throw new Error("offline");
    posts.push([url, JSON.parse(options.body)]);
    return { json: async () => ({ ok: true, retried: 1 }) };
  };
  const button = new FakeElement();
  button.dataset = { seerrMediaType: "tv", seerrMediaId: "952", seerrSeason: "2", seerrRetry: "true" };
  await Promise.all([seerr.requestFromSeerrButton(button), seerr.requestFromSeerrButton(button)]);
  assert.deepEqual(posts, [["/api/seerr/retry", { mediaType: "tv", mediaId: 952, is4k: false, season: 2, account: "admin", connection: "c1" }]]);
  assert.deepEqual(state.seerrMediaStatusCache.get("tv:952").seasons.map((entry) => entry.requestState), ["failed", "approved"]);
  assert.deepEqual(messages, [["Seerr is sending the request on again.", "success"]]);
  await settle();
});

// ── Whose Seerr a page uses ────────────────────────────────────────────────

const { applySeerrAccess } = await import("../public/modules/seerr-capabilities.js");
const accessFor = (connection, extra = {}) => ({ mode: "shared", connection, account: "admin", actsFor: "", ...extra });

test("a user without a match sees what is available and whom to ask, and nothing to press", () => {
  applySeerrAccess(accessFor("u1", { mode: "unmatched" }));
  assert.equal(state.seerrConfigured, false);
  const status = tvStatus([season(1)], { seerrReachable: undefined });
  const html = pill("tv", status);
  assert.match(textOf(html), /ask your administrator to match you to a Seerr account/);
  assert.doesNotMatch(html, /<button/);
  assert.doesNotMatch(seerr.renderSeasonSeerrControls(5, 1, status), /<button/);
  assert.match(textOf(pill("movie", movieStatus({ available: true, seerrReachable: undefined }))), /^Available/);
  applySeerrAccess(accessFor("u2", { mode: "unmatched", actsFor: "alice" }));
  assert.match(textOf(pill("movie", movieStatus())), /To request as alice, match them/);
  applySeerrAccess(accessFor("n1", { mode: "none" }));
  assert.equal(textOf(pill("movie", movieStatus())), "", "without any Seerr there is nothing to say");
});

test("a request button names the account when an administrator has it open", async () => {
  applySeerrAccess(accessFor("a1", { actsFor: "alice" }));
  state.seerrSupports4k = { movie: true, tv: true };
  assert.equal(textOf(pill("movie", movieStatus())), "Request on Seerr as alice Request 4K as alice");
  assert.match(textOf(seerr.renderSeasonSeerrControls(5, 1, tvStatus([season(1)]))), /Request season as alice/);
});

test("an account or match that changed never shows what was read before", async () => {
  applySeerrAccess(accessFor("m1"));
  globalThis.fetch = async () => ({ json: async () => ({ ...movieStatus({ requestState: "approved" }), seerr: accessFor("m1") }) });
  await seerr.loadSeerrStatus("movie", 7001);
  assert.equal(state.seerrMediaStatusCache.get("movie:7001").requestState, "approved");

  // The match changes while a check made before the change is still on its way.
  let answer;
  globalThis.fetch = () => new Promise((resolve) => { answer = (seen) => resolve({ json: async () => seen }); });
  const late = seerr.loadSeerrStatus("movie", 7002);
  applySeerrAccess(accessFor("m2"));
  assert.equal(state.seerrMediaStatusCache.has("movie:7001"), false);
  answer({ ...movieStatus({ requestState: "approved" }), seerr: accessFor("m1") });
  assert.equal(await late, null);
  assert.equal(state.seerrMediaStatusCache.has("movie:7002"), false);
  assert.equal(state.seerrConnection, "m2");

  // A page learns of a new match from the next answer, and takes nothing about another account.
  globalThis.fetch = async () => ({ json: async () => ({ ...movieStatus({ requestState: "pending" }), seerr: accessFor("m3") }) });
  await seerr.loadSeerrStatus("movie", 7003);
  assert.deepEqual([state.seerrConnection, state.seerrMediaStatusCache.get("movie:7003").requestState], ["m3", "pending"]);
  globalThis.fetch = async () => ({ json: async () => ({ ...movieStatus({ requestState: "approved" }), seerr: accessFor("b1", { account: "bob" }) }) });
  assert.equal(await seerr.loadSeerrStatus("movie", 7004), null);
  assert.deepEqual([state.seerrConnection, state.seerrMediaStatusCache.has("movie:7004")], ["m3", false]);
});

test("the page knows whose account is open after a claim and after a changed login", async () => {
  const auth = await import(`../public/modules/auth.js?v=${assetVersion}`);
  globalThis.fetch = async (url) => new Response(JSON.stringify(url === "/api/auth/status" ? { authenticated: true, role: "admin", activeUser: "admin" } : { ok: true, username: "newname" }), { status: 200 });
  assert.equal((await auth.claimAdminAccount("newname", "a-long-password", "a-long-password")).user.activeUser, "admin");
  assert.equal((await auth.updateAdminCredentials({ username: "newname", currentPassword: "x", newPassword: "" })).user.activeUser, "admin");
});

test("a late answer about an earlier connection is dropped", async () => {
  const { refreshSeerrCapabilities } = await import(`../public/modules/seerr-capabilities.js?v=${assetVersion}`);
  let answer;
  globalThis.fetch = () => new Promise((resolve) => { answer = resolve; });
  const asked = refreshSeerrCapabilities();
  state.seerrConnection = "c2";
  answer(new Response(JSON.stringify({ ok: true, capabilities: { movie4k: true }, seerr: { mode: "own", account: "admin", connection: "c1" } }), { status: 200 }));
  await asked;
  assert.equal(state.seerrConnection, "c2");
});

test("a good test of the connection takes away the proxy warning", async () => {
  const { rememberResult } = await import(`../public/modules/connection-check.js?v=${assetVersion}`);
  state.savedConfig = { seerr: { configured: true, proxyProblem: { stopped: true } } };
  rememberResult("seerr", { ok: false, code: "refused" });
  assert.ok(state.savedConfig.seerr.proxyProblem);
  rememberResult("seerr", { ok: true });
  assert.equal(state.savedConfig.seerr.proxyProblem, null);
});
