// Setup Import & sync Manual Watch review modal.
// Stays on /setup (unlike navigating to the full Manual Watch review page).
import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, formatDate, trapDialogKey } from "./utils.js?v=2.8.0.0.12";

const CONFIRM_MODES = Object.freeze([
  { value: "detected", label: "When detected" },
  { value: "now", label: "Mark watched now" },
  { value: "release_day", label: "Release day" },
  { value: "episode_timing", label: "Episode timing" },
]);
const DEFAULT_CONFIRM_MODE = "detected";

function authHeaders(json = false) {
  return {
    ...buildAuthHeaders(state.token),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function reviewTitle(review = {}) {
  const media = review.media || {};
  if (review.media_type === "episode" || media.type === "episode") {
    const show = String(review.show_title || media.showTitle || media.show_title || "").trim();
    const season = review.season ?? media.season;
    const episode = review.episode ?? media.episode;
    const code = season != null && episode != null
      ? `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`
      : "";
    const epTitle = String(review.episode_title || media.episodeTitle || media.episode_title || "").trim();
    const primary = show ? `${show}${code ? ` - ${code}` : ""}` : (review.title || media.title || "Episode");
    return epTitle && !primary.includes(epTitle) ? `${primary} (${epTitle})` : primary;
  }
  return String(review.title || media.title || "Untitled").trim() || "Untitled";
}

function reviewWhy(review = {}) {
  if (review.review_kind === "source_mismatch") return "Source mismatch — confirm the match before dating this watch.";
  return "Marked watched without a usable watch date.";
}

export function filterSetupManualWatchReviews(reviews = [], { connectionId = "", provider = "" } = {}) {
  const conn = String(connectionId || "").trim();
  const source = String(provider || "").trim().toLowerCase();
  return (Array.isArray(reviews) ? reviews : []).filter((review) => {
    if (conn && String(review.connectionId || review.connection_id || "").trim() === conn) return true;
    if (!conn && source && String(review.source || "").trim().toLowerCase() === source) return true;
    return false;
  });
}

async function postReviewAction(id, action, mode = "") {
  const payload = {};
  if (mode) payload.mode = mode;
  if (action === "approve") payload.background_sync = true;
  const response = await fetch(`/api/manual-watch-review/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.ok) {
    throw new Error(body.error || `Could not ${action} this review.`);
  }
  return body;
}

export function openSetupManualWatchReviewModal({
  connectionId = "",
  provider = "",
  connectionLabel = "",
  onChanged = null,
  onQueueEmpty = null,
} = {}) {
  const connId = String(connectionId || "").trim();
  const providerKey = String(provider || "").trim().toLowerCase();
  if (!connId && !providerKey) return null;

  document.querySelectorAll(".setup-manual-watch-review-overlay").forEach((el) => {
    if (typeof el._settingsClose === "function") el._settingsClose();
    else el.remove();
  });

  const opener = document.activeElement;
  const label = String(connectionLabel || providerKey || "media server").trim();
  let closed = false;
  let busy = false;
  let confirmMode = DEFAULT_CONFIRM_MODE;
  let reviews = [];

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay settings-modal-overlay setup-manual-watch-review-overlay";
  overlay.innerHTML = `
    <div class="edit-dialog settings-modal silo-history-import-modal" role="dialog" aria-modal="true" aria-label="Manual Watch review for ${escapeAttribute(label)}">
      <header class="settings-modal-head">
        <h3>Manual Watch review — ${escapeHtml(label)}</h3>
        <button class="settings-modal-close" type="button" aria-label="Close">&times;</button>
      </header>
      <div class="settings-modal-body silo-history-import-body">
        <section class="silo-history-card silo-history-review-panel">
          <div class="silo-history-card-head silo-history-review-heading" data-setup-mwr-controls>
            <div>
              <b>Needs a date decision</b>
              <small class="muted-copy" data-setup-mwr-count style="display:block;"></small>
            </div>
            <div class="silo-history-review-bulk" data-setup-mwr-bulk>
              <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-setup-mwr-confirm-all>Confirm all</button>
              <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-setup-mwr-dismiss-all>Dismiss all</button>
            </div>
          </div>
          <div data-setup-mwr-tools>
            <p class="settings-field-help silo-history-review-help">Confirm with a date policy, or dismiss to leave them out of Plekt history.</p>
            <label class="settings-field-help" style="display:block;margin:0 0 var(--space-2);">
              Confirm as
              <select class="field" data-setup-mwr-mode-select style="margin-top:var(--space-1);width:auto;min-width:12rem;">
                ${CONFIRM_MODES.map((mode) => `<option value="${escapeAttribute(mode.value)}"${mode.value === confirmMode ? " selected" : ""}>${escapeHtml(mode.label)}</option>`).join("")}
              </select>
            </label>
          </div>
          <p class="message muted is-loading" data-setup-mwr-status role="status" aria-live="polite" style="display:block;">Loading pending reviews…</p>
          <div class="silo-history-review-list" data-setup-mwr-list></div>
        </section>
      </div>
      <footer class="settings-modal-foot">
        <div class="settings-modal-actions" style="width:100%;justify-content:flex-end;">
          <button type="button" class="button-ghost sync-action-btn sync-tool-button settings-modal-cancel">Close</button>
        </div>
      </footer>
    </div>
  `;

  const q = (sel) => overlay.querySelector(sel);
  const countEl = q("[data-setup-mwr-count]");
  const statusEl = q("[data-setup-mwr-status]");
  const listEl = q("[data-setup-mwr-list]");
  const controlsEl = q("[data-setup-mwr-controls]");
  const toolsEl = q("[data-setup-mwr-tools]");
  const bulkEl = q("[data-setup-mwr-bulk]");
  const modeSelect = q("[data-setup-mwr-mode-select]");

  function setBusy(next) {
    busy = Boolean(next);
    overlay.querySelectorAll("button, select").forEach((el) => {
      if (el.classList.contains("settings-modal-close") || el.classList.contains("settings-modal-cancel")) return;
      el.disabled = busy;
    });
  }

  function renderList() {
    const hasItems = reviews.length > 0;
    if (controlsEl) controlsEl.hidden = !hasItems;
    if (toolsEl) toolsEl.hidden = !hasItems;
    if (bulkEl) bulkEl.hidden = !hasItems;
    if (countEl) {
      countEl.textContent = hasItems
        ? `${reviews.length} pending`
        : "";
    }
    if (!hasItems) {
      listEl.innerHTML = `<p class="muted-copy" style="margin:0;">Nothing left to review for this server. Plekt may already have dated these watches.</p>`;
      return;
    }
    listEl.innerHTML = reviews.map((review) => {
      const id = escapeAttribute(String(review.id || ""));
      return `
        <article class="silo-history-review-row" data-setup-mwr-row="${id}">
          <div class="silo-history-review-item">
            <b>${escapeHtml(reviewTitle(review))}</b>
            <p class="muted-copy silo-history-review-meta">${escapeHtml(reviewWhy(review))}${review.created_at ? ` Detected ${escapeHtml(formatDate(review.created_at))}.` : ""}</p>
          </div>
          <div class="silo-history-review-choices">
            <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-setup-mwr-confirm="${id}">Confirm</button>
            <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-setup-mwr-dismiss="${id}">Dismiss</button>
          </div>
        </article>`;
    }).join("");
  }

  async function loadReviews() {
    statusEl.hidden = false;
    statusEl.classList.add("is-loading");
    statusEl.textContent = "Loading pending reviews…";
    try {
      const response = await fetch("/api/manual-watch-review?refresh=1", {
        cache: "no-store",
        headers: authHeaders(),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) throw new Error(body.error || "Could not load Manual Watch review.");
      reviews = filterSetupManualWatchReviews(body.reviews || [], { connectionId: connId, provider: providerKey });
      statusEl.hidden = true;
      statusEl.textContent = "";
      renderList();
      if (!reviews.length) {
        statusEl.hidden = true;
        statusEl.textContent = "";
        onQueueEmpty?.();
      }
    } catch (error) {
      statusEl.classList.remove("is-loading");
      statusEl.textContent = error?.message || "Could not load Manual Watch review.";
      reviews = [];
      renderList();
    }
  }

  async function runAction(ids, action) {
    if (busy || !ids.length) return;
    setBusy(true);
    statusEl.hidden = false;
    statusEl.classList.add("is-loading");
    statusEl.textContent = action === "dismiss"
      ? `Dismissing ${ids.length}…`
      : `Confirming ${ids.length}…`;
    const failed = [];
    for (const id of ids) {
      try {
        await postReviewAction(id, action, action === "approve" ? confirmMode : "");
      } catch (error) {
        failed.push({ id, error: error?.message || "Failed" });
      }
    }
    await loadReviews();
    onChanged?.({ remaining: reviews.length, failed });
    setBusy(false);
    if (failed.length) {
      statusEl.hidden = false;
      statusEl.classList.remove("is-loading");
      statusEl.textContent = `${failed.length} could not be updated. ${failed[0].error}`;
    } else if (!reviews.length) {
      statusEl.hidden = false;
      statusEl.classList.remove("is-loading");
      statusEl.textContent = "All caught up for this server.";
      onQueueEmpty?.();
    }
  }

  const onKeydown = (event) => trapDialogKey(event, overlay, close);
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeydown, true);
    overlay.remove();
    onChanged?.({ remaining: reviews.length, closed: true });
    if (opener?.isConnected) opener.focus?.();
  }

  overlay._settingsClose = close;
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", onKeydown, true);
  q(".settings-modal-close")?.addEventListener("click", close);
  q(".settings-modal-cancel")?.addEventListener("click", close);
  modeSelect?.addEventListener("change", () => {
    if (busy) return;
    confirmMode = modeSelect.value || DEFAULT_CONFIRM_MODE;
  });
  q("[data-setup-mwr-confirm-all]")?.addEventListener("click", () => {
    void runAction(reviews.map((review) => String(review.id)), "approve");
  });
  q("[data-setup-mwr-dismiss-all]")?.addEventListener("click", () => {
    void runAction(reviews.map((review) => String(review.id)), "dismiss");
  });
  listEl?.addEventListener("click", (event) => {
    const confirmBtn = event.target instanceof Element ? event.target.closest("[data-setup-mwr-confirm]") : null;
    if (confirmBtn) {
      void runAction([confirmBtn.dataset.setupMwrConfirm], "approve");
      return;
    }
    const dismissBtn = event.target instanceof Element ? event.target.closest("[data-setup-mwr-dismiss]") : null;
    if (dismissBtn) void runAction([dismissBtn.dataset.setupMwrDismiss], "dismiss");
  });

  document.body.appendChild(overlay);
  q(".settings-modal-close")?.focus({ preventScroll: true });
  void loadReviews();
  return { close };
}
