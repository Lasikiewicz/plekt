// Plugin update notice for the Plekt Emby and Jellyfin server plugins.
//
// From v0.1.2 both plugins post their own version as `PluginVersion` with every
// event. Plekt records the newest report per provider, compares it with the
// newest GitHub release (pre-releases included, checked at most once a day) and
// reports an update when the reported version is older. A reported version proves
// the plugin is installed. An event without a version counts as an older plugin
// only when the webhook connection is marked as the plugin ("Plugin - Connected").
// The Recheck button, and opening Settings > Webhooks when no version is on
// record, read the installed version from the server's /Plugins list.
import { fetchWithTimeout } from "./outbound.js";
import { loadRuntimeState, setRuntimeState } from "./configStore.js";
import { getOnboardingState } from "./onboardingStore.js";
import { getActiveDataDir } from "./userContext.js";
import { getMediaConnection, getMediaConnectionById, listMediaConnections, resolveConnectedProviderConfig } from "./mediaConnectionRepo.js";
import { jellyfinAuthHeaders } from "./jellyfinAuth.js";

export const PLUGIN_REPOS = Object.freeze({
  emby: "Lasikiewicz/emby-plugin-plekt",
  jellyfin: "Lasikiewicz/jellyfin-plugin-plekt",
});
const PLUGIN_NAMES = Object.freeze({ emby: "Emby", jellyfin: "Jellyfin" });

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FAILED_CHECK_RETRY_MS = 60 * 60 * 1000;
const SEEN_WRITE_INTERVAL_MS = 60 * 60 * 1000;
const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// First plugin release that reports PluginVersion. A missing version only proves
// the plugin is older than this, so it counts as outdated only once a release at
// or past it exists.
const FIRST_REPORTING_VERSION = "0.1.2";

const releaseCache = new Map();
const seenWrites = new Map();

// "v0.1.2", "0.1.2" and "0.1.2.0" all normalize to "0.1.2.0"; anything else to "".
export function normalizePluginVersion(value) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?$/i.exec(String(value ?? "").trim());
  if (!match) return "";
  return [1, 2, 3, 4].map((index) => String(Number(match[index] || 0))).join(".");
}

