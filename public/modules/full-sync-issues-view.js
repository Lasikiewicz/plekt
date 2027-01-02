// Full Sync wizard, Summary (step 7d): the issues the run left, each with a plain next step and its fix.
// Pure string builders: no fetches, no state. The controller (full-sync-wizard.js) wires the data-fs-* controls.
import { esc, num, pill, actionsRow, stageHead, itemTitle, reasonLabel } from "./full-sync-wizard-render.js?v=2.8.0.0.12";

const FIX_TONE = { retry: "warning", app_side: "muted", decide: "warning" };
const PROVIDER_NAMES = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo" };
const RAW_CODE = /^[a-z0-9_]+$/;

function issueNote(issue) {
  if (!issue.error) return "";
  if (issue.error === "not_applied" || issue.error === "no_agreeing_candidate" || issue.error === "provider_limitation") return "";
  if (issue.message && issue.message.includes(issue.error)) return "";
  return RAW_CODE.test(issue.error) ? reasonLabel(issue.error) : issue.error;
}

// One issue: what happened, its plain next step, and the control that fits its fix. An app-side fix is a note only:
// Plekt cannot do it for the user and never retries it.
function issueHtml(issue, serverLabel) {
  const count = Number(issue.count) || 0;
  const server = issue.connectionId && serverLabel ? serverLabel(issue.connectionId) : PROVIDER_NAMES[String(issue.provider || "").toLowerCase()] || issue.provider || "";
  const heading = issue.title ? `${itemTitle(issue)}${server ? ` (${server})` : ""}` : (issue.message || issue.type || "Issue");
  const detail = issue.title && issue.message ? issue.message : "";
  const note = issueNote(issue);
  const fix = issue.fix === "retry"
    ? `<button type="button" class="button-ghost button-small" data-fs-action="issue-retry">Retry</button>`
    : issue.fix === "decide"
      ? `<button type="button" class="button-ghost button-small" data-fs-action="issue-decide">Decide on Review</button>`
      : "";
  const actions = `<div class="full-sync-row-actions">${fix || pill(issue.fixLabel || issue.fix, FIX_TONE[issue.fix] || "muted")}</div>`;
  return `<li class="full-sync-row"><span class="full-sync-row-title">${esc(heading)}${count > 1 ? ` <small>${esc(num(count))} items</small>` : ""}${detail ? `<small>${esc(detail)}</small>` : ""}</span>${actions}${note ? `<small class="full-sync-row-note">${esc(note)}</small>` : ""}</li>`;
}

/**
 * The Summary issues block. `data` is the GET .../issues reply { issues, counts }. Retry failed writes shows only when some
 * failure is safe to repeat; `retrying` disables it while the retry is being prepared.
 */
export function summaryIssuesHtml(data, { retrying = false, serverLabel = null } = {}) {
  if (!data) return "";
  if (data.error) return `<section class="full-sync-tile" aria-label="Issues"><p class="message error" role="alert">${esc(data.error)}</p></section>`;
  const issues = data.issues || [];
  if (!issues.length) return "";
  const retry = Number(data.counts?.retry) || 0;
  return `<section class="full-sync-stage" aria-label="Issues">
    ${stageHead("Issues", "What did not work, and what to do about it.", pill(`${num(data.counts?.total ?? issues.length)} to look at`, "warning"))}
    <ul class="full-sync-list">${issues.map((issue) => issueHtml(issue, serverLabel)).join("")}</ul>
    ${retry ? actionsRow([`<button type="button" class="button-primary" data-fs-action="retry-failed"${retrying ? " disabled" : ""}>Retry failed writes (${num(retry)})</button>`]) : ""}
  </section>`;
}
