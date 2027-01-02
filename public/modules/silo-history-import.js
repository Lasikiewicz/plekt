// Silo Media Server watch history preview & import modal (Step 3).
// Opened on demand from the Silo server editor via loadRouteModule("silo-history-import").
import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, trapDialogKey } from "./utils.js?v=2.8.0.0.12";

const POLL_INTERVAL_MS = 750;
const POLL_TIMEOUT_MS = 12 * 60 * 1000;

const REVIEW_REASON_LABELS = {
  manual_source: "Silo marked this watched without a full playback record",
  mirrored_import_source: "Came from a mirrored import that may not match Plekt",
  provider_id_mismatch: "Provider IDs do not match Plekt’s copy of this title",
  possible_rewatch: "Possible rewatch — Plekt already has a nearby watch",
};

const SILO_SOURCE_LABELS = {
  playback: "playback",
  manual: "manual mark",
  import: "import",
};

// Tabs keep Needs Review scannable when several hold reasons appear together.
export const SILO_REVIEW_TABS = Object.freeze([
  {
    id: "possible_rewatch",
    label: "Possible rewatches",
    reasons: ["possible_rewatch"],
    help: "Only these held rows. Import held adds this rewatch; Leave out keeps it out of this import. Ready watches still import when you confirm below.",
  },
  {
    id: "provider_id_mismatch",
    label: "ID mismatches",
    reasons: ["provider_id_mismatch"],
    help: "Only these held rows. Import held if it is the same title; Leave out keeps it out of this import. Ready watches still import when you confirm below.",
  },
  {
    id: "other",
    label: "Other holds",
    reasons: ["manual_source", "mirrored_import_source"],
    help: "Only these held rows. Import held adds the watch; Leave out keeps it out of this import. Ready watches still import when you confirm below.",
  },
]);

export function siloReviewTabForReason(reason = "") {
  const key = String(reason || "").trim();
  return SILO_REVIEW_TABS.find((tab) => tab.reasons.includes(key)) || SILO_REVIEW_TABS[SILO_REVIEW_TABS.length - 1];
}

export function groupSiloReviewItemsByTab(items = []) {
  const groups = new Map(SILO_REVIEW_TABS.map((tab) => [tab.id, []]));
  for (const item of Array.isArray(items) ? items : []) {
    const tab = siloReviewTabForReason(item?.reason);
    groups.get(tab.id).push(item);
  }
  return SILO_REVIEW_TABS
    .map((tab) => ({ ...tab, items: groups.get(tab.id) || [] }))
    .filter((tab) => tab.items.length > 0);
}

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

function renderOverlapNotes(overlaps = []) {
  if (!Array.isArray(overlaps) || overlaps.length === 0) return "";
  return overlaps.slice(0, 3).map((overlap) => {
    const source = overlap.source || "Plekt";
    const date = formatWatchedDate(overlap.watched_at);
    const gap = overlap.exactTimestampMatch
      ? "exact time"
      : (overlap.gapDays != null ? `${overlap.gapDays}d apart` : "");
    const parts = [source, date, gap].filter(Boolean).join(" · ");
    return `<p class="silo-history-review-note" data-silo-overlap-note>Overlaps Plekt: ${escapeHtml(parts)}</p>`;
  }).join("");
}