export function comparePluginVersions(a, b) {
  const left = normalizePluginVersion(a).split(".").map(Number);
  const right = normalizePluginVersion(b).split(".").map(Number);
  for (let index = 0; index < 4; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

// "0.1.2.0" displays as "0.1.2", matching the release tags.
export function displayPluginVersion(value) {
  const normalized = normalizePluginVersion(value);
  return normalized.endsWith(".0") ? normalized.slice(0, -2) : normalized;
}

function pluginSeenScopeKey(provider, { serverId = "", connectionId = "" } = {}) {
  const scope = String(serverId || connectionId || "").trim();
  return scope ? `${provider}:${scope}` : provider;
}

function isPrimaryConnectionForProvider(provider, { serverId = "", connectionId = "" } = {}) {
  if (!serverId && !connectionId) return true;
  const primary = getMediaConnection(provider);
  if (!primary) return true;
  if (connectionId && primary.id === connectionId) return true;
  if (serverId && primary.serverId === serverId) return true;
  return false;
}

// Identify the provider from the raw JSON body: Jellyfin events carry
// NotificationType, Emby events carry Event. Other bodies are not plugin events.
export function webhookPluginReport(json) {
  if (!json || typeof json !== "object") return null;
  const provider = json.NotificationType ? "jellyfin" : json.Event ? "emby" : "";
  if (!provider) return null;
  const serverId = String(json.ServerId || json.serverId || json.Server?.Id || json.Item?.ServerId || "").trim();
  return {
    provider,
    version: normalizePluginVersion(json.PluginVersion),
    ...(serverId ? { serverId } : {}),
  };
}

// Called for every authenticated JSON webhook. Writes are throttled per account
// and server scope so playback progress does not cause a database write per event.
export async function notePluginWebhook(json, optionsOrNow = Date.now()) {
  try {
    const report = webhookPluginReport(json);
    if (!report) return;
    const options = typeof optionsOrNow === "number"
      ? { now: optionsOrNow }
      : (optionsOrNow && typeof optionsOrNow === "object" ? optionsOrNow : {});
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const serverId = String(options.serverId || report.serverId || "").trim();
    const connectionId = String(options.connectionId || "").trim();
    const scopedKey = pluginSeenScopeKey(report.provider, { serverId, connectionId });
    const throttleKey = `${getActiveDataDir()}|${scopedKey}`;
    const last = seenWrites.get(throttleKey);
    if (last && last.version === report.version && now - last.at < SEEN_WRITE_INTERVAL_MS) return;
    seenWrites.set(throttleKey, { version: report.version, at: now });
    const state = await loadRuntimeState();
    const seen = { ...(state?.pluginVersionsSeen || {}) };
    const entry = { version: report.version, seenAt: now };
    seen[scopedKey] = entry;
    if (scopedKey !== report.provider && isPrimaryConnectionForProvider(report.provider, { serverId, connectionId })) {
      seen[report.provider] = entry;
    }
    await setRuntimeState({ pluginVersionsSeen: seen });
  } catch {
    // The notice is advisory; never let it affect webhook processing.
  }
}

export async function hasRecentPluginWebhook(provider, { connectionId = "", serverId = "", maxAgeMs = ACTIVE_WINDOW_MS, now = Date.now() } = {}) {
  const normalized = String(provider || "").trim().toLowerCase();
  if (!PLUGIN_REPOS[normalized]) return false;
  const state = await loadRuntimeState();
  const seen = state?.pluginVersionsSeen || {};
  const windowMs = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0 ? Number(maxAgeMs) : ACTIVE_WINDOW_MS;
  const isFresh = (entry) => Boolean(entry && Number(entry.seenAt || 0) > 0 && now - Number(entry.seenAt) < windowMs);
  const conn = connectionId
    ? getMediaConnectionById(connectionId)
    : (serverId ? getMediaConnection(normalized, { serverId }) : null);
  const resolvedServerId = String(serverId || conn?.serverId || "").trim();
  const resolvedConnId = String(connectionId || conn?.id || "").trim();

  if (resolvedServerId || resolvedConnId) {
    if (resolvedServerId && isFresh(seen[`${normalized}:${resolvedServerId}`])) return true;
    if (resolvedConnId && isFresh(seen[`${normalized}:${resolvedConnId}`])) return true;
    const hasScopedEntries = Object.keys(seen).some((key) => key.startsWith(`${normalized}:`));
    if (!hasScopedEntries && listMediaConnections({ provider: normalized }).length <= 1 && isFresh(seen[normalized])) {
      return true;
    }
    return false;
  }

  if (isFresh(seen[normalized])) return true;
  return Object.entries(seen).some(([key, entry]) => key.startsWith(`${normalized}:`) && isFresh(entry));
}

export function pickLatestRelease(releases) {
  let latest = null;
  for (const release of Array.isArray(releases) ? releases : []) {
    if (!release || release.draft) continue;
    const version = normalizePluginVersion(release.tag_name);
    if (!version) continue;
    if (!latest || comparePluginVersions(version, latest.version) > 0) {
      latest = { version, url: String(release.html_url || ""), prerelease: Boolean(release.prerelease) };
    }
  }
  return latest;
}

async function fetchLatestRelease(provider) {
  const response = await fetchWithTimeout(`https://api.github.com/repos/${PLUGIN_REPOS[provider]}/releases?per_page=10`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Plekt" },
  });
  if (!response.ok) throw new Error(`GitHub releases request failed (${response.status})`);
  return pickLatestRelease(await response.json());
}

// Cached per provider for 24 hours (1 hour after a failure). Failures are silent.
// `refresh` (opening Settings > Webhooks) re-checks early, at most once a minute.
const REFRESH_MIN_INTERVAL_MS = 60 * 1000;

export async function latestPluginRelease(provider, { now = Date.now(), fetchRelease = fetchLatestRelease, refresh = false } = {}) {
  if (!PLUGIN_REPOS[provider]) return null;
  const cached = releaseCache.get(provider);
  const refreshDue = refresh && !cached?.pending && now - Number(cached?.checkedAt || 0) >= REFRESH_MIN_INTERVAL_MS;
  if (cached && now < cached.expiresAt && !refreshDue) return cached.pending ? cached.pending : cached.release;
  const pending = fetchRelease(provider)
    .then((release) => {
      releaseCache.set(provider, { release, checkedAt: now, expiresAt: now + CHECK_INTERVAL_MS });
      return release;
    })
    .catch(() => {
      releaseCache.set(provider, { release: cached?.release || null, checkedAt: now, expiresAt: now + FAILED_CHECK_RETRY_MS });
      return cached?.release || null;
    });
  releaseCache.set(provider, { release: cached?.release || null, pending, checkedAt: now, expiresAt: now + FAILED_CHECK_RETRY_MS });
  return pending;
}

export function resetPluginReleaseCache() {
  releaseCache.clear();
  seenWrites.clear();
  installedLookups.clear();
}

// Opening Settings > Webhooks asks a connected server for the installed plugin
// version when no event has reported one yet (for example right after upgrading
// from a plugin that did not send PluginVersion). At most once per account and
// provider every few minutes; failures and unlisted plugins are silent.
const INSTALLED_LOOKUP_INTERVAL_MS = 5 * 60 * 1000;
const installedLookups = new Map();

function listProviderTargets(provider, { connected = getMediaConnection, connections = listMediaConnections } = {}) {
  if (connected !== getMediaConnection && !connected(provider)) return [];
  const rows = typeof connections === "function" ? (connections({ provider }) || []) : [];
  if (rows.length) {
    return rows.map((row, index) => ({
      connectionId: String(row.id || ""),
      serverId: String(row.serverId || ""),
      serverName: String(row.serverName || ""),
      isPrimary: index === 0,
    }));
  }
  return connected && connected(provider)
    ? [{ connectionId: "", serverId: "", serverName: "", isPrimary: true }]
    : [];
}

function isForbiddenPluginRead(result) {
  return Boolean(result && typeof result === "object" && (result.forbidden || result.status === "forbidden"));
}

async function fillMissingPluginVersions({ now, connected, connections, readInstalled }) {
  const state = await loadRuntimeState();
  const seen = state?.pluginVersionsSeen || {};
  const found = {};
  for (const provider of Object.keys(PLUGIN_REPOS)) {
    const targets = listProviderTargets(provider, { connected, connections });
    if (!targets.length) {
      const providerLookupKey = `${getActiveDataDir()}|${provider}`;
      if (now - Number(installedLookups.get(providerLookupKey) || 0) >= INSTALLED_LOOKUP_INTERVAL_MS) {
        installedLookups.set(providerLookupKey, now);
      }
      continue;
    }
    for (const target of targets) {
      const scopedKey = pluginSeenScopeKey(provider, target);
      const report = seen[scopedKey] || (target.isPrimary ? seen[provider] : null);
      if (report?.version && now - Number(report.seenAt || 0) < ACTIVE_WINDOW_MS) continue;
      const lookupKey = `${getActiveDataDir()}|${scopedKey}`;
      if (now - Number(installedLookups.get(lookupKey) || 0) < INSTALLED_LOOKUP_INTERVAL_MS) continue;
      installedLookups.set(lookupKey, now);
      try {
        const result = target.connectionId
          ? await readInstalled(provider, { connectionId: target.connectionId })
          : await readInstalled(provider);
        if (isForbiddenPluginRead(result)) continue;
        const version = typeof result === "string" ? result : (result?.version || "");
        if (!version) continue;
        const entry = { version, seenAt: now };
        found[scopedKey] = entry;
        if (target.isPrimary && scopedKey !== provider) found[provider] = entry;
        seenWrites.set(lookupKey, { version, at: now });
      } catch {
        // Advisory only; the label falls back to "Plugin - Connected".
      }
    }
  }
  if (Object.keys(found).length) {
    const latest = await loadRuntimeState();
    await setRuntimeState({ pluginVersionsSeen: { ...(latest?.pluginVersionsSeen || {}), ...found } });
  }
}

function reportsForProvider(seen, provider, now) {
  const fresh = [];
  const legacy = seen[provider];
  const legacyFresh = legacy && (now - Number(legacy.seenAt || 0) < ACTIVE_WINDOW_MS) ? legacy : null;
  for (const [key, entry] of Object.entries(seen)) {
    if (!key.startsWith(`${provider}:`)) continue;
    if (!entry || !(now - Number(entry.seenAt || 0) < ACTIVE_WINDOW_MS)) continue;
    fresh.push({ serverId: key.slice(provider.length + 1), report: entry });
  }
  if (!fresh.length && legacyFresh) {
    return [{ serverId: "", report: legacyFresh }];
  }
  if (legacyFresh && !fresh.some((item) => item.report.version === legacyFresh.version && item.report.seenAt === legacyFresh.seenAt)) {
    const primary = getMediaConnection(provider);
    if (!primary || !fresh.some((item) => item.serverId === primary.serverId || item.serverId === primary.id)) {
      fresh.push({ serverId: "", report: legacyFresh });
    }
  }
  return fresh;
}

export async function pluginUpdateStatus({
  now = Date.now(),
  latestRelease = latestPluginRelease,
  refresh = false,
  connected = getMediaConnection,
  connections = listMediaConnections,
  readInstalled = readInstalledPluginVersion,
} = {}) {
  if (refresh) await fillMissingPluginVersions({ now, connected, connections, readInstalled });
  const webhooks = getOnboardingState()?.acknowledgements?.webhooks || {};
  const state = await loadRuntimeState();
  const seen = state?.pluginVersionsSeen || {};
  const dismissed = state?.pluginUpdateDismissed || {};
  const updates = [];
  // Installed version per provider from the latest event or Recheck, shown on Settings > Webhooks.
  const installed = {};
  for (const provider of Object.keys(PLUGIN_REPOS)) {
    const reports = reportsForProvider(seen, provider, now);
    if (!reports.length) continue;
    const primary = getMediaConnection(provider);
    const primaryReport = (primary && reports.find((item) => item.serverId === primary.serverId || item.serverId === primary.id))
      || reports.find((item) => item.report.version)
      || reports[0];
    if (primaryReport?.report?.version) installed[provider] = displayPluginVersion(primaryReport.report.version);

    const latest = await latestRelease(provider, { now, refresh });
    if (!latest?.version) continue;
    for (const { serverId, report } of reports) {
      // A reported version proves the plugin is installed (built-in webhooks never send one),
      // whatever connection method was saved. Without one, only a server confirmed as the
      // plugin can be assumed to run an older plugin rather than a built-in webhook.
      if (!report.version && webhooks[provider]?.method !== "plugin") continue;
      if (report.version && comparePluginVersions(report.version, latest.version) >= 0) continue;
      if (!report.version && comparePluginVersions(latest.version, FIRST_REPORTING_VERSION) < 0) continue;
      updates.push({
        provider,
        ...(serverId ? { serverId } : {}),
        title: `${PLUGIN_NAMES[provider]} Plugin Update Available`,
        installedVersion: report.version ? displayPluginVersion(report.version) : null,
        latestVersion: displayPluginVersion(latest.version),
        url: latest.url,
        dismissed: normalizePluginVersion(dismissed[provider]) === latest.version,
      });
    }
  }
  return { updates, installed };
}

export async function dismissPluginUpdate(provider, version) {
  if (!PLUGIN_REPOS[provider]) return false;
  const normalized = normalizePluginVersion(version);
  if (!normalized) return false;
  const state = await loadRuntimeState();
  await setRuntimeState({ pluginUpdateDismissed: { ...(state?.pluginUpdateDismissed || {}), [provider]: normalized } });
  return true;
}

// Ask the connected server which Plekt plugin version it has loaded. Emby and
// Jellyfin both list loaded plugins at /Plugins; a replaced DLL shows its new
// version only after the server restarts. Non-admin users receive HTTP 403,
// which is treated as an expected permission boundary rather than an outage.
export async function readInstalledPluginVersion(provider, { connectionId = "", config = null } = {}) {
  const resolved = config || resolveConnectedProviderConfig(provider, {}, connectionId ? { connectionId } : {});
  const headers = provider === "emby"
    ? { Accept: "application/json", "X-Emby-Token": resolved.apiKey }
    : jellyfinAuthHeaders(resolved);
  const response = await fetchWithTimeout(`${resolved.baseUrl}/Plugins`, { headers, lane: "sync" }, 10000);
  if (response.status === 403) return { status: "forbidden", forbidden: true, version: "" };
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const plugins = await response.json();
  const plugin = (Array.isArray(plugins) ? plugins : []).find((item) => /^plekt$/i.test(String(item?.Name || "").trim()));
  return plugin ? normalizePluginVersion(plugin.Version) : null;
}

// Recheck button: record the installed version straight from the server, then
// return the refreshed status. Errors explain why the notice could not be cleared.
export async function recheckInstalledPlugin(provider, {
  now = Date.now(),
  connectionId = "",
  connected = getMediaConnection,
  connections = listMediaConnections,
  readInstalled = readInstalledPluginVersion,
  status = pluginUpdateStatus,
} = {}) {
  if (!PLUGIN_REPOS[provider]) return { error: "Unknown plugin" };
  const name = PLUGIN_NAMES[provider];
  const targets = connectionId
    ? [{ connectionId, serverId: getMediaConnectionById(connectionId)?.serverId || "", isPrimary: true }]
    : listProviderTargets(provider, { connected, connections });
  if (!targets.length) {
    return { error: `Plekt is not connected to ${name}, so it cannot ask which plugin version is installed.` };
  }

  const foundEntries = {};
  const foundVersions = [];
  let sawForbidden = false;
  let sawUnlisted = false;
  let sawUnreadable = false;
  let sawReachError = false;

  for (const target of targets) {
    let result;
    try {
      result = target.connectionId
        ? await readInstalled(provider, { connectionId: target.connectionId })
        : await readInstalled(provider);
    } catch {
      sawReachError = true;
      continue;
    }
    if (isForbiddenPluginRead(result)) {
      sawForbidden = true;
      continue;
    }
    if (result === null) {
      sawUnlisted = true;
      continue;
    }
    const version = typeof result === "string" ? result : (result?.version || "");
    if (!version) {
      sawUnreadable = true;
      continue;
    }
    const scopedKey = pluginSeenScopeKey(provider, target);
    const entry = { version, seenAt: now };
    foundEntries[scopedKey] = entry;
    if (target.isPrimary && scopedKey !== provider) foundEntries[provider] = entry;
    seenWrites.set(`${getActiveDataDir()}|${scopedKey}`, { version, at: now });
    foundVersions.push(version);
  }

  if (foundVersions.length) {
    const state = await loadRuntimeState();
    await setRuntimeState({ pluginVersionsSeen: { ...(state?.pluginVersionsSeen || {}), ...foundEntries } });
    return { installedVersion: displayPluginVersion(foundVersions[0]), ...(await status({ now, refresh: true })) };
  }
  if (sawForbidden && !sawReachError && !sawUnlisted && !sawUnreadable) {
    return { status: "forbidden", forbidden: true, ...(await status({ now, refresh: true })) };
  }
  if (sawReachError) {
    return { error: `Could not reach ${name} to read the installed plugin version.` };
  }
  if (sawUnlisted) {
    return { error: `${name} does not list the Plekt plugin. If you just installed it, restart ${name} Server.` };
  }
  if (sawUnreadable) {
    return { error: `${name} reported a plugin version Plekt could not read.` };
  }
  return { status: "forbidden", forbidden: true, ...(await status({ now, refresh: true })) };
}
