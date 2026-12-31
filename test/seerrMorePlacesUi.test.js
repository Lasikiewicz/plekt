import { assetVersion } from "./assetVersion.js";
import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { MiniElement, installMiniDom } from "./miniDom.js";

// The request dialogs (limits, specials, the choices under Advanced) and the watchlist cards.
const page = installMiniDom();
globalThis.Element = MiniElement;
let observer = null;
globalThis.IntersectionObserver = class {
  constructor(callback) { this.callback = callback; this.watched = new Set(); observer = this; }
  observe(element) { this.watched.add(element); }
  disconnect() { this.watched.clear(); }
  /** Brings watched elements onto the screen. */
  show(elements = [...this.watched]) { this.callback(elements.map((target) => ({ target, isIntersecting: true }))); }
};

window.location.pathname = "/watchlist";

const { state, elements } = await import(`../public/modules/state.js?v=${assetVersion}`);
// As in the app, the watchlist listens for a changed connection before the Seerr module is there.
const { loadRouteModule } = await import(`../public/modules/route-modules.js?v=${assetVersion}`);
const personal = await loadRouteModule("personal-media");
elements.personalMediaPanel = new MiniElement();
personal.initPersonalMedia({});
const seerr = await import(`../public/modules/seerr-requests.js?v=${assetVersion}`);
const { applySeerrAccess } = await import(`../public/modules/seerr-capabilities.js?v=${assetVersion}`);
const { quotaText } = await import(`../public/modules/seerr-request-options.js?v=${assetVersion}`);
await loadRouteModule("watchlist-requests");
const messages = [];
seerr.initSeerrRequests({ setMessage: (...args) => messages.push(args) });

const access = (connection, extra = {}) => ({ mode: "shared", connection, account: "alice", actsFor: "", ...extra });
const NO_LIMIT = { known: true, limit: 0, remaining: 0, days: 0 };
const plain = (extra = {}) => ({ ok: true, quota: NO_LIMIT, specials: false, canChoose: false, servers: [], ...extra });
const SERVERS = [{ id: 0, name: "Radarr", isDefault: true }, { id: 1, name: "Radarr old", isDefault: false }];
const CHOICES = { ok: true, profiles: [{ id: 1, name: "Any" }, { id: 6, name: "HD" }], folders: ["/a", "/b"], tags: [{ id: 1, label: "kids" }, { id: 2, label: "old" }], defaults: { profileId: 6, folder: "/a", tags: [1] } };
const movieStatus = (extra = {}) => ({ ok: true, checked: true, available: false, available4k: false, sources: [], seerrReachable: true, requestState: "", requestState4k: "", ...extra });
const season = (seasonNumber, extra = {}) => ({ seasonNumber, total: 10, released: 10, available: 0, available4k: 0, requestState: "", requestState4k: "", ...extra });
const settle = async () => { for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

let answers; // by route
let calls;
globalThis.fetch = async (url, options = {}) => {
  const { pathname, searchParams } = new URL(url, "http://plekt.test");
  const call = { route: pathname.split("/").pop(), query: Object.fromEntries(searchParams), body: options.body ? JSON.parse(options.body) : null };
  calls.push(call);
  const body = await answers[call.route]?.(call);
  if (body === undefined) throw new Error("offline");
  return { json: async () => body };
};
const asked = (route) => calls.filter((call) => call.route === route);

let connections = 0;
test.beforeEach(() => {
  page.body.innerHTML = "";
  state.currentUser = { username: "alice", activeUser: "alice" };
  connections += 1;
  applySeerrAccess(access(`c${connections}`));
  state.seerrSupports4k = { movie: true, tv: true };
  state.seerrMediaStatusCache.clear();
  state.activeShowRenderContext = null;
  calls = [];
  messages.length = 0;
  answers = {
    "request-options": () => plain(),
    "server-choices": () => CHOICES,
    "media-status": () => movieStatus(),
    request: ({ body }) => ({ ok: true, requestId: 1, state: "pending", ...(body.seasons ? { seasons: body.seasons, refusedSeasons: [] } : {}) }),
  };
});

const dialog = () => page.body.querySelector(".edit-dialog-overlay");
const pageButton = (attributes = 'data-seerr-media-type="movie" data-seerr-media-id="603" data-seerr-title="Heat"') => {
  page.body.append(`<span id="seerrRequestContainer"><button class="seerr-request-btn" ${attributes}><span>Request on Seerr</span></button></span>`);
  return page.body.querySelectorAll("#seerrRequestContainer").at(-1).querySelector("button");
};
const press = async (button) => { button.focus(); await seerr.requestFromSeerrButton(button); };
const submit = () => dialog().querySelector(".seerr-season-submit");

test("a movie goes out with one press for an account without a limit or a choice", async () => {
  await press(pageButton());
  assert.equal(dialog(), null);
  assert.deepEqual(asked("request")[0].body, { mediaType: "movie", mediaId: 603, is4k: false, account: "alice", connection: state.seerrConnection });
  assert.deepEqual(messages, [["Requested on Seerr.", "success"]]);
  // Not knowing the limit is no reason for a dialog: Seerr refuses what is over it.
  answers["request-options"] = () => plain({ quota: { ...NO_LIMIT, known: false } });
  await press(pageButton('data-seerr-media-type="movie" data-seerr-media-id="604"'));
  assert.deepEqual([dialog(), asked("request").length], [null, 2]);
});

test("a movie opens a dialog with what is left when there is a limit", async () => {
  answers["request-options"] = () => plain({ quota: { known: true, limit: 5, remaining: 2, days: 7 } });
  const button = pageButton();
  await press(button);
  assert.equal(asked("request").length, 0);
  assert.match(dialog().text, /Request movie Request Heat on Seerr\. You have 2 of 5 movie requests left \(limit per 7 days\)\./);
  assert.equal(dialog().querySelector(".seerr-advanced"), null, "nothing to choose from is shown");
  const frame = dialog().querySelector(".edit-dialog");
  assert.deepEqual([frame.getAttribute("role"), frame.getAttribute("aria-modal"), document.activeElement === frame], ["dialog", "true", true]);
  await submit().click();
  assert.deepEqual([dialog(), "choices" in asked("request")[0].body, document.activeElement === button], [null, false, true]);

  answers["request-options"] = () => plain({ quota: { known: true, limit: 5, remaining: 0, days: 7 } });
  await press(button);
  assert.equal(submit().disabled, true);
  assert.match(dialog().text, /You have 0 of 5 movie requests left.*The request limit is used up/);
});

test("Escape closes the dialog, gives the focus back and leaves no listener behind", async () => {
  answers["request-options"] = () => plain({ quota: { known: true, limit: 5, remaining: 2, days: 7 } });
  const escape = () => document.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {}, stopPropagation() {} });
  escape(); // a dialog that was replaced by the page lets go of the keys at the next one
  const before = page.listenerCount("keydown");
  const button = pageButton();
  await press(button);
  assert.equal(page.listenerCount("keydown"), before + 1);
  escape();
  assert.deepEqual([dialog(), document.activeElement === button, page.listenerCount("keydown")], [null, true, before]);
  assert.equal(asked("request").length, 0);
});

