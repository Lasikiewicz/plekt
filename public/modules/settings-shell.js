// Settings navigation shell: hierarchical section groups and route parsing with
// legacy redirects, the Sonarr-style landing page, the settings sidebar, and the
// panel show/hide engine. Pure route logic lives at the top so it stays
// testable under Node without a DOM.

import { currentSettingsAnchor, NESTED_ANCHOR_SECTIONS } from "./settings-anchors.js?v=2.7.1.2.3";
import { advancedSectionHidden, applyAdvancedVisibility, initAdvancedSettings, revealAdvancedForRoute } from "./settings-advanced.js?v=2.7.1.2.3";
import { USER_ROLE_ONLY_SECTIONS, settingsViewer, userRoleSectionAllowed } from "./user-role-settings.js?v=2.7.1.2.3";

// Flat section definitions (each maps to a route + panel/subPanel combo)
const SECTIONS = {
  // Parent groups show all their child sections on one page
  general: {
    label: "General",
    description: "Account configuration, system integrity diagnostics, privacy, and image cache",
    panel: "general",
    subPanels: ["general-login", "tools-diagnostics", "install-check", "cache"],
  },
  "media-servers": {
    label: "Media servers",
    description: "Add one Plex account and as many Emby, Jellyfin or Silo servers as you use",
    panel: "apps",
    subPanels: ["media-servers-unified"],
  },
  sync: {
    label: "Sync",
    description: "Sync tools, what syncs, sync rules, and history",
    panel: "sync",
    subPanels: ["sync-tools", "what-syncs", "sync-tuning", "sync-history"],
  },
  backup: {
    label: "Backup",
    description: "Backup schedules and remote destinations",
    panel: "backups",
    backupTab: "settings",
  },
  tools: {
    label: "Tools",
    description: "Check your library for problems, rebuild it, or wipe data",
    panel: "tools",
    subPanels: ["tools-repairs", "tools-sync", "tools-wipe-data"],
  },
  advanced: {
    label: "Advanced",
    description: "Advanced settings",
    panel: "general",
    subPanels: ["tools-diagnostics", "cache"],
    isDisplayOnly: true,
  },
  // Account section on the General page
  account: {
    label: "Account",
    description: "Administrator username, password, and sessions",
    panel: "general",
    subPanels: ["general-login"],
    isDisplayOnly: true, // Not a navigable route
  },
  "sync-tools": {
    label: "Sync Tools",
    description: "Send watched titles to servers, get them from servers, and Full Sync",
    panel: "sync",
    subPanels: ["sync-tools"],
    subSections: [
      { id: "sync-tools-add-missing", label: "Send watched to servers", description: "Mark what you have watched in Plekt as watched on servers that are missing it" },
      { id: "sync-tools-repair", label: "Get watched from servers", description: "Add recent plays on your servers that Plekt missed" },
      { id: "sync-tools-full-sync", label: "Full Sync", description: "Resumable wizard: scan servers, pull watched items into Plekt, review conflicts, push Plekt's state out and add what Trakt and Simkl are missing" },
      { id: "advancedHistoryTransfer", label: "Advanced merge or overwrite", description: "Combine histories or replace watched states in Plekt or on one server" },    ],
    isDisplayOnly: true,
  },
  "what-syncs": {
    label: "What syncs",
    description: "Personal ratings, the Plex watchlist, and Up Next",
    panel: "sync",
    subPanels: ["what-syncs"],
    subSections: [
      { id: "ratingSyncDetails", label: "Personal Rating Sync", description: "Two-way sync for personal movie, show, and episode ratings" },
      { id: "watchlistSyncDetails", label: "Plex Watchlist Sync", description: "Keep the Plekt and Plex watchlists the same" },
      { id: "up-next-settings", label: "Up Next", description: "Choose the queue order and whether media apps follow it" },
    ],
    isDisplayOnly: true,
  },
  // Shown as "Sync rules"; the route and anchor keep their published name.
  "sync-tuning": {
    label: "Sync rules",
    description: "Control watched flags, sync thresholds, and timeouts",
    panel: "sync",
    subPanels: ["sync-tuning"],
    subSections: [
      { id: "sync-field-watch_import_mode", label: "Watched Flag Policy", description: "Choose now, release day, episode timing, or manual review for app-marked watches" },
      { id: "sync-field-watchedThresholdPercent", label: "Watched Threshold (%)", description: "Playback progress percentage at which a play counts as watched" },
      { id: "sync-field-minResumePositionSec", label: "Minimum Resume Position (sec)", description: "Minimum playback position before a stopped play is saved as a resume point" },
      { id: "sync-field-activeSessionTtlMin", label: "Active Session TTL (min)", description: "How long a now playing session is kept without an update before it's considered stale" },
      { id: "sync-field-outboundTimeoutSec", label: "Outbound Request Timeout (sec)", description: "How long Plekt waits for a response from Plex, Emby, or Jellyfin before giving up" },
      { id: "sync-field-auditRetentionDays", label: "Watch Audit Retention (days)", description: "How many days of diagnostic watch-audit events to keep" },
    ],
    isDisplayOnly: true, // Not a navigable route
  },
  seerr: {
    label: "Seerr",
    description: "Optional movie and TV request integration",
    panel: "tools",
    subPanels: ["seerr"],
    isDisplayOnly: true,
  },
  // The live Tautulli connection. Not "tautulli", because the legacy
  // "tautulli" tab and #tautulli anchor still open the one-time import.
  "tautulli-live": {
    label: "Tautulli live",
    description: "Live Plex play history for the people you add and Plex watch reviews",
    panel: "tools",
    subPanels: ["tautulli-live"],
    isDisplayOnly: true,
  },
  metadata: {
    label: "Metadata",
    description: "TMDB, TVDB, Fanart.tv, OMDb, YouTube providers, and TMDB/TVDB refresh",
    panel: "api-keys",
    subPanels: ["metadata-providers", "refresh-metadata"],
  },
  "refresh-metadata": {
    label: "Refresh Metadata",
    description: "Pre-cache metadata from TMDB and TVDB",
    panel: "api-keys",
    subPanels: ["refresh-metadata"],
    subSections: [
      { id: "refresh-tmdb-metadata", label: "TMDB", description: "Pre-cache trailers, posters, cast, and summaries locally" },
      { id: "refresh-tvdb-metadata", label: "TVDB", description: "Fetch season episode schedules, series details, and artwork from TVDB" },
    ],
    isDisplayOnly: true,
  },
  "metadata-providers": {
    label: "Metadata Providers",
    description: "TMDB, TVDB, Fanart.tv, OMDb, and YouTube providers",
    panel: "api-keys",
    subPanels: ["metadata-providers"],
    isDisplayOnly: true,
  },
  "refresh-tmdb-metadata": {
    label: "TMDB",
    description: "Pre-cache trailers, posters, cast, and summaries locally",
    panel: "api-keys",
    subPanels: ["refresh-metadata"],
    isDisplayOnly: true,
  },
  "refresh-tvdb-metadata": {
    label: "TVDB",
    description: "Fetch season episode schedules, series details, and artwork from TVDB",
    panel: "api-keys",
    subPanels: ["refresh-metadata"],
    isDisplayOnly: true,
  },
  "sync-history": {
    label: "Sync history",
    description: "View the history of sync operations",
    panel: "sync",
    subPanels: ["sync-history"],
    isDisplayOnly: true,
  },
  restore: {
    label: "Restore",
    description: "Recover watch history or a full encrypted backup",
    panel: "backups",
    backupTab: "restore",
  },
  "backup-local": {
    label: "Local",
    description: "Local backup schedules and files",
    panel: "backups",
    backupTab: "settings",
    subSections: [
      { id: "local-watch-history-backups", label: "Watch History", description: "Local watch-history backup schedule and files" },
      { id: "local-plembfin-backups", label: "Plekt", description: "Local encrypted full Plekt backup schedule and files" },
    ],
    isDisplayOnly: true,
  },
  "backup-remote": {
    label: "Remote",
    description: "Remote backup destinations and mirroring",
    panel: "backups",
    backupTab: "settings",
    subSections: [
      { id: "remote-watch-history-backups", label: "Watch History", description: "Watch-history backups mirrored to a remote destination" },
      { id: "remote-plembfin-backups", label: "Plekt", description: "Encrypted full Plekt backups mirrored to a remote destination" },
    ],
    isDisplayOnly: true,
  },
  "restore-local": {
    label: "Local",
    description: "Restore from files on this server or your computer",
    panel: "backups",
    backupTab: "restore",
    subSections: [
      { id: "local-watch-history-restore", label: "Watch History", description: "Restore watch history from a local file" },
      { id: "local-plembfin-restore", label: "Plekt", description: "Restore a full Plekt backup from a local file" },
    ],
    isDisplayOnly: true,
  },
  "restore-remote": {
    label: "Remote",
    description: "Restore from configured remote storage",
    panel: "backups",
    backupTab: "restore",
    subSections: [
      { id: "remote-watch-history-restore", label: "Watch History", description: "Restore watch history from a remote destination" },
      { id: "remote-plembfin-restore", label: "Plekt", description: "Restore a full Plekt backup from a remote destination" },
    ],
    isDisplayOnly: true,
  },
  connections: {
    label: "Connections",
    description: "Connect Trakt, Simkl, Plekt Companion, Seerr or Tautulli, or import watch history",
    panel: "tools",
    subPanels: ["tools-migration", "companion", "tools-one-time-imports", "seerr", "tautulli-live"],
  },
  trakt: {
    label: "External trackers",
    description: "Connect Trakt or Simkl, or import Trakt exports",
    panel: "tools",
    subPanels: ["tools-migration"],
    isDisplayOnly: true,
  },
  companion: {
    label: "Plekt Companion",
    description: "Connect the browser extension that sends Netflix and Prime Video watches",
    panel: "tools",
    subPanels: ["companion"],
    isDisplayOnly: true,
  },
  "one-time-imports": {
    label: "One-time imports",
    description: "Import past watch history from Tautulli or Netflix once",
    panel: "tools",
    subPanels: ["tools-one-time-imports"],
    isDisplayOnly: true,
  },
  // Signed-in users only: the same panel, showing just the Netflix importer.
  "netflix-import": {
    label: "Netflix import",
    description: "Import your Netflix viewing history from its CSV",
    panel: "tools",
    subPanels: ["tools-one-time-imports"],
    isDisplayOnly: true,
  },
  "system-integrity": {
    label: "System integrity check",
    description: "Connection diagnostics and system integrity checks",
    panel: "general",
    subPanels: ["tools-diagnostics"],
    subSections: [
      { id: "sync-health-box", label: "Refresh Sync Health", description: "Loads a fast snapshot of database row counts, disk storage usage, and outbound media server request pressure." },
      { id: "system-diagnostic-box", label: "Run System Diagnostic", description: "Runs nine live diagnostic checks in sequence and provides actionable fix recommendations for any warnings or errors." },
    ],
    isDisplayOnly: true,
  },
  users: {
    label: "Users",
    description: "Add users, each with their own Plekt instance on this server",
    panel: "users",
    isDisplayOnly: true,
  },
  logs: {
    label: "Logs",
    description: "Live server and browser diagnostic output",
    panel: "logs",
    isDisplayOnly: true,
  },
  changelog: {
    label: "Changelog",
    description: "Version history and release notes",
    panel: "changelog",
  },
  privacy: {
    label: "Privacy",
    description: "Optional anonymous daily check that counts Plekt installs",
    panel: "general",
    subPanels: ["install-check"],
    isDisplayOnly: true,
  },
  storage: {
    label: "Storage & cache",
    description: "Artwork and metadata cache usage",
    panel: "general",
    subPanels: ["cache"],
    isDisplayOnly: true,
  },
  "database-repairs": {
    label: "Check my library",
    description: "Find and fix duplicate, damaged or misplaced watches",
    panel: "tools",
    subPanels: ["tools-repairs"],
    isDisplayOnly: true,
  },
  "library-rebuilds": {
    label: "Library rebuilds and backfills",
    description: "Reprocess local metadata or push the complete archive to connected services",
    panel: "tools",
    subPanels: ["tools-sync"],
    subSections: [
      { id: "rematch-tv-shows", label: "Rematch All TV Shows", description: "Resolve show titles against TVDB and update episode IDs" },
      { id: "fix-missing-posters", label: "Fix missing posters", description: "Find posters for recent history and imported Trakt watches" },
    ],
    isDisplayOnly: true,
  },
  "wipe-data": {
    label: "Wipe data",
    description: "Permanently delete tracked watch history, sync history, or reset Plekt entirely",
    panel: "tools",
    subPanels: ["tools-wipe-data"],
    subSections: [
      { id: "wipe-tracked-data", label: "Wipe data", description: "Delete watch history, the watchlist, or sync history and logs" },
      { id: "wipe-fresh-start", label: "Wipe All / Fresh Start", description: "Full factory reset - also clears settings, connections, cached artwork, and the admin login" },
    ],
    isDisplayOnly: true,
  },
};

