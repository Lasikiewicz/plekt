import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.13";

// The one place that names and draws the Two-way / Import only choice for setup, Settings and the tracker card.
export const TRACKER_DIRECTION_REQUIRED = (name) => `Choose Two-way or Import only for ${name} first.`;

const OPTIONS = [
  ["two_way", "Two-way", (name) => `Plekt imports from ${name} and sends new activity from Plekt and your media servers to it.`],
  ["import_only", "Import only", (name) => `Plekt reads from ${name} and never changes anything on it.`],
];

/** `value` is empty when nothing is chosen yet: no option is preselected. */
export function trackerDirectionMarkup(provider, name, value = "", { disabled = false, scope = "card" } = {}) {
  const known = OPTIONS.some(([id]) => id === value);
  return `<fieldset class="tracker-direction" data-tracker-direction="${escapeAttribute(provider)}" ${disabled ? "disabled" : ""}>
    <legend>How Plekt uses ${escapeHtml(name)}</legend>
    ${value && !known ? `<p class="muted-copy">Choose one. Nothing is sent to ${escapeHtml(name)} until you do.</p>` : ""}
    ${OPTIONS.map(([id, label, copy]) => `<label class="checkbox-label"><input type="radio" name="tracker-direction-${escapeAttribute(scope)}-${escapeAttribute(provider)}" value="${id}" ${value === id ? "checked" : ""} /><span><b>${label}</b> <small>${escapeHtml(copy(name))}</small></span></label>`).join("")}
  </fieldset>`;
}

export const chosenTrackerDirection = (root) => root?.querySelector("[data-tracker-direction] input:checked")?.value || "";

export const saveTrackerDirection = (api, provider, syncDirection) => api(`/api/tracker-connections/${encodeURIComponent(provider)}`,
  { method: "PATCH", body: JSON.stringify({ syncDirection }) });
