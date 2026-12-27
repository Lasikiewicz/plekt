import crypto from "node:crypto";
import { db } from "../../db.js";
import { CompanionError } from "./errors.js";
import { NO_DATE } from "./reviewReasons.js";

// One first sync per service and profile. The cutoff is the moment the user
// first chose to import or to start from now, and it never moves afterwards.
const selectSync = db.prepare("SELECT * FROM companion_first_syncs WHERE service = ? AND profile_id = ?");
const listSyncs = db.prepare("SELECT service, profile_id, profile_name, state, cutoff_at, finished_at FROM companion_first_syncs ORDER BY service, profile_id");
const insertSync = db.prepare(`INSERT INTO companion_first_syncs (service, profile_id, profile_name, state, import_id, token_id, cutoff_at, started_at, updated_at)
  VALUES (@service, @profileId, @profileName, @state, @importId, @tokenId, @now, @now, @now)`);
const restartSync = db.prepare(`UPDATE companion_first_syncs SET state = 'importing', import_id = @importId, token_id = @tokenId,
  backup_name = CASE WHEN state = 'importing' THEN backup_name END, started_at = @now, finished_at = NULL, settled_at = NULL, updated_at = @now
  WHERE service = @service AND profile_id = @profileId`);
const finishSync = db.prepare("UPDATE companion_first_syncs SET state = 'finished', finished_at = @now, updated_at = @now WHERE service = @service AND profile_id = @profileId");
const renameProfile = db.prepare("UPDATE companion_first_syncs SET profile_name = @profileName WHERE service = @service AND profile_id = @profileId AND @profileName <> '' AND profile_name <> @profileName");

const importActive = () => new CompanionError(409, "COMPANION_IMPORT_ACTIVE", "An import is already running for this profile");
const importReplaced = () => new CompanionError(409, "COMPANION_IMPORT_REPLACED", "Another browser took over this import");
const choiceRequired = () => new CompanionError(409, "COMPANION_FIRST_SYNC_REQUIRED", "Choose what to do with the existing history for this profile first");

const answer = (row) => ({ state: row.state, cutoff: row.cutoff_at, ...(row.state === "importing" ? { importId: row.import_id } : {}) });

export function listFirstSyncs() {
  return listSyncs.all().map((row) => ({
    service: row.service,
    profile: { id: row.profile_id, name: row.profile_name },
    state: row.state,
    cutoff: row.cutoff_at,
    finishedAt: row.finished_at ?? null,
  }));
}

function start(request, row, params) {
  if (!row) return insertSync.run({ ...params, state: "importing", importId: crypto.randomUUID() });
  if (row.state === "importing") {
    if (request.takeover) return restartSync.run({ ...params, importId: crypto.randomUUID() });
    // The browser that started it asked again, so its first answer was lost.
    if (row.token_id === params.tokenId) return null;
    throw importActive();
  }
  // A finished or skipped profile imports again only when the user asked, which the extension says with takeover.
  if (request.takeover) restartSync.run({ ...params, importId: crypto.randomUUID() });
  return null;
}

function finish(request, row, params) {
  if (!row) throw choiceRequired();
  if (!request.importId) throw importActive();
  if (request.importId !== row.import_id) throw importReplaced();
  // Repeating a finish whose answer was lost changes nothing.
  if (row.state === "importing") finishSync.run(params);
}

function skip(row, params) {
  if (!row) insertSync.run({ ...params, state: "skipped", importId: null });
  else if (row.state === "importing") throw importActive();
}

/** Runs inside the caller's write transaction. */
export function changeFirstSync(request, tokenId, now) {
  const row = selectSync.get(request.service, request.profileId);
  const params = { service: request.service, profileId: request.profileId, profileName: request.profileName, tokenId, now };
  if (request.action === "start") start(request, row, params);
  else if (request.action === "finish") finish(request, row, params);
  else skip(row, params);
  renameProfile.run({ service: params.service, profileId: params.profileId, profileName: params.profileName });
  return answer(selectSync.get(request.service, request.profileId));
}

/**
 * Checks an upload against the profile's choice and returns how to treat one
 * watch time: "first_sync", "normal" or "ignored" (before a "start from now").
 */
export function uploadClassifier(upload) {
  const row = selectSync.get(upload.service, upload.profileId);
  if (!row) throw choiceRequired();
  if (upload.importId && upload.importId !== row.import_id) throw importReplaced();
  if (row.state === "importing" && !upload.importId) throw importActive();
  renameProfile.run({ service: upload.service, profileId: upload.profileId, profileName: upload.profileName });
  return (watchedAt) => {
    // Anything sent under this import belongs to it, even if it arrives after finish.
    if (upload.importId) return "first_sync";
    // The extension sends an item without a date only when its place in the list is after the choice.
    if (watchedAt === NO_DATE || watchedAt >= row.cutoff_at) return "normal";
    return row.state === "skipped" ? "ignored" : "first_sync";
  };
}
