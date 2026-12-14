import { normalizeWatchRecord } from "./dataRepo.js";
import { enqueueManualWatchReview } from "./manualWatchReview.js";
import { IMPLAUSIBLE_DATE_REVIEW_NOTE, isImplausibleWatchDate } from "./watchDatePlausibility.js";

// File import (decision 74): a record whose watched_at is a release day, a January 1 of the
// release year, before release or a placeholder is queued to Manual Review instead of inserted.
// A record carries a release date or year only when the file has one, so a file with neither
// is checked for placeholders only. Returns the records that may be inserted.
export function splitImplausibleImportRecords(records = [], { enqueue = enqueueManualWatchReview } = {}) {
  const accepted = [];
  const reviewed = [];
  for (const record of records) {
    const releaseDate = record?.release_date || record?.releaseDate || record?.premiered || record?.first_aired || "";
    const releaseYear = record?.release_year ?? record?.year ?? null;
    const watchedAt = record?.watched_at || record?.watchedAt || record?.watched_at_utc || record?.last_watched_at || "";
    if (!watchedAt || !isImplausibleWatchDate(watchedAt, releaseDate, releaseYear, { observed: true })) { accepted.push(record); continue; }
    const normalized = normalizeWatchRecord({ ...record, source: record?.source || "trakt_import" }, "trakt_import");
    const media = {
      title: normalized.title,
      type: normalized.media_type === "tv" ? "episode" : normalized.media_type,
      ids: { imdb: normalized.imdb_id || undefined, tmdb: normalized.tmdb_id || undefined, tvdb: normalized.tvdb_id || undefined },
      season: normalized.season ?? undefined,
      episode: normalized.episode ?? undefined,
      source: normalized.source,
      watched_at: normalized.watched_at,
      isValid: Boolean(normalized.title),
    };
    const result = media.isValid ? enqueue(media, {
      releaseDate: releaseDate || "",
      observedWatchedAt: normalized.watched_at || "",
      sourceFingerprint: `import_date_review:${normalized.source}:${normalized.title}:${normalized.watched_at}`,
      reason: IMPLAUSIBLE_DATE_REVIEW_NOTE,
      allowWhenUnwatched: true,
    }) : null;
    reviewed.push({ title: normalized.title, watched_at: normalized.watched_at, queued: Boolean(result?.queued), status: result?.status || "skipped" });
  }
  return { records: accepted, reviewed };
}
