import { getOnboardingState } from "./onboardingStore.js";

// What Plekt dates a watched title with when its watch date is not known (no date, a placeholder, or a date
// that is only the day the history was imported). "hold" keeps the title on the Initial sync page to be decided
// one by one; the other choices date every such title the same way during the initial sync.
export const UNKNOWN_WATCH_DATE_CHOICES = Object.freeze(["hold", "release_date", "neighbour_episode"]);
export const DEFAULT_UNKNOWN_WATCH_DATE = "hold";

export function normalizeUnknownWatchDate(value) {
  return UNKNOWN_WATCH_DATE_CHOICES.includes(value) ? value : DEFAULT_UNKNOWN_WATCH_DATE;
}

export function unknownWatchDatePolicy() {
  try { return normalizeUnknownWatchDate(getOnboardingState().acknowledgements?.unknownWatchDate); } catch { return DEFAULT_UNKNOWN_WATCH_DATE; }
}

const DAY_MS = 86_400_000;

/**
 * True when a history or playstate row's date is only the day it was imported: an import row (historical
 * import or a *_import source) whose watched_at falls on the same UTC day it was created or last written. A real earlier play is never
 * stamped that way, so it is treated as not known. Live plays (webhooks, plugins) are never affected.
 */
export function isImportDayDate(row = {}) {
  const created = Number(row.created_at || row.updated_at);
  if (!Number.isFinite(created) || created <= 0) return false;
  let ingest = "";
  const provenance = row.watch_provenance;
  if (provenance && typeof provenance === "object") ingest = String(provenance.ingest_path || "");
  else { try { ingest = String(JSON.parse(provenance || "{}")?.ingest_path || ""); } catch { /* unparseable provenance */ } }
  const imported = ingest === "historical_import" || /_import$/.test(String(row.source || row.last_source || ""));
  // Plex logged when these were played, so one from today really is from today.
  if (!imported || String(row.source || row.last_source || "") === "managed_profile_import") return false;
  // Last, because it is the costly part and most rows are not imports. An unreadable date is never equal.
  return Math.floor(Date.parse(String(row.watched_at || "")) / DAY_MS) === Math.floor(created / DAY_MS);
}
