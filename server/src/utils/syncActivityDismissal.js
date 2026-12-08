import { DISMISSED_TRAKT_NOT_FOUND_DETAIL } from "./traktDismissals.js";

const FAILURE_STATUSES = new Set(["error", "failed"]);

function normalizedStatus(value) {
  return String(value ?? "").trim().toLowerCase();
}

/** Return true when a sync activity entry currently represents an active issue. */
export function isSyncActivityProblem(entry = {}) {
  const status = normalizedStatus(entry.status);
  if (FAILURE_STATUSES.has(status)) return true;
  if (status !== "partial") return false;
  return (Array.isArray(entry.targetStates) ? entry.targetStates : [])
    .some((target) => FAILURE_STATUSES.has(normalizedStatus(target?.status)));
}

/** Build the in-place sync_history update payload when dismissing a current sync activity issue. */
export function buildSyncActivityDismissalUpdate(entry = {}, {
  scope = "item",
  isTraktNotFound = false,
  statusFromTargetStates,
  dismissedAt = Date.now(),
} = {}) {
  if (!isSyncActivityProblem(entry)) {
    throw Object.assign(new Error("This sync activity entry has no active issue to dismiss"), { status: 409 });
  }
  const dismissalScope = String(scope || "").trim().toLowerCase() === "show" ? "show" : "item";
  const previousDismissals = Array.isArray(entry.rawPayloadDebug?.dismissalHistory)
    ? entry.rawPayloadDebug.dismissalHistory
    : [];
  const rawTargets = Array.isArray(entry.targetStates) ? entry.targetStates : [];

  if (isTraktNotFound) {
    const targetStates = rawTargets.map((target) => {
      const targetName = normalizedStatus(target?.target);
      const status = normalizedStatus(target?.status);
      const detail = `${target?.detail || ""} ${entry.details || ""}`;
      if (targetName !== "trakt" || !FAILURE_STATUSES.has(status) || !/not[_ -]?found/i.test(detail)) {
        return target;
      }
      return { ...target, target: "trakt", status: "skipped", detail: DISMISSED_TRAKT_NOT_FOUND_DETAIL };
    });
    const remainingFailures = targetStates
      .filter((target) => FAILURE_STATUSES.has(normalizedStatus(target?.status)))
      .map((target) => normalizedStatus(target?.target))
      .filter(Boolean);
    const details = `Trakt match error dismissed: Trakt does not have this show.${remainingFailures.length ? ` Remaining failed targets: ${[...new Set(remainingFailures)].join(", ")}.` : ""}`;
    return {
      status: statusFromTargetStates(targetStates),
      details,
      targetStates,
      rawPayloadDebug: {
        ...entry.rawPayloadDebug,
        dismissalHistory: [
          ...previousDismissals,
          { timestamp: dismissedAt, target: "trakt", reason: "not_found", scope: dismissalScope },
        ].slice(-10),
      },
      dismissedTarget: "trakt",
      isTraktNotFound: true,
    };
  }

  let hadFailedTarget = false;
  const failedTargets = [];
  const targetStates = rawTargets.map((target) => {
    const status = normalizedStatus(target?.status);
    if (!FAILURE_STATUSES.has(status)) return target;
    hadFailedTarget = true;
    const targetName = normalizedStatus(target?.target || target?.provider);
    if (targetName) failedTargets.push(targetName);
    return { ...target, status: "skipped", detail: "Dismissed by user" };
  });
  const failedTargetsLabel = [...new Set(failedTargets)].join(", ");
  const nextStatus = targetStates.length > 0 && hadFailedTarget
    ? statusFromTargetStates(targetStates)
    : "skipped";
  const dismissalTarget = failedTargetsLabel || "issue";
  return {
    status: nextStatus,
    details: "Issue dismissed by user.",
    targetStates,
    rawPayloadDebug: {
      ...entry.rawPayloadDebug,
      dismissalHistory: [
        ...previousDismissals,
        { timestamp: dismissedAt, target: dismissalTarget, reason: "user_dismissed", scope: dismissalScope },
      ].slice(-10),
    },
    dismissedTarget: dismissalTarget,
    isTraktNotFound: false,
  };
}
