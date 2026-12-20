import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { assembleStyles } from "../scripts/assemble-styles.js";

test("the shipped stylesheet contains the ordered CSS sources", () => {
  const shipped = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.ok(shipped.length && shipped === assembleStyles(), "Edit styles/*.css and run npm run styles:build");
});
