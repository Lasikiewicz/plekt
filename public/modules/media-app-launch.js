import { escapeAttribute, isDemoMode, safeHttpUrl } from "./utils.js?v=2.8.0.0.12";

const labels = { plex: "Plex", emby: "Emby", silo: "Silo" };
// Only apps proven to open the exact title. On Android a missing app falls back
// to the web page, so links start on. iOS shows an alert, so they start off.
const platforms = {
  ios: { apps: ["plex", "silo"], enabledByDefault: false },
  android: { apps: ["plex", "emby", "silo"], enabledByDefault: true },
};
const androidPackages = { plex: "com.plexapp.android", emby: "com.mb.android", silo: "org.siloserver.silo" };
const overrides = new Map();

export function isAppleMobile(nav = globalThis.navigator) {
  if (!nav || /Android|Windows/i.test(nav.userAgent)) return false;
  return /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
}

export function appPlatform(nav = globalThis.navigator) {
  if (isAppleMobile(nav)) return "ios";
  return /Android/i.test(nav?.userAgent || "") && !/Windows/i.test(nav.userAgent) ? "android" : "";
}

function supportsApp(target) {
  return Boolean(platforms[appPlatform()]?.apps.includes(target)) && !isDemoMode();
}

export function nativeAppEnabled(target) {
  if (!supportsApp(target)) return false;
  if (overrides.has(target)) return overrides.get(target);
  const platform = appPlatform();
  const fallback = platforms[platform].enabledByDefault;
  try {
    const saved = localStorage.getItem("plekt:" + target + "-" + platform);
    return saved ? saved === "on" : fallback;
  } catch { return fallback; }
}

// Match the web item even for cached links. Plex and Emby can also select a server.
export function nativeRoute(target, web, candidate) {
  if (typeof candidate !== "string" || !safeHttpUrl(web)) return "";
  const url = new URL(web);
  if (url.username || url.password || url.search) return "";
  if (target === "silo" && !url.hash) {
    const id = /\/item\/((?:movie-tmdb|series-tvdb)-[0-9]{1,20})$/.exec(url.pathname)?.[1];
    return id && candidate === "silo://item/" + id ? candidate : "";
  }
  if (target === "emby") {
    const item = /^#!\/item\?id=([0-9]{1,20})&serverId=([a-zA-Z0-9]{1,64})&context=(?:movies|tvshows)$/.exec(url.hash);
    return item && candidate === "emby://items/" + item[2] + "/" + item[1] ? candidate : "";
  }
  if (target !== "plex") return "";
  const match = /^#!\/server\/([a-zA-Z0-9_-]{1,128})\/details\?key=%2Flibrary%2Fmetadata%2F([0-9]{1,20})$/.exec(url.hash);
  if (!match) return "";
  const base = "plex://libraries/" + match[1] + "/unmatched/";
  const key = "%2Flibrary%2Fmetadata%2F" + match[2];
  return candidate === base + key || candidate === base + "tv/" + key ? candidate : "";
}

// Android opens the fixed app package, or the same web page when it is missing.
export function launchUrl(target, web, route) {
  if (appPlatform() !== "android") return route;
  const [scheme, rest] = route.split("://");
  return "intent://" + rest + "#Intent;scheme=" + scheme + ";package=" + androidPackages[target]
    + ";S.browser_fallback_url=" + encodeURIComponent(safeHttpUrl(web)) + ";end";
}

export function nativeAttribute(target, link) {
  if (!supportsApp(target)) return "";
  const route = nativeRoute(target, link.url, link.appUrls?.[appPlatform()]);
  return route ? ' data-native-provider="' + target + '" data-native-route="' + escapeAttribute(route) + '"' : "";
}

export function bindNativeApp(target, input) {
  if (!input || !supportsApp(target)) return;
  input.closest("label").classList.remove("hidden");
  input.checked = nativeAppEnabled(target);
  input.addEventListener("change", () => {
    overrides.set(target, input.checked);
    try { localStorage.setItem("plekt:" + target + "-" + appPlatform(), input.checked ? "on" : "off"); } catch { /* session only */ }
  });
  document.addEventListener("click", (event) => {
    const anchor = event.target.closest?.("a[data-native-route]");
    if (!anchor || anchor.dataset.nativeProvider !== target || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const route = nativeRoute(target, anchor.href, anchor.dataset.nativeRoute);
    if (!route || !nativeAppEnabled(target)) return;
    event.preventDefault();
    showAppActions(target, anchor.href, route, true);
  });
}

export function showAppActions(target, web, candidate, launch = false) {
  const route = nativeRoute(target, web, candidate);
  const title = "Open in " + labels[target];
  const element = (tag, className, ...content) => {
    const node = document.createElement(tag);
    node.className = className;
    node.append(...content);
    return node;
  };
  const browser = element("a", "app-link-picker-option", "Open in browser");
  browser.href = safeHttpUrl(web);
  browser.target = "_blank";
  browser.rel = "noopener noreferrer";
  const list = element("div", "app-link-picker-list");
  if (route && nativeAppEnabled(target)) {
    const app = element("button", "app-link-picker-option", title + " app");
    app.type = "button";
    app.onclick = () => { if (nativeAppEnabled(target)) location.assign(launchUrl(target, web, route)); };
    list.append(app);
  }
  list.append(browser);
  const close = element("button", "button-ghost confirm-dialog-cancel", "Close");
  close.type = "button";
  close.onclick = () => dialog.close();
  const dialog = element("dialog", "edit-dialog confirm-dialog app-link-picker-dialog",
    element("div", "confirm-dialog-header", element("h3", "", title)),
    element("div", "confirm-dialog-content", list),
    element("div", "edit-dialog-actions confirm-dialog-actions", close));
  dialog.setAttribute("aria-label", title);
  const dismiss = () => dialog.close();
  dialog.addEventListener("close", () => {
    window.removeEventListener("popstate", dismiss);
    dialog.remove();
  }, { once: true });
  window.addEventListener("popstate", dismiss);
  document.body.append(dialog);
  dialog.showModal();
  if (launch && route && nativeAppEnabled(target)) location.assign(launchUrl(target, web, route));
}