test("the limit is said in words", () => {
  const quota = (extra) => quotaText({ known: true, limit: 10, remaining: 3, days: 1, ...extra }, "tv");
  assert.equal(quota(), "You have 3 of 10 season requests left (limit per day).");
  assert.equal(quota({ days: 0 }), "You have 3 of 10 season requests left.");
  assert.equal(quota({ limit: 0 }), "");
  assert.equal(quota({ known: false }), "Plekt could not read how many requests are left.");
  state.seerrActsFor = "bob";
  assert.equal(quota({ days: 30 }), "bob has 3 of 10 season requests left (limit per 30 days).");
});

test("Advanced is folded, starts on Seerr's defaults and sends only what was changed", async () => {
  answers["request-options"] = () => plain({ canChoose: true, servers: SERVERS });
  const open = async () => {
    await press(pageButton(`data-seerr-media-type="movie" data-seerr-media-id="${600 + calls.length}"`));
    return dialog().querySelector(".seerr-advanced");
  };
  const unfold = async (details) => { details.open = true; await details.fire("toggle"); await settle(); };
  const send = async () => { await submit().click(); const { choices } = asked("request").at(-1).body; await settle(); return choices; };

  let details = await open();
  assert.equal(details.open, false);
  assert.equal(asked("server-choices").length, 0, "read only when it is unfolded");
  assert.equal(await send(), undefined);

  details = await open();
  await unfold(details);
  assert.match(details.text, /Radarr \(default\) Radarr old Quality profile Any HD \(default\) Root folder \/a \(default\) \/b Tags kids old/);
  assert.deepEqual([".seerr-advanced-profile", ".seerr-advanced-folder"].map((name) => details.querySelector(name).value), ["6", "/a"]);
  assert.equal(await send(), undefined, "looking is not choosing");

  details = await open();
  await unfold(details);
  details.querySelector(".seerr-advanced-profile").value = "1";
  assert.deepEqual(await send(), { serverId: 0, profileId: 1 });

  details = await open();
  await unfold(details);
  details.querySelector(".seerr-advanced-folder").value = "/b";
  details.querySelectorAll(".seerr-advanced-tag-box").forEach((box) => { box.checked = !box.checked; });
  assert.deepEqual(await send(), { serverId: 0, rootFolder: "/b", tags: [2] });

  details = await open();
  await unfold(details);
  details.querySelector(".seerr-advanced-tag-box").checked = false;
  assert.deepEqual(await send(), { serverId: 0, tags: [] });
});

test("another server brings its own choices, and a late answer for the first is dropped", async () => {
  answers["request-options"] = () => plain({ canChoose: true, servers: SERVERS });
  const release = {};
  answers["server-choices"] = ({ query }) => new Promise((resolve) => { release[query.serverId] = (name) => resolve({ ...CHOICES, profiles: [{ id: 6, name }] }); });
  await press(pageButton());
  const details = dialog().querySelector(".seerr-advanced");
  details.open = true;
  await details.fire("toggle");
  const server = details.querySelector(".seerr-advanced-server");
  server.value = "1";
  await server.fire("change");
  await settle();
  release[1]("From one");
  await settle();
  release[0]("From nought");
  await settle();
  assert.match(details.text, /From one/);
  assert.doesNotMatch(details.text, /From nought/);
  await submit().click();
  assert.deepEqual(asked("request")[0].body.choices, { serverId: 1 }, "another server is a choice of its own");
});

