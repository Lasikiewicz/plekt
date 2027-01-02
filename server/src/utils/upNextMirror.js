import { createHash, randomUUID } from "node:crypto";
import { leftOutTitleReason } from "./leftOutTitles.js";
import { createUpNextDismissalFilter } from "./upNextDismissals.js";
import { createDroppedTitleFilter } from "./droppedTitles.js";
import { getCachedShows, getPlaystateForMediaSync } from "./dataRepo.js";
import { isRestoredOnly, isRestoreHeldShow, restoredOnlyEpisodes } from "./lostWatchHolds.js";
import { normalizeUpNextCandidate, upNextIdentityAliases } from "./upNextIdentity.js";
import { hidePlexFromContinueWatching } from "./plexClient.js";
import { hideEmbyFromResume } from "./embyClient.js";
import { bumpUpNextVersion, parseJson, writeAuditLog } from "../db.js";
import { sameServerUrl } from "./outbound.js";
import { getCachedPlexConnectionUris } from "./plexConnectionFailover.js";
import { isUpNextMirrorOn, UP_NEXT_MIRROR_PROVIDERS as PROVIDERS, upNextMirrorServerId } from "./connectionConfig.js";
import { getMediaConnection } from "./mediaConnectionRepo.js";
import { loadMediaConfig, loadRuntimeState, mergeIncomingConfig, setRuntimeState } from "./configStore.js";
import { isPlektPrimaryUpNextFeed, listActiveUpNextProviderItems, listUpNextProviderFeedStates } from "./upNextRepository.js";

const GRACE_MS = 30 * 60_000;
const PREVIEW_MS = 5 * 60_000;

function mirrorAccount(section, provider) {
  return section.remoteUserId || section.userId || (provider === "plex" && !section.connectionId && section.token
    ? createHash("sha256").update(section.token).digest("hex") : "");
}

// With the address: the only thing that names a server entered by hand, and how approvals of every server were saved before.
function addressDestination(section, provider) {
  return JSON.stringify([section.baseUrl, section.connectionId, mirrorAccount(section, provider)]);
}

/** The server and account an approval is for. A linked server keeps it when Plekt reaches it on another address. */
export function upNextMirrorDestination(config, provider) {
  const section = config?.[provider] || {};
  const id = upNextMirrorServerId(config, provider);
  if (!section.serverId || id.startsWith("legacy:")) return addressDestination(section, provider);
  return JSON.stringify(["server", id, section.serverId, mirrorAccount(section, provider)]);
}
const destination = upNextMirrorDestination;

/** Whether a saved destination is the current server and account, also one saved with an address. */
function sameUpNextMirrorDestination(saved, config, provider) {
  if (!saved) return false;
  const section = config?.[provider] || {};
  if (saved === destination(config, provider) || saved === addressDestination(section, provider)) return true;
  // Plekt moves a linked Plex server between its addresses itself, so the saved one can be another address of that server.
  const [address, connectionId, account, ...rest] = parseJson(saved) || [];
  if (provider !== "plex" || rest.length || !section.connectionId || connectionId !== section.connectionId || account !== mirrorAccount(section, provider)) return false;
  const known = getCachedPlexConnectionUris(section.connectionId);
  return Boolean(known?.serverId) && known.serverId === section.serverId && known.candidates.some(({ uri }) => sameServerUrl(uri, address));
}

/** Whether `saved`, the signature of the last order sent, is this order on this server and account. */
export function sameUpNextMirrorOrder(saved, config, provider, itemIds) {
  const [savedDestination, savedIds] = (saved && parseJson(saved)) || [];
  return JSON.stringify(savedIds) === JSON.stringify(itemIds) && sameUpNextMirrorDestination(savedDestination, config, provider);
}

/** Whether a native rail shows every item of this order, in this order. Nothing to order is not a match. */
export function upNextMirrorOrderShown(mirror, provider, railItems = []) {
  const rank = new Map();
  railItems.forEach((item, index) => {
    const id = String(item?.provider_item_id || "").trim();
    if (id && !rank.has(id)) rank.set(id, index);
  });
  let last = -1;
  return mirror.eligible.length > 0 && mirror.eligible.every((target) => {
    const copies = [target.providerItemId, ...(target.item?.provider_items?.[provider] || [])];
    const ranks = copies.map((id) => rank.get(String(id))).filter((value) => value !== undefined);
    if (!ranks.length || Math.min(...ranks) <= last) return false;
    last = Math.min(...ranks);
    return true;
  });
}

