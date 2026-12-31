import test from "node:test";
import assert from "node:assert/strict";
import { nativeRoute, nativeAttribute, isAppleMobile, appPlatform, nativeAppEnabled, launchUrl } from "../public/modules/media-app-launch.js";
import { normalizeAppLinksList } from "../public/modules/server-disambiguation.js";

const url = "https://home.local/web/index.html#!/server/home/details?key=%2Flibrary%2Fmetadata%2F123";
const movie = "plex://libraries/home/unmatched/%2Flibrary%2Fmetadata%2F123";
const show = movie.replace("unmatched/", "unmatched/tv/");

function setGlobal(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

test("Plex iOS links require the selected server and item and an exact route", () => {
  for (const route of [movie, show]) assert.equal(nativeRoute("plex", url, route), route);
  for (const bad of [undefined, "javascript:alert(1)", "intent://other", "data:,x", movie + "?token=a", movie + "#", movie + "4", movie.replace("home", "other")]) {
    assert.equal(nativeRoute("plex", url, bad), "");
  }
  assert.equal(nativeRoute("emby", url, movie), "");
  assert.equal(nativeRoute("plex", url.replace("https://", "https://user@"), movie), "");
});

test("sibling servers and old cache entries retain independent choices", (t) => {
  setGlobal(t, "navigator", { userAgent: "iPhone" });
  const links = normalizeAppLinksList({}, [
    { target: "plex", connectionId: "one", url, appUrls: { ios: show } },
    { target: "plex", connectionId: "two", url: url.replaceAll("home", "other") },
  ]);
  assert.equal(links.length, 2);
  assert.ok(nativeAttribute("plex", links[0]).includes(show));
  assert.equal(nativeAttribute("plex", links[1]), "");
});

test("iOS targeting excludes Android and desktop touch screens", () => {
  assert.ok(isAppleMobile({ userAgent: "iPhone" }));
  assert.ok(isAppleMobile({ platform: "MacIntel", maxTouchPoints: 5 }));
  for (const userAgent of ["Windows", "Android", "Macintosh", ""]) {
    assert.equal(isAppleMobile({ userAgent, maxTouchPoints: 5 }), false);
  }
});

test("an opted-in iPhone tap launches once with an explicit same-server web action", async (t) => {
  const { bindNativeApp, showAppActions } = await import("../public/modules/media-app-launch.js");
  const listeners = {};
  const launches = [];
  let modal;
  const globals = {
    navigator: { userAgent: "iPhone" },
    localStorage: { getItem: () => null, setItem() {} },
    location: { assign: value => launches.push(value) },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      addEventListener(name, fn) { listeners[name] = fn; },
      body: { append(node) { modal = node; } },
      createElement(tag) {
        return {
          tag, children: [], setAttribute() {}, addEventListener() {}, showModal() {},
          append(...nodes) { this.children.push(...nodes); },
        };
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) setGlobal(t, key, value);
  const input = {
    closest: () => ({ classList: { remove() {} } }),
    addEventListener(name, fn) { listeners[name] = fn; },
  };
  bindNativeApp("plex", input);
  assert.equal(input.checked, false);
  let prevented = 0;
  const tap = {
    button: 0, target: { closest: () => ({ href: url, dataset: { nativeProvider: "plex", nativeRoute: movie } }) },
    preventDefault() { prevented++; },
  };
  listeners.click(tap);
  input.checked = true;
  listeners.change();
  listeners.click({ ...tap, metaKey: true });
  listeners.click({ ...tap, button: 1 });
  assert.equal(prevented, 0);
  listeners.click(tap);
  assert.equal(prevented, 1);
  assert.deepEqual(launches, [movie]);
  const find = (node, tag, text) => node?.tag === tag && (!text || node.children.includes(text))
    ? node : (node?.children || []).map(child => find(child, tag, text)).find(Boolean);
  assert.equal(find(modal, "a").href, url);
  showAppActions("plex", url, show);
  assert.equal(launches.length, 1);
  find(modal, "button", "Open in Plex app").onclick();
  assert.deepEqual(launches, [movie, show]);
  input.checked = false;
  listeners.change();
  listeners.click(tap);
  assert.equal(prevented, 1);
});
test("Plex lookup reuses a discovered identity for series and omits unverified routes", async (t) => {
  const { lookupAppLink } = await import("../server/src/utils/mediaAppLinks.js");
  const conn = { provider: "plex", baseUrl: "https://home.local", connectionId: "one", token: "private-test-token" };
  const media = { type: "series", providerItems: { "plex:conn:one": ["123"] } };
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (address) => {
    requests++;
    assert.equal(String(address), "https://home.local/identity");
    return Response.json({ MediaContainer: { machineIdentifier: "home" } });
  });
  const result = await lookupAppLink("plex", {}, media, conn);
  assert.equal(result.url, url);
  assert.deepEqual(result.appUrls, { ios: show, android: show });
  assert.equal(JSON.stringify(result).includes(conn.token), false);
  const missing = await lookupAppLink("plex", {}, media, { ...conn, token: "" });
  assert.equal(missing.appUrls, undefined);
  assert.match(missing.url, /#!\/details/);
  const episode = await lookupAppLink("plex", {}, { ...media, type: "episode" }, { ...conn, serverId: "home" });
  assert.equal(episode.appUrls, undefined);
  assert.equal(requests, 1);
});

test("a path-shaped Plex key gives a web link only", async () => {
  const { lookupAppLink } = await import("../server/src/utils/mediaAppLinks.js");
  const conn = { provider: "plex", baseUrl: "https://home.local", connectionId: "one", token: "private-test-token", serverId: "home" };
  for (const key of ["/library/metadata/123", "123/children"]) {
    const link = await lookupAppLink("plex", {}, { type: "movie", providerItems: { "plex:conn:one": [key] } }, conn);
    assert.equal(link?.appUrls, undefined);
  }
});

test("Silo accepts only verified iOS item formats on the selected web item", () => {
  for (const id of ["movie-tmdb-123", "series-tvdb-456"]) {
    const web = "https://media.example/base/item/" + id;
    const route = "silo://item/" + id;
    assert.equal(nativeRoute("silo", web, route), route);
    for (const bad of [route + "?token=x", route + "9", route.replace("item", "play"), movie]) {
      assert.equal(nativeRoute("silo", web, bad), "");
    }
    assert.equal(nativeRoute("jellyfin", web, route), "");
    assert.equal(nativeRoute("silo", web + "#extra", route), "");
  }
  assert.equal(nativeRoute("silo", "https://media.example/item/episode-1", "silo://item/episode-1"), "");
});

test("Silo links omit app URLs when multiple servers could handle the same ID", async () => {
  const { lookupAppLink } = await import("../server/src/utils/mediaAppLinks.js");
  const conn = { provider: "silo", connectionId: "one", baseUrl: "https://media.example", apiKey: "test-only", configured: true };
  const media = { type: "movie", providerItems: { "silo:conn:one": ["movie-tmdb-123"] } };
  const connections = { one: conn };
  const link = await lookupAppLink("silo", { connections }, media, conn);
  assert.deepEqual(link.appUrls, { ios: "silo://item/movie-tmdb-123", android: "silo://item/movie-tmdb-123" });
  assert.equal(link.url, "https://media.example/item/movie-tmdb-123");
  connections.two = { ...conn, connectionId: "two", baseUrl: "https://other.example" };
  const multiple = await lookupAppLink("silo", { connections }, media, conn);
  assert.equal(multiple.appUrls, undefined);
  assert.equal(multiple.url, link.url);
});

test("Android turns proven apps on by default and honours an opt-out", (t) => {
  const saved = {};
  setGlobal(t, "localStorage", { getItem: (key) => saved[key] ?? null, setItem() {} });
  const android = "Mozilla/5.0 (Linux; Android 16; Pixel 9) Chrome/140 Mobile";
  setGlobal(t, "navigator", { userAgent: android });
  assert.equal(appPlatform(), "android");
  for (const target of ["emby", "silo"]) assert.equal(nativeAppEnabled(target), true);
  assert.equal(nativeAppEnabled("jellyfin"), false);
  saved["plekt:emby-android"] = "off";
  assert.equal(nativeAppEnabled("emby"), false);
  setGlobal(t, "navigator", { userAgent: "iPhone" });
  for (const target of ["emby", "silo"]) assert.equal(nativeAppEnabled(target), false);
  setGlobal(t, "navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/140" });
  assert.equal(appPlatform(), "");
  assert.equal(nativeAttribute("plex", { url, appUrls: { android: movie } }), "");
});

test("Android launches name one fixed app and fall back to the same web page", (t) => {
  setGlobal(t, "navigator", { userAgent: "Android" });
  const hostile = url + "&x=;S.other=1;end";
  assert.equal(launchUrl("plex", url, movie), "intent://libraries/home/unmatched/%2Flibrary%2Fmetadata%2F123"
    + "#Intent;scheme=plex;package=com.plexapp.android;S.browser_fallback_url=" + encodeURIComponent(url) + ";end");
  assert.equal(launchUrl("plex", hostile, movie).split(";").length, 5);
  setGlobal(t, "navigator", { userAgent: "iPhone" });
  assert.equal(launchUrl("plex", url, movie), movie);
});

test("Emby links open the selected server and item, on Android only", async (t) => {
  const { lookupAppLink } = await import("../server/src/utils/mediaAppLinks.js");
  const conn = { provider: "emby", connectionId: "one", baseUrl: "https://emby.example", serverId: "abc123", apiKey: "test-only" };
  t.mock.method(globalThis, "fetch", async () => Response.json({ Items: [{ Id: "456", Type: "Movie", Name: "Test", ProviderIds: { Tmdb: "9" } }] }));
  const media = { type: "movie", title: "Test", ids: { tmdb: "9" }, providerItems: { "emby:conn:one": ["456"] } };
  const link = await lookupAppLink("emby", {}, media, conn);
  const route = "emby://items/abc123/456";
  assert.deepEqual(link.appUrls, { android: route });
  assert.equal(JSON.stringify(link).includes(conn.apiKey), false);
  assert.equal(nativeRoute("emby", link.url, route), route);
  for (const bad of ["emby://items/other/456", "emby://items/abc123/457", "emby://play/abc123/456", route + "?x=1"]) {
    assert.equal(nativeRoute("emby", link.url, bad), "");
  }
  const kept = normalizeAppLinksList({}, [{ ...link, appUrls: { android: route, windows: "x:", ios: 1 } }]);
  assert.deepEqual(kept[0].appUrls, { android: route });
  const episode = await lookupAppLink("emby", {}, { ...media, type: "episode" }, conn);
  assert.equal(episode?.appUrls, undefined);
});