test("without the choices, or without a default server, Seerr decides", async () => {
  answers["request-options"] = () => plain({ canChoose: true, servers: [], serversUnknown: true });
  await press(pageButton());
  assert.match(dialog().text, /could not read the choices from Seerr, so its defaults are used/);
  await submit().click();
  assert.equal("choices" in asked("request")[0].body, false);

  answers["request-options"] = () => plain({ canChoose: true, servers: [SERVERS[1]] });
  await press(pageButton('data-seerr-media-type="movie" data-seerr-media-id="605"'));
  assert.match(dialog().text, /Left to Seerr Radarr old/);
  await submit().click();
  assert.equal("choices" in asked("request")[1].body, false);

  answers["request-options"] = () => plain({ canChoose: true, servers: [SERVERS[0]] });
  answers["server-choices"] = () => ({ ok: false, error: "Radarr is away." });
  await press(pageButton('data-seerr-media-type="movie" data-seerr-media-id="606"'));
  const details = dialog().querySelector(".seerr-advanced");
  assert.equal(details.querySelector(".seerr-advanced-server"), null, "one server is no choice");
  details.open = true;
  await details.fire("toggle");
  await settle();
  assert.match(details.text, /Radarr is away\. Seerr's defaults are used\./);
});

test("a dialog of an earlier account or connection sends nothing", async () => {
  answers["request-options"] = () => plain({ canChoose: true, servers: SERVERS });
  await press(pageButton());
  applySeerrAccess(access("changed"));
  await submit().click();
  assert.equal(asked("request").length, 0);
  assert.match(dialog().text, /Another account or Seerr connection is open now/);

  // It changes while the options are being read.
  dialog().remove();
  let release;
  answers["request-options"] = () => new Promise((resolve) => { release = () => resolve(plain()); });
  const pressed = press(pageButton());
  await settle();
  applySeerrAccess(access("changed-again"));
  release();
  await pressed;
  assert.deepEqual([asked("request").length, dialog(), messages.length], [0, null, 1]);

  // The page learns of it from the answer.
  answers["request-options"] = () => ({ ok: false, code: "stale_page", error: "This page is out of date.", seerr: access("newest") });
  await press(pageButton());
  assert.deepEqual([state.seerrConnection, asked("request").length], ["newest", 0]);
  assert.match(messages.at(-1)[0], /Another account or Seerr connection is open now, so nothing was requested/);
  // Another account is open in another tab, which only a reload can help.
  answers["request-options"] = () => ({ ok: false, code: "stale_page", error: "Reload the page.", seerr: access("x", { account: "bob" }) });
  await press(pageButton());
  assert.deepEqual([state.seerrConnection, messages.at(-1)[0], asked("request").length], ["newest", "Reload the page.", 0]);
});

test("a refusal is said in the dialog, which stays open to try again", async () => {
  answers["request-options"] = () => plain({ canChoose: true, servers: SERVERS });
  answers.request = () => ({ ok: false, code: "choice_not_offered", error: "Seerr does not offer that." });
  await press(pageButton());
  await submit().click();
  assert.match(dialog().text, /Seerr does not offer that\./);
  assert.equal(submit().disabled, false);
});

test("choices that were not used are said", async () => {
  answers.request = () => ({ ok: true, requestId: 1, state: "pending", choicesIgnored: true });
  await press(pageButton());
  assert.match(messages[0][0], /Your choices under Advanced were not used, so Seerr's defaults apply/);
});

// ── Shows ──────────────────────────────────────────────────────────────────

const showDetails = (id, numbers) => state.tmdbDetailsCache.set(`tv|${id}|show||`, Promise.resolve({ id, seasons: numbers.map((number) => ({ season_number: number, name: number ? `Season ${number}` : "Specials" })) }));
const tvStatus = (extra = {}) => ({ ...movieStatus(), seasons: [season(1), season(2), season(3)], ...extra });
const openPicker = async (id, status, options) => {
  showDetails(id, [0, 1, 2, 3]);
  answers["media-status"] = () => status;
  answers["request-options"] = () => plain(options);
  await press(pageButton(`data-seerr-media-type="tv" data-seerr-media-id="${id}" data-seerr-title="Show"`));
};
const boxes = () => dialog().querySelectorAll(".seerr-season-checkbox");
const ticked = () => boxes().filter((box) => box.checked).map((box) => Number(box.value));

test("the specials come last, are never ticked by Plekt, and only when Seerr takes them", async () => {
  await openPicker(11, tvStatus({ specials: season(0, { total: 3, released: 3, available: 1 }) }), { specials: true });
  assert.deepEqual(boxes().map((box) => Number(box.value)), [1, 2, 3, 0]);
  assert.match(dialog().text, /Season 3 0\/10 available Specials 1\/3 available/);
  assert.deepEqual(ticked(), [3], "only the newest season, as from everywhere");
  await dialog().querySelector(".seerr-season-select-all").click();
  assert.deepEqual(ticked(), [1, 2, 3]);
  boxes().forEach((box) => { box.checked = [0, 2].includes(Number(box.value)); });
  await submit().click();
  assert.deepEqual(asked("request")[0].body.seasons, [2, 0]);
  assert.match(messages[0][0], /^Requested season 2 and the specials on Seerr\.$/);

  await openPicker(12, tvStatus(), { specials: false });
  assert.deepEqual(boxes().map((box) => Number(box.value)), [1, 2, 3]);
});

test("a show counts by season against the limit", async () => {
  await openPicker(13, tvStatus(), { quota: { known: true, limit: 10, remaining: 2, days: 7 } });
  assert.match(dialog().text, /You have 2 of 10 season requests left/);
  assert.equal(submit().disabled, false);
  await dialog().querySelector(".seerr-season-select-all").click();
  assert.equal(submit().disabled, true);
  assert.match(dialog().text, /Only 2 season requests are left, so choose fewer\./);
  boxes()[0].checked = false;
  await boxes()[0].fire("change");
  assert.equal(submit().disabled, false);
  await openPicker(14, tvStatus(), { quota: { known: true, limit: 10, remaining: 0, days: 7 } });
  boxes().forEach((box) => { box.checked = false; });
  await boxes()[0].fire("change");
  assert.equal(submit().disabled, true, "also with nothing ticked");
  assert.match(dialog().text, /The request limit is used up/);
});

test("the row of the specials offers a request or a retry of its own, and nothing when Seerr does not take them", async () => {
  const row = (status) => { const holder = new MiniElement(); holder.innerHTML = seerr.renderSeasonSeerrControls(15, 0, tvStatus(status)); return holder; };
  assert.equal(row({}).text, "");
  assert.equal(row({ specials: season(0) }).text, "Request specials Request 4K");
  const failed = row({ specials: season(0, { requestState: "failed", canRetry: true, requestState4k: "pending" }) });
  assert.equal(failed.text, "Request failed Retry request 4K awaiting approval");
  answers.retry = () => ({ ok: true, retried: 1 });
  state.seerrMediaStatusCache.set("tv:15", { ...tvStatus({ specials: season(0, { requestState: "failed", canRetry: true }) }), _cachedAt: Date.now(), connection: state.seerrConnection });
  await seerr.requestFromSeerrButton(failed.querySelector("button"));
  assert.equal(asked("retry")[0].body.season, 0, "not left out, which would mean all of the title");
  assert.deepEqual([state.seerrMediaStatusCache.get("tv:15").specials.requestState, state.seerrMediaStatusCache.get("tv:15").seasons[0].requestState], ["approved", ""]);
  await settle();
  answers.request = ({ body }) => ({ ok: true, seasons: body.seasons, refusedSeasons: [] });
  await seerr.requestFromSeerrButton(row({ specials: season(0) }).querySelector("button"));
  assert.deepEqual(asked("request")[0].body.seasons, [0]);
  assert.deepEqual([[0], [1, 0], [2, 1, 0], [1, 2]].map(seerr.seasonNames), ["the specials", "season 1 and the specials", "seasons 2, 1 and the specials", "seasons 1 and 2"]);
});

// ── Watchlist cards ────────────────────────────────────────────────────────

const light = (extra = {}) => ({ inLibrary: false, requestState: "", canRetry: false, downloading: false, blocked: false, ...extra });
const drawWatchlist = async (items) => {
  const panel = new MiniElement();
  page.body.appendChild(panel);
  elements.personalMediaPanel = panel;
  state.token = "t";
  state.personalMediaTab = "watchlist";
  state.personalWatchlist = items;
  personal.renderPersonalMedia();
  await settle();
  return panel;
};
const movie = (id, extra = {}) => ({ media_type: "movie", tmdb_id: String(id), title: `Movie ${id}`, overview: "x", release_date: "2020-01-01", ...extra });
const slot = (key) => elements.personalMediaPanel.querySelector(`[data-watchlist-request="${key}"]`);
const states = (byKey) => ({ query }) => ({ ok: true, seerr: access(state.seerrConnection), titles: Object.fromEntries(query.titles.split(",").filter((key) => byKey[key] !== null).map((key) => [key, byKey[key] || light()])) });

test("a watchlist card shows the request state or a button, and nothing for what is in the library", async () => {
  answers["title-states"] = states({
    "movie:2": light({ requestState: "pending" }), "movie:3": light({ inLibrary: true }), "movie:4": light({ requestState: "failed", canRetry: true }), "movie:5": null, "movie:6": light({ blocked: true }),
    "tv:7": light({ seasons: [{ seasonNumber: 1, requestState: "approved" }, { seasonNumber: 2, requestState: "" }] }),
  });
  await drawWatchlist([1, 2, 3, 4, 5, 6].map((id) => movie(id)).concat({ media_type: "tv", tmdb_id: "7", title: "Show 7" }, { media_type: "episode", title: "Pilot", show_title: "Show 7", show_tmdb_id: "7", season: 1, episode: 1 }, movie("", { title: "No ID" })));
  assert.equal(elements.personalMediaPanel.querySelectorAll("[data-watchlist-request]").length, 7, "not an episode or a title without a TMDB ID");
  assert.equal(asked("title-states").length, 0, "nothing is read for cards that are not on screen");
  observer.show();
  await settle();
  const text = (key) => slot(key).text;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((id) => text(`movie:${id}`)), ["Request on Seerr", "Awaiting approval", "", "Request failed Retry request", "", "Blocked on Seerr"]);
  assert.equal(text("tv:7"), "Request more seasons");
  assert.equal(slot("movie:1").querySelector("button").getAttribute("aria-label"), "Request on Seerr: Movie 1");
  assert.equal(asked("media-status").length, 0, "the media servers are left alone");
  // Drawing the page again reads nothing.
  personal.renderPersonalMedia();
  observer.show();
  await settle();
  assert.deepEqual([asked("title-states").length, text("movie:2")], [1, "Awaiting approval"]);
});

test("a watchlist of 200 titles is read by the group, one after another", async () => {
  let open = 0;
  let most = 0;
  const release = [];
  answers["title-states"] = async (call) => {
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => { release.push(resolve); });
    open -= 1;
    return states({})(call);
  };
  await drawWatchlist(Array.from({ length: 200 }, (_, index) => movie(index + 1000)));
  observer.show([...observer.watched].slice(0, 30));
  observer.show();
  for (let turn = 0; turn < 12; turn += 1) { await settle(); release.shift()?.(); }
  await settle();
  const groups = asked("title-states").map(({ query }) => query.titles.split(",").length);
  assert.deepEqual([most, groups.length, Math.max(...groups), groups.reduce((sum, size) => sum + size, 0)], [1, 10, 20, 200]);
  assert.equal(elements.personalMediaPanel.querySelectorAll(".seerr-request-btn").length, 200);
});

