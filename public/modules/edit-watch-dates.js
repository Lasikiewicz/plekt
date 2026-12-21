import { state } from "./state.js?v=2.7.0.0.0";
import { escapeHtml, escapeAttribute, slug, showTitleFrom, formatDate, actualWatchHistory, sourceBadgeHtml } from "./utils.js?v=2.7.0.0.0";
import { isWatchedHistoryAction } from "./sync.js?v=2.7.0.0.0";
import { dateAtMiddayIso, refreshShowAfterManualWatch, watchedAtForChoice, watchedReferenceFor } from "./watch-action.js?v=2.7.0.0.0";
import { calendarStateFromIso, mountCalendarPicker } from "./calendar-picker.js?v=2.7.0.0.0";
import { _setMessage, _clearDerivedUiCaches, _renderImmersiveShowModal, _openShowImmersiveModalByTmdbId, _openShowImmersiveModalByTvdbId, _openConfirmDialog, _loadHistory, _renderExplorer, authHeaders, apiUpdateWatch } from "./edit-dialog-context.js?v=2.7.0.0.0";

async function apiUpdateWatchDates(updates = []) {
  const res = await fetch("/api/update-watch-dates", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ updates }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// Every watch date recorded for the same movie/episode as `id`, oldest first.
async function apiWatchDates(id) {
  try {
    const res = await fetch(`/api/watch-dates?id=${encodeURIComponent(id)}`, { headers: authHeaders() });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(body.rows) || !body.rows.length) return null;
    return body.rows;
  } catch {
    return null;
  }
}

