import { db } from "../../db.js";
import { CompanionError } from "./errors.js";
import { companionRestoreActive } from "./restoreGate.js";
import { SERVICE_NAMES } from "./sources.js";

// When an import is over. The browser says when it has sent everything (`state`), and the job says when
// Plekt has dealt with all of it (`settled_at`). Until then its entries cannot be answered, by nobody.
// Afterwards nothing locks it again except a new import of the same profile.

// An entry that keeps failing on its own does not hold the import up after this many tries, which takes about
// 7 minutes (RETRY_DELAYS_MS in matchStore.js). The job goes on trying, and in the end it waits for the user.
export const LATER_AFTER_TRIES = 3;

/** `s` is a row of companion_first_syncs. A browser disconnected in Settings sends nothing more, so what it sent is then the whole import. */
export const READING = "(s.state = 'importing' AND EXISTS (SELECT 1 FROM companion_tokens t WHERE t.id = s.token_id))";
const RUNNING = "(s.state <> 'skipped' AND s.settled_at IS NULL)";
export const RUNNING_SERVICES = `SELECT s.service FROM companion_first_syncs s WHERE ${RUNNING}`;
// Everything has arrived, matched and is saved. What is left is the check of entries without progress.
const READY = `${RUNNING} AND NOT ${READING} AND NOT EXISTS (SELECT 1 FROM companion_observations o WHERE o.service = s.service AND o.profile_id = s.profile_id
  AND o.sync_class = 'first_sync' AND (o.status = 'matched' OR (o.status IN ('received', 'matching') AND o.match_attempts < ${LATER_AFTER_TRIES})))`;

const selectRunningServices = db.prepare(RUNNING_SERVICES).pluck();
const isRunning = db.prepare(`SELECT 1 FROM companion_first_syncs s WHERE s.service = ? AND s.profile_id = ? AND ${RUNNING}`).pluck();
const selectReady = db.prepare(`SELECT s.service, s.profile_id, s.import_id FROM companion_first_syncs s WHERE ${READY}`);
const settle = db.prepare("UPDATE companion_first_syncs SET settled_at = @now WHERE service = @service AND profile_id = @profile_id AND settled_at IS NULL");
// The import belongs to the browser that sends it. One that was connected again goes on where it stopped, so then it runs again.
const noteUpload = db.prepare(`UPDATE companion_first_syncs SET updated_at = @now, settled_at = CASE WHEN token_id = @tokenId THEN settled_at END, token_id = @tokenId
  WHERE service = @service AND profile_id = @profileId AND import_id = @importId AND state = 'importing'`);

export const importKey = ({ service, profile_id }) => `${service}|${profile_id}`;
export const runningServices = () => new Set(selectRunningServices.all());

/** Imports with nothing left to match or save. */
export const readyImports = () => selectReady.all();

/** Runs inside the write that stores an upload. */
export function noteImportUpload({ service, profileId, importId }, tokenId, now) {
  if (importId) noteUpload.run({ service, profileId, importId, tokenId, now });
}

/** Ends every ready import for which `isDone` says that its last check is over too. */
export const settleImports = db.transaction((isDone, now) => {
  if (companionRestoreActive()) return;
  for (const row of readyImports()) if (isDone(row)) settle.run({ service: row.service, profile_id: row.profile_id, now });
});

/** Runs inside the write that saves an answer. `rows` are stored items. */
export function assertImportsOver(rows) {
  const row = rows.find((item) => isRunning.get(item.service, item.profile_id));
  if (row) throw new CompanionError(409, "COMPANION_IMPORT_RUNNING", `The ${SERVICE_NAMES[row.service]} import is still running, so nothing was changed. You can answer when it is finished.`);
}
