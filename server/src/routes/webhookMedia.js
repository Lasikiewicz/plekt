import { readFormData, readJson, readRawText } from "../utils/requestBody.js";
import { setJellyfinApiKey } from "../utils/jellyfinAuth.js";
import { parseCustomWebhook, parseEmbyWebhook, parseJellyfinWebhook, parsePlexWebhook } from "../utils/parsers.js";

function imagePath(path, params = {}) {
  const cleanPath = String(path || "").trim();
  if (!cleanPath) return "";
  try {
    const url = new URL(cleanPath, "https://media.local");
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
    return `${url.pathname}${url.search}`;
  } catch (error) {
    return "";
  }
}

function trimTrailingSlash(value = "") {
  return String(value || "").replace(/\/+$/, "");
}

function posterPathFromMedia(media = {}) {
  if (media.posterUrl) return media.posterUrl;
  if (media.source === "plex" && media.poster?.path) return imagePath(media.poster.path);
  if ((media.source === "emby" || media.source === "jellyfin") && media.poster?.itemId) {
    return imagePath(`/Items/${encodeURIComponent(media.poster.itemId)}/Images/Primary`, { tag: media.poster.tag });
  }
  return "";
}

function configForPosterSource(config = {}, source = "") {
  const key = String(source || "").toLowerCase();
  if (key.includes("plex")) return { ...config.plex, source: "plex" };
  if (key.includes("emby")) return { ...config.emby, source: "emby" };
  if (key.includes("jellyfin")) return { ...config.jellyfin, source: "jellyfin" };
  return {};
}

function configuredPosterUrl(path = "", source = "", config = {}) {
  const raw = String(path || "").trim();
  const server = configForPosterSource(config, source);
  const baseUrl = String(server.baseUrl || server.url || "").trim().replace(/\/+$/, "");
  if (!raw || !baseUrl) return "";

  try {
    const url = new URL(raw, `${baseUrl}/`);
    if (server.source === "plex" && (server.token || server.apiKey)) {
      url.searchParams.set("X-Plex-Token", server.token || server.apiKey);
    }
    if (server.source === "emby" && (server.apiKey || server.api_key)) {
      url.searchParams.set("api_key", server.apiKey || server.api_key);
    }
    if (server.source === "jellyfin") setJellyfinApiKey(url, server);
    return url.toString();
  } catch (error) {
    return "";
  }
}

function isHttpsUrl(value = "") {
  return /^https:\/\//i.test(String(value || "").trim());
}

function isHttpUrl(value = "") {
  return /^http:\/\//i.test(String(value || "").trim());
}

function isCachedStorageUrl(value = "") {
  const raw = String(value || "").trim();
  // Locally cached artwork is served from /media/posters or /media/backdrops.
  return raw.startsWith("/media/posters/") || raw.startsWith("/media/backdrops/");
}

function parseJsonWebhookBody(json) {
  const customPayload = parseCustomWebhook(json);
  if (customPayload.isValid) return customPayload;
  const embyPayload = parseEmbyWebhook(json);
  if (embyPayload.isValid || json?.Event) return embyPayload;
  return parseJellyfinWebhook(json);
}

export async function normalizeWebhook(req) {
  const contentType = req.get("content-type") || "";
  if (contentType.includes("multipart/form-data") || contentType.includes("application/x-www-form-urlencoded")) {
    const formData = await readFormData(req);
    // Emby's Notifications webhook can post multipart too, with its JSON event in
    // a `data` field rather than Plex's `payload`. Read as Plex, every Emby event
    // was dropped as "Plex Raw Event: missing payload" (3,972 in one reporter's night).
    const embyData = formData.get("payload") ? null : formData.get("data");
    if (embyData) {
      let json = null;
      try {
        json = JSON.parse(embyData);
      } catch {
        // Not JSON: fall through to the Plex parser's missing-payload record.
      }
      if (json && typeof json === "object") return parseJsonWebhookBody(json);
    }
    return parsePlexWebhook(formData);
  }
  // A body that claims to be JSON and isn't is a real client error, so let
  // readJson's 400 through rather than quietly treating it as unrecognised.
  if (contentType.includes("application/json")) {
    return parseJsonWebhookBody(await readJson(req));
  }

  // Otherwise judge the body, not the header. Jellyfin's webhook plugin posts
  // valid JSON labelled `text/plain`, so trusting the declared content type
  // silently drops every event it sends - including the mark-played and
  // mark-unplayed events that unwatch propagation depends on.
  let sniffed = null;
  try {
    sniffed = await readJson(req);
  } catch {
    sniffed = null;
  }
  if (sniffed && typeof sniffed === "object" && Object.keys(sniffed).length) {
    return parseJsonWebhookBody(sniffed);
  }

  // The body is not JSON either, so capture enough to identify the sender. A
  // rejected webhook is otherwise anonymous, and "some server keeps posting
  // something" is not a diagnosable report.
  return {
    isValid: false,
    source: "unknown",
    ids: {},
    title: "Unsupported webhook content type",
    rawPayloadDebug: {
      contentType: contentType || "(none)",
      userAgent: req.get("user-agent") || "(none)",
      bodyPreview: readRawText(req),
    },
  };
}

export { posterPathFromMedia };
