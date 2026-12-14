import { db } from "../db.js";
import { updateWatchRecord } from "./dataRepo.js";

// Pull in "merge_identity" actions (plans from syncWizardIdentityFixes.identityMergePlans): one episode Plekt holds
// under two identities, only one of which a server matches. Apply moves the other identity's watch history rows
// onto the matched identity's IDs through the Edit IDs path (updateWatchRecord), which also moves the row's media
// key and folds its watch state into the kept key. Dispatch state is preserved, so nothing is re-sent to servers
// or trackers. Reads below are SELECTs only; every write goes through updateWatchRecord.
export const MERGE_ACTION_KIND = "merge_identity";

const clean = (value) => String(value ?? "").trim().toLowerCase();
const rowIds = (row) => ({ imdb: clean(row.imdb_id), tmdb: clean(row.tmdb_id), tvdb: clean(row.tvdb_id) });
const holds = (row, ids) => ["imdb", "tvdb"].every((name) => !ids[name] || rowIds(row)[name] === clean(ids[name]));

const historyRow = (id) => db.prepare("SELECT id, media_key, imdb_id, tmdb_id, tvdb_id, season, episode FROM watch_history WHERE id = ?").get(String(id));
const playstateAt = (mediaKey) => db.prepare("SELECT media_key, state FROM playstate WHERE media_key = ?").get(String(mediaKey));
const historyAt = (mediaKey) => db.prepare("SELECT COUNT(*) AS n FROM watch_history WHERE media_key = ?").get(String(mediaKey)).n;

export function createMergeHandlers({ update = updateWatchRecord } = {}) {
  return {
    async recheck(action) {
      const { historyIds = [], drop, keep } = action.payload;
      const rows = historyIds.map(historyRow);
      if (rows.every((row) => !row || holds(row, keep.ids))) return { skip: true, reason: "already_merged" };
      if (rows.some((row) => row && !holds(row, drop.ids) && !holds(row, keep.ids))) return { skip: true, reason: "ids_changed_since_preview" };
      // The identity the rows move onto must still exist in Plekt.
      if (!playstateAt(keep.mediaKey) && !historyAt(keep.mediaKey)) return { skip: true, reason: "kept_identity_gone" };
      return { ok: true };
    },

    async apply(action) {
      const { historyIds = [], drop, keep } = action.payload;
      const moved = [];
      for (const id of historyIds) {
        const row = historyRow(id);
        if (!row || !holds(row, drop.ids)) continue;
        const result = await update(id, { imdb_id: keep.ids.imdb || "", tmdb_id: keep.ids.tmdb || "", tvdb_id: keep.ids.tvdb || "" }, { preserveDispatchState: true, auditSource: "full_sync_wizard" });
        if (!result?.ok) throw new Error(result?.error || `Watch record ${id} could not be updated`);
        moved.push(String(id));
      }
      return { outcome: { moved, from: drop.mediaKey, to: keep.mediaKey } };
    },

    // Plekt's own tables: every listed row now carries the kept IDs, and nothing is left under the dropped key.
    async readback(action) {
      const { historyIds = [], drop, keep } = action.payload;
      const rows = historyIds.map(historyRow).filter(Boolean);
      const applied = rows.every((row) => holds(row, keep.ids) && row.media_key === keep.mediaKey) && !historyAt(drop.mediaKey) && !playstateAt(drop.mediaKey);
      return { applied, outcome: { keptState: playstateAt(keep.mediaKey)?.state || null } };
    },
  };
}