test("pressing Request on a card asks the media servers first", async () => {
  answers["title-states"] = states({});
  await drawWatchlist([movie(21), movie(22), movie(23), movie(24)]);
  observer.show();
  await settle();
  const pressCard = async (id) => { const button = slot(`movie:${id}`).querySelector("button"); button.focus(); await button.click(); await settle(); };

  answers["media-status"] = () => movieStatus({ available: true });
  await pressCard(21);
  assert.deepEqual([asked("media-status").length, asked("request").length, messages[0], slot("movie:21").text], [1, 0, ["You already have this movie, so it was not requested.", "error"], ""]);
  assert.equal(document.activeElement.className, "shared-media-card-title", "the focus stays on the card");

  answers["media-status"] = () => undefined;
  await pressCard(22);
  assert.match(messages[1][0], /could not check whether you already have this/);
  answers["media-status"] = () => movieStatus({ unknown: true });
  await pressCard(23);
  assert.match(messages[2][0], /It was not requested/);
  assert.equal(asked("request").length, 0);

  let checks = 0;
  answers["media-status"] = () => { checks += 1; return movieStatus({ requestState: checks > 1 ? "pending" : "" }); };
  await pressCard(24);
  assert.deepEqual([asked("request").length, slot("movie:24").text], [1, "Awaiting approval"]);
});

