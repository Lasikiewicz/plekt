// Silo has no Up Next feed, so a part-watched card only names it while Silo was
// the last app to write the position. Plekt's own record of what Silo holds
// (silo_state_observations) names it for as long as Silo keeps the position.
// Display only: it runs on the /api/up-next response, never on the projection
// that is synced to the servers.

import { db } from "../db.js";
import { loadMediaConfig } from "./configStore.js";
import { listEffectiveServerConnections } from "./connectionConfig.js";
import { mediaKeyFor } from "./mediaRecordIdentity.js";

const selectHeld = db.prepare(
  "SELECT connection_id, media_key FROM silo_state_observations WHERE played = 0 AND position_seconds > 0 AND media_key IS NOT NULL",
);

// Silo and the other apps can key one title by different ids, so every id the
// card carries is tried. Season and episode are part of each key.
function cardKeys(item) {
  const base = { media_type: item.media_type, season: item.season, episode: item.episode };
  const keys = new Set([item.media_key]);
  for (const prefix of ["", "show_", "episode_"]) {
    for (const provider of ["imdb", "tmdb", "tvdb"]) {
      const id = item[`${prefix}${provider}_id`];
      if (id) keys.add(mediaKeyFor({ ...base, [`${provider}_id`]: id }));
    }
  }
  return keys;
}

export function addSiloSources(items = [], heldKeys = new Set()) {
  if (!heldKeys.size) return items;
  return items.map((item) => (
    item.queue_kind === "resume" && !item.sources?.includes("silo") && [...cardKeys(item)].some((key) => heldKeys.has(key))
      ? { ...item, sources: [...(item.sources || []), "silo"].sort() }
      : item
  ));
}

export async function withSiloSources(items = []) {
  const held = selectHeld.all();
  if (!held.length) return items;
  const config = await loadMediaConfig().catch(() => null);
  const connected = new Set(listEffectiveServerConnections(config || {}, { provider: "silo" })
    .filter((connection) => !connection.disabled)
    .map((connection) => connection.connectionId));
  return addSiloSources(items, new Set(held.filter((row) => connected.has(row.connection_id)).map((row) => row.media_key)));
}
