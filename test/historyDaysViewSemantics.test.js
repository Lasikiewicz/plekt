import test from "node:test";
import assert from "node:assert/strict";

const { renderHistoryDayGroups } = await import("../public/modules/history-day-view.js");

const at = (day, hour) => new Date(2026, 4, day, hour, 0, 0).toISOString();
const render = (items) => renderHistoryDayGroups(items, (entry) => `<i data-id="${entry.id}"></i>`);

test("days view puts rows from one calendar day in one group", () => {
  const html = render([
    { id: "a", watched_at: at(10, 8) },
    { id: "b", watched_at: at(10, 21) },
  ]);
  assert.equal((html.match(/<section class="history-day-box"/g) || []).length, 1);
  assert.match(html, /2 items/);
  // newest entry first inside the box
  assert.ok(html.indexOf('data-id="b"') < html.indexOf('data-id="a"'));
});

test("days view makes one group per day, newest day first, regardless of input order", () => {
  const html = render([
    { id: "old", watched_at: at(9, 12) },
    { id: "new", watched_at: at(11, 12) },
    { id: "mid", watched_at: at(10, 12) },
  ]);
  const days = [...html.matchAll(/<section class="history-day-box" data-history-day="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(days, ["2026-05-11", "2026-05-10", "2026-05-09"]);
  assert.ok(html.indexOf('data-id="new"') < html.indexOf('data-id="mid"'));
  assert.ok(html.indexOf('data-id="mid"') < html.indexOf('data-id="old"'));
});
