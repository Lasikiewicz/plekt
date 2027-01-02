import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, serviceIconMarkup } from "./utils.js?v=2.8.0.0.13";
import {
  formatServerLabel,
  formatServerTooltip,
  listConfiguredConnections,
  providerDisplayName,
} from "./server-disambiguation.js?v=2.8.0.0.13";

function connectionHostMatches(conn, hostLower) {
  if (!conn?.baseUrl || !hostLower) return { exactHost: false, hostnameOnly: false };
  try {
    const parsed = new URL(conn.baseUrl);
    // Plekt counts a connected server by address and port, also when the port is the default one.
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return {
      exactHost: parsed.host.toLowerCase() === hostLower || `${parsed.hostname.toLowerCase()}:${port}` === hostLower,
      hostnameOnly: parsed.hostname.toLowerCase() === hostLower,
    };
  } catch {
    return { exactHost: false, hostnameOnly: false };
  }
}

function outboundDestinationDisplay(item = {}, config = state.savedConfig, peers = []) {
  const host = String(item.host || "").trim();
  if (item.connectionId || item.serverId || item.serverName || item.provider || item.target) {
    const label = formatServerLabel(config, item, { peerTargets: peers }) || item.serverName || host;
    const tooltip = formatServerTooltip(config, item) || label;
    return { label, tooltip, provider: item.provider || item.target, hostNote: host && host !== label ? host : "" };
  }
  const hostLower = host.toLowerCase();
  const configured = listConfiguredConnections(config);
  const exact = configured.filter((c) => connectionHostMatches(c, hostLower).exactHost);
  const matches = exact.length ? exact : configured.filter((c) => connectionHostMatches(c, hostLower).hostnameOnly);
  if (matches.length === 1) {
    const conn = matches[0];
    const label = formatServerLabel(config, conn, { peerTargets: configured }) || host;
    const tooltip = formatServerTooltip(config, conn) || label;
    return { label, tooltip, provider: conn.provider, hostNote: host && host !== label ? host : "" };
  }
  if (matches.length > 1) {
    const label = matches.map((c) => formatServerLabel(config, c, { peerTargets: configured })).filter(Boolean).join(", ") || host;
    const tooltip = matches.map((c) => formatServerTooltip(config, c)).filter(Boolean).join(" | ") || label;
    const providers = new Set(matches.map((c) => c.provider));
    return { label, tooltip, provider: providers.size === 1 ? matches[0].provider : "", hostNote: host };
  }
  return { label: host, tooltip: host, hostNote: "" };
}

function normalizeMatchFailureConnections(matchFailures = {}) {
  if (Array.isArray(matchFailures?.connections)) {
    return matchFailures.connections.filter((entry) => Number(entry?.rowCount || 0) > 0);
  }
  if (!matchFailures || typeof matchFailures !== "object") return [];
  return ["plex", "emby", "jellyfin"]
    .map((provider) => (matchFailures[provider] && typeof matchFailures[provider] === "object"
      ? { connectionId: "", provider, serverId: "", serverName: "", ...matchFailures[provider] }
      : null))
    .filter((entry) => Number(entry?.rowCount || 0) > 0);
}

