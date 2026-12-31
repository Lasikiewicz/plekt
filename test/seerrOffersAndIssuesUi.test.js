import { assetVersion } from "./assetVersion.js";
import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { MiniElement, installMiniDom } from "./miniDom.js";

// The offers for a next season on the show page and the Requests page, and the dialog that reports an issue.
const page = installMiniDom();
globalThis.Element = MiniElement;
globalThis.requestAnimationFrame = () => 0;
window.location.pathname = "/show/tmdb/1396";

const { state } = await import(`../public/modules/state.js?v=${assetVersion}`);
const { loadRouteModule } = await import(`../public/modules/route-modules.js?v=${assetVersion}`);
await loadRouteModule("media-detail");
const seerr = await import(`../public/modules/seerr-requests.js?v=${assetVersion}`);
const offers = await import(`../public/modules/next-season-offers.js?v=${assetVersion}`);
const { renderNextSeasonSetting } = await import(`../public/modules/next-season-setting.js?v=${assetVersion}`);
const { patchShowModalEpisodeFromLive } = await import(`../public/modules/show-live-updates.js?v=${assetVersion}`);
const { renderEpisodeRowHtml } = await import(`../public/modules/show-seasons.js?v=${assetVersion}`);
const { applySeerrAccess } = await import(`../public/modules/seerr-capabilities.js?v=${assetVersion}`);
const messages = [];
seerr.initSeerrRequests({ setMessage: (...args) => messages.push(args) });

