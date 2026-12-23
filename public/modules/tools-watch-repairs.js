import { buildAuthHeaders } from "./auth.js?v=2.7.1.0.1";
import { state } from "./state.js?v=2.7.1.0.1";
import { escapeHtml, episodeCode, formatDate } from "./utils.js?v=2.7.1.0.1";

// Two results of Check my library: suspicious watches and missing episode names.
// Each has a read-only scan and a separate fix that asks first. Neither sends
// anything to connected apps.

let _setMessage = () => {};
let _showConfirmModal = () => {};
let _loadHistory = async () => {};
let _clearDerivedUiCaches = () => {};
let _recheck = async () => {};

const LISTED_ROWS = 20;

function byId(id) { return document.getElementById(id); }

function plural(count, one, many = `${one}s`) {
  return `${Number(count).toLocaleString()} ${count === 1 ? one : many}`;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: "no-store",
    ...options,
    headers: { ...buildAuthHeaders(state.token), ...(options.body ? { "Content-Type": "application/json" } : {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function showResult(logId, text, tone) {
  const log = byId(logId);
  if (log) {
    log.textContent = text;
    log.classList.remove("hidden");
  }
  _setMessage(text, tone);
}

function rowName(row = {}) {
  const title = row.show_title || row.title || "Unknown";
  return row.season == null || row.episode == null ? title : `${title} ${episodeCode(row.season, row.episode)}`;
}

function listHtml(heading, rows, total, detail) {
  if (!total) return "";
  const items = rows.slice(0, LISTED_ROWS).map((row) => `<li><span>${escapeHtml(rowName(row))}</span><span>${escapeHtml(detail(row))}</span></li>`).join("");
  const more = total > LISTED_ROWS ? `<p class="playstate-alias-note">Showing ${LISTED_ROWS} of ${Number(total).toLocaleString()}.</p>` : "";
  return `<article class="playstate-alias-show"><h4>${escapeHtml(heading)}</h4><ul class="playstate-alias-rows library-check-rows">${items}</ul>${more}</article>`;
}

function showList(id, html) {
  const list = byId(id);
  if (!list) return;
  list.innerHTML = html;
  list.classList.toggle("hidden", !html);
}

// ── Suspicious watches ──────────────────────────────────────────────────────

export async function scanSuspiciousWatches() {
  const body = await request("/api/phantom-watch-audit");
  const fix = Number(body.removable_count || 0);
  const look = Number(body.review_only_count || 0);
  const when = (row) => `${formatDate(row.watched_at)} (${row.source || "unknown source"})`;
  showList("phantomAuditList", [
    listHtml(`Can be removed: ${fix.toLocaleString()}`, body.removable_rows || [], fix, when),
    listHtml(
      `Look at these yourself: ${look.toLocaleString()}`,
      (body.review_only || []).map((group) => ({ ...group.records?.at(-1), gap: group.gap_seconds })),
      look,
      (row) => {
        const minutes = Math.round(Number(row.gap || 0) / 60);
        return `${when(row)}, ${minutes ? plural(minutes, "minute") : "less than a minute"} after another watch of it`;
      },
    ),
  ].join(""));
  byId("phantomRepairButton")?.classList.toggle("hidden", !fix);
  return { fix, look, status: fix ? `${fix.toLocaleString()} to remove` : look ? `${look.toLocaleString()} to look at` : "" };
}

export async function runPhantomWatchRepair() {
  const button = byId("phantomRepairButton");
  if (!button) return;
  button.disabled = true;
  let count = 0;
  try {
    // Counted again, so the question names what would be removed now.
    count = Number((await request("/api/phantom-watch-audit")).removable_count || 0);
  } catch (error) {
    showResult("phantomAuditLog", `Could not count the watches: ${error.message}`, "error");
    return;
  } finally {
    button.disabled = false;
  }
  if (!count) {
    showResult("phantomAuditLog", "There is nothing left to remove.", "success");
    await _recheck("phantom-watch-audit");
    return;
  }
  _showConfirmModal(
    `Remove ${plural(count, "suspicious watch", "suspicious watches")} from Plekt?\n\nThese look like import errors, not real plays. Watches you marked by hand are kept. Nothing is sent to connected apps. This cannot be undone.`,
    async () => {
      button.disabled = true;
      try {
        const body = await request("/api/phantom-watch-repair", { method: "POST", body: "{}" });
        showResult("phantomAuditLog", `Removed ${plural(Number(body.deleted || 0), "suspicious watch", "suspicious watches")}.`, "success");
        await _clearDerivedUiCaches();
        await _loadHistory({ force: true });
      } catch (error) {
        showResult("phantomAuditLog", `Removing suspicious watches failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
      }
      await _recheck("phantom-watch-audit");
    },
    { title: "Remove suspicious watches", approveLabel: "Remove" },
  );
}

// ── Missing episode names ───────────────────────────────────────────────────

export async function scanEpisodeNames() {
  const body = await request("/api/episode-title-audit");
  const fix = Number(body.total || 0);
  const noTitle = Number(body.noTitleProvided || 0);
  showList("episodeTitleList", listHtml(`Missing a name: ${fix.toLocaleString()}`, body.rows || [], fix, (row) => formatDate(row.watched_at))
    + (fix && noTitle ? `<p class="playstate-alias-note">${plural(noTitle, "other watch", "other watches")} had no name to find and ${noTitle === 1 ? "is" : "are"} not counted.</p>` : ""));
  byId("episodeTitleBackfillButton")?.classList.toggle("hidden", !fix);
  return { fix, look: 0, status: fix ? `${fix.toLocaleString()} missing` : "" };
}

export function runEpisodeTitleBackfill() {
  const button = byId("episodeTitleBackfillButton");
  if (!button) return;
  _showConfirmModal(
    "Restore missing episode names?\n\nPlekt fills in the names from what it has stored, then looks up the rest online. Watch dates do not change and nothing is sent to connected apps. This cannot be undone.",
    async () => {
      button.disabled = true;
      button.textContent = "Restoring...";
      try {
        const body = await request("/api/episode-title-backfill", { method: "POST", body: JSON.stringify({ limit: 200, allow_fetch: true }) });
        const remaining = Number(body.remaining || 0);
        const noTitle = Number(body.no_title_provided || 0);
        showResult("episodeTitleLog", [
          `Restored ${plural(Number(body.backfilled || 0), "episode name")}.`,
          noTitle ? `${plural(noTitle, "watch", "watches")} had no name to find.` : "",
          remaining ? `${plural(remaining, "name")} could not be looked up yet. Try again later.` : "",
        ].filter(Boolean).join(" "), "success");
        await _clearDerivedUiCaches();
      } catch (error) {
        showResult("episodeTitleLog", `Restoring episode names failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
        button.textContent = "Restore Episode Names";
      }
      await _recheck("episode-title-gap-fix");
    },
    { title: "Restore episode names", approveLabel: "Restore" },
  );
}

export function initWatchRepairTools(callbacks = {}) {
  if (callbacks.setMessage) _setMessage = callbacks.setMessage;
  if (callbacks.showConfirmModal) _showConfirmModal = callbacks.showConfirmModal;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.recheck) _recheck = callbacks.recheck;
  byId("phantomRepairButton")?.addEventListener("click", () => runPhantomWatchRepair());
  byId("episodeTitleBackfillButton")?.addEventListener("click", () => runEpisodeTitleBackfill());
}
