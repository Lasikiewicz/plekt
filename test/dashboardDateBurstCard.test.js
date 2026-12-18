import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "./domStubs.js";

const { dateBurstModel, dateBurstHtml, sourceLabel, formatBurstDay } = await import("../public/modules/dashboard-date-burst-card.js?v=2.6.0.0.0");
const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, file), "utf8");

const burst = { id: "silo_import|2026-12-17", source: "silo_import", day: "2026-12-17", count: 27, movies: 6, episodes: 21, sample: [] };

test("the card names the source, the count and the import day", () => {
  const model = dateBurstModel([burst]);
  assert.match(model.message, /^27 watches from Silo are dated 17 Dec 2026, the day they were imported/);
  assert.equal(sourceLabel("simkl_import"), "Simkl");
  assert.equal(sourceLabel("odd_import"), "odd");
  assert.equal(formatBurstDay("2026-12-07"), "7 Dec 2026");
});

test("nothing shows without a burst, and a burst put off with Not now is skipped", () => {
  assert.equal(dateBurstModel([]), null);
  assert.equal(dateBurstModel([burst], new Set([burst.id])), null);
  const second = { ...burst, id: "simkl_import|2026-12-01", source: "simkl_import", count: 12 };
  assert.equal(dateBurstModel([burst, second], new Set([burst.id])).id, second.id);
});

test("the nearby-episode button only appears when the burst has episodes", () => {
  assert.match(dateBurstHtml(dateBurstModel([burst])), /data-date-burst-redate="neighbour_episode"/);
  const moviesOnly = dateBurstHtml(dateBurstModel([{ ...burst, episodes: 0, movies: 27 }]));
  assert.doesNotMatch(moviesOnly, /neighbour_episode/);
  assert.match(moviesOnly, /data-date-burst-redate="release_date"/);
  assert.match(dateBurstHtml(dateBurstModel([burst]), { busy: true }), /disabled/);
});

test("the card is wired into the dashboard, the status start and stop, and the server routes", () => {
  assert.match(read("../public/index.html"), /<article id="dashboardDateBurstCard" class="library-selection-banner welcome-card" aria-live="polite" hidden><\/article>/);
  const indicators = read("../public/modules/status-indicators.js");
  assert.match(indicators, /startDateBurstCard\(\)\.catch/);
  assert.match(indicators, /stopDateBurstCard\(\);/);
  assert.match(read("../server/src/index.js"), /isImportDateBurstPath\(path\)\) return handleImportDateBursts/);
});

test("the result line clears itself a few seconds after a re-date", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { startDateBurstCard, stopDateBurstCard, RESULT_VISIBLE_MS } = await import("../public/modules/dashboard-date-burst-card.js?v=2.6.0.0.0");
  const listeners = {};
  const card = { innerHTML: "", hidden: true, querySelectorAll: () => [], addEventListener: (type, fn) => { listeners[type] = fn; } };
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  globalThis.document = { ...previousDocument, querySelector: (selector) => (selector === "#dashboardDateBurstCard" ? card : null), dispatchEvent: () => true };
  let bursts = [burst];
  globalThis.fetch = async (url, options) => ({
    ok: true,
    json: async () => {
      if (String(url).endsWith("/redate")) { bursts = []; return { ok: true, updated: 27, skipped: 0 }; }
      return { bursts };
    },
  });
  try {
    const { state } = await import("../public/modules/state.js?v=2.6.0.0.0");
    state.token = "t";
    await startDateBurstCard();
    assert.equal(card.hidden, false);
    const button = { dataset: { dateBurstId: burst.id, dateBurstRedate: "release_date" }, disabled: false };
    listeners.click({ target: { closest: (selector) => (selector === "[data-date-burst-redate]" ? button : null) } });
    for (let i = 0; i < 20 && !/Updated 27/.test(card.innerHTML); i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.match(card.innerHTML, /Updated 27 watches\./);
    t.mock.timers.tick(RESULT_VISIBLE_MS);
    for (let i = 0; i < 20 && !card.hidden; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(card.hidden, true);
    assert.equal(card.innerHTML, "");
  } finally {
    stopDateBurstCard();
    globalThis.document = previousDocument;
    globalThis.fetch = previousFetch;
  }
});
