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
  assert.deepEqual(states(), ["clear", "clear", "fix", "clear", "clear", "clear"]);

  useScans({
    "remove-duplicate-watches": () => ({ fix: 3, look: 0, status: "3 to remove" }),
    "split-episode-repair": () => ({ fix: 2, look: 1, status: "2 watches in 1 show" }),
    "identity-repair": () => ({ fix: 0, look: 4, status: "4 to look at" }),
  });
  await runLibraryCheck();
  assert.equal(summary(), "2 problems found that Plekt can help fix. 1 result to look at yourself.");
  assert.deepEqual(states(), ["clear", "fix", "clear", "clear", "fix", "look"]);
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
    assert.match(byId("duplicateWatchList").innerHTML, /data-repeat-watch="again"/);
    assert.ok(byId("duplicateWatchMovieButton").classList.contains("hidden"), "nothing can be removed together");
    byId("duplicateWatchList").listeners.click({ target: { closest: () => ({ dataset: { repeatWatch: "again" } }) } });
    assert.match(confirm.message, /cannot tell whether this was a real rewatch/);
    assert.deepEqual(sent, []);
    await confirm.approve();
  } finally {
    globalThis.fetch = previous;
  }
  assert.deepEqual(sent, [["/api/delete-watch-date", { id: "again" }]]);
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
    byId(listId).listeners.click({ target: { closest: () => ({ dataset: { repeatWatch: "again", repeatAction } }) } });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    initLibraryCheck({ showConfirmModal: () => assert.fail("nothing is deleted, so nothing to confirm") }, { checkList: LIBRARY_CHECKS.filter(({ id }) => id === "remove-duplicate-watches") });
    await runLibraryCheck();
    assert.match(byId("duplicateWatchList").innerHTML, /data-repeat-action="keep"[^>]*>Keep this</);
    assert.match(byId("duplicateWatchList").innerHTML, /\(Trakt import\)/, "an import is not called Plex");
    assert.match(byId("duplicateWatchKept").innerHTML, /No kept watches/);
    await click("duplicateWatchList", "keep");
    assert.equal(byId("remove-duplicate-watches").dataset.checkState, "clear");
    assert.match(byId("duplicateWatchLog").textContent, /^Kept the /);
    assert.match(byId("duplicateWatchKept").innerHTML, /data-repeat-watch="again"/);
    await click("duplicateWatchKept", "restore");
    assert.ok(byId("duplicateWatchLog").classList.contains("hidden"), "the old Kept message goes");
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