export function renderSyncHealthMarkup(health = {}, config = state.savedConfig) {
  const counts = health.counts || {};
  const destinations = health.outbound?.destinations || [];
  const matchConnections = normalizeMatchFailureConnections(health.matchFailures);
  return `
    <div class="sync-health-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--space-3);">
      ${Object.entries(counts).map(([key, item]) => {
        const value = typeof item === "object" ? item.value : item;
        const status = typeof item === "object" ? item.status : "normal";
        const formattedKey = key.replaceAll(/([A-Z])/g, " $1");
        return `
          <div class="sync-health-metric">
            <div style="display: grid; gap: 2px;">
              <span style="font-size: 0.78rem; color: var(--muted); text-transform: capitalize;">${escapeHtml(formattedKey)}</span>
              <strong style="font-size: 1.15rem; color: var(--text); font-weight: 800;">${Number(value || 0).toLocaleString()}</strong>
              <small style="font-size: 0.75rem; color: var(--muted);">${escapeHtml(status)}</small>
            </div>
          </div>
        `;
      }).join("")}
    </div>
    ${destinations.length ? `
      <div style="margin-top: var(--space-3); display: flex; flex-direction: column; gap: var(--space-2);">
        <b style="font-size: 0.85rem; color: var(--text); font-weight: 700;">Outbound pressure</b>
        <div class="sync-health-destinations" style="display: flex; flex-direction: column; gap: var(--space-2);">
          ${destinations.map((item) => {
            const dest = outboundDestinationDisplay(item, config, destinations);
            return `
              <div class="sync-health-dest-row" title="${escapeAttribute(dest.tooltip)}">
                <b style="color: var(--text); font-weight: 700; font-size: 0.88rem;">${serviceIconMarkup(dest.provider)}${escapeHtml(dest.label)}</b>
                <span style="color: var(--muted); font-size: 0.8rem;">${dest.hostNote ? `${escapeHtml(dest.hostNote)} · ` : ""}${Number(item.requests || 0)} requests · ${Number(item.throttled || 0)} throttled · ${Number(item.cooldowns || 0)} cooldowns</span>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    ` : ""}
    ${matchConnections.length ? `
      <div style="margin-top: var(--space-3); display: flex; flex-direction: column; gap: var(--space-2);">
        <b style="font-size: 0.85rem; color: var(--text); font-weight: 700;">Unmatched sync items</b>
        <div class="sync-health-destinations" style="display: flex; flex-direction: column; gap: var(--space-2);">
          ${matchConnections.map((entry) => {
            const label = formatServerLabel(config, entry, { peerTargets: matchConnections })
              || providerDisplayName(entry.provider)
              || entry.serverName
              || entry.connectionId;
            const tooltip = formatServerTooltip(config, entry) || label;
            const sampleNames = (Array.isArray(entry.samples) ? entry.samples : [])
              .slice(0, 3)
              .map((s) => s.show_title || s.title)
              .filter(Boolean);
            const fullTip = sampleNames.length ? `${tooltip} — e.g. ${sampleNames.join(", ")}` : tooltip;
            return `
              <div class="sync-health-dest-row" title="${escapeAttribute(fullTip)}">
                <b style="color: var(--text); font-weight: 700; font-size: 0.88rem;">${serviceIconMarkup(entry.provider)}${escapeHtml(label)}</b>
                <span style="color: var(--muted); font-size: 0.8rem;">${Number(entry.rowCount || 0)} rows · ${Number(entry.uniqueMediaCount || 0)} titles (${Number(entry.movies || 0)} movies, ${Number(entry.episodes || 0)} episodes)</span>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    ` : ""}
    ${(health.recommendations || []).length ? `
      <div style="margin-top: var(--space-3); display: flex; flex-direction: column; gap: var(--space-2);">
        ${health.recommendations.map((item) => `
          <div class="sync-preview-warning-card">
            <span style="color: var(--text); font-size: 0.82rem; line-height: 1.45;">${escapeHtml(item)}</span>
          </div>
        `).join("")}
      </div>
    ` : ""}
  `;
}

export function initHealthTools() {
  const button = document.querySelector("#refreshSyncHealthButton");
  const panel = document.querySelector("#syncHealthPanel");
  if (!button || !panel) return;
  button.addEventListener("click", () => loadSyncHealth(panel, button));
}
export async function loadSyncHealth(panel = document.querySelector("#syncHealthPanel"), button = document.querySelector("#refreshSyncHealthButton")) {
  if (!panel) return;
  if (button) button.disabled = true;
  panel.innerHTML = "<p style='color: var(--muted); padding: var(--space-2);'>Loading sync health…</p>";
  try {
    const response = await fetch("/api/health/sync", { headers: buildAuthHeaders(state.token), cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Health check failed");
    panel.innerHTML = renderSyncHealthMarkup(body.health || {}, state.savedConfig);
  } catch (error) {
    panel.innerHTML = `<p class="sync-preview-state error" style="color: var(--red); padding: var(--space-2);">${escapeHtml(error.message)}</p>`;
  } finally {
    if (button) button.disabled = false;
  }
}