const access = (connection, extra = {}) => ({ mode: "shared", connection, account: "alice", actsFor: "", ...extra });
const NO_LIMIT = { known: true, limit: 0, remaining: 0, days: 0 };
const season = (seasonNumber, extra = {}) => ({ seasonNumber, total: 10, released: 10, available: 0, available4k: 0, requestState: "", requestState4k: "", ...extra });
const showStatus = (extra = {}) => ({ ok: true, checked: true, available: false, available4k: false, sources: [], seerrReachable: true, requestState: "", requestState4k: "", seasons: [season(1, { available: 10 }), season(2, { available: 10 }), season(3)], ...extra });
const offer = (mediaId = 1396, extra = {}) => ({ mediaId, title: `Show ${mediaId}`, posterUrl: "", finished: 2, season: 3, ...extra });
const settle = async () => { for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const watched = (count = 20) => Array.from({ length: count }, (_, index) => ({ seasonNumber: 1 + Math.floor(index / 10), episodeNumber: 1 + (index % 10), watched: { id: index } }));

let answers; // by route
let calls;
globalThis.fetch = async (url, options = {}) => {
  const { pathname, searchParams } = new URL(url, "http://plekt.test");
  const call = { route: pathname.split("/").pop(), query: Object.fromEntries(searchParams), body: options.body ? JSON.parse(options.body) : null };
  calls.push(call);
  const body = await answers[call.route]?.(call);
  if (body === undefined) throw new Error("offline");
  // A proxy in front of Plekt answers with a page of its own.
  if (body === "page") return { ok: false, status: 502, json: async () => { throw new SyntaxError("Unexpected token <"); } };
  if (body.httpStatus) return { ok: false, status: body.httpStatus, json: async () => body.json };
  return { ok: true, status: 200, json: async () => body };
};
const asked = (route) => calls.filter((call) => call.route === route);
const plain = (extra = {}) => ({ ok: true, quota: NO_LIMIT, specials: false, canChoose: false, servers: [], ...extra });

let connections = 0;
test.beforeEach(() => {
  offers.stopNextSeasons();
  page.body.innerHTML = "";
  state.currentUser = { username: "alice", activeUser: "alice" };
  state.savedConfig = { requests: { nextSeasons: true } };
  connections += 1;
  applySeerrAccess(access(`c${connections}`));
  state.seerrSupports4k = { movie: false, tv: false };
  state.seerrMediaStatusCache.clear();
  state.activeShowRenderContext = null;
  calls = [];
  messages.length = 0;
  answers = {
    "next-seasons": () => ({ ok: true, offers: [offer()], remaining: 0, quota: NO_LIMIT }),
    "dismiss-season": () => ({ ok: true }),
    "request-options": () => plain(),
    "media-status": () => showStatus(),
    request: ({ body }) => ({ ok: true, requestId: 1, state: "pending", seasons: body.seasons, refusedSeasons: [] }),
    issue: () => ({ ok: true, issueId: 7 }),
  };
});

/** Draws the part of a show page that has the offer, as every render does, and waits until nothing is asked any more. */
async function drawShowPage(t, episodes = watched(), isLoading = false) {
  page.body.innerHTML = `<section class="season-accordions">${offers.nextSeasonSlotHtml(1396, episodes, isLoading)}<button class="season-accordion-trigger">Season 1</button></section>`;
  t.mock.timers.tick(1000);
  await settle();
}
const line = () => page.body.querySelector(".next-season-line");
const button = (label, within = page.body) => within.querySelectorAll("button").find((one) => one.textContent.trim() === label);
const dialog = () => page.body.querySelector(".edit-dialog-overlay");
const mockTimers = (t) => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

// ── The show page ──────────────────────────────────────────────────────────

test("the show page offers the next season, and one press requests exactly that one", async (t) => {
  mockTimers(t);
  await drawShowPage(t);
  assert.deepEqual(asked("next-seasons")[0].query, { account: "alice", connection: state.seerrConnection, mediaId: "1396" });
  assert.equal(line().text, "You finished season 2. Season 3 is not in your library. Request season 3 Dismiss");
  assert.equal(asked("request").length, 0, "nothing is requested by itself");
  state.seerrMediaStatusCache.set("tv:1396", { ...showStatus(), connection: state.seerrConnection, _cachedAt: Date.now() });
  await seerr.requestFromSeerrButton(button("Request season 3"));
  await settle();
  assert.deepEqual(asked("request").map(({ body }) => [body.mediaId, body.seasons, body.is4k]), [[1396, [3], false]]);
  assert.equal(line(), null, "a requested season is not offered any longer");
});

test("an account with a limit gets the season list with only that season ticked", async (t) => {
  mockTimers(t);
  answers["request-options"] = () => plain({ quota: { known: true, limit: 3, remaining: 2, days: 7 } });
  answers["next-seasons"] = () => ({ ok: true, offers: [offer()], remaining: 0, quota: { known: true, limit: 3, remaining: 2, days: 7 } });
  await drawShowPage(t);
  state.activeShowRenderContext = null;
  await seerr.requestFromSeerrButton(button("Request season 3"));
  await settle();
  assert.equal(asked("request").length, 0);
  assert.deepEqual(dialog().querySelectorAll(".seerr-season-checkbox:checked").map((box) => box.value), ["3"]);
});

test("a used up limit takes the request button away and says so, and one that cannot be read does not", async (t) => {
  mockTimers(t);
  answers["next-seasons"] = () => ({ ok: true, offers: [offer()], remaining: 0, quota: { known: true, limit: 3, remaining: 0, days: 7 } });
  await drawShowPage(t);
  assert.equal(line().text, "You finished season 2. Season 3 is not in your library. The request limit is used up, so Seerr takes no new season request for now. Dismiss");
  t.mock.timers.tick(4 * 60 * 1000);
  answers["next-seasons"] = () => ({ ok: true, offers: [offer()], remaining: 0, quota: { known: false } });
  await drawShowPage(t);
  assert.equal(line().text, "You finished season 2. Season 3 is not in your library. Plekt could not read how many requests are left. Request season 3 Dismiss");
});

test("a dismissed season goes away once Plekt has stored it, and stays when it could not", async (t) => {
  mockTimers(t);
  await drawShowPage(t);
  answers["dismiss-season"] = () => undefined;
  button("Dismiss").focus();
  document.dispatchEvent({ type: "click", target: button("Dismiss") });
  await settle();
  assert.ok(line());
  assert.deepEqual(messages, [["Plekt could not save this. Try again in a moment.", "error"]]);

  answers["dismiss-season"] = () => ({ ok: true });
  button("Dismiss").focus();
  document.dispatchEvent({ type: "click", target: button("Dismiss") });
  await settle();
  assert.deepEqual(asked("dismiss-season").at(-1).body, { mediaId: 1396, season: 3, title: "Show 1396", account: "alice", connection: state.seerrConnection });
  assert.equal(line(), null);
  assert.equal(document.activeElement.textContent, "Season 1", "the keyboard stays near");
  assert.deepEqual(messages.at(-1), ["Season 3 of Show 1396 is not offered again.", "success"]);
});

test("with the switch off, without a Seerr or with nothing watched, no page asks for offers", async (t) => {
  mockTimers(t);
  await drawShowPage(t, []);
  state.savedConfig = { requests: { nextSeasons: false } };
  await drawShowPage(t);
  const block = page.body.appendChild(new MiniElement("section"));
  await offers.startNextSeasons(block);
  state.savedConfig = { requests: { nextSeasons: true } };
  applySeerrAccess(access(`none${connections}`, { mode: "unmatched" }));
  await drawShowPage(t);
  await offers.startNextSeasons(block);
  assert.equal(calls.length, 0);
});

test("the page asks once while it is drawn many times, and again when more was watched", async (t) => {
  mockTimers(t);
  await drawShowPage(t, watched(19), true);
  assert.equal(calls.length, 0, "the page is still loading");
  for (let turn = 0; turn < 4; turn += 1) offers.nextSeasonSlotHtml(1396, watched(19), false);
  await drawShowPage(t, watched(19));
  await drawShowPage(t, watched(19));
  assert.equal(calls.length, 1);
  await drawShowPage(t, watched(20));
  assert.equal(calls.length, 2);
});

test("the show page asks again while something is left, and only the newest question counts", async (t) => {
  mockTimers(t);
  const rounds = [{ offers: [], remaining: 1 }, { offers: [offer()], remaining: 0 }];
  answers["next-seasons"] = () => ({ ok: true, quota: NO_LIMIT, ...rounds.shift() });
  await drawShowPage(t);
  assert.ok(line());
  assert.equal(calls.length, 2);

  // The season before was marked unwatched while the page was still waiting.
  const waiting = [];
  answers["next-seasons"] = () => new Promise((resolve) => { waiting.push(resolve); });
  await drawShowPage(t, watched(19));
  await drawShowPage(t, watched(18));
  waiting[1]({ ok: true, offers: [], remaining: 0 });
  await settle();
  waiting[0]({ ok: true, offers: [offer()], remaining: 1 });
  await settle();
  assert.deepEqual([line(), waiting.length], [null, 2]);
});

test("a button that waits for an answer is not drawn over", async (t) => {
  mockTimers(t);
  await drawShowPage(t);
  let answer;
  answers["dismiss-season"] = () => new Promise((resolve) => { answer = resolve; });
  const pressed = button("Dismiss");
  document.dispatchEvent({ type: "click", target: pressed });
  await settle();
  t.mock.timers.tick(4 * 60 * 1000);
  answers["next-seasons"] = () => ({ ok: true, offers: [offer()], remaining: 0, quota: { known: false } });
  offers.nextSeasonSlotHtml(1396, watched(), false);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pressed.isConnected, true);
  answer({ ok: true });
  await settle();
  assert.equal(line(), null);
});

