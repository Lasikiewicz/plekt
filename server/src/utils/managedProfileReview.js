// Approving a play from a Plex managed-user move that Manual Review held for its date. It is saved in Plekt only: nothing
// from a move goes to a tracker or to another server by itself, and no server is asked about it.
import { db } from "../db.js";
import { invalidateHistoryDerivedCaches } from "./dataRepo.js";
import { resolveWatchImportDate } from "./watchDates.js";
import { insertManagedPlay } from "./managedProfileImport.js";
import { manualWatchReviewMedia, setManualWatchReviewStatus } from "./manualWatchReview.js";
import { isAuthoritativeRestoreActive } from "./configStore.js";

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

export async function approveManagedImportReview(review, requestedMode = "", requestedWatchedAt = "") {
  if (isAuthoritativeRestoreActive()) throw fail("An authoritative watch-history restore is active; manual watch-state changes are paused until it completes.");
  const media = manualWatchReviewMedia(review);
  const mode = String(requestedMode || "detected").toLowerCase();
  let chosen;
  if (requestedWatchedAt) chosen = Date.parse(requestedWatchedAt);
  else if (mode === "now") chosen = Date.now();
  else if (mode === "detected") chosen = Number(review.created_at || review.updated_at);
  else if (["release_day", "episode_timing"].includes(mode)) {
    chosen = Date.parse(resolveWatchImportDate({ mode, manualMark: true, releaseDate: review.release_date, fallbackDate: review.observed_watched_at, media }).watchedAt || "");
  }
  if (!Number.isFinite(chosen)) throw fail("A valid manual watch date and time is required.", 400);
  if (chosen > Date.now() + 60_000) throw fail("The manual watch date and time cannot be in the future.", 400);
  const episode = media.type === "episode";
  const id = db.transaction(() => {
    const saved = insertManagedPlay({
      media_type: media.type, title: episode ? "" : media.title, show_title: episode ? media.showTitle || String(media.title).replace(/ - S\d+E\d+$/, "") : "",
      season: media.season ?? null, episode: media.episode ?? null, viewed_at: chosen,
      imdb_id: media.ids?.imdb, tmdb_id: media.ids?.tmdb, tvdb_id: media.ids?.tvdb,
    });
    const [, serverId, accountId, historyKey] = String(review.source_fingerprint || "").split("|");
    db.prepare("UPDATE managed_profile_imported SET outcome='added', watch_record_id=? WHERE server_id=? AND account_id=? AND history_key=?").run(saved, serverId || "", Number(accountId) || 0, historyKey || "");
    return saved;
  }).immediate();
  const updated = setManualWatchReviewStatus(review.id, "approved", mode);
  await invalidateHistoryDerivedCaches("approveManagedImportReview", { skipUpNextAutoSync: true }).catch(() => null);
  return { id: review.id, status: "approved", mode, watchedAt: new Date(chosen).toISOString(), watchRecordId: id, syncStatus: "settled", targetStates: [], review: updated };
}
