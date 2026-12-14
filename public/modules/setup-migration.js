import { escapeHtml, escapeAttribute } from "./utils.js?v=2.5.0.1.1";

const goals = {
  migrate: ["Move from Plex", "Start with Plex history. For a one-way move, set Plex to Send only and the new server to Receive only."],
  together: ["Keep using Plex alongside other servers", "Start with Plex history. Choose Two-way on each server where you want new plays to travel in both directions."],
  merge: ["Combine existing histories", "Import from all selected servers. A watch on any source can be added to the others. Review each Silo profile separately."],
  fresh: ["Start fresh", "Skip historical imports. New activity can still sync according to your server roles."],
};

export function suggestedImport(goal, provider) {
  if (goal === "fresh") return false;
  if (goal === "migrate" || goal === "together") return provider === "plex";
  return true;
}

export function setupGoal(status) {
  if (!status?.onboarding?.initialSyncEligible) return "";
  const goal = status.onboarding.acknowledgements?.migration?.goal;
  return `<fieldset class="settings-card setup-migration"><legend>What would you like to do?</legend>
    ${Object.entries(goals).map(([key, [label, hint]]) => `<label class="settings-choice-option">
      <input type="radio" name="setupGoal" data-setup-goal value="${key}" ${goal === key ? "checked" : ""}>
      <span class="settings-choice-option-body"><b>${label}</b><span class="settings-choice-option-description settings-choice-option-description--block">${hint}</span></span></label>`).join("")}
    <p class="muted-copy">These suggestions change pending imports only. You can edit each choice. Started imports and ongoing roles stay unchanged. Two-way servers can contribute activity later.</p>
    <p>Media files stay on your servers. Initial sync adds missing watched flags, preserving existing watches. Original dates depend on the server. Repeat plays, resume positions and Up Next are separate.</p>
    <a href="https://plekt.net/docs/run-plex-with-emby-or-jellyfin/" target="_blank" rel="noopener">Plex migration guide</a></fieldset>`;
}

export function destinationReview(status) {
  const review = status?.migrationReview;
  if (!review) return "";
  const excluded = status.onboarding.acknowledgements?.migration?.excluded || [];
  return `<section class="settings-card setup-migration"><h3>Where missing watches will go</h3>
    ${status.onboarding.pushSync?.status === "interrupted" ? '<p role="status">The previous transfer stopped. Continue will recheck the selected destinations and send only missing watches.</p>' : ""}
    <p>Check the imports above. Continue sends missing watches to each ready destination unless you exclude it. Counts appear after scanning. Exclusions apply only to this first transfer.</p>
    ${review.targets.map(t => `<label class="settings-choice-option">
      <input type="checkbox" data-exclude-target="${escapeAttribute(t.key)}" ${excluded.includes(t.key) ? "checked" : ""}>
      <span class="settings-choice-option-body"><b>${escapeHtml(t.label)} · Exclude from this transfer</b>
      <span class="settings-choice-option-description settings-choice-option-description--block">${escapeHtml([t.role, t.libraries?.join(", "), t.reason || "Ready to receive"].filter(Boolean).join(" · "))}</span></span></label>`).join("") || "<p>No connected destinations.</p>"}
    <p class="muted-copy">Fix blocked connections in Media Servers or exclude them here. A Silo history preview imports from Silo. Writeback lets Silo receive watches.</p>
    <a href="https://plekt.net/docs/onboarding/" target="_blank" rel="noopener">Setup help</a></section>`;
}
