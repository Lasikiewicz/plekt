// Gives this move's titles to the person's other media servers, only those ticked. Uses the same planner and checked
// writes as Send watched to servers, limited to the titles of the move.
import { loadMediaConfig } from "./configStore.js";
import { configuredSyncConnections } from "./forceSyncPlanner.js";
import { planInitialServerPush, runInitialServerPush } from "./initialSyncServerPush.js";
import { POSITION_KEPT } from "./keptPositions.js";
import { createLoopStore } from "./loopStore.js";
import { idKeys } from "./managedProfileImport.js";
import { withManagedMovePermit } from "./managedProfilePause.js";
import { confirmWatches, cutOffSends, recordSend } from "./managedProfileSend.js";
import { ManagedProfileError } from "./managedProfileSource.js";
import { defaultProviderOps } from "./syncWizardProviderOps.js";
import { planPushOut } from "./syncWizardPushOut.js";

const NAMESPACES = ["imdb", "tmdb", "tvdb"];
const noPlan = () => ({ writes: [], idWrites: [], unwatches: [], unresolved: [], skippedNoIds: [], servers: [] });
const originOf = (url) => { try { return new URL(url).origin; } catch { return ""; } };

export const otherMoveServers = (config, newConnectionId = "") => configuredSyncConnections(config).filter((conn) => conn.connectionId && conn.connectionId !== newConnectionId);

const keysOf = (media, ids = media?.ids || {}) => idKeys({ media_type: media.type || (media.season != null ? "episode" : "movie"), season: media.season, episode: media.episode,
  ...Object.fromEntries(NAMESPACES.map((name) => [`${name}_id`, ids?.[name]])) });

function titleFinder(titles) {
  const byKey = new Map();
  for (const title of titles) for (const key of keysOf(title.media)) byKey.set(key, [...(byKey.get(key) || []), title]);
  return (media, ids) => [...new Set(keysOf(media, ids).flatMap((key) => byKey.get(key) || []))];
}

// How many of the titles each server has and does not have as watched. Nothing is written.
export async function previewOtherServers(titles, newConnectionId = "", deps = {}) {
  const config = await loadMediaConfig();
  const find = titleFinder(titles);
  const result = [];
  for (const conn of otherMoveServers(config, newConnectionId)) {
    const entry = { connectionId: conn.connectionId, provider: conn.provider, serverName: conn.serverName, titles: 0, error: "" };
    try {
      const wanted = new Set();
      await planInitialServerPush({ config, provider: conn.provider, connectionIds: [conn.connectionId], isCancelled: async () => false, deps: { ...deps.push,
        planner: ({ inventories }) => {
          for (const record of inventories.flatMap((inventory) => inventory.records)) if (record.kind === "playstate" && record.state === "unwatched") for (const title of find(record.media)) wanted.add(title.key);
          return noPlan();
        } } });
      entry.titles = wanted.size;
    } catch { entry.error = "This server could not be read."; }
    result.push(entry);
  }
  return result;
}

// The planner names an episode by its show alone, which makes a show's episodes look the same in the result list.
export function sentTitleName(row, moved = []) {
  if (moved[0]?.media?.title) return moved[0].media.title;
  const name = row.title || row.media?.title || "";
  const { season, episode } = row.media || {};
  return season == null || episode == null || /S\d+E\d+/i.test(name) ? name : `${name} - S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

const stateOf = (row) => {
  if (row.status !== "completed") return row.status === "sending" ? "sending" : ["missing_item", "server_item_missing"].includes(row.reason) ? "not_available" : "held";
  if (row.reason === POSITION_KEPT) return "part_watched";
  return row.detail ? "already" : "sent";
};

export async function sendToOtherServer({ move, connectionId, titles, mayContinue, progress = () => {} }, deps = {}) {
  const config = await loadMediaConfig();
  const conn = configuredSyncConnections(config).find((entry) => entry.connectionId === connectionId);
  if (!conn) throw new ManagedProfileError("SERVER_MISSING", "A media server chosen for the older plays is no longer connected.");
  const find = titleFinder(titles);
  const lease = () => { if (!mayContinue()) throw new ManagedProfileError("STOPPED", "The move was stopped."); };
  const ops = { ...defaultProviderOps, ...deps.ops };
  // Only the mark itself may leave, and only to this server.
  const markPlayed = (provider, target, args) => withManagedMovePermit(move.id, (url, method) => method !== "DELETE" && originOf(url) === originOf(target.baseUrl || target.url), () => ops.markPlayed(provider, target, args));
  const rows = new Map();
  const connection = { id: connectionId, provider: conn.provider, serverId: conn.serverId, serverName: conn.serverName };
  let done = 0;
  const store = (row) => {
    const mark = stateOf(row);
    const moved = find(row.media, row.ids);
    recordSend(connectionId, row.id, move.id, { title: sentTitleName(row, moved), mark_state: mark, detail: mark === "sent" || mark === "already" ? "" : row.detail || "" });
    if (["sent", "already"].includes(mark)) confirmWatches(new Set(moved.flatMap((title) => [...title.recordIds])), connection, mark === "sent" ? "Sent by the move" : "Already watched there");
  };
  try {
    await runInitialServerPush({
      config, provider: conn.provider, connectionIds: [connectionId], keepPositions: true, skipLeftOut: true, loopStore: createLoopStore(), isCancelled: async () => !mayContinue(), lease, backup: async () => {},
      current: async () => {
        lease();
        const fresh = await loadMediaConfig();
        const now = configuredSyncConnections(fresh).find((entry) => entry.connectionId === connectionId);
        if (!now || now.serverId !== conn.serverId || originOf(now.config.baseUrl) !== originOf(conn.config.baseUrl)) throw new ManagedProfileError("SEND_STOPPED", "A media server changed during the move.");
        return fresh;
      },
      setItems: (items) => { for (const row of items) { rows.set(row.id, row); if (row.status !== "pending") store(row); } },
      updateItems: (outcomes) => {
        for (const outcome of outcomes) {
          if (outcome.reason === "interrupted_send") continue;
          store(Object.assign(rows.get(outcome.id), outcome));
          if (outcome.status !== "sending") progress({ step: "servers", server: conn.serverName, done: done += 1, total: rows.size });
        }
      },
      deps: { ...deps.push, handlerDeps: { ...deps.push?.handlerDeps, ops: { ...ops, markPlayed } },
        planner: (input) => {
          const plan = (deps.push?.planner || planPushOut)(input);
          return { ...plan, idWrites: [], unwatches: [], skippedNoIds: [], writes: plan.writes.filter((write) => find(write.payload.media).length),
            unresolved: plan.unresolved.filter((entry) => find({ season: entry.season, episode: entry.episode }, entry.identity).length) };
        } },
    });
    // A write cut off earlier that this plan no longer wants did arrive.
    for (const { itemKey } of cutOffSends(connectionId, move.id)) if (!rows.has(itemKey)) recordSend(connectionId, itemKey, move.id, { mark_state: "already" });
  } catch (error) {
    if (error instanceof ManagedProfileError) throw error;
    throw new ManagedProfileError("SEND_STOPPED", `${conn.serverName || "A media server"} could not take the plays: ${String(error?.message || "no answer").slice(0, 200)}`, 502);
  }
}
