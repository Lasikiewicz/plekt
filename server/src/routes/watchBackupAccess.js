// Who may do what on /api/watch-backups now that remote destinations are shared.
//
// The route follows the signed-in user's context (or /u/<name>/api/... for the
// install administrator acting on a user from the Users page). Destinations, the
// shared schedule, and deleting or downloading backup files are for the install
// administrator only. Everyone else gets a status-only view of their own
// backups: Back up now, restore, and the last result per destination.
import { isInstallAdminPrincipal } from "../utils/auth.js";
import { sendJson } from "../utils/http.js";
import {
  deleteRemoteBackup,
  deleteWatchBackup,
  downloadRemoteBackup,
} from "../utils/watchHistoryBackups.js";
import { isAdminBackupScope, saveUserBackupSchedule } from "../utils/sharedBackupScope.js";
import { saveSharedBackupSections, saveUserBackupSections } from "../utils/personalBackupSections.js";

const INSTALL_ADMIN_ACTIONS = new Set([
  "configure",
  "save-destination",
  "remove-destination",
  "test-destination",
  "device-start",
  "device-poll",
  "oauth-url",
  "oauth-exchange",
  "delete-backup",
  "delete-remote-backup",
  "set-user-schedule",
  "set-default-sections",
  "set-user-sections",
]);

const ADMIN_ONLY_MESSAGE = "Only the administrator can manage backup destinations, schedules and backup files.";

// principal comes from requireAdmin in the route. Returns { installAdmin }, or
// null after sending 403.
export function watchBackupAccess(principal, res) {
  if (!principal) return null;
  const installAdmin = isInstallAdminPrincipal(principal);
  // The root context holds the install administrator's own watch history.
  if (!installAdmin && isAdminBackupScope()) {
    sendJson(res, { error: ADMIN_ONLY_MESSAGE, code: "ADMIN_ONLY" }, 403);
    return null;
  }
  return { installAdmin };
}

// Sends 403 and returns true unless the install administrator is asking.
export function refuseUnlessInstallAdmin(res, access) {
  if (access.installAdmin) return false;
  sendJson(res, { error: ADMIN_ONLY_MESSAGE, code: "ADMIN_ONLY" }, 403);
  return true;
}

export function refuseInstallAdminAction(res, access, action) {
  return INSTALL_ADMIN_ACTIONS.has(action) && refuseUnlessInstallAdmin(res, access);
}

// Status-only destination view: no endpoints, account names, paths or secret flags.
export function statusForAccess(status, access) {
  if (access.installAdmin) return status;
  const { backupsDir: _dir, ...rest } = status;
  return {
    ...rest,
    destinations: (status.destinations || []).map((destination) => ({
      id: destination.id,
      type: destination.type,
      label: destination.label,
      enabled: destination.enabled,
      settings: {
        backupWatchHistory: destination.settings?.backupWatchHistory !== false,
      },
      secretFlags: {},
    })),
  };
}

// Actions added for shared destinations. Returns true when it answered.
export async function handleSharedBackupAction(res, action, body) {
  if (action === "delete-backup") {
    const filename = String(body.filename || "").trim();
    if (!filename) return sendJson(res, { error: "filename is required" }, 400), true;
    sendJson(res, { ok: true, ...deleteWatchBackup(filename) });
    return true;
  }
  if (action === "delete-remote-backup") {
    const id = String(body.destinationId || "").trim();
    const filename = String(body.filename || "").trim();
    if (!id || !filename) return sendJson(res, { error: "destinationId and filename are required" }, 400), true;
    sendJson(res, { ok: true, ...(await deleteRemoteBackup(id, filename)) });
    return true;
  }
  if (action === "set-user-schedule") {
    sendJson(res, { ok: true, schedule: saveUserBackupSchedule({ excluded: body.excluded === true }) });
    return true;
  }
  // What personal sections go into backups: the shared choice, and one user's
  // override (sections: null returns that user to the shared choice).
  if (action === "set-default-sections") {
    if (!Array.isArray(body.sections)) return sendJson(res, { error: "sections must be a list" }, 400), true;
    sendJson(res, { ok: true, sections: saveSharedBackupSections(body.sections) });
    return true;
  }
  if (action === "set-user-sections") {
    sendJson(res, { ok: true, sections: saveUserBackupSections(Array.isArray(body.sections) ? body.sections : null) });
    return true;
  }
  return false;
}

// GET ?remoteDownload=<file>&destinationId=<id> (install administrator only).
export async function sendRemoteBackupDownload(req, res, access) {
  if (refuseUnlessInstallAdmin(res, access)) return;
  const id = String(req.query?.destinationId || "").trim();
  try {
    const { name, buffer } = await downloadRemoteBackup(id, String(req.query?.remoteDownload || ""));
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.setHeader("Content-Length", String(buffer.length));
    return res.end(buffer);
  } catch (error) {
    return sendJson(res, { error: error.message }, 404);
  }
}
