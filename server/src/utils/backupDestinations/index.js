// Pluggable remote backup destinations. Each adapter exposes the same contract so
// the backup lifecycle in watchHistoryBackups.js can treat every target uniformly:
//
//   testConnection()              -> { ok, detail }
//   upload(localPath, remoteName) -> { bytes, durationMs }
//   list()                        -> [{ name, sizeBytes, createdAt }]
//   download(remoteName)          -> Buffer        (used to restore from a remote)
//   delete(remoteName)            -> void
//
// Adapters receive the full destination record ({ id, type, label, settings, secrets })
// plus a `persistSecrets(partial)` callback used to write back rotated OAuth refresh
// tokens. Everything goes over the global fetch (undici) - no extra dependencies.
import path from "node:path";
import { createFolderAdapter } from "./folder.js";
import { createWebdavAdapter } from "./webdav.js";
import { createS3Adapter } from "./s3.js";
import { createOneDriveAdapter } from "./onedrive.js";
import { createDropboxAdapter, folderPath as dropboxFolderPath } from "./dropbox.js";

export const DESTINATION_TYPES = ["folder", "backblaze", "webdav", "s3", "onedrive", "dropbox"];

// A user's folder name inside a shared destination: lowercase letters, digits,
// dash and underscore only, so it can never climb out of the destination folder.
export const BACKUP_FOLDER_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function joinRemotePath(base, child) {
  const parent = String(base || "").trim().replace(/\/+$/, "");
  return parent ? `${parent}/${child}` : child;
}

// The same destination record, pointed at one user's subfolder. Every adapter
// lists only the files directly inside its folder, so a user's listing and
// retention never see another user's subfolder or the files above it.
export function destinationWithSubfolder(destination, folderKey) {
  const key = String(folderKey || "");
  if (!key) return destination;
  if (!BACKUP_FOLDER_KEY_PATTERN.test(key)) throw new Error("Invalid backup folder name");
  const settings = { ...(destination?.settings || {}) };
  switch (destination?.type) {
    case "folder": {
      const base = String(settings.path || "").trim();
      settings.path = base ? path.join(base, key) : "";
      break;
    }
    case "backblaze":
    case "s3":
      settings.prefix = joinRemotePath(String(settings.prefix || "").replace(/^\/+/, ""), key);
      break;
    case "webdav":
      settings.directory = joinRemotePath(String(settings.directory || "").replace(/^\/+/, ""), key);
      break;
    case "onedrive":
      settings.folder = joinRemotePath(settings.folder, key);
      break;
    case "dropbox":
      settings.folder = `${dropboxFolderPath(destination)}/${key}`;
      break;
    default:
      throw new Error(`Unknown backup destination type: ${destination?.type || "(none)"}`);
  }
  return { ...destination, settings };
}

export function createAdapter(destination, hooks = {}) {
  const persistSecrets = typeof hooks.persistSecrets === "function" ? hooks.persistSecrets : () => {};
  switch (destination?.type) {
    case "folder":
      return createFolderAdapter(destination, { persistSecrets });
    case "backblaze": // Backblaze B2 speaks the S3 API; the adapter derives its endpoint.
    case "s3":
      return createS3Adapter(destination, { persistSecrets });
    case "webdav":
      return createWebdavAdapter(destination, { persistSecrets });
    case "onedrive":
      return createOneDriveAdapter(destination, { persistSecrets });
    case "dropbox":
      return createDropboxAdapter(destination, { persistSecrets });
    default:
      throw new Error(`Unknown backup destination type: ${destination?.type || "(none)"}`);
  }
}
