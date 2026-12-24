// Silo Import & sync click handlers (retry / review / import again).
export async function handleSiloSetupClick(event, {
  api,
  loadSetupStatus,
  showSetupError,
  setMessage,
  setupConnections,
  cachedStatus,
  state,
  findConnection,
  formatServerLabel,
  monitoredLibraryNames,
  loadRouteModule,
}) {
  const siloRetryButton = event.target.closest("[data-setup-silo-retry]");
  if (siloRetryButton) {
    const connectionId = siloRetryButton.dataset.setupSiloRetry || "";
    siloRetryButton.disabled = true;
    try {
      await api("/api/setup/import", {
        method: "POST",
        body: JSON.stringify({ target: "silo", action: "start", connectionId }),
      });
      await loadSetupStatus();
    } catch (error) {
      showSetupError(error.message);
      siloRetryButton.disabled = false;
    }
    return true;
  }

  const siloImportButton = event.target.closest("[data-setup-silo-history-import]");
  if (!siloImportButton) return false;

  const connectionId = siloImportButton.dataset.setupSiloHistoryImport || "";
  const resumeJobId = siloImportButton.dataset.setupSiloResumeJob || "";
  const servers = setupConnections(cachedStatus);
  const server = servers.find((item) => item.provider === "silo" && item.tested && item.connectionId === connectionId);
  const savedConnection = findConnection(state.savedConfig || {}, connectionId);
  if (!server || !connectionId) {
    setMessage("This Silo connection is no longer available. Refresh setup and try again.", "error");
    return true;
  }
  try {
    const mod = await loadRouteModule("silo-history-import");
    mod.openSiloHistoryImportModal({
      connectionId,
      resumeJobId,
      connectionLabel: formatServerLabel(state.savedConfig, server, { peerTargets: servers.filter((item) => item.provider === "silo") }) || server.serverName || "Silo",
      profileName: server.profileName || server.remoteUsername || "",
      serverUrl: server.baseUrl || "",
      selectedLibraries: monitoredLibraryNames(state.savedConfig || {}, connectionId),
      syncRole: savedConnection?.sync || server.syncRole || null,
      setup: true,
      waitsForFirstTransfer: cachedStatus?.onboarding?.initialSyncEligible === true,
      onImported: () => loadSetupStatus().catch(() => {}),
    });
  } catch (error) {
    setMessage(error?.message || "Could not open Silo history import.", "error");
  }
  return true;
}