test("an episode watched while the page is open asks for the offer and keeps its report button", async (t) => {
  mockTimers(t);
  const episodes = watched(20).map((episode) => ({ ...episode, key: `${episode.seasonNumber}:${episode.episodeNumber}`, title: "x", showTitle: "Heat", airDate: "2020-01-01" }));
  const last = episodes.at(-1);
  last.watched = null;
  Object.assign(state, { activeView: "dashboard", showModalEpisodes: episodes, activeShowRenderContext: { show: { title: "Heat", tmdb_id: "1396", episodes: [] }, tmdbData: { id: 1396, seasons: [] } } });
  state.seerrMediaStatusCache.set("tv:1396", { ...showStatus({ canReport: true }), connection: state.seerrConnection, _cachedAt: Date.now() });
  page.body.innerHTML = `<article data-immersive-episode-key="2:10"></article>${offers.nextSeasonSlotHtml(1396, episodes, true)}`;
  assert.equal(patchShowModalEpisodeFromLive({ change: { sourceTable: "watch_history", season: 2, episode: 10, showTitle: "Heat" }, row: { id: "r", media_type: "episode", show_title: "Heat", season: 2, episode: 10, sync_action: "watched", watched_at: "2026-12-01T10:00:00.000Z", source: "plex" } }), true);
  t.mock.timers.tick(1000);
  await settle();
  assert.ok(line());
  assert.equal(page.body.querySelector("article").querySelector("[data-seerr-report]")?.getAttribute("data-seerr-media-id"), "1396");
  // Nothing can be wrong yet with an episode that is not out.
  const row = (isOut) => renderEpisodeRowHtml(last, { tvSeerrTmdbId: 1396, tvSeerrStatus: state.seerrMediaStatusCache.get("tv:1396"), isUnreleased: () => !isOut });
  assert.deepEqual([row(true).includes("Report an issue"), row(false).includes("Report an issue")], [true, false]);
});

