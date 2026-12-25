import { enqueueManualWatchReview } from "./manualWatchReview.js";
import { IMPLAUSIBLE_DATE_REVIEW_NOTE } from "./watchDatePlausibility.js";

// Force Sync and initial-sync collectors mark an item `needsDateReview` when its only watch date
// is a release day, a January 1 placeholder, a pre-release date or another placeholder (decision
// 74). Those items are queued to the existing Manual Review list and removed from the write set,
// so nothing is imported automatically. Returns the items that are safe to write.
export function routeImplausibleDatesToReview(items = [], { logger = () => {}, enqueue = enqueueManualWatchReview } = {}) {
  const writable = [];
  let queued = 0;
  for (const item of items) {
    if (!item?.needsDateReview) { writable.push(item); continue; }
    const { needsDateReview, releaseDate, reviewOrigin, ...media } = item;
    try {
      enqueue({ ...media, ...reviewOrigin }, {
        releaseDate: releaseDate || "",
        observedWatchedAt: "",
        // Built without the review origin, so a review dismissed before it was stored does not come back.
        sourceFingerprint: `date_review:${media.source || ""}:${media.itemId || media.title}:${media.watched_at || ""}`,
        reason: IMPLAUSIBLE_DATE_REVIEW_NOTE,
      });
      queued += 1;
    } catch (error) {
      logger(`${media.title}: could not queue the implausible watch date for review (${error.message || error}); skipped, nothing written.`);
    }
  }
  if (queued) logger(`${queued} item${queued === 1 ? "" : "s"} with a release-day or placeholder watch date queued to Manual Review instead of being imported.`);
  return writable;
}
