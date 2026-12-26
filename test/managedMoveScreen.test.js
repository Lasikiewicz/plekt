import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { behindRows, offeredServers, placesLine, progressText, questionsOf, renderStage, stageOf, summaryLine, unanswered } from "../public/modules/managed-move-view.js";

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const titles = (values = {}) => ({ done: 0, send: 0, already: 0, part_watched: 0, not_available: 0, not_chosen: 0, changed: 0, ...values });
const summary = (values = {}) => ({ titles: titles({ send: 312, already: 28, not_available: 1 }), leftOut: [{ title: "A", reason: "deleted" }], servers: [], historicalSending: true, revision: "r", ...values });
const move = (values = {}) => ({ id: "m", status: "ready", profileTitle: "Sam", counts: { total: 2 }, recent: [], account: null, run: null, ...values });

test("a saved move opens at the stage it was left at", () => {
  const cases = [
    [{}, "pick"], [{ account: { status: "waiting" } }, "sign-in"], [{ account: { status: "signed_in" } }, "sign-in"], [{ account: { status: "confirmed" } }, "summary"],
    [{ run: { status: "importing", running: true, paused: false } }, "moving"], [{ run: { status: "sent", running: false, paused: true } }, "moving"],
    [{ run: { status: "stopped", paused: true } }, "stopped"], [{ run: { status: "interrupted", paused: true } }, "stopped"],
    [{ account: { status: "confirmed" }, run: { status: "stopped", paused: false } }, "summary"],
    [{ run: { status: "finished" } }, "result"], [{ run: { status: "cancelled" } }, "result"],
  ];
  for (const [values, stage] of cases) assert.equal(stageOf(move(values)), stage, JSON.stringify(values));
});

test("the summary says how many move and how many do not, with the date warning", () => {
  assert.equal(summaryLine(summary()), "312 titles will be marked watched. 2 can't be moved.");
  assert.equal(summaryLine(summary({ titles: titles({ send: 1 }), leftOut: [] })), "1 title will be marked watched.");
  const html = renderStage({ stage: "summary", move: move(), user: "sam", summary: summary() });
  assert.match(html, /28 more are already watched/);
  assert.match(html, /Plex will treat these as watched today/);
  assert.doesNotMatch(html, /data-move-others|data-move-question/);
  assert.doesNotMatch(html.match(/<button[^>]*data-move-action="move"[^>]*>/)[0], /disabled/);
});

test("one tick box covers the other servers, off at first, and only when one can take something", () => {
  const servers = [{ connectionId: "e", serverName: "Emby", titles: 4, error: "" }, { connectionId: "j", serverName: "Jellyfin", titles: 0, error: "" }, { connectionId: "s", serverName: "Silo", titles: 0, error: "x" }];
  assert.deepEqual(offeredServers(summary({ servers })).map((entry) => entry.connectionId), ["e"]);
  const html = renderStage({ stage: "summary", move: move(), user: "sam", summary: summary({ servers }) });
  assert.equal(html.match(/type="checkbox"/g).length, 1);
  assert.doesNotMatch(html, /checked/);
  assert.match(html, /other media servers \(Emby\)/);
  assert.match(html, /Silo could not be read/);
});

test("Move waits for every unclear match; a deleted title is offered once and left out unless accepted", () => {
  const play = (title, watchedAt = "2026-03-12T21:05:00Z") => ({ title, showTitle: "", type: "movie", season: null, episode: null, watchedAt });
  const questions = questionsOf({
    questions: [{ historyKey: "h1", recordId: "r1", plex: play("Two"), plekt: play("Two") }],
    unidentified: [{ historyKey: "h2", ...play("Gone"), suggestion: { recordId: "r2" } }, { historyKey: "h3", ...play("Gone"), suggestion: { recordId: "r2" } }, { historyKey: "h4", ...play("Unknown") }],
  });
  assert.deepEqual(questions.map((entry) => [entry.keys, entry.required]), [[["h1"], true], [["h2", "h3"], false]]);
  assert.equal(unanswered(questions, {}), 1);
  assert.match(renderStage({ stage: "summary", move: move(), user: "sam", questions, answers: {} }), /Answer 1 question first[\s\S]*data-move-action="move" disabled/);
  assert.equal(unanswered(questions, { h1: { recordId: "r1", answer: "same" } }), 0);
});

