import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { db } from "../db.js";
import { MEDIA_DIR } from "../paths.js";
import { fetchWithTimeout, normalizeHttpUrl } from "./outbound.js";
import { listNonAdminUsers, multiUserEnabled } from "./tenancy.js";
import { getTenantDatabaseForUser } from "./tenantDatabase.js";
import { runWithUserContext, usesSharedArtworkNaming } from "./userContext.js";
import { tenantDataDir } from "./tenancy.js";
import { DATA_DIR } from "../paths.js";

const FAILED_RETRY_MS = 24 * 60 * 60 * 1000;
const MISSING_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ARTWORK_BYTES = 10 * 1024 * 1024;

function cacheIdFor(mediaKey = "", variant = "poster") {
  const key = variant === "poster" ? mediaKey : `${mediaKey}:${variant}`;
  return crypto.createHash("sha256").update(String(key || "unknown")).digest("hex");
}

function storageFolderFor(variant = "poster") {
  return variant === "backdrop" ? "backdrops" : variant === "profile" ? "profiles" : variant === "logo" ? "logos" : "posters";
}

// In multi-user mode every user reads and writes one artwork folder, and a
// media key is not unique across users (two media servers can number different
// titles alike). Name the file after the variant and source URL so the same
// image is stored once and different sources never overwrite each other. An
// uploaded data-URL has no remote source, so its bytes name it.
export function sharedFileNameFor(variant, originalUrl = "", buffer = null) {
  const hash = crypto.createHash("sha256").update(`${variant}\n`);
  if (String(originalUrl).startsWith("data:image/")) hash.update(buffer || String(originalUrl));
  else hash.update(String(originalUrl));
  return hash.digest("hex");
}

