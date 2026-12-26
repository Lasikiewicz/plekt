import { CompanionError, invalid } from "./errors.js";
import { NO_DATE } from "./reviewReasons.js";

// Validation of what the extension sends. Pure: no database and no clock.
export const COMPANION_CONTRACT = 1;
export const COMPANION_MIN_EXTENSION_VERSION = "0.1.0";
export const MAX_COMPANION_ITEMS = 50;
const SERVICES = new Set(["netflix", "primevideo"]);
const KINDS = new Set(["movie", "episode"]);
const CONTENT_TYPES = new Set(["main", "trailer", "other", "unknown"]);
const FIRST_SYNC_ACTIONS = new Set(["start", "finish", "skip"]);
const MAX_ID_LENGTH = 200;
const MAX_NAME_LENGTH = 100;
const MAX_TITLE_LENGTH = 500;
const MAX_TIME_MS = 8.64e15;
const MAX_SESSION_MS = 7 * 86_400_000;
// Services report slightly over 100 for a finished title. Anything higher is not a percentage.
const PROGRESS_OVERSHOOT = 105;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value, limit) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "");
const missing = (value) => value === undefined || value === null;

function identifier(value) {
  if (typeof value !== "string") return "";
  const id = value.trim();
  return id.length <= MAX_ID_LENGTH ? id : "";
}

// An unknown zone is stored as null and later falls back to the server's own.
function timeZone(value) {
  if (typeof value !== "string" || !value || value.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function parseEnvelope(body) {
  if (!isObject(body)) throw invalid("Send a JSON object");
  if (body.contract !== COMPANION_CONTRACT) {
    throw new CompanionError(400, "COMPANION_CONTRACT_UNSUPPORTED", "This version of the Companion extension does not match this Plekt", { contract: COMPANION_CONTRACT, minimumExtensionVersion: COMPANION_MIN_EXTENSION_VERSION });
  }
  const historyId = identifier(body.historyId);
  if (!historyId) throw invalid("historyId is required");
  if (!SERVICES.has(body.service)) throw invalid("service must be netflix or primevideo");
  const profileId = identifier(body.profile?.id);
  if (!profileId) throw invalid("profile.id is required");
  if (!missing(body.importId) && !identifier(body.importId)) throw invalid("importId is not valid");
  const client = isObject(body.client) ? body.client : {};
  return {
    historyId,
    service: body.service,
    profileId,
    profileName: text(body.profile.name, MAX_NAME_LENGTH),
    importId: missing(body.importId) ? "" : identifier(body.importId),
    client: { version: text(client.version, 32), browser: text(client.browser, 32) },
    timeZone: timeZone(client.timeZone),
  };
}

export function parseFirstSync(body) {
  const envelope = parseEnvelope(body);
  if (!FIRST_SYNC_ACTIONS.has(body.action)) throw invalid("action must be start, finish or skip");
  if (!missing(body.takeover) && typeof body.takeover !== "boolean") throw invalid("takeover must be true or false");
  return { ...envelope, action: body.action, takeover: body.takeover === true };
}

export function parseUpload(body) {
  const envelope = parseEnvelope(body);
  if (!Array.isArray(body.items) || !body.items.length) throw invalid("items must hold at least one item");
  if (body.items.length > MAX_COMPANION_ITEMS) {
    throw new CompanionError(400, "COMPANION_TOO_MANY_ITEMS", `Send at most ${MAX_COMPANION_ITEMS} items at a time`, { maxItems: MAX_COMPANION_ITEMS });
  }
  return { ...envelope, items: body.items.map((item) => parseItem(item, envelope.service)) };
}

// Season, episode and year are hints. A bad one rejects the item, so a mistake in an adapter is seen.
function wholeNumber(value, max) {
  if (missing(value)) return null;
  return Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
}

/** Returns { item } or { reason }. One bad item never refuses the rest of the request. */
export function parseItem(raw, service) {
  if (!isObject(raw)) return { reason: "invalid_item" };
  if (!KINDS.has(raw.kind)) return { reason: "invalid_kind" };
  const contentType = missing(raw.contentType) ? "unknown" : raw.contentType;
  if (!CONTENT_TYPES.has(contentType)) return { reason: "invalid_content_type" };
  const serviceItemId = identifier(raw.serviceItemId);
  if (!serviceItemId) return { reason: "invalid_service_item_id" };
  const title = text(raw.title, MAX_TITLE_LENGTH);
  if (!title) return { reason: "missing_title" };
  if (raw.watchedAt === undefined) return { reason: "missing_watched_at" };
  // null says the service gave no date. It is never made up: the item waits until the user fills one in.
  if (raw.watchedAt !== null && (!Number.isInteger(raw.watchedAt) || raw.watchedAt <= 0 || raw.watchedAt > MAX_TIME_MS)) return { reason: "invalid_watched_at" };
  let progress = null;
  if (!missing(raw.progress)) {
    if (typeof raw.progress !== "number" || !Number.isFinite(raw.progress) || raw.progress < 0 || raw.progress > PROGRESS_OVERSHOOT) return { reason: "invalid_progress" };
    progress = Math.min(raw.progress, 100);
  }
  if (!missing(raw.serviceFinished) && typeof raw.serviceFinished !== "boolean") return { reason: "invalid_service_finished" };
  if (raw.serviceFinished === true && (service !== "netflix" || raw.kind !== "episode")) return { reason: "service_finished_not_supported" };
  // How long the latest session lasted. Only Netflix gives the two times it is worked out from.
  const sessionMs = wholeNumber(raw.sessionMs, MAX_SESSION_MS);
  if (sessionMs === undefined) return { reason: "invalid_session_length" };
  if (sessionMs !== null && service !== "netflix") return { reason: "session_length_not_supported" };
  const season = wholeNumber(raw.season, 100_000);
  const episode = wholeNumber(raw.episode, 100_000);
  const year = wholeNumber(raw.year, 9999);
  if (season === undefined || episode === undefined || year === undefined) return { reason: "invalid_number" };
  return {
    item: {
      kind: raw.kind,
      contentType,
      serviceItemId,
      title,
      episodeTitle: text(raw.episodeTitle, MAX_TITLE_LENGTH),
      season,
      episode,
      year,
      watchedAt: raw.watchedAt ?? NO_DATE,
      progress,
      serviceFinished: raw.serviceFinished === true,
      sessionMs,
    },
  };
}