test("a card opens the season picker for a show, and the dialog for a movie with a limit", async () => {
  answers["title-states"] = states({ "tv:31": light({ seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }] }) });
  await drawWatchlist([{ media_type: "tv", tmdb_id: "31", title: "Show" }, movie(32)]);
  observer.show();
  await settle();
  showDetails(31, [1, 2, 3]);
  answers["media-status"] = () => tvStatus({ seasons: [season(1, { available: 10 }), season(2), season(3)] });
  await slot("tv:31").querySelector("button").click();
  await settle();
  assert.deepEqual([asked("request").length, ticked()], [0, [3]]);
  assert.match(dialog().text, /All 10 available/);

  answers["request-options"] = () => plain({ quota: { known: true, limit: 3, remaining: 1, days: 0 } });
  answers["media-status"] = () => movieStatus();
  slot("movie:32").querySelector("button").focus();
  await slot("movie:32").querySelector("button").click();
  await settle();
  assert.match(dialog().text, /Request Movie 32 on Seerr\. You have 1 of 3 movie requests left\./);
  await dialog().querySelector(".edit-dialog-cancel").click();
  assert.equal(document.activeElement.closest("[data-watchlist-request]"), slot("movie:32"));
});

test("a late answer for an earlier account is dropped, and does not hold up the new one", async () => {
  const release = {};
  answers["title-states"] = ({ query }) => new Promise((resolve) => { release[query.connection] = (requestState) => resolve({ ok: true, seerr: access(query.connection), titles: { "movie:41": light({ requestState }) } }); });
  await drawWatchlist([movie(41)]);
  observer.show();
  await settle();
  const before = state.seerrConnection;
  applySeerrAccess(access("later"));
  observer.show();
  await settle();
  release.later("pending");
  await settle();
  release[before]("approved");
  await settle();
  assert.equal(slot("movie:41").text, "Awaiting approval");
  // Without a match nothing is shown or asked.
  applySeerrAccess(access("none", { mode: "unmatched" }));
  observer.show();
  await settle();
  assert.deepEqual([slot("movie:41").text, asked("title-states").length], ["", 2]);
});

test("a watchlist that cannot be read says so once and can be tried again", async () => {
  answers["title-states"] = () => ({ ok: false, code: "shared_unavailable", error: "Requests are not available right now." });
  await drawWatchlist(Array.from({ length: 50 }, (_, index) => movie(index + 500)));
  observer.show();
  await settle();
  const note = () => elements.personalMediaPanel.querySelectorAll(".watchlist-request-note").map((element) => element.text);
  assert.deepEqual([asked("title-states").length, note()], [1, ["Request states could not be read. Requests are not available right now. Try again"]]);
  personal.renderPersonalMedia();
  observer.show();
  await settle();
  assert.deepEqual([asked("title-states").length, note().length], [1, 1]);
  answers["title-states"] = states({});
  await elements.personalMediaPanel.querySelector("[data-watchlist-request-retry]").click();
  observer.show();
  await settle();
  assert.deepEqual([asked("title-states").length, note(), slot("movie:549").text], [4, [], "Request on Seerr"]);
});