// Hierarchical grouping: parent menu item with child sections
// ALL children are display-only (navigate to parent, not separate pages)
const SECTION_GROUPS = [
  {
    id: "general",
    label: "General",
    sections: ["account", "system-integrity", "privacy", "storage"],
    displayOnly: ["account", "system-integrity", "privacy", "storage"],
  },
  {
    id: "media-servers",
    label: "Media servers",
    // Plugin status, webhook URL, secret, and setup guide live in each server card.
    sections: [],
    displayOnly: [],
  },
  {
    id: "connections",
    label: "Connections",
    sections: ["trakt", "companion", "one-time-imports", "netflix-import", "seerr", "tautulli-live"],
    displayOnly: ["trakt", "companion", "one-time-imports", "netflix-import", "seerr", "tautulli-live"],
  },
  {
    id: "metadata",
    label: "Metadata",
    sections: ["metadata-providers", "refresh-metadata"],
    displayOnly: ["metadata-providers", "refresh-metadata"],
  },
  {
    id: "sync",
    label: "Sync",
    sections: ["sync-tools", "what-syncs", "sync-tuning", "sync-history"],
    displayOnly: ["sync-tools", "what-syncs", "sync-tuning", "sync-history"],
  },
  {
    id: "backup",
    label: "Backup",
    sections: ["backup-local", "backup-remote"],
    displayOnly: ["backup-local", "backup-remote"],
  },
  {
    id: "restore",
    label: "Restore",
    sections: ["restore-local", "restore-remote"],
    displayOnly: ["restore-local", "restore-remote"],
  },
  {
    id: "tools",
    label: "Tools",
    sections: ["database-repairs", "library-rebuilds", "wipe-data"],
    displayOnly: ["database-repairs", "library-rebuilds", "wipe-data"],
  },
  {
    id: "users",
    label: "Users",
    sections: [],
    displayOnly: [],
  },
  {
    id: "logs",
    label: "Logs",
    sections: [],
    displayOnly: [],
  },
  {
    id: "changelog",
    label: "Changelog",
    sections: [],
    displayOnly: [],
  },
];

