// Check my library in the browser: what it shows for nothing found, one or
// several problems and a failed check, and that links open the right result.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

const index = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

function fakeElement(id = "") {
  const classes = new Set();
  const element = {
    id, dataset: {}, listeners: {}, textContent: "", innerHTML: "", className: "", disabled: false, open: false,
    classList: {
      add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
    },
    addEventListener(type, handler) { this.listeners[type] = handler; },
    children: new Map(),
    querySelector(selector) {
      if (!this.children.has(selector)) this.children.set(selector, fakeElement());
      return this.children.get(selector);
    },
    querySelectorAll: () => [],
  };
  return element;
}

const elements = new Map();
const byId = (id) => {
  if (!elements.has(id)) elements.set(id, fakeElement(id));
  return elements.get(id);
};
globalThis.document.getElementById = byId;
const { LIBRARY_CHECKS, checkSummary, initLibraryCheck, outcomeState, recheckLibraryItem, runLibraryCheck } = await import("../public/modules/tools-library-check.js");

const clear = { fix: 0, look: 0, status: "" };
const summary = () => byId("libraryCheckSummary").textContent;
const message = (boxId) => byId(boxId).querySelector("[data-check-message]");
const states = () => LIBRARY_CHECKS.map(({ id }) => byId(id).dataset.checkState);

function useScans(scans = {}) {
  elements.clear();
  const order = [];
  initLibraryCheck({}, { checkList: LIBRARY_CHECKS.map((check) => ({ ...check, scan: async () => {
    order.push(check.id);
    return scans[check.id] ? scans[check.id]() : { ...clear };
  } })) });
  return order;
}

test("nothing found: every check runs in order and the page says so", async () => {
  const order = useScans();
  await runLibraryCheck();
  assert.deepEqual(order, LIBRARY_CHECKS.map(({ id }) => id));
  assert.equal(summary(), "No problems found.");
  assert.deepEqual(new Set(states()), new Set(["clear"]));
  assert.equal(byId("libraryCheckButton").disabled, false);
});

test("one and several problems are counted, and only they are listed", async () => {
  useScans({ "episode-title-gap-fix": () => ({ fix: 40, look: 0, status: "40 missing" }) });
  await runLibraryCheck();
  assert.equal(summary(), "1 problem found that Plekt can help fix.");
  assert.deepEqual(states(), ["clear", "clear", "fix", "clear", "clear", "clear", "clear"]);

  useScans({
    "remove-duplicate-watches": () => ({ fix: 3, look: 0, status: "3 to remove" }),
    "split-episode-repair": () => ({ fix: 2, look: 1, status: "2 watches in 1 show" }),
    "identity-repair": () => ({ fix: 0, look: 4, status: "4 to look at" }),
  });
  await runLibraryCheck();
  assert.equal(summary(), "2 problems found that Plekt can help fix. 1 result to look at yourself.");
  assert.deepEqual(states(), ["clear", "fix", "clear", "clear", "fix", "look", "clear"]);
});

test("a failed check is named, the others still finish, and it never says no problems", async () => {
  const order = useScans({ "remove-duplicate-watches": () => { throw new Error("HTTP 500"); } });
  await runLibraryCheck();
  assert.equal(order.length, LIBRARY_CHECKS.length);
  assert.equal(summary(), "The checks that finished found nothing. Not fully checked: Duplicate watches. Run the check again to retry.");
  assert.equal(states()[1], "failed");
  assert.match(byId("remove-duplicate-watches").querySelector("[data-check-error]").textContent, /HTTP 500/);
  for (const outcome of [{ error: "x" }, { fix: 1, error: "x" }, { look: 1, error: "x" }]) {
    assert.doesNotMatch(checkSummary([{ name: "A", outcome }, { name: "B", outcome: clear }]).text, /No problems/);
  }
});

test("an offline server is an unfinished check, but one with no libraries chosen is not", async () => {
  const { scanSplitEpisodes } = await import("../public/modules/tools-split-episode-repair.js");
  const audit = (serverErrors) => ({ shows: [], skipped: [], runs: [], totals: { rows: 0 }, serverErrors });
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json(audit([{ server: "emby", error: "offline" }]));
    assert.equal(outcomeState(await scanSplitEpisodes()), "failed");
    globalThis.fetch = async () => Response.json(audit([{ server: "emby", error: "No monitored", noLibraries: true }]));
    assert.equal(outcomeState(await scanSplitEpisodes()), "clear");
  } finally {
    globalThis.fetch = previous;
  }
});

