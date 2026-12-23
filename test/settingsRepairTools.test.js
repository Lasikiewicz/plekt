import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

const { elements } = await import("../public/modules/state.js");
const { triggerCronSync, isSyncProgressActive } = await import("../public/modules/sync.js");
const { initPosterFixTool, runPosterFix } = await import("../public/modules/tools-poster-fix.js");
const { initWipeDataTools, loadWipeDataPreview, runWipeData } = await import("../public/modules/tools-wipe-data.js");
const { state } = await import("../public/modules/state.js");
const { renderUpNextSettings, renderSyncTuningCard } = await import("../public/modules/settings-services.js");

const index = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

function fakeElement(...classes) {
  const set = new Set(classes);
  return {
    dataset: {},
    style: {},
    attributes: {},
    textContent: "",
    disabled: false,
    classList: {
      add: (...names) => names.forEach((name) => set.add(name)),
      remove: (...names) => names.forEach((name) => set.delete(name)),
      contains: (name) => set.has(name),
    },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

async function withStubs(stubs, fetchStub, run) {
  const previous = Object.fromEntries(Object.keys(stubs).map((key) => [key, elements[key]]));
  const previousFetch = globalThis.fetch;
  Object.assign(elements, stubs);
  globalThis.fetch = fetchStub;
  try {
    await run();
  } finally {
    Object.assign(elements, previous);
    globalThis.fetch = previousFetch;
  }
}

function repairStubs() {
  return {
    runCronSyncButton: Object.assign(fakeElement(), { textContent: "Run" }),
    recentRepairActivity: fakeElement("hidden"),
    recentRepairLog: fakeElement(),
    syncProgress: fakeElement("hidden"),
    syncProgressLabel: fakeElement(),
    syncProgressMeta: fakeElement(),
    syncProgressTrack: fakeElement(),
    syncProgressFill: fakeElement(),
  };
}

test("the recent-item repair shows its progress and log in its own box", () => {
  const box = index.slice(index.indexOf('id="syncToolsRepairDetails"'));
  const ownMarkup = box.slice(0, box.indexOf("</details>"));
  for (const id of ["runCronSyncButton", "recentRepairActivity", "syncProgress", "recentRepairLog"]) {
    assert.ok(ownMarkup.includes(`id="${id}"`), `${id} belongs in the recent-item repair box`);
  }
});

test("a successful recent-item repair reveals its progress and result", async () => {
  const stubs = repairStubs();
  const body = 'Checking Plex recently watched\nRESULT: {"success":true,"sessions":1,"completions":2,"cached":3}\n';
  await withStubs(stubs, async () => new Response(body), async () => {
    await triggerCronSync();
    assert.equal(stubs.recentRepairActivity.classList.contains("hidden"), false);
    assert.equal(stubs.syncProgress.classList.contains("hidden"), false);
    assert.equal(stubs.syncProgress.dataset.status, "complete");
    assert.match(stubs.recentRepairLog.textContent, /Checking Plex recently watched/);
    assert.match(stubs.recentRepairLog.textContent, /SUCCESS: .*completions: 2/);
    assert.equal(stubs.runCronSyncButton.disabled, false);
    assert.equal(isSyncProgressActive(), false);
  });
});

test("a failed recent-item repair reveals the error in its own box", async () => {
  const stubs = repairStubs();
  await withStubs(stubs, async () => new Response("", { status: 500 }), async () => {
    await triggerCronSync();
    assert.equal(stubs.recentRepairActivity.classList.contains("hidden"), false);
    assert.equal(stubs.syncProgress.dataset.status, "error");
    assert.match(stubs.recentRepairLog.textContent, /ERROR: .*500/);
    assert.equal(stubs.runCronSyncButton.disabled, false);
  });
});

async function runPosterTool(responses) {
  initPosterFixTool({ wait: async () => {} });
  const requests = [];
  const items = [];
  const stubs = {
    posterFixButton: fakeElement(),
    posterFixStatus: fakeElement(),
    posterFixLog: fakeElement("hidden"),
    posterFixResults: Object.assign(fakeElement("hidden"), { replaceChildren() { items.length = 0; }, append(item) { items.push(item.textContent); } }),
  };
  document.createElement = () => fakeElement();
  let results;
  await withStubs(stubs, async (url, options = {}) => {
    requests.push({ url, body: options.body ? JSON.parse(options.body) : null });
    return responses(url, requests.filter((request) => request.url === url).length);
  }, async () => { results = await runPosterFix(); });
  assert.equal(stubs.posterFixButton.disabled, false);
  return { requests, items, results, status: stubs.posterFixStatus };
}

test("Fix missing posters runs both parts to the end and reports both", async () => {
  const { requests, items, status } = await runPosterTool((url, nth) => {
    if (url === "/api/admin-fix-history") return Response.json(nth === 1 ? { converted: 2, backfilled: 1, retyped: 0 } : nth === 2 ? { retyped: 4 } : {});
    if (url === "/api/admin-backfill-status") return Response.json({ remaining: nth === 1 ? 5 : 0 });
    // The first batch finds nothing, but checking it still made progress.
    return Response.json(nth === 1 ? { tried: 100, backfilled: 0 } : { tried: 5, backfilled: 3 });
  });
  assert.equal(requests.filter((request) => request.url === "/api/admin-fix-history").length, 3, "media types alone count as progress");
  assert.deepEqual(requests.filter((request) => request.url === "/api/admin-backfill-trakt").map((request) => request.body), [{ limit: 100 }, { limit: 100 }]);
  assert.deepEqual(items, ["Recent history: 3 posters and 4 media types filled in", "Imported Trakt watches: 3 posters found for 105 watches checked"]);
  assert.equal(status.textContent, "Done");
});

test("Fix missing posters waits out the server's request limit instead of failing", async () => {
  const { items, status } = await runPosterTool((url, nth) => {
    if (url === "/api/admin-fix-history" && nth === 2) return Response.json({ error: "Too many requests" }, { status: 429, headers: { "Retry-After": "20" } });
    if (url === "/api/admin-fix-history") return Response.json(nth === 4 ? {} : { backfilled: 5 });
    return Response.json({ tried: 0 });
  });
  assert.equal(items[0], "Recent history: 10 posters and 0 media types filled in");
  assert.equal(status.textContent, "Done");

  const alwaysLimited = await runPosterTool(() => new Response("", { status: 429 }));
  assert.match(alwaysLimited.items[0], /Failed: Request failed with 429/);
  assert.equal(alwaysLimited.requests.length, 10, "each part gives up after a bounded number of waits");
});

test("Fix missing posters names the part that failed and still runs the other", async () => {
  const historyFails = await runPosterTool((url) => (url === "/api/admin-fix-history"
    ? Response.json({ error: "database is locked" }, { status: 500 })
    : Response.json({ tried: 0, backfilled: 0 })));
  assert.deepEqual(historyFails.results.map((result) => result.ok), [false, true]);
  assert.match(historyFails.items[0], /Recent history: Failed: database is locked/);
  assert.equal(historyFails.status.textContent, "Recent history failed");

  const traktFails = await runPosterTool((url) => (url === "/api/admin-fix-history"
    ? Response.json({})
    : Response.json({ error: "TMDB API Key is not configured in Settings" }, { status: 400 })));
  assert.deepEqual(traktFails.results.map((result) => result.ok), [true, false]);
  assert.match(traktFails.items[1], /TMDB API Key is not configured/);
  assert.match(traktFails.status.className, /status-error/);
});

async function withDocument(nodes, run) {
  const previous = { querySelector: document.querySelector, querySelectorAll: document.querySelectorAll, getElementById: document.getElementById };
  document.querySelectorAll = () => [];
  document.querySelector = (selector) => nodes[selector] || null;
  document.getElementById = (id) => nodes[`#${id}`] || null;
  try { await run(); } finally { Object.assign(document, previous); }
}

test("the wipe button sends exactly the ticked scopes and needs both confirmations", async () => {
  const button = Object.assign(fakeElement(), { textContent: "Wipe selected data", disabled: true });
  const choices = Object.fromEntries(["history", "watchlist", "logs"].map((scope) => [`[data-wipe-choice="${scope}"]`, { checked: false }]));
  const nodes = { "#wipeTrackedButton": button, "#wipeTrackedStatus": fakeElement(), "#wipeTrackedLog": fakeElement("hidden"), ...choices };
  const posted = [];
  const dialogs = [];
  let approve = true;
  await withDocument(nodes, () => initWipeDataTools({ openConfirmDialog: async (dialog) => { dialogs.push(dialog); return approve || dialogs.length < 2; } }));
  await withDocument(nodes, () => withStubs({}, async (url, options = {}) => {
    if (options.method === "POST") { posted.push(JSON.parse(options.body)); return Response.json({ ok: true, total: 3 }); }
    return Response.json({ scopes: ["history", "watchlist", "logs", "factory"].map((scope) => ({ scope, tables: {}, total: 0, ...(scope === "history" ? { rewatch: { revision: "r1", activeRuns: 0, unresolvedTargets: 0 } } : {}) })) });
  }, async () => {
    await loadWipeDataPreview();
    assert.equal(button.disabled, true, "nothing ticked");
    choices['[data-wipe-choice="history"]'].checked = true;
    choices['[data-wipe-choice="logs"]'].checked = true;
    await loadWipeDataPreview();
    assert.equal(button.disabled, false);

    approve = false;
    await runWipeData("tracked");
    assert.equal(posted.length, 0, "declining the second confirmation sends nothing");

    approve = true;
    dialogs.length = 0;
    await runWipeData("tracked");
    assert.equal(dialogs.length, 2);
    assert.match(dialogs[0].title, /Watch history and sync history and logs/);
    assert.deepEqual(posted, [{ scopes: ["history", "logs"], confirm: "DELETE", rewatchRevision: "r1" }]);
    assert.equal(choices['[data-wipe-choice="history"]'].checked, false, "boxes clear after a wipe");
    assert.equal(button.disabled, true);
  }));
});

// Just enough of a form to render, read and submit the real field markup.
function fakeSettingsForm() {
  let controls = [];
  const rows = {};
  const handlers = {};
  const fields = {
    set innerHTML(html) {
      controls = [...html.matchAll(/<(input|select)[^>]*data-modal-field="(\w+)"[^>]*>/g)].map(([tag, kind, key]) => {
        const body = html.slice(html.indexOf(tag));
        const value = kind === "select" ? body.match(/value="([^"]*)" selected/)?.[1] : tag.match(/ value="([^"]*)"/)?.[1] || "";
        return { type: kind === "select" ? "select-one" : tag.match(/type="(\w+)"/)[1], checked: / checked/.test(tag), value, dataset: { modalField: key } };
      });
      for (const control of controls) rows[control.dataset.modalField] = { classList: { hidden: false, toggle(_, on) { this.hidden = on; } } };
    },
    querySelectorAll: () => controls,
    querySelector: (selector) => (selector.startsWith("[data-field-key") ? rows[selector.match(/"(\w+)"/)[1]] : controls.find((control) => selector.includes(`"${control.dataset.modalField}"`))),
    addEventListener() {},
  };
  const form = { dataset: {}, addEventListener: (type, handler) => { handlers[type] = handler; } };
  return { fields, form, rows, submit: () => handlers.submit({ preventDefault() {} }) };
}

test("hidden Up Next custom order keeps its saved value, and each form saves only its own settings", async () => {
  const upNext = fakeSettingsForm();
  const rules = fakeSettingsForm();
  const previousConfig = state.savedConfig;
  state.savedConfig = { upNextSync: { enabled: true, sort: "newly_aired", partWatchedFirst: true, customFallbackSort: "oldest_unwatched" }, tuning: { watchedThresholdPercent: { value: 85, default: 90, min: 50, max: 100, overridden: true }, auditRetentionDays: { value: 45, default: 30, min: 0, max: 3650, overridden: true } } };
  const posted = [];
  await withDocument({ "#upNextFields": upNext.fields, "#upNextSettingsForm": upNext.form, "#syncTuningFields": rules.fields, "#syncTuningForm": rules.form }, () => withStubs({}, async (url, options = {}) => {
    posted.push(JSON.parse(options.body));
    return Response.json({ error: "stop here" }, { status: 500 });
  }, async () => {
    renderUpNextSettings();
    renderSyncTuningCard();
    assert.equal(upNext.rows.upNextCustomFallback.classList.hidden, true);
    await upNext.submit();
    await rules.submit();
    state.savedConfig = { upNextSync: { ...state.savedConfig.upNextSync, sort: "custom" } };
    renderUpNextSettings();
    assert.equal(upNext.rows.upNextCustomFallback.classList.hidden, false);
  }));
  state.savedConfig = previousConfig;
  assert.deepEqual(posted[0], { upNextSync: { enabled: true, sort: "newly_aired", partWatchedFirst: true, customFallbackSort: "oldest_unwatched" } });
  assert.deepEqual(Object.keys(posted[1]), ["tuning"]);
  assert.equal(posted[1].tuning.watchedThresholdPercent, 85);
  assert.equal(posted[1].tuning.outboundTimeoutSec, null, "a field left on its default stays on its default");
  assert.equal(posted[1].tuning.auditRetentionDays, 45, "a value hidden by Show advanced settings is still sent");
});

test("the unreachable library Force Sync buttons are gone and the title-level one stays", () => {
  assert.doesNotMatch(index, /id="(?:previewForceSyncButton|forceSyncButton|stopSyncButton)"/);
  const detail = fs.readFileSync(new URL("../public/modules/media-detail-events.js", import.meta.url), "utf8");
  assert.match(detail, /\[data-media-force-sync\]/);
});

test("the Trakt note points to the Plex server's own settings", () => {
  const note = index.match(/id="traktSyncPolicyNote"[^]*?<\/p>/)[0];
  assert.match(note, /Media Servers/);
  assert.doesNotMatch(note, /Sync Tuning/);
});
