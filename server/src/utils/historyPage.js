import crypto from "node:crypto";
import { brandEnv } from "./brandEnv.js";
import { queryHistoryArtwork, queryWatchHistory } from "./dataRepo.js";
import { createRequestAbortSignal, sendJson } from "./http.js";
import { isAbortError } from "./historySearch.js";
import { getActiveDataDir } from "./userContext.js";

const noStore = { "Cache-Control": "private, no-store" };

export function historyCursorEnabled() {
  return brandEnv("DISABLE_HISTORY_CURSOR") !== "1";
}

function readCursor(token, queryKey) {
  try {
    const cursor = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (cursor.queryKey === queryKey && Number.isSafeInteger(cursor.version)
      && typeof cursor.after?.id === "string" && cursor.after.id.length <= 256
      && (cursor.after.watchedAt === null || typeof cursor.after.watchedAt === "string")) return cursor;
  } catch {
    // The browser can restart a cursor that belongs to a different traversal.
  }
  return null;
}

export async function handleHistoryPage(req, res) {
  if (req.query.artworkIds !== undefined) {
    const ids = [...new Set(String(req.query.artworkIds).split(",").filter(Boolean))].slice(0, 500);
    const artwork = ids.length ? await queryHistoryArtwork(ids) : { historyArtwork: [] };
    return sendJson(res, artwork, 200, noStore);
  }

  const search = String(req.query.search || "");
  const mediaType = String(req.query.mediaType || "");
  const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 50, 1), 500);
  const queryKey = crypto.createHash("sha256").update(JSON.stringify([getActiveDataDir(), search, mediaType])).digest("base64url");
  const token = String(req.query.cursor || "");
  const page = token ? readCursor(token, queryKey) : {};
  const { signal, cleanup } = createRequestAbortSignal(res);
  try {
    const result = page ? await queryWatchHistory({ search, mediaType, limit: limit + 1, dedupe: false, page, signal }) : { restart: true };
    if (signal.aborted || res.writableEnded) return;
    if (result.restart) return sendJson(res, { restart: true }, 200, noStore);

    const { history, hasMore, version, after } = result;
    const nextCursor = after ? Buffer.from(JSON.stringify({ queryKey, version, after })).toString("base64url") : null;
    return sendJson(res, { history, hasMore, nextCursor, version }, 200, noStore);
  } catch (error) {
    if (isAbortError(error) || signal.aborted || res.writableEnded) return;
    throw error;
  } finally {
    cleanup();
  }
}
