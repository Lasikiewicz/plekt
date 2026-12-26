import { isAuthoritativeRestoreActive } from "../configStore.js";
import { getPlektRestoreJob } from "../plektRestore.js";
import { CompanionError } from "./errors.js";

// A full backup restore keeps its progress in memory and does not set the
// normal restore flag, so both are checked. It holds back every user: their
// extension simply tries again later.
export function companionRestoreActive() {
  return isAuthoritativeRestoreActive() || ["verifying", "importing"].includes(getPlektRestoreJob()?.status);
}

export function assertNoRestoreForCompanion() {
  if (companionRestoreActive()) {
    throw new CompanionError(409, "RESTORE_ACTIVE", "A restore is running. Try again when it completes.");
  }
}
