import fs from "node:fs";

// Release tooling restamps ?v= on every public module but not on tests. A test must import
// with the current stamp, or it loads a second copy of a module with its own state.
export const assetVersion = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8")
  .match(/\/app\.js\?v=([A-Za-z0-9._-]+)/)[1];
