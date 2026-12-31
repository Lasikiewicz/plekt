import path from "node:path";

// A user folder can outlive or be reused by another account: a user is removed
// and a new one takes the name, or a rename frees the folder. Everything held in
// memory for a folder is dropped here when its account goes, so the next owner
// starts from what is on disk.
//
// Each folder counts its owners. A user context remembers the count it started
// under (userContext.js), so work still running for the previous owner can be
// told apart from the new owner's. Imports nothing from the app: tenancy.js,
// which removes and renames accounts, must be able to use it.

const owners = new Map();
const listeners = new Set();

export function userFolderOwner(folder) {
  return owners.get(path.resolve(folder)) || 0;
}

// `listener(folder)` gets the resolved folder. Listeners live as long as the process.
export function onUserFolderForgotten(listener) {
  listeners.add(listener);
}

// For a Map or Set keyed by a user's folder or name, or with the folder as the
// first part of a "folder|..." or JSON [folder, ...] key.
export function forgetWithUserFolder(collection, onForget = null) {
  onUserFolderForgotten((folder) => {
    const jsonStart = `[${JSON.stringify(folder)},`;
    for (const key of [...collection.keys()]) {
      if (key === folder || key === path.basename(folder) || key.startsWith(`${folder}|`) || key.startsWith(jsonStart)) {
        onForget?.(collection.get(key));
        collection.delete(key);
      }
    }
  });
}

export function forgetUserFolder(folder) {
  const resolved = path.resolve(folder);
  owners.set(resolved, userFolderOwner(resolved) + 1);
  for (const listener of listeners) {
    try {
      listener(resolved);
    } catch (error) {
      console.error("[users] A user's in-memory state could not be dropped:", error?.message || error);
    }
  }
}
