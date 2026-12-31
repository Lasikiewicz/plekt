// What setup may claim: which steps are done, and what the Review step says is connected.

// Options and Import & sync have defaults, so they are done only after Continue was pressed on them.
export function stepConfirmed(status, step) {
  const onboarding = status?.onboarding;
  return onboarding?.runState === "completed" || Boolean(onboarding?.acknowledgements?.confirmedSteps?.includes(step));
}

// An answer asked for before the save landed must not take the mark away again.
export function keepConfirmedSteps(previous, next) {
  const shown = previous?.onboarding?.acknowledgements?.confirmedSteps;
  if (!shown?.length || !next?.onboarding || next.onboarding.startedAt !== previous.onboarding.startedAt) return;
  const acknowledgements = (next.onboarding.acknowledgements ||= {});
  acknowledgements.confirmedSteps = [...new Set([...(acknowledgements.confirmedSteps || []), ...shown])];
}

/** Saves that Continue was pressed. Returns the save, or null when there is nothing to save. */
export function confirmStep(status, step, api) {
  if (!status?.onboarding || !["options", "imports"].includes(step)) return null;
  const acknowledgements = (status.onboarding.acknowledgements ||= {});
  if (acknowledgements.confirmedSteps?.includes(step)) return null;
  acknowledgements.confirmedSteps = [...(acknowledgements.confirmedSteps || []), step];
  return api("/api/setup/step", { method: "POST", body: JSON.stringify({ stepConfirmed: step }) });
}

export function setupStepDone(id, { status, config, backup, isPreClaim, connections, serversMissingLibraries, webhookSetupRequired, webhookAckForServer, webhookPluginConfirmed, importsSettled, notWorking = () => false }) {
  if (!status) return false;
  const { trackers, metadata, seerr, onboarding } = status;
  const testedServers = connections().filter((server) => server.tested);
  if (id === "overview") return !isPreClaim;
  if (id === "servers") return testedServers.length > 0 && !serversMissingLibraries().length;
  if (id === "metadata") return Boolean(metadata.tmdbConfigured) && !notWorking(config?.tmdb);
  if (id === "webhooks") {
    return testedServers.length > 0 && testedServers
      .filter((server) => webhookSetupRequired(server.provider))
      .every((server) => Boolean(webhookAckForServer(onboarding.acknowledgements.webhooks, server, testedServers)) || webhookPluginConfirmed(server.connectionId));
  }
  if (id === "seerr") return Boolean(seerr?.configured || config?.seerr?.configured || config?.tautulli?.configured);
  if (id === "trackers") return trackers.some((tracker) => tracker.connected) || onboarding.acknowledgements.trackersSkipped;
  if (id === "imports") return stepConfirmed(status, id) && importsSettled();
  if (id === "options") return stepConfirmed(status, id);
  if (id === "backup") return Boolean(backup?.plembfin?.config?.enabled);
  return false;
}

export function updatesReviewRow(testedServers, webhooksReady) {
  const providers = new Set(testedServers.map((server) => server.provider));
  const hooked = [providers.has("emby") && "Emby", providers.has("jellyfin") && "Jellyfin"].filter(Boolean).join(" and ");
  if (!testedServers.length) {
    return { label: "Updates", detail: "No media server is connected, so there are no live updates to set up", status: "None", tone: "muted" };
  }
  if (!webhooksReady) {
    return { label: "Updates", detail: `${hooked.includes(" and ") ? "An Emby or Jellyfin" : `The ${hooked}`} webhook still needs confirmation`, status: "Setup pending", tone: "warning" };
  }
  const parts = [
    hooked ? `${hooked} plugin or webhook updates are set up` : "",
    providers.has("plex") ? "Plex updates are automatic" : "",
    providers.has("silo") ? "Silo live playback uses its monitoring key" : "",
  ].filter(Boolean);
  return { label: "Updates", detail: `${parts.join("; ")}${hooked ? "" : ". No webhook setup is needed"}`, status: "Ready", tone: "success" };
}

// A tracker disconnected after its import keeps the import record, so it is still reported.
export function trackersReviewRow(status) {
  const trackers = status.trackers || [];
  const imports = status.onboarding?.backgroundImports?.trackers || {};
  const connected = trackers.filter((tracker) => tracker.connected);
  const removed = trackers.filter((tracker) => !tracker.connected && imports[tracker.provider]?.status === "complete");
  const detail = [
    ...connected.map((tracker) => `${tracker.label}${tracker.username ? ` as ${tracker.username}` : ""}`),
    ...removed.map((tracker) => `${tracker.label}: history was imported, now disconnected`),
  ].join(", ") || (status.onboarding?.acknowledgements?.trackersSkipped ? "Watch tracker connections were skipped" : "No watch tracker is connected");
  return {
    label: "Trackers",
    detail,
    status: connected.length ? "Connected" : removed.length ? "Disconnected" : "Optional",
    tone: connected.length ? "success" : "muted",
  };
}

// Start fresh with nothing picked and an empty history: later steps have no older watches to talk about.
export function nothingToImport(status, importPending) {
  if (status?.onboarding?.acknowledgements?.migration?.goal !== "fresh" || Number(status.watchHistoryCount) > 0) return false;
  const imports = status.onboarding.backgroundImports || {};
  const active = [imports.servers, imports.trackers, imports.oneTime].flatMap((group) => Object.values(group || {}))
    .some((entry) => entry?.enabled !== false && ["importing", "complete", "failed", "preview_required"].includes(entry?.status));
  return !active && !importPending();
}

// With nothing older to send the first push is empty and its list is not shown, so an app that cannot receive must not
// stop Continue: it is left out instead.
export function firstPushExclusions(review, excluded, nothingToSend) {
  if (!nothingToSend) return excluded;
  return [...new Set([...excluded, ...(review?.targets || []).filter((target) => target.reason).map((target) => target.key)])];
}
