// Runs one step of a managed-user move as the receiving Plekt user. Looked up for every step, so a rename is followed and
// a removed or stopped user is never written to through a stale folder.
import { ManagedProfileError } from "./managedProfileSource.js";
import { ensureUserAccountId, findUserByAccountId } from "./tenancy.js";
import { runWithUserContext } from "./userContext.js";

export function inMoveUser(userId, work) {
  const user = findUserByAccountId(userId);
  if (!user) throw new ManagedProfileError("USER_REMOVED", "This Plekt user no longer exists.", 404);
  if (user.disabled || user.stopped) throw new ManagedProfileError("USER_STOPPED", "This Plekt user is stopped or disabled. Start it first.");
  return runWithUserContext(user, work);
}

export function moveUserId(userName) {
  const id = ensureUserAccountId(userName);
  if (!id) throw new ManagedProfileError("NO_SUCH_USER", "No such user.", 404);
  return id;
}
