import { adminDb, bumpUpNextVersion, db, parseJson, toJson } from "../db.js";
import { assertSafeOutboundUrl, normalizeHttpUrl, configureOutboundGovernor, sameServerUrl } from "./outbound.js";
import {
  applyTuningConfig, AUDIT_RETENTION_DAYS_RANGE, auditRetentionDaysDefault,
  normalizeAuditRetentionDays, normalizePlexHistoricalWatchedSync, normalizeTuningSection,
  normalizeWatchImportMode, plexHistoricalWatchedSyncDefault, tuningClamps, tuningIncomingTypeErrors,
  tuningEnvDefaults, watchImportModeDefault, WATCH_IMPORT_MODES,
} from "./tuning.js";
import { normalizeSyncRoles, validateSyncRolesSection, normalizeAuthority } from "./syncRoles.js";
import {
  getMediaConnection, getMediaConnectionById, listMediaConnections,
  resolveConnectedProviderConfig, resolveDefaultConnectionId,
} from "./mediaConnectionRepo.js";
import { applyAdminLinkedProviders, publicLinkedState, resolveAdminLinkedConnections } from "./linkedProviderConfig.js";
import { attachConnectionChecks } from "./connectionCheckStore.js";
import { refreshAllPlexTokens } from "./plexTokenManager.js";
import { outboundServersRevision, setOutboundServers } from "./outboundGovernor.js";
import { brandEnv } from "./brandEnv.js";
import { normalizeSeasonSource } from "./seasonSource.js";
import { getActiveDataDir, getActiveUserName, isNonAdminTenantContext, runAsAdmin } from "./userContext.js";
import { listLinksForUser } from "./userLinks.js";
import { createPerUserState } from "./perUserState.js";
import { readSharedProviderKeysRow, writeSharedProviderKeysRow } from "./sharedMetadataStore.js";
import { resetUpNextRemovalSnapshotContinuity } from "./upNextRemovalSnapshots.js";
import {
  attachProviderLibraryMonitoring, invalidateLibraryMembershipCache,
  normalizeLibraryMonitoringProvider, normalizeLibraryMonitoringSection,
  publicLibraryMonitoringConfig, registerLibrarySelectionPersistence,
} from "./librarySelection.js";
import {
  applyManualServerSync, hydrateRuntimeConnections, manualServerSettings, normalizeConnectionEntry, normalizeConnectionsMap,
  normalizeConnectionScopedFields, PACING_PROFILES, publicConnectionsConfig,
  monitoringConnectionsWithRows, outboundServerPacing, stripRuntimeConnectionSecrets,
} from "./connectionConfig.js";
import {
  RATING_SYNC_PROVIDERS, RATING_SYNC_DIRECTIONS, WATCHLIST_SYNC_PROVIDERS,
  WATCHLIST_SYNC_REPRESENTATIONS, UP_NEXT_SORT_MODES, NOW_PLAYING_ITEM_COUNT_MAX,
  normalizeSyncScope, normalizePacing, normalizeRatingSyncSection,
  normalizeWatchlistSyncSection, publicWatchlistSyncSection, mergeWatchlistSyncSection, normalizeUpNextSyncSection, normalizeNowPlayingSection, normalizeRequestsSection,
} from "./syncPreferences.js";

const SETTINGS_ID = "mediaConfig";
export const SHARED_PROVIDER_KEY_SECTIONS = Object.freeze(["tmdb", "fanart", "tvdb", "youtube", "omdb"]);
export const DEFAULT_TAUTULLI = Object.freeze({
  baseUrl: "http://127.0.0.1:8181",
  apiKey: "",
  userId: "",
  disabled: false,
});
function trimTrailingSlash(value = "") {
  return String(value || "").trim().replace(/\/+$/, "");
}

function envValue(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}

export function mediaAccountAuthEnabled() {
  return !new Set(["false", "0", "off", "no"]).has(String(brandEnv("MEDIA_AUTH_ENABLED") || "").trim().toLowerCase());
}