/** Saves approvals made with an address in the current form, while that address can still be recognised. */
export async function renewUpNextMirrorApprovals(config, runtime) {
  for (const provider of PROVIDERS) {
    const key = `upNextMirrorApproved:${provider}`;
    if (!upNextMirrorDestinationApproved(config, runtime, provider) || runtime[key] === destination(config, provider)) continue;
    if ((await loadRuntimeState())[key] === runtime[key]) await setRuntimeState({ [key]: destination(config, provider) });
  }
}

// A push plans against the config it loaded at its start. Checked just before
// each provider write, this stops a write reaching an account or server the
// user has since switched away from or disabled.
export function createUpNextDestinationCheck(config, loadConfig = loadMediaConfig) {
  return async (provider) => {
    const current = await loadConfig();
    const section = current?.[provider];
    return Boolean(section?.baseUrl && !section.disabled)
      && destination(current, provider) === destination(config, provider);
  };
}

export async function previewUpNextMirror(config, provider, snapshot) {
  if (!PROVIDERS.includes(provider) || !config[provider]?.baseUrl || config[provider]?.disabled) return null;
  const feeds = listUpNextProviderFeedStates().filter((feed) => feed.provider === provider);
  const primary = feeds.find((feed) => isPlektPrimaryUpNextFeed(provider, feed.feed_kind));
  const complete = Boolean(primary && feeds.every((feed) => feed.status === "succeeded"));
  const visible = complete
    ? listActiveUpNextProviderItems().filter((item) => item.provider === provider && item.feed_kind === primary.feed_kind) : [];
  const ids = new Set(visible.map((item) => item.provider_item_id));
  const order = snapshot.items.filter((item) => item.provider_items?.[provider]?.some((id) => ids.has(id))
    && item.media_type === "episode" && item.queue_kind === "next_up" && item.up_next_lane !== "new");
  const finished = provider === "jellyfin" ? [] : await finishedMirrorShows();
  const hides = planUpNextMirrorHides({ provider, visible, prior: visible, desired: snapshot.items, builtAt: snapshot.builtAt, finished });
  const token = randomUUID();
  await setRuntimeState({ [`upNextMirrorPreview:${provider}`]: complete ? { token, destination: destination(config, provider), expiresAt: Date.now() + PREVIEW_MS } : null });
  return { provider, token, complete,
    order: order.map((item) => item.title), hides: hides.map(({ title, reason }) => ({ title, reason })) };
}

const mirrorChoice = (config, id) => config?.connections?.[id]?.upNextMirror ?? config?.upNextSync?.mirrorByConnection?.[id];

/**
 * Looks at what a settings save does to Mirror, without changing anything. Switching it on needs the token of
 * a preview the user accepted, whichever field switches it on. A switch that is saved on but was never
 * previewed stays as it is unless the save carries a token. `enabling` lists the providers to approve,
 * `disabling` the ones whose approval ends, so that switching on again needs a new preview.
 */
export async function checkUpNextMirrorEnable(incoming = {}) {
  if (!incoming.upNextSync && !incoming.connections && !incoming.upNextMirrorPreview) {
    return { ok: true, enabling: [], disabling: [], current: null };
  }
  const [current, runtime, merged] = await Promise.all([loadMediaConfig(), loadRuntimeState(), mergeIncomingConfig(incoming)]);
  const next = { ...current, connections: merged.connections, manualServerSettings: null, upNextSync: merged.upNextSync };
  const enabling = [];
  const disabling = [];
  let ok = true;
  for (const provider of PROVIDERS) {
    const on = isUpNextMirrorOn(next, provider);
    const approved = upNextMirrorDestinationApproved(current, runtime, provider);
    // Also an approval for another address or account: switching on again always needs a new preview.
    if (!on && runtime[`upNextMirrorApproved:${provider}`]) disabling.push(provider);
    const token = incoming.upNextMirrorPreview?.[provider];
    const switchedOn = (on && !isUpNextMirrorOn(current, provider))
      || (incoming.upNextSync?.mirror?.[provider] === true && !current.upNextSync?.mirror?.[provider]);
    if (!switchedOn && !(on && !approved && token)) continue;
    const preview = runtime[`upNextMirrorPreview:${provider}`];
    const accepted = !incoming[provider] && preview?.token && preview.token === token
      && preview.expiresAt > Date.now() && preview.destination === destination(current, provider);
    if (!accepted) ok = false;
    else if (on) enabling.push(provider);
  }
  // Mirror cannot work on any other server, so there is nothing to preview there either.
  const mainServers = PROVIDERS.map((provider) => upNextMirrorServerId(current, provider));
  for (const id of new Set([...Object.keys(incoming.connections || {}), ...Object.keys(incoming.upNextSync?.mirrorByConnection || {})])) {
    if (!mainServers.includes(id) && mirrorChoice(incoming, id) === true && mirrorChoice(current, id) !== true) ok = false;
  }
  return { ok, enabling: ok ? enabling : [], disabling: ok ? disabling : [], current };
}