// Non-admin accounts manage their own connections and profile, and see a
// status-only view of their own backups (admin controls hidden by CSS).
// Installation settings and maintenance stay with the install admin only.
const USER_SETTINGS_SECTIONS = new Set([
  "account", "media-servers",
  "trakt", "companion", "one-time-imports", "seerr", "sync-history", "changelog",
  "backup-local", "backup-remote", "restore-local", "restore-remote",
]);

// One section filter for every viewer (user-role-settings.js): the install
// admin sees everything, an admin's Open view of a user keeps the list above,
// and a signed-in user gets the minimal list.
function sectionAllowed(sectionId) {
  const classList = typeof document !== "undefined" ? document.documentElement?.classList : null;
  const viewer = settingsViewer(classList);
  if (viewer === "user") return userRoleSectionAllowed(sectionId);
  if (USER_ROLE_ONLY_SECTIONS.includes(sectionId)) return false;
  return viewer === "admin" || USER_SETTINGS_SECTIONS.has(sectionId);
}

function canOpenSettingsSection(sectionId) {
  // Administrators can still open a user-only section's route directly.
  if (settingsViewer(typeof document !== "undefined" ? document.documentElement?.classList : null) === "admin") return true;
  if (sectionAllowed(sectionId)) return true;
  const group = SECTION_GROUPS.find((entry) => entry.id === sectionId);
  return Boolean(group?.sections.some(sectionAllowed));
}

function visibleSettingsSections(group) {
  return group.sections.filter(sectionAllowed);
}

// One-line summaries for the group boxes on the settings landing page.
const GROUP_DESCRIPTIONS = {
  general: "Account, diagnostics, and cache settings.",
  "media-servers": "Connect Plex, Emby, Jellyfin and Silo and configure webhooks.",
  connections: "Connect Trakt, Simkl, Plekt Companion, Seerr or Tautulli, or import watch history.",
  metadata: "Configure TMDB, TVDB, Fanart.tv, and OMDb, and refresh cached metadata.",
  sync: "Run sync tools, choose what syncs, set sync rules, and see history.",
  backup: "Schedule local and remote backups of watch history and full Plekt data.",
  restore: "Restore watch history or a full backup from local files or a remote destination.",
  tools: "Reopen guided setup, repair the database, rebuild the library, and wipe data.",
  users: "Add users and see who has an instance on this server.",
  logs: "Live server and browser diagnostic output.",
  changelog: "Version history and release notes.",
};

const LEGACY_PATHS = {
  "/settings/media-servers-group": "/settings/media-servers",
  "/settings/sync-group": "/settings/sync",
  "/settings/force-sync": "/settings/sync-tools",
  "/settings/sync-issues": "/sync-activity",
  "/settings/sync-match-report": "/sync-activity",
  "/settings/backup-restore-group": "/settings/backup",
  "/settings/backup-restore": "/settings/backup",
  "/settings/backup-settings": "/settings/backup",
  "/settings/tools-group": "/settings/tools",
  "/settings/advanced-group": "/settings/general",
  "/settings/advanced": "/settings/general",
  "/sync": "/settings/sync",
  "/logs": "/settings/logs",
  "/settings/apps": "/settings/media-servers",
  "/settings/api-keys": "/settings/metadata",
  "/settings/cache": "/settings/storage",
  "/settings/about": "/about",
  "/settings/account/login": "/settings/account",
  "/settings/plex": "/settings/media-servers",
  "/settings/emby": "/settings/media-servers",
  "/settings/jellyfin": "/settings/media-servers",
  "/settings/connections/plex": "/settings/media-servers",
  "/settings/connections/emby": "/settings/media-servers",
  "/settings/connections/jellyfin": "/settings/media-servers",
  "/settings/tautulli": "/settings/connections",
  "/settings/connections/seerr": "/settings/seerr",
  "/settings/metadata/tmdb": "/settings/metadata",
  "/settings/metadata/youtube": "/settings/metadata",
  "/settings/metadata/fanart": "/settings/metadata",
  "/settings/metadata/tvdb": "/settings/metadata",
  "/settings/metadata/omdb": "/settings/metadata",
  "/settings/data": "/settings/backup",
  "/settings/data/backups": "/settings/backup",
  "/settings/data/restore": "/settings/restore",
  "/settings/data/import": "/settings/trakt",
  "/settings/import": "/settings/trakt",
  "/settings/health": "/settings/system-integrity",
  "/settings/system": "/settings/system-integrity",
  "/settings/system/health": "/settings/system-integrity",
  "/settings/backups": "/settings/backup",
  "/settings/system/sync": "/sync-activity",
  "/settings/system/logs": "/settings/logs",
  "/settings/system/storage": "/settings/storage",
  "/settings/system/about": "/about",
  "/settings/system/advanced": "/settings/database-repairs",
  "/settings/sync/issues": "/sync-activity",
  "/settings/sync/history": "/settings/sync-history",
  "/settings/sync/tuning": "/settings/sync-tuning",
};

