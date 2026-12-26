// One read of a Plex managed profile into a Plekt user's holding area. Plex is read as the install administrator and the
// plays are saved in the chosen user's database. Watch history is never touched, so nothing syncs.
import { yieldToEventLoop } from "./eventLoop.js";
import { ManagedProfileError, identifyPlay, listManagedProfiles, openPinnedPlexServer, ownedPlexConnection, readLibraryMap, readProfileHistory } from "./managedProfileSource.js";
import { beginHeldRead, clearSupersededPlays, completeHeldRead, failHeldRead, finishHeldRead, heldReadIsCurrent, saveHeldBatch } from "./managedProfileHolding.js";
import { listMediaConnections } from "./mediaConnectionRepo.js";
import { inMoveUser as inUser, moveUserId } from "./managedProfileUser.js";
import { runAsAdmin } from "./userContext.js";

const SAVE_BATCH = 250;

const replaced = () => new ManagedProfileError("READ_REPLACED", "This read was stopped by a restore, a wipe or a newer read.");

export async function startManagedProfileRead({ userName, connectionId, accountId, onProgress = () => {} }, deps = {}) {
  const { connection, profile } = await runAsAdmin(async () => {
    const owned = await ownedPlexConnection(connectionId, deps);
    const found = (await listManagedProfiles(owned, deps)).find((entry) => entry.id === accountId);
    if (!found) throw new ManagedProfileError("NOT_A_MANAGED_PROFILE", "That is not a managed profile in this Plex Home.", 400);
    return { connection: owned, profile: found };
  });
  const userId = moveUserId(userName);
  const read = inUser(userId, () => {
    if (listMediaConnections({ provider: "plex" }).some((entry) => String(entry.remoteUserId) === String(connection.remoteUserId))) {
      throw new ManagedProfileError("USER_IS_SERVER_OWNER", "This Plekt user is signed in as the Plex server's owner. Choose the person who used the managed profile.");
    }
    return beginHeldRead({ serverId: connection.serverId, accountId, profileTitle: profile.title });
  });
  if (!read) throw new ManagedProfileError("READ_RUNNING", "A read is already running for this user.");
  return { moveId: read.moveId, done: runRead({ read, userId, connection, accountId, onProgress }, deps) };
}

async function runRead({ read, userId, connection, accountId, onProgress }, deps) {
  try {
    const { plays, library, other } = await runAsAdmin(async () => {
      const { get } = await openPinnedPlexServer(connection, deps);
      const guarded = async (path) => {
        if (!inUser(userId, () => heldReadIsCurrent(read))) throw replaced();
        return get(path);
      };
      const history = await readProfileHistory(guarded, accountId, { onProgress });
      const known = history.filter((play) => ["movie", "episode"].includes(play.type));
      return { plays: known, library: await readLibraryMap(guarded, known), other: history.length - known.length };
    });
    const counts = { total: plays.length, matched: 0, deleted: 0, changed: 0, no_ids: 0, other };
    for (let index = 0; index < plays.length; index += SAVE_BATCH) {
      const batch = plays.slice(index, index + SAVE_BATCH).map((play) => ({ ...play, ...identifyPlay(play, library) }));
      for (const play of batch) counts[play.match] += 1;
      if (!inUser(userId, () => saveHeldBatch(read, batch))) throw replaced();
      await yieldToEventLoop();
    }
    if (!inUser(userId, () => completeHeldRead(read, counts))) throw replaced();
    return { ok: true, counts };
  } catch (error) {
    const known = error instanceof ManagedProfileError;
    if (!known) console.error("[managed-profile] Read failed:", error?.message || error);
    const message = known ? error.message : "The read failed. The last complete read was kept.";
    try { inUser(userId, () => failHeldRead(read, message)); } catch { /* the user was removed or stopped */ }
    return { ok: false, code: known ? error.code : "READ_FAILED", error: message };
  } finally {
    finishHeldRead(read);
    try { await inUser(userId, () => clearSupersededPlays(read.moveId)); } catch { /* the user was removed or stopped; maintenance clears it */ }
  }
}