export async function commitUpNextMirrorEnable(enabling = [], current = null, disabling = []) {
  if (!enabling.length && !disabling.length) return;
  const resolved = current || await loadMediaConfig();
  await setRuntimeState(Object.fromEntries([...enabling, ...disabling].flatMap((provider) => [
    [`upNextMirrorApproved:${provider}`, enabling.includes(provider) ? destination(resolved, provider) : null],
    [`upNextMirrorPreview:${provider}`, null],
    [`upNextMirrorOrder:${provider}`, null],
  ])));
  bumpUpNextVersion();
  await import("./upNextAutoSync.js")
    .then(({ requestUpNextAutoSync }) => requestUpNextAutoSync("Mirror settings changed"))
    .catch((error) => console.warn(`[up-next] Could not request Mirror sync: ${error.message}`));
}

export async function validateUpNextMirrorEnable(incoming = {}) {
  const result = await checkUpNextMirrorEnable(incoming);
  if (!result.ok) return false;
  await commitUpNextMirrorEnable(result.enabling, result.current, result.disabling);
  return true;
}

export function upNextMirrorDestinationApproved(config, runtime, provider) {
  return sameUpNextMirrorDestination(runtime[`upNextMirrorApproved:${provider}`], config, provider);
}

/** Providers whose Mirror is on but does nothing, because its preview was never accepted for this server and account. */
export function upNextMirrorsWaiting(config, runtime = {}) {
  return PROVIDERS.filter((provider) => isUpNextMirrorOn(config, provider) && !upNextMirrorDestinationApproved(config, runtime, provider));
}

/** The Mirrors that may change a server, in the shape of the app-wide `upNextSync.mirror`. */
export function activeUpNextMirrors(config, runtime = {}) {
  return Object.fromEntries(PROVIDERS.map((provider) => (
    [provider, isUpNextMirrorOn(config, provider) && upNextMirrorDestinationApproved(config, runtime, provider)])));
}

/** For the settings page: each provider's main server, and whether its Mirror waits for a preview. No secrets. */
export function publicUpNextMirrors(storedConfig = {}, runtime = {}) {
  const config = { ...storedConfig };
  for (const provider of PROVIDERS) {
    const row = config[provider]?.authMode === "manual" ? null : getMediaConnection(provider);
    if (row) config[provider] = { ...config[provider], baseUrl: row.baseUrl, connectionId: row.id, serverId: row.serverId, remoteUserId: row.remoteUserId };
  }
  const waiting = upNextMirrorsWaiting(config, runtime);
  return Object.fromEntries(PROVIDERS.filter((provider) => config[provider]?.baseUrl).map((provider) => [provider, {
    connectionId: upNextMirrorServerId(config, provider),
    on: isUpNextMirrorOn(config, provider),
    waiting: waiting.includes(provider),
  }]));
}

/** `waiting` is "linked" for a server the administrator linked: its card has no settings, so it cannot get a preview there. */
export function upNextMirrorInactiveReason(provider, waiting, what = "hides are") {
  if (waiting === "linked") return `Mirror is on for ${provider} but changes nothing, because the administrator linked this server and Mirror was not accepted for it. Mirror can only be accepted for a server you connect yourself.`;
  return waiting
    ? `Mirror is on for ${provider} but changes nothing until you accept its preview in that server's settings.`
    : `Mirror ${what} turned off for ${provider}.`;
}

function sameShow(left, right) {
  const shared = ["imdb", "tmdb", "tvdb"].map((kind) => [left[`show_${kind}_id`], right[`show_${kind}_id`]])
    .filter(([a, b]) => a && b);
  return shared.length > 0 && shared.every(([a, b]) => String(a) === String(b));
}