async function apiAddWatchDate(anchorId, watchedAtIso) {
  const res = await fetch("/api/add-watch-date", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ id: anchorId, watched_at: watchedAtIso }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

async function apiDeleteWatchDate(id) {
  const res = await fetch("/api/delete-watch-date", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ id }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

async function apiDeleteWatchDates(ids) {
  const res = await fetch("/api/delete-watch-dates", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ── Apply a watched_at update to in-memory state ──────────────────────────

export function applyWatchedAtToLocalWatchRecord(id, watchedAt) {
  if (!id || !watchedAt) return null;
  let updated = null;

  const updateRow = (row) => {
    if (!row || String(row.id) !== String(id)) return;
    row.watched_at = watchedAt;
    updated = row;
  };

  state.history.forEach(updateRow);
  state.historyViewRaw.forEach(updateRow);

  for (const movie of state.moviesRaw || []) {
    let movieUpdated = false;
    if (String(movie.id) === String(id)) {
      movie.watched_at = watchedAt;
      updated = movie;
      movieUpdated = true;
    }
    for (const watch of movie.playHistory || []) {
      if (String(watch.id) !== String(id)) continue;
      watch.watched_at = watchedAt;
      updated = movie;
      movieUpdated = true;
    }
    if (movieUpdated && Array.isArray(movie.playHistory) && movie.playHistory.length) {
      const dates = movie.playHistory.map((watch) => watch.watched_at).filter(Boolean).sort();
      if (dates.length) movie.watched_at = dates.at(-1);
    }
  }

  for (const show of state.showsRaw || []) {
    let showUpdated = false;
    for (const episode of show.episodes || []) {
      if (String(episode.id) !== String(id)) continue;
      episode.watched_at = watchedAt;
      updated = episode;
      showUpdated = true;
    }
    if (show.representative_episode && String(show.representative_episode.id) === String(id)) {
      show.representative_episode.watched_at = watchedAt;
      updated = show.representative_episode;
      showUpdated = true;
    }
    if (showUpdated) {
      const dates = (show.episodes || []).map((episode) => episode.watched_at).filter(Boolean).sort();
      if (dates.length) {
        show.earliest_watched_at = dates[0];
        show.latest_watched_at = dates.at(-1);
      }
    }
  }

  for (const episode of state.showModalEpisodes || []) {
    if (!episode.watched || String(episode.watched.id) !== String(id)) continue;
    episode.watched.watched_at = watchedAt;
    updated = episode.watched;
  }

  return updated;
}

// The date editor is also used for an already-watched episode, so it cannot
// rely on the mark-watched prompt to offer the media-page timing choice. Use
// the same in-memory season rows and directional reference calculation here.
export function episodeTimingFromButton(button) {
  const row = button?.closest(".immersive-episode-row");
  if (!row) return null;

  const seasonNumber = Number(row.dataset?.immersiveSeasonNum);
  const episodeNumber = Number(row.dataset?.immersiveEpisodeNum);
  if (!Number.isFinite(seasonNumber) || !Number.isFinite(episodeNumber)) return null;

  const episode = state.showModalEpisodes.find((candidate) => (
    Number(candidate?.seasonNumber) === seasonNumber
    && Number(candidate?.episodeNumber) === episodeNumber
  ));
  if (!episode) return null;

  const seasonEpisodes = state.showModalEpisodes.filter((candidate) => (
    Number(candidate?.seasonNumber) === seasonNumber
  ));
  const reference = watchedReferenceFor(seasonEpisodes, episode);
  if (!reference?.watchedAt) return null;

  const watchedAt = watchedAtForChoice(
    "match_watched",
    episode,
    "",
    0,
    reference.watchedAt,
    reference.direction,
    reference.runtime,
  );
  if (!watchedAt || Number.isNaN(Date.parse(watchedAt))) return null;

  return {
    watchedAt,
    referenceLabel: reference.label || "",
    direction: reference.direction || "",
  };
}

export function editDateOptionsFromButton(button, entry = null, resolvedTmdbCacheFn = null) {
  const row = button?.closest(".immersive-episode-row");
  const releaseDateFromRow = row?.querySelector(".immersive-episode-dates time[datetime]")?.getAttribute("datetime");
  const episodeTiming = episodeTimingFromButton(button);
  const episodeOptions = {};
  if (releaseDateFromRow) episodeOptions.releaseDate = releaseDateFromRow;
  if (episodeTiming) episodeOptions.episodeTiming = episodeTiming;
  if (Object.keys(episodeOptions).length) return episodeOptions;

  // A movie's detail page can be opened directly (deep link, refresh) without
  // ever populating state.history, so `entry` may be missing even though the
  // click happened on the currently open movie modal - fall back to the
  // modal's own tmdb id in that case instead of reporting no release date.
  const editId = button?.dataset?.editId;
  const isActiveMovieModal = state.activeMovieModalId && editId && String(state.activeMovieModalId) === String(editId);

  if ((entry?.media_type === "movie" || isActiveMovieModal) && resolvedTmdbCacheFn) {
    const tmdbId = entry?.tmdb_id || state.activeMovieTmdbId || "";
    const title = entry?.title || "";
    let tmdbData = resolvedTmdbCacheFn("movie", tmdbId, title);
    if (!tmdbData?.release_date && tmdbId) {
      const prefix = `movie|${tmdbId}|`;
      for (const [key, cached] of state.tmdbDetailsCache.entries()) {
        if (key.startsWith(prefix) && cached && typeof cached.then !== "function" && cached.release_date) {
          tmdbData = cached;
          break;
        }
      }
    }
    if (tmdbData?.release_date) return { releaseDate: tmdbData.release_date };
  }

  return {};
}

// ── Edit date dialog ───────────────────────────────────────────────────────

export function openEditDateDialog(_container, id, currentWatchedAt, onSaved, options = {}) {
  document.querySelectorAll(".edit-dialog-overlay").forEach((el) => el.remove());

  const releaseDate = String(options.releaseDate || "").slice(0, 10);
  const releaseLabel = releaseDate
    ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(`${releaseDate}T12:00:00`))
    : "Release date unavailable";
  const episodeTiming = options.episodeTiming && typeof options.episodeTiming === "object"
    ? options.episodeTiming
    : null;
  const episodeTimingWatchedAt = String(episodeTiming?.watchedAt || "");
  const episodeTimingReference = String(episodeTiming?.referenceLabel || "");
  const episodeTimingDirection = episodeTiming?.direction === "before_next" ? "Before" : "After";
  const episodeTimingLabel = episodeTimingWatchedAt
    ? `${episodeTimingReference ? `${episodeTimingDirection} ${episodeTimingReference} · ` : ""}${formatDate(episodeTimingWatchedAt)}`
    : "Episode timing unavailable";

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay";
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.innerHTML = `
    <div class="edit-dialog glass-panel edit-dialog--watch-date">
      <h3>Edit Watch Date</h3>
      <p class="edit-dialog-status is-muted">Loading watch dates…</p>
    </div>
  `;
  document.body.appendChild(overlay);

  const rowLabel = (index) => `Watch ${index + 1}`;
  const toIso = (value) => {
    const date = new Date(value || Date.now());
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  };
  const renderRow = (index, watchedAt, rowId, source) => `
    <div class="watch-date-list-row" data-row-id="${escapeAttribute(rowId || "")}" data-row-new="${rowId ? "" : "1"}">
      <div class="watch-date-row-main">
        <span class="watch-date-row-label">${rowLabel(index)}</span>
        ${source ? sourceBadgeHtml(source) : ""}
        <button type="button" class="watch-date-value-btn" data-watched-iso="${escapeAttribute(toIso(watchedAt))}">
          ${escapeHtml(formatDate(toIso(watchedAt)))}
        </button>
        <button class="watch-date-remove-btn" type="button" title="Remove this watch date" aria-label="Remove this watch date">&times;</button>
      </div>
      <div class="watch-date-calendar-slot"></div>
    </div>
  `;

  (async () => {
    const fetchedRows = await apiWatchDates(id);
    if (!overlay.isConnected) return;
    const rows = fetchedRows && fetchedRows.length ? fetchedRows : [{ id, watched_at: currentWatchedAt }];

    const panel = overlay.querySelector(".edit-dialog");
    panel.innerHTML = `
      <h3>Edit Watch Date</h3>
      <div class="watch-date-list">
        ${rows.map((row, index) => renderRow(index, row.watched_at, row.id, row.source)).join("")}
      </div>
      <button class="button-ghost watch-date-add-btn" type="button">+ Add another watch date</button>
      <div class="watch-date-section-label">Quick choices <span class="muted-copy">(applies to the last row)</span></div>
      <div class="watch-date-options">
        <button class="watch-date-pick edit-date-choice" type="button" data-edit-date-choice="release"${releaseDate ? "" : " disabled"}>
          <span class="watch-date-pick-title">On release date</span>
          <span class="watch-date-pick-sub">${escapeHtml(releaseLabel)}</span>
        </button>
        ${episodeTimingWatchedAt ? `
        <button class="watch-date-pick edit-date-choice" type="button" data-edit-date-choice="episode-timing">
          <span class="watch-date-pick-title">Same as other episodes</span>
          <span class="watch-date-pick-sub">${escapeHtml(episodeTimingLabel)}</span>
        </button>` : ""}
        <button class="watch-date-pick edit-date-choice" type="button" data-edit-date-choice="now">
          <span class="watch-date-pick-title">Now</span>
          <span class="watch-date-pick-sub">Today, ${escapeHtml(new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date()))}</span>
        </button>
      </div>
      <div class="edit-dialog-actions">
        <button class="button-primary edit-dialog-save" type="button">Save</button>
        <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
      </div>
      <p class="edit-dialog-status"></p>
    `;

    const listEl = panel.querySelector(".watch-date-list");
    const lastValueBtn = () => {
      const buttons = listEl.querySelectorAll(".watch-date-value-btn");
      return buttons[buttons.length - 1] || null;
    };
    const setRowValue = (rowEl, iso) => {
      const btn = rowEl.querySelector(".watch-date-value-btn");
      if (!btn) return;
      btn.dataset.watchedIso = iso;
      btn.textContent = formatDate(iso);
    };
    const closeAnyOpenCalendar = () => {
      listEl.querySelectorAll(".watch-date-calendar-slot").forEach((slot) => { slot.innerHTML = ""; });
    };
    const updateRemoveButtonsState = () => {
      const rowEls = [...listEl.querySelectorAll(".watch-date-list-row")];
      rowEls.forEach((rowEl) => {
        const btn = rowEl.querySelector(".watch-date-remove-btn");
        // Removing the last date is the edit-dialog equivalent of Mark
        // unwatched. Keep the same per-row confirmation and let the server
        // clear playstate when no watched row remains.
        if (btn) {
          btn.disabled = false;
          btn.title = "Remove this watch date";
        }
      });
    };
    updateRemoveButtonsState();

    panel.querySelector(".watch-date-add-btn").addEventListener("click", () => {
      closeAnyOpenCalendar();
      const index = listEl.children.length;
      const rowEl = document.createElement("div");
      rowEl.innerHTML = renderRow(index, new Date().toISOString(), "").trim();
      listEl.appendChild(rowEl.firstElementChild);
      updateRemoveButtonsState();
    });

    listEl.addEventListener("click", async (event) => {
      const valueBtn = event.target.closest(".watch-date-value-btn");
      if (valueBtn) {
        const rowEl = valueBtn.closest(".watch-date-list-row");
        const slot = rowEl.querySelector(".watch-date-calendar-slot");
        const alreadyOpen = slot.childElementCount > 0;
        closeAnyOpenCalendar();
        if (alreadyOpen) return;
        const pickerState = calendarStateFromIso(valueBtn.dataset.watchedIso);
        mountCalendarPicker(slot, pickerState, {
          onConfirm: (selectedDate) => {
            setRowValue(rowEl, selectedDate.toISOString());
            slot.innerHTML = "";
          },
          onCancel: () => { slot.innerHTML = ""; },
        });
        return;
      }

      const removeBtn = event.target.closest(".watch-date-remove-btn");
      if (!removeBtn || removeBtn.disabled) return;
      const rowEl = removeBtn.closest(".watch-date-list-row");
      const rowId = rowEl.dataset.rowId;
      const isNew = rowEl.dataset.rowNew === "1";
      const status = panel.querySelector(".edit-dialog-status");

      if (isNew) {
        rowEl.remove();
        updateRemoveButtonsState();
        return;
      }

      const confirmed = await _openConfirmDialog({
        title: "Remove watch date",
        body: "Permanently remove this watch date? This cannot be undone.",
        confirmLabel: "Remove watch date",
        danger: true,
      });
      if (!confirmed) return;

      const rowValueBtn = rowEl.querySelector(".watch-date-value-btn");
      const originalValueText = rowValueBtn?.textContent || "";
      removeBtn.disabled = true;
      if (rowValueBtn) {
        rowValueBtn.disabled = true;
        rowValueBtn.textContent = "Removing…";
      }
      // Scoped to this row's own id so a rerender triggered by an unrelated
      // in-flight sync (e.g. another episode's mark-watched finishing) can't
      // mistake this row for busy, and so this row correctly reads
      // "Unwatching…" underneath if such a rerender does happen mid-delete.
      state.savingUnwatchIds.add(rowId);
      try {
        await apiDeleteWatchDate(rowId);
        state.savingUnwatchIds.delete(rowId);
        rowEl.remove();
        updateRemoveButtonsState();
        overlay.remove();
        if (options.liveOnly) {
          // Clear the short-lived show-detail cache before the callback asks
          // an open detail page to render again. The DELETE emits a keyed
          // watch_history SSE event too, but that event only patches the
          // lightweight episode card; it cannot remove a deleted rewatch from
          // the mounted episode's full watch-date list.
          _clearDerivedUiCaches({ resetExplorer: true });
          await onSaved?.({ deleted: true, deletedId: rowId });
        } else {
          const remainingDates = [...listEl.querySelectorAll(".watch-date-value-btn")]
            .map((btn) => btn.dataset.watchedIso)
            .filter(Boolean)
            .sort();
          _clearDerivedUiCaches({ resetExplorer: true });
          await _loadHistory({ force: true }).catch(() => null);
          if (remainingDates.length) await onSaved?.({ watched_at: remainingDates.at(-1) });
        }
      } catch (err) {
        state.savingUnwatchIds.delete(rowId);
        if (status) status.textContent = `Error: ${err.message}`;
        removeBtn.disabled = false;
        if (rowValueBtn) {
          rowValueBtn.disabled = false;
          rowValueBtn.textContent = originalValueText;
        }
      }
    });

    panel.querySelector(".edit-dialog-cancel").addEventListener("click", () => overlay.remove());
    panel.querySelectorAll("[data-edit-date-choice]").forEach((button) => {
      button.addEventListener("click", () => {
        const btn = lastValueBtn();
        if (!btn) return;
        const rowEl = btn.closest(".watch-date-list-row");
        closeAnyOpenCalendar();
        const choice = button.dataset.editDateChoice;
        if (choice === "release" && releaseDate) setRowValue(rowEl, dateAtMiddayIso(releaseDate));
        if (choice === "episode-timing" && episodeTimingWatchedAt) setRowValue(rowEl, episodeTimingWatchedAt);
        if (choice === "now") setRowValue(rowEl, new Date().toISOString());
      });
    });

    panel.querySelector(".edit-dialog-save").addEventListener("click", async () => {
      const status = panel.querySelector(".edit-dialog-status");
      const rowEls = [...listEl.querySelectorAll(".watch-date-list-row")];
      const entries = rowEls.map((rowEl) => ({
        rowId: rowEl.dataset.rowId || "",
        isNew: rowEl.dataset.rowNew === "1",
        iso: rowEl.querySelector(".watch-date-value-btn")?.dataset.watchedIso || "",
      }));
      if (entries.some((entry) => !entry.iso)) { status.textContent = "Please pick a date for every row."; return; }

      status.textContent = "Saving…";
      try {
        let latestIso = "";
        for (const entry of entries) {
          if (entry.isNew) {
            await apiAddWatchDate(id, entry.iso);
          } else if (entry.rowId) {
            await apiUpdateWatch(entry.rowId, { watched_at: entry.iso });
          }
          if (!latestIso || entry.iso > latestIso) latestIso = entry.iso;
        }
        overlay.remove();
        await onSaved?.({ watched_at: latestIso });
        // The Movies page is retained in memory while its detail view is open.
        // Discard cached API pages after a date edit so a later reload cannot
        // restore the pre-edit watched date over the locally patched record.
        _clearDerivedUiCaches({ resetExplorer: false });
      } catch (err) {
        status.textContent = `Error: ${err.message}`;
      }
    });
  })();
}

// ── Full-show watched rows helper ──────────────────────────────────────────

export function fullShowWatchedRows(showTitle = "", fallbackRows = []) {
  const showKey = slug(showTitle);
  const show = state.showsRaw.find((item) => slug(item.title) === showKey);
  const rows = [];
  const seen = new Set();

  const addRow = (row) => {
    if (!row?.id || !isWatchedHistoryAction(row) || seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };

  for (const episode of show?.episodes || []) addRow(episode);
  for (const episode of fallbackRows || []) addRow(episode);
  for (const row of state.history || []) {
    if (row.media_type !== "episode") continue;
    const rowShowTitle = row.show_title || showTitleFrom(row.title);
    if (slug(rowShowTitle) === showKey) addRow(row);
  }

  return rows;
}

// ── Edit show date dialog ──────────────────────────────────────────────────

export function openEditShowDateDialog(showTitle, watchedRows = []) {
  const rows = fullShowWatchedRows(showTitle, watchedRows);
  if (!rows.length) {
    _setMessage("There are no watched episodes to update.", "error");
    return;
  }

  // One row per season rather than one date for the whole show: each season
  // defaults to its own latest watched date and can be changed independently.
  const seasonMap = new Map();
  for (const row of rows) {
    const seasonNum = row.season == null ? 0 : Number(row.season);
    if (!seasonMap.has(seasonNum)) seasonMap.set(seasonNum, []);
    seasonMap.get(seasonNum).push(row);
  }
  const seasons = [...seasonMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seasonNum, seasonRows]) => ({
      seasonNum,
      rows: seasonRows,
      initialIso: seasonRows.reduce((value, row) => String(row.watched_at || "") > value ? row.watched_at : value, seasonRows[0].watched_at || ""),
    }));

  document.querySelectorAll(".edit-dialog-overlay").forEach((el) => el.remove());

  const seasonRowLabel = (seasonNum) => (seasonNum === 0 ? "Specials" : `Season ${seasonNum}`);
  const toIso = (value) => {
    const date = new Date(value || Date.now());
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  };
  const renderSeasonRow = (season) => `
    <div class="watch-date-list-row" data-season-number="${season.seasonNum}">
      <div class="watch-date-row-main">
        <span class="watch-date-row-label">${escapeHtml(seasonRowLabel(season.seasonNum))}</span>
        <button type="button" class="watch-date-value-btn" data-watched-iso="${escapeAttribute(toIso(season.initialIso))}">
          ${escapeHtml(formatDate(toIso(season.initialIso)))}
        </button>
        <span class="watch-date-episode-air">${season.rows.length} episode${season.rows.length === 1 ? "" : "s"}</span>
      </div>
      <div class="watch-date-calendar-slot"></div>
    </div>
  `;

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay";
  overlay.addEventListener("click", (event) => { if (event.target === overlay) overlay.remove(); });
  overlay.innerHTML = `
    <div class="edit-dialog glass-panel edit-dialog--watch-date">
      <h3>Edit Show Watch Date</h3>
      <p class="muted-copy">Updates ${rows.length} watched episode date${rows.length === 1 ? "" : "s"} across ${seasons.length} season${seasons.length === 1 ? "" : "s"} for ${escapeHtml(showTitle || "this show")}. Click a season's date to change just that season.</p>
      <div class="watch-date-list">
        ${seasons.map(renderSeasonRow).join("")}
      </div>
      <div class="edit-dialog-actions">
        <button class="button-primary edit-dialog-save" type="button">Save</button>
        <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
      </div>
      <p class="edit-dialog-status"></p>
    </div>
  `;

  const listEl = overlay.querySelector(".watch-date-list");
  const closeAnyOpenCalendar = () => {
    listEl.querySelectorAll(".watch-date-calendar-slot").forEach((slot) => { slot.innerHTML = ""; });
  };
  const setRowValue = (rowEl, iso) => {
    const btn = rowEl.querySelector(".watch-date-value-btn");
    if (!btn) return;
    btn.dataset.watchedIso = iso;
    btn.textContent = formatDate(iso);
  };
  listEl.addEventListener("click", (event) => {
    const valueBtn = event.target.closest(".watch-date-value-btn");
    if (!valueBtn) return;
    const rowEl = valueBtn.closest(".watch-date-list-row");
    const slot = rowEl.querySelector(".watch-date-calendar-slot");
    const alreadyOpen = slot.childElementCount > 0;
    closeAnyOpenCalendar();
    if (alreadyOpen) return;
    const pickerState = calendarStateFromIso(valueBtn.dataset.watchedIso);
    mountCalendarPicker(slot, pickerState, {
      onConfirm: (selectedDate) => {
        setRowValue(rowEl, selectedDate.toISOString());
        slot.innerHTML = "";
      },
      onCancel: () => { slot.innerHTML = ""; },
    });
  });

  overlay.querySelector(".edit-dialog-cancel").addEventListener("click", () => overlay.remove());
  overlay.querySelector(".edit-dialog-save").addEventListener("click", async () => {
    const status = overlay.querySelector(".edit-dialog-status");
    const saveButton = overlay.querySelector(".edit-dialog-save");

    const watchedAtBySeason = new Map();
    listEl.querySelectorAll(".watch-date-list-row").forEach((rowEl) => {
      const seasonNum = Number(rowEl.dataset.seasonNumber);
      const iso = rowEl.querySelector(".watch-date-value-btn")?.dataset.watchedIso || new Date().toISOString();
      watchedAtBySeason.set(seasonNum, iso);
    });
    const updates = seasons.flatMap((season) => {
      const watched_at = watchedAtBySeason.get(season.seasonNum);
      return season.rows.map((row) => ({ id: row.id, media_key: row.media_key, watched_at }));
    });

    saveButton.disabled = true;
    status.textContent = `Saving 0/${updates.length}...`;
    try {
      await apiUpdateWatchDates(updates);
      status.textContent = `Saving ${updates.length}/${updates.length}...`;

      const updatedAtById = new Map(updates.map((update) => [String(update.id || update.media_key), update.watched_at]));
      for (const row of rows) row.watched_at = updatedAtById.get(String(row.id || row.media_key)) || row.watched_at;
      const showKey = slug(showTitle);
      const show = state.showsRaw.find((item) => slug(item.title) === showKey);
      if (show?.episodes) {
        const ids = new Set(rows.map((row) => String(row.id || "")).filter(Boolean));
        for (const episode of show.episodes) {
          if (ids.has(String(episode.id || ""))) {
            const updatedAt = updatedAtById.get(String(episode.id));
            if (updatedAt) episode.watched_at = updatedAt;
          }
        }
        show.latest_watched_at = show.episodes.reduce((value, episode) => episode.watched_at > value ? episode.watched_at : value, "");
        show.earliest_watched_at = show.episodes.reduce((value, episode) => !value || episode.watched_at < value ? episode.watched_at : value, "");
      }

      _clearDerivedUiCaches({ resetExplorer: false });
      await Promise.all([
        _loadHistory({ force: true }).catch(() => null),
        showTitle ? refreshShowAfterManualWatch(showTitle).catch(() => null) : Promise.resolve(),
      ]);
      _renderExplorer();
      if (state.activeShowModalKey) {
        _renderImmersiveShowModal(state.activeShowModalKey, state.activeShowModalSeason);
      } else if (state.activeShowTmdbId) {
        await _openShowImmersiveModalByTmdbId(state.activeShowTmdbId);
      } else if (state.activeShowTvdbId) {
        await _openShowImmersiveModalByTvdbId(state.activeShowTvdbId);
      }
      overlay.remove();
      _setMessage(`Updated ${updates.length} watched episode date${updates.length === 1 ? "" : "s"} across ${seasons.length} season${seasons.length === 1 ? "" : "s"}.`, "success");
    } catch (error) {
      saveButton.disabled = false;
      _setMessage(`Show watch date update failed: ${error.message}`, "error");
      status.textContent = `Error: ${error.message}`;
    }
  });

  document.body.appendChild(overlay);
}

// ── Edit season date dialog ────────────────────────────────────────────────

export function openEditSeasonDateDialog(showTitle, seasonNum, watchedEpisodes = []) {
  const rows = [...new Map((watchedEpisodes || [])
    .filter((row) => row?.id || row?.media_key)
    .map((row) => [String(row.id || row.media_key), row])).values()];
  if (!rows.length) {
    _setMessage("There are no watched episodes in this season to update.", "error");
    return;
  }

  // Duplicate watches (rewatch imports, sync echoes, etc.): for each episode,
  // every recorded watch after the earliest is removable. Entries with no id
  // (older cached rows with only a bare watched_at) can't be targeted by the
  // bulk-delete endpoint, so they're left out of the plan entirely. A play
  // history entry whose own row was later explicitly unwatched is excluded
  // entirely (not just protected from removal) - it's not a countable watch
  // to consolidate, and treating it as one can make it sort ahead of a real
  // watched entry and get "kept" while the actual watch is deleted as the
  // supposed duplicate.
  const dedupePlan = rows.map((row) => {
    const history = [...actualWatchHistory(row)]
      .filter((entry) => entry.syncAction !== "unwatched" && entry.syncAction !== "unplayed")
      .sort((a, b) => String(a.watched_at || "").localeCompare(String(b.watched_at || "")));
    const removableIds = history.slice(1).map((entry) => entry.id).filter(Boolean);
    return { row, removableIds };
  }).filter((plan) => plan.removableIds.length > 0);
  const removableIds = dedupePlan.flatMap((plan) => plan.removableIds);
  const totalRemovable = removableIds.length;

  const releaseDateFor = (row) => {
    const value = String(row?.release_date || row?.air_date || row?.airDate || "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
  };
  const releaseRows = rows.map((row) => ({ row, releaseDate: releaseDateFor(row) }));
  const missingReleaseDates = releaseRows.filter(({ releaseDate }) => !releaseDate).length;
  const latest = rows.reduce((value, row) => String(row.watched_at || "") > value ? String(row.watched_at || "") : value, "");
  document.querySelectorAll(".edit-dialog-overlay").forEach((el) => el.remove());

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay";
  overlay.addEventListener("click", (event) => { if (event.target === overlay) overlay.remove(); });
  overlay.innerHTML = `
    <div class="edit-dialog glass-panel edit-dialog--watch-date">
      <h3>Edit Season Watch Date</h3>
      <p class="muted-copy">Updates ${rows.length} existing watched episode record${rows.length === 1 ? "" : "s"} for Season ${seasonNum} of ${escapeHtml(showTitle || "this show")}. This never adds another watch.</p>
      ${totalRemovable ? `
      <div class="watch-date-section-label">Duplicate watches</div>
      <div class="season-dedupe-panel">
        <p class="muted-copy">${totalRemovable} extra watch${totalRemovable === 1 ? "" : "es"} across ${dedupePlan.length} episode${dedupePlan.length === 1 ? "" : "s"} in this season. Keep only the oldest date for each episode and remove the rest. This cannot be undone.</p>
        <button class="button-danger season-dedupe-btn" type="button">Remove ${totalRemovable} duplicate watch${totalRemovable === 1 ? "" : "es"}</button>
      </div>
      ` : ""}
      <div class="watch-date-section-label">Quick choices</div>
      <div class="watch-date-options season-watch-date-options">
        <button class="watch-date-pick season-date-choice" type="button" data-season-date-choice="release" aria-pressed="false"${missingReleaseDates ? " disabled" : ""}>
          <span class="watch-date-pick-title">Use episode release dates</span>
          <span class="watch-date-pick-sub">${missingReleaseDates ? `${missingReleaseDates} episode${missingReleaseDates === 1 ? "" : "s"} has no release date` : "Each episode uses its own release day"}</span>
        </button>
        <button class="watch-date-pick season-date-choice is-selected" type="button" data-season-date-choice="shared" aria-pressed="true">
          <span class="watch-date-pick-title">Use one date for all</span>
          <span class="watch-date-pick-sub">Use the date and time selected below</span>
        </button>
      </div>
      <div class="watch-date-calendar-slot"></div>
      <div class="edit-dialog-actions">
        <button class="button-primary edit-dialog-save" type="button">Save</button>
        <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
      </div>
      <p class="edit-dialog-status"></p>
    </div>
  `;

  const pickerState = calendarStateFromIso(latest);
  const calendarSlot = overlay.querySelector(".watch-date-calendar-slot");
  let releaseChoiceSelected = false;
  const setChoice = (choice) => {
    releaseChoiceSelected = choice === "release";
    overlay.querySelectorAll("[data-season-date-choice]").forEach((button) => {
      const selected = button.dataset.seasonDateChoice === choice;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
  };
  overlay.querySelectorAll("[data-season-date-choice]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!button.disabled) setChoice(button.dataset.seasonDateChoice);
    });
  });
  calendarSlot.addEventListener("click", (event) => {
    if (event.target.closest("[data-wd-day], [data-wd-nav], [data-wd-month-toggle]")) setChoice("shared");
  });
  calendarSlot.addEventListener("change", (event) => {
    if (event.target.closest("[data-wd-hour], [data-wd-minute], [data-wd-month-select], [data-wd-year-select]")) setChoice("shared");
  });
  mountCalendarPicker(calendarSlot, pickerState, { showConfirm: false });

  // Shared post-write refresh for both Save and the duplicate-watch cleanup below.
  const refreshAfterSeasonChange = async () => {
    _clearDerivedUiCaches({ resetExplorer: false });
    await Promise.all([
      _loadHistory({ force: true }).catch(() => null),
      showTitle ? refreshShowAfterManualWatch(showTitle).catch(() => null) : Promise.resolve(),
    ]);
    _renderExplorer();
    if (state.activeShowModalKey) {
      _renderImmersiveShowModal(state.activeShowModalKey, state.activeShowModalSeason);
    } else if (state.activeShowTmdbId) {
      await _openShowImmersiveModalByTmdbId(state.activeShowTmdbId);
    } else if (state.activeShowTvdbId) {
      await _openShowImmersiveModalByTvdbId(state.activeShowTvdbId);
    }
  };

  const dedupeBtn = overlay.querySelector(".season-dedupe-btn");
  dedupeBtn?.addEventListener("click", async () => {
    const status = overlay.querySelector(".edit-dialog-status");
    const confirmed = await _openConfirmDialog({
      title: "Remove duplicate watches",
      body: `Permanently remove ${totalRemovable} duplicate watch${totalRemovable === 1 ? "" : "es"} across ${dedupePlan.length} episode${dedupePlan.length === 1 ? "" : "s"} in Season ${seasonNum}, keeping only the oldest date for each. This cannot be undone.`,
      confirmLabel: "Remove duplicates",
      danger: true,
    });
    if (!confirmed) return;

    dedupeBtn.disabled = true;
    status.textContent = `Removing 0/${totalRemovable}...`;
    try {
      await apiDeleteWatchDates(removableIds);
      status.textContent = `Removed ${totalRemovable}/${totalRemovable}.`;
      await refreshAfterSeasonChange();
      overlay.remove();
      _setMessage(`Removed ${totalRemovable} duplicate watch${totalRemovable === 1 ? "" : "es"} from Season ${seasonNum}.`, "success");
    } catch (error) {
      dedupeBtn.disabled = false;
      _setMessage(`Removing duplicate watches failed: ${error.message}`, "error");
      status.textContent = `Error: ${error.message}`;
    }
  });

  overlay.querySelector(".edit-dialog-cancel").addEventListener("click", () => overlay.remove());
  overlay.querySelector(".edit-dialog-save").addEventListener("click", async () => {
    const status = overlay.querySelector(".edit-dialog-status");
    const saveButton = overlay.querySelector(".edit-dialog-save");

    if (releaseChoiceSelected && missingReleaseDates) {
      status.textContent = "Release dates are missing for one or more watched episodes.";
      return;
    }

    const updates = releaseChoiceSelected
      ? releaseRows.map(({ row, releaseDate }) => ({ id: row.id, media_key: row.media_key, watched_at: dateAtMiddayIso(releaseDate) }))
      : rows.map((row) => ({ id: row.id, media_key: row.media_key, watched_at: pickerState.selected.toISOString() }));
    saveButton.disabled = true;
    status.textContent = `Saving 0/${rows.length}...`;
    try {
      await apiUpdateWatchDates(updates);
      status.textContent = `Saving ${rows.length}/${rows.length}...`;

      const updatedAtById = new Map(updates.map((update) => [String(update.id || update.media_key), update.watched_at]));
      for (const row of rows) row.watched_at = updatedAtById.get(String(row.id || row.media_key)) || row.watched_at;
      const showKey = slug(showTitle);
      const show = state.showsRaw.find((item) => slug(item.title) === showKey);
      if (show?.episodes) {
        const ids = new Set(rows.map((row) => String(row.id || "")).filter(Boolean));
        for (const episode of show.episodes) {
          if (ids.has(String(episode.id || ""))) {
            const updatedAt = updatedAtById.get(String(episode.id));
            if (updatedAt) episode.watched_at = updatedAt;
          }
        }
        show.latest_watched_at = show.episodes.reduce((value, episode) => episode.watched_at > value ? episode.watched_at : value, "");
        show.earliest_watched_at = show.episodes.reduce((value, episode) => !value || episode.watched_at < value ? episode.watched_at : value, "");
      }

      await refreshAfterSeasonChange();
      overlay.remove();
      _setMessage(
        releaseChoiceSelected
          ? `Updated ${rows.length} Season ${seasonNum} watch date${rows.length === 1 ? "" : "s"} using each episode's release day.`
          : `Updated ${rows.length} existing episode date${rows.length === 1 ? "" : "s"} for Season ${seasonNum}.`,
        "success",
      );
    } catch (error) {
      saveButton.disabled = false;
      _setMessage(`Season watch date update failed: ${error.message}`, "error");
      status.textContent = `Error: ${error.message}`;
    }
  });

  document.body.appendChild(overlay);
}