test("opening a result from a link checks only that result, before or after the module loads", async () => {
  const order = useScans();
  const box = byId("playstate-aliases");
  box.open = true;
  box.listeners.toggle();
  box.listeners.toggle();
  await recheckLibraryItem("playstate-aliases");
  assert.deepEqual(order, ["playstate-aliases"]);
  assert.match(summary(), /^Only checked: Episodes not linked to a show\./);

  elements.clear();
  byId("split-episode-repair").open = true;
  const early = [];
  initLibraryCheck({}, { checkList: LIBRARY_CHECKS.map((check) => ({ ...check, scan: async () => { early.push(check.id); return clear; } })) });
  await recheckLibraryItem("split-episode-repair");
  assert.deepEqual(early, ["split-episode-repair"]);
});

test("every fix asks first, with the count taken at that moment", async () => {
  elements.clear();
  const posts = [];
  const asked = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (path, options = {}) => {
    if (options.method === "POST") posts.push(path);
    return Response.json({ removable_count: 7, removable: 5, removableIds: ["a", "b", "c", "d", "e"] });
  };
  try {
    initLibraryCheck({ showConfirmModal: (message) => asked.push(message) }, { checkList: [] });
    for (const id of ["phantomRepairButton", "duplicateWatchMovieButton"]) {
      byId(id).listeners.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    globalThis.fetch = previous;
  }
  assert.match(asked[0], /^Remove 7 suspicious watches from Plekt\?/);
  assert.match(asked[1], /^Remove 5 false film watches\?/);
  assert.match(asked[1], /tracked rewatches, watches you added and real plays are kept/);
  assert.deepEqual(posts, [], "nothing is changed until the user confirms");
});

test("a possible rewatch is listed with its own Remove button, which removes only that watch", async () => {
  elements.clear();
  const sent = [];
  let confirm = null;
  const previous = globalThis.fetch;
  const rows = [{ id: "again", title: "Stalker", source: "trakt_import", watchedAt: "2025-06-05T20:00:00.000Z", oldestWatchedAt: "2025-03-03T20:00:00.000Z" }];
  globalThis.fetch = async (path, options = {}) => {
    if (options.method === "POST") { sent.push([path, JSON.parse(options.body)]); return Response.json({ ok: true }); }
    return Response.json(path.endsWith("movie") ? { removable: 0, review: 1, reviewRows: rows } : { removable: 0, review: 0 });
  };
  try {
    initLibraryCheck({ showConfirmModal: (message, approve) => { confirm = { message, approve }; } }, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "remove-duplicate-watches") });
    await runLibraryCheck();
    assert.equal(byId("remove-duplicate-watches").dataset.checkState, "look");
    assert.match(byId("duplicateWatchList").innerHTML, /data-watch="again"/);
    assert.ok(byId("duplicateWatchMovieButton").classList.contains("hidden"), "nothing can be removed together");
    byId("duplicateWatchList").listeners.click({ target: { closest: () => ({ dataset: { watch: "again", rowAction: "remove" } }) } });
    assert.match(confirm.message, /cannot tell whether this was a real rewatch/);
    assert.deepEqual(sent, []);
    await confirm.approve();
  } finally {
    globalThis.fetch = previous;
  }
  assert.deepEqual(sent, [["/api/duplicate-watch-cleanup", { mediaType: "movie", ids: ["again"], listed: "review" }]]);
});

