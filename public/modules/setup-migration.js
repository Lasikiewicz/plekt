import { escapeHtml, escapeAttribute } from "./utils.js?v=2.8.0.0.13";
import { currentInitialSyncSummary } from "./initial-sync.js?v=2.8.0.0.13";

// Two goals only. Legacy migrate/together remain readable for mid-setup installs.
const goals = {
  merge: ["Full Plekt", "Import from every connected tracker and media server, then fill in missing watches. Nothing is sent to a tracker set to Import only."],
  fresh: ["Start fresh", "Skip historical imports. New activity can still sync according to your server roles."],
};

// Full Plekt is the default path: every eligible source is suggested for import.
export const DEFAULT_SETUP_GOAL = "merge";

export function suggestedImport(goal, provider) {
  if (goal === "fresh") return false;
  // Legacy Plex-oriented goals still only suggest Plex until the user picks again.
  if (goal === "migrate" || goal === "together") return provider === "plex";
  return true;
}

function selectedGoal(goal) {
  if (goals[goal]) return goal;
  if (!goal) return DEFAULT_SETUP_GOAL;
  // migrate/together are no longer offered; leave radios unset until they choose.
  return "";
}

function setupGoalChoices(goal) {
  const selected = selectedGoal(goal);
  return Object.entries(goals).map(([key, [label, hint]]) => `<label class="settings-choice-option">
      <input type="radio" name="setupGoal" data-setup-goal value="${key}" ${selected === key ? "checked" : ""}>
      <span class="settings-choice-option-body"><b>${label}</b><span class="settings-choice-option-description settings-choice-option-description--block">${hint}</span></span></label>`).join("");
}

export function setupGoal(status) {
  if (!status?.onboarding?.initialSyncEligible) return "";
  const goal = status.onboarding.acknowledgements?.migration?.goal;
  // A section+h3, not a fieldset legend: legends sit on the border and look
  // half outside the card. Choices stay in their own grid for gap support.
  return `<section class="settings-card setup-migration">
    <h3 id="setup-goal-heading">What would you like to do?</h3>
    <div class="setup-migration-choices" role="radiogroup" aria-labelledby="setup-goal-heading">${setupGoalChoices(goal)}</div>
  </section>`;
}

export const destinationCountHint = (selected, total) => (total ? `${selected} of ${total} · expand to choose` : "No connected apps yet");

export function destinationReview(status) {
  const review = status?.migrationReview;
  if (!review) return "";
  const excluded = status.onboarding.acknowledgements?.migration?.excluded || [];
  const selectedCount = review.targets.filter((t) => !excluded.includes(t.key)).length;
  const blocked = review.targets.filter((t) => t.reason);
  const summaryHint = destinationCountHint(selectedCount, review.targets.length);
  const rows = review.targets.map((t) => {
    const blockedReason = t.reason ? `<span class="muted-copy setup-destination-row-note">${escapeHtml(t.reason)}</span>` : "";
    const libraries = t.libraries?.length ? `<span class="muted-copy setup-destination-row-note">${escapeHtml(t.libraries.join(", "))}</span>` : "";
    return `<label class="setup-destination-row">
      <input type="checkbox" data-destination-target="${escapeAttribute(t.key)}" ${excluded.includes(t.key) ? "" : "checked"}>
      <span class="setup-destination-row-main"><b>${escapeHtml(t.label)}</b>${libraries}${blockedReason}</span>
    </label>`;
  }).join("") || "<p class=\"muted-copy\">No connected apps.</p>";
  return `<details class="settings-card setup-migration setup-destination-review">
    <summary class="setup-destination-summary">
      <span class="setup-destination-summary-main">
        <b>Optional first push to your apps</b>
        <span class="muted-copy" data-destination-count>${escapeHtml(summaryHint)}</span>
      </span>
    </summary>
    <div class="setup-destination-body">
      ${status.onboarding.pushSync?.status === "interrupted" ? '<p role="status">Previous push stopped. Continue retries the apps still ticked.</p>' : ""}
      <p class="muted-copy setup-step-intro">Ticked apps get watches they are missing when you Continue. Untick to skip.</p>
      <div class="setup-destination-list">${rows}</div>
      ${blocked.length ? '<p class="muted-copy">Fix a blocked app in Media Servers (Silo needs outbound writeback), then return here.</p>' : ""}
    </div>
  </details>`;
}

// The first outward transfer, once Continue has armed it. It runs in the
// background and is followed in Sync Activity, not on this step. Not started
// and interrupted jobs still show the destination choices so Continue can
// (re)arm.
export function armedTransfer() {
  const data = currentInitialSyncSummary();
  const status = String(data?.status || "");
  return !status || status === "not_started" || status === "interrupted" ? null : data;
}

// Import & sync only pulls history into Plekt. Continue stays disabled until
// every chosen import is in; it then starts the sync out in the background.
export function importsActionsMarkup({ settled = true } = {}) {
  if (!settled) {
    return `<span class="setup-continue-group"><span class="muted-copy setup-import-continue-note">Continue unlocks when every import is in.</span><button type="button" class="button-primary" data-setup-action="continue" disabled>Continue</button></span>`;
  }
  return `<button type="button" class="button-primary" data-setup-action="continue">Continue</button>`;
}