export async function finishedMirrorShows() {
  const shows = await getCachedShows().catch(() => []);
  // A restored lost watch must not be what hides a show on a server.
  return shows.filter((show) => Number(show.total_episodes) > 0 && Number(show.episode_count) - restoredOnlyEpisodes(show) >= Number(show.total_episodes) && !isRestoreHeldShow(show))
    .map((show) => ({ show_tmdb_id: show.tmdb_id, show_tvdb_id: show.tvdb_id, show_imdb_id: show.imdb_id }));
}

/**
 * Stands for the shows a Plex or Emby Mirror would hide as finished, so a push is repeated when they change while the
 * queue does not (an episode total that arrives after the push). Empty when neither Mirror may change its server.
 */
export async function finishedMirrorShowsMark(mirrors = {}) {
  if (!mirrors.plex && !mirrors.emby) return "";
  const keys = (await finishedMirrorShows())
    .map((show) => [show.show_tmdb_id, show.show_tvdb_id, show.show_imdb_id].map((id) => String(id || "")).join("|"))
    .filter((key) => key !== "||");
  return createHash("sha256").update([...new Set(keys)].sort().join("\n")).digest("hex");
}

export function planUpNextMirrorHides({ provider, visible = [], prior = [], desired = [], finished = [], builtAt, now = Date.now() }) {
  if (!["plex", "emby"].includes(provider) || !builtAt) return [];
  const seen = new Map(prior.map((item) => [item.provider_item_id, item]));
  const wanted = new Set(desired.flatMap(upNextIdentityAliases));
  const dismissals = createUpNextDismissalFilter();
  const dropped = createDroppedTitleFilter();
  const hides = [];
  for (const row of visible) {
    const item = normalizeUpNextCandidate(row);
    const previous = seen.get(item.provider_item_id);
    if (!previous?.observed_at || previous.observed_at > Math.min(builtAt, now - GRACE_MS)
      || previous.canonical_key !== item.canonical_key || item.updated_at > builtAt
      || item.position_ms > 0 || previous.position_ms !== item.position_ms
      || upNextIdentityAliases(item).some((alias) => wanted.has(alias))) continue;
    const wasDismissed = dismissals.dismissedAt(item);
    const wasDropped = dropped.isDropped(item);
    const watched = item.media_type === "movie" && item.position_ms === 0 && getPlaystateForMediaSync({
      ...item, type: item.media_type, itemId: item.provider_item_id,
      ids: { tmdb: item.tmdb_id, tvdb: item.tvdb_id, imdb: item.imdb_id },
    })?.state === "watched";
    const superseded = item.media_type === "episode" && item.position_ms === 0
      && desired.some((candidate) => candidate.media_type === "episode" && sameShow(candidate, item))
      && !desired.some((candidate) => candidate.up_next_lane && sameShow(candidate, item));
    const finishedShow = item.media_type === "episode" && item.position_ms === 0 && finished.some((show) => sameShow(show, item));
    // Only the user's own Remove or Drop may hide something a restored lost watch touches.
    if (!wasDismissed && !wasDropped && (item.media_type === "movie" ? watched && isRestoredOnly({ ...item, type: "movie" }) : isRestoreHeldShow(item))) continue;
    const reason = wasDismissed ? "Dismissed" : wasDropped ? "Dropped" : watched || finishedShow ? "Finished" : superseded ? "Superseded" : "";
    // Left out of this server by the person: only their own Remove or Clear reaches it.
    if (reason && leftOutTitleReason(item, { provider, connectionId: row.connectionId || row.connection_id, isPrimary: true }, { itemIds: [item.provider_item_id] })) continue;
    if (reason) hides.push({ providerItemId: item.provider_item_id, title: item.title, reason });
  }
  return hides;
}

export async function applyUpNextMirrorHides(provider, config, hides, isStale) {
  const hide = provider === "plex" ? hidePlexFromContinueWatching : hideEmbyFromResume;
  const results = [];
  for (const item of hides) {
    if (isStale?.()) break;
    const at = Date.now();
    try {
      const response = await hide(config[provider], item.providerItemId);
      const status = response?.status === "fulfilled"
        ? "hidden"
        : response?.status === "skipped"
          ? "skipped"
          : "failed";
      const record = { ...item, provider, status, at };
      results.push(record);
      writeAuditLog("up-next.mirror-hide", { detail: record });
    } catch {
      const record = { ...item, provider, status: "failed", at };
      results.push(record);
      writeAuditLog("up-next.mirror-hide", { detail: record });
    }
  }
  return results;
}
