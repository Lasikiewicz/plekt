// Full Sync wizard, Review step (step 7b and 7c): the server writes that need approval, shown on the
// same page as the other decisions, and the read-only Review summary that comes before Push out.
// Pure string builders: no fetches, no state. The controller (full-sync-wizard.js) wires the data-fs-* controls.
import { esc, num, itemTitle, itemActionText, pill, livePill, chips, countPill, actionsRow, stageHead, serverHeadHtml, pagerHtml } from "./full-sync-wizard-render.js?v=2.7.1.1.1";

const plural = (count, one, many) => `${num(count)} ${Number(count) === 1 ? one : many}`;

// Writes still waiting for approval: pending rows when the preview is not approved yet, plus held rows.
export function pushToApprove(counts = {}, previewApproved = false) {
  return (previewApproved ? 0 : Number(counts.pending) || 0) + (Number(counts.held) || 0);
}

// Per-server, per-kind counts of approved, held and rejected writes (kind from writeKind). A kind with any write is listed
// even when none is approved. `items` are the push out actions, all pages.
const KIND_NAMES = { watched_mark: "watched mark", id_write: "ID write", unwatch: "unwatch" };
export function pushWriteTotals(items = []) {
  const servers = new Map();
  for (const item of items) {
    if (!["approved", "held", "rejected"].includes(item.decision)) continue;
    const key = item.connectionId || item.provider || "";
    const entry = servers.get(key) || servers.set(key, { connectionId: key, kinds: {} }).get(key);
    const kind = KIND_NAMES[item.writeKind] ? item.writeKind : "watched_mark";
    const counts = entry.kinds[kind] || (entry.kinds[kind] = { approved: 0, held: 0, rejected: 0 });
    counts[item.decision] += 1;
  }
  return [...servers.values()];
}

const kindLine = (kind, counts) => [`${num(counts.approved)} approved`, counts.held ? `${num(counts.held)} on hold` : "", counts.rejected ? `${num(counts.rejected)} rejected` : ""].filter(Boolean).join(", ");

const DECISIONS = [["approved", "Approve"], ["held", "Hold"], ["rejected", "Reject"]];
const DECISION_STATE = { approved: ["Approved", "ready"], held: ["On hold", "warning"], rejected: ["Rejected", "muted"] };
// A decision button; `target` is a data attribute naming the row or server (none: every write).
const decideButton = (decision, label, target, { disabled = false, cls = "button-ghost button-small", all = "" } = {}) =>
  `<button type="button" class="${cls}" data-fs-action="push-decide" data-decision="${decision}"${target ? ` ${target}` : ""}${disabled ? " disabled" : ""}>${esc(all ? `${label} all` : label)}</button>`;

function writeRowHtml(item, serverLabel, busy) {
  const server = item.connectionId ? serverLabel(item.connectionId) : item.provider;
  const open = Object.hasOwn(DECISION_STATE, item.decision);
  const [text, tone] = open ? DECISION_STATE[item.decision] : [item.status === "succeeded" ? "Done" : item.status === "failed" ? "Failed" : "Skipped", item.status === "succeeded" ? "ready" : item.status === "failed" ? "error" : "muted"];
  const buttons = open ? `<span class="full-sync-decide">${DECISIONS.map(([decision, label]) => decideButton(decision, label, `data-ids="${esc(item.id)}" aria-pressed="${decision === item.decision}"`, { disabled: busy || decision === item.decision })).join("")}</span>` : "";
  return `<li class="full-sync-row"><span class="full-sync-row-title">${esc(itemTitle(item))} <small>${esc(itemActionText(item, server, { withTitle: false }))}</small>${item.leftOutTitle ? `<small class="full-sync-row-note">You left this title out of this server on the Initial sync page. Approve this row to send it anyway; Approve all never includes it.</small>` : ""}</span><div class="full-sync-row-actions">${pill(text, tone)}${buttons}</div></li>`;
}

/**
 * The server writes of the push out preview, on the Review page. Each row can be approved on its own; a server and the
 * whole list have a bulk Approve. A write left on hold is not sent. `list` is the push out action list of the preview.
 */