// ── What changes while something is on its way ─────────────────────────────

const minutes = (count) => count * 60 * 1000;
/** Lets the clock of the page run ahead until the test is over. */
const withClock = (t) => {
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  t.after(() => { Date.now = real; });
  return (by) => { ahead += by; };
};
/** What an earlier full check of a movie found. */
const checkedBefore = (id, extra, ago = 0) => state.seerrMediaStatusCache.set(`movie:${id}`, { ...movieStatus(extra), connection: state.seerrConnection, _cachedAt: Date.now() - ago, requestsAt: Date.now() - ago });
const cards = (...ids) => ids.map((id) => slot(`movie:${id}`).text);
const showAll = async () => { observer.show(); await settle(); };
const down = () => ({ ok: false, code: "shared_unavailable", error: "Plekt cannot use Seerr." });

test("with Seerr down a card shows only what was last known, never a button", async () => {
  // Opened a day ago, and a moment ago.
  checkedBefore(51, {}, minutes(24 * 60));
  checkedBefore(52, { requestState: "approved" }, minutes(24 * 60));
  checkedBefore(53, {}, 1000);
  answers["title-states"] = down;
  await drawWatchlist([51, 52, 53, 54].map((id) => movie(id)));
  assert.deepEqual(cards(51, 52), ["", ""], "an old answer waits for the new one");
  await showAll();
  assert.deepEqual(cards(51, 52, 53, 54), ["", "Approved on Seerr (last known)", "", ""]);
  assert.match(slot("movie:52").querySelector(".seerr-note-pill").getAttribute("title"), /Seerr is not answering\. It last said this on/);

  // Seerr is back, and every card is drawn as before.
  answers["title-states"] = states({ "movie:52": light({ requestState: "approved" }) });
  const retry = elements.personalMediaPanel.querySelector("[data-watchlist-request-retry]");
  retry.focus();
  await retry.click();
  await settle();
  assert.deepEqual(cards(51, 52, 53, 54), ["Request on Seerr", "Approved on Seerr", "Request on Seerr", "Request on Seerr"]);
  assert.equal(document.activeElement.className, "shared-media-card-title", "the message with the focus is gone");
});

test("a failure later on turns the cards read before it into last known ones", async (t) => {
  const pass = withClock(t);
  answers["title-states"] = states({ "movie:56": light({ requestState: "pending" }) });
  await drawWatchlist([movie(55), movie(56)]);
  await showAll();
  assert.deepEqual(cards(55, 56), ["Request on Seerr", "Awaiting approval"]);
  pass(minutes(4));
  answers["title-states"] = down;
  personal.renderPersonalMedia();
  await showAll();
  assert.deepEqual(cards(55, 56), ["", "Awaiting approval (last known)"]);
});

test("when another group finds Seerr working again, the cards that failed are read again", async (t) => {
  const pass = withClock(t);
  answers["title-states"] = down;
  await drawWatchlist(Array.from({ length: 40 }, (_, index) => movie(index + 800)));
  observer.show([...observer.watched].slice(0, 20));
  await settle();
  pass(31 * 1000);
  answers["title-states"] = states({ "movie:800": light({ requestState: "approved" }) });
  observer.show([...observer.watched].slice(20));
  // The browser says nothing more about cards that stay on screen, unless they are watched anew.
  observer.watched.clear();
  await settle();
  await showAll();
  assert.deepEqual(cards(800, 801, 820), ["Approved on Seerr", "Request on Seerr", "Request on Seerr"]);
});

test("a changed match takes the old account's states off the cards at once", async () => {
  checkedBefore(61, { requestState: "pending" });
  answers["title-states"] = () => new Promise(() => {});
  await drawWatchlist([movie(61)]);
  assert.deepEqual(cards(61), ["Awaiting approval"]);
  applySeerrAccess(access("other-match"));
  assert.deepEqual(cards(61), [""]);
});

test("a card read asked for before a request does not undo what the request said", async (t) => {
  const pass = withClock(t);
  answers["title-states"] = states({});
  await drawWatchlist([movie(62)]);
  await showAll();
  pass(minutes(4));
  let release;
  answers["title-states"] = (call) => new Promise((resolve) => { release = () => resolve(states({})(call)); });
  personal.renderPersonalMedia();
  await showAll();
  let checks = 0;
  answers["media-status"] = () => { checks += 1; return movieStatus({ requestState: checks > 1 ? "pending" : "" }); };
  await slot("movie:62").querySelector("button").click();
  await settle();
  assert.deepEqual(cards(62), ["Awaiting approval"]);
  pass(1000);
  release();
  await settle();
  assert.deepEqual(cards(62), ["Awaiting approval"]);
});

test("a movie that a press found on a media server gets no button at the next read", async (t) => {
  const pass = withClock(t);
  answers["title-states"] = states({});
  await drawWatchlist([movie(63)]);
  await showAll();
  answers["media-status"] = () => movieStatus({ available: true });
  await slot("movie:63").querySelector("button").click();
  await settle();
  assert.deepEqual(cards(63), [""]);
  pass(minutes(4));
  personal.renderPersonalMedia();
  await showAll();
  assert.deepEqual([asked("title-states").length, ...cards(63)], [2, ""]);
  // It can be deleted there, so this does not hold forever.
  pass(minutes(24 * 60));
  personal.renderPersonalMedia();
  await showAll();
  assert.deepEqual(cards(63), ["Request on Seerr"]);
});