function envEnabled(name) {
  const value = process.env[name];
  if (value === undefined || String(value).trim() === "") return undefined;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function envMediaConfig() {
  const plexEnabled = envEnabled("PLEX_ENABLED");
  const embyEnabled = envEnabled("EMBY_ENABLED");
  const jellyfinEnabled = envEnabled("JELLYFIN_ENABLED");

  return normalizeStoredConfig({
    plex: {
      baseUrl: envValue("PLEX_SERVER_URL", "PLEX_BASE_URL", "PLEX_URL"),
      token: envValue("PLEX_TOKEN", "PLEX_API_KEY"),
      username: envValue("PLEX_USERNAME"),
      disabled: plexEnabled === undefined ? false : !plexEnabled,
    },
    emby: {
      baseUrl: envValue("EMBY_SERVER_URL", "EMBY_BASE_URL", "EMBY_URL"),
      apiKey: envValue("EMBY_API_KEY"),
      userId: envValue("EMBY_USER_ID"),
      disabled: embyEnabled === undefined ? false : !embyEnabled,
    },
    jellyfin: {
      baseUrl: envValue("JELLYFIN_SERVER_URL", "JELLYFIN_BASE_URL", "JELLYFIN_URL"),
      apiKey: envValue("JELLYFIN_API_KEY"),
      userId: envValue("JELLYFIN_USER_ID"),
      disabled: jellyfinEnabled === undefined ? false : !jellyfinEnabled,
    },
    tmdb: {
      apiKey: envValue("TMDB_API_KEY", "TMDB_KEY"),
    },
    fanart: {
      apiKey: envValue("FANART_API_KEY"),
    },
    tvdb: {
      apiKey: envValue("TVDB_API_KEY"),
    },
    youtube: {
      apiKey: envValue("YOUTUBE_API_KEY", "YOUTUBE_DATA_API_KEY"),
    },
    omdb: {
      apiKey: envValue("OMDB_API_KEY"),
    },
    tuning: tuningEnvDefaults(),
    syncScope: normalizeSyncScope({}),
    authority: normalizeAuthority({}),
    pacing: normalizePacing({ profile: envValue("OUTBOUND_PACING_PROFILE") }),
    ratingSync: normalizeRatingSyncSection({}),
    watchlistSync: normalizeWatchlistSyncSection({}),
    upNextSync: normalizeUpNextSyncSection({}),
    nowPlaying: normalizeNowPlayingSection({}),
    requests: normalizeRequestsSection({}),
    libraryMonitoring: normalizeLibraryMonitoringSection({}),
  });
}

export function normalizePublicBaseUrl(value = "") {
  const input = String(value || "").trim();
  if (!input) return "";
  const url = new URL(input);
  if (!new Set(["http:", "https:"]).has(url.protocol)) throw new Error("publicBaseUrl must use http or https");
  if (url.username || url.password) throw new Error("publicBaseUrl must not contain embedded credentials");
  if (url.search || url.hash) throw new Error("publicBaseUrl must not contain a query or fragment");
  if (url.pathname && url.pathname !== "/") throw new Error("publicBaseUrl must be an origin without a path");
  return url.origin;
}

function hasConfiguredFields(section = {}) {
  return Object.entries(section).some(([key, value]) => !["disabled", "sync"].includes(key) && String(value || "").trim() !== "");
}

export function mergeEnvDefaults(stored = {}) {
  const normalized = normalizeStoredConfig(stored);
  const defaults = envMediaConfig();
  const merged = { publicBaseUrl: normalized.publicBaseUrl };

  for (const section of ["plex", "emby", "jellyfin", "tmdb", "fanart", "tvdb", "youtube", "omdb"]) {
    merged[section] = { ...defaults[section], ...normalized[section] };
    for (const [key, value] of Object.entries(defaults[section])) {
      if (key === "disabled") continue;
      const credentialField = (section === "plex" && key === "token") || (["emby", "jellyfin"].includes(section) && key === "apiKey");
      if (!String(merged[section][key] || "").trim() && String(value || "").trim() && !(credentialField && normalized[section].legacyFallbackDisabled)) {
        merged[section][key] = value;
      }
    }
  }

  // Seerr and Tautulli have no env-var defaults - carry stored values through
  // as-is. Omitting either section here would make a saved connection appear
  // to reset on the next config read.
  merged.seerr = normalized.seerr;
  merged.tautulli = normalized.tautulli;

  // Tuning uses numbers-or-null (null = fall back to env/default) rather than
  // the blank-string check above, so it's carried through as-is; the
  // env/default fallback happens in applyTuningConfig()'s effective getters.
  merged.tuning = normalized.tuning;

  // syncScope and authority have no env-var defaults; pacing's
  // OUTBOUND_PACING_PROFILE env default only applies before anything has ever
  // been saved (see defaultMediaConfig()). All three are carried through
  // as-is here. Omitting any of them would make normalizeStoredConfig() below
  // see them as absent and silently reset them to their hardcoded defaults on
  // every load, wiping a saved value the moment anything reads config again.
  merged.syncScope = normalized.syncScope;
  merged.authority = normalized.authority;
  merged.pacing = normalized.pacing;
  // The season source has no env default either. Without this line a saved
  // value would reset to tvdb on the next config read.
  merged.metadata = normalized.metadata;
  merged.ratingSync = normalized.ratingSync;
  merged.watchlistSync = normalized.watchlistSync;
  merged.upNextSync = normalized.upNextSync;
  merged.nowPlaying = normalized.nowPlaying;
  merged.requests = normalized.requests;
  merged.libraryMonitoring = normalized.libraryMonitoring;
  merged.connections = normalized.connections;

  for (const section of ["plex", "emby", "jellyfin"]) {
    if (hasConfiguredFields(normalized[section])) {
      merged[section].disabled = normalized[section].disabled;
    } else {
      merged[section].disabled = defaults[section].disabled;
    }
  }

  return normalizeStoredConfig(merged);
}

export function normalizeStoredConfig(stored = {}) {
  const base = {
    publicBaseUrl: normalizePublicBaseUrl(stored.publicBaseUrl || ""),
    plex: {
      baseUrl: trimTrailingSlash(stored.plex?.baseUrl || stored.plex?.url || ""),
      token: String(stored.plex?.token || stored.plex?.apiKey || "").trim(),
      username: String(stored.plex?.username || "").trim(),
      legacyFallbackDisabled: Boolean(stored.plex?.legacyFallbackDisabled),
      authMode: stored.plex?.authMode === "manual" ? "manual" : "account",
      disabled: Boolean(stored.plex?.disabled),
      sync: normalizeSyncRoles(stored.plex?.sync || {}),
    },
    emby: {
      baseUrl: trimTrailingSlash(stored.emby?.baseUrl || stored.emby?.url || ""),
      apiKey: String(stored.emby?.apiKey || stored.emby?.api_key || "").trim(),
      userId: String(stored.emby?.userId || "").trim(),
      legacyFallbackDisabled: Boolean(stored.emby?.legacyFallbackDisabled),
      authMode: stored.emby?.authMode === "manual" || (!stored.emby?.authMode && Boolean(stored.emby?.apiKey || stored.emby?.api_key)) ? "manual" : "account",
      disabled: Boolean(stored.emby?.disabled),
      sync: normalizeSyncRoles(stored.emby?.sync || {}),
    },
    jellyfin: {
      baseUrl: trimTrailingSlash(stored.jellyfin?.baseUrl || stored.jellyfin?.url || ""),
      apiKey: String(stored.jellyfin?.apiKey || stored.jellyfin?.api_key || "").trim(),
      userId: String(stored.jellyfin?.userId || "").trim(),
      legacyFallbackDisabled: Boolean(stored.jellyfin?.legacyFallbackDisabled),
      authMode: stored.jellyfin?.authMode === "manual" || (!stored.jellyfin?.authMode && Boolean(stored.jellyfin?.apiKey || stored.jellyfin?.api_key)) ? "manual" : "account",
      disabled: Boolean(stored.jellyfin?.disabled),
      sync: normalizeSyncRoles(stored.jellyfin?.sync || {}),
    },
    seerr: {
      baseUrl: trimTrailingSlash(stored.seerr?.baseUrl || ""),
      apiKey: String(stored.seerr?.apiKey || "").trim(),
      disabled: Boolean(stored.seerr?.disabled),
    },
    tautulli: {
      baseUrl: trimTrailingSlash(stored.tautulli?.baseUrl || DEFAULT_TAUTULLI.baseUrl),
      apiKey: String(stored.tautulli?.apiKey || stored.tautulli?.api_key || "").trim(),
      userId: String(stored.tautulli?.userId || stored.tautulli?.user_id || "").trim(),
      disabled: Boolean(stored.tautulli?.disabled),
    },
    tmdb: {
      apiKey: String(stored.tmdb?.apiKey || stored.tmdbApiKey || "").trim(),
    },
    fanart: {
      apiKey: String(stored.fanart?.apiKey || "").trim(),
    },
    tvdb: {
      apiKey: String(stored.tvdb?.apiKey || "").trim(),
    },
    youtube: {
      apiKey: String(stored.youtube?.apiKey || "").trim(),
    },
    omdb: {
      apiKey: String(stored.omdb?.apiKey || "").trim(),
    },
    // Numeric tuning fields use null for "not overridden". The watch-import
    // mode follows the same contract but is normalized separately so the
    // existing numeric tuning API remains backwards-compatible.
    tuning: {
      ...normalizeTuningSection(stored.tuning || {}),
      watchImportMode: normalizeWatchImportMode(stored.tuning?.watchImportMode),
      plexHistoricalWatchedSync: normalizePlexHistoricalWatchedSync(stored.tuning?.plexHistoricalWatchedSync),
      auditRetentionDays: normalizeAuditRetentionDays(stored.tuning?.auditRetentionDays),
    },
    syncScope: normalizeSyncScope(stored.syncScope || {}),
    authority: normalizeAuthority(stored.authority || {}),
    pacing: normalizePacing(stored.pacing || {}),
    ratingSync: normalizeRatingSyncSection(stored.ratingSync || {}),
    watchlistSync: normalizeWatchlistSyncSection(stored.watchlistSync || {}),
    upNextSync: normalizeUpNextSyncSection(stored.upNextSync || {}),
    nowPlaying: normalizeNowPlayingSection(stored.nowPlaying || {}),
    requests: normalizeRequestsSection(stored.requests),
    libraryMonitoring: normalizeLibraryMonitoringSection(stored.libraryMonitoring || {}),
    connections: normalizeConnectionsMap(stored.connections || {}),
    metadata: { seasonSource: normalizeSeasonSource(stored.metadata?.seasonSource), anidbEnabled: stored.metadata?.anidbEnabled === true },
  };
  return { ...base, ...normalizeConnectionScopedFields(base) };
}

const selectSettingsStmt = db.prepare("SELECT data, updated_at FROM settings WHERE id = ?");
const upsertSettingsStmt = db.prepare(
  `INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?)
   ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
);
const selectAdminSettingsStmt = adminDb.prepare("SELECT data, updated_at FROM settings WHERE id = ?");
const SHARED_KEY_ENV_NAMES = ["TMDB_API_KEY", "TMDB_KEY", "FANART_API_KEY", "TVDB_API_KEY", "YOUTUBE_API_KEY", "YOUTUBE_DATA_API_KEY", "OMDB_API_KEY"];
const ADMIN_CONFIG_ENV_NAMES = [
  "OUTBOUND_PACING_PROFILE",
  "PLEX_ENABLED", "PLEX_SERVER_URL", "PLEX_BASE_URL", "PLEX_URL", "PLEX_TOKEN", "PLEX_API_KEY", "PLEX_USERNAME",
  "EMBY_ENABLED", "EMBY_SERVER_URL", "EMBY_BASE_URL", "EMBY_URL", "EMBY_API_KEY", "EMBY_USER_ID",
  "JELLYFIN_ENABLED", "JELLYFIN_SERVER_URL", "JELLYFIN_BASE_URL", "JELLYFIN_URL", "JELLYFIN_API_KEY", "JELLYFIN_USER_ID",
  ...SHARED_KEY_ENV_NAMES,
];
const envSig = (names) => names.map((name) => process.env[name] ?? "").join("\0");
let sharedKeysCache = null;
const mediaConfigCache = createPerUserState(() => ({ key: "", base: null }));

function extractProviderKeySections(source = {}) {
  const normalized = normalizeStoredConfig(source);
  return {
    tmdb: { apiKey: normalized.tmdb.apiKey },
    fanart: { apiKey: normalized.fanart.apiKey },
    tvdb: { apiKey: normalized.tvdb.apiKey },
    youtube: { apiKey: normalized.youtube.apiKey },
    omdb: { apiKey: normalized.omdb.apiKey },
  };
}

// Shared metadata API keys (TMDB, TVDB, Fanart, OMDb, YouTube) are configured
// once at the install root and reused by every user's lookups in-process.
// Resolve from whichever of shared_provider_keys and the admin DB's settings
// row was updated more recently (so direct SQLite writes in single-user tests
// and downgrades to single-user both keep working), then fall back to env vars.
export function loadSharedProviderKeys() {
  const adminRow = selectAdminSettingsStmt.get(SETTINGS_ID);
  const adminUpdatedAt = Number(adminRow?.updated_at || 0);
  const sharedRow = readSharedProviderKeysRow();
  const sharedUpdatedAt = Number(sharedRow?.updatedAt || 0);
  const sharedKeySig = SHARED_PROVIDER_KEY_SECTIONS.map((s) => String(sharedRow?.data?.[s]?.apiKey || "")).join("\0");
  const keyEnv = envSig(SHARED_KEY_ENV_NAMES);
  if (
    sharedKeysCache
    && sharedKeysCache.adminUpdatedAt === adminUpdatedAt
    && sharedKeysCache.adminData === (adminRow?.data ?? null)
    && sharedKeysCache.sharedUpdatedAt === sharedUpdatedAt
    && sharedKeysCache.sharedKeySig === sharedKeySig
    && sharedKeysCache.keyEnv === keyEnv
  ) {
    return Object.fromEntries(SHARED_PROVIDER_KEY_SECTIONS.map((s) => [s, { apiKey: sharedKeysCache.resolved[s].apiKey }]));
  }

  const adminParsed = parseJson(adminRow?.data, {}) || {};
  const adminKeys = extractProviderKeySections(adminParsed);
  const sharedKeys = sharedRow ? extractProviderKeySections(sharedRow.data) : null;
  const envDefaults = extractProviderKeySections(envMediaConfig());
  const useShared = Boolean(sharedKeys && sharedUpdatedAt >= adminUpdatedAt && (sharedUpdatedAt > 0 || !adminRow));
  const primary = useShared ? sharedKeys : adminKeys;
  const secondary = useShared ? adminKeys : (sharedKeys || {});

  if (!useShared && adminRow && adminUpdatedAt > sharedUpdatedAt) {
    writeSharedProviderKeysRow(adminKeys, adminUpdatedAt);
  }

  const resolved = {};
  for (const section of SHARED_PROVIDER_KEY_SECTIONS) {
    const apiKey = String(primary?.[section]?.apiKey || secondary?.[section]?.apiKey || envDefaults[section]?.apiKey || "").trim();
    resolved[section] = { apiKey };
  }
  const latestShared = !useShared && adminRow && adminUpdatedAt > sharedUpdatedAt ? readSharedProviderKeysRow() : sharedRow;
  sharedKeysCache = {
    adminUpdatedAt,
    adminData: adminRow?.data ?? null,
    sharedUpdatedAt: Number(latestShared?.updatedAt || 0),
    sharedKeySig: SHARED_PROVIDER_KEY_SECTIONS.map((s) => String(latestShared?.data?.[s]?.apiKey || "")).join("\0"),
    keyEnv,
    resolved,
  };
  return Object.fromEntries(SHARED_PROVIDER_KEY_SECTIONS.map((s) => [s, { apiKey: resolved[s].apiKey }]));
}

export function saveSharedProviderKeys(config = {}, updatedAt = Date.now()) {
  const keys = extractProviderKeySections(config);
  writeSharedProviderKeysRow(keys, updatedAt);
  sharedKeysCache = null;
  return keys;
}

async function attachSiloHouseholdMonitoring(connections) {
  const household = Object.values(connections).filter((entry) => entry.provider === "silo" && entry.siloHouseholdLink && entry.configured);
  if (!household.length) return;
  const links = listLinksForUser(getActiveUserName(), { provider: "silo" });
  if (!links.length) return;
  const owner = await runAsAdmin(() => loadMediaConfig());
  for (const entry of household) {
    const link = links.find((link) => link.serverId === entry.serverId && link.remoteUserId === entry.profileId
      && link.remoteAccountId === entry.accountId);
    const source = owner.connections?.[entry.siloAdminConnectionId];
    // A tenant-editable endpoint must never receive an install-wide key.
    if (!link || source?.provider !== "silo" || !source.configured || source.disabled || source.serverOwned === false
      || !source.monitoringApiKey || source.serverId !== entry.serverId || source.baseUrl !== entry.baseUrl) continue;
    entry.monitoringApiKey = source.monitoringApiKey;
    entry.hasMonitoringKey = true;
    entry.hasInheritedSiloMonitoringKey = true;
  }
}

export async function loadMediaConfig({ resolveConnections = true } = {}) {
  const row = selectSettingsStmt.get(SETTINGS_ID);
  const outboundRevision = outboundServersRevision(getActiveDataDir());
  const nonAdminTenant = isNonAdminTenantContext();
  const sharedKeys = loadSharedProviderKeys();
  const sharedSig = SHARED_PROVIDER_KEY_SECTIONS.map((s) => sharedKeys[s].apiKey).join("\0");
  const publicUrlEnv = String(brandEnv("PUBLIC_URL") || "").trim();
  const envSignature = nonAdminTenant
    ? publicUrlEnv
    : `${publicUrlEnv}\0${envSig(ADMIN_CONFIG_ENV_NAMES)}\0${JSON.stringify(tuningEnvDefaults())}`;
  const cacheKey = `${nonAdminTenant ? 1 : 0}|${Number(row?.updated_at || 0)}|${row?.data ?? ""}|${sharedSig}|${envSignature}`;
  const cached = mediaConfigCache();
  let merged;
  if (cached.base && cached.key === cacheKey) {
    merged = structuredClone(cached.base);
  } else {
    const stored = parseJson(row?.data, {}) || {};
    // Non-admin tenants never inherit the admin's PLEX_*/EMBY_*/JELLYFIN_* env
    // credentials, but they do share the install-wide metadata provider API keys.
    merged = nonAdminTenant ? normalizeStoredConfig(stored) : mergeEnvDefaults(stored);
    for (const section of SHARED_PROVIDER_KEY_SECTIONS) {
      merged[section] = { ...merged[section], apiKey: sharedKeys[section].apiKey };
    }
    merged.publicBaseUrl = normalizePublicBaseUrl(envValue("PLEKT_PUBLIC_URL", "PLEMBFIN_PUBLIC_URL") || merged.publicBaseUrl);
    cached.key = cacheKey;
    cached.base = structuredClone(merged);
  }
  if (resolveConnections) {
    const activeMeta = listMediaConnections();
    const hasPlexJwt = activeMeta.some((conn) => conn.provider === "plex" && ["plex_jwt", "plex_managed_jwt"].includes(conn.authKind));
    if (merged.plex.authMode === "account" && hasPlexJwt) {
      // Proactive refresh and expired-token cold-start recovery happen for
      // every active managed Plex connection before callers receive configs.
      await refreshAllPlexTokens();
    }
    for (const provider of ["plex", "emby", "jellyfin"]) {
      if (merged[provider].authMode === "manual") continue;
      merged[provider] = resolveConnectedProviderConfig(provider, merged[provider]);
    }
    let linkedConnections = [];
    // A linked user without a personal Emby/Jellyfin connection uses the
    // administrator's, resolved here at run time and never saved.
    if (nonAdminTenant) {
      await applyAdminLinkedProviders(merged, loadMediaConfig);
      linkedConnections = await resolveAdminLinkedConnections(merged, loadMediaConfig);
    }
    const activeConnections = listMediaConnections({ includeCredential: true });
    merged.manualServerSettings = manualServerSettings(merged);
    merged.connections = hydrateRuntimeConnections(merged, { activeConnections, linkedConnections });
    applyManualServerSync(merged);
    if (nonAdminTenant) await attachSiloHouseholdMonitoring(merged.connections);
    setOutboundServers(getActiveDataDir(), outboundServerPacing(merged, { tenant: nonAdminTenant }), { owner: !nonAdminTenant, revision: outboundRevision });
  }
  if (!nonAdminTenant) {
    applyTuningConfig(merged.tuning);
    configureOutboundGovernor(merged.pacing.profile);
  }
  return attachProviderLibraryMonitoring(merged);
}

// The browser-facing config shape. Secrets (tokens/API keys) are never included -
// each section carries a `configured` boolean instead, plus the non-secret fields
// the settings form needs for repopulation (baseUrl, username, userId, disabled).
// TVDB also exposes which non-secret key source is active so the UI can explain
// whether it is using the shared built-in project key or a personal key.
export function publicMediaConfig(config = {}) {
  const normalized = normalizeStoredConfig(config);
  const plexConn = getMediaConnection("plex");
  const embyConn = getMediaConnection("emby");
  const jellyfinConn = getMediaConnection("jellyfin");
  // Linked via the administrator: report that, never their URL or key.
  const links = Object.fromEntries(["emby", "jellyfin"].map((p) => [p, publicLinkedState(p, config?.[p]?.linkedViaAdmin ? {} : normalized[p])]));
  const activeConnections = listMediaConnections();
  const effectiveForMonitoring = {
    ...normalized, libraryMonitoringInherited: config?.libraryMonitoringInherited, connections: monitoringConnectionsWithRows(normalized.connections, activeConnections, config),
    plex: {
      ...normalized.plex,
      baseUrl: normalized.plex.baseUrl || plexConn?.baseUrl || "",
      token: normalized.plex.token || (plexConn && plexConn.status !== "disabled" ? "configured" : ""),
      serverId: config?.plex?.serverId || plexConn?.serverId || "",
    },
    emby: {
      ...normalized.emby,
      baseUrl: normalized.emby.baseUrl || embyConn?.baseUrl || "",
      apiKey: normalized.emby.apiKey || (embyConn && embyConn.status !== "disabled" ? "configured" : ""),
      userId: normalized.emby.userId || embyConn?.remoteUserId || "",
      serverId: config?.emby?.serverId || embyConn?.serverId || "",
    },
    jellyfin: {
      ...normalized.jellyfin,
      baseUrl: normalized.jellyfin.baseUrl || jellyfinConn?.baseUrl || "",
      apiKey: normalized.jellyfin.apiKey || (jellyfinConn && jellyfinConn.status !== "disabled" ? "configured" : ""),
      userId: normalized.jellyfin.userId || jellyfinConn?.remoteUserId || "",
      serverId: config?.jellyfin?.serverId || jellyfinConn?.serverId || "",
    },
  };
  return attachConnectionChecks({
    mediaAuthEnabled: mediaAccountAuthEnabled(),
    publicBaseUrl: normalized.publicBaseUrl,
    plex: {
      configured: Boolean(normalized.plex.token || (plexConn && plexConn.status !== "disabled" && plexConn.baseUrl)),
      baseUrl: normalized.plex.baseUrl || plexConn?.baseUrl || "",
      username: normalized.plex.username || plexConn?.remoteUsername || "",
      authMode: normalized.plex.authMode || plexConn?.authKind || "manual",
      disabled: normalized.plex.disabled,
      sync: normalized.plex.sync,
      connection: plexConn,
    },
    emby: {
      configured: Boolean(normalized.emby.apiKey || (embyConn && embyConn.status !== "disabled" && embyConn.baseUrl)),
      baseUrl: links.emby.linkedViaAdmin ? "" : normalized.emby.baseUrl || embyConn?.baseUrl || "",
      userId: links.emby.linkedViaAdmin ? "" : normalized.emby.userId || embyConn?.remoteUserId || "",
      ...links.emby,
      authMode: normalized.emby.authMode || embyConn?.authKind || "manual",
      disabled: normalized.emby.disabled,
      sync: normalized.emby.sync,
      connection: embyConn,
    },
    jellyfin: {
      configured: Boolean(normalized.jellyfin.apiKey || (jellyfinConn && jellyfinConn.status !== "disabled" && jellyfinConn.baseUrl)),
      baseUrl: links.jellyfin.linkedViaAdmin ? "" : normalized.jellyfin.baseUrl || jellyfinConn?.baseUrl || "",
      userId: links.jellyfin.linkedViaAdmin ? "" : normalized.jellyfin.userId || jellyfinConn?.remoteUserId || "",
      ...links.jellyfin,
      authMode: normalized.jellyfin.authMode || jellyfinConn?.authKind || "manual",
      disabled: normalized.jellyfin.disabled,
      sync: normalized.jellyfin.sync,
      connection: jellyfinConn,
    },
    connections: publicConnectionsConfig(config, activeConnections),
    seerr: {
      configured: Boolean(normalized.seerr.apiKey && normalized.seerr.baseUrl && !normalized.seerr.disabled),
      baseUrl: normalized.seerr.baseUrl,
      disabled: normalized.seerr.disabled,
    },
    tautulli: {
      configured: Boolean(normalized.tautulli.apiKey && normalized.tautulli.baseUrl && !normalized.tautulli.disabled),
      baseUrl: normalized.tautulli.baseUrl,
      userId: normalized.tautulli.userId,
      disabled: normalized.tautulli.disabled,
    },
    tmdb: { configured: Boolean(normalized.tmdb.apiKey) },
    fanart: { configured: Boolean(normalized.fanart.apiKey) },
    tvdb: {
      configured: Boolean(normalized.tvdb.apiKey),
      keySource: normalized.tvdb.apiKey ? "personal" : "built-in",
    },
    youtube: { configured: Boolean(normalized.youtube.apiKey) },
    omdb: { configured: Boolean(normalized.omdb.apiKey) },
    tuning: publicTuningConfig(normalized.tuning),
    syncScope: normalized.syncScope,
    authority: normalized.authority,
    pacing: normalized.pacing,
    ratingSync: normalizeRatingSyncSection(normalized.ratingSync),
    watchlistSync: publicWatchlistSyncSection(normalized.watchlistSync),
    upNextSync: normalizeUpNextSyncSection(normalized.upNextSync),
    nowPlaying: normalizeNowPlayingSection(normalized.nowPlaying),
    requests: normalized.requests,
    libraryMonitoring: publicLibraryMonitoringConfig(effectiveForMonitoring),
    metadata: normalized.metadata,
  }, normalized);
}

// Effective value (stored override, else env/default) plus an `overridden`
// flag per field, so the settings UI can show the active value as a
// placeholder while leaving the input blank when nothing is stored.
function publicTuningConfig(storedTuning = {}) {
  const envDefaults = tuningEnvDefaults();
  const clamps = tuningClamps();
  const result = {};
  for (const key of Object.keys(envDefaults)) {
    const overrideValue = storedTuning[key];
    const overridden = overrideValue !== null && overrideValue !== undefined;
    result[key] = {
      value: overridden ? overrideValue : envDefaults[key],
      default: envDefaults[key],
      overridden,
      min: clamps[key][0],
      max: clamps[key][1],
    };
  }
  const modeOverride = normalizeWatchImportMode(storedTuning.watchImportMode);
  const modeDefault = watchImportModeDefault();
  result.watchImportMode = {
    value: modeOverride || modeDefault,
    default: modeDefault,
    overridden: Boolean(modeOverride),
    options: [...WATCH_IMPORT_MODES],
  };
  const historicalOverride = normalizePlexHistoricalWatchedSync(storedTuning.plexHistoricalWatchedSync);
  const historicalDefault = plexHistoricalWatchedSyncDefault();
  result.plexHistoricalWatchedSync = {
    value: historicalOverride === null ? historicalDefault : historicalOverride,
    default: historicalDefault,
    overridden: historicalOverride !== null,
  };
  const auditOverride = normalizeAuditRetentionDays(storedTuning.auditRetentionDays);
  const auditDefault = auditRetentionDaysDefault();
  result.auditRetentionDays = {
    value: auditOverride === null ? auditDefault : auditOverride,
    default: auditDefault,
    overridden: auditOverride !== null,
    min: AUDIT_RETENTION_DAYS_RANGE[0],
    max: AUDIT_RETENTION_DAYS_RANGE[1],
  };
  return result;
}

// Merge an incoming section over the stored one. Secret fields (tokens/API keys)
// are kept from the stored config when the incoming value is blank or missing -
// the browser never receives secrets (publicMediaConfig), so a settings save with
// an empty key field means "keep the saved credential", not "clear it".
function mergeSection(existing = {}, incoming, secretFields = [], { urlField = "" } = {}) {
  if (!incoming) return existing;
  const merged = { ...existing, ...incoming };
  const urlChanged = Boolean(
    urlField
    && String(existing[urlField] || "").trim()
    && String(incoming[urlField] || "").trim()
    && !sameServerUrl(existing[urlField], incoming[urlField]),
  );
  for (const field of secretFields) {
    if (!String(incoming[field] ?? "").trim()) {
      merged[field] = urlChanged ? "" : existing[field];
    }
  }
  return merged;
}

function mergeRatingSyncSection(existing = {}, incoming, { clearedConnectionIds = [] } = {}) {
  if (!incoming && !clearedConnectionIds.length) return existing;
  const nextConnections = { ...(existing.connections || {}), ...(incoming?.connections || {}) };
  for (const id of clearedConnectionIds) delete nextConnections[id];
  return {
    ...existing,
    ...(incoming || {}),
    providers: {
      ...(existing.providers || {}),
      ...(incoming?.providers || {}),
    },
    connections: nextConnections,
  };
}

function mergeUpNextSyncSection(existing = {}, incoming, { clearedConnectionIds = [] } = {}) {
  if (!incoming && !clearedConnectionIds.length) return existing;
  const nextMirrorByConn = { ...(existing.mirrorByConnection || {}), ...(incoming?.mirrorByConnection || {}) };
  for (const id of clearedConnectionIds) delete nextMirrorByConn[id];
  return {
    ...existing,
    ...(incoming || {}),
    mirror: {
      ...(existing.mirror || {}),
      ...(incoming?.mirror || {}),
    },
    mirrorByConnection: nextMirrorByConn,
  };
}

function mergeConnectionsSection(existingConnections = {}, incomingConnections, existingConfig = {}) {
  const merged = { ...(existingConnections || {}) };
  const clearedRatingIds = [];
  const clearedMirrorIds = [];
  if (incomingConnections && typeof incomingConnections === "object" && !Array.isArray(incomingConnections)) {
    for (const [rawId, incomingEntry] of Object.entries(incomingConnections)) {
      const connId = String(incomingEntry?.connectionId || rawId || "").trim();
      if (!connId) continue;
      if (incomingEntry === null) {
        delete merged[connId];
        clearedRatingIds.push(connId);
        clearedMirrorIds.push(connId);
        continue;
      }
      if (typeof incomingEntry !== "object" || Array.isArray(incomingEntry)) continue;
      const prev = merged[connId];
      const dbConn = !prev?.provider || prev?.serverOwned == null ? getMediaConnectionById(connId, { includeDisabled: true }) : null;
      const providerHint = prev?.provider || dbConn?.provider || "";
      const seedPrimary = !prev && providerHint && resolveDefaultConnectionId(providerHint) === connId
        ? {
            disabled: Boolean(existingConfig?.[providerHint]?.disabled),
            sync: existingConfig?.[providerHint]?.sync || {},
          }
        : {};
      const base = prev || seedPrimary;
      if (incomingEntry.ratingSync === null) clearedRatingIds.push(connId);
      if (incomingEntry.upNextMirror === null) clearedMirrorIds.push(connId);
      merged[connId] = normalizeConnectionEntry(
        {
          ...base,
          ...incomingEntry,
          connectionId: connId,
          pacing: incomingEntry.pacing ? { ...(base.pacing || {}), ...incomingEntry.pacing } : base.pacing,
          sync: incomingEntry.sync ? { ...(base.sync || {}), ...incomingEntry.sync } : base.sync,
        },
        {
          providerHint,
          serverOwned: prev?.serverOwned ?? dbConn?.serverOwned ?? null,
          connectionIdHint: connId,
        },
      );
    }
  }
  return {
    connections: stripRuntimeConnectionSecrets(merged),
    clearedRatingIds,
    clearedMirrorIds,
  };
}

// Returns the normalized result of merging `config` over the stored settings,
// without persisting. handleConfig validates this merged shape so a save that
// omits an already-stored credential still passes required-field checks.
export async function mergeIncomingConfig(config = {}) {
  // Never merge from the runtime adapter: it contains a decrypted connection
  // token and would copy that token back into the general settings JSON.
  if (config?.tuning) {
    const typeErrors = tuningIncomingTypeErrors(config.tuning);
    if (typeErrors.length) {
      const error = new Error(typeErrors[0]);
      error.status = 400;
      throw error;
    }
  }
  const existing = await loadMediaConfig({ resolveConnections: false }).catch(() => normalizeStoredConfig({}));
  const { connections, clearedRatingIds, clearedMirrorIds } = mergeConnectionsSection(existing.connections, config.connections, existing);
  if (config.ratingSync?.connections && typeof config.ratingSync.connections === "object") {
    for (const [connId, mode] of Object.entries(config.ratingSync.connections)) {
      if (connections[connId] && config.connections?.[connId]?.ratingSync === undefined) {
        connections[connId] = normalizeConnectionEntry({ ...connections[connId], ratingSync: mode }, { connectionIdHint: connId });
      }
    }
  }
  if (config.upNextSync?.mirrorByConnection && typeof config.upNextSync.mirrorByConnection === "object") {
    for (const [connId, mirrorVal] of Object.entries(config.upNextSync.mirrorByConnection)) {
      if (connections[connId] && config.connections?.[connId]?.upNextMirror === undefined && typeof mirrorVal === "boolean") {
        connections[connId] = normalizeConnectionEntry({ ...connections[connId], upNextMirror: mirrorVal }, { connectionIdHint: connId });
      }
    }
  }
  // The sync direction of a server entered by hand is kept on its provider section and on its own entry.
  config = { ...config };
  for (const provider of ["plex", "emby", "jellyfin"]) {
    const manualId = `legacy:${provider}`;
    if (config.connections?.[manualId]?.sync) config[provider] = { ...config[provider], sync: connections[manualId].sync };
    else if (config[provider]?.sync && connections[manualId]) connections[manualId] = { ...connections[manualId], sync: normalizeSyncRoles(config[provider].sync) };
  }
  return normalizeStoredConfig({
    publicBaseUrl: config.publicBaseUrl ?? existing.publicBaseUrl,
    plex: { ...mergeSection(existing.plex, config.plex, ["token"], { urlField: "baseUrl" }), ...(String(config.plex?.token || "").trim() ? { legacyFallbackDisabled: false } : {}) },
    emby: { ...mergeSection(existing.emby, config.emby, ["apiKey"], { urlField: "baseUrl" }), ...(String(config.emby?.apiKey || "").trim() ? { legacyFallbackDisabled: false } : {}) },
    jellyfin: { ...mergeSection(existing.jellyfin, config.jellyfin, ["apiKey"], { urlField: "baseUrl" }), ...(String(config.jellyfin?.apiKey || "").trim() ? { legacyFallbackDisabled: false } : {}) },
    seerr: mergeSection(existing.seerr, config.seerr, ["apiKey"], { urlField: "baseUrl" }),
    tautulli: mergeSection(existing.tautulli, config.tautulli, ["apiKey"], { urlField: "baseUrl" }),
    tmdb: mergeSection(existing.tmdb, config.tmdb, ["apiKey"]),
    fanart: mergeSection(existing.fanart, config.fanart, ["apiKey"]),
    tvdb: mergeSection(existing.tvdb, config.tvdb, ["apiKey"]),
    youtube: mergeSection(existing.youtube, config.youtube, ["apiKey"]),
    omdb: mergeSection(existing.omdb, config.omdb, ["apiKey"]),
    tuning: mergeSection(existing.tuning, config.tuning, []),
    syncScope: mergeSection(existing.syncScope, config.syncScope, []),
    authority: mergeSection(existing.authority, config.authority, []),
    pacing: mergeSection(existing.pacing, config.pacing, []),
    ratingSync: mergeRatingSyncSection(existing.ratingSync, config.ratingSync, { clearedConnectionIds: clearedRatingIds }),
    watchlistSync: mergeWatchlistSyncSection(existing.watchlistSync, config.watchlistSync),
    upNextSync: mergeUpNextSyncSection(existing.upNextSync, config.upNextSync, { clearedConnectionIds: clearedMirrorIds }),
    nowPlaying: mergeSection(existing.nowPlaying, config.nowPlaying, []),
    requests: mergeSection(existing.requests, config.requests, []),
    connections,
    libraryMonitoring: (() => {
      const nextMonitoring = normalizeLibraryMonitoringSection(existing.libraryMonitoring);
      for (const provider of ["plex", "emby", "jellyfin"]) {
        const prevUrl = String(existing[provider]?.baseUrl || "").trim();
        const nextUrl = String(config[provider]?.baseUrl || "").trim();
        if (prevUrl && nextUrl && !sameServerUrl(prevUrl, nextUrl)) {
          nextMonitoring[provider] = normalizeLibraryMonitoringProvider({
            serverId: "",
            serverName: "",
            revision: nextMonitoring[provider].revision + 1,
            selectedIds: [],
            selectedLibraries: [],
            updatedAt: Date.now(),
          });
        }
      }
      return nextMonitoring;
    })(),
    metadata: mergeSection(existing.metadata, config.metadata, []),
  });
}

export async function saveMediaConfig(config) {
  const normalized = await mergeIncomingConfig(config);
  const before = config.upNextSync
    ? normalizeUpNextSyncSection(parseJson(selectSettingsStmt.get(SETTINGS_ID)?.data, {})?.upNextSync)
    : normalized.upNextSync;
  const refreshUpNext = before.sort !== normalized.upNextSync.sort || before.enabled !== normalized.upNextSync.enabled
    || before.partWatchedFirst !== normalized.upNextSync.partWatchedFirst
    || before.customFallbackSort !== normalized.upNextSync.customFallbackSort
    || JSON.stringify(before.showOverrides) !== JSON.stringify(normalized.upNextSync.showOverrides)
    || JSON.stringify(before.mirror) !== JSON.stringify(normalized.upNextSync.mirror)
    || JSON.stringify(before.mirrorByConnection) !== JSON.stringify(normalized.upNextSync.mirrorByConnection)
    || JSON.stringify(before.customOrder) !== JSON.stringify(normalized.upNextSync.customOrder);
  const now = Date.now();
  if (isNonAdminTenantContext()) {
    // Non-admin tenants never persist or overwrite install-wide metadata API
    // keys; keep their settings row free of shared provider keys while reading
    // the shared keys at load time.
    const tenantStored = { ...normalized };
    for (const section of SHARED_PROVIDER_KEY_SECTIONS) {
      tenantStored[section] = { apiKey: "" };
    }
    db.transaction(() => {
      upsertSettingsStmt.run(SETTINGS_ID, toJson(tenantStored), now);
      if (before.enabled !== normalized.upNextSync.enabled) resetUpNextRemovalSnapshotContinuity();
    }).immediate();
  } else {
    db.transaction(() => {
      upsertSettingsStmt.run(SETTINGS_ID, toJson(normalized), now);
      if (before.enabled !== normalized.upNextSync.enabled) resetUpNextRemovalSnapshotContinuity();
    }).immediate();
    saveSharedProviderKeys(normalized, now);
    applyTuningConfig(normalized.tuning);
  }
  if (refreshUpNext) {
    bumpUpNextVersion();
    await import("./upNextAutoSync.js")
      .then(({ requestUpNextAutoSync }) => requestUpNextAutoSync("Up Next settings changed"))
      .catch((error) => console.warn(`[up-next] Could not request settings sync: ${error.message}`));
  }
}

export function saveUpNextShowOverride(show) {
  const keys = ["tmdb_id", "tvdb_id", "imdb_id"];
  const next = normalizeUpNextSyncSection({ showOverrides: [show] }).showOverrides[0];
  if (!next) return null;
  const section = db.transaction(() => {
    const stored = parseJson(selectSettingsStmt.get(SETTINGS_ID)?.data, {}) || {};
    const upNextSync = normalizeUpNextSyncSection(stored.upNextSync);
    const matches = (entry) => {
      const shared = keys.filter((key) => entry[key] && next[key]);
      return shared.length && shared.every((key) => entry[key] === next[key]);
    };
    const current = upNextSync.showOverrides.find(matches);
    const showOverrides = upNextSync.showOverrides.filter((entry) => !matches(entry));
    if (next.episodeChoice !== "next_in_order" || next.placement !== "normal") {
      const identity = Object.fromEntries(keys.map((key) => [key, next[key] || current?.[key] || ""]));
      showOverrides.unshift({ ...next, ...identity });
    }
    const updated = { ...upNextSync, showOverrides: showOverrides.slice(0, 500) };
    upsertSettingsStmt.run(SETTINGS_ID, toJson({ ...stored, upNextSync: updated }), Date.now());
    bumpUpNextVersion();
    return updated;
  }).immediate();
  import("./upNextAutoSync.js").then(({ requestUpNextAutoSync }) => requestUpNextAutoSync("Up Next show override changed", { priority: true }))
    .catch((error) => console.warn(`[up-next] Could not request show override sync: ${error.message}`));
  return section;
}

export function disableStoredLegacyCredential(provider, connectionId = "", { authMode = "account", activate = false } = {}) {
  if (!["plex", "emby", "jellyfin"].includes(provider)) throw new Error("Unsupported media provider");
  db.transaction(() => {
    const stored = parseJson(selectSettingsStmt.get(SETTINGS_ID)?.data, {}) || {};
    const section = { ...(stored[provider] || {}), legacyFallbackDisabled: true, connectionId: String(connectionId || ""), authMode, ...(activate ? { disabled: false } : {}) };
    if (provider === "plex") {
      delete section.token;
      delete section.apiKey;
    } else {
      delete section.apiKey;
      delete section.api_key;
    }
    upsertSettingsStmt.run(SETTINGS_ID, toJson({ ...stored, [provider]: section }), Date.now());
  }).immediate();
}

export function getStoredLibraryMonitoringRevision(provider, connectionId = "") {
  const stored = parseJson(selectSettingsStmt.get(SETTINGS_ID)?.data, {});
  if (!connectionId) return normalizeLibraryMonitoringProvider(stored?.libraryMonitoring?.[provider]).revision;
  const connection = stored?.connections?.[connectionId];
  return connection?.disabled ? null : normalizeLibraryMonitoringProvider(connection?.libraryMonitoring).revision;
}

export function saveConnectionLibraryMonitoring(connectionId, selection = {}, { expectedRevision, provider: providerHint = "" } = {}) {
  const connId = String(connectionId || "").trim();
  if (!connId) throw new Error("Connection ID is required");
  const dbConn = connId.startsWith("legacy:") ? null : getMediaConnectionById(connId, { includeDisabled: true });
  const fallbackProvider = connId.startsWith("legacy:") ? connId.slice("legacy:".length).toLowerCase() : String(providerHint || "").trim().toLowerCase();
  let effectiveProvider = dbConn?.provider || fallbackProvider;
  const saved = db.transaction(() => {
    const stored = parseJson(selectSettingsStmt.get(SETTINGS_ID)?.data, {}) || {};
    const connections = normalizeConnectionsMap(stored.connections || {});
    const monitoring = normalizeLibraryMonitoringSection(stored.libraryMonitoring);
    if (!effectiveProvider) effectiveProvider = connections[connId]?.provider || "";
    const hasProvider = ["plex", "emby", "jellyfin"].includes(effectiveProvider);
    const isPrimary = Boolean(hasProvider && (connId === resolveDefaultConnectionId(effectiveProvider) || connId === `legacy:${effectiveProvider}`));
    const current = connections[connId]?.libraryMonitoring
      || (isPrimary ? monitoring[effectiveProvider] : normalizeLibraryMonitoringProvider({}));
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw Object.assign(new Error("Library monitoring settings changed in another session. Refresh and try again."), {
        status: 409,
        code: "LIBRARY_SELECTION_CONFLICT",
        currentRevision: current.revision,
      });
    }
    const next = normalizeLibraryMonitoringProvider({
      ...selection,
      revision: Math.max(current.revision + 1, Number(selection?.revision) || 0),
      updatedAt: Number(selection?.updatedAt) || Date.now(),
    });
    const existingConn = connections[connId];
    const seedPrimary = !existingConn && isPrimary && hasProvider
      ? {
          disabled: Boolean(stored[effectiveProvider]?.disabled),
          sync: stored[effectiveProvider]?.sync || {},
        }
      : {};
    connections[connId] = normalizeConnectionEntry(
      {
        ...(existingConn || seedPrimary),
        connectionId: connId,
        provider: effectiveProvider,
        serverId: next.serverId || dbConn?.serverId || existingConn?.serverId || "",
        serverName: next.serverName || dbConn?.serverName || existingConn?.serverName || "",
        serverOwned: dbConn?.serverOwned ?? existingConn?.serverOwned ?? null,
        libraryMonitoring: next,
      },
      { providerHint: effectiveProvider, serverOwned: dbConn?.serverOwned ?? null, connectionIdHint: connId },
    );
    if (isPrimary && hasProvider) monitoring[effectiveProvider] = next;
    upsertSettingsStmt.run(SETTINGS_ID, toJson({ ...stored, connections, libraryMonitoring: monitoring }), Date.now());
    return next;
  }).immediate();
  invalidateLibraryMembershipCache({ provider: effectiveProvider, serverId: saved.serverId });
  return saved;
}

export function saveProviderLibraryMonitoring(provider, selection = {}, { expectedRevision, connectionId } = {}) {
  if (connectionId) {
    return saveConnectionLibraryMonitoring(connectionId, selection, { expectedRevision, provider });
  }
  const normalizedProvider = String(provider || "").trim().toLowerCase();
  if (!["plex", "emby", "jellyfin"].includes(normalizedProvider)) {
    if (String(provider || "").trim()) {
      return saveConnectionLibraryMonitoring(provider, selection, { expectedRevision });
    }
    throw new Error("Unsupported media provider");
  }
  const primaryConnId = resolveDefaultConnectionId(normalizedProvider);
  const primaryDbConn = primaryConnId ? getMediaConnectionById(primaryConnId, { includeDisabled: true }) : null;
  const saved = db.transaction(() => {
    const stored = parseJson(selectSettingsStmt.get(SETTINGS_ID)?.data, {}) || {};
    const monitoring = normalizeLibraryMonitoringSection(stored.libraryMonitoring);
    const current = monitoring[normalizedProvider];
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw Object.assign(new Error("Library monitoring settings changed in another session. Refresh and try again."), {
        status: 409,
        code: "LIBRARY_SELECTION_CONFLICT",
        currentRevision: current.revision,
      });
    }
    const next = normalizeLibraryMonitoringProvider({
      ...selection,
      revision: Math.max(current.revision + 1, Number(selection?.revision) || 0),
      updatedAt: Number(selection?.updatedAt) || Date.now(),
    });
    monitoring[normalizedProvider] = next;
    const nextStored = { ...stored, libraryMonitoring: monitoring };
    if (primaryConnId) {
      const connections = normalizeConnectionsMap(stored.connections || {});
      const existingPrimary = connections[primaryConnId];
      const seedPrimary = !existingPrimary
        ? {
            disabled: Boolean(stored[normalizedProvider]?.disabled),
            sync: stored[normalizedProvider]?.sync || {},
          }
        : {};
      connections[primaryConnId] = normalizeConnectionEntry(
        {
          ...(existingPrimary || seedPrimary),
          connectionId: primaryConnId,
          provider: normalizedProvider,
          serverId: next.serverId || primaryDbConn?.serverId || existingPrimary?.serverId || "",
          serverName: next.serverName || primaryDbConn?.serverName || existingPrimary?.serverName || "",
          serverOwned: primaryDbConn?.serverOwned ?? existingPrimary?.serverOwned ?? null,
          libraryMonitoring: next,
        },
        { providerHint: normalizedProvider, serverOwned: primaryDbConn?.serverOwned ?? null, connectionIdHint: primaryConnId },
      );
      nextStored.connections = connections;
    }
    upsertSettingsStmt.run(SETTINGS_ID, toJson(nextStored), Date.now());
    return next;
  }).immediate();
  invalidateLibraryMembershipCache({ provider: normalizedProvider });
  return saved;
}

registerLibrarySelectionPersistence({ saveProviderLibraryMonitoring, saveConnectionLibraryMonitoring });

export function validateConfig(config = {}) {
  const errors = [];
  const connected = (provider) => {
    const connection = getMediaConnection(provider);
    return connection?.status === "connected" ? connection : null;
  };
  try { normalizePublicBaseUrl(config.publicBaseUrl || ""); } catch (error) { errors.push(error.message); }
  const validateBaseUrl = (value, label) => {
    if (!value) return;
    try {
      // normalizeHttpUrl enforces http/https and rejects embedded credentials;
      // assertSafeOutboundUrl blocks cloud-metadata endpoints - every configured
      // server URL is later fetched with credentials attached, so both apply.
      assertSafeOutboundUrl(normalizeHttpUrl(value, { label }), { label });
    } catch (error) {
      errors.push(error.message);
    }
  };

  if (config.plex) {
    const plexEnabled = !config.plex.disabled;
    if (plexEnabled) {
      const connection = config.plex.authMode === "manual" ? null : connected("plex");
      const baseUrl = config.plex.baseUrl || connection?.baseUrl;
      if (!baseUrl) errors.push("plex.baseUrl is required when Plex is enabled");
      validateBaseUrl(baseUrl, "plex.baseUrl");
      if (!config.plex.token && !connection) errors.push("plex.token is required when Plex is enabled");
      if (!config.plex.username && !connection?.remoteUsername) errors.push("plex.username is required when Plex is enabled");
    }
  }

  if (config.emby) {
    const embyEnabled = !config.emby.disabled;
    if (embyEnabled) {
      const connection = config.emby.authMode === "manual" ? null : connected("emby");
      const baseUrl = config.emby.baseUrl || connection?.baseUrl;
      if (!baseUrl) errors.push("emby.baseUrl is required when Emby is enabled");
      validateBaseUrl(baseUrl, "emby.baseUrl");
      if (!config.emby.apiKey && !connection) errors.push("emby.apiKey is required when Emby is enabled");
      if (!config.emby.userId && !connection?.remoteUserId) errors.push("emby.userId is required when Emby is enabled");
    }
  }

  if (config.jellyfin) {
    const jellyfinEnabled = !config.jellyfin.disabled;
    if (jellyfinEnabled) {
      const connection = config.jellyfin.authMode === "manual" ? null : connected("jellyfin");
      const baseUrl = config.jellyfin.baseUrl || connection?.baseUrl;
      if (!baseUrl) errors.push("jellyfin.baseUrl is required when Jellyfin is enabled");
      validateBaseUrl(baseUrl, "jellyfin.baseUrl");
      if (!config.jellyfin.apiKey && !connection) errors.push("jellyfin.apiKey is required when Jellyfin is enabled");
      if (!config.jellyfin.userId && !connection?.remoteUserId) errors.push("jellyfin.userId is required when Jellyfin is enabled");
    }
  }

  if (config.seerr && !config.seerr.disabled && config.seerr.baseUrl) {
    validateBaseUrl(config.seerr.baseUrl, "seerr.baseUrl");
  }

  if (config.tautulli) {
    if (!config.tautulli.disabled) {
      if (!config.tautulli.baseUrl) errors.push("tautulli.baseUrl is required when Tautulli is enabled");
      if (!config.tautulli.apiKey) errors.push("tautulli.apiKey is required when Tautulli is enabled");
      validateBaseUrl(config.tautulli.baseUrl, "tautulli.baseUrl");
    }
    if (config.tautulli.userId !== undefined && typeof config.tautulli.userId !== "string") {
      errors.push("tautulli.userId must be a string");
    }
  }

  if (config.tuning) {
    errors.push(...tuningIncomingTypeErrors(config.tuning));
    const clamps = tuningClamps();
    for (const [key, value] of Object.entries(normalizeTuningSection(config.tuning))) {
      if (value === null) continue;
      const [min, max] = clamps[key];
      if (value < min || value > max) errors.push(`tuning.${key} must be between ${min} and ${max}`);
    }
    const requestedPlexHistoricalWatchedSync = config.tuning.plexHistoricalWatchedSync;
    if (
      requestedPlexHistoricalWatchedSync !== null
      && requestedPlexHistoricalWatchedSync !== undefined
      && String(requestedPlexHistoricalWatchedSync).trim() !== ""
      && normalizePlexHistoricalWatchedSync(requestedPlexHistoricalWatchedSync) === null
    ) {
      errors.push("tuning.plexHistoricalWatchedSync must be a boolean");
    }
    const requestedWatchImportMode = config.tuning.watchImportMode;
    if (requestedWatchImportMode !== null && requestedWatchImportMode !== undefined && String(requestedWatchImportMode).trim() !== "") {
      const normalizedMode = String(requestedWatchImportMode).trim().toLowerCase();
      if (!WATCH_IMPORT_MODES.includes(normalizedMode)) {
        errors.push(`tuning.watchImportMode must be one of ${WATCH_IMPORT_MODES.join(", ")}`);
      }
    }
    const requestedAuditRetention = config.tuning.auditRetentionDays;
    if (requestedAuditRetention !== null && requestedAuditRetention !== undefined && String(requestedAuditRetention).trim() !== "") {
      const num = Number(requestedAuditRetention);
      const [minDays, maxDays] = AUDIT_RETENTION_DAYS_RANGE;
      if (!Number.isFinite(num) || num < minDays || num > maxDays) {
        errors.push(`tuning.auditRetentionDays must be between ${minDays} and ${maxDays}`);
      }
    }
  }

  for (const section of ["plex", "emby", "jellyfin"]) {
    errors.push(...validateSyncRolesSection(config[section]?.sync || {}, `${section}.sync`));
  }
  if (config.connections && typeof config.connections === "object" && !Array.isArray(config.connections)) {
    for (const [connId, entry] of Object.entries(config.connections)) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.sync) errors.push(...validateSyncRolesSection(entry.sync, `connections.${connId}.sync`));
      if (entry.pacing?.profile != null && !PACING_PROFILES.includes(String(entry.pacing.profile))) {
        errors.push(`connections.${connId}.pacing.profile must be gentle, standard, or fast`);
      }
      if (entry.ratingSync != null && !RATING_SYNC_DIRECTIONS.includes(String(entry.ratingSync))) {
        errors.push(`connections.${connId}.ratingSync must be off, send, receive, or bidirectional`);
      }
    }
  }
  if (config.authority?.conflictPolicy === "server" && !["plex", "emby", "jellyfin"].includes(config.authority.server) && !String(config.authority.connectionId || "").trim()) {
    errors.push("authority.server is required when conflictPolicy is server");
  }
  if (config.pacing && !["gentle", "standard", "fast"].includes(config.pacing.profile)) {
    errors.push("pacing.profile must be gentle, standard, or fast");
  }
  if (config.upNextSync && config.upNextSync.enabled !== undefined && typeof config.upNextSync.enabled !== "boolean") {
    errors.push("upNextSync.enabled must be boolean");
  }
  if (config.upNextSync?.sort !== undefined && !UP_NEXT_SORT_MODES.includes(String(config.upNextSync.sort).trim())) {
    errors.push(`upNextSync.sort must be one of ${UP_NEXT_SORT_MODES.join(", ")}`);
  }
  if (config.upNextSync?.partWatchedFirst !== undefined && typeof config.upNextSync.partWatchedFirst !== "boolean") {
    errors.push("upNextSync.partWatchedFirst must be boolean");
  }
  if (config.nowPlaying) {
    for (const key of ["allowPartWatched", "allowUpNext"]) {
      if (config.nowPlaying[key] !== undefined && typeof config.nowPlaying[key] !== "boolean") errors.push(`nowPlaying.${key} must be boolean`);
    }
    const count = config.nowPlaying.itemCount;
    if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= NOW_PLAYING_ITEM_COUNT_MAX)) {
      errors.push(`nowPlaying.itemCount must be a whole number from 1 to ${NOW_PLAYING_ITEM_COUNT_MAX}`);
    }
  }

  if (config.ratingSync) {
    const interval = Number(config.ratingSync.intervalMinutes);
    if (!Number.isInteger(interval) || interval < 5 || interval > 1440) {
      errors.push("ratingSync.intervalMinutes must be a whole number between 5 and 1440");
    }
    if (!["baseline", "import"].includes(config.ratingSync.initialSyncMode)) {
      errors.push("ratingSync.initialSyncMode must be baseline or import");
    }
    if (!["local_wins", "remote_wins"].includes(config.ratingSync.conflictPolicy)) {
      errors.push("ratingSync.conflictPolicy must be local_wins or remote_wins");
    }
    for (const provider of RATING_SYNC_PROVIDERS) {
      if (!RATING_SYNC_DIRECTIONS.includes(config.ratingSync.providers?.[provider])) {
        errors.push(`ratingSync.providers.${provider} must be off, send, receive, or bidirectional`);
      }
    }
  }

  if (config.watchlistSync) {
    const interval = Number(config.watchlistSync.intervalMinutes);
    if (!Number.isInteger(interval) || interval < 5 || interval > 1440) {
      errors.push("watchlistSync.intervalMinutes must be a whole number between 5 and 1440");
    }
    for (const provider of WATCHLIST_SYNC_PROVIDERS) {
      const setting = config.watchlistSync.providers?.[provider] || {};
      if (!WATCHLIST_SYNC_REPRESENTATIONS[provider].includes(setting.representation)) {
        errors.push(`watchlistSync.providers.${provider}.representation is invalid`);
      }
      if (typeof setting.enabled !== "boolean") errors.push(`watchlistSync.providers.${provider}.enabled must be boolean`);
      if (provider === "plex" && typeof setting.writeEnabled !== "boolean") {
        errors.push("watchlistSync.providers.plex.writeEnabled must be boolean");
      }
    }
  }

  return errors;
}
export {
  RATING_SYNC_PROVIDERS, RATING_SYNC_DIRECTIONS, DEFAULT_RATING_SYNC, WATCHLIST_SYNC_PROVIDERS,
  WATCHLIST_SYNC_REPRESENTATIONS, DEFAULT_WATCHLIST_SYNC, UP_NEXT_SORT_MODES,
  DEFAULT_UP_NEXT_SYNC, DEFAULT_NOW_PLAYING, NOW_PLAYING_ITEM_COUNT_MAX, normalizeSyncScope,
  normalizePacing, normalizeRatingSyncSection, normalizeWatchlistSyncSection,
  normalizeUpNextSyncSection, normalizeNowPlayingSection,
} from "./syncPreferences.js";
export {
  BACKGROUND_SYNC_PROGRESS_STALE_MS, BACKGROUND_SYNC_PROGRESS_MAX_OWNER_MS,
  RESTORE_KIND_FULL_SYNC, RESTORE_KIND_BACKUP, SYNC_OPERATION_FORCE, SYNC_OPERATION_REBUILD,
  SYNC_OPERATION_SCHEDULED, isAuthoritativeRestoreKind, activeSyncOperation,
  activeAuthoritativeRestore, isAuthoritativeRestoreActive, syncOperationIsFresh,
  claimSyncOperation, touchSyncOperation, releaseSyncOperation, clearSyncOperation,
  setRuntimeState, recordSyncAttentionSkip, loadRuntimeState,
  startBackgroundSyncProgressOwner, updateBackgroundSyncProgressOwner,
  releaseBackgroundSyncProgressOwner, loadBackgroundSyncProgress, clearRestoreSyncState,
  appendRuntimeLog,
} from "./syncRuntime.js";
export {
  getCurrentActivityWork, appendSyncHistory, pruneSyncHistory, updateSyncHistoryStatus,
  getSyncHistoryPage, getSyncActivityGroupsPage, getSyncActivityGroupEvents,
  getSyncHistoryById, getLatestSyncActivityByItemKey, getSyncHistoryCount, getSyncHistory,
} from "./syncHistoryRepository.js";