test("an offer hides while a server is silent and comes back when it answers", async (t) => {
  mockTimers(t);
  await drawShowPage(t);
  answers["media-status"] = () => showStatus({ unknown: true });
  await seerr.loadSeerrStatus("tv", 1396, { force: true });
  assert.equal(line(), null);
  answers["media-status"] = () => showStatus({ seerrReachable: false, seerrError: "Seerr is not answering." });
  await seerr.loadSeerrStatus("tv", 1396, { force: true });
  assert.equal(line(), null);
  answers["media-status"] = () => showStatus();
  await seerr.loadSeerrStatus("tv", 1396, { force: true });
  assert.ok(line());
});

test("a saved media server ends what the page keeps, and what is on the screen stays until it is drawn again", async (t) => {
  mockTimers(t);
  await drawShowPage(t);
  document.dispatchEvent({ type: "plekt:settings-saved" });
  assert.ok(line());
  let answer;
  answers["next-seasons"] = () => new Promise((resolve) => { answer = resolve; });
  await drawShowPage(t);
  assert.deepEqual([asked("next-seasons").length, line()], [2, null], "asked again at once, without the old offer meanwhile");
  answer({ ok: true, offers: [], remaining: 0, quota: NO_LIMIT });
  await settle();
  assert.equal(line(), null);
});

test("an offer read through an earlier account is dropped", async (t) => {
  mockTimers(t);
  let answer;
  answers["next-seasons"] = () => new Promise((resolve) => { answer = resolve; });
  await drawShowPage(t);
  applySeerrAccess(access(`other${connections}`));
  answer({ ok: true, offers: [offer()], remaining: 0, quota: NO_LIMIT, seerr: access(`late${connections}`) });
  await settle();
  assert.deepEqual([line(), state.seerrConnection], [null, `other${connections}`], "a late answer does not bring its own connection back");
  // An answer that names another connection than the page's makes the page take that one over.
  answers["next-seasons"] = () => ({ ok: true, offers: [offer()], remaining: 0, quota: NO_LIMIT, seerr: access(`third${connections}`) });
  await drawShowPage(t);
  assert.deepEqual([line(), state.seerrConnection], [null, `third${connections}`]);
});

test("an administrator reads whose season it is", async (t) => {
  mockTimers(t);
  applySeerrAccess(access(`bob${connections}`, { account: "alice", actsFor: "Bob" }));
  await drawShowPage(t);
  assert.equal(line().text, "Bob finished season 2. Season 3 is not in their library. Request season 3 as Bob Dismiss");
});

// ── The Requests page ──────────────────────────────────────────────────────

