import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { state } = await import("../public/modules/state.js");
const { renderStatsLeaderboard } = await import("../public/modules/stats.js");

const report = { total: 1000, movieWatches: 200, tvWatches: 800 };

function shares(t, filter, rows, forReport = report) {
  const before = state.statsMediaFilter;
  t.after(() => { state.statsMediaFilter = before; });
  state.statsMediaFilter = filter;
  const container = { innerHTML: "", querySelectorAll: () => [] };
  renderStatsLeaderboard(container, rows, { report: forReport });
  return {
    percent: [...container.innerHTML.matchAll(/<b>([^<]*)% of plays<\/b>/g)].map((match) => match[1]),
    oneIn: container.innerHTML.match(/just over 1 in (\d+)/)?.[1],
  };
}

const show = (title, count) => ({ type: "episode", title, count });
const movie = (title, count) => ({ type: "movie", title, count });

test("leaderboard shares count every play, not only the listed titles", (t) => {
  assert.deepEqual(shares(t, "all", [show("A", 100), show("B", 50)]), { percent: ["10", "5"], oneIn: "10" });
});

test("a media filter compares with the plays of that kind", (t) => {
  assert.deepEqual(shares(t, "movie", [movie("A", 100), movie("B", 20)]), { percent: ["50", "10"], oneIn: "2" });
  assert.deepEqual(shares(t, "episode", [show("A", 200), show("B", 80)]), { percent: ["25", "10"], oneIn: "4" });
});

test("a share too small to round up is not shown as nothing", (t) => {
  assert.deepEqual(
    shares(t, "all", [show("A", 88)], { total: 93815 }),
    { percent: ["under 1"], oneIn: "1066" },
  );
});
