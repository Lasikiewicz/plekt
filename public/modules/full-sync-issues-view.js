// Full Sync wizard, Summary (step 7d): the issues the run left, each with a plain next step and its fix.
// Pure string builders: no fetches, no state. The controller (full-sync-wizard.js) wires the data-fs-* controls.
import { esc, num, pill, actionsRow, stageHead } from "./full-sync-wizard-render.js?v=2.5.0.1.1";

const FIX_TONE = { retry: "warning", app_side: "muted", decide: "warning" };

// One issue: what happened, its plain next step, and the control that fits its fix. An app-side fix is a note only:
// Plekt cannot do it for the user and never retries it.
function issueHtml(issue) {
  const count = Number(issue.count) || 0;
  const fix = issue.fix === "retry"
    ? `<button type="button" class="button-ghost button-small" data-fs-action="issue-retry">Retry</button>`
    : issue.fix === "decide"
      ? `<button type="button" class="button-ghost button-small" data-fs-action="issue-decide">Decide on Review</button>`
      : `<small class="muted-copy">${esc(issue.fixLabel || "Fix it in the app")}</small>`;
  return `<li class="full-sync-row"><span class="full-sync-row-title">${esc(issue.message || issue.type || "Issue")}${count > 1 ? ` <small>${esc(num(count))} items</small>` : ""}</span>${pill(issue.fixLabel || issue.fix, FIX_TONE[issue.fix] || "muted")}${fix}${issue.error ? `<small class="full-sync-row-note">${esc(issue.error)}</small>` : ""}</li>`;
}

/**
 * The Summary issues block. `data` is the GET .../issues reply { issues, counts }. Retry failed writes shows only when some
 * failure is safe to repeat; `retrying` disables it while the retry is being prepared.
 */
export function summaryIssuesHtml(data, { retrying = false } = {}) {
  if (!data) return "";
  if (data.error) return `<section class="full-sync-tile" aria-label="Issues"><p class="message error" role="alert">${esc(data.error)}</p></section>`;
  const issues = data.issues || [];
  if (!issues.length) return "";
  const retry = Number(data.counts?.retry) || 0;
  return `<section class="full-sync-stage" aria-label="Issues">
    ${stageHead("Issues", "What did not work, and what to do about it.", pill(`${num(data.counts?.total ?? issues.length)} to look at`, "warning"))}
    <ul class="full-sync-list">${issues.map(issueHtml).join("")}</ul>
    ${retry ? actionsRow([`<button type="button" class="button-primary" data-fs-action="retry-failed"${retrying ? " disabled" : ""}>Retry failed writes (${num(retry)})</button>`]) : ""}
  </section>`;
}
