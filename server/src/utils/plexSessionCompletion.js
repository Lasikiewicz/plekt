// Plex marks a play watched in the credits, often below Plekt's own watched threshold. These
// helpers let a later stop of that same session count as finished (docs/decisions.md entry 102).
// Webhooks: the scrobble is remembered per connection, player and item until the next media.play.
// No webhooks: the item's Plex view count is read when the session is first seen and again when it
// ends. Only a rise during the session counts, so an old played flag on a rewatch never does.
import { getConnectionConfig } from "./connectionConfig.js";
import { getPlaystateForMedia } from "./dataRepo.js";
import { createLoopStore } from "./loopStore.js";
import { fetchPlexMetadataItem } from "./plexClient.js";
import { isRecentWizardPlayedEcho, lastOutboundPlayedMarkAt } from "./syncOrchestrator.js";
import { watchedThresholdPercent } from "./tuning.js";

const KEEP_SECONDS = 24 * 60 * 60;
const text = (value) => String(value ?? "").trim();

function sessionKey(kind, { connectionId, player, itemId }) {
  const connection = text(connectionId).toLowerCase() === "legacy:plex" ? "" : text(connectionId);
  const item = text(itemId).replace(/^\/library\/metadata\//, "");
  return item ? `plex-session-${kind}:${connection}:${text(player)}:${item}` : "";
}

const webhookKey = (media) => sessionKey("scrobbled", {
  connectionId: media.sourceConnectionId || media.connectionId, player: media.sessionId, itemId: media.itemId,
});

function rowIdentity(row) {
  if (text(row?.source_platform).toLowerCase() !== "plex") return null;
  let payload = {};
  try { payload = JSON.parse(row.payload_json || "{}") || {}; } catch { payload = {}; }
  if (!["movie", "episode"].includes(text(payload.mediaType).toLowerCase())) return null;
  const connectionId = text(row.connectionId || payload.connectionId || payload.sourceConnectionId);
  return { connectionId, player: payload.sessionId, itemId: payload.mediaId || payload.itemId };
}

async function plexViewCount(identity, config) {
  const plexConfig = (identity.connectionId && getConnectionConfig(config, identity.connectionId)) || config?.plex;
  if (!plexConfig?.baseUrl || !plexConfig.token || plexConfig.disabled) return null;
  const itemId = text(identity.itemId).replace(/^\/library\/metadata\//, "");
  const metadata = await fetchPlexMetadataItem(plexConfig, itemId, { lane: "interactive" }).catch(() => null);
  return metadata ? Number(metadata.viewCount || 0) : null;
}

// An unwatch made after the completion wins over it.
async function unwatchedSince(media, at) {
  const playstate = await getPlaystateForMedia(media).catch(() => null);
  return playstate?.state === "unwatched" && Number(playstate.updated_at || 0) >= at;
}

const isWebhookEvent = (media, event) => media?.source === "plex" && text(media.event).toLowerCase() === event;

export async function notePlexScrobble(media, now = Date.now()) {
  const key = isWebhookEvent(media, "media.scrobble") ? webhookKey(media) : "";
  if (key) await createLoopStore().put(key, now, { expirationTtl: KEEP_SECONDS });
}

// A stop below the threshold becomes a completed one when this session already scrobbled.
// A new media.play starts a new session, whose own stop is judged on its own.
export async function applyPlexScrobbleToStop(media) {
  const starts = isWebhookEvent(media, "media.play");
  if (!starts && !(isWebhookEvent(media, "media.stop") && media.phase === "ended")) return;
  const key = webhookKey(media);
  if (!key) return;
  const store = createLoopStore();
  if (starts) return void await store.delete(key);
  const scrobbledAt = Number(await store.get(key));
  if (!scrobbledAt || await unwatchedSince(media, scrobbledAt)) return;
  media.phase = "completed";
  media.afterScrobble = true;
}

// Reads the view count once per new session, before Plex can mark this play watched.
export async function notePlexSessionStarts(rows, config) {
  const store = createLoopStore();
  await Promise.allSettled(rows.map(async (row) => {
    if (Number(row.last_progress || 0) >= watchedThresholdPercent()) return;
    const identity = rowIdentity(row);
    const key = identity && sessionKey("views", identity);
    if (!key || await store.get(key)) return;
    const startedAt = Date.now();
    const views = await plexViewCount(identity, config);
    if (views != null) await store.put(key, JSON.stringify({ views, at: startedAt }), { expirationTtl: KEEP_SECONDS });
  }));
}

export async function forgetPlexSessions(rows) {
  const store = createLoopStore();
  for (const row of rows) {
    const identity = rowIdentity(row);
    const key = identity && sessionKey("views", identity);
    if (key) await store.delete(key);
  }
}

// When an ended session below the threshold was finished anyway: the completion time, else 0.
export async function plexSessionFinishedAt(row, media, config) {
  const identity = rowIdentity(row);
  if (!identity || !text(identity.itemId)) return 0;
  const store = createLoopStore();
  const lastSeenAt = Number(row.updated_at || 0);
  const scrobbledAt = Number(await store.get(sessionKey("scrobbled", identity)));
  if (scrobbledAt && !(await unwatchedSince(media, scrobbledAt))) return Math.min(scrobbledAt, lastSeenAt);

  let start = null;
  try { start = JSON.parse(await store.get(sessionKey("views", identity)) || "null"); } catch { start = null; }
  if (!start) return 0;
  const views = await plexViewCount(identity, config);
  if (views == null || views <= Number(start.views)) return 0;
  // Plekt marking the item watched in Plex also raises the count. That is not this play.
  const connectionId = text(media.sourceConnectionId);
  if (await lastOutboundPlayedMarkAt(media, "plex", store, { connectionId }) >= Number(start.at)) return 0;
  if (await isRecentWizardPlayedEcho({ ...media, itemId: text(identity.itemId) }, "plex", store, { connectionId }).catch(() => false)) return 0;
  const playstate = await getPlaystateForMedia(media).catch(() => null);
  if (playstate?.state === "watched" && Number(playstate.updated_at || 0) >= Number(start.at) && text(playstate.source).toLowerCase() !== "plex") return 0;
  return lastSeenAt;
}
