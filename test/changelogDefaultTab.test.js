import test from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= { addEventListener() {}, location: { origin: "http://localhost:5055", pathname: "/" } };
globalThis.document ??= { addEventListener() {}, querySelector: () => null, documentElement: { getAttribute: () => null } };

const {
  defaultChangelogChannel,
  selectedChangelogChannel,
  setSelectedChangelogChannel,
} = await import("../public/modules/changelog-channels.js");

test("changelog text renders HTTPS markdown links while escaping unsafe content", async () => {
  const { renderChangelogText } = await import("../public/modules/changelog-channels.js");
  assert.equal(renderChangelogText('Drop (<img> [bequbed](https://github.com/bequbed))'),
    'Drop (&lt;img&gt; <a href="https://github.com/bequbed" target="_blank" rel="noopener noreferrer">bequbed</a>)');
  assert.equal(renderChangelogText('[bad](javascript:alert(1))'), '[bad](javascript:alert(1))');
});

test("changelog opens on the tab matching the install until a tab is picked", () => {
  assert.equal(defaultChangelogChannel("alpha"), "alpha");
  assert.equal(defaultChangelogChannel("develop"), "develop");
  assert.equal(defaultChangelogChannel("release"), "main");
  assert.equal(defaultChangelogChannel(undefined), "main");

  assert.equal(selectedChangelogChannel("alpha"), "alpha");
  assert.equal(selectedChangelogChannel("release"), "main");

  setSelectedChangelogChannel("main");
  assert.equal(selectedChangelogChannel("alpha"), "main");
  setSelectedChangelogChannel("alpha");
  assert.equal(selectedChangelogChannel("release"), "alpha");
});

test("changelog highlights render title then summary, before the Full changelog heading", async () => {
  const { renderChangelogHighlights } = await import("../public/modules/changelog-channels.js");
  assert.equal(renderChangelogHighlights({ sections: {} }), "");
  const html = renderChangelogHighlights({ highlights: [{ title: "Multi <server>", summary: "Many servers." }] });
  assert.match(html, /<h6>Multi &lt;server&gt;<\/h6>\s*<p>Many servers\.<\/p>/);
  assert.ok(html.indexOf("New Features") < html.indexOf("Full changelog"));
});

test("release summary renders escaped feature headings, short prose, and the full changelog heading", async () => {
  const { renderReleaseSummary } = await import("../public/modules/changelog-channels.js");
  const html = renderReleaseSummary({
    features: [{ title: "Search <filters>", summary: "Find films by title." }],
    alsoNew: ["Stats loads faster."],
    worthKnowing: "Your saved filters carry over.",
  });
  assert.match(html, /<h5>Search &lt;filters&gt;<\/h5>\s*<p>Find films by title\.<\/p>/);
  assert.match(html, /Also new[\s\S]*<li>Stats loads faster\.<\/li>[\s\S]*Worth knowing[\s\S]*Full changelog/);
  assert.doesNotMatch(html, /<details/);
});