function renderReviewRowHtml(item, decision) {
  const key = escapeAttribute(item.reviewKey);
  const { primary, typeLabel } = formatItemCoords(item);
  const sourceKey = String(item.siloSource || "playback").toLowerCase();
  const sourceLabel = SILO_SOURCE_LABELS[sourceKey] || sourceKey;
  const reasonLabel = REVIEW_REASON_LABELS[item.reason] || String(item.reason || "Needs a decision");
  const watchedLabel = formatWatchedDate(item.watched_at);
  const overlapsHtml = item.hasOverlap || (Array.isArray(item.overlaps) && item.overlaps.length > 0)
    ? renderOverlapNotes(item.overlaps)
    : "";
  const isImport = decision === "import";
  const isSkip = decision !== "import";

  return `
    <article class="silo-history-review-row" data-silo-review-row="${key}" data-review-key="${key}" data-review-reason="${escapeAttribute(item.reason || "")}">
      <div class="silo-history-review-item">
        <b>${escapeHtml(primary)}</b>
        <p class="muted-copy silo-history-review-meta"><span class="silo-history-review-why">Why held:</span> ${escapeHtml(reasonLabel)}</p>
        <p class="muted-copy silo-history-review-meta">From Silo (${escapeHtml(sourceLabel)}) · ${escapeHtml(typeLabel)} · ${escapeHtml(watchedLabel)}</p>
        ${overlapsHtml}
      </div>
      <div class="silo-history-review-choices">
        <button type="button" class="button-ghost sync-action-btn sync-tool-button${isImport ? " is-chosen" : ""}" aria-pressed="${isImport ? "true" : "false"}" data-silo-review-choice="import" data-review-key="${key}">Import held</button>
        <button type="button" class="button-ghost sync-action-btn sync-tool-button${isSkip ? " is-chosen" : ""}" aria-pressed="${isSkip ? "true" : "false"}" data-silo-review-choice="skip" data-review-key="${key}">Leave out</button>
      </div>
    </article>`;
}