export function pushWritesHtml({ run, preview, list, serverLabel, serverIdentity = null }) {
  if (!run?.active || run.stage !== "review") return "";
  if (!preview) {
    return ["queued", "running"].includes(run.stageStatus)
      ? `<section class="full-sync-tile" aria-label="Server writes"><p class="full-sync-state"><span class="full-sync-live-dot" aria-hidden="true"></span><b>Checking what will be written to your servers...</b></p></section>` : "";
  }
  if (!list) return `<section class="full-sync-tile" aria-label="Server writes"><p class="muted-copy">Loading the server writes...</p></section>`;
  if (list.error) return `<section class="full-sync-tile" aria-label="Server writes"><p class="message error" role="alert">${esc(list.error)}</p></section>`;
  const approved = Boolean(list.previewApproved);
  const waiting = pushToApprove(list.counts, approved);
  const busy = ["queued", "running"].includes(run.stageStatus);
  const byServer = new Map();
  for (const item of list.items || []) {
    const key = item.connectionId || item.provider || "";
    if (!byServer.has(key)) byServer.set(key, []);
    byServer.get(key).push(item);
  }
  const servers = (list.servers || []).map((server) => {
    const rows = byServer.get(server.connectionId) || [];
    const need = pushToApprove(server.counts, approved);
    const target = `data-connection="${esc(server.connectionId)}"`;
    const bulk = DECISIONS.map(([decision, label]) => decideButton(decision, label, target, { disabled: busy, all: "all" })).join("");
    const rejected = Number(server.counts?.rejected) || 0;
    return `<div class="full-sync-tile full-sync-review-server"><div class="full-sync-season-head">${serverHeadHtml(server.connectionId, serverIdentity, serverLabel)} ${need ? pill(`${num(need)} to approve`, "warning") : pill("All approved", "ready")}${rejected ? pill(`${num(rejected)} rejected`) : ""}<span class="full-sync-decide">${bulk}</span></div>
      ${rows.length ? `<ul class="full-sync-list">${rows.map((item) => writeRowHtml(item, serverLabel, busy)).join("")}</ul>` : ""}</div>`;
  }).join("");
  if (!servers) return `<section class="full-sync-tile" aria-label="Server writes"><div class="full-sync-tile-head"><strong>Server writes</strong>${pill("Nothing to write", "ready")}</div><p class="muted-copy">No server needs a change.</p></section>`;
  return `<section class="full-sync-tile full-sync-review-box" aria-label="Server writes">
    <div class="full-sync-tile-head"><strong>Server writes</strong>${waiting ? pill(`${num(waiting)} to approve`, "warning") : pill("All approved", "ready")}</div>
    <p class="muted-copy full-sync-note">These changes are sent to your servers at Push out. Approve the ones you want. A write on hold or rejected is not sent.</p>
    ${actionsRow(DECISIONS.map(([decision, label]) => decideButton(decision, label, "", { disabled: busy, cls: decision === "approved" ? "button-primary" : "button-ghost", all: "all" })))}
    <div class="full-sync-tiles full-sync-tiles-stack">${servers}</div>
    ${pagerHtml(list, "push")}
  </section>`;
}

/**
 * The Review summary: what Push out will write, per server and kind. No decisions here, only Back (to Review,
 * decisions are kept) and Push out.
 */
export function reviewSummaryHtml({ run, list, all = null, serverLabel, serverIdentity = null, busy = false }) {
  const items = all?.items || [];
  const entries = pushWriteTotals(items);
  const notSent = items.filter((item) => ["held", "rejected"].includes(item.decision)).length;
  const partial = all && Number(all.total) > items.length ? `<p class="muted-copy full-sync-note">Counts cover the first ${num(items.length)} of ${num(all.total)} writes.</p>` : "";
  const rows = entries.map((entry) => `<li class="full-sync-row"><span class="full-sync-row-title">${serverHeadHtml(entry.connectionId, serverIdentity, serverLabel)}</span>
    <ul class="full-sync-lines">${Object.entries(entry.kinds).map(([kind, counts]) => `<li><b>${esc(KIND_NAMES[kind])}</b>: ${esc(kindLine(kind, counts))}</li>`).join("")}</ul></li>`).join("");
  const ready = Boolean(all) && run?.active && run.stage === "review" && run.stageStatus === "awaiting_approval" && !busy;
  return `<section class="full-sync-stage">
    ${stageHead("Review summary", "This is what Push out will write. Nothing has been written yet.", ready ? pill("Ready", "ready") : livePill("Checking"))}
    ${!all ? `<p class="muted-copy">Counting the approved writes...</p>` : rows ? `<ul class="full-sync-list">${rows}</ul>` : `<p class="message success full-sync-state" role="status"><b>Nothing to write.</b> No write is planned.</p>`}${partial}
    ${notSent ? `<p class="muted-copy full-sync-note">${esc(plural(notSent, "write is", "writes are"))} on hold or rejected and will not be sent. Go back to change that.</p>` : ""}
    <p class="sync-preview-warning">Push out writes to all of your media servers in this run. Check the counts above before you continue.</p>
    ${actionsRow([
    `<button type="button" class="button-ghost" data-fs-action="review-back">Back</button>`,
    `<button type="button" class="button-primary" data-fs-action="stage" data-stage="push_out"${ready ? "" : " disabled"}>Push out</button>`,
  ])}
  </section>`;
}