test("the Requests page collects the offers in rounds and stops when it is left", async () => {
  const block = page.body.appendChild(new MiniElement("section"));
  const rounds = [{ offers: [], remaining: 9 }, { offers: [offer(1)], remaining: 1, quota: NO_LIMIT }, { offers: [offer(1), offer(2)], remaining: 0, quota: NO_LIMIT }];
  answers["next-seasons"] = () => ({ ok: true, ...rounds.shift() });
  await offers.startNextSeasons(block);
  assert.equal(block.hidden, false);
  assert.match(block.text, /^Next seasons .*Show 1 You finished season 2\. Season 3 is not in your library\. Request season 3 Dismiss .*Show 2/);
  assert.deepEqual([calls.length, calls[0].query.mediaId], [3, undefined]);

  // The offers of the last visit are shown meanwhile, but not once a media server was saved.
  for (const saved of [false, true]) {
    offers.stopNextSeasons();
    if (saved) document.dispatchEvent({ type: "plekt:settings-saved" });
    let answer;
    answers["next-seasons"] = () => new Promise((resolve) => { answer = resolve; });
    const visit = offers.startNextSeasons(block);
    assert.equal(block.hidden, saved);
    answer({ ok: true, offers: [offer(1)], remaining: 0, quota: NO_LIMIT });
    await visit;
  }

  // More than a handful of rounds are left for the next visit.
  answers["next-seasons"] = () => ({ ok: true, offers: [], remaining: 5 });
  calls = [];
  await offers.startNextSeasons(block);
  assert.deepEqual([calls.length, block.hidden], [6, true]);

  calls = [];
  answers["next-seasons"] = () => { offers.stopNextSeasons(); return { ok: true, offers: [offer(3)], remaining: 5 }; };
  await offers.startNextSeasons(block);
  assert.deepEqual([calls.length, block.hidden], [1, true]);
});

test("a row is requested from the block and leaves it, also when the title was not known yet", async () => {
  const block = page.body.appendChild(new MiniElement("section"));
  answers["next-seasons"] = () => ({ ok: true, offers: [offer(), offer(2)], remaining: 0, quota: NO_LIMIT });
  let taken = 0;
  await offers.startNextSeasons(block, () => { taken += 1; });
  answers["media-status"] = () => showStatus({ seasons: [season(2, { available: 10 }), season(3, { requestState: "pending" })] });
  let reachedPage = 0;
  page.body.addEventListener("click", () => { reachedPage += 1; });
  const pressed = button("Request season 3", block);
  pressed.focus();
  await pressed.click();
  await settle();
  assert.deepEqual(asked("request").map(({ body }) => [body.mediaId, body.seasons]), [[1396, [3]]]);
  assert.equal(reachedPage, 0, "the detail pages listen for the same button on the whole document");
  assert.doesNotMatch(block.text, /Show 1396/);
  assert.match(block.text, /Show 2/);
  assert.deepEqual([taken, document.activeElement.textContent], [1, "Show 2"], "the list is read again, and the keyboard is on the next row");
});

test("an offer the page hides for a silent server is checked again when it is read anew", async () => {
  const block = page.body.appendChild(new MiniElement("section"));
  answers["media-status"] = () => showStatus({ seerrReachable: false });
  await seerr.loadSeerrStatus("tv", 1396);
  await offers.startNextSeasons(block);
  await settle();
  assert.equal(block.hidden, true, "still silent");
  answers["media-status"] = () => showStatus();
  await offers.startNextSeasons(block);
  await settle();
  assert.match(block.text, /Show 1396/);
});

test("offers that cannot be read leave the page without a block and without a message", async () => {
  const block = page.body.appendChild(new MiniElement("section"));
  answers["next-seasons"] = () => undefined;
  await offers.startNextSeasons(block);
  answers["next-seasons"] = () => ({ ok: false, code: "unreachable", error: "Seerr is not answering." });
  await offers.startNextSeasons(block);
  assert.deepEqual([block.hidden, block.text, messages.length], [true, "", 0]);
});

// ── The switch ─────────────────────────────────────────────────────────────

test("the switch shows and saves the choice of the open account", async () => {
  page.body.innerHTML = '<div id="nextSeasonsSetting"><input id="nextSeasonsSwitch" /><p id="nextSeasonsStatus"></p></div>';
  const box = page.body.querySelector("#nextSeasonsSwitch");
  state.savedConfig = {};
  renderNextSeasonSetting();
  assert.deepEqual([box.checked, page.body.querySelector("#nextSeasonsSetting").hidden], [true, false], "on by default");

  answers.config = ({ body }) => ({ config: body });
  box.checked = false;
  box.onchange();
  await settle();
  assert.deepEqual([asked("config")[0].body, state.savedConfig.requests, box.checked], [{ requests: { nextSeasons: false } }, { nextSeasons: false }, false]);

  answers.config = () => undefined;
  box.checked = true;
  box.onchange();
  await settle();
  assert.deepEqual([box.checked, page.body.querySelector("#nextSeasonsStatus").text], [false, "Plekt could not save this. Try again in a moment."]);

  // Another account is opened before the answer comes.
  let answer;
  answers.config = () => new Promise((resolve) => { answer = resolve; });
  box.checked = true;
  box.onchange();
  await settle();
  state.currentUser = { username: "alice", activeUser: "bob" };
  state.savedConfig = { requests: { nextSeasons: false } };
  answer({ config: { requests: { nextSeasons: true } } });
  await settle();
  assert.equal(state.savedConfig.requests.nextSeasons, false, "what was saved belongs to the other account");

  applySeerrAccess(access(`gone${connections}`, { mode: "none", account: "bob" }));
  assert.equal(page.body.querySelector("#nextSeasonsSetting").hidden, true);
});