test("ticking a season while the request is on its way sends nothing more", async () => {
  await openPicker(71, tvStatus());
  const release = [];
  answers.request = () => new Promise((resolve) => { release.push(resolve); });
  void submit().click();
  await settle();
  boxes()[0].checked = true;
  await boxes()[0].fire("change");
  await dialog().querySelector(".seerr-season-select-all").click();
  assert.deepEqual([submit().disabled, submit().textContent], [true, "Requesting…"]);
  await submit().fire("click");
  assert.deepEqual(asked("request").map(({ body }) => body.seasons), [[3]]);
  // After a refusal it can be sent again, with the reason still there.
  release[0]({ ok: false, error: "Seerr said no." });
  await settle();
  assert.deepEqual([submit().disabled, submit().textContent], [false, "Request selected"]);
  assert.match(dialog().text, /Seerr said no\./);
});

test("a slow check opens no dialog over another one or on another page", async (t) => {
  t.after(() => { window.location.pathname = "/watchlist"; });
  const slow = async (attributes, meanwhile) => {
    let release;
    answers["request-options"] = () => new Promise((resolve) => { release = () => resolve(plain({ quota: { known: true, limit: 5, remaining: 3, days: 7 } })); });
    messages.length = 0;
    const pressed = press(pageButton(attributes));
    await settle();
    meanwhile();
    release();
    await pressed;
  };
  for (const attributes of [undefined, 'data-seerr-media-type="tv" data-seerr-media-id="73" data-seerr-season="2" data-seerr-title="Heat"']) {
    page.body.innerHTML = "";
    await slow(attributes, () => page.body.append('<div class="edit-dialog-overlay" id="other"><input value="unsaved"></div>'));
    assert.deepEqual([page.body.querySelectorAll(".edit-dialog-overlay").map(({ id }) => id), asked("request").length], [["other"], 0]);
    assert.deepEqual(messages, [["Heat is not requested yet. You moved on before Plekt could ask you to confirm it, so press the button again.", "error"]]);
    document.getElementById("other").remove();
    await slow(attributes, () => { page.body.innerHTML = ""; window.location.pathname = "/movies"; });
    assert.deepEqual([dialog(), messages.length], [null, 1]);
    window.location.pathname = "/watchlist";
  }
  // A show page changes its own address while it is open.
  page.body.innerHTML = "";
  showDetails(78, [1, 2]);
  page.body.append(seerr.renderSeasonSeerrControls(78, 1, tvStatus()));
  let release;
  answers["request-options"] = () => new Promise((resolve) => { release = () => resolve(plain({ quota: { known: true, limit: 5, remaining: 3, days: 7 } })); });
  const onShow = press(page.body.querySelector("button"));
  await settle();
  window.location.pathname = "/tvshow/tmdb/78-heat";
  release();
  await onShow;
  assert.deepEqual(ticked(), [1]);
  await dialog().querySelector(".edit-dialog-cancel").click();
  // Without a question to ask, what was pressed still goes out.
  answers["request-options"] = () => plain();
  const pressed = press(pageButton('data-seerr-media-type="movie" data-seerr-media-id="74"'));
  window.location.pathname = "/movies";
  await pressed;
  assert.equal(asked("request").length, 1);
});

test("one press sends nothing when the match changes while the media servers are asked", async () => {
  answers["title-states"] = states({});
  await drawWatchlist([movie(75)]);
  await showAll();
  answers["media-status"] = () => ({ ...movieStatus(), seerr: access("changed-meanwhile") });
  await slot("movie:75").querySelector("button").click();
  await settle();
  assert.deepEqual([state.seerrConnection, asked("request").length], ["changed-meanwhile", 0]);
  assert.match(messages[0][0], /Another account or Seerr connection is open now, so nothing was requested/);
});

test("Discover asks the media servers before it requests a movie", async () => {
  const item = 'data-discover-seerr-request data-discover-media-type="movie" data-discover-tmdb-id="76" data-discover-title="Heat"';
  answers["media-status"] = () => movieStatus({ available: true });
  await press(pageButton(item));
  assert.deepEqual([asked("media-status").length, asked("request").length, messages[0][0]], [1, 0, "You already have this movie, so it was not requested."]);
});

test("a held button gets the focus back, unless the user has gone elsewhere", async () => {
  answers.request = () => ({ ok: false, error: "No." });
  const button = pageButton();
  await press(button);
  await settle();
  assert.equal(document.activeElement, button);
  page.body.append('<input id="search">');
  const pressed = press(button);
  await settle();
  document.getElementById("search").focus();
  await pressed;
  assert.equal(document.activeElement.id, "search");
});