test("the sending setting being off is said before anything starts", () => {
  const html = renderStage({ stage: "summary", move: move(), user: "sam", summary: summary({ historicalSending: false }) });
  assert.match(html, /is off for this user/);
  assert.match(html, /data-move-action="move" disabled/);
});

test("Continue and Cancel show only when the move stopped", () => {
  const moving = renderStage({ stage: "moving", user: "sam", move: move({ run: { status: "sending", running: true, progress: { step: "marks", done: 181, total: 312 } } }) });
  assert.match(moving, /181 of 312/);
  assert.doesNotMatch(moving, /<button/);
  const stopped = renderStage({ stage: "stopped", user: "sam", move: move({ run: { status: "stopped", error: "Plex stopped answering." } }) });
  assert.match(stopped, /Plex stopped answering/);
  assert.match(stopped, /data-move-action="cancel-move"[\s\S]*data-move-action="continue"/);
  assert.equal(progressText({ progress: { step: "servers", server: "Emby", done: 0, total: 0 } }).title, "Marking titles watched on Emby");
});

test("the result lists everything that stayed behind with its reason, and names are escaped", () => {
  const results = { connectionId: "p", servers: { e: "Emby" }, counts: { p: { marks: { sent: 1 }, positions: { sent: 1, kept_newer: 1 } } },
    leftOut: [{ title: "<b>Doubt</b>", reason: "date_review" }, { title: "Order", reason: "other_order" }],
    notMoved: [{ connectionId: "p", title: "Hidden", mark: "not_available", position: "" }, { connectionId: "e", title: "Elsewhere", mark: "held", position: "" },
      { connectionId: "p", title: "Place", mark: "sent", position: "unconfirmed" }, { connectionId: "p", title: "Newer", mark: "already", position: "kept_newer" }] };
  assert.deepEqual(behindRows(results), [["<b>Doubt</b>", "Doubtful date. Sent to Manual Watch review"], ["Order", "This show uses another episode order in Plekt"],
    ["Hidden", "This account can't see it"], ["Elsewhere", "Emby: could not be matched with certainty"], ["Place", "Its place could not be confirmed"]]);
  const html = renderStage({ stage: "result", move: move({ run: { status: "finished" } }), results });
  assert.match(html, /Done\. 1 title moved\./);
  assert.match(html, /Syncing is on again\. 1 part-watched title kept its place\./);
  assert.match(html, /5 did not move/);
  assert.doesNotMatch(html, /<b>Doubt/);
  assert.match(renderStage({ stage: "result", move: move({ run: { status: "cancelled" } }), results }), /Cancelled\. 1 title had already moved\./);
  assert.match(placesLine({}, "home"), /Plex Home/, "a result saved by an older version");
  assert.equal(placesLine({ sent: 1 }, "home"), "1 part-watched title kept its place.", "an older sign-in finished by this version");
});

test("the panel is wired into Settings > Users for the install administrator only", () => {
  assert.match(read("public/index.html"), /id="managedMovePanel" class="settings-row users-add-from-server-row hidden"/);
  assert.match(read("public/modules/settings-users.js"), /renderManagedMovePanel\(\);/);
  const panel = read("public/modules/managed-move-panel.js");
  assert.match(panel, /root\.classList\.toggle\("hidden", !allowed\);\s*if \(!allowed/);
  for (const text of [panel, read("public/modules/managed-move-view.js")]) assert.ok(!text.includes(String.fromCharCode(0x2014)));
});