// ── Reporting ──────────────────────────────────────────────────────────────

test("reporting is offered only where Seerr takes it and the library has something to report about", () => {
  const known = { ...showStatus({ canReport: true, ownsSpecials: true }), connection: state.seerrConnection, _cachedAt: Date.now() };
  const row = (number, status = known) => seerr.reportSeasonHtml(status, 1396, number).includes("Report an issue");
  const title = (status) => { state.seerrMediaStatusCache.set("tv:1396", status); return seerr.renderSeerrRequestPill("tv", 1396).includes("Report an issue"); };
  assert.deepEqual([title(known), row(2), row(0), row(3)], [true, true, true, false]);
  assert.equal(row(0, { ...known, ownsSpecials: undefined, specials: season(0) }), false, "Seerr takes requests for specials, and none is there");
  assert.match(seerr.reportEpisodeHtml(known, 1396, 2, 5), /class="episode-menu-action"[\s\S]*data-seerr-season="2"\s+data-seerr-episode="5"/);
  assert.equal(seerr.reportEpisodeHtml(known, 1396, 3, 1), "");
  for (const status of [{ ...known, canReport: undefined }, { ...known, seerrReachable: false }]) {
    assert.deepEqual([title(status), row(2, status), seerr.reportEpisodeHtml(status, 1396, 2, 5)], [false, false, ""]);
  }
  state.seerrConfigured = false;
  assert.deepEqual([title(known), row(2)], [false, false]);
});

/** Presses a report button on the page and returns it. */
async function openReport(attributes = 'data-seerr-media-type="tv" data-seerr-media-id="1396" data-seerr-season="2" data-seerr-episode="5" data-seerr-title="Heat"') {
  page.body.append(`<span><button data-seerr-report="true" ${attributes}>Report an issue</button></span>`);
  const pressed = button("Report an issue");
  pressed.focus();
  await seerr.requestFromSeerrButton(pressed);
  return pressed;
}
const send = () => dialog().querySelector(".seerr-season-submit");
const write = (text, type) => {
  dialog().querySelector(".seerr-issue-message").value = text;
  if (type) dialog().querySelector(".seerr-issue-type").value = type;
};

test("a report names its place, goes out once and gives the keyboard back", async () => {
  const pressed = await openReport();
  assert.match(dialog().text, /^Report an issue Tell Seerr what is wrong with Heat , season 2, episode 5\. What is the problem with\? Video Audio Subtitles Other What is wrong\?/);
  await send().click();
  assert.deepEqual([calls.length, dialog().querySelector(".edit-dialog-status").text], [0, "Say what is wrong first."]);
  write("  Out of sync  ", "audio");
  await send().click();
  assert.deepEqual(asked("issue").map(({ body }) => body), [{ mediaType: "tv", mediaId: 1396, issueType: "audio", message: "Out of sync", season: 2, episode: 5, account: "alice", connection: state.seerrConnection }]);
  assert.deepEqual([dialog(), document.activeElement === pressed, messages], [null, true, [["Reported on Seerr.", "success"]]]);

  page.body.innerHTML = "";
  await openReport('data-seerr-media-type="movie" data-seerr-media-id="603"');
  assert.match(dialog().text, /what is wrong with this movie\./);
  write("Wrong film");
  await send().click();
  assert.deepEqual(asked("issue").at(-1).body, { mediaType: "movie", mediaId: 603, issueType: "video", message: "Wrong film", account: "alice", connection: state.seerrConnection });
});

