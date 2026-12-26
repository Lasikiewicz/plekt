import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "./domStubs.js";

const { companionAddress, companionBrowserHtml, companionServicesHtml } = await import("../public/modules/companion-settings.js");
const html = fs.readFileSync(path.resolve(import.meta.dirname, "../public/index.html"), "utf8");

test("the address given to the extension includes a user's own path", () => {
  assert.equal(companionAddress("https://plekt.example", "/api/webhook"), "https://plekt.example");
  assert.equal(companionAddress("http://10.0.0.5:5056", "/u/mia/api/webhook"), "http://10.0.0.5:5056/u/mia");
});

test("a browser row escapes its name and never needs the token", () => {
  const row = companionBrowserHtml({ id: "a-1", label: '<img src=x onerror="1">', prefix: "plkc_abc123", createdAt: 1, lastUsedAt: null, extensionVersion: "" });
  assert.doesNotMatch(row, /<img/);
  assert.match(row, /plkc_abc123\.\.\./);
  assert.match(row, /Not used yet/);
});

test("each service says what it brought and what is left to check", () => {
  const [netflix, prime] = companionServicesHtml([{ service: "netflix", added: 3850, already: 979, checking: 0, waiting: 114, lastReceivedAt: 1 }]).split("</li>");
  assert.match(netflix, /114 to check/);
  assert.match(netflix, /added to your history/);
  assert.match(netflix, /href="\/companion-review\?service=netflix"/);
  assert.match(prime, /Nothing received/);
  assert.doesNotMatch(prime, /companion-review/);
  assert.match(companionServicesHtml([{ service: "primevideo", added: 1, already: 0, checking: 0, waiting: 0, lastReceivedAt: 1 }]), /Up to date/);
  const unfinished = companionServicesHtml([{ service: "netflix", added: 1, already: 0, checking: 0, waiting: 0, unfinished: true, lastReceivedAt: 1 }]);
  assert.match(unfinished, /Maybe not finished/);
  assert.match(unfinished, /href="\/companion-review\?service=netflix"/, "still reachable without a number");
});

test("the sign-out box says Companion browsers stay connected and links to them", () => {
  const box = html.slice(html.indexOf('id="accountSessions"'), html.indexOf('id="accountSessionsStatus"'));
  assert.match(box, /Sign out all sessions/);
  assert.match(box, /Plekt Companion stay connected/);
  assert.match(box, /href="\/settings\/connections#companion"/);
});
