import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

// A Plex friend token cannot read /accounts (403). Its local account id is the
// plex.tv user id saved with the connection, so resolve it from that.

makeTempDataDir("plekt-plex-friend-account-");
const { resolvePlexAccountId, resetPlexAccountIdCacheForTests } = await import("../server/src/utils/plexClient.js");

let accountsStatus = 403;
let accountsCalls = 0;
const realFetch = globalThis.fetch;
const realWarn = console.warn;
let warnings = [];
globalThis.fetch = async (url) => {
  if (new URL(String(url)).pathname === "/accounts") { accountsCalls += 1; return new Response("no", { status: accountsStatus }); }
  return new Response("{}", { status: 200 });
};
console.warn = (...args) => { warnings.push(args.join(" ")); };
test.after(() => { globalThis.fetch = realFetch; console.warn = realWarn; });
const reset = () => { resetPlexAccountIdCacheForTests(); accountsCalls = 0; warnings = []; accountsStatus = 403; };

test("a non-owner connection resolves to its stored plex.tv id without calling /accounts", async () => {
  reset();
  const config = { baseUrl: "https://plex.example.test", token: "t", username: "friend", remoteUserId: "4242", serverOwned: false };
  assert.equal(await resolvePlexAccountId(config), 4242);
  assert.equal(accountsCalls, 0);
});

test("a 403 from /accounts falls back to the stored id and is cached", async () => {
  reset();
  const config = { baseUrl: "https://plex.example.test", token: "t", username: "friend", remoteUserId: "4242", serverOwned: null };
  assert.equal(await resolvePlexAccountId(config), 4242);
  assert.equal(await resolvePlexAccountId(config), 4242);
  assert.equal(accountsCalls, 1);
  assert.equal(warnings.length, 0);
});

test("with no stored id a 403 stays unresolved and warns only once", async () => {
  reset();
  const config = { baseUrl: "https://plex.example.test", token: "t", username: "friend" };
  assert.equal(await resolvePlexAccountId(config), null);
  assert.equal(await resolvePlexAccountId(config), null);
  assert.equal(await resolvePlexAccountId(config), null);
  assert.equal(warnings.length, 1);
});

test("the owner username still resolves to 1", async () => {
  reset();
  assert.equal(await resolvePlexAccountId({ baseUrl: "https://plex.example.test", token: "t", username: "admin", remoteUserId: "9" }), 1);
});