// The old Webhooks page (setup guides and webhook secret) now lives in each
// Emby/Jellyfin card on Media Servers. Its URLs and anchors land there, keeping
// the anchor so the page opens the first card's Plugin & webhook section.
const MEDIA_SERVERS_PATH = "/settings/media-servers";
const LEGACY_WEBHOOK_PATHS = {
  "/settings/webhooks": "setup-guides",
  "/settings/connections/webhooks": "setup-guides",
  "/settings/setup-guides": "setup-guides",
  "/settings/webhook-guides": "setup-guides",
  "/settings/webhook-secret": "webhook-secret",
};
const WEBHOOK_SETTINGS_ANCHORS = new Map([
  ["webhooks", "setup-guides"],
  ["webhook-guides", "setup-guides"],
  ["setup-guides", "setup-guides"],
  ["webhook-secret", "webhook-secret"],
  ["webhook-secret-row", "webhook-secret"],
  ["webhook-listener-endpoint", "webhook-secret"],
]);

const LEGACY_TABS = {
  "force-sync": "/settings/sync-tools",
  apps: "/settings/media-servers",
  plex: "/settings/media-servers",
  emby: "/settings/media-servers",
  jellyfin: "/settings/media-servers",
  "api-keys": "/settings/metadata",
  backups: "/settings/backup",
  tools: "/settings/database-repairs",
  sync: "/settings/sync",
  users: "/settings/users",
  logs: "/settings/logs",
  cache: "/settings/storage",
  about: "/about",
  changelog: "/settings/changelog",
  tautulli: "/settings/connections#one-time-imports",
};

export const SETTINGS_SECTIONS = Object.freeze(SECTIONS);

