// Silo Media Server watch history preview & import modal (Step 3).
// Opened on demand from the Silo server editor via loadRouteModule("silo-history-import").
import { state } from "./state.js?v=2.5.0.0.0";
import { buildAuthHeaders } from "./auth.js?v=2.5.0.0.0";
import { escapeAttribute, escapeHtml, trapDialogKey } from "./utils.js?v=2.5.0.0.0";

const POLL_INTERVAL_MS = 750;
const POLL_TIMEOUT_MS = 12 * 60 * 1000;

const REVIEW_REASON_LABELS = {
  manual_source: "Manual watch change",
  mirrored_import_source: "Mirrored import",
  provider_id_mismatch: "Provider ID mismatch",
  possible_rewatch: "Possible rewatch",
};

const SILO_SOURCE_LABELS = {
  playback: "playback",
  manual: "manual",
  import: "import",
};

function authHeaders(json = false) {
  return {
    ...buildAuthHeaders(state.token),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function canForwardFromSyncRole(syncRole) {
  if (!syncRole || typeof syncRole !== "object") return true;
  const watched = String(syncRole.watched || "").trim().toLowerCase();
  if (watched) return watched === "send_receive" || watched === "send";
  const preset = String(syncRole.preset || "bidirectional").trim().toLowerCase();
  return preset === "bidirectional" || preset === "source_only";
}

function formatWatchedDate(value) {
  if (!value) return "Unknown date";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function formatItemCoords(item = {}) {
  if (item.media_type === "episode" && item.season != null && item.episode != null) {
    const code = `S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`;
    const show = String(item.show_title || "").trim();
    const epTitle = String(item.episode_title || "").trim();
    const primary = show ? `${show} - ${code}` : (item.title || code);
    const suffix = epTitle && !primary.includes(epTitle) ? ` (${epTitle})` : "";
    return { primary: `${primary}${suffix}`, typeLabel: item.season === 0 ? "Special" : "Episode", code };
  }
  return {
    primary: String(item.title || "Unknown title"),
    typeLabel: item.media_type === "episode" ? "Episode" : "Movie",
    code: "",
  };
}

function formatErrorDisplay({ code = "", status = 0, message = "", retryable = undefined } = {}) {
  const normalizedCode = String(code || "").trim().toUpperCase();
  let title = "Preview failed";
  let detail = String(message || "").trim();
  let canRetry = typeof retryable === "boolean" ? retryable : true;

  if (normalizedCode === "SILO_EXPORT_BUSY") {
    title = "Silo is busy preparing another export";
    detail = detail || "Silo is busy preparing another export. Wait a moment and retry the preview.";
    canRetry = true;
  } else if (normalizedCode === "SILO_PREVIEW_IN_PROGRESS") {
    title = "Preview already running";
    detail = detail || "A Silo history preview is already running for this connection. Cancel it or retry in a moment.";
    canRetry = true;
  } else if (normalizedCode === "SILO_EXPORT_TOO_LARGE" || status === 413) {
    title = "Silo export is too large";
    detail = detail || "The Silo watch history export exceeded Plekt's size limit.";
    canRetry = false;
  } else if (normalizedCode === "SILO_EXPORT_INTERRUPTED") {
    title = "Silo export interrupted";
    detail = detail || "The Silo export was interrupted or timed out before completing. Retry the preview.";
    canRetry = true;
  } else if (normalizedCode === "SILO_PREVIEW_STALE") {
    title = "Preview is out of date";
    detail = detail || "The Silo connection, profile, sync role, or selected libraries changed after preview. Run a fresh preview before importing.";
    canRetry = true;
  } else if (normalizedCode === "SILO_PREVIEW_NOT_FOUND") {
    title = "Preview expired";
    detail = detail || "This preview expired before import. Run a fresh preview.";
    canRetry = true;
  } else if (normalizedCode === "SILO_CONNECTION_NOT_FOUND") {
    title = "Silo connection not found";
    detail = detail || "This Silo connection is no longer active.";
    canRetry = false;
  } else {
    detail = detail || "Silo watch history request failed.";
    if (typeof retryable !== "boolean") {
      canRetry = status === 409 || status === 429 || status >= 500 || status === 0;
    }
  }

  return { title, detail, code: normalizedCode, canRetry };
}

function formatLibrariesText(selectedLibraries, binding) {
  const list = Array.isArray(selectedLibraries)
    ? selectedLibraries.map((item) => String(item || "").trim()).filter(Boolean)
    : (typeof selectedLibraries === "string" && selectedLibraries.trim() ? [selectedLibraries.trim()] : []);
  if (list.length > 0) return list.join(", ");
  const ids = Array.isArray(binding?.selectedLibraryIds) ? binding.selectedLibraryIds : [];
  if (ids.length > 0) return `${ids.length} selected ${ids.length === 1 ? "library" : "libraries"}`;
  return "All accessible libraries";
}

function renderOverlapBadges(overlaps = []) {
  if (!Array.isArray(overlaps) || overlaps.length === 0) return "";
  return overlaps.slice(0, 3).map((overlap) => {
    const source = overlap.source || "Plekt";
    const date = formatWatchedDate(overlap.watched_at);
    const gap = overlap.exactTimestampMatch
      ? "exact time"
      : (overlap.gapDays != null ? `${overlap.gapDays}d apart` : "");
    const parts = [source, date, gap].filter(Boolean).join(" · ");
    return `<span class="badge badge-warning" data-silo-overlap-badge>Overlaps Plekt: ${escapeHtml(parts)}</span>`;
  }).join(" ");
}

function renderReviewRowHtml(item, decision) {
  const key = escapeAttribute(item.reviewKey);
  const { primary, typeLabel } = formatItemCoords(item);
  const sourceKey = String(item.siloSource || "playback").toLowerCase();
  const sourceLabel = SILO_SOURCE_LABELS[sourceKey] || sourceKey;
  const reasonLabel = REVIEW_REASON_LABELS[item.reason] || String(item.reason || "Needs review");
  const watchedLabel = formatWatchedDate(item.watched_at);
  const overlapsHtml = item.hasOverlap || (Array.isArray(item.overlaps) && item.overlaps.length > 0)
    ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">${renderOverlapBadges(item.overlaps)}</div>`
    : "";
  const isImport = decision === "import";
  const isSkip = decision !== "import";

  return `
    <article class="tautulli-review-row" data-silo-review-row="${key}" data-review-key="${key}" data-review-reason="${escapeAttribute(item.reason || "")}">
      <div class="tautulli-review-item">
        <b>${escapeHtml(primary)}</b>
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:2px;">
          <span class="badge tautulli-review-badge" data-silo-review-reason>${escapeHtml(reasonLabel)}</span>
          <span class="badge" data-silo-source-badge="${escapeAttribute(sourceLabel)}">Silo: ${escapeHtml(sourceLabel)}</span>
          <small class="muted-copy">${escapeHtml(typeLabel)} · ${escapeHtml(watchedLabel)}</small>
        </div>
        ${overlapsHtml}
      </div>
      <div class="tautulli-review-choices">
        <button type="button" class="tautulli-review-action${isImport ? " is-chosen" : ""}" aria-pressed="${isImport ? "true" : "false"}" data-silo-review-choice="import" data-review-key="${key}">Import</button>
        <button type="button" class="tautulli-review-action${isSkip ? " is-chosen" : ""}" aria-pressed="${isSkip ? "true" : "false"}" data-silo-review-choice="skip" data-review-key="${key}">Skip</button>
      </div>
    </article>`;
}

export function openSiloHistoryImportModal({
  connectionId = "",
  connectionLabel = "",
  profileName = "",
  serverUrl = "",
  selectedLibraries = [],
  syncRole = null,
  onImported = null,
} = {}) {
  const connId = String(connectionId || "").trim();
  if (!connId) return null;

  document.querySelectorAll(".silo-history-import-overlay").forEach((el) => {
    if (typeof el._settingsClose === "function") el._settingsClose();
    else el.remove();
  });

  const opener = document.activeElement;
  const savedConn = state.savedConfig?.connections?.[connId] || null;
  const resolvedLabel = String(connectionLabel || savedConn?.serverName || "Silo").trim();
  const resolvedProfile = String(profileName || savedConn?.profileName || savedConn?.remoteUsername || "").trim();
  const resolvedUrl = String(serverUrl || savedConn?.baseUrl || "").trim();

  let closed = false;
  let pollTimer = null;
  let activeJobId = "";
  let currentBinding = null;
  let currentSummary = null;
  let currentReviewItems = [];
  // reviewKey -> "import" | "skip". Defaults to "skip" until explicitly approved.
  const reviewDecisions = new Map();
  let importing = false;

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay silo-history-import-overlay";
  overlay.dataset.siloHistoryModal = connId;
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal silo-history-import-modal" role="dialog" aria-modal="true" aria-label="Import Watch History from ${escapeAttribute(resolvedLabel)}" style="width:min(820px,96vw);">
      <header class="settings-modal-head">
        <h3>Import Watch History — ${escapeHtml(resolvedLabel)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body" style="display:grid;gap:var(--space-3);overflow-y:auto;">
        <section class="setup-group" data-silo-binding-header>
          <div class="setup-group-head">
            <b>Active Silo Binding</b>
          </div>
          <div class="link-list">
            <div class="link-row">
              <span class="link-provider">Connection</span>
              <span class="link-remote" data-silo-binding-connection>${escapeHtml(resolvedLabel)}${resolvedUrl ? `<span class="link-server">${escapeHtml(resolvedUrl)}</span>` : ""}</span>
            </div>
            <div class="link-row">
              <span class="link-provider">Profile</span>
              <span class="link-remote" data-silo-binding-profile>${escapeHtml(resolvedProfile || "Bound Silo profile")}</span>
            </div>
            <div class="link-row">
              <span class="link-provider">Libraries</span>
              <span class="link-remote" data-silo-binding-libraries>${escapeHtml(formatLibrariesText(selectedLibraries, null))}</span>
            </div>
          </div>
        </section>

        <section data-silo-progress-panel hidden>
          <p class="message muted is-loading" data-silo-progress-message role="status" aria-live="polite" style="display:block;">Starting Silo watch history preview…</p>
          <div class="tautulli-preview-progress is-indeterminate" data-silo-progress-track role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="tautulli-preview-progress-bar" data-silo-progress-bar style="width:20%;"></div>
          </div>
          <p class="tautulli-preview-progress-text" data-silo-progress-text>Connecting to Silo…</p>
        </section>

        <section data-silo-error-panel hidden>
          <div class="tautulli-plex-notice" style="border-color:color-mix(in oklch, var(--red) 55%, var(--line-strong));background:color-mix(in oklch, var(--red) 12%, var(--panel-2));max-width:none;">
            <b data-silo-error-title>Preview failed</b>
            <p data-silo-error-detail style="margin:6px 0 0;"></p>
            <div style="margin-top:var(--space-2);display:flex;gap:var(--space-2);flex-wrap:wrap;">
              <button type="button" class="button-primary sync-action-btn sync-tool-button" data-silo-retry-preview hidden>Retry Preview</button>
            </div>
          </div>
        </section>

        <section data-silo-preview-panel hidden>
          <div class="setup-group" data-silo-preview-summary>
            <div class="setup-group-head">
              <b>Preview Summary</b>
              <span class="muted-copy" data-silo-preview-total></span>
            </div>
            <div class="link-list" data-silo-summary-rows></div>
            <p class="tautulli-plex-notice" data-silo-collapsed-duplicates hidden style="max-width:none;"></p>
          </div>

          <div class="tautulli-review-panel" data-silo-review-panel hidden>
            <div class="tautulli-review-heading">
              <div>
                <b>Needs Review</b>
                <small class="muted-copy" data-silo-review-count style="display:block;"></small>
              </div>
              <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;">
                <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-silo-review-select-all>Select all</button>
                <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-silo-review-skip-all>Skip all</button>
              </div>
            </div>
            <p class="settings-field-help" style="margin:0;">Manual watch changes, mirrored imports, provider ID mismatches, and possible rewatches default to <b>Skip</b> until you approve them.</p>
            <div class="tautulli-review-list" data-silo-review-list></div>
          </div>

          <div class="setup-group" data-silo-import-options style="margin-top:var(--space-3);">
            <div class="setup-group-head"><b>Import Options</b></div>
            <label class="settings-modal-field settings-modal-field--checkbox">
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Create watch history backup before importing</span>
                <span class="settings-field-help">Saves a local Plekt restore point before writing any imported watches.</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-silo-backup-checkbox checked />
              </span>
            </label>
            <label class="settings-modal-field settings-modal-field--checkbox" data-silo-forward-row hidden>
              <span class="settings-modal-field-label">
                <span class="settings-modal-field-title">Forward imported watches to other sync targets</span>
                <span class="settings-field-help">Queues eligible non-Silo media servers for outbound sync according to this connection's sync role and Plekt's target policies.</span>
              </span>
              <span class="settings-modal-field-control">
                <input type="checkbox" data-silo-forward-checkbox />
              </span>
            </label>
          </div>
        </section>

        <section data-silo-import-result hidden>
          <div class="setup-group">
            <div class="setup-group-head"><b>Import Complete</b></div>
            <p class="message success" data-silo-import-result-message role="status" aria-live="polite" style="display:block;margin:0;"></p>
            <div class="link-list" data-silo-import-result-rows></div>
          </div>
        </section>
      </div>
      <footer class="settings-modal-foot">
        <div class="settings-modal-actions" style="width:100%;justify-content:flex-end;">
          <button type="button" class="button-danger sync-action-btn sync-tool-button" data-silo-preview-cancel hidden>Cancel Preview</button>
          <button type="button" class="button-ghost sync-action-btn sync-tool-button settings-modal-cancel">Close</button>
          <button type="button" class="button-primary sync-action-btn sync-tool-button" data-silo-import-submit hidden disabled>Import Selected</button>
        </div>
      </footer>
    </div>
  `;

  const q = (sel) => overlay.querySelector(sel);
  const progressPanel = q("[data-silo-progress-panel]");
  const progressMessage = q("[data-silo-progress-message]");
  const progressTrack = q("[data-silo-progress-track]");
  const progressBar = q("[data-silo-progress-bar]");
  const progressText = q("[data-silo-progress-text]");
  const errorPanel = q("[data-silo-error-panel]");
  const errorTitle = q("[data-silo-error-title]");
  const errorDetail = q("[data-silo-error-detail]");
  const retryBtn = q("[data-silo-retry-preview]");
  const previewPanel = q("[data-silo-preview-panel]");
  const previewTotal = q("[data-silo-preview-total]");
  const summaryRows = q("[data-silo-summary-rows]");
  const collapsedNote = q("[data-silo-collapsed-duplicates]");
  const reviewPanel = q("[data-silo-review-panel]");
  const reviewCount = q("[data-silo-review-count]");
  const reviewList = q("[data-silo-review-list]");
  const forwardRow = q("[data-silo-forward-row]");
  const forwardCheckbox = q("[data-silo-forward-checkbox]");
  const backupCheckbox = q("[data-silo-backup-checkbox]");
  const importResultPanel = q("[data-silo-import-result]");
  const importResultMessage = q("[data-silo-import-result-message]");
  const importResultRows = q("[data-silo-import-result-rows]");
  const cancelPreviewBtn = q("[data-silo-preview-cancel]");
  const importSubmitBtn = q("[data-silo-import-submit]");

  function clearPollTimer() {
    if (pollTimer) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function updateBindingHeader(binding) {
    if (!binding) return;
    currentBinding = binding;
    const url = binding.baseUrl || resolvedUrl;
    const connEl = q("[data-silo-binding-connection]");
    if (connEl) {
      connEl.innerHTML = `${escapeHtml(resolvedLabel)}${url ? `<span class="link-server">${escapeHtml(url)}</span>` : ""}`;
    }
    const profEl = q("[data-silo-binding-profile]");
    if (profEl) {
      profEl.textContent = resolvedProfile || binding.profileId || "Bound Silo profile";
    }
    const libsEl = q("[data-silo-binding-libraries]");
    if (libsEl) {
      libsEl.textContent = formatLibrariesText(selectedLibraries, binding);
    }
  }

  function approvedReviewCount() {
    let count = 0;
    for (const item of currentReviewItems) {
      if (reviewDecisions.get(item.reviewKey) === "import") count += 1;
    }
    return count;
  }

  function totalSelectedToImport() {
    return Number(currentSummary?.new || 0) + approvedReviewCount();
  }

  function updateImportButtonAndCounts() {
    const approved = approvedReviewCount();
    const totalImport = totalSelectedToImport();
    if (reviewCount && currentReviewItems.length > 0) {
      reviewCount.textContent = `${currentReviewItems.length} item${currentReviewItems.length === 1 ? "" : "s"} need review · ${approved} selected to import`;
    }
    if (importSubmitBtn) {
      importSubmitBtn.disabled = importing || !activeJobId || totalImport <= 0;
      importSubmitBtn.textContent = importing
        ? "Importing…"
        : `Import Selected (${totalImport.toLocaleString()})`;
    }
  }

  function showProgress(messageText, progress = null) {
    progressPanel.hidden = false;
    errorPanel.hidden = true;
    previewPanel.hidden = true;
    importResultPanel.hidden = true;
    cancelPreviewBtn.hidden = false;
    cancelPreviewBtn.disabled = false;
    importSubmitBtn.hidden = true;

    progressMessage.textContent = messageText || "Preparing Silo watch history preview…";
    const pct = Number(progress?.percent);
    if (Number.isFinite(pct) && pct > 0) {
      const clamped = Math.max(5, Math.min(100, Math.round(pct)));
      progressTrack.classList.remove("is-indeterminate");
      progressTrack.setAttribute("aria-valuenow", String(clamped));
      progressBar.style.width = `${clamped}%`;
      progressText.textContent = `${messageText || "Working…"} (${clamped}%)`;
    } else {
      progressTrack.classList.add("is-indeterminate");
      progressTrack.setAttribute("aria-valuenow", "0");
      progressBar.style.width = "30%";
      progressText.textContent = messageText || "Working…";
    }
  }

  function showError(errInfo) {
    clearPollTimer();
    const display = formatErrorDisplay(errInfo);
    progressPanel.hidden = true;
    previewPanel.hidden = true;
    importResultPanel.hidden = true;
    cancelPreviewBtn.hidden = true;
    importSubmitBtn.hidden = true;
    errorPanel.hidden = false;
    errorPanel.dataset.errorCode = display.code || "";
    errorTitle.textContent = display.title;
    errorDetail.textContent = display.detail;
    retryBtn.hidden = !display.canRetry;
    retryBtn.disabled = false;
  }

  function renderPreview(data) {
    clearPollTimer();
    updateBindingHeader(data.binding);
    currentSummary = data.summary || {};
    currentReviewItems = Array.isArray(data.reviewItems) ? data.reviewItems : [];
    reviewDecisions.clear();
    for (const item of currentReviewItems) {
      reviewDecisions.set(item.reviewKey, "skip");
    }

    progressPanel.hidden = true;
    errorPanel.hidden = true;
    importResultPanel.hidden = true;
    cancelPreviewBtn.hidden = true;
    previewPanel.hidden = false;
    importSubmitBtn.hidden = false;

    const s = currentSummary;
    if (previewTotal) {
      previewTotal.textContent = `${Number(s.totalRows || 0).toLocaleString()} total row${s.totalRows === 1 ? "" : "s"} in export`;
    }

    const suppressedTotal = Number(s.skipped_deleted || 0) + Number(s.skipped_newer_unwatch || 0);
    const rows = [
      ["Ready to import (completed playback)", Number(s.new || 0).toLocaleString()],
      ["Already in Plekt (merged / duplicate)", Number(s.merged || 0).toLocaleString()],
      ["Needs review (held until approved)", currentReviewItems.length.toLocaleString()],
      ["Skipped — incomplete / partial", Number(s.skipped_incomplete || 0).toLocaleString()],
      ["Skipped — outside selected libraries", Number(s.skipped_library_scope || 0).toLocaleString()],
      ["Skipped — suppressed / newer unwatch", suppressedTotal.toLocaleString()],
      ["Skipped — missing date, IDs, or unsupported", Number(s.rejected || 0).toLocaleString()],
    ];
    summaryRows.innerHTML = rows.map(([label, val]) => `
      <div class="link-row">
        <span class="link-provider">${escapeHtml(label)}</span>
        <span class="link-remote"><b>${escapeHtml(val)}</b></span>
      </div>`).join("");

    const collapsedCount = Number(s.collapsedDuplicateCount || 0);
    if (collapsedCount > 0) {
      collapsedNote.textContent = s.collapsedDuplicateNote
        || `${collapsedCount} identical same-second duplicate watch ${collapsedCount === 1 ? "row was" : "rows were"} collapsed into a single watch.`;
      collapsedNote.hidden = false;
    } else {
      collapsedNote.hidden = true;
      collapsedNote.textContent = "";
    }

    if (currentReviewItems.length > 0) {
      reviewPanel.hidden = false;
      reviewList.innerHTML = currentReviewItems
        .map((item) => renderReviewRowHtml(item, reviewDecisions.get(item.reviewKey) || "skip"))
        .join("");
    } else {
      reviewPanel.hidden = true;
      reviewList.innerHTML = "";
    }

    const effectiveSyncRole = currentBinding?.syncRole || syncRole || savedConn?.sync || null;
    const allowForward = canForwardFromSyncRole(effectiveSyncRole);
    forwardRow.hidden = !allowForward;
    if (forwardCheckbox) {
      forwardCheckbox.checked = false;
      forwardCheckbox.disabled = !allowForward;
    }

    updateImportButtonAndCounts();
  }

  function paintReviewRow(reviewKey) {
    const row = reviewList.querySelector(`[data-silo-review-row="${CSS.escape(reviewKey)}"]`);
    if (!row) return;
    const chosen = reviewDecisions.get(reviewKey) || "skip";
    row.querySelectorAll("[data-silo-review-choice]").forEach((btn) => {
      const active = btn.dataset.siloReviewChoice === chosen;
      btn.classList.toggle("is-chosen", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function applyAllReviewDecisions(choice) {
    for (const item of currentReviewItems) {
      reviewDecisions.set(item.reviewKey, choice);
      paintReviewRow(item.reviewKey);
    }
    updateImportButtonAndCounts();
  }

  async function cancelActivePreview(showCancelledState = false) {
    clearPollTimer();
    const jobToCancel = activeJobId;
    activeJobId = "";
    if (!jobToCancel) return;
    try {
      await fetch("/api/silo/history/preview-cancel", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ jobId: jobToCancel, connectionId: connId }),
      });
    } catch {
      // Best-effort cancel.
    }
    if (showCancelledState && !closed) {
      showError({
        code: "SILO_PREVIEW_CANCELLED",
        message: "Silo watch history preview was cancelled.",
        retryable: true,
      });
    }
  }

  async function pollPreviewStatus(jobId, deadline) {
    if (closed || activeJobId !== jobId) return;
    if (Date.now() > deadline) {
      showError({
        code: "SILO_EXPORT_INTERRUPTED",
        message: "Silo preview timed out before completing. Retry the preview.",
        retryable: true,
      });
      return;
    }
    try {
      const response = await fetch(`/api/silo/history/preview-status?jobId=${encodeURIComponent(jobId)}`, {
        headers: authHeaders(),
      });
      const data = await response.json().catch(() => ({}));
      if (closed || activeJobId !== jobId) return;
      if (!response.ok || !data.ok) {
        showError({ code: data.code, status: response.status, message: data.error, retryable: data.retryable });
        return;
      }
      if (data.binding) updateBindingHeader(data.binding);
      if (data.status === "complete" || data.status === "imported") {
        renderPreview(data);
        return;
      }
      if (data.status === "failed") {
        showError({ code: data.code, status: response.status, message: data.error || data.message, retryable: data.retryable });
        return;
      }
      if (data.status === "cancelled") {
        showError({ code: "SILO_PREVIEW_CANCELLED", message: "Silo preview was cancelled.", retryable: true });
        return;
      }
      showProgress(data.message || "Reading Silo watch history…", data.progress);
      pollTimer = window.setTimeout(() => void pollPreviewStatus(jobId, deadline), POLL_INTERVAL_MS);
    } catch (error) {
      if (closed || activeJobId !== jobId) return;
      showError({
        code: "SILO_EXPORT_INTERRUPTED",
        message: error?.message || "Lost connection while checking Silo preview status.",
        retryable: true,
      });
    }
  }

  async function startPreview() {
    clearPollTimer();
    activeJobId = "";
    currentSummary = null;
    currentReviewItems = [];
    reviewDecisions.clear();
    showProgress("Starting Silo watch history preview…", { percent: 5 });

    try {
      const response = await fetch("/api/silo/history/preview-start", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ connectionId: connId }),
      });
      const data = await response.json().catch(() => ({}));
      if (closed) return;
      if (!response.ok || !data.ok || !data.jobId) {
        showError({ code: data.code, status: response.status, message: data.error, retryable: data.retryable });
        return;
      }
      activeJobId = data.jobId;
      if (data.binding) updateBindingHeader(data.binding);
      showProgress(data.message || "Fetching watch history export from Silo…", data.progress || { percent: 10 });
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      pollTimer = window.setTimeout(() => void pollPreviewStatus(activeJobId, deadline), POLL_INTERVAL_MS);
    } catch (error) {
      if (closed) return;
      showError({
        code: "SILO_EXPORT_INTERRUPTED",
        message: error?.message || "Could not start Silo watch history preview.",
        retryable: true,
      });
    }
  }

  async function submitImport() {
    if (importing || !activeJobId || totalSelectedToImport() <= 0) return;
    importing = true;
    updateImportButtonAndCounts();

    const decisionsPayload = {};
    for (const item of currentReviewItems) {
      decisionsPayload[item.reviewKey] = reviewDecisions.get(item.reviewKey) || "skip";
    }
    const backup = backupCheckbox ? Boolean(backupCheckbox.checked) : true;
    const forwardToTargets = Boolean(!forwardRow.hidden && forwardCheckbox?.checked);

    try {
      const response = await fetch("/api/silo/history/import", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({
          jobId: activeJobId,
          reviewDecisions: decisionsPayload,
          backup,
          forwardToTargets,
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (closed) return;
      if (!response.ok || !result.ok) {
        importing = false;
        showError({
          code: result.code,
          status: response.status,
          message: result.error || "Silo watch history import failed.",
          retryable: result.code === "SILO_PREVIEW_STALE" ? true : result.retryable,
        });
        return;
      }

      importing = false;
      activeJobId = "";
      previewPanel.hidden = true;
      errorPanel.hidden = true;
      progressPanel.hidden = true;
      cancelPreviewBtn.hidden = true;
      importSubmitBtn.hidden = true;
      importResultPanel.hidden = false;

      const inserted = Number(result.inserted || 0);
      const skipped = Number(result.skipped || 0);
      const rejected = Number(result.rejected || 0);
      importResultMessage.textContent = `Imported ${inserted.toLocaleString()} watch record${inserted === 1 ? "" : "s"} from ${resolvedLabel}.${result.backupCreated ? " A local backup was created first." : ""}`;
      importResultRows.innerHTML = [
        ["Inserted", inserted.toLocaleString()],
        ["Skipped", skipped.toLocaleString()],
        ["Rejected", rejected.toLocaleString()],
      ].map(([label, val]) => `
        <div class="link-row">
          <span class="link-provider">${escapeHtml(label)}</span>
          <span class="link-remote"><b>${escapeHtml(val)}</b></span>
        </div>`).join("");

      if (inserted > 0) {
        state.statsLoaded = false;
        state.upNextLoadedAt = 0;
        window.dispatchEvent(new CustomEvent("plekt:history-imported", {
          detail: { source: "silo_import", connectionId: connId, inserted, skipped, rejected },
        }));
      }
      onImported?.(result);
    } catch (error) {
      if (closed) return;
      importing = false;
      showError({
        code: "SILO_EXPORT_INTERRUPTED",
        message: error?.message || "Silo watch history import failed.",
        retryable: true,
      });
    }
  }

  const onKeydown = (event) => trapDialogKey(event, overlay, close);
  function close() {
    if (closed) return;
    closed = true;
    clearPollTimer();
    if (activeJobId && !progressPanel.hidden) {
      void cancelActivePreview(false);
    }
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    if (opener?.isConnected) opener.focus?.();
  }

  overlay._settingsClose = close;
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", onKeydown, true);

  q(".settings-modal-close")?.addEventListener("click", close);
  q(".settings-modal-cancel")?.addEventListener("click", close);
  cancelPreviewBtn?.addEventListener("click", () => {
    cancelPreviewBtn.disabled = true;
    void cancelActivePreview(true);
  });
  retryBtn?.addEventListener("click", () => void startPreview());
  q("[data-silo-review-select-all]")?.addEventListener("click", () => applyAllReviewDecisions("import"));
  q("[data-silo-review-skip-all]")?.addEventListener("click", () => applyAllReviewDecisions("skip"));
  reviewList?.addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest("[data-silo-review-choice]") : null;
    if (!btn) return;
    const key = btn.dataset.reviewKey;
    const choice = btn.dataset.siloReviewChoice;
    if (!key || (choice !== "import" && choice !== "skip")) return;
    reviewDecisions.set(key, choice);
    paintReviewRow(key);
    updateImportButtonAndCounts();
  });
  importSubmitBtn?.addEventListener("click", () => void submitImport());

  document.body.appendChild(overlay);
  q(".settings-modal-close")?.focus({ preventScroll: true });
  void startPreview();

  return { close };
}