test("Keep this and its undo ask nothing, act on that watch only and check again", async () => {
  elements.clear();
  const sent = [];
  let kept = false;
  const previous = globalThis.fetch;
  const rows = [{ id: "again", title: "Stalker", source: "trakt_import", watchedAt: "2025-06-05T20:00:00.000Z", oldestWatchedAt: "2025-03-03T20:00:00.000Z" }];
  globalThis.fetch = async (path, options = {}) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      sent.push([path, body]);
      kept = body.keep;
      return Response.json({ ok: true });
    }
    const film = path.endsWith("movie");
    return Response.json({ removable: 0, review: film && !kept ? 1 : 0, reviewRows: film && !kept ? rows : [], keptRows: film && kept ? rows : [] });
  };
  const click = async (listId, repeatAction) => {
    byId(listId).listeners.click({ target: { closest: () => ({ dataset: { watch: "again", rowAction: repeatAction } }) } });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    initLibraryCheck({ showConfirmModal: () => assert.fail("nothing is deleted, so nothing to confirm") }, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "remove-duplicate-watches") });
    await runLibraryCheck();
    assert.match(byId("duplicateWatchList").innerHTML, /data-row-action="keep"[^>]*>Keep this</);
    assert.match(byId("duplicateWatchList").innerHTML, /\(Trakt import\)/, "an import is not called Plex");
    assert.match(byId("duplicateWatchKept").innerHTML, /No kept watches/);
    await click("duplicateWatchList", "keep");
    assert.equal(byId("remove-duplicate-watches").dataset.checkState, "clear");
    assert.match(message("remove-duplicate-watches").textContent, /^Kept the /);
    assert.doesNotMatch(byId("duplicateWatchList").innerHTML, /data-watch="again"/, "the check ran again");
    assert.match(byId("duplicateWatchKept").innerHTML, /data-watch="again"/);
    await click("duplicateWatchKept", "restore");
    assert.match(message("libraryCheckHistory").textContent, /^Restored the /);
    assert.ok(message("remove-duplicate-watches").classList.contains("hidden"), "the old Kept message goes");
    assert.equal(byId("remove-duplicate-watches").dataset.checkState, "look");
  } finally {
    globalThis.fetch = previous;
  }
  assert.deepEqual(sent, [true, false].map((keep) => ["/api/duplicate-watch-keep", { mediaType: "movie", id: "again", keep }]));
});

test("the season window offers only what the server judges to be false", () => {
  const source = fs.readFileSync(new URL("../public/modules/edit-watch-dates.js", import.meta.url), "utf8");
  assert.match(source, /scanRepeatWatches\("episode"\)/);
  assert.match(source, /removeRepeatWatches\("episode", removableIds\)/);
  assert.doesNotMatch(source, /delete-watch-dates/, "the unguarded bulk delete is no longer used here");
});

