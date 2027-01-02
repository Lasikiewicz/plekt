// Source badge that names the server when two or more servers of the same
// platform are connected (Decision A4), as Sync Activity does. Used by the
// Manual Watch review cards.
import { escapeAttribute, escapeHtml, platformIconMarkup, sourceBadgeHtml, sourceClass } from "./utils.js?v=2.8.0.0.12";
import { MEDIA_SERVER_PROVIDERS, formatServerLabel, formatServerTooltip, hasMultipleConnectionsForProvider } from "./server-disambiguation.js?v=2.8.0.0.12";

function reviewConnectionRef(source, review = {}) {
  const media = review.media || {};
  return {
    provider: source,
    connectionId: String(review.connection_id || review.connectionId || media.source_connection_id || media.sourceConnectionId || media.connectionId || "").trim(),
    serverId: String(review.server_id || review.serverId || media.source_server_id || media.sourceServerId || media.serverId || "").trim(),
  };
}

/** Badge text for a review's source: the server name with 2+ servers of its platform, else the platform. */
export function serverSourceLabel(config, source, review = {}) {
  const provider = String(source || "").trim().toLowerCase();
  if (!MEDIA_SERVER_PROVIDERS.includes(provider) || !hasMultipleConnectionsForProvider(config, provider)) return "";
  const ref = reviewConnectionRef(provider, review);
  if (!ref.connectionId && !ref.serverId) return "";
  const label = formatServerLabel(config, ref);
  return label && label.toLowerCase() !== provider ? label : "";
}

/** sourceBadgeHtml() that names the server when the platform has 2+ servers. */
export function serverSourceBadgeHtml(config, source, review = {}) {
  const label = serverSourceLabel(config, source, review);
  if (!label) return sourceBadgeHtml(source);
  const tooltip = formatServerTooltip(config, reviewConnectionRef(String(source).toLowerCase(), review));
  return `<span class="source-badge source-badge--icon ${sourceClass(source)}" title="${escapeAttribute(tooltip)}">${platformIconMarkup(source)}<span>${escapeHtml(label)}</span></span>`;
}
