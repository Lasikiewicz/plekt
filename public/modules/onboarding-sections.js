import { state } from "./state.js?v=2.8.0.0.4";
import { notWorking, serviceStatus } from "./connection-check.js?v=2.8.0.0.4";
import { escapeHtml, escapeAttribute, platformIconMarkup, serviceIconMarkup, storageGet } from "./utils.js?v=2.8.0.0.4";
import { getWebhookToken } from "./auth.js?v=2.8.0.0.4";
import { SEASON_SOURCE_FIELD, sharedSeerrNote } from "./settings-services.js?v=2.8.0.0.4";
import { renderFieldRow } from "./settings-ui.js?v=2.8.0.0.4";
import { embyWebhookSetup, jellyfinWebhookSetup } from "./help-content.js?v=2.8.0.0.4";
import { PLEX_HISTORICAL_SYNC_CHOICES, PLEX_HISTORICAL_SYNC_LABEL } from "./plex-history-policy.js?v=2.8.0.0.4";
import { formatServerLabel, formatServerTooltip, listConfiguredConnections, providerDisplayName } from "./server-disambiguation.js?v=2.8.0.0.4";
import { renderServerSummary } from "./settings-servers.js?v=2.8.0.0.4";
import { isPlexShareConnection } from "./plex-shares.js?v=2.8.0.0.4";

import { createOnboardingBackups } from "./onboarding-backups.js?v=2.8.0.0.4";
import { armedTransfer } from "./setup-migration.js?v=2.8.0.0.4";
import { nothingToImport, trackersReviewRow, updatesReviewRow } from "./setup-truth.js?v=2.8.0.0.4";