test("getting the focus back never scrolls the page", async (t) => {
  const scrolled = [];
  const focus = MiniElement.prototype.focus;
  t.after(() => { MiniElement.prototype.focus = focus; });
  await drawWatchlist([movie(90)]);
  answers["title-states"] = states({});
  await showAll();
  const button = slot("movie:90").querySelector("button");
  button.focus();
  let calledBack = 0;
  MiniElement.prototype.focus = function track(options) { calledBack += 1; if (!options?.preventScroll) scrolled.push(this.className); return focus.call(this, options); };
  await button.click();
  await settle();
  assert.ok(calledBack > 0);
  assert.deepEqual(scrolled, []);

  // A refusal leaves the same button there, held while it was asked long enough to lose the focus.
  answers["request-options"] = async () => { await settle(); return plain(); };
  answers.request = async () => { await settle(); return { ok: false, error: "No." }; };
  const refused = pageButton();
  document.activeElement = refused;
  await seerr.requestFromSeerrButton(refused);
  await settle();
  assert.deepEqual([document.activeElement === refused, scrolled], [true, []]);

  // And so does a dialog that is closed.
  answers["request-options"] = () => plain({ quota: { known: true, limit: 5, remaining: 2, days: 7 } });
  await seerr.requestFromSeerrButton(refused);
  scrolled.length = 0;
  await dialog().querySelector(".button-ghost").click();
  assert.deepEqual([dialog(), document.activeElement === refused, scrolled], [null, true, []]);
});

test("on the page of a movie the focus stays in the place of the button that was pressed", async () => {
  checkedBefore(77, {});
  answers["media-status"] = () => movieStatus({ requestState: "pending" });
  page.body.append(seerr.renderSeerrRequestPill("movie", 77));
  await press(document.getElementById("seerrRequestContainer").querySelector("button"));
  await settle();
  assert.match(document.getElementById("seerrRequestContainer").text, /^Awaiting approval/);
  assert.equal(document.activeElement, document.getElementById("seerrRequestContainer"));
});

// ── The button on the row of a season ──────────────────────────────────────

const seasonButton = (id, number, extra = "") => `data-seerr-media-type="tv" data-seerr-media-id="${id}" data-seerr-season="${number}" ${extra}`;

test("the button of a season sends it with one press, or opens the season list with only that one ticked", async () => {
  showDetails(81, [0, 1, 2, 3]);
  answers["media-status"] = () => tvStatus();
  await press(pageButton(seasonButton(81, 1)));
  assert.deepEqual([dialog(), asked("request").map(({ body }) => body.seasons)], [null, [[1]]]);

  for (const options of [{ quota: { known: true, limit: 10, remaining: 4, days: 7 } }, { canChoose: true, servers: SERVERS }]) {
    for (const [number, specials] of [[1, false], [2, false], [0, true]]) {
      calls.length = 0;
      answers["request-options"] = () => plain({ ...options, specials });
      await press(pageButton(seasonButton(81, number)));
      assert.deepEqual([asked("request").length, asked("request-options").length, ticked()], [0, 1, [number]]);
      assert.equal(Boolean(dialog().querySelector(".seerr-advanced")), Boolean(options.canChoose));
      await submit().click();
      assert.deepEqual([dialog(), asked("request")[0].body.seasons], [null, [number]]);
      await settle();
    }
  }

  // In 4K, and one that is requested by now.
  answers["media-status"] = () => tvStatus({ seasons: [season(1), season(2, { requestState: "pending" }), season(3)] });
  state.seerrMediaStatusCache.clear();
  await press(pageButton(seasonButton(81, 2, 'data-seerr-request-4k="true"')));
  assert.match(dialog().text, /Request 4K seasons/);
  assert.deepEqual(ticked(), [2]);
  await press(pageButton(seasonButton(81, 2)));
  assert.deepEqual(ticked(), [], "nothing else is ticked in its place");
  // The page can have a season that TMDB does not list.
  await press(pageButton(seasonButton(81, 9)));
  assert.deepEqual(ticked(), [9]);
});

test("the focus goes back to the row of the season when it was drawn anew", async () => {
  showDetails(82, [1, 2]);
  answers["media-status"] = () => tvStatus();
  answers["request-options"] = () => plain({ quota: { known: true, limit: 10, remaining: 4, days: 7 } });
  page.body.append(seerr.renderSeasonSeerrControls(82, 1, tvStatus()));
  const row = () => page.body.querySelector(".season-request-controls");
  await press(row().querySelector("button"));
  row().outerHTML = seerr.renderSeasonSeerrControls(82, 1, tvStatus({ seasons: [season(1, { requestState: "pending" })] }));
  await dialog().querySelector(".edit-dialog-cancel").click();
  assert.deepEqual([document.activeElement, document.activeElement.getAttribute("tabindex")], [row(), "-1"]);
});

test("tags that Seerr would add are not made up when they are not known", async () => {
  answers["request-options"] = () => plain({ canChoose: true, servers: SERVERS });
  answers["server-choices"] = () => ({ ...CHOICES, defaults: { profileId: 0, folder: "", tags: null } });
  const open = async (id) => {
    await press(pageButton(`data-seerr-media-type="movie" data-seerr-media-id="${id}"`));
    const details = dialog().querySelector(".seerr-advanced");
    details.open = true;
    await details.fire("toggle");
    await settle();
    return details;
  };
  const details = await open(83);
  assert.match(details.text, /Quality profile Left to Seerr Any HD Root folder Left to Seerr \/a \/b Tags Plekt could not read which tags Seerr adds/);
  await submit().click();
  assert.equal("choices" in asked("request")[0].body, false);
  (await open(84)).querySelector(".seerr-advanced-tag-box").checked = true;
  await submit().click();
  assert.deepEqual(asked("request")[1].body.choices, { serverId: 0, tags: [1] });
});
