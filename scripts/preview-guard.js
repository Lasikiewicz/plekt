// Preloaded (NODE_OPTIONS --import) into task previews started by scripts/task.js.
// A preview runs on a copy of the local data, which holds working sign-ins for the
// connected servers and trackers. This refuses every outbound connection except
// metadata and artwork reads, so a preview can never sync, scrobble or notify.
// Plex marks items played with GET requests, so filtering by method is not enough.
import net from "node:net";

export const PREVIEW_ALLOWED_HOSTS = new Set([
  "api.themoviedb.org",
  "image.tmdb.org",
  "api4.thetvdb.com",
  "artworks.thetvdb.com",
  "webservice.fanart.tv",
  "assets.fanart.tv",
  "www.omdbapi.com",
  "img.youtube.com",
]);

export function previewConnectionAllowed(options, ownPort = process.env.PORT) {
  if (options?.path) return true; // Local pipes, used for child processes.
  const host = String(options?.host || "localhost").toLowerCase();
  if (["localhost", "127.0.0.1", "::1"].includes(host)) return String(options?.port) === String(ownPort);
  return PREVIEW_ALLOWED_HOSTS.has(host);
}

// net.connect() hands connect() an already normalized [options, callback] array.
function connectOptions(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === "object") return first;
  if (typeof first === "string" && !/^\d+$/.test(first)) return { path: first };
  return { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
}

export function installPreviewGuard() {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const options = connectOptions(args);
    if (previewConnectionAllowed(options)) return connect.apply(this, args);
    const error = new Error(`Blocked in this preview: ${options.host || "localhost"}`);
    error.code = "ECONNREFUSED";
    process.nextTick(() => this.destroy(error));
    return this;
  };
}

if (process.env.PLEKT_TASK_PREVIEW === "1") installPreviewGuard();
