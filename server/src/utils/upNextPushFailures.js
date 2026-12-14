// Explains why a configured provider was left out of an Up Next push's
// pushedProviders. The push decision is unchanged; this only names the first
// cause per provider so a "failed" sync status can be traced from the log and
// from the persisted syncStatus.railFailedProviders.
const MAX_REASON_LENGTH = 160;

function shortReason(value) {
  const reason = String(value ?? "").replace(/\s+/g, " ").trim();
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH - 3)}...` : reason;
}

function failureReason(provider, { providerRails, mirrorIncompleteProviders, mirrorHides, legacyRailCleanup, progress }) {
  const rail = providerRails.find((entry) => entry.provider === provider);
  if (["failed", "partial", "unverified"].includes(rail?.status)) {
    const detail = rail.reason || (rail.failed_count ? `${rail.failed_count} rail write${rail.failed_count === 1 ? "" : "s"} failed` : rail.unverified_count ? `${rail.unverified_count} rail write${rail.unverified_count === 1 ? "" : "s"} unverified` : "no reason reported");
    return `rail ${rail.status}: ${detail}`;
  }
  if (mirrorIncompleteProviders.has(provider)) return "mirror hides were incomplete";
  const hide = mirrorHides.find((entry) => entry.provider === provider && ["failed", "unverified"].includes(entry.status));
  if (hide) return `mirror hide ${hide.status}: ${hide.reason || hide.title || "unknown"}`;
  const cleanup = legacyRailCleanup.find((entry) => entry.provider === provider && (["failed", "unverified"].includes(entry.status) || ["failed", "unverified"].includes(entry.verification?.status)));
  if (cleanup) return `legacy rail cleanup ${cleanup.verification?.status || cleanup.status}: ${cleanup.verification?.reason || cleanup.reason || cleanup.title || "unknown"}`;
  const errored = progress.find((entry) => entry.status === "error");
  if (errored) return `progress error: ${errored.details || errored.title || "unknown"}`;
  const target = progress.flatMap((entry) => entry.targetStates || []).find((state) => (
    state.target === provider && (
      ["failed", "error", "rejected", "partial", "unverified"].includes(state.status)
      || ["failed", "unverified"].includes(state.verification?.status)
    )
  ));
  return target ? `progress write ${target.verification?.status || target.status}` : "";
}

// Returns { pushedProviders, railFailedProviders } and logs one warning per
// provider that was not pushed.
export function classifyUpNextPush({ pushProviders, providerRails, mirrorIncompleteProviders, mirrorHides, legacyRailCleanup, progress }) {
  const context = { providerRails, mirrorIncompleteProviders, mirrorHides, legacyRailCleanup, progress };
  const pushedProviders = [];
  const railFailedProviders = [];
  for (const provider of pushProviders) {
    const reason = failureReason(provider, context);
    if (!reason) {
      pushedProviders.push(provider);
      continue;
    }
    const short = shortReason(reason);
    railFailedProviders.push({ provider, reason: short });
    console.warn(`[up-next] ${provider} was not pushed: ${short}`);
  }
  return { pushedProviders, railFailedProviders };
}