export function openSiloHistoryImportModal({
  connectionId = "",
  resumeJobId = "",
  connectionLabel = "",
  profileName = "",
  serverUrl = "",
  selectedLibraries = [],
  syncRole = null,
  onImported = null,
  setup = false,
  waitsForFirstTransfer = false,
} = {}) {
  const connId = String(connectionId || "").trim();
  const existingJobId = String(resumeJobId || "").trim();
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
  let activeReviewTabId = "";
  // reviewKey -> "import" | "skip". Defaults to "skip" until explicitly approved.
  const reviewDecisions = new Map();
  let importing = false;
  // Previews live in memory for a short time, so a saved one can be gone. It is rebuilt once per dialog.
  let rebuilt = false;

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay silo-history-import-overlay";
  overlay.dataset.siloHistoryModal = connId;
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal silo-history-import-modal" role="dialog" aria-modal="true" aria-label="Import Watch History from ${escapeAttribute(resolvedLabel)}">
      <header class="settings-modal-head">
        <h3>Import Watch History — ${escapeHtml(resolvedLabel)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body silo-history-import-body">
        <p class="muted-copy silo-history-compact-meta" data-silo-binding-header>
          <span data-silo-binding-profile>${escapeHtml(resolvedProfile || "Bound Silo profile")}</span>
          <span aria-hidden="true"> · </span>
          <span data-silo-binding-libraries>${escapeHtml(formatLibrariesText(selectedLibraries, null))}</span>
        </p>
        <span hidden data-silo-binding-connection>${escapeHtml(resolvedLabel)}${resolvedUrl ? `<span class="link-server">${escapeHtml(resolvedUrl)}</span>` : ""}</span>

        <section data-silo-progress-panel hidden>
          <p class="message muted is-loading" data-silo-progress-message role="status" aria-live="polite" style="display:block;">Starting Silo watch history preview…</p>
          <div class="tautulli-preview-progress is-indeterminate" data-silo-progress-track role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="tautulli-preview-progress-bar" data-silo-progress-bar style="width:20%;"></div>
          </div>
          <p class="tautulli-preview-progress-text" data-silo-progress-text>Connecting to Silo…</p>
        </section>

        <section data-silo-error-panel hidden>
          <div class="tautulli-plex-notice silo-history-error-notice">
            <b data-silo-error-title>Preview failed</b>
            <p data-silo-error-detail style="margin:6px 0 0;"></p>
            <div style="margin-top:var(--space-2);display:flex;gap:var(--space-2);flex-wrap:wrap;">
              <button type="button" class="button-primary sync-action-btn sync-tool-button" data-silo-retry-preview hidden>Retry Preview</button>
            </div>
          </div>
        </section>

        <p class="muted-copy silo-history-compact-summary" data-silo-preview-summary hidden>
          <span data-silo-preview-total></span>
          <span data-silo-summary-rows></span>
        </p>
        <p class="tautulli-plex-notice" data-silo-collapsed-duplicates hidden style="max-width:none;"></p>

        <p class="tautulli-plex-notice" data-silo-rebuilt-note role="status" hidden style="max-width:none;">The earlier preview expired, so Plekt made a new one. Nothing was imported. Check your choices again.</p>

        <section data-silo-preview-panel hidden>
          <section class="silo-history-card silo-history-review-panel" data-silo-review-panel hidden>
            <div class="silo-history-card-head silo-history-review-heading">
              <div>
                <b>Held watches</b>
                <small class="muted-copy" data-silo-review-count style="display:block;"></small>
              </div>
              <div class="silo-history-review-bulk">
                <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-silo-review-select-all>Import these held</button>
                <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-silo-review-skip-all>Leave these held out</button>
              </div>
            </div>
            <div class="segmented-control silo-history-review-tabs" role="tablist" aria-label="Review reason" data-silo-review-tabs hidden></div>
            <p class="settings-field-help silo-history-review-help" data-silo-review-help></p>
            <div class="silo-history-review-list" data-silo-review-list></div>
          </section>

          <div class="silo-history-compact-options" data-silo-import-options>
            <label class="silo-history-compact-check">
              <input type="checkbox" data-silo-backup-checkbox checked />
              <span>Create a watch-history backup first</span>
            </label>
            <label class="silo-history-compact-check" data-silo-forward-row hidden>
              <input type="checkbox" data-silo-forward-checkbox />
              <span>Forward imported watches to other sync targets</span>
            </label>
          </div>
        </section>

        <section data-silo-import-result hidden>
          <section class="silo-history-card">
            <div class="silo-history-card-head"><b>Import Complete</b></div>
            <p class="message success" data-silo-import-result-message role="status" aria-live="polite" style="display:block;margin:0;"></p>
            <div class="silo-history-binding-list" data-silo-import-result-rows></div>
          </section>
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
  const rebuiltNote = q("[data-silo-rebuilt-note]");
  const summaryCard = q("[data-silo-preview-summary]");
  const previewTotal = q("[data-silo-preview-total]");
  const summaryRows = q("[data-silo-summary-rows]");
  const collapsedNote = q("[data-silo-collapsed-duplicates]");
  const reviewPanel = q("[data-silo-review-panel]");
  const reviewCount = q("[data-silo-review-count]");
  const reviewTabs = q("[data-silo-review-tabs]");
  const reviewHelp = q("[data-silo-review-help]");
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

  function reviewGroups() {
    return groupSiloReviewItemsByTab(currentReviewItems);
  }

  function activeReviewGroup() {
    const groups = reviewGroups();
    return groups.find((tab) => tab.id === activeReviewTabId) || groups[0] || null;
  }

  function renderActiveReviewTab() {
    const groups = reviewGroups();
    if (!groups.length) {
      if (reviewTabs) {
        reviewTabs.hidden = true;
        reviewTabs.innerHTML = "";
      }
      if (reviewHelp) reviewHelp.textContent = "";
      if (reviewList) reviewList.innerHTML = "";
      return;
    }
    if (!groups.some((tab) => tab.id === activeReviewTabId)) {
      activeReviewTabId = groups[0].id;
    }
    const active = groups.find((tab) => tab.id === activeReviewTabId) || groups[0];
    if (reviewTabs) {
      // Always show the reason control so a single type (e.g. all rewatches) is
      // still labelled — hiding it made the list look uncategorised.
      reviewTabs.hidden = false;
      reviewTabs.innerHTML = groups.map((tab) => `
        <button type="button" role="tab" class="segment-button${tab.id === active.id ? " active" : ""}" aria-selected="${tab.id === active.id ? "true" : "false"}" data-silo-review-tab="${escapeAttribute(tab.id)}">${escapeHtml(tab.label)} (${tab.items.length})</button>`).join("");
    }
    if (reviewHelp) {
      reviewHelp.textContent = active.help
        || "This list is only held watches. Ready watches import separately when you confirm below.";
    }
    if (reviewList) {
      reviewList.innerHTML = active.items
        .map((item) => renderReviewRowHtml(item, reviewDecisions.get(item.reviewKey) || "skip"))
        .join("");
    }
  }

  function updateImportButtonAndCounts() {
    const approved = approvedReviewCount();
    const ready = Number(currentSummary?.new || 0);
    const totalImport = totalSelectedToImport();
    const active = activeReviewGroup();
    const tabApproved = active
      ? active.items.filter((item) => reviewDecisions.get(item.reviewKey) === "import").length
      : 0;
    const heldLeftOut = Math.max(0, currentReviewItems.length - approved);
    if (reviewCount && currentReviewItems.length > 0) {
      reviewCount.textContent = active
        ? `${currentReviewItems.length} held total · this tab ${active.items.length} · ${tabApproved} set to import · ${heldLeftOut} left out`
        : `${currentReviewItems.length} held · ${approved} set to import · ${heldLeftOut} left out`;
    }
    if (importSubmitBtn) {
      importSubmitBtn.disabled = importing || !activeJobId || totalImport <= 0;
      if (importing) {
        importSubmitBtn.textContent = "Importing…";
      } else if (approved > 0) {
        importSubmitBtn.textContent = `Import ${ready.toLocaleString()} ready + ${approved.toLocaleString()} held`;
      } else {
        importSubmitBtn.textContent = `Import ${ready.toLocaleString()} ready watches`;
      }
    }
  }

  function showProgress(messageText, progress = null, { allowCancel = true } = {}) {
    progressPanel.hidden = false;
    errorPanel.hidden = true;
    previewPanel.hidden = true;
    if (summaryCard) summaryCard.hidden = true;
    importResultPanel.hidden = true;
    cancelPreviewBtn.hidden = !allowCancel;
    cancelPreviewBtn.disabled = !allowCancel;
    importSubmitBtn.hidden = true;

    progressMessage.classList.add("is-loading");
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
    if (summaryCard) summaryCard.hidden = true;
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

  // startPreview() drops the old answers, and the server checks the connection and profile again.
  function rebuildExpired(code) {
    if (code !== "SILO_PREVIEW_NOT_FOUND" || rebuilt) return false;
    rebuilt = true;
    void startPreview();
    return true;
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
    if (summaryCard) summaryCard.hidden = false;
    importSubmitBtn.hidden = false;

    const s = currentSummary;
    const skippedTotal = Number(s.skipped_incomplete || 0)
      + Number(s.skipped_library_scope || 0)
      + Number(s.skipped_deleted || 0)
      + Number(s.skipped_newer_unwatch || 0)
      + Number(s.rejected || 0);
    const summaryParts = [
      `${Number(s.new || 0).toLocaleString()} ready`,
      currentReviewItems.length ? `${currentReviewItems.length.toLocaleString()} need review` : "",
      Number(s.merged || 0) > 0 ? `${Number(s.merged || 0).toLocaleString()} already in Plekt` : "",
      skippedTotal > 0 ? `${skippedTotal.toLocaleString()} skipped` : "",
    ].filter(Boolean);
    if (previewTotal) {
      previewTotal.textContent = `${Number(s.totalRows || 0).toLocaleString()} scanned`;
    }
    if (summaryRows) {
      summaryRows.textContent = summaryParts.length ? ` · ${summaryParts.join(" · ")}` : "";
    }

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
      activeReviewTabId = groupSiloReviewItemsByTab(currentReviewItems)[0]?.id || "";
      renderActiveReviewTab();
    } else {
      reviewPanel.hidden = true;
      activeReviewTabId = "";
      if (reviewTabs) {
        reviewTabs.hidden = true;
        reviewTabs.innerHTML = "";
      }
      if (reviewHelp) reviewHelp.textContent = "";
      if (reviewList) reviewList.innerHTML = "";
    }

    const effectiveSyncRole = currentBinding?.syncRole || syncRole || savedConn?.sync || null;
    const allowForward = canForwardFromSyncRole(effectiveSyncRole);
    forwardRow.hidden = !allowForward || waitsForFirstTransfer;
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
    const targets = activeReviewGroup()?.items || currentReviewItems;
    for (const item of targets) {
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
        if (rebuildExpired(data.code)) return;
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
        body: JSON.stringify({ connectionId: connId, setup }),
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
    const totalImport = totalSelectedToImport();
    updateImportButtonAndCounts();
    showProgress(
      `Importing ${totalImport.toLocaleString()} watch${totalImport === 1 ? "" : "es"} into Plekt…`,
      null,
      { allowCancel: false },
    );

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
          setup,
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (closed) return;
      if (!response.ok || !result.ok) {
        importing = false;
        if (rebuildExpired(result.code)) {
          rebuiltNote.hidden = false;
          return;
        }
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
      rebuiltNote.hidden = true;
      if (summaryCard) summaryCard.hidden = true;
      errorPanel.hidden = true;
      progressPanel.hidden = true;
      cancelPreviewBtn.hidden = true;
      importSubmitBtn.hidden = true;
      importResultPanel.hidden = false;

      const inserted = Number(result.inserted || 0);
      const insertSkipped = Number(result.skipped || 0);
      const rejected = Number(result.rejected || 0);
      const summary = result.summary || {};
      const reviewedSkipped = Number(summary.reviewed_skipped || 0);
      const reviewedImported = Number(summary.reviewed_imported || 0);
      const readyInserted = Math.max(0, inserted - reviewedImported);
      const resultBits = [
        `${readyInserted.toLocaleString()} ready watch${readyInserted === 1 ? "" : "es"} imported`,
        reviewedImported > 0 ? `${reviewedImported.toLocaleString()} held watch${reviewedImported === 1 ? "" : "es"} imported` : "",
        reviewedSkipped > 0 ? `${reviewedSkipped.toLocaleString()} held watch${reviewedSkipped === 1 ? "" : "es"} left out` : "",
      ].filter(Boolean);
      importResultMessage.textContent = `${resultBits.join(". ")}.${result.backupCreated ? " A local backup was created first." : ""}`;
      const resultRows = [
        ["Ready watches imported", readyInserted.toLocaleString()],
        reviewedImported > 0 ? ["Held watches imported", reviewedImported.toLocaleString()] : null,
        ["Held watches left out", reviewedSkipped.toLocaleString()],
        insertSkipped > 0 ? ["Skipped on write", insertSkipped.toLocaleString()] : null,
        rejected > 0 ? ["Rejected", rejected.toLocaleString()] : null,
      ].filter(Boolean);
      importResultRows.innerHTML = resultRows.map(([label, val]) => `
        <div class="silo-history-binding-row">
          <span class="silo-history-binding-label">${escapeHtml(label)}</span>
          <span class="silo-history-binding-value"><b>${escapeHtml(val)}</b></span>
        </div>`).join("");

      if (inserted > 0) {
        state.statsLoaded = false;
        state.upNextLoadedAt = 0;
        window.dispatchEvent(new CustomEvent("plekt:history-imported", {
          detail: {
            source: "silo_import",
            connectionId: connId,
            inserted,
            skipped: insertSkipped + reviewedSkipped,
            rejected,
          },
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
    // The preview setup made is still needed when the review is opened again.
    if (activeJobId && activeJobId !== existingJobId && !progressPanel.hidden) {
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
  reviewTabs?.addEventListener("click", (event) => {
    const tab = event.target instanceof Element ? event.target.closest("[data-silo-review-tab]") : null;
    if (!tab) return;
    const nextId = tab.dataset.siloReviewTab || "";
    if (!nextId || nextId === activeReviewTabId) return;
    activeReviewTabId = nextId;
    renderActiveReviewTab();
    updateImportButtonAndCounts();
  });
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
  if (existingJobId) {
    activeJobId = existingJobId;
    showProgress("Loading Silo review…", { percent: 50 });
    void pollPreviewStatus(existingJobId, Date.now() + POLL_TIMEOUT_MS);
  } else {
    void startPreview();
  }

  return { close };
}
