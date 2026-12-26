import { db } from "../db.js";
import { getConnectionConfig, listEffectiveServerConnections } from "./connectionConfig.js";
import { POSITION_KEPT, readInitialSyncHeader } from "./initialSyncStore.js";
import { isSameTitle } from "./leftOutTitles.js";
import { PARTIAL_MIN_MS, partialIsCountable } from "./resumeAuthority.js";
import { defaultProviderOps } from "./syncWizardProviderOps.js";

// Titles the person is part way through on a server when the first sync, or a later Send watched to servers, reaches
// them. Marking such a title watched clears its position there, so it is left as it is. The row is finished (nothing to answer, sync is not
// held) and keeps this reason, so scheduled sync's repair of unplayed items leaves the title alone as well while the
// position is still there. A watch from after that transfer goes everywhere as usual.

export { POSITION_KEPT };
export const POSITION_KEPT_DETAIL = "Part watched on this server, so its position was kept and it was not marked watched there.";
const SILO_LIST_MS = 60_000;

// A position under a minute (or 2%) does not count as part watched, the same rule resume sync uses.
export const isPartWatched = ({ played, positionMs = 0, durationMs = 0 } = {}) => played !== true
  && (durationMs > 0 ? partialIsCountable({ positionMs, durationMs }) : positionMs >= PARTIAL_MIN_MS);

/** Reads items for a position that would be lost. One instance per run: Silo's list is read once a minute, not per title. */
export function createPositionReader(ops = defaultProviderOps, now = Date.now) {
  const lists = new Map();
  const siloList = async (connection, key) => {
    const known = lists.get(key);
    if (known && now() - known.at < SILO_LIST_MS) return known.rows;
    const rows = await ops.readSiloPositions(connection);
    lists.set(key, { at: now(), rows });
    return rows;
  };
  // `seen` is what the caller has just read for `itemIds[0]`.
  return async ({ provider, connection, connectionId, itemIds, seen = null }) => {
    if (provider === "silo" && ops.readSiloPositions) {
      const rows = await siloList(connection, connectionId);
      if (itemIds.some((id) => isPartWatched(rows.get(String(id))))) return true;
    }
    if (seen && isPartWatched(seen)) return true;
    for (const id of seen ? itemIds.slice(1) : itemIds) {
      if (ops.readState && isPartWatched(await ops.readState(provider, connection, String(id)))) return true;
    }
    return false;
  };
}

const keptRows = db.prepare("SELECT item_json FROM initial_sync_items WHERE job_id=? AND status='completed' AND json_extract(item_json,'$.reason')=?");

// A later send has no job of its own. The titles it kept are stored beside the first sync's rows under this ID, so
// backups and a history wipe cover them. The Initial sync page reads only its own job and never shows them.
const SEND_JOB = "send-watched";
const saveSendRow = db.prepare("INSERT OR REPLACE INTO initial_sync_items(job_id,destination,item_id,item_json,status,detail) VALUES(?,?,?,?,'completed',?)");
const dropSendRow = db.prepare("DELETE FROM initial_sync_items WHERE job_id=? AND destination=? AND item_id=?");

/** Send watched to servers finished one title: keep it in the list if its position was kept, take it off otherwise. */
export function rememberSendOutcome(connectionId, row) {
  if (row.status !== "completed") return;
  const { status, detail, ...item } = row;
  if (row.reason === POSITION_KEPT) saveSendRow.run(SEND_JOB, connectionId, row.id, JSON.stringify({ ...item, keptAt: Date.now() }), detail);
  else dropSendRow.run(SEND_JOB, connectionId, row.id);
}

/** The titles the first sync and later sends left part watched. Read once per repair pass. */
export function listKeptPositions(job = readInitialSyncHeader()) {
  const read = (id) => keptRows.all(id, POSITION_KEPT).map((row) => JSON.parse(row.item_json));
  return [...(job?.id ? read(job.id).map((row) => ({ ...row, keptAt: Number(job.startedAt) || 0 })) : []), ...read(SEND_JOB)];
}

/**
 * The servers of one app a repair may still mark: null when nothing is kept for this title, else the others.
 * `media.watched_at` is Plekt's own date. A server that cannot be read now is left alone until the next check.
 */
export async function serversWithoutKeptPosition(config, provider, media, { kept, targets = null, itemId = "", sourceConnectionId = "", reader = createPositionReader() }) {
  const mine = kept.filter((row) => !(Date.parse(media.watched_at) > row.keptAt)
    && ((row.connectionId === sourceConnectionId && (row.itemIds || []).map(String).includes(String(itemId))) || isSameTitle(row, media)));
  const all = listEffectiveServerConnections(config, { provider }).map((conn) => conn.connectionId || `legacy:${provider}`);
  const protectedIds = new Set();
  for (const row of mine.filter((entry) => all.includes(entry.connectionId))) {
    const connection = getConnectionConfig(config, row.connectionId);
    const there = !connection || await reader({ provider, connection, connectionId: row.connectionId, itemIds: (row.itemIds || []).map(String) }).catch(() => true);
    if (there) protectedIds.add(row.connectionId);
  }
  if (!protectedIds.size) return null;
  return (targets || all.map((connectionId) => ({ connectionId }))).filter((target) => !protectedIds.has(target.connectionId));
}