test("a refused report keeps the dialog and the text, and can be sent again", async () => {
  await openReport();
  write("No sound");
  answers.issue = () => ({ ok: false, code: "no_record", error: "Seerr does not have this title." });
  await send().click();
  assert.deepEqual([dialog().querySelector(".edit-dialog-status").text, dialog().querySelector(".seerr-issue-message").value, send().disabled], ["Seerr does not have this title.", "No sound", false]);
  assert.equal(asked("media-status").length, 1, "the page offered what Seerr does not take");
  assert.equal(messages.length, 0);
});

test("a report that may have arrived cannot be sent from the same dialog again", async () => {
  // Plekt says so, nobody answers, or a proxy in between answers in its place.
  for (const answer of [
    { ok: false, unsure: true, error: "Check Seerr." }, undefined, "page", { message: "Bad gateway" },
    // An answer in Plekt's own form can still be a proxy's, or an error after the report was sent.
    { httpStatus: 504, json: { error: "upstream timed out" } }, { httpStatus: 500, json: { error: "Internal error" } }, { httpStatus: 503, json: { ok: false, error: "busy" } },
  ]) {
    page.body.innerHTML = "";
    calls = [];
    await openReport();
    write("No sound");
    answers.issue = () => answer;
    await send().click();
    assert.match(dialog().querySelector(".edit-dialog-status").text, /[Cc]heck Seerr/);
    assert.equal(send().disabled, true);
    await send().click();
    assert.equal(asked("issue").length, 1);
  }
});

test("a refusal of Plekt itself is said as it is, and the report can be sent again", async () => {
  for (const [httpStatus, json] of [[401, { error: "Sign in again." }], [429, { error: "Too many tries." }], [503, { error: "Plekt is upgrading.", code: "UPGRADE_IN_PROGRESS" }]]) {
    page.body.innerHTML = "";
    await openReport();
    write("No sound");
    answers.issue = () => ({ httpStatus, json });
    await send().click();
    assert.deepEqual([dialog().querySelector(".edit-dialog-status").text, send().disabled, send().text], [json.error, false, "Send report"], String(httpStatus));
  }
});

test("no button stays busy after an error that says nothing for certain", async (t) => {
  mockTimers(t);
  const lost = { httpStatus: 502, json: { error: "Bad gateway" } };
  answers = { ...answers, request: () => lost, "dismiss-season": () => lost };
  await drawShowPage(t);
  document.dispatchEvent({ type: "click", target: button("Dismiss") });
  await settle();
  assert.deepEqual([messages.at(-1)[0], button("Dismiss").disabled], ["Plekt could not save this. Try again in a moment.", false]);
  await seerr.requestFromSeerrButton(button("Request season 3"));
  await settle();
  assert.match(messages.at(-1)[0], /may or may not have reached Seerr\. Check Seerr/);
  assert.equal(button("Request season 3").disabled, false);
});

test("a refusal is still said when its dialog was closed meanwhile", async () => {
  await openReport();
  write("No sound");
  let answer;
  answers.issue = () => new Promise((resolve) => { answer = resolve; });
  const sent = send().click();
  dialog().remove();
  answer({ ok: false, code: "not_reporter", error: "This account may not report." });
  await sent;
  assert.deepEqual(messages, [["This account may not report.", "error"]]);
});

test("the keyboard goes back to the report button that was drawn anew behind the dialog", async () => {
  const drawn = '<button data-seerr-report="true" data-request-place="report-tv-1396" data-seerr-media-type="tv" data-seerr-media-id="1396">Report an issue</button>';
  page.body.append(`<section>${drawn}</section>`);
  const pressed = button("Report an issue");
  pressed.focus();
  await seerr.requestFromSeerrButton(pressed);
  page.body.querySelector("section").innerHTML = drawn;
  await button("Cancel", dialog()).click();
  const now = button("Report an issue");
  assert.notEqual(now, pressed);
  assert.deepEqual([document.activeElement === now, now.hasAttribute("tabindex")], [true, false]);
});

test("a dialog of an earlier account sends nothing", async () => {
  await openReport();
  write("No sound");
  applySeerrAccess(access(`later${connections}`));
  await send().click();
  assert.equal(asked("issue").length, 0);
  assert.match(dialog().querySelector(".edit-dialog-status").text, /Another account or Seerr connection is open now/);
});
