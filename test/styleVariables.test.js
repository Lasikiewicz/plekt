import { assetVersion } from "./assetVersion.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import "./domStubs.js";

// A colour from a variable that nobody sets is dropped by the browser without a word, so an error is not red.
const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const listed = (folder, ending) => fs.readdirSync(new URL(`../${folder}`, import.meta.url)).filter((name) => name.endsWith(ending)).map((name) => read(`${folder}/${name}`));

test("nothing takes its colour from the danger variable, which is not set, without a fallback", () => {
  const styles = listed("styles", ".css").join("\n");
  assert.doesNotMatch(styles, /(?<![\w(-])--danger\s*:/, "now that it is set, this test can go");
  assert.doesNotMatch([styles, ...listed("public/modules", ".js")].join("\n"), /var\(--danger\)/);
  assert.match(styles, /(?<![\w(-])--red\s*:/);
});

test("what is written to the status of a dialog is red, and progress is not", async () => {
  assert.match(read("styles/060-media-information.css"), /\.edit-dialog-status \{[^}]*color: var\(--red\);/);
  assert.match(read("styles/070-shows-and-episodes.css"), /\.edit-dialog-status > \.is-muted \{\s*color: var\(--muted\);/);
  const { setQuietStatus } = await import(`../public/modules/utils.js?v=${assetVersion}`);
  const status = {};
  setQuietStatus(status, "Saving <1>…");
  assert.equal(status.innerHTML, '<span class="is-muted">Saving &lt;1&gt;…</span>');
  setQuietStatus(status, "");
  assert.equal(status.innerHTML, "");
});

test("every variable read without a fallback is set somewhere", () => {
  const sources = [...listed("styles", ".css"), ...listed("public/modules", ".js"), read("public/app.js"), read("public/index.html")].join("\n");
  const set = new Set([...sources.matchAll(/(?<![\w-])(--[\w-]+)\s*:|setProperty\(\s*["'`](--[\w-]+)["'`]/g)].map((match) => match[1] || match[2]));
  const unset = [...sources.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map((match) => match[1]).filter((name) => !set.has(name));
  assert.deepEqual([...new Set(unset)].sort(), []);
});