// A server pull reports how many watched entries the server holds and what
// happened to each one; `processed`/`total` count titles, not log lines.
export function serverImportText(info = {}, { includeReview = true } = {}) {
  const counts = info?.counts;
  const n = (value) => Number(value || 0).toLocaleString("en-GB");
  if (info?.status !== "complete") {
    if (!counts) return "Fetching watch history in the background.";
    return `${n(counts.processed)} of ${n(counts.total)} checked · ${n(counts.imported)} imported`;
  }
  if (!counts) return info.itemCount == null ? "Watch history import finished." : `${n(info.itemCount)} titles checked.`;
  // Keep Complete rows short. Pending Manual Watch stays "for review"; once that
  // queue is empty, settled review items read as already matched so the line
  // still adds up. "Skipped" is almost always a played flag with no play date.
  const pendingReview = includeReview ? Number(counts.review || 0) : 0;
  const settledReview = !includeReview ? Number(counts.review || 0) : 0;
  const skippedUndated = Number(counts.skippedUndated || 0);
  const skippedUnusable = Number(counts.skippedUnusable || 0);
  const skippedTotal = Number(counts.skipped || 0);
  let skippedLabel = "";
  if (skippedTotal > 0) {
    if (skippedUndated > 0 && skippedUnusable === 0) skippedLabel = `${n(skippedUndated)} without a play date`;
    else if (skippedUnusable > 0 && skippedUndated === 0) skippedLabel = `${n(skippedUnusable)} with missing or invalid details`;
    else if (skippedUndated > 0 || skippedUnusable > 0) {
      skippedLabel = [
        skippedUndated > 0 ? `${n(skippedUndated)} without a play date` : "",
        skippedUnusable > 0 ? `${n(skippedUnusable)} with missing or invalid details` : "",
      ].filter(Boolean).join(" · ");
    } else {
      skippedLabel = `${n(skippedTotal)} without a play date`;
    }
  }
  const parts = [
    `${n(counts.scanned)} scanned`,
    `${n(counts.imported)} imported`,
    counts.existing > 0 ? `${n(counts.existing)} already in Plekt` : "",
    counts.duplicates > 0 ? `${n(counts.duplicates)} duplicate${counts.duplicates === 1 ? "" : "s"}` : "",
    pendingReview > 0 ? `${n(pendingReview)} for review` : "",
    settledReview > 0 ? `${n(settledReview)} already matched` : "",
    skippedLabel,
    counts.errors > 0 ? `${n(counts.errors)} failed` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

export function createOnboardingSections(context) {
const { remoteDestinations, hasEnabledDestination, renderRemoteDestinationsCard, mountBackupDestinations, renderBackup, updateBackupContinueAction, setPassphraseError, saveBackupSetup } = createOnboardingBackups(context);
const { getStatus, getBackupData, MEDIA_SERVERS, WATCH_IMPORT_MODES, UNKNOWN_WATCH_DATE_CHOICES = [], setupUnknownWatchDate = () => "hold", isPreClaimSetup, serverImportPending, trackerImportPending = () => false, watchlistSyncPending, seasonSourcePending, setupWatchImportMode, setupFastLocalPacing, setupUpNextSync, setupPlexHistoricalSync, canChangeSharedOptions = () => true, currentStep, api, setMessage, loadBackupSetupData, isNonAdminView = () => false, webhookPluginConfirmed = () => false } = context;
function claimedAdminUsername() {
  const user = state.currentUser || {};
  return String(user.username || user.email || storageGet("adminUsername") || "admin").trim() || "admin";
}

function currentInstanceAddress() {
  try {
    return new URL("/", window.location.href).toString();
  } catch {
    return "";
  }
}

function renderOverviewClaim() {
  if (!isPreClaimSetup()) {
    const username = claimedAdminUsername();
    const address = currentInstanceAddress();
    return `
      <section class="setup-overview-claim setup-claim-claimed" aria-labelledby="setupClaimSummaryTitle">
        <p class="muted-copy setup-overview-claim-intro">Your administrator account is ready. Use these details to sign in to this Plekt instance.</p>
        <section class="setup-claim-panel setup-claim-summary" aria-labelledby="setupClaimSummaryTitle">
          <div class="setup-claim-panel-heading">
            <div>
              <h3 id="setupClaimSummaryTitle">Administrator account</h3>
              <p class="muted-copy">This instance is claimed and ready for the rest of onboarding.</p>
            </div>
            <span class="badge badge-success">Claimed</span>
          </div>
          <dl class="setup-claim-summary-list">
            <div>
              <dt>Username</dt>
              <dd>${escapeHtml(username)}</dd>
            </div>
            <div>
              <dt>Password</dt>
              <dd><span class="setup-claim-summary-status">Added</span><small>Stored securely and never shown here.</small></dd>
            </div>
            <div>
              <dt>Plekt address</dt>
              <dd>${address ? `<a href="${escapeAttribute(address)}">${escapeHtml(address)}</a>` : "<span>Current Plekt address</span>"}<small>Use this address to open Plekt on this computer.</small></dd>
            </div>
          </dl>
        </section>
      </section>`;
  }
  return `
    <section class="setup-overview-claim" aria-labelledby="setupClaimFormTitle">
      <div class="setup-overview-claim-heading">
        <h3 id="setupClaimFormTitle">Claim account</h3>
        <span class="badge badge-warning">Required</span>
      </div>
      <p class="muted-copy setup-overview-claim-intro">Create the administrator account for this local Plekt instance. Once it is claimed, the remaining setup steps unlock.</p>
      <div id="setupClaimFormHost" class="setup-claim-form-host"></div>
    </section>`;
}

const OVERVIEW_STEPS = [
  {
    title: "Trackers", tag: "Optional",
    detail: "Connect the watch trackers you use and choose which watch histories to import.",
  },
  {
    title: "Metadata", tag: "Recommended",
    detail: "A free TMDB key powers search, posters, cast and episode details. Without it some of these are missing; TheTVDB and Fanart.tv work out of the box and supply some artwork.",
  },
  {
    title: "Media Servers", tag: "Recommended",
    detail: "Connect a Plex, Emby, Jellyfin, or Silo server for tracking, or skip and mark watches manually.",
  },
  {
    title: "Plugins", tag: "Recommended",
    detail: "Plex is automatic; Emby and Jellyfin use the Plekt plugin or webhooks for prompt updates. Check Silo outbound writeback to receive watches.",
  },
  {
    title: "Connections", tag: "Optional",
    detail: "Connect Seerr for request status and one-click requests, and Tautulli for Plex users, history and watch reviews.",
  },
  {
    title: "Backup", tag: "Optional",
    detail: "Encrypted local backups of your settings and watch history, with an optional off-server mirror.",
  },
  {
    title: "Options", tag: "Recommended",
    detail: "Choose how app-marked watches are dated or reviewed, and optionally speed up trusted local-network sync.",
  },
  {
    title: "Import & sync", tag: "Optional",
    detail: "Import tracker and server history, plus optional Silo, Tautulli, or Netflix imports.",
  },
];

function renderOverview() {
  return `
    ${renderOverviewClaim()}
    <p class="muted-copy setup-overview-intro">Set things up at your own pace. Everything here can be changed later in Settings, and your progress saves automatically.</p>
    <div class="settings-card-grid setup-overview-list">
      ${OVERVIEW_STEPS.map((item) => `
        <div class="settings-card setup-overview-item">
          <div class="setup-overview-item-heading">
            <b>${escapeHtml(item.title)}</b>
            <span class="badge${item.tag === "Required" ? " badge-warning" : ""}">${escapeHtml(item.tag)}</span>
          </div>
          <p class="muted-copy">${escapeHtml(item.detail)}</p>
          ${item.title === "Backup" ? `<button type="button" class="button-ghost setup-restore-backup-button" data-setup-restore-backup="1">Restore from backup</button>` : ""}
        </div>`).join("")}
    </div>`;
}

function setupConnections(status = getStatus()) {
  const rawConns = Array.isArray(status?.connections) ? status.connections : [];
  const rawServers = Array.isArray(status?.servers) ? status.servers : [];
  const active = rawConns.filter((c) => c && MEDIA_SERVERS.includes(c.provider) && (c.connected || c.tested || (c.status && c.status !== "disabled" && c.status !== "not_configured")));
  const coveredProviders = new Set(active.map((c) => c.provider));
  const result = active.map((c) => ({ ...c, isFallback: false }));
  for (const s of rawServers) {
    if (!s || !MEDIA_SERVERS.includes(s.provider) || coveredProviders.has(s.provider)) continue;
    if (!s.connected && !s.tested) continue;
    result.push({
      connectionId: "",
      provider: s.provider,
      serverId: "",
      serverName: s.serverName || "",
      serverOwned: null,
      connected: Boolean(s.connected),
      status: s.status || "",
      baseUrl: s.baseUrl || "",
      remoteUsername: s.remoteUsername || "",
      tested: Boolean(s.tested),
      isFallback: true,
    });
  }
  return result.sort((a, b) => (
    MEDIA_SERVERS.indexOf(a.provider) - MEDIA_SERVERS.indexOf(b.provider)
    || String(a.serverName || "").localeCompare(String(b.serverName || ""))
    || String(a.connectionId || "").localeCompare(String(b.connectionId || ""))
  ));
}

function serverChoiceKey(conn = {}) {
  return conn.connectionId && !conn.isFallback && !String(conn.connectionId).startsWith("legacy:")
    ? conn.connectionId
    : conn.provider;
}

function webhookAckForServer(acks = {}, server = {}, peers = []) {
  if (!acks || typeof acks !== "object") return null;
  if (server.connectionId && acks[server.connectionId]) return acks[server.connectionId];
  const sameProviderCount = peers.filter((p) => p.provider === server.provider).length;
  if (sameProviderCount < 2 || !server.connectionId || server.isFallback || String(server.connectionId).startsWith("legacy:")) {
    return acks[server.provider] || null;
  }
  return null;
}

function importState(provider, connectionId = "") {
  const serversMap = getStatus()?.onboarding?.backgroundImports?.servers || {};
  if (connectionId && serversMap[connectionId]) return serversMap[connectionId];
  if (connectionId && !connectionId.startsWith("legacy:") && setupConnections().filter(c => c.provider === provider).length > 1) return null;
  return serversMap[provider] || null;
}

function snapshotManualWatchReviewCount(info = {}) {
  return Math.max(0, Number(info?.counts?.review) || 0);
}

function liveManualWatchReviewCount(connectionId = "") {
  const live = getStatus()?.onboarding?.pendingManualWatchReviewsByConnection;
  if (!connectionId || !live || typeof live !== "object") return null;
  // Only trust live when this connection was seeded into the map. A missing
  // key means "unknown", so the import snapshot still drives Needs review.
  if (!Object.prototype.hasOwnProperty.call(live, connectionId)) return null;
  return Math.max(0, Number(live[connectionId]) || 0);
}

function manualWatchReviewCount(info = {}, connectionId = "") {
  const snapshot = snapshotManualWatchReviewCount(info);
  const live = liveManualWatchReviewCount(connectionId);
  // Live queue is authoritative for actions. An explicit 0 means nothing to
  // open — do not fall back to the import snapshot (that only explains history).
  if (live != null) return live;
  return snapshot;
}

function manualWatchReviewDeferred(connectionId = "") {
  const deferred = getStatus()?.onboarding?.acknowledgements?.manualWatchReviewDeferred || {};
  return Boolean(connectionId && deferred[connectionId]);
}

// Plex/Emby/Jellyfin pause on Needs review only while Manual Watch items are
// still pending. "N for review" in the scan line is historical; an empty queue
// stays Complete with no dead-end Review button.
function serverManualWatchReviewPending(info = {}, connectionId = "", provider = "") {
  if (info?.status !== "complete" || snapshotManualWatchReviewCount(info) <= 0) return false;
  if (manualWatchReviewDeferred(connectionId)) return false;
  const knownProvider = String(provider || info?.provider || "").toLowerCase();
  if (knownProvider && !["plex", "emby", "jellyfin"].includes(knownProvider)) return false;
  if (manualWatchReviewCount(info, connectionId) <= 0) return false;
  return true;
}

function importStatusLine(importInfo) {
  if (!importInfo || importInfo.enabled === false) return "";
  if (importInfo.status === "importing") return `<span class="muted-copy setup-import-status-line">Importing... ${escapeHtml(serverImportText(importInfo))}</span>`;
  if (importInfo.status === "complete") return `<span class="muted-copy setup-import-status-line">Import complete. ${escapeHtml(serverImportText(importInfo))}</span>`;
  if (importInfo.status === "failed") return `<span class="muted-copy setup-import-status-line is-error">Import failed: ${escapeHtml(importInfo.error || "unknown error")}. <button type="button" class="button-ghost button-small" data-setup-import-retry="1">Retry</button></span>`;
  return "";
}

function trackerSyncStatusBanner() {
  const connected = getStatus().trackers.filter((tracker) => tracker.connected);
  if (!connected.length) return '<div class="guide-callout setup-trakt-sync-note">No watch tracker is connected. These imports will use each server’s watched dates.</div>';
  const importing = connected.filter(({ provider }) => {
    const info = getStatus().onboarding.backgroundImports.trackers?.[provider];
    return info?.enabled !== false && info?.status === "importing";
  });
  return `<div class="guide-callout setup-trakt-sync-note">${importing.length ? "Watch tracker imports are running. Server imports wait for all selected trackers, up to one shared 30-minute limit." : "Server imports use earlier watched dates from your connected trackers where available."}</div>`;
}

function setupServerTested(conn, status = getStatus()) {
  return setupConnections(status).some((c) => c.tested && (conn.connectionId ? c.connectionId === conn.connectionId : c.provider === conn.provider));
}

// One collapsible card per connected server, laid out like Settings → Media
// Servers: the same summary and the same editor (sync role, libraries, Seerr
// check, ...) from settings-servers.js. The wizard adds only its pending
// watched-status import choice above the editor.
function renderSetupServerCard(conn, config, peers, status) {
  const provider = conn.provider;
  const connectionId = conn.connectionId || "";
  const tested = setupServerTested(conn, status);
  const serverLabel = formatServerLabel(config, conn, { peerTargets: peers }) || conn.serverName || providerDisplayName(provider);
  const toggleKey = serverChoiceKey(conn);
  const importInfo = provider === "silo" ? latestSiloOneTime(connectionId) : importState(provider, connectionId);
  return `
    <div class="settings-row setup-server-row" data-setup-server="${escapeAttribute(provider)}" data-setup-connection-id="${escapeAttribute(connectionId)}">
      <div class="settings-row-main">
        <article class="glass-panel p-section settings-card tool-section-card media-server-card" data-connection-id="${escapeAttribute(connectionId)}" data-provider="${escapeAttribute(provider)}">
          <details class="user-card-details" data-server-details="${escapeAttribute(connectionId)}">
            <summary class="user-card-head user-card-summary">${renderServerSummary(conn, config)}</summary>
            <div class="media-server-card-body">
              <div class="setup-server-options">
                ${tested ? `
                  <label class="settings-choice-option setup-toggle-box">
                    <input type="checkbox" data-setup-import-toggle="${escapeAttribute(toggleKey)}" data-setup-import-provider="${escapeAttribute(provider)}" ${serverImportPending(toggleKey, provider) ? "checked" : ""} ${importInfo?.enabled && ["complete", "importing"].includes(importInfo?.status) ? "disabled" : ""} />
                    <span class="settings-choice-option-body">
                      <span class="settings-choice-option-title">Import watched status from ${escapeHtml(serverLabel)}</span>
                      <span class="settings-choice-option-description settings-choice-option-description--block">Starts when you reach the Import &amp; sync step.${provider === "silo" ? " Only ambiguous matches pause for review." : ""}</span>
                      ${importStatusLine(importInfo)}
                    </span>
                  </label>
                ` :`<p class="muted-copy setup-server-detail">Test this server's connection to choose a watched-status import.</p>`}
              </div>
              <div data-server-editor-host></div>
            </div>
          </details>
        </article>
      </div>
    </div>`;
}

function renderServers() {
  const status = getStatus();
  const config = state.savedConfig || {};
  const conns = listConfiguredConnections(config)
    .filter((conn) => MEDIA_SERVERS.includes(conn.provider) && !isPlexShareConnection(conn));
  const cards = conns
    .map((conn) => renderSetupServerCard(conn, config, conns.filter((c) => c.provider === conn.provider), status))
    .join("");
  // Plex takes one connected server per Plex account, so once one is connected there is no "add another" button for it.
  const addButtons = MEDIA_SERVERS.filter((provider) => provider !== "plex" || !conns.some((c) => c.provider === "plex")).map((provider) => {
    const name = providerDisplayName(provider) || provider;
    const connected = conns.some((c) => c.provider === provider);
    return `<button type="button" class="${connected ? "button-ghost" : "button-primary"}" data-setup-connect="${provider}">${connected ? `+ Add another ${escapeHtml(name)} server` : `${serviceIconMarkup(provider)}Set up ${escapeHtml(name)}`}</button>`;
  }).join("");
  return `
    <p class="muted-copy setup-step-intro setup-step-intro--nowrap">Connect and test each server, or skip this step for manual tracking. Expand a server to check its import, role and libraries.</p>
    <div class="setup-server-stack">
      ${trackerSyncStatusBanner()}
      ${conns.length ? `<div class="setup-server-rows">${cards}</div>` : ""}
      <div class="setup-server-add-row">${addButtons}</div>
    </div>`;
}

function setupServiceRow(id, name, description, status = "", { requirement = "" } = {}) {
  return `<details class="settings-card setup-service-row" data-setup-service-details="${escapeAttribute(id)}">
    <summary class="setup-service-summary">
      <span class="setup-service-main"><span class="setup-service-icon" aria-hidden="true">${serviceIconMarkup(id)}</span><span class="setup-service-title"><b>${escapeHtml(name)}</b><span class="muted-copy">${escapeHtml(description)}</span></span></span>
      <span class="setup-service-requirement muted-copy"${requirement ? "" : " aria-hidden=\"true\""}>${requirement ? escapeHtml(requirement) : ""}</span>
      <span class="setup-service-summary-end">${status ? `<span class="setup-metadata-provider-status${status === "Not working" ? " status-dot status-error" : status === "Configured" || status === "Using built-in access" ? " status-dot status-ready" : ""}">${escapeHtml(status)}</span>` : ""}</span>
    </summary>
    <div class="setup-service-body" data-setup-service-editor="${escapeAttribute(id)}"></div>
  </details>`;
}

function renderMetadata() {
  const tmdbStatus = serviceStatus({ configured: getStatus().metadata.tmdbConfigured, check: state.savedConfig?.tmdb?.check });
  const built = getStatus().metadata.builtInAvailable;
  const config = state.savedConfig || {};
  return `
    <div class="setup-season-source" data-setup-season-source>${renderFieldRow({ ...SEASON_SOURCE_FIELD, options: SEASON_SOURCE_FIELD.options.map((option) => ({ ...option, icon: option.value })), label: "Choose your default metadata provider", help: "Chooses where season and episode numbers come from.", id: "setup-season-source", value: seasonSourcePending() })}</div>
    <p class="muted-copy setup-step-intro">TMDB is recommended. Without it, search, Discover, cast and some posters and episode details are missing. TheTVDB, Fanart.tv and your media servers still supply some artwork.</p>
    <div class="setup-service-rows">
      ${setupServiceRow("tmdb", "TMDB", "Posters, backdrops, episode details, and search.", tmdbStatus, { requirement: "Recommended" })}
      ${setupServiceRow("tvdb", "TheTVDB", "Episode ordering and air dates.", built.tvdb ? "Using built-in access" : "Not configured")}
      ${setupServiceRow("fanart", "Fanart.tv", "Fallback posters, backdrops, and logos.", built.fanart ? "Using built-in access" : "Not configured")}
      ${setupServiceRow("omdb", "OMDb", "IMDb ratings on movie pages.", serviceStatus(config.omdb), { requirement: "Not required" })}
      ${setupServiceRow("youtube", "YouTube", "Trailer titles, descriptions, and durations.", serviceStatus(config.youtube), { requirement: "Not required" })}
    </div>`;
}

function webhookGuideFor(provider, ack = null, { namePrefix = "setup-", url, webhookUrlLabel = "" } = {}) {
  const options = { ack, confirmationAttr: "data-setup-webhook-ack", namePrefix, url, webhookUrlLabel };
  if (provider === "emby") return embyWebhookSetup(options);
  return jellyfinWebhookSetup(options);
}

function serverSpecificWebhookUrl(conn = {}) {
  const origin = typeof window !== "undefined" ? window.location.origin.replace(/\/+$/, "") : "";
  const pathPrefix = typeof window !== "undefined" ? (window.location.pathname.match(/^\/u\/[^/]+/)?.[0] || "") : "";
  const token = getWebhookToken?.() || state.savedConfig?.webhookToken || "";
  const params = new URLSearchParams();
  if (token) params.set("token", token);
  if (conn.connectionId && !String(conn.connectionId).startsWith("legacy:")) params.set("server", conn.connectionId);
  return `${origin}${pathPrefix}/api/webhook${params.toString() ? `?${params.toString()}` : ""}`;
}

function webhookSetupRequired(provider) {
  return provider === "emby" || provider === "jellyfin";
}

function webhookProviderName(provider) {
  return providerDisplayName(provider) || String(provider || "");
}

function renderWebhooks() {
  const status = getStatus();
  const testedServers = setupConnections(status).filter((s) => s.tested);
  // Show every provider's guide up front rather than gating it behind an
  // actual connection - people want to read what a webhook setup involves
  // (or learn Plex needs none at all) while they're still deciding which
  // servers to connect, not only after coming back to this step later.
  const rowServers = [];
  for (const provider of MEDIA_SERVERS) {
    const forProvider = testedServers.filter((s) => s.provider === provider);
    if (forProvider.length) rowServers.push(...forProvider);
    else rowServers.push({ provider, connectionId: "", tested: false, serverName: "", isFallback: true });
  }
  const cards = rowServers.map((server) => {
    const requiresSetup = webhookSetupRequired(server.provider);
    const sameProviderCount = rowServers.filter((s) => s.provider === server.provider).length;
    const multiForPlatform = sameProviderCount >= 2;
    const ack = webhookAckForServer(status.onboarding.acknowledgements.webhooks, server, rowServers);
    const acked = Boolean(ack);
    const ackMethod = ack?.method === "plugin" || ack?.method === "webhook" ? ack.method : "";
    const ackBadge = ackMethod === "plugin"
      ? "Plugin - Connected"
      : ackMethod === "webhook"
        ? "Webhook - Connected"
        : "Configured";
    const serverLabel = formatServerLabel(state.savedConfig, server, { peerTargets: rowServers })
      || server.serverName
      || `${webhookProviderName(server.provider)} server`;
    const tooltip = formatServerTooltip(state.savedConfig, server) || serverLabel;
    const title = `<span class="setup-webhook-summary-main">${platformIconMarkup(server.provider, "user-card-server-icon")}<span class="setup-webhook-title" title="${escapeAttribute(tooltip)}"><b>${escapeHtml(webhookProviderName(server.provider))}</b>${server.tested ? `<span>&nbsp;- ${escapeHtml(serverLabel)}</span>` : ""}</span></span>`;
    if (!requiresSetup) {
      return `
        <section class="settings-card setup-webhook-row setup-webhook-row--automatic" data-setup-webhook-provider="${escapeHtml(server.provider)}"${server.connectionId ? ` data-setup-webhook-connection-id="${escapeAttribute(server.connectionId)}"` : ""}>
          <div class="setup-webhook-row-heading">
            ${title}
            <p class="setup-webhook-automatic-copy"><b>No webhook setup required.</b> ${server.provider === "silo" ? "Silo uses its monitoring key for live playback updates; no plugin or webhook setup is needed." : "Plekt watches Plex automatically."}</p>
            <span class="badge badge-success">${server.provider === "silo" ? "Check writeback" : "Automatic"}</span>
          </div>
        </section>`;
    }
    const namePrefix = multiForPlatform && server.connectionId ? `setup-${server.connectionId}-` : "setup-";
    // Multi-server platforms get a server-specific URL in both the plugin and Webhooks boxes, labelled in the latter.
    const serverScoped = multiForPlatform && server.connectionId && !String(server.connectionId).startsWith("legacy:");
    const webhookUrlOptions = serverScoped
      ? { url: serverSpecificWebhookUrl(server), webhookUrlLabel: `Server-specific webhook URL (${serverLabel})` }
      : {};
    return `
      <details class="settings-card setup-webhook-row setup-webhook-accordion" data-setup-webhook-provider="${escapeHtml(server.provider)}"${server.connectionId ? ` data-setup-webhook-connection-id="${escapeAttribute(server.connectionId)}"` : ""}>
        <summary class="setup-webhook-row-heading">
          ${title}
          <span class="setup-service-summary-end">
            <span class="badge${acked ? " badge-success" : ""}" data-setup-plugin-status="${escapeAttribute(server.connectionId || "")}" data-setup-plugin-fallback="${escapeAttribute(acked ? ackBadge : server.tested ? "Plugin not confirmed" : "Not connected yet")}">${escapeHtml(acked ? ackBadge : server.tested ? "Checking plugin..." : "Not connected yet")}</span>
          </span>
        </summary>
        <div class="setup-webhook-accordion-body">
          ${webhookGuideFor(server.provider, ack, { namePrefix, ...webhookUrlOptions })}
        </div>
      </details>`;
  }).join("");
  return `
    <p class="muted-copy setup-step-intro">Plex is automatic. For prompt updates from Emby or Jellyfin, expand its box below and set up the Plekt plugin or webhooks. Silo needs no inbound plugin. To receive watches, verify outbound writeback in Media Servers.</p>
    <div class="guide-callout warning-callout setup-plex-refresh-notice"><b>Turn off "Refresh library metadata periodically"</b> in Plex under Settings &rarr; Scheduled Tasks, or its nightly run can reset watched items to unwatched.</div>
    <div class="setup-webhook-rows">${cards}</div>`;
}

// Settings → Connections, in one step: Seerr, then the Tautulli live connection.
// The Tautulli card is the administrator's, so non-admin views get Seerr only.
function renderConnections() {
  const configured = Boolean(getStatus().seerr?.configured || state.savedConfig?.seerr?.configured);
  const seerrStatus = serviceStatus({ configured, check: state.savedConfig?.seerr?.check });
  const nonAdmin = isNonAdminView();
  const tautulliSection = nonAdmin ? "" : `
      <section class="setup-tautulli-live" aria-label="Tautulli">
        <div id="setupTautulliLiveHost" class="setup-one-time-imports-host"></div>
      </section>`;
  const sharedNote = ["shared", "unmatched"].includes(state.seerrMode) ? `
    <p class="muted-copy setup-step-intro">${sharedSeerrNote()}</p>` : "";
  return `
    <p class="muted-copy setup-step-intro">Optional. Connect Seerr so movie and TV pages can show request status and a one-click Request action${nonAdmin ? "" : ", and Tautulli for Plex users, history and watch reviews"}. You can skip these and set them up later from Settings.</p>${sharedNote}
    <div class="setup-options-fields">
      ${setupServiceRow("seerr", "Seerr", "Live request status and Request on Seerr on detail pages.", seerrStatus)}${tautulliSection}
    </div>`;
}

function latestSiloOneTime(connectionId) {
  const entries = Object.values(getStatus().onboarding?.backgroundImports?.oneTime || {})
    .filter((entry) => entry?.source === "silo" && entry?.connectionId === connectionId);
  return entries[entries.length - 1] || null;
}

function siloImportNeedsStart(server) {
  if (server.provider !== "silo" || !server.tested || !server.connectionId) return false;
  const entry = latestSiloOneTime(server.connectionId);
  if (entry?.enabled === false || !serverImportPending(serverChoiceKey(server), "silo")) return false;
  // Nothing changes by trying again until a library is picked, so that one waits for Retry.
  if (entry?.status === "failed") return entry.code !== "SILO_NO_LIBRARIES";
  return !entry || !["importing", "complete", "preview_required"].includes(entry.status);
}

// Every chosen import is in Plekt: nothing importing, failed or interrupted.
// Import & sync holds Continue until then; skipping an import releases it.
function importsSettled() {
  const status = getStatus();
  const imports = status.onboarding.backgroundImports || {};
  if (Object.values(imports.oneTime || {}).some((entry) => entry?.enabled !== false && ["importing", "failed", "preview_required"].includes(entry?.status))) return false;
  for (const tracker of status.trackers.filter((entry) => entry.connected)) {
    const info = imports.trackers?.[tracker.provider];
    if (!trackerImportPending(tracker.provider) || info?.enabled === false) continue;
    if (info?.status !== "complete") return false;
  }
  for (const server of setupConnections(status).filter((entry) => entry.tested && entry.provider !== "silo" && MEDIA_SERVERS.includes(entry.provider))) {
    const info = importState(server.provider, server.connectionId);
    if (!serverImportPending(serverChoiceKey(server), server.provider) || info?.enabled === false) continue;
    if (info?.status !== "complete") return false;
    if (serverManualWatchReviewPending(info, server.connectionId, server.provider)) return false;
  }
  for (const server of setupConnections(status).filter((entry) => entry.tested && entry.provider === "silo")) {
    const matched = Object.values(imports.oneTime || {}).filter((entry) => entry?.source === "silo" && entry?.connectionId === server.connectionId);
    const entry = matched[matched.length - 1] || null;
    if (entry?.enabled === false) continue;
    if (entry?.status === "complete") continue;
    if (!entry && !serverImportPending(serverChoiceKey(server), "silo")) continue;
    return false;
  }
  return true;
}

function renderImports() {
  const rows = [];
  for(const entry of Object.values(getStatus().onboarding.backgroundImports.oneTime||{})) {
    if(entry.enabled===false||entry.status!=='failed')continue;
    if (entry.source === "silo") continue;
    const source=entry.source==='netflix'?'Netflix':'Tautulli';
    rows.push(`<div class="setup-import-row">${importIcon(entry.source)}<div class="setup-import-source"><b>${source}</b></div><div class="setup-import-result"><p class="is-error">Import failed. Retry below, or <button type="button" class="button-ghost" data-setup-one-time-skip="${escapeAttribute(entry.source)}">Skip failed import</button> to let initial sync continue.</p></div></div>`);
  }
  for (const tracker of getStatus().trackers.filter((entry) => entry.connected)) {
    const info = getStatus().onboarding.backgroundImports.trackers?.[tracker.provider];
    rows.push(importProgressRow(tracker.provider, tracker.label, info, trackerImportPending(tracker.provider)));
  }
  const testedServers = setupConnections(getStatus()).filter((c) => c.tested);
  for (const server of testedServers) {
    if (server.provider === "silo") continue;
    const info = importState(server.provider, server.connectionId);
    const choiceKey = serverChoiceKey(server);
    const label = formatServerLabel(state.savedConfig, server, { peerTargets: testedServers })
      || server.serverName
      || server.provider;
    // The coordinator persists the shared tracker wait server-side. A selected
    // import can have no item count until the media-server pull begins.
    rows.push(importProgressRow(server.provider, label, info, serverImportPending(choiceKey, server.provider) && info?.enabled !== false, server.connectionId));
  }
  const siloConnections = testedServers.filter((server) => server.provider === "silo");
  const siloImports = Object.values(getStatus().onboarding.backgroundImports.oneTime || {})
    .filter((entry) => entry.source === "silo" && entry.enabled !== false && entry.status && entry.status !== "not_started");
  const latestSiloImportFor = (connectionId) => {
    const matched = siloImports.filter((entry) => !entry.connectionId || entry.connectionId === connectionId);
    return matched[matched.length - 1] || null;
  };
  // Orphan status (no connectionId, or connection gone) stays as its own row so
  // importing/failed barriers remain visible for Continue.
  const attachedConnectionIds = new Set(siloConnections.map((server) => server.connectionId));
  const orphanSiloImports = siloImports.filter((entry) => entry.connectionId && !attachedConnectionIds.has(entry.connectionId));
  const legacySiloImport = siloConnections.length === 0
    ? siloImports[siloImports.length - 1]
    : (siloImports.some((entry) => entry.connectionId) ? null : siloImports[siloImports.length - 1]);
  for (const entry of [...orphanSiloImports, ...(legacySiloImport && siloConnections.length === 0 ? [legacySiloImport] : [])]) {
    rows.push(siloImportStatusRow(entry, "Silo history"));
  }
  // Shown in non-admin views too: a Silo import holds Continue, so its review and skip buttons must be reachable.
  for (const server of siloConnections) {
    const label = formatServerLabel(state.savedConfig, server, { peerTargets: siloConnections }) || server.serverName || "Silo";
    const entry = latestSiloImportFor(server.connectionId)
      || (siloConnections.length === 1 && !siloImports.some((item) => item.connectionId) ? siloImports[siloImports.length - 1] : null);
    if (entry) {
      rows.push(siloImportStatusRow(entry, label, server.connectionId));
    } else {
      const chosen = serverImportPending(serverChoiceKey(server), "silo") && latestSiloOneTime(server.connectionId)?.enabled !== false;
      rows.push(`<div class="setup-import-row" data-setup-silo-import-connection="${escapeAttribute(server.connectionId)}">${importIcon("silo")}<div class="setup-import-source"><b>${escapeHtml(label)}</b><span>Silo profile</span></div><div class="setup-import-result"><div class="setup-import-result-head"><span class="badge">${chosen ? "Selected" : "Not requested"}</span><span class="muted-copy">${chosen ? "Starting." : "This source was not selected for import."}</span></div>${chosen ? importProgressBar("importing") : ""}</div></div>`);
    }
  }
  // The Tautulli connection belongs to the install administrator; a user's Plex
  // history already came through it at Settings > Users > Add from server, so
  // non-admin views offer Netflix only and no Tautulli connection.
  const nonAdmin = isNonAdminView();
  const fresh = hasNothingToImport();
  const oneTimeCopy = nonAdmin
    ? "Optional. Import completed plays from your Netflix viewing activity. Skip it if you do not use Netflix."
    : "Optional. Copy past completed plays from Tautulli or Netflix viewing activity once. Skip either if you do not use them.";
  return `
    <p class="muted-copy setup-step-intro setup-step-intro--nowrap">${fresh ? "You chose Start fresh, so no older history is imported. Optional one-time imports are below if you change your mind." : "Import selected watch history. Optional one-time and Silo imports are below."}</p>
    <div class="guide-callout setup-import-note">${fresh && !armedTransfer()
      ? "Nothing older is imported or sent. Continue moves on, and new plays sync according to your server roles and tracker choices."
      : nonAdmin
      ? "Continue moves on to the next step. New plays sync automatically to your connected apps."
      : armedTransfer()
        ? (["waiting", "planning", "running", "waiting_quota"].includes(armedTransfer().status)
          ? "Your history is in Plekt. Missing watches are being added to your trackers and media servers in the background. Follow them in Sync Activity."
          : "Your history is in Plekt, and the first sync to your trackers and media servers has run. See its results in Sync Activity.")
        : "This step only imports your history into Plekt; nothing is sent to your apps yet. When every import is in, Continue starts adding missing watches to your trackers and media servers in the background, so you can finish setup while it runs and follow it in Sync Activity. Anything it cannot match with certainty is held, not sent."}</div>
    <div class="setup-import-list">${rows.join("") || `<p class="muted-copy">No tracker or media-server imports were requested. Plekt will track new activity from this point forward.</p>`}</div>
    <section class="setup-one-time-imports${nonAdmin ? " setup-one-time-imports--netflix-only" : ""}" aria-labelledby="setupOneTimeImportsTitle">
      <div class="setup-options-heading">
        <b id="setupOneTimeImportsTitle">${nonAdmin ? "Netflix import" : "One-time imports"}</b>
        <p class="muted-copy">${oneTimeCopy}</p>
      </div>
      <div id="setupOneTimeImportsHost" class="setup-one-time-imports-host"></div>
    </section>`;
}

function renderOptions() {
  const selectedMode = setupWatchImportMode();
  const fastLocalPacing = setupFastLocalPacing();
  const upNextSync = setupUpNextSync();
  const plexHistoricalSync = setupPlexHistoricalSync();
  const unknownWatchDate = setupUnknownWatchDate();
  const receiverConnected = (getStatus()?.trackers || []).some((tracker) => tracker.connected)
    || setupConnections(getStatus()).some((server) => server.connected || server.tested);
  const plexConnected = setupConnections(getStatus()).some((server) => server.provider === "plex" && (server.connected || server.tested));
  // An added user may not change these, so they are not offered.
  const canChangeShared = canChangeSharedOptions();
  return `
    <div class="setup-options-fields">
      ${plexConnected && canChangeShared ? `
      <section class="settings-card setup-options-card setup-options-policy">
        <div class="setup-options-heading">
          <b>${escapeHtml(PLEX_HISTORICAL_SYNC_LABEL)}</b>
          <p class="muted-copy">Choose whether older watched items are sent to Plex.</p>
        </div>
        <div class="settings-choice-grid setup-options-radio-grid" role="radiogroup" aria-label="${escapeAttribute(PLEX_HISTORICAL_SYNC_LABEL)}">
          ${PLEX_HISTORICAL_SYNC_CHOICES.map((option) => `
            <label class="settings-choice-option">
              <input type="radio" name="setup-plex-historical-sync" value="${escapeAttribute(option.value)}" data-setup-plex-historical-sync="1" ${plexHistoricalSync === (option.value === "on") ? "checked" : ""} />
              <span class="settings-choice-option-body${option.inlineDescription ? " settings-choice-option-body--inline" : ""}">
                <span class="settings-choice-option-title">${escapeHtml(option.label)}</span>
                ${option.inlineDescription ? `<span class="settings-choice-option-description settings-choice-option-description--inline">${escapeHtml(option.inlineDescription)}</span>` : ""}
                ${(option.descriptionLines || [option.description]).map((line) => `<span class="settings-choice-option-description settings-choice-option-description--block">${escapeHtml(line)}</span>`).join("")}
              </span>
            </label>`).join("")}
        </div>
      </section>
      ` : ""}
      ${canChangeShared ? `<section class="settings-card setup-options-card setup-options-policy">
        <div class="setup-options-heading">
          <b>When you manually mark an item as watched in Plex / Emby / Jellyfin</b>
          <p class="muted-copy">Choose whether Plekt dates the watch automatically or sends it to Manual Watch review.</p>
        </div>
        <div class="settings-choice-grid setup-options-radio-grid" role="radiogroup" aria-label="When you manually mark an item as watched in Plex / Emby / Jellyfin">
          ${WATCH_IMPORT_MODES.map((option) => `
            <label class="settings-choice-option">
              <input type="radio" name="setup-watch-import-mode" value="${escapeAttribute(option.value)}" data-setup-watch-import-mode="1" ${selectedMode === option.value ? "checked" : ""} />
              <span class="settings-choice-option-body">
                <span class="settings-choice-option-title">${escapeHtml(option.label)}</span>
                <span class="settings-choice-option-description">${escapeHtml(option.description)}</span>
              </span>
            </label>`).join("")}
        </div>
      </section>` : ""}
      ${receiverConnected ? `
      <section class="settings-card setup-options-card setup-options-policy" data-setup-unknown-watch-date-card>
        <div class="setup-options-heading">
          <b>When a watch date is not known</b>
          <p class="muted-copy">Some history has no date, a placeholder date, or only the day it was imported. Choose the date the initial sync gives these when it sends them to your trackers and media servers.${hasNothingToImport() ? " With Start fresh there is no older history to send unless you import some." : ""}</p>
        </div>
        <div class="settings-choice-grid setup-options-radio-grid" role="radiogroup" aria-label="When a watch date is not known">
          ${UNKNOWN_WATCH_DATE_CHOICES.map((option) => `
            <label class="settings-choice-option">
              <input type="radio" name="setup-unknown-watch-date" value="${escapeAttribute(option.value)}" data-setup-unknown-watch-date="1" ${unknownWatchDate === option.value ? "checked" : ""} />
              <span class="settings-choice-option-body">
                <span class="settings-choice-option-title">${escapeHtml(option.label)}</span>
                <span class="settings-choice-option-description">${escapeHtml(option.description)}</span>
              </span>
            </label>`).join("")}
        </div>
      </section>
      ` : ""}
      <section class="settings-card setup-options-card setup-options-policy">
        <div class="setup-options-heading"><b>Other options</b></div>
        <div class="settings-choice-grid setup-options-radio-grid">
          ${canChangeShared ? `<label class="settings-choice-option">
            <input type="checkbox" data-setup-fast-local-sync="1" ${fastLocalPacing ? "checked" : ""} />
            <span class="settings-choice-option-body">
              <span class="settings-choice-option-title">Fast Local-Network Sync</span>
              <span class="settings-choice-option-description">Speed up bulk sync when Plekt and all media apps are on the same trusted local network. Leave this off for public or mixed networks.</span>
            </span>
          </label>` : ""}
          <label class="settings-choice-option">
            <input type="checkbox" data-setup-up-next-sync="1" ${upNextSync ? "checked" : ""} />
            <span class="settings-choice-option-body">
              <span class="settings-choice-option-title">Sync Up Next to media apps</span>
              <span class="settings-choice-option-description">Keep Plex and Emby's Continue Watching and Jellyfin's Next Up in sync with Plekt's Up Next queue. Turn this off to leave media app lists unchanged.</span>
            </span>
          </label>
        </div>
      </section>
    </div>`;
}

// "1,889 of 5,526 · about 4 min left": the estimate waits for a steady rate.
function trackerImportProgressText(progress, now = Date.now()) {
  const done = Math.max(Number(progress?.done) || 0, 0);
  const total = Math.max(Number(progress?.total) || 0, 0);
  if (!total) return "";
  const counts = `${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} watches imported`;
  const elapsed = now - (Number(progress?.startedAt) || now);
  if (done < 20 || elapsed < 10_000 || done >= total) return `${counts}.`;
  const minutes = Math.max(1, Math.round(((total - done) * elapsed) / done / 60_000));
  const left = minutes <= 1 ? "about a minute left" : minutes < 90 ? `about ${minutes} min left` : `about ${Math.round(minutes / 60)} h left`;
  return `${counts} · ${left}.`;
}

function importProgressBar(status, progress = null) {
  if (status === "importing" && Number(progress?.total) > 0) {
    const percent = Math.min(100, Math.round((Number(progress.done) || 0) * 100 / Number(progress.total)));
    return `<div class="setup-import-progress" role="progressbar" aria-label="Importing" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><div class="setup-import-progress-fill" style="width:${percent}%"></div></div>`;
  }
  if (status === "importing") return `<div class="setup-import-progress" role="progressbar" aria-label="Importing"><div class="setup-import-progress-fill is-indeterminate"></div></div>`;
  if (status === "complete") return `<div class="setup-import-progress"><div class="setup-import-progress-fill is-complete" style="width:100%"></div></div>`;
  if (status === "failed") return `<div class="setup-import-progress"><div class="setup-import-progress-fill is-failed" style="width:100%"></div></div>`;
  return "";
}

function siloImportStatusRow(entry, label, connectionId = "") {
  const status = entry?.enabled === false && ["failed", "cancelled", "preview_required"].includes(entry?.status)
    ? "skipped"
    : (entry?.status || "importing");
  const reviewCount = Number(entry?.reviewCount) || 0;
  const resumeAttr = entry?.jobId
    ? ` data-setup-silo-resume-job="${escapeAttribute(entry.jobId)}"`
    : "";
  const reviewButton = connectionId
    ? ` <button type="button" class="button-ghost button-small" data-setup-silo-history-import="${escapeAttribute(connectionId)}"${resumeAttr}>Review ${reviewCount} watch${reviewCount === 1 ? "" : "es"}</button>`
    : "";
  const again = connectionId
    ? ` <button type="button" class="button-ghost button-small" data-setup-silo-history-import="${escapeAttribute(connectionId)}">Import again</button>`
    : "";
  const retry = connectionId
    ? ` <button type="button" class="button-ghost button-small" data-setup-silo-retry="${escapeAttribute(connectionId)}">Retry</button>`
    : "";
  const skip = ` <button type="button" class="button-ghost button-small" data-setup-one-time-skip="silo">Skip import</button>`;
  let badge = `<span class="badge">${escapeHtml(status)}</span>`;
  let detail = "";
  if (status === "complete") {
    badge = '<span class="badge badge-success">Complete</span>';
    detail = `${entry.itemCount == null ? "Watch history import finished." : `${escapeHtml(String(entry.itemCount))} items imported.`}${again}`;
  } else if (status === "failed") {
    badge = '<span class="badge badge-error">Failed</span>';
    detail = `${escapeHtml(entry.error || "The import could not be completed.")}${retry}${skip}`;
  } else if (status === "preview_required") {
    badge = '<span class="badge badge-warning">Needs review</span>';
    detail = `${reviewCount} watch${reviewCount === 1 ? "" : "es"} need a decision before this import finishes.${reviewButton}${skip}`;
  } else if (status === "importing") {
    badge = '<span class="badge badge-warning">Importing</span>';
    const waitingOnTrackers = Object.values(getStatus().onboarding.backgroundImports.trackers || {})
      .some((item) => item?.enabled !== false && item?.status === "importing");
    const progress = entry?.progress || null;
    if (waitingOnTrackers) {
      detail = "Waiting for watch tracker imports to complete.";
    } else if (progress?.phase === "importing" && Number(progress.total) > 0) {
      detail = trackerImportProgressText(progress) || "Importing Silo watches into Plekt.";
    } else if (progress?.message) {
      detail = escapeHtml(progress.message);
    } else {
      detail = "Silo history is being imported.";
    }
  } else if (status === "skipped") {
    badge = '<span class="badge">Skipped</span>';
    detail = "Not imported. Setup continues without it.";
  }
  // Needs review is paused for a decision — never show the scanning bar.
  const barProgress = status === "importing" && entry?.progress?.phase === "importing"
    ? entry.progress
    : (status === "importing" && Number(entry?.progress?.total) > 0
      ? { done: entry.progress.done, total: entry.progress.total }
      : null);
  // A row still waiting for the trackers has not started, so it shows no bar.
  const waiting = detail === "Waiting for watch tracker imports to complete.";
  const bar = status === "preview_required" || status === "skipped" || waiting
    ? ""
    : importProgressBar(status, barProgress);
  return `<div class="setup-import-row" data-setup-silo-import-status${connectionId ? ` data-setup-silo-import-connection="${escapeAttribute(connectionId)}"` : ""}>${importIcon("silo")}<div class="setup-import-source"><b>${escapeHtml(label)}</b><span>Silo profile</span></div><div class="setup-import-result"><div class="setup-import-result-head">${badge}<span class="muted-copy">${detail}</span></div>${bar}</div></div>`;
}

// Providers with a bundled icon; the others keep an empty slot so names line up.
const IMPORT_ICON_PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo", "trakt", "simkl", "tautulli", "netflix"]);

function importIcon(provider) {
  const icon = IMPORT_ICON_PROVIDERS.has(provider) ? `<img class="user-card-server-icon" src="/icons/${provider}.svg?v=2.8.0.0.4" alt="" />` : "";
  return `<span class="setup-import-icon" aria-hidden="true">${icon}</span>`;
}

function importProgressRow(provider, name, info, pending = false, connectionId = "") {
  const providerLabel = getStatus().trackers.find((tracker) => tracker.provider === provider)?.label || webhookProviderName(provider);
  // A selected import can still be waiting for Continue (or a restart after cancel).
  // enabled=false alone is not "Not requested" when the setup intent is still selected.
  let status = "not_started";
  let waiting = false;
  // Skip import disables a failed or interrupted import; it no longer holds Continue.
  if (info?.enabled === false && ["failed", "cancelled", "preview_required"].includes(info?.status)) status = "skipped";
  else if (info?.status && info.status !== "not_started" && info.status !== "cancelled") status = info.status;
  else if (pending) status = "selected";
  else if (info?.status === "cancelled") status = "cancelled";
  else if (info?.enabled === false) status = "not_requested";
  let badge = `<span class="badge">Not requested</span>`;
  let detail = "This source was not selected for import.";
  if (status === "selected" && !MEDIA_SERVERS.includes(provider)) {
    // Trackers start from the Trackers step. One that a restart interrupted (or
    // that never started) gets its own button: Continue waits for it.
    badge = `<span class="badge">${info?.status === "cancelled" ? "Interrupted" : "Not imported"}</span>`;
    detail = `<button type="button" class="button-ghost button-small" data-setup-import-again="1">${info?.status === "cancelled" ? "Import again" : "Import"}</button>`;
  } else if (status === "selected") {
    badge = '<span class="badge">Selected</span>';
    detail = info?.status === "cancelled" ? "Interrupted. Starting again." : "Starting.";
  } else if (status === "importing") {
    // A null count means the server pull has not started yet.
    const waitingOnTrackers = waiting = MEDIA_SERVERS.includes(provider) && info?.itemCount == null && Object.values(getStatus().onboarding.backgroundImports.trackers || {}).some((entry) => entry?.enabled !== false && entry?.status === "importing");
    badge = `<span class="badge badge-warning">${waitingOnTrackers ? "Waiting" : "Importing"}</span>`;
    detail = waitingOnTrackers
      ? "Waiting for watch tracker imports to complete."
      : MEDIA_SERVERS.includes(provider) ? escapeHtml(serverImportText(info))
        : info?.progress?.total ? trackerImportProgressText(info.progress)
          : (info?.itemCount == null ? "Fetching watch history in the background." : `${info.itemCount} tracker items read so far.`);
  } else if (status === "complete" && MEDIA_SERVERS.includes(provider) && serverManualWatchReviewPending(info, connectionId, provider)) {
    const reviewCount = manualWatchReviewCount(info, connectionId);
    badge = '<span class="badge badge-warning">Needs review</span>';
    const reviewButton = connectionId
      ? ` <button type="button" class="button-ghost button-small" data-setup-manual-watch-review="${escapeAttribute(connectionId)}" data-setup-manual-watch-provider="${escapeAttribute(provider)}">Review ${reviewCount} watch${reviewCount === 1 ? "" : "es"}</button>`
      : "";
    const deferButton = connectionId
      ? ` <button type="button" class="button-ghost button-small" data-setup-manual-watch-defer="${escapeAttribute(connectionId)}">Review later</button>`
      : "";
    detail = `${reviewCount} need a date decision.${reviewButton}${deferButton}`;
  } else if (status === "complete") {
    badge = `<span class="badge badge-success">Complete</span>`;
    if (MEDIA_SERVERS.includes(provider)) {
      const remaining = liveManualWatchReviewCount(connectionId);
      const reviewButton = connectionId && remaining > 0
        ? ` <button type="button" class="button-ghost button-small" data-setup-manual-watch-review="${escapeAttribute(connectionId)}" data-setup-manual-watch-provider="${escapeAttribute(provider)}">Review ${remaining}</button>`
        : "";
      // Live 0 => omit historical "for review" from the line; Needs review
      // already covers remaining > 0, and deferred Complete with pending keeps it.
      detail = `${escapeHtml(serverImportText(info, { includeReview: remaining !== 0 }))}${remaining > 0 ? ` ${remaining} still pending.${reviewButton}` : ""}`;
    } else {
      detail = `${info.itemCount == null ? "Watch history import finished." : `${info.itemCount} items imported.`}`;
    }
  } else if (status === "failed") {
    badge = `<span class="badge badge-error">Failed</span>`;
    detail = `${escapeHtml(info.error || "The import could not be completed.")} <button type="button" class="button-ghost button-small" data-setup-import-retry="1">Retry</button> <button type="button" class="button-ghost button-small" data-setup-skip-source>Skip import</button>`;
  } else if (status === "cancelled") {
    badge = `<span class="badge">Cancelled</span>`;
    detail = "The import was cancelled.";
  } else if (status === "skipped") {
    badge = `<span class="badge">Skipped</span>`;
    detail = "Not imported. Setup continues without it.";
  } else if (!["not_started", "not_requested"].includes(status) && !MEDIA_SERVERS.includes(provider)) {
    // preview_required (a restore paused it) and other stops: start it again here.
    badge = `<span class="badge badge-warning">Stopped</span>`;
    detail = `${escapeHtml(info?.error || "The import stopped.")} <button type="button" class="button-ghost button-small" data-setup-import-again="1">Import again</button> <button type="button" class="button-ghost button-small" data-setup-skip-source>Skip import</button>`;
  }
  return `
    <div class="setup-import-row" data-setup-server="${escapeHtml(provider)}"${connectionId ? ` data-setup-connection-id="${escapeAttribute(connectionId)}"` : ""}>
      ${importIcon(provider)}
      <div class="setup-import-source"><b>${escapeHtml(name)}</b><span>${MEDIA_SERVERS.includes(provider) ? escapeHtml(providerLabel) : "Watch tracker"}</span></div>
      <div class="setup-import-result">
        <div class="setup-import-result-head">${badge}<span class="muted-copy">${detail}</span></div>
        ${status === "complete" && MEDIA_SERVERS.includes(provider) && serverManualWatchReviewPending(info, connectionId, provider)
          ? ""
          : waiting ? "" : importProgressBar(status, MEDIA_SERVERS.includes(provider) ? null : info?.progress)}
      </div>
    </div>`;
}

// Start fresh with nothing picked: see setup-truth.js.
function hasNothingToImport() {
  const status = getStatus();
  return nothingToImport(status, () => status.trackers.some((tracker) => tracker.connected && trackerImportPending(tracker.provider))
    || setupConnections(status).some((server) => server.tested && serverImportPending(serverChoiceKey(server), server.provider)));
}

function renderReview(hasTestedServer) {
  const s = getStatus();
  const testedServers = setupConnections(s).filter((server) => server.tested);
  const requiredWebhookServers = testedServers.filter((server) => webhookSetupRequired(server.provider));
  // Same rule as the Plugins step: a live plugin/webhook counts without a separate ack.
  const webhooksReady = requiredWebhookServers.every((server) => (
    Boolean(webhookAckForServer(s.onboarding.acknowledgements.webhooks, server, testedServers))
    || webhookPluginConfirmed(server.connectionId)
  ));
  const imports = [
    ...Object.values(s.onboarding.backgroundImports.servers || {}),
    ...Object.values(s.onboarding.backgroundImports.trackers || {}),
    ...Object.values(s.onboarding.backgroundImports.oneTime || {}).filter((entry) => entry?.source === "silo"),
  ].filter((entry) => entry?.enabled !== false && entry?.status !== "not_started");
  const completedImports = imports.filter((entry) => entry.status === "complete").length;
  const runningImports = imports.filter((entry) => entry.status === "importing").length;
  const backupConfig = getBackupData()?.plembfin?.config || {};
  const tmdbFailed = Boolean(s.metadata.tmdbConfigured && notWorking(state.savedConfig?.tmdb));
  const seerrFailed = Boolean(state.savedConfig?.seerr?.configured && notWorking(state.savedConfig.seerr));
  const rows = [
    { label: "Account security", detail: "Administrator account secured", status: "Ready", tone: "success" },
    {
      label: "Media Servers",
      detail: testedServers.map((server) => formatServerLabel(state.savedConfig, server, { peerTargets: testedServers }) || server.serverName || webhookProviderName(server.provider)).join(", ") || "None connected - tracking will be manual",
      status: `${testedServers.length} connected`, tone: testedServers.length ? "success" : "warning",
    },
    {
      label: "Metadata", detail: tmdbFailed ? "TMDB is saved but not working. Check its key in Settings" : s.metadata.tmdbConfigured ? "TMDB is configured for artwork and discovery" : "TMDB has not been configured",
      status: tmdbFailed ? "Not working" : s.metadata.tmdbConfigured ? "Configured" : "Not configured", tone: tmdbFailed ? "warning" : s.metadata.tmdbConfigured ? "success" : "muted",
    },
    updatesReviewRow(testedServers, webhooksReady),
    trackersReviewRow(s),
    {
      label: "Seerr",
      detail: seerrFailed ? "Seerr is saved but not working. Check its details in Settings" : s.seerr?.configured || state.savedConfig?.seerr?.configured
        ? "Media requests from detail pages are available"
        : "Not configured - can be added later in Settings",
      status: seerrFailed ? "Not working" : s.seerr?.configured || state.savedConfig?.seerr?.configured ? "Configured" : "Optional",
      tone: seerrFailed ? "warning" : s.seerr?.configured || state.savedConfig?.seerr?.configured ? "success" : "muted",
    },
    {
      label: "Imports",
      detail: runningImports ? `${runningImports} import${runningImports === 1 ? " is" : "s are"} still running in the background` : (imports.length ? "Selected watch-history imports finished" : "No history imports were requested"),
      status: runningImports ? `${runningImports} running` : `${completedImports} complete`, tone: runningImports ? "warning" : "success",
    },
    {
      label: "Options",
      detail: `${WATCH_IMPORT_MODES.find((option) => option.value === setupWatchImportMode())?.label || "Require review"}; fast local-network sync ${setupFastLocalPacing() ? "enabled" : "off"}`,
      status: "Saved", tone: "success",
    },
    {
      label: "Backups",
      detail: backupConfig.enabled
        ? `Daily encrypted backup at ${backupConfig.time || "03:00"}${backupConfig.remoteEnabled ? ", mirrored to remote storage" : ", stored locally"}`
        : "Not scheduled; this can be configured later in Settings",
      status: backupConfig.enabled ? "Scheduled" : "Optional", tone: backupConfig.enabled ? "success" : "muted",
    },
  ];
  return `
    <div class="setup-review-lead ${hasTestedServer ? "is-ready" : "is-optional"}">
      <span class="setup-review-mark" aria-hidden="true">${hasTestedServer ? "✓" : "!"}</span>
      <div><b>${hasTestedServer ? "Plekt is ready" : "Ready when you are"}</b><p>${hasTestedServer ? "Review your connections and open the dashboard when everything looks right." : "No media server is connected, so watches will need to be marked manually from search. Finish now and connect one anytime from Settings, or go back to add one first."}</p></div>
    </div>
    <div class="setup-review-list">
      ${rows.map((row) => `
        <div class="setup-review-row">
          <div class="setup-review-copy"><b>${escapeHtml(row.label)}</b><span>${escapeHtml(row.detail)}</span></div>
          <span class="badge ${row.tone === "success" ? "badge-success" : row.tone === "warning" ? "badge-warning" : row.tone === "error" ? "badge-error" : ""}">${escapeHtml(row.status)}</span>
        </div>`).join("")}
    </div>`;
}


return { hasNothingToImport, renderOverview, renderServers, renderMetadata, renderWebhooks, renderConnections, renderImports, importsSettled, siloImportNeedsStart, renderOptions, renderBackup, renderReview, updateBackupContinueAction, setPassphraseError, saveBackupSetup, remoteDestinations, hasEnabledDestination, renderRemoteDestinationsCard, mountBackupDestinations, webhookSetupRequired, importState, setupConnections, serverChoiceKey, webhookAckForServer };
}