// Writes the complete file under a temporary name and renames it into place so
// concurrent readers or writers never see a half-written image. When
// sameContent is true, an existing file of the same name holds identical
// bytes, so a rename refused by Windows (destination open) is harmless.
export async function writeArtworkFile(absolutePath, buffer, { sameContent = false } = {}) {
  const tempPath = `${absolutePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tempPath, buffer);
  try {
    await fs.rename(tempPath, absolutePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => null);
    if (sameContent && existsSync(absolutePath)) return;
    throw error;
  }
}

function extensionForContentType(contentType = "") {
  const clean = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (clean === "image/png") return "png";
  if (clean === "image/webp") return "webp";
  if (clean === "image/gif") return "gif";
  return "jpg";
}

// Public URL served by the Express static mount at /media.
function publicMediaUrl(storagePath) {
  return `/media/${storagePath}`;
}

function sanitizedRemoteUrl(value = "") {
  if (String(value || "").startsWith("data:image/")) return "data:image-upload";
  try {
    const url = new URL(String(value || ""));
    for (const key of [...url.searchParams.keys()]) {
      if (/token|api[_-]?key|key/i.test(key)) url.searchParams.set(key, "redacted");
    }
    return url.toString();
  } catch {
    return String(value || "");
  }
}

function storedUrlIsRedacted(value = "") {
  try {
    const url = new URL(String(value || ""));
    return [...url.searchParams.entries()].some(([key, param]) => param === "redacted" && /token|api[_-]?key|key/i.test(key));
  } catch {
    return false;
  }
}

function freshNegativeCache(data = {}) {
  const updatedAt = Number(data.updatedAtMs || 0);
  if (!updatedAt) return false;
  const ttl = data.status === "missing" ? MISSING_RETRY_MS : FAILED_RETRY_MS;
  return Date.now() - updatedAt < ttl;
}

const selectStmt = db.prepare("SELECT * FROM poster_cache WHERE id = ?");
const selectByMediaAndVariantStmt = db.prepare(
  "SELECT id FROM poster_cache WHERE media_key = ? AND variant = ? ORDER BY updated_at_ms DESC LIMIT 1",
);
const updateIdStmt = db.prepare("UPDATE poster_cache SET id = ? WHERE id = ?");
const upsertStmt = db.prepare(
  `INSERT INTO poster_cache (id, media_key, variant, status, source, detail, original_url, storage_path, content_type, size_bytes, url, updated_at_ms)
   VALUES (@id, @media_key, @variant, @status, @source, @detail, @original_url, @storage_path, @content_type, @size_bytes, @url, @updated_at_ms)
   ON CONFLICT(id) DO UPDATE SET media_key=excluded.media_key, variant=excluded.variant, status=excluded.status,
     source=excluded.source, detail=excluded.detail, original_url=COALESCE(excluded.original_url, original_url),
     storage_path=COALESCE(excluded.storage_path, storage_path), content_type=COALESCE(excluded.content_type, content_type),
     size_bytes=COALESCE(excluded.size_bytes, size_bytes), url=COALESCE(excluded.url, url), updated_at_ms=excluded.updated_at_ms`,
);

function currentCacheIdFor(mediaKey = "", variant = "poster") {
  const id = cacheIdFor(mediaKey, variant);
  const existing = selectByMediaAndVariantStmt.get(mediaKey, variant);
  if (existing && existing.id !== id) {
    // Keep poster-cache rows created with the old digest, including their
    // cached file paths, when upgrading the identifier algorithm.
    updateIdStmt.run(id, existing.id);
  }
  return id;
}

function rowToCache(row) {
  if (!row) return null;
  return {
    id: row.id,
    mediaKey: row.media_key,
    variant: row.variant,
    status: row.status,
    source: row.source,
    detail: row.detail,
    originalUrl: row.original_url,
    storagePath: row.storage_path,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    url: row.url,
    updatedAtMs: row.updated_at_ms,
  };
}

export async function getPosterCache(mediaKey = "", variant = "poster") {
  if (!mediaKey) return null;
  return rowToCache(selectStmt.get(currentCacheIdFor(mediaKey, variant)));
}

// True when `url` is a local /media/<variant>s/<file> artwork path whose file is
// on disk. A stored path is shared between users and can outlive its file (the
// owning user's cache row was removed, the cache was cleared), so callers that
// hold one must check it before serving it.
export function localArtworkExists(url = "") {
  const raw = String(url || "").trim();
  if (!raw.startsWith("/media/")) return false;
  const storagePath = raw.slice("/media/".length).split(/[?#]/, 1)[0];
  if (!/^(?:posters|backdrops|profiles|logos)\/[\w.-]+$/.test(storagePath)) return false;
  return existsSync(path.join(MEDIA_DIR, storagePath));
}

// The artwork fields of the install-wide TMDB details cache, by poster_cache variant.
const DETAILS_ARTWORK_FIELDS = Object.freeze({ cached_poster_url: "poster", cached_backdrop_url: "backdrop", cached_logo_url: "logo" });

// The artwork fields of cached TMDB details that name a /media file which is gone.
// A field with no value or a remote URL is never dead, so an item TMDB has no
// backdrop for does not count.
export function deadDetailsArtworkFields(details = {}) {
  return Object.keys(DETAILS_ARTWORK_FIELDS).filter((field) => {
    const value = String(details?.[field] || "");
    return value.startsWith("/media/") && !localArtworkExists(value);
  });
}

// A copy of cached TMDB details without the artwork fields whose file is gone.
export function withoutDeadDetailsArtwork(details) {
  const dead = details ? deadDetailsArtworkFields(details) : [];
  if (!dead.length) return details;
  const copy = { ...details };
  for (const field of dead) delete copy[field];
  return copy;
}

// The details cache is install-wide, but the shared files it names are kept from
// the orphan sweep only by some user's poster_cache row. Record a row for the
// current user for each named file that exists, unless one is already usable.
export async function recordDetailsArtwork(mediaKey = "", details = {}) {
  if (!mediaKey) return;
  for (const [field, variant] of Object.entries(DETAILS_ARTWORK_FIELDS)) {
    const url = String(details?.[field] || "");
    if (!localArtworkExists(url)) continue;
    if (usableCachedPoster(rowToCache(selectStmt.get(currentCacheIdFor(mediaKey, variant))))?.url) continue;
    await cacheArtworkFromUrl(mediaKey, url, "tmdb", { variant, ...ARTWORK_SIZES[variant] }).catch(() => null);
  }
}

export function usableCachedPoster(cache = {}) {
  const localFileExists = cache?.storagePath && existsSync(path.join(MEDIA_DIR, cache.storagePath));
  if (cache?.status === "cached" && String(cache.url || "").startsWith("/media/") && localFileExists) {
    return { url: cache.url, cached: true, source: cache.source || "cache" };
  }
  if ((cache?.status === "missing" || cache?.status === "failed") && freshNegativeCache(cache)) {
    return { url: null, cached: true, source: cache.source || cache.status || "cache" };
  }
  return null;
}

export async function markPosterMissing(mediaKey = "", source = "unknown", detail = "", variant = "poster") {
  if (!mediaKey) return;
  upsertStmt.run({
    id: currentCacheIdFor(mediaKey, variant),
    media_key: mediaKey,
    variant,
    status: "missing",
    source,
    detail: String(detail || ""),
    original_url: null,
    storage_path: null,
    content_type: null,
    size_bytes: null,
    url: null,
    updated_at_ms: Date.now(),
  });
}

export const ARTWORK_SIZES = Object.freeze({
  poster: Object.freeze({ width: 340, quality: 78 }),
  backdrop: Object.freeze({ width: 1280, quality: 78 }),
  profile: Object.freeze({ width: 420, quality: 78 }),
  logo: Object.freeze({ width: 800, quality: 85 }),
});
export const ARTWORK_WEBP_EFFORT = 6;

export async function cachePosterFromUrl(mediaKey = "", remoteUrl = "", source = "unknown") {
  return cacheArtworkFromUrl(mediaKey, remoteUrl, source, { variant: "poster", ...ARTWORK_SIZES.poster });
}

export async function cacheBackdropFromUrl(mediaKey = "", remoteUrl = "", source = "unknown") {
  return cacheArtworkFromUrl(mediaKey, remoteUrl, source, { variant: "backdrop", ...ARTWORK_SIZES.backdrop });
}

export async function cacheProfileFromUrl(mediaKey = "", remoteUrl = "", source = "unknown") {
  return cacheArtworkFromUrl(mediaKey, remoteUrl, source, { variant: "profile", ...ARTWORK_SIZES.profile });
}

export async function cacheLogoFromUrl(mediaKey = "", remoteUrl = "", source = "unknown") {
  return cacheArtworkFromUrl(mediaKey, remoteUrl, source, { variant: "logo", ...ARTWORK_SIZES.logo });
}

export async function cacheArtworkFromUrl(mediaKey = "", remoteUrl = "", source = "unknown", { variant = "poster", width = ARTWORK_SIZES.poster.width, quality = ARTWORK_SIZES.poster.quality } = {}) {
  if (!mediaKey || !remoteUrl) return null;

  const recordCached = (storagePath, contentType, sizeBytes, originalUrl, cached) => {
    const url = publicMediaUrl(storagePath);
    upsertStmt.run({
      id: currentCacheIdFor(mediaKey, variant),
      media_key: mediaKey,
      variant,
      status: "cached",
      source,
      detail: null,
      original_url: sanitizedRemoteUrl(originalUrl),
      storage_path: storagePath,
      content_type: contentType,
      size_bytes: sizeBytes,
      url,
      updated_at_ms: Date.now(),
    });
    return { url, cached, source };
  };

  const persistBuffer = async (buffer, contentType, originalUrl) => {
    if (!buffer.length || buffer.length > MAX_ARTWORK_BYTES) {
      await markPosterFailure(mediaKey, source, "Artwork body is empty or too large", originalUrl, variant);
      return null;
    }

    let finalBuffer = buffer;
    let finalContentType = contentType;
    let extension = extensionForContentType(contentType);

    try {
      finalBuffer = await sharp(buffer)
        .resize({ width, withoutEnlargement: true })
        .webp({ quality, effort: ARTWORK_WEBP_EFFORT })
        .toBuffer();
      finalContentType = "image/webp";
      extension = "webp";
    } catch (resizeError) {
      console.warn("Artwork optimization via sharp failed, falling back to original buffer", resizeError);
    }

    const cacheId = currentCacheIdFor(mediaKey, variant);
    const shared = usesSharedArtworkNaming();
    const fileName = shared ? sharedFileNameFor(variant, originalUrl, finalBuffer) : cacheId;
    const storagePath = `${storageFolderFor(variant)}/${fileName}.${extension}`;
    const absolutePath = path.join(MEDIA_DIR, storagePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await writeArtworkFile(absolutePath, finalBuffer, { sameContent: shared });
    return recordCached(storagePath, finalContentType, finalBuffer.length, originalUrl, false);
  };

  // Handle local cached storage URLs directly without fetching.
  if (String(remoteUrl).startsWith("/media/")) {
    const storagePath = remoteUrl.replace(/^\/media\//, "");
    const absolutePath = path.join(MEDIA_DIR, storagePath);
    const relativeToMediaDir = path.relative(MEDIA_DIR, absolutePath);
    const escapesMediaDir = relativeToMediaDir.startsWith("..") || path.isAbsolute(relativeToMediaDir);
    if (!escapesMediaDir && existsSync(absolutePath)) {
      try {
        const stat = await fs.stat(absolutePath).catch(() => null);
        const cacheId = currentCacheIdFor(mediaKey, variant);
        const extension = path.extname(storagePath).replace(/^\./, "");
        const contentType = extension === "webp" ? "image/webp" : extension === "png" ? "image/png" : "image/jpeg";
        upsertStmt.run({
          id: cacheId,
          media_key: mediaKey,
          variant,
          status: "cached",
          source,
          detail: null,
          original_url: sanitizedRemoteUrl(remoteUrl),
          storage_path: storagePath,
          content_type: contentType,
          size_bytes: stat ? stat.size : null,
          url: remoteUrl,
          updated_at_ms: Date.now(),
        });
        return { url: remoteUrl, cached: true, source };
      } catch (error) {
        console.error("Local poster cache update failed", error);
      }
    }
  }

  if (String(remoteUrl).startsWith("data:image/")) {
    const match = String(remoteUrl).match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (!match) {
      await markPosterFailure(mediaKey, source, "Invalid image data URL", remoteUrl, variant);
      return null;
    }
    return persistBuffer(Buffer.from(match[2], "base64"), match[1].toLowerCase(), remoteUrl);
  }

  // Another user may already have stored this image in the shared folder. This
  // user's database has no row for it yet, so record the file that is there
  // instead of fetching again.
  if (usesSharedArtworkNaming()) {
    const storagePath = `${storageFolderFor(variant)}/${sharedFileNameFor(variant, remoteUrl)}.webp`;
    const stat = await fs.stat(path.join(MEDIA_DIR, storagePath)).catch(() => null);
    if (stat?.isFile() && stat.size > 0) {
      return recordCached(storagePath, "image/webp", stat.size, remoteUrl, true);
    }
  }

  try {
    // Move X-Plex-Token from the URL to a request header so the token does not
    // appear in HTTP access logs on the upstream server.
    const fetchUrl = new URL(normalizeHttpUrl(remoteUrl, { label: "artwork URL" }));
    const fetchHeaders = { Accept: "image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8" };
    const plexToken = fetchUrl.searchParams.get("X-Plex-Token");
    if (plexToken) {
      fetchUrl.searchParams.delete("X-Plex-Token");
      fetchHeaders["X-Plex-Token"] = plexToken;
    }
    const response = await fetchWithTimeout(fetchUrl.toString(), { headers: fetchHeaders }, 12_000);
    if (!response.ok) {
      // Don't persist rate-limit failures - they're transient and would block retries.
      if (response.status !== 429 && response.status !== 503) {
        await markPosterFailure(mediaKey, source, `HTTP ${response.status}`, remoteUrl, variant);
      }
      return null;
    }

    const contentType = response.headers.get("content-type") || "image/jpeg";
    if (!String(contentType).toLowerCase().startsWith("image/")) {
      await markPosterFailure(mediaKey, source, `Unexpected content type ${contentType}`, remoteUrl, variant);
      return null;
    }

    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > MAX_ARTWORK_BYTES) {
      await response.body?.cancel();
      await markPosterFailure(mediaKey, source, `Artwork exceeds ${MAX_ARTWORK_BYTES} bytes`, remoteUrl, variant);
      return null;
    }

    const chunks = [];
    let received = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > MAX_ARTWORK_BYTES) {
          await reader.cancel();
          await markPosterFailure(mediaKey, source, `Artwork exceeds ${MAX_ARTWORK_BYTES} bytes`, remoteUrl, variant);
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return persistBuffer(Buffer.concat(chunks, received), contentType, remoteUrl);
  } catch (error) {
    if (error?.name !== "AbortError") {
      await markPosterFailure(mediaKey, source, error?.message || String(error), remoteUrl, variant).catch(() => null);
    }
    return null;
  }
}

const selectByStoragePathStmt = db.prepare(
  "SELECT media_key, variant, source, original_url FROM poster_cache WHERE storage_path = ? AND status = 'cached' LIMIT 1",
);
const restoresInFlight = new Map();

function findPosterRowByStoragePath(storagePath = "") {
  const fromActive = selectByStoragePathStmt.get(storagePath);
  if (fromActive) return { row: fromActive, owner: null };
  if (!multiUserEnabled()) return null;
  for (const user of listNonAdminUsers()) {
    try {
      const tenantDb = getTenantDatabaseForUser(user.name);
      const row = tenantDb
        .prepare("SELECT media_key, variant, source, original_url FROM poster_cache WHERE storage_path = ? AND status = 'cached' LIMIT 1")
        .get(storagePath);
      if (row) return { row, owner: { name: user.name, dataDir: tenantDataDir(user.name, DATA_DIR), role: user.role || "user" } };
    } catch { /* ignore */ }
  }
  return null;
}

// A cached file that has gone missing from disk (a restore that skipped it, a moved
// data folder) is downloaded again from the source recorded for it. Returns the
// /media URL of the restored file, or null when no downloadable source is recorded.
export async function restoreMissingCachedArtwork(storagePath = "") {
  const found = findPosterRowByStoragePath(storagePath);
  const row = found?.row || null;
  const owner = found?.owner || null;
  // Only http(s) sources can be fetched again. Sanitized data-image uploads and
  // local /media paths have nothing to download.
  if (!row || !/^https?:\/\//i.test(row.original_url || "")) return null;
  // A source whose token or key was redacted when it was stored cannot be fetched
  // again: trying would fail and record a 24-hour failure for a poster that is
  // otherwise fine to retry from its real source later.
  if (storedUrlIsRedacted(row.original_url)) return null;
  if (!restoresInFlight.has(storagePath)) {
    const sizes = ARTWORK_SIZES[row.variant] || ARTWORK_SIZES.poster;
    const runRestore = () => cacheArtworkFromUrl(row.media_key, row.original_url, row.source, { variant: row.variant, ...sizes });
    const restore = (owner ? runWithUserContext(owner, runRestore) : runRestore())
      .catch(() => null)
      .finally(() => restoresInFlight.delete(storagePath));
    restoresInFlight.set(storagePath, restore);
  }
  const restored = await restoresInFlight.get(storagePath);
  return restored?.url || null;
}

async function markPosterFailure(mediaKey = "", source = "unknown", detail = "", remoteUrl = "", variant = "poster") {
  if (!mediaKey) return;
  upsertStmt.run({
    id: currentCacheIdFor(mediaKey, variant),
    media_key: mediaKey,
    variant,
    status: "failed",
    source,
    detail: String(detail || ""),
    original_url: sanitizedRemoteUrl(remoteUrl),
    storage_path: null,
    content_type: null,
    size_bytes: null,
    url: null,
    updated_at_ms: Date.now(),
  });
}
