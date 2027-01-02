import { getStoredLibraryMonitoringRevision, loadMediaConfig } from "./configStore.js";
import { getWatchRecordByIdLight } from "./dataRepo.js";
import { getProviderLibrarySelection, isNonVideoMediaType, LIBRARY_MONITORING_PROVIDERS, resolveItemLibraryMembership } from "./librarySelection.js";
import { getMediaConnectionById } from "./mediaConnectionRepo.js";
import { fetchSiloCatalogItemMembership } from "./siloSyncClient.js";
import { inboundTargetConnectionId } from "./syncConnectionRouting.js";
import { runAsAdmin } from "./userContext.js";
import { normalizeWatchProvenance } from "./watchProvenance.js";

async function authorizeQueuedSiloWatch(media, current, itemId) {
  if (isNonVideoMediaType(media.type || media.media_type)) return null;
  const sourceConnectionId = inboundTargetConnectionId(media, "silo");
  const originatingWatch = !sourceConnectionId && media.watchRecordId
    ? await getWatchRecordByIdLight(media.watchRecordId)
    : null;
  const connectionId = sourceConnectionId || inboundTargetConnectionId(originatingWatch || {}, "silo");
  const connection = current.connections?.[connectionId];
  if (connection?.provider !== "silo") return null;

  const selection = getProviderLibrarySelection(current, connectionId);
  const sourceServerId = media.sourceServerId || media.source_server_id || originatingWatch?.source_server_id;
  const sourceLibraryId = String(media.libraryId || "").trim();
  if (!selection.connected || !selection.hasSelectedLibraries
    || (sourceServerId && sourceServerId !== connection.serverId)
    || (sourceLibraryId && !selection.selectedIdSet.has(sourceLibraryId))) return null;

  const membership = await fetchSiloCatalogItemMembership({
    baseUrl: connection.baseUrl,
    apiKey: connection.apiKey,
    profileId: connection.profileId,
    contentId: itemId,
    searchTitle: media.showTitle || media.title,
    selectedLibraryIds: selection.selectedIds,
    lane: "sync",
  }).catch(() => null);
  if (!membership?.libraryId || !selection.selectedIdSet.has(membership.libraryId)
    || (sourceLibraryId && !membership.libraryIds.includes(sourceLibraryId))) return null;

  const isCurrent = () => getMediaConnectionById(connectionId)?.status === "connected"
    && getStoredLibraryMonitoringRevision("silo", connectionId) === selection.revision;
  return isCurrent() ? isCurrent : null;
}

export async function authorizeQueuedLibraryWatch(media, config = null) {
  if (media.source === "plex_personal_media") return null;
  const source = String(media.source || "").trim().toLowerCase().split("_")[0];
  if (!LIBRARY_MONITORING_PROVIDERS.includes(source)) return () => true;
  // Some internal callers provide a synthetic provider configuration.
  if (config && !config.libraryMonitoring && !config[source]?.libraryMonitoringEnforced) return () => true;
  const current = await loadMediaConfig();
  const provenance = normalizeWatchProvenance(media.watchProvenance || media.watch_provenance);
  const itemId = media.itemId || media.providerItemId || provenance?.item_id || provenance?.itemId;
  if (!itemId) return null;
  if (source === "silo") return authorizeQueuedSiloWatch(media, current, itemId);
  // The item ID belongs to the server the watch came from, which need not be the main one of its type.
  const sourceConnectionId = inboundTargetConnectionId(media, source);
  const connectionId = current.connections?.[sourceConnectionId]?.provider === source && current[source]?.connectionId !== sourceConnectionId ? sourceConnectionId : "";
  const decision = await resolveItemLibraryMembership(source, current, {
    type: media.type || media.media_type,
    itemId,
  }, { connectionId });
  if (!decision.allowed) return null;
  const selection = getProviderLibrarySelection(await loadMediaConfig(), connectionId || source);
  if (!selection.hasSelectedLibraries || selection.revision !== decision.revision
    || !selection.selectedIdSet.has(decision.libraryId)) return null;
  if (connectionId) return () => getStoredLibraryMonitoringRevision(source, connectionId) === selection.ownRevision;
  // An inherited choice (a linked user without their own) stays current while
  // the user still has none and the administrator's choice is unchanged.
  const isCurrent = selection.inheritedFromAdmin
    ? () => getStoredLibraryMonitoringRevision(source) === selection.ownRevision
      && runAsAdmin(() => getStoredLibraryMonitoringRevision(source)) === decision.revision
    : () => getStoredLibraryMonitoringRevision(source) === decision.revision;
  return isCurrent() ? isCurrent : null;
}
