// Full Sync wizard, Push out step (step 7c): progress only. Every decision was made on Pull in or Review before arriving, so this screen has
// no approval controls: one progress row per server, each write as it happens, and Cancel.
// Pure string builders: no fetches, no state. The controller (full-sync-wizard.js) wires the data-fs-* controls.
import { esc, num, itemTitle, itemSubLabel, pill, livePill, chips, countPill, actionsRow, stageHead, progressBar, serverHeadHtml, reasonLabel } from "./full-sync-wizard-render.js?v=2.8.0.0.12";

const plural = (count, one, many) => `${num(count)} ${Number(count) === 1 ? one : many}`;

// One server's state from its action counts: what is done, failed, being written and waiting.
export function serverProgress(counts = {}) {
  const done = Number(counts.succeeded) || 0;
  const failed = Number(counts.failed) || 0;
  const skipped = Number(counts.skipped) || 0;
  const writing = Number(counts.in_flight) || 0;
  const waiting = Number(counts.pending) || 0;
  const held = (Number(counts.held) || 0) + (Number(counts.not_applied) || 0);
  const planned = done + failed + skipped + writing + waiting;
  const finished = done + failed + skipped;
  const state = writing || waiting ? "writing" : failed ? "failed" : "done";
  return { done, failed, skipped, writing, waiting, held, planned, finished, percent: planned ? Math.round((finished / planned) * 100) : 100, state };
}

function updateRowHtml(item, serverLabel) {
  const status = item.status === "in_flight" ? livePill("Writing", "warning") : item.status === "succeeded" ? pill("Done", "ready") : pill("Failed", "error");
  const note = item.status === "failed" && (item.error || item.detail) ? `<small class="full-sync-row-note">${esc(reasonLabel(item.error || item.detail))}</small>` : "";
  return `<li class="full-sync-row"><span class="full-sync-row-title">${esc(itemTitle(item))} <small>${esc(itemSubLabel(item, serverLabel))}</small></span>${status}${note}</li>`;
}

/**
 * The Push out screen. `list` is the push out action list (per-server counts); `active`, `failed` and `done` are small
 * lists of the writes being made, the ones that failed and the latest finished ones.
 */
export function pushProgressHtml({ run, preview, list, active = null, failed = null, done = null, serverLabel, serverIdentity = null }) {
  const running = ["queued", "running"].includes(run.stageStatus);
  const finishedStage = run.stageStatus === "done";
  const counts = new Map((list?.servers || []).map((server) => [server.connectionId, server.counts || {}]));
  const ids = [...new Set([...(preview?.summary?.servers || []).map((server) => server.connectionId), ...counts.keys()])];
  const rows = ids.map((connectionId) => ({ connectionId, ...serverProgress(counts.get(connectionId)) }));
  const total = rows.reduce((sum, row) => sum + row.planned, 0);
  const finished = rows.reduce((sum, row) => sum + row.finished, 0);
  const failedTotal = rows.reduce((sum, row) => sum + row.failed, 0);
  const percent = total ? Math.round((finished / total) * 100) : finishedStage ? 100 : 0;
  const status = finishedStage ? (failedTotal ? pill("Done with failures", "warning") : pill("Done", "ready"))
    : running ? livePill(run.stageStatus === "queued" ? "Starting" : "Writing") : pill("Paused", "warning");
  const serverRows = rows.map((row) => {
    const tone = row.state === "failed" ? "error" : row.state === "done" ? "ready" : "warning";
    const label = row.state === "writing" ? (running ? livePill("In progress", "warning") : pill("Waiting", "warning")) : pill(row.state === "failed" ? "Finished with failures" : "Done", tone);
    const barTitle = `${num(row.finished)} of ${num(row.planned)} ${row.failed ? "processed" : "written"}`;
    const barStatus = row.failed ? (row.done === 0 && !row.writing && !row.waiting ? "error" : "stopped") : "";
    return `<li class="full-sync-row full-sync-server-row"><span class="full-sync-row-title">${serverHeadHtml(row.connectionId, serverIdentity, serverLabel)}</span>${label}
      ${progressBar(`${serverLabel(row.connectionId)} progress`, barTitle, row.failed ? `${num(row.failed)} failed` : "", row.percent, row.state === "writing" && running, barStatus)}
      ${chips([countPill(row.done, "done", "ready"), countPill(row.writing, "in progress", "warning"), countPill(row.waiting, "waiting"), countPill(row.failed, "failed", "error"), countPill(row.skipped, "skipped"), countPill(row.held, "not sent")])}</li>`;
  }).join("");
  const updates = [...(active?.items || []), ...(failed?.items || []), ...(done?.items || [])];
  const updatesHtml = updates.length
    ? `<details class="full-sync-disclosure" open><summary><span>Updates</span>${pill(num(updates.length))}</summary><div class="full-sync-disclosure-body"><ul class="full-sync-list">${updates.map((item) => updateRowHtml(item, serverLabel)).join("")}</ul></div></details>` : "";
  const canResume = run.active && !running && !finishedStage && ["idle", "failed"].includes(run.stageStatus);
  const overallTitle = total ? `${num(finished)} of ${num(total)} ${failedTotal ? "processed" : "written"}` : "Starting...";
  const overallStatus = failedTotal ? (finished > 0 && finished === failedTotal && !running ? "error" : "stopped") : "";
  return `<section class="full-sync-stage">
    ${stageHead("Push out", "Writing the approved changes to your servers. Nothing to decide here.", status)}
    ${run.error && run.stage === "push_out" ? `<p class="message error" role="alert">${esc(run.error)}</p>` : ""}
    ${total || running ? progressBar("Push out progress", overallTitle, failedTotal ? `${plural(failedTotal, "write", "writes")} failed` : "", percent, running, overallStatus) : ""}
    ${rows.length ? `<ul class="full-sync-list full-sync-tile">${serverRows}</ul>` : `<p class="muted-copy">${finishedStage ? "Nothing was written." : "Waiting for the first write."}</p>`}
    ${updatesHtml}
    ${actionsRow([
    canResume ? `<button type="button" class="button-primary" data-fs-action="apply" data-stage="push_out">Resume push out</button>` : "",
    run.active && !finishedStage ? `<button type="button" class="button-danger" data-fs-action="cancel-run" title="Push out has no separate cancel: this ends the whole Full Sync run. Writes already made stay.">Cancel the whole run</button>` : "",
    run.active && finishedStage ? `<button type="button" class="button-primary" data-fs-action="stage" data-stage="summary">Show Summary</button>` : "",
  ])}
  </section>`;
}
