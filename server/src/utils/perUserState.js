import path from "node:path";
import { getActiveDataDir, getUserContext, isFormerOwnerContext } from "./userContext.js";
import { onUserFolderForgotten } from "./userFolders.js";

// One process runs every user's scheduler tick in turn, so cadence state kept
// in a module variable is shared by all of them: the admin's run would mark the
// work done before an added user's turn came round. Each call returns the
// state object for the active user's data folder, created on first use.
//
// maxEntries bounds memory for large per-user state (the history caches): the
// least recently used folder's state is dropped first and is rebuilt from its
// database on that user's next read. Leave it unset for small cadence state,
// where dropping an entry would reset a timer.
//
// When a folder's account is removed or renamed its state goes (userFolders.js).
// Work still running for the former owner then gets a state of its own, so it
// cannot fill the one a new account with the same name starts with.
export function createPerUserState(initial, { maxEntries = 0 } = {}) {
  const states = new Map();
  const formerOwners = new WeakMap();
  onUserFolderForgotten((folder) => states.delete(folder));
  const limit = Math.max(0, Math.floor(Number(maxEntries) || 0));
  return () => {
    if (isFormerOwnerContext()) {
      const context = getUserContext();
      if (!formerOwners.has(context)) formerOwners.set(context, initial());
      return formerOwners.get(context);
    }
    const key = path.resolve(getActiveDataDir());
    let state = states.get(key);
    if (state) {
      if (limit) {
        // Map keeps insertion order; re-inserting marks this folder most recent.
        states.delete(key);
        states.set(key, state);
      }
      return state;
    }
    state = initial();
    states.set(key, state);
    if (limit) {
      while (states.size > limit) states.delete(states.keys().next().value);
    }
    return state;
  };
}