function cleanPath(value = "") {
  const path = String(value || "/settings").split(/[?#]/, 1)[0] || "/settings";
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function settingsPathForLegacy(value = "") {
  const key = String(value || "").trim();
  const webhookAnchor = LEGACY_WEBHOOK_PATHS[cleanPath(key.startsWith("/") ? key : `/settings/${key}`)];
  if (webhookAnchor) return `${MEDIA_SERVERS_PATH}#${WEBHOOK_SETTINGS_ANCHORS.get(key.split("#")[1]) || webhookAnchor}`;
  if (key.startsWith("/")) return LEGACY_PATHS[cleanPath(key)] || cleanPath(key);
  return LEGACY_TABS[key] || (SECTIONS[key] ? `/settings/${key}` : "/settings");
}

function sectionRoute(section, requestedPath) {
  const definition = SECTIONS[section];
  const groupObj = SECTION_GROUPS.find((g) => g.id === section || g.sections.includes(section));
  const group = groupObj?.id || section;

  let subPanels = definition.subPanels;
  if (groupObj && groupObj.displayOnly && section === group) {
    const baseSubPanels = section === "media-servers" ? subPanels : [];
    const allGroupSubPanels = visibleSettingsSections(groupObj).flatMap((s) => SECTIONS[s]?.subPanels || []);
    if (allGroupSubPanels.length) subPanels = [...new Set([...baseSubPanels, ...allGroupSubPanels])];
  }

  const views = definition.views || [{ panel: definition.panel, subPanels, backupTab: definition.backupTab }];
  const primary = views[0] || {};
  return {
    kind: "task",
    group,
    groupLabel: section !== group ? groupObj?.label : undefined,
    section,
    task: "",
    path: `/settings/${section}`,
    requestedPath,
    title: definition.label,
    panel: primary.panel,
    subPanels: primary.subPanels,
    backupTab: primary.backupTab,
    views,
  };
}

export function parseSettingsRoute(value = "/settings", { mustChangePassword = false } = {}) {
  const requestedPath = cleanPath(value);
  if (mustChangePassword) return sectionRoute("account", requestedPath);

  const rawHash = String(value || "").split("#")[1]?.split(/[?&]/, 1)[0] || "";
  const webhookHash = WEBHOOK_SETTINGS_ANCHORS.get(rawHash);
  const legacyWebhookAnchor = LEGACY_WEBHOOK_PATHS[requestedPath];
  const isLegacyWebhookUrl = legacyWebhookAnchor || (webhookHash && ["/settings", "/settings/connections"].includes(requestedPath));
  const canonicalPath = isLegacyWebhookUrl ? MEDIA_SERVERS_PATH : LEGACY_PATHS[requestedPath] || requestedPath;
  if (canonicalPath === "/settings") {
    if (["plex", "emby", "jellyfin"].includes(rawHash) && canOpenSettingsSection("media-servers")) {
      return sectionRoute("media-servers", requestedPath);
    }
    return { kind: "overview", group: "overview", task: "", path: "/settings", requestedPath, title: "Settings overview" };
  }

  const parts = canonicalPath.split("/").filter(Boolean);
  if (parts[0] !== "settings" || !SECTIONS[parts[1]]) {
    return { kind: "overview", group: "overview", task: "", path: "/settings", requestedPath, title: "Settings overview" };
  }
  if (!canOpenSettingsSection(parts[1])) {
    return { kind: "overview", group: "overview", task: "", path: "/settings", requestedPath, title: "Settings overview" };
  }
  const route = sectionRoute(parts[1], requestedPath);
  const webhookAnchor = route.group === "media-servers" ? webhookHash || legacyWebhookAnchor : "";
  if (webhookAnchor) {
    route.anchor = webhookAnchor;
    return route;
  }
  const hash = (rawHash === "tautulli"
    ? "one-time-imports"
    : ["plex", "emby", "jellyfin"].includes(rawHash) && route.group === "media-servers"
      ? ""
      : rawHash);
  if (hash) {
    const matchedGroup = SECTION_GROUPS.find((group) => group.id === route.group);
    if (SECTIONS[hash] && canOpenSettingsSection(hash)) {
      // The hash names a real section directly (e.g. a sidebar child link
      // like /settings/media-servers#emby). The page should keep showing
      // every sibling in the group (all three servers, all three tools rows,
      // etc.) with this one scrolled to and highlighted - not narrow down to
      // just the clicked section - so merge the target's view in rather than
      // replacing the route outright. A merge is only needed when the target
      // lives in a panel the primary route doesn't already aggregate (e.g.
      // Seerr's "apps" panel vs. Trakt/import's "tools" panel); same-panel
      // siblings (Plex/Emby/Jellyfin) are already covered by the primary
      // "media-servers" route's aggregated views.
      if (matchedGroup?.sections.includes(hash)) {
        const targetRoute = sectionRoute(hash, requestedPath);
        const alreadyCovered = (route.views || []).some((view) => view.panel === targetRoute.panel);
        if (!alreadyCovered) route.views = [...(route.views || []), ...targetRoute.views];
        route.section = hash;
        route.title = SECTIONS[hash].label || route.title;
        route.groupLabel = hash !== route.group ? matchedGroup.label : undefined;
      }
    } else {
      // The hash names a subsection anchor within the primary section (used
      // to scroll to a specific field/tool, not to switch pages) - keep the
      // primary route's panel/views, just reflect the subsection in the title.
      const anchor = currentSettingsAnchor(hash);
      const sectionId = NESTED_ANCHOR_SECTIONS[anchor];
      for (const [secId, secDef] of Object.entries(SECTIONS)) {
        if ((secId === sectionId || secDef.subSections?.some((sub) => sub.id === anchor)) && matchedGroup?.sections.includes(secId)) {
          // The item may have moved to a sibling section since the link was
          // made, so show that section as well as the one in the link.
          if (sectionAllowed(secId)) {
            route.subPanels = [...new Set([...(route.subPanels || []), ...(secDef.subPanels || [])])];
            route.views = route.views.map((view, index) => (index ? view : { ...view, subPanels: route.subPanels }));
          }
          route.section = secId;
          route.title = secDef.label || route.title;
          route.groupLabel = secId !== route.group ? matchedGroup.label : undefined;
          break;
        }
      }
    }
  }
  return route;
}

function renderSettingsSidebar() {
  const menu = document.querySelector("#sidebarSettingsMenu");
  if (!menu) return;
  menu.querySelectorAll("[data-settings-group], [data-settings-group-parent], [data-settings-subsection]").forEach((el) => el.remove());
  const lockButton = menu.querySelector("#lockButton");
  const fragment = document.createDocumentFragment();

  for (const group of SECTION_GROUPS) {
    const sections = visibleSettingsSections(group);
    if (!sections.length && !canOpenSettingsSection(group.id)) continue;
    const parentPath = SECTIONS[group.id] ? `/settings/${group.id}` : `/settings/${sections[0] || group.id}`;
    const parentButton = document.createElement("button");
    parentButton.type = "button";
    parentButton.className = "settings-tab settings-group-parent";
    parentButton.dataset.settingsGroupParent = group.id;
    parentButton.dataset.settingsPath = parentPath;
    parentButton.textContent = group.label;
    fragment.append(parentButton);

    for (const sectionId of sections) {
      if (advancedSectionHidden(sectionId)) continue;
      const definition = SECTIONS[sectionId];
      const childButton = document.createElement("button");
      childButton.type = "button";
      childButton.className = "settings-tab settings-group-child hidden";
      childButton.dataset.settingsGroup = sectionId;
      childButton.dataset.settingsPath = `${parentPath}#${sectionId}`;
      childButton.dataset.settingsGroupParent = group.id;
      childButton.textContent = definition.label;
      fragment.append(childButton);

    }
  }
  menu.insertBefore(fragment, lockButton || null);
}

function renderSettingsSectionSelect() {
  const select = document.querySelector("#settingsSectionSelect");
  if (!select) return;
  select.replaceChildren();
  const overview = document.createElement("option");
  overview.value = "/settings";
  overview.textContent = "Overview";
  select.append(overview);

  for (const group of SECTION_GROUPS) {
    const sections = visibleSettingsSections(group);
    if (!sections.length && !canOpenSettingsSection(group.id)) continue;
    const groupOptgroup = document.createElement("optgroup");
    groupOptgroup.label = group.label;
    if (!sections.length || group.id === "media-servers") {
      const option = document.createElement("option");
      option.value = `/settings/${group.id}`;
      option.textContent = group.label;
      groupOptgroup.append(option);
    }
    for (const sectionId of sections) {
      const definition = SECTIONS[sectionId];
      const option = document.createElement("option");
      option.value = group.id === "media-servers" ? `${MEDIA_SERVERS_PATH}#${sectionId}` : `/settings/${sectionId}`;
      option.textContent = definition.label;
      groupOptgroup.append(option);
      for (const subSection of definition.subSections || []) {
        const subOption = document.createElement("option");
        subOption.value = `/settings/${sectionId}#${subSection.id}`;
        subOption.textContent = `- ${definition.label}: ${subSection.label}`;
        groupOptgroup.append(subOption);
      }
    }
    select.append(groupOptgroup);
  }
}

function renderSettingsOverview() {
  const list = document.querySelector("#settingsOverviewList");
  if (!list) return;
  list.replaceChildren();

  const isUser = settingsViewer(document.documentElement.classList) === "user";
  for (const group of SECTION_GROUPS) {
    const sections = visibleSettingsSections(group);
    if (!sections.length && !canOpenSettingsSection(group.id)) continue;
    const firstSectionId = sections[0];
    const targetSectionId = SECTIONS[group.id] ? group.id : firstSectionId;
    const parentPath = SECTIONS[group.id] ? `/settings/${group.id}` : `/settings/${firstSectionId}`;

    const box = document.createElement("button");
    box.type = "button";
    box.className = "settings-group-section";
    box.dataset.settingsPath = `${parentPath}#${targetSectionId}`;

    const groupHeading = document.createElement("h3");
    groupHeading.className = "settings-group-heading";
    groupHeading.textContent = group.label;

    const description = document.createElement("p");
    description.className = "settings-group-description";
    description.textContent = isUser && ["general", "connections"].includes(group.id)
      ? sections.map((id) => SECTIONS[id].label).join(", ")
      : GROUP_DESCRIPTIONS[group.id] || "";

    box.append(groupHeading, description);
    list.append(box);
  }
}

function prepareToolsDisclosures() {
  // Legacy disclosure wrapper disabled - panels now use standalone glass-panel settings-cards and sync-tool-details accordions.
  return;
}

let helpResizeObserver = null;
let helpToggleListenerBound = false;

function helpMatchTarget(main) {
  const card = main.querySelector(":scope > .settings-card, :scope > article, :scope > section, :scope > .sync-panel, :scope > .logs-panel, :scope > .backup-settings-panel");
  const target = card || main;
  // getBoundingClientRect() is scaled by the app chassis zoom (75% here), but
  // the matched height is written back as CSS pixels. Read the resolved CSS
  // height so the help card stays the same size as the main card on screen.
  const resolvedHeight = Number.parseFloat(getComputedStyle(target).height);
  return Number.isFinite(resolvedHeight) && resolvedHeight > 0
    ? resolvedHeight
    : target.offsetHeight;
}

function setHelpMatchHeight(article, heightPx, minHeightPx = heightPx) {
  if (minHeightPx > 0) article.style.setProperty("--help-match-height", `${minHeightPx}px`);
  else article.style.removeProperty("--help-match-height");
  article.style.minHeight = minHeightPx > 0 ? `${minHeightPx}px` : "";
  article.style.maxHeight = heightPx > 0 ? `${heightPx}px` : "";
  article.style.height = heightPx > 0 ? `${heightPx}px` : "";
}

export function settingsHelpLayout(fullHelpHeight, targetHeight, expanded = false) {
  const target = Math.max(0, Number(targetHeight) || 0);
  const full = Math.max(0, Number(fullHelpHeight) || 0);
  // Avoid showing a control for sub-line layout overflow (padding, borders,
  // or fractional text metrics) when the user has no meaningful extra copy to read.
  const canReadMore = full > target + 24;
  const isExpanded = expanded && canReadMore;
  return {
    minHeight: target,
    height: isExpanded ? 0 : target,
    collapsed: !isExpanded && canReadMore,
    showReadMore: canReadMore,
    expanded: isExpanded,
  };
}

export function prepareHelpReadMore() {
  if (!helpToggleListenerBound) {
    helpToggleListenerBound = true;
    document.addEventListener("toggle", (event) => {
      const details = event.target;
      if (!details?.matches?.("details") || !details.closest(".settings-row-main, .settings-row-help")) return;
      prepareHelpReadMore();
    }, true);
  }

  document.querySelectorAll(".settings-row-help > article, .settings-row-help > section").forEach((article) => {
    const row = article.closest(".settings-row");
    const main = row?.querySelector(".settings-row-main");
    if (!main || row.classList.contains("hidden")) return;

    const targetHeight = helpMatchTarget(main);
    if (!targetHeight || targetHeight < 20) return;

    let content = article.querySelector(":scope > .help-content");
    if (!content) {
      content = document.createElement("div");
      content.className = "help-content";
      const heading = article.querySelector(":scope > .section-heading");
      [...article.children].forEach((child) => {
        if (!child.matches(".help-read-more") && child !== heading) content.append(child);
      });
      if (heading) heading.after(content);
      else article.prepend(content);
    }

    let button = article.querySelector(":scope > .help-read-more");
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.className = "help-read-more button-primary sync-action-btn sync-tool-button";
      button.textContent = "Read more";
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("click", () => {
        const isExpanded = article.classList.contains("help-expanded");
        if (isExpanded) {
          article.classList.remove("help-expanded");
          article.classList.add("help-collapsed");
          const targetHeight = helpMatchTarget(main);
          setHelpMatchHeight(article, targetHeight, targetHeight);
          button.textContent = "Read more";
          button.setAttribute("aria-expanded", "false");
        } else {
          article.classList.add("help-expanded");
          article.classList.remove("help-collapsed");
          setHelpMatchHeight(article, 0, helpMatchTarget(main));
          button.textContent = "Read less";
          button.setAttribute("aria-expanded", "true");
        }
      });
      article.append(button);
    }

    // A box the reader has opened inside the help card grows the card; the
    // matched height must never clip it. A Read more expansion is remembered.
    if (article.querySelector("details[open]:not(.settings-static-details)")) {
      article.classList.remove("help-collapsed");
      button.classList.add("hidden");
      setHelpMatchHeight(article, 0, targetHeight);
      return;
    }

    const wasExpanded = article.classList.contains("help-expanded");
    // Compare the help card's natural height with the matched main card. The
    // content viewport can temporarily collapse to zero while its parent is
    // being resized, which falsely makes short help look clipped.
    article.classList.remove("help-collapsed", "help-expanded");
    setHelpMatchHeight(article, 0);
    button.classList.add("hidden");
    // Button styles can override the hidden utility, so remove it from the
    // natural-height measurement explicitly.
    button.style.setProperty("display", "none", "important");
    const layout = settingsHelpLayout(article.scrollHeight, targetHeight, wasExpanded);
    button.style.removeProperty("display");
    article.classList.remove("help-collapsed");
    setHelpMatchHeight(article, 0);

    if (layout.expanded && layout.showReadMore) {
      button.classList.remove("hidden");
      button.textContent = "Read less";
      button.setAttribute("aria-expanded", "true");
      article.classList.add("help-expanded");
      setHelpMatchHeight(article, 0, targetHeight);
      return;
    }

    if (layout.showReadMore) {
      button.classList.remove("hidden");
      button.setAttribute("aria-expanded", "false");
      article.classList.add("help-collapsed");
      article.classList.remove("help-expanded");
      setHelpMatchHeight(article, targetHeight, targetHeight);
      button.textContent = "Read more";
    } else {
      button.classList.add("hidden");
      button.setAttribute("aria-expanded", "false");
      article.classList.remove("help-collapsed", "help-expanded");
      setHelpMatchHeight(article, targetHeight, targetHeight);
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    if (!helpResizeObserver) {
      helpResizeObserver = new ResizeObserver(() => {
        prepareHelpReadMore();
      });
    }
    // Help copy that arrives or rewraps after matching is measured again too.
    document.querySelectorAll(".settings-row-main, .settings-row-help .help-content > *").forEach((element) => {
      helpResizeObserver.observe(element);
    });
  }
}

export function prepareSettingsShell() {
  renderSettingsSidebar();
  renderSettingsSectionSelect();
  renderSettingsOverview();
  prepareToolsDisclosures();
}

let _appliedRoute = null;
export function applySettingsRoute(route, { keepAnchor = true } = {}) {
  _appliedRoute = route;
  if (keepAnchor) revealAdvancedForRoute([window.location.hash.slice(1), route.path?.split("/")[2]]);
  initAdvancedSettings({
    toggled: () => _appliedRoute && applySettingsRoute(_appliedRoute, { keepAnchor: false }),
    showItem: scrollToSettingsSection,
  });
  // Auth status is resolved after the initial shell render. Rebuild these
  // navigation surfaces on each route so a user's role is reflected as soon
  // as the authenticated route is applied.
  prepareSettingsShell();
  document.querySelector("#settingsOverview")?.classList.toggle("hidden", route.kind !== "overview");
  document.querySelectorAll("[data-settings-panel]").forEach((panel) => panel.classList.add("hidden"));
  document.querySelectorAll("[data-sub-panel]").forEach((panel) => panel.classList.add("hidden"));
  document.querySelectorAll("[data-settings-disclosure]").forEach((panel) => {
    panel.classList.add("hidden");
    panel.open = false;
  });

  if (route.kind === "task") {
    // A route may aggregate multiple views (a parent group's page shows every
    // child section's panel together), so reveal each one in turn.
    const views = route.views?.length ? route.views : [{ panel: route.panel, subPanels: route.subPanels, backupTab: route.backupTab }];
    const requestedBackupTabs = new Set();
    for (const view of views) {
      if (!view.panel) continue;
      const requestedSubPanels = view.subPanels || [];
      // Some panes share a panel name. Reveal only those containing a requested
      // subsection so empty panes do not add a gap above the first visible card.
      const panels = [...document.querySelectorAll(`[data-settings-panel="${view.panel}"]`)].filter((panel) =>
        !requestedSubPanels.length
        || requestedSubPanels.some((name) => panel.querySelector(`[data-sub-panel="${name}"]`)),
      );
      for (const panel of panels) panel.classList.remove("hidden");
      for (const name of requestedSubPanels) {
        document.querySelector(`[data-sub-panel="${name}"]`)?.classList.remove("hidden");
        const disclosure = document.querySelector(`[data-settings-disclosure="${name}"]`);
        if (disclosure) {
          disclosure.classList.remove("hidden");
          disclosure.open = true;
        }
      }
      if (view.panel === "backups" && view.backupTab) requestedBackupTabs.add(view.backupTab);
    }
    if (requestedBackupTabs.size) {
      document.querySelectorAll('[data-settings-panel="backups"]').forEach((panel) => {
        panel.classList.toggle("hidden", !requestedBackupTabs.has(panel.dataset.backupsPanel));
      });
    }
    // The onboarding wizard's "Restore from backup" flow borrows #restore-local
    // /#restore-remote (see onboarding.js) rather than duplicating their
    // upload/list/restore logic - reclaim them here whenever this Restore tab
    // is actually opened, so a user who left the wizard mid-flow (browser
    // back, a different tab) never finds this tab empty.
    if (requestedBackupTabs.has("restore")) {
      const home = document.getElementById("restoreSectionsHome");
      if (home) {
        const local = document.getElementById("restore-local");
        const remote = document.getElementById("restore-remote");
        if (local && local.parentElement !== home) home.appendChild(local);
        if (remote && remote.parentElement !== home) home.appendChild(remote);
      }
    }
    // Same borrow pattern for One-time imports and the Tautulli live
    // connection on the Connections setup step.
    for (const [subPanel, homeId, contentId] of [
      ["tools-one-time-imports", "oneTimeImportsHome", "oneTimeImportsContent"],
      ["tautulli-live", "tautulliLiveHome", "tautulliLiveContent"],
    ]) {
      if (!views.some((view) => (view.subPanels || []).includes(subPanel))) continue;
      const home = document.getElementById(homeId);
      const content = document.getElementById(contentId);
      if (home && content && content.parentElement !== home) home.appendChild(content);
    }
  }

  // Handle parent/child active and visibility states
  document.querySelectorAll("[data-settings-group-parent]").forEach((button) => {
    const active = route.group === button.dataset.settingsGroupParent;
    button.classList.toggle("active", active);
  });

  document.querySelectorAll("[data-settings-group]").forEach((button) => {
    const parentGroupId = button.dataset.settingsGroupParent;
    const isParentActive = route.kind === "task" && route.group === parentGroupId;
    button.classList.toggle("hidden", !isParentActive);

    const active = route.section === button.dataset.settingsGroup;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  document.querySelectorAll("[data-settings-subsection]").forEach((button) => {
    const parentSection = button.dataset.settingsParentSection;
    const parentGroup = SECTION_GROUPS.find((g) => g.sections.includes(parentSection));
    const isParentActive = route.kind === "task" && route.group === parentGroup?.id;
    button.classList.toggle("hidden", !isParentActive);

    const hash = window.location.hash.slice(1);
    const active = hash ? button.dataset.settingsSubsection === hash : false;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "location");
    else button.removeAttribute("aria-current");
  });

  const select = document.querySelector("#settingsSectionSelect");
  if (select) {
    // A parent page has no option of its own, so it shows the section in view or its first one.
    const group = SECTION_GROUPS.find((item) => `/settings/${item.id}` === route.path);
    const first = group && visibleSettingsSections(group)[0];
    const values = [route.anchor && `${route.path}#${route.anchor}`, route.section && `/settings/${route.section}`, route.path, first && `/settings/${first}`];
    select.value = values.find((value) => value && [...select.options].some((option) => option.value === value)) || "";
  }
  applyAdvancedVisibility({
    subPanels: route.kind === "task" ? (route.views || [route]).flatMap((view) => view.subPanels || []) : [],
  });
  prepareHelpReadMore();
  if (route.anchor && keepAnchor) requestAnimationFrame(() => scrollToSettingsSection(route.anchor));
  return route;
}

export function focusSettingsRoute(route) {
  // The settings section is inside the app's scrolling shell; it is not the
  // scroll container itself. Reset the shell so repeated clicks on the active
  // parent route cannot preserve a child-section offset.
  const container = document.querySelector(".page-shell");
  if (container) {
    if (typeof container.scrollTo === "function") {
      container.scrollTo({ top: 0, left: 0, behavior: "instant" });
    }
  }
  window.scrollTo(0, 0);
}

// Resolves a section id to the DOM element that represents it on an
// aggregated parent page, so the sidebar can scroll a specific child section
// into view instead of only landing at the top of the group's page.
// Legacy Webhooks anchors open the first Emby/Jellyfin card that has a Plugin &
// webhook section (mounting its editor). Null when there is none yet.
function webhookAnchorElement(anchor) {
  const details = document.querySelector("#mediaServersList .media-server-card[data-webhook-section] details[data-server-details]");
  if (!details) return null;
  if (!details.open) {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  }
  const section = details.querySelector("[data-server-plugin-section]");
  if (!section) return details;
  return anchor === "webhook-secret" ? section.querySelector(".server-webhook-secret") || section : section;
}

function settingsSectionElement(sectionId) {
  if (!sectionId) return null;
  if (WEBHOOK_ANCHOR_TARGETS.has(sectionId)) return webhookAnchorElement(sectionId);
  const exact = document.getElementById(SECTIONS[sectionId]?.scrollTargetId || sectionId);
  if (exact) return exact;

  const group = SECTION_GROUPS.find((g) => g.id === sectionId);
  const effectiveSection = group && group.id !== "media-servers" ? group.sections[0] : sectionId;

  const definition = SECTIONS[effectiveSection];
  if (!definition) return document.querySelector(`[data-sub-panel="${effectiveSection}"]`) || document.querySelector(`[data-settings-panel="${effectiveSection}"]`);

  const view = definition.views?.[0] || { panel: definition.panel, subPanels: definition.subPanels, backupTab: definition.backupTab };
  if (!view.panel) return null;
  if (view.subPanels?.length) {
    const name = view.subPanels[0];
    return document.querySelector(`[data-settings-disclosure="${name}"]`) || document.querySelector(`[data-sub-panel="${name}"]`);
  }
  if (view.backupTab) return document.querySelector(`[data-settings-panel="${view.panel}"][data-backups-panel="${view.backupTab}"]`);
  return document.querySelector(`[data-settings-panel="${view.panel}"]`);
}

let _highlightTimer = null;
let _webhookAnchorRetry = null;
const WEBHOOK_ANCHOR_TARGETS = new Set(WEBHOOK_SETTINGS_ANCHORS.values());

// Server cards render once the configuration loads, which can follow the route.
function retryWebhookAnchor(sectionId, attempt) {
  if (_webhookAnchorRetry) clearTimeout(_webhookAnchorRetry);
  _webhookAnchorRetry = null;
  const list = document.querySelector("#mediaServersList");
  const cardsRendered = Boolean(list?.querySelector(".media-server-card, .media-servers-empty"));
  if (cardsRendered || attempt >= 20) return;
  _webhookAnchorRetry = setTimeout(() => {
    _webhookAnchorRetry = null;
    if (window.location.pathname.replace(/\/+$/, "") !== MEDIA_SERVERS_PATH) return;
    scrollToSettingsSection(sectionId, attempt + 1);
  }, 150);
}

// Opens the item named in the address when the app starts on a Settings link.
// In-app links scroll through navigateTo(), so this runs once per page load.
let _linkedItemHandled = false;
export function openLinkedSettingsItem(route, attempt = 0) {
  if (_linkedItemHandled) return;
  const hash = window.location.hash.slice(1);
  if (!hash || route?.anchor) { _linkedItemHandled = true; return; }
  const target = settingsSectionElement(currentSettingsAnchor(hash));
  if (target && !target.closest(".hidden, [hidden]")) {
    _linkedItemHandled = true;
    scrollToSettingsSection(hash);
  } else if (attempt < 20) setTimeout(() => openLinkedSettingsItem(route, attempt + 1), 150);
}

export function scrollToSettingsSection(requestedId, attempt = 0) {
  const sectionId = currentSettingsAnchor(requestedId);
  const target = settingsSectionElement(sectionId);
  if (!target && WEBHOOK_ANCHOR_TARGETS.has(sectionId)) {
    retryWebhookAnchor(sectionId, attempt);
    return;
  }
  if (!target || target.closest(".hidden, [hidden]")) return;

  const detailsTarget = target.closest("details") || (target.tagName === "DETAILS" ? target : null);
  if (detailsTarget) {
    if (!detailsTarget.open) {
      detailsTarget.open = true;
      detailsTarget.dispatchEvent(new Event("toggle"));
    }
  }

  let parent = target.parentElement;
  while (parent && parent !== document.body) {
    if (parent.tagName === "DETAILS" && !parent.open) {
      parent.open = true;
      parent.dispatchEvent(new Event("toggle"));
    }
    parent = parent.parentElement;
  }

  const scrollContainer = document.querySelector(".page-shell") || document.scrollingElement || document.documentElement;
  const topbar = document.querySelector(".page-topbar, .right-topbar");
  const topbarHeight = topbar ? topbar.offsetHeight : 0;
  
  const containerRect = scrollContainer.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const targetTop = targetRect.top - containerRect.top + (scrollContainer.scrollTop || 0) - topbarHeight - 16;

  if (typeof scrollContainer.scrollTo === "function") {
    // A background tab does not run smooth scrolling, so it would stay at the top.
    scrollContainer.scrollTo({ top: Math.max(0, targetTop), behavior: document.hidden ? "instant" : "smooth" });
  } else {
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  if (!target.matches("button, a, input, select, textarea")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });

  // `target` is often the whole `.settings-row` (main card + help card side by
  // side) so scrolling lands on the full row - but only the main settings box
  // should get the highlight glow, not the help column beside it.
  const highlightTarget = target.classList.contains("settings-row")
    ? target.querySelector(".settings-row-main > article, .settings-row-main > .settings-card") || target
    : target;

  document.querySelectorAll(".settings-target-highlight").forEach((el) => {
    el.classList.remove("settings-target-highlight");
  });
  if (_highlightTimer) clearTimeout(_highlightTimer);

  highlightTarget.classList.add("settings-target-highlight");
  _highlightTimer = setTimeout(() => {
    highlightTarget.classList.remove("settings-target-highlight");
  }, 2500);
}