test("the episode buttons never double as show links", () => {
  const source = fs.readFileSync(new URL("../public/modules/tools-playstate-aliases.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /data-show-key="/, "media-detail-events.js opens the show page for data-show-key");
});

test("each result keeps its old link, its own fix and the rewatch note before the button", () => {
  const start = index.indexOf('id="databaseRepairsContent"');
  const content = index.slice(start, index.indexOf('class="settings-row-help"', start));
  for (const { id } of LIBRARY_CHECKS) assert.ok(content.includes(`<details id="${id}" class="sync-tool-details library-check-result">`), id);
  for (const id of ["phantomRepairButton", "duplicateWatchTvButton", "duplicateWatchMovieButton", "episodeTitleBackfillButton", "splitEpisodeRepairButton", "identityRepairApplyButton"]) {
    assert.match(content, new RegExp(`id="${id}" class="[^"]*hidden`), `${id} waits for a result`);
  }
  assert.ok(content.indexOf("duplicateWatchReviewNote") > 0 && content.indexOf("duplicateWatchReviewNote") < content.indexOf("duplicateWatchTvButton"));
  const history = content.slice(content.indexOf('id="libraryCheckHistory"'));
  assert.ok(history.includes('id="splitEpisodeRuns"') && history.includes('id="playstateAliasDismissed"') && history.includes('id="duplicateWatchKept"'));
  assert.doesNotMatch(content.match(/<details id="libraryCheckHistory"[^>]*>/)[0], /library-check-result/, "undo and restore are always shown");
});

test("removed watches: nothing is ticked, and the empty and all-restored states say so", async () => {
  const { scanLostWatches } = await import("../public/modules/tools-lost-watches.js?v=2.8.0.0.7");
  const realFetch = globalThis.fetch;
  const answer = (body) => { globalThis.fetch = async () => ({ ok: true, json: async () => body }); };
  elements.clear();
  try {
    const coveredFrom = Date.parse("2026-10-01T12:00:00Z");
    answer({ ok: true, total: 1, restored: 0, coveredFrom, rows: [{ id: "a", title: "<Брат> - S01E02", showTitle: "<Брат>", season: 1, episode: 2,
      watchedAt: "2026-11-02T12:00:00Z", source: "jellyfin", removedAt: coveredFrom, removedWith: "Тайна" }] });
    assert.deepEqual(await scanLostWatches(), { fix: 1, look: 0, status: "1 removed", error: "" });
    const html = byId("lostWatchList").innerHTML;
    assert.ok(html.includes("&lt;Брат&gt; S01E02"));
    assert.match(html, /from Jellyfin/);
    assert.match(html, /when you marked Тайна unwatched/);
    assert.doesNotMatch(html, /checked/);
    assert.equal(byId("lostWatchRestoreButton").disabled, true);
    assert.equal(byId("lostWatchRestoreButton").textContent, "Restore selected (0)");
    assert.match(byId("lostWatchIntro").textContent, /Nothing is sent to your apps or trackers\. The log covers removals since /);

    answer({ ok: true, total: 0, restored: 0, coveredFrom, rows: [] });
    assert.equal((await scanLostWatches()).fix, 0);
    assert.match(byId("lostWatchIntro").textContent, /^No removed watches found\. Plekt can only check removals since /);
    answer({ ok: true, total: 0, restored: 2, coveredFrom, rows: [] });
    await scanLostWatches();
    assert.equal(byId("lostWatchIntro").textContent, "All listed watches are restored.");
  } finally {
    globalThis.fetch = realFetch;
  }
});

const { rowHtml, titleLink } = await import("../public/modules/tools-library-rows.js");

test("a row title links to the show of an episode or to the film", () => {
  const show = titleLink("Dark", { media_type: "episode", show_tmdb_id: "70523", show_tvdb_id: null }, "Dark S01E02");
  assert.equal(show.href, "/tvshow/tmdb/70523-dark");
  assert.equal(titleLink("Dark", { media_type: "episode" }).href, "/tvshow/dark");
  assert.equal(titleLink("Heat", { media_type: "movie", tmdb_id: "949" }).href, "/movie/tmdb/949-heat");
  assert.equal(titleLink("Dune", null).href, "/movie/dune");
  assert.equal(titleLink("", null), null);
  const html = rowHtml("Dark S01E02", "detail", "", show);
  assert.ok(html.includes('<a href="/tvshow/tmdb/70523-dark" data-media-card-href="/tvshow/tmdb/70523-dark"'));
  assert.ok(html.includes('aria-label="Dark S01E02: open the show page">Dark S01E02</a>'));
  assert.ok(!rowHtml("Dark", "detail").includes("<a "));
});

const { initWatchRepairTools, scanSuspiciousWatches, watchKindLabel } = await import("../public/modules/tools-watch-repairs.js");

test("a suspicious watch shows its kind in the row and in the Remove question", async () => {
  assert.equal(watchKindLabel({ kind: "synced", source: "plex" }), "Synced from Plex");
  assert.equal(watchKindLabel({ kind: "flag", source: "emby" }), "Marked watched, not played");
  assert.equal(watchKindLabel({ kind: "duplicate", source: "emby" }), "Duplicate of a synced watch");
  elements.clear();
  const row = { id: "w", title: "Heat", watched_at: "2025-03-02T10:00:00.000Z", source: "manual", kind: "hand" };
  const replies = {
    "/api/phantom-watch-audit": { removable_count: 1, removable_rows: [row] },
    "/api/phantom-watch-remove": { outcome: "watched", other_watched_at: "2025-03-01T10:00:00.000Z" },
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = async (path) => ({ ok: true, json: async () => replies[path] });
  try {
    let question = "";
    initWatchRepairTools({ showConfirmModal: (text) => { question = text; } });
    await scanSuspiciousWatches();
    assert.ok(byId("phantomAuditList").innerHTML.includes("Added by hand. "));
    const button = { dataset: { rowAction: "remove", watch: "w" } };
    byId("phantomAuditList").listeners.click({ target: { closest: () => button } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(question.includes("Kind of watch: Added by hand."), question);
    assert.ok(question.includes("stays watched") && !question.includes("only watch"), question);
  } finally {
    globalThis.fetch = fetched;
  }
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("no result of Check my library writes to a terminal box", () => {
  const start = index.indexOf('id="databaseRepairsContent"');
  const content = index.slice(start, index.indexOf('class="settings-row-help"', start));
  assert.doesNotMatch(content, /compact-terminal|import-terminal/);
  assert.doesNotMatch(content, /libraryCheckNotice/);
  const boxes = [...LIBRARY_CHECKS.map(({ id }) => id), "libraryCheckHistory"];
  for (const [position, id] of boxes.entries()) {
    const from = content.indexOf(`<details id="${id}"`);
    const box = content.slice(from, position + 1 < boxes.length ? content.indexOf(`<details id="${boxes[position + 1]}"`) : content.length);
    assert.equal(box.split("data-check-message").length, 2, `${id} has one message line`);
    const line = box.indexOf("data-check-message");
    const buttons = box.search(/<div [^>]*class="settings-actions/);
    assert.ok(line > box.indexOf('class="playstate-alias-list') && (buttons < 0 || line < buttons), `${id}: under the list, above the buttons`);
  }
  for (const name of ["library-check", "library-rows", "watch-repairs", "duplicates", "identity-repair", "lost-watches", "playstate-aliases", "split-episode-repair"]) {
    const source = fs.readFileSync(new URL(`../public/modules/tools-${name}.js`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /compact-terminal|showResult|_setMessage|byId\("\w+Log"\)/, name);
  }
  assert.match(content, /id="phantomRemoveAllButton" class="button-danger[^"]*hidden" type="button" aria-label="Remove all listed suspicious watches"/);
  assert.match(content, /id="duplicateRemoveAllButton" class="button-danger[^"]*hidden" type="button" aria-label="Remove all listed duplicate TV and film watches"/);
});

test("Remove all suspicious watches names each kind and the outcome, then checks again", async () => {
  elements.clear();
  const rows = [{ id: "a", title: "Heat", kind: "hand", source: "manual" }, { id: "b", title: "Up", kind: "synced", source: "plex" }, { id: "c", title: "Ran", kind: "hand", source: "manual" }];
  let listed = rows;
  let confirm = null;
  const sent = [];
  const shown = [];
  const fetched = globalThis.fetch;
  globalThis.fetch = async (path, options = {}) => {
    if (path === "/api/phantom-watch-audit") return Response.json({ removable_count: listed.length, removable_rows: listed });
    const body = JSON.parse(options.body);
    sent.push([path, body]);
    if (body.preview) return Response.json({ rows, unwatched: ["c"] });
    listed = [];
    return Response.json({ removed: 3, unwatched: 1, skipped: 0 });
  };
  try {
    initLibraryCheck({ showConfirmModal: (message, approve) => { confirm = { message, approve }; }, setMessage: (text) => shown.push(text) }, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "phantom-watch-audit") });
    await runLibraryCheck();
    assert.ok(!byId("phantomRemoveAllButton").classList.contains("hidden"));
    byId("phantomRemoveAllButton").listeners.click();
    await settle();
    assert.match(confirm.message, /^Remove all 3 listed suspicious watches\?/);
    assert.match(confirm.message, /Added by hand: 2\nSynced from Plex: 1/);
    assert.match(confirm.message, /2 watches: the title stays watched\. 1 watch: no other watch of the title is left, so it becomes unwatched in Plekt and in every connected app\./);
    assert.equal(sent.length, 1, "nothing is removed before the answer");
    await confirm.approve();
  } finally {
    globalThis.fetch = fetched;
  }
  assert.deepEqual(sent[1], ["/api/phantom-watch-remove-all", { ids: ["a", "b", "c"], unwatched: ["c"] }]);
  assert.match(message("phantom-watch-audit").textContent, /^Removed 3 suspicious watches\./);
  assert.equal(message("phantom-watch-audit").dataset.tone, "ready", "it stays after the check ran again");
  assert.deepEqual(shown, [], "not on the app's message line");
  assert.equal(byId("phantom-watch-audit").dataset.checkState, "clear", "the check ran again");
  assert.equal(byId("phantomAuditList").innerHTML, "");
  assert.ok(byId("phantomRemoveAllButton").classList.contains("hidden"));
});

test("Remove all duplicate watches counts TV and films in one question", async () => {
  elements.clear();
  const row = (id, title) => ({ id, title, watchedAt: "2025-06-05T20:00:00.000Z", oldestWatchedAt: "2025-03-03T20:00:00.000Z" });
  const scans = { episode: { removableRows: [row("e1", "Dark")], removable: 1, reviewRows: [row("e2", "Dark")], review: 1 }, movie: { removable: 0, reviewRows: [row("m1", "Up")], review: 1 } };
  let confirm = null;
  const sent = [];
  const fetched = globalThis.fetch;
  globalThis.fetch = async (path, options = {}) => {
    const type = path.endsWith("episode") ? "episode" : "movie";
    if (!options.method) return Response.json(scans[type]);
    const body = JSON.parse(options.body);
    sent.push([path, body]);
    scans[body.mediaType] = {};
    if (body.mediaType === "movie") return Response.json({ error: "busy" }, { status: 500 });
    return Response.json({ removed: 2, skipped: 0 });
  };
  try {
    initLibraryCheck({ showConfirmModal: (message, approve) => { confirm = { message, approve }; } }, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "remove-duplicate-watches") });
    await runLibraryCheck();
    byId("duplicateRemoveAllButton").listeners.click();
    await settle();
    assert.match(confirm.message, /^Remove all 3 listed duplicate watches\?\n\nTV: 2\nFilms: 1\n/);
    assert.match(confirm.message, /every title stays watched/);
    assert.deepEqual(sent, []);
    await confirm.approve();
  } finally {
    globalThis.fetch = fetched;
  }
  assert.deepEqual(sent, [["episode", ["e1", "e2"]], ["movie", ["m1"]]].map(([mediaType, ids]) => ["/api/duplicate-watch-cleanup", { mediaType, ids, listed: "all" }]));
  assert.equal(message("remove-duplicate-watches").textContent, "Removed 2 TV watches. Removing film watches failed: busy");
  assert.equal(message("remove-duplicate-watches").dataset.tone, "error");
  assert.equal(byId("remove-duplicate-watches").dataset.checkState, "clear", "the check ran again");
});

test("Remove all draws a stale list again, so it matches the question's count", async () => {
  elements.clear();
  const rows = ["a", "b", "c"].map((id) => ({ id, title: `Film ${id}`, kind: "synced", source: "plex" }));
  let listed = rows;
  let question = "";
  const fetched = globalThis.fetch;
  globalThis.fetch = async (path) => (path === "/api/phantom-watch-audit"
    ? Response.json({ removable_count: listed.length, removable_rows: listed })
    : Response.json({ rows: listed.map(({ id }) => ({ id, kind: "synced", source: "plex" })), unwatched: [] }));
  const shown = () => (byId("phantomAuditList").innerHTML.match(/data-row-action="remove"/g) || []).length;
  try {
    initLibraryCheck({ showConfirmModal: (message) => { question = message; } }, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "phantom-watch-audit") });
    await runLibraryCheck();
    assert.equal(shown(), 3);
    listed = rows.slice(0, 2); // removed from another window
    byId("phantomRemoveAllButton").listeners.click();
    await settle();
  } finally {
    globalThis.fetch = fetched;
  }
  assert.match(question, /^Remove all 2 listed suspicious watches\?/);
  assert.equal(shown(), 2, "the list behind the question has the same rows");
  assert.match(message("phantom-watch-audit").textContent, /^The list had changed since it was shown/);
});

test("a result message comes on screen, also after the list is drawn again, and a visible one is left alone", async () => {
  const row = { id: "w", title: "Heat", kind: "synced", source: "plex" };
  const click = { target: { closest: () => ({ dataset: { watch: "w", rowAction: "keep" } }) } };
  const fetched = globalThis.fetch;
  const height = globalThis.window.innerHeight;
  globalThis.window.innerHeight = 800;
  // Where the line sits after Keep, and where the redrawn list leaves it.
  const run = async (afterAction, afterRefresh) => {
    elements.clear();
    let top = 0;
    let kept = false;
    const scrolls = [];
    const line = message("phantom-watch-audit");
    line.getBoundingClientRect = () => ({ top, bottom: top + 20, height: 20 });
    line.scrollIntoView = (options) => { scrolls.push(options.block); top = 390; };
    globalThis.fetch = async (path, options = {}) => {
      if (options.method === "POST") { kept = true; top = afterAction; return Response.json({ ok: true }); }
      if (kept) top = afterRefresh;
      return Response.json({ removable_count: 1, removable_rows: [row] });
    };
    initLibraryCheck({}, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "phantom-watch-audit") });
    await runLibraryCheck();
    byId("phantomAuditList").listeners.click(click);
    await settle();
    return scrolls;
  };
  try {
    assert.deepEqual(await run(900, 950), ["center", "center"], "below the screen, then moved off again by the refresh");
    assert.deepEqual(await run(300, 300), [], "already on screen");
    assert.deepEqual(await run(300, -60), ["center"], "only the refresh moved it off");
  } finally {
    globalThis.fetch = fetched;
    globalThis.window.innerHeight = height;
  }
});
