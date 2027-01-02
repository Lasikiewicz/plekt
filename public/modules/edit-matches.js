import { state } from "./state.js?v=2.8.0.0.12";
import { escapeHtml, escapeAttribute, slug, sanitizeTitle, isDemoMode, tvShowTvdbHref, formatDate, platformName, setQuietStatus } from "./utils.js?v=2.8.0.0.12";
import { tmdbPoster, proxiedArtworkUrl } from "./images.js?v=2.8.0.0.12";
import { mountShowSeasonSource } from "./show-season-source.js?v=2.8.0.0.12";
import { _setMessage, _clearDerivedUiCaches, _navigateTo, _loadHistory, authHeaders, apiUpdateWatch } from "./edit-dialog-context.js?v=2.8.0.0.12";
import { fullShowWatchedRows } from "./edit-watch-dates.js?v=2.8.0.0.12";
import { extractYouTubeId } from "./edit-artwork.js?v=2.8.0.0.12";

// Search providers often return a related series with a year suffix (for
// example, "The Grand Tour" and "The Grand Tour (2016)"). Use this only as a
// title guard when assigning a provider-specific alternate match; the
// provider IDs still decide whether the series is actually the same.
export function sameShowTitle(left, right) {
  const normalize = (value) => String(value || "")
    .replace(/\s*\(\d{4}\)\s*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const leftKey = normalize(left);
  const rightKey = normalize(right);
  return Boolean(leftKey && rightKey && leftKey === rightKey);
}

// Provider catalogues commonly append the premiere year to a series title,
// while another catalogue treats the continuation as a separate title. Search
// the base title first so a title such as "The Grand Tour (2016)" can still
// surface the separate "The Grand Tour" Trakt/TMDB record.
export function fixMatchSearchTitle(title, mediaType = "tv") {
  const value = String(title || "").trim();
  if (String(mediaType || "").toLowerCase() !== "tv") return value;
  return value.replace(/\s*\(\d{4}\)\s*$/, "").trim() || value;
}

export function isProviderSplitMatch(currentTvdbId, currentTitle, candidate = {}, options = {}) {
  return Boolean(
    currentTvdbId
      && !candidate.tvdb_id
      && candidate.tmdb_id
      && sameShowTitle(currentTitle, candidate.title)
      && Number.isInteger(Number(options.traktSourceSeason)),
  );
}

export function hasProviderSplitConflict(currentTvdbId, currentTitle, results = [], options = {}) {
  return Array.isArray(results) && results.some((candidate) => (
    isProviderSplitMatch(currentTvdbId, currentTitle, candidate, options)
  ));
}
async function apiRematchShow(id, showTitle, tvdbId, newShowTitle = "", traktMatch = null, posterUrl = "") {
  const payload = { id, show_title: showTitle, tvdb_id: tvdbId, new_show_title: newShowTitle };
  if (!traktMatch && posterUrl) payload.poster_url = posterUrl;
  if (traktMatch?.tmdbId) {
    payload.trakt_tmdb_id = traktMatch.tmdbId;
    payload.trakt_source_season = traktMatch.sourceSeason;
    payload.trakt_source_episode = traktMatch.sourceEpisode;
    payload.trakt_target_season = traktMatch.targetSeason;
    if (traktMatch.targetEpisode != null) payload.trakt_target_episode = traktMatch.targetEpisode;

    // Keep the generic aliases for older server bundles and API consumers;
    // the trakt_* fields remain the canonical names for this split mapping.
    payload.source_season = traktMatch.sourceSeason;
    payload.source_episode = traktMatch.sourceEpisode;
    payload.target_season = traktMatch.targetSeason;
    if (traktMatch.targetEpisode != null) payload.target_episode = traktMatch.targetEpisode;
  }
  const res = await fetch("/api/rematch-show", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// The rematch endpoint queues this work server-side so callers that do not
// have a browser open are still covered. The interactive Fix Match flow also
// waits for the same cached record when possible, which means returning to the
// homepage immediately after saving does not race the metadata refresh.
async function warmRematchedShowMetadata(tvdbId, title = "") {
  const params = new URLSearchParams({ mediaType: "tv", tvdbId: String(tvdbId || "") });
  if (title) params.set("title", title);
  const res = await fetch(`/api/tmdb-details?${params.toString()}`, {
    headers: authHeaders(),
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Metadata refresh failed with ${res.status}`);
  return body;
}

// ── Fix match dialog ───────────────────────────────────────────────────────

// Release year shown beside a match title, so same-named shows and films are easy to tell apart.
function matchYear(item = {}) {
  const year = String(item.year || item.release_date || item.first_air_date || "").trim().slice(0, 4);
  return /^\d{4}$/.test(year) ? year : "";
}

export function renderFixMatchContextHtml(ctx = {}) {
  if (!ctx || typeof ctx !== "object") return "";
  const title = String(ctx.title || ctx.showTitle || "").trim();
  const year = String(ctx.year || "").trim();
  const library = String(ctx.library || "").trim();
  const resolution = String(ctx.resolution || "").trim();
  const filePath = String(ctx.filePath || "").trim();
  const source = String(ctx.source || "").trim();
  const watchedAt = String(ctx.watchedAt || "").trim();
  const metaParts = [];
  if (year) metaParts.push(`Year: ${year}`);
  if (library) metaParts.push(`Library: ${library}${resolution ? ` (${resolution})` : ""}`);
  else if (resolution) metaParts.push(`Quality: ${resolution}`);
  if (watchedAt) {
    const formatted = formatDate(watchedAt);
    if (formatted) metaParts.push(`Watched: ${formatted}`);
  }
  if (source) metaParts.push(`Source: ${platformName(source)}`);
  if (!metaParts.length && !filePath) return "";
  const heading = title
    ? `${title}${year && !title.includes(`(${year})`) ? ` (${year})` : ""}`
    : "Source item details";
  return `
    <div class="fix-match-context-head">
      <strong>${escapeHtml(heading)}</strong>
    </div>
    ${metaParts.length ? `<div class="fix-match-context-meta">${metaParts.map((part) => `<span>${escapeHtml(part)}</span>`).join("")}</div>` : ""}
    ${filePath ? `<div class="fix-match-context-file"><span class="fix-match-context-file-label">File:</span> <code class="fix-match-context-path" title="${escapeAttribute(filePath)}">${escapeHtml(filePath)}</code></div>` : ""}
  `;
}

export function openFixMatchDialog(_container, id, currentTitle, mediaType, onSaved, options = {}) {
  document.querySelectorAll(".edit-dialog-overlay").forEach((el) => el.remove());
  const isTv = mediaType !== "movie";
  const headerTitle = options.headerTitle || "Fix Match";
  const currentTvdbId = String(options.currentTvdbId || "").trim();
  const initialSearchTitle = fixMatchSearchTitle(currentTitle, isTv ? "tv" : "movie");
  const hasTraktSplitContext = isTv && currentTvdbId && Number.isInteger(Number(options.traktSourceSeason));
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay";
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) {
      overlay.remove();
      if (typeof options.onCancel === "function") options.onCancel();
    }
  });
  overlay.innerHTML = `
    <div class="edit-dialog edit-dialog--wide fix-match-dialog glass-panel">
      <h3>${escapeHtml(headerTitle)}</h3>
      <p class="muted-copy fix-match-intro">${options.introText ? escapeHtml(options.introText) : `Search all available sources to link the correct ${isTv ? "TV show" : "movie"}${isTv ? " - this rematches every episode of the show" : ""}, or match to a YouTube video.`}</p>
      <div class="fix-match-context" hidden></div>
      ${isTv ? `<div class="fix-match-season-source"></div>` : ""}
      <div class="fix-match-search-row">
        <input type="search" class="field fix-match-input" placeholder="${escapeAttribute(initialSearchTitle || "Search title…")}" value="${escapeAttribute(initialSearchTitle)}" />
        <button class="button-primary fix-match-search-btn" type="button">Search all sources</button>
      </div>
      <div class="fix-match-search-progress" role="status" aria-live="polite" aria-busy="false" hidden>
        <div class="fix-match-search-progress-copy"><span class="fix-match-search-progress-spinner" aria-hidden="true"></span><span>Searching all sources…</span></div>
        <span class="fix-match-search-progress-track" aria-hidden="true"><span></span></span>
      </div>
      <p class="edit-dialog-status fix-match-search-status" role="status" aria-live="polite"></p>
      ${hasTraktSplitContext ? `<p class="muted-copy fix-match-split-hint" style="margin: 0.5rem 0 0;">This failed Trakt episode is Season ${escapeHtml(options.traktSourceSeason)} locally. Keep the TVDB/media-app match and skip Trakt for now if the provider uses a different series or season numbering. Only choose <strong>Unsplit for Trakt/TMDB</strong> after confirming that separate provider series is correct.</p>` : ""}
      <div class="fix-match-results"></div>
      ${options.noYouTube ? "" : `<hr class="fix-match-yt-rule" />
      <p class="muted-copy fix-match-yt-intro">YouTube content not on TMDB? Paste the video URL below.</p>
      <div class="fix-match-yt-row">
        <input type="url" class="field fix-match-yt-input" placeholder="https://www.youtube.com/watch?v=..." style="flex:1;" />
        <button class="button-ghost fix-match-yt-fetch-btn" type="button">Fetch</button>
      </div>
      <div class="fix-match-yt-preview" style="display:none;margin-top:0.75rem;"></div>`}
      <div class="edit-dialog-actions" style="margin-top: 0.5rem;">
        ${options.onSkip ? `<button class="button-ghost edit-dialog-skip" type="button">${escapeHtml(options.onSkipLabel || "Skip / Next")}</button>` : ""}
        <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
      </div>
    </div>
  `;
  if (isTv) mountShowSeasonSource(overlay.querySelector(".fix-match-season-source"), currentTitle);
  const contextEl = overlay.querySelector(".fix-match-context");
  if (contextEl && id && !isDemoMode()) {
    fetch(`/api/fix-match-context?id=${encodeURIComponent(id)}`, { headers: authHeaders(), cache: "no-store" })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((body) => {
        if (!overlay.isConnected || !body?.context) return;
        const html = renderFixMatchContextHtml(body.context);
        if (!html) return;
        contextEl.innerHTML = html;
        contextEl.hidden = false;
      })
      .catch(() => null);
  }
  const resultsEl = overlay.querySelector(".fix-match-results");
  const status = overlay.querySelector(".edit-dialog-status");
  const input = overlay.querySelector(".fix-match-input");
  const searchBtn = overlay.querySelector(".fix-match-search-btn");
  const searchProgress = overlay.querySelector(".fix-match-search-progress");
  const ytInput = overlay.querySelector(".fix-match-yt-input");
  const ytFetchBtn = overlay.querySelector(".fix-match-yt-fetch-btn");
  const ytPreview = overlay.querySelector(".fix-match-yt-preview");
  const tmdbType = mediaType === "movie" ? "movie" : "tv";
  // A caller with no single record to edit saves the film or video choice itself.
  const saveMatch = options.saveMatch || ((updates) => apiUpdateWatch(id, updates, options.mediaKey));

  const setSearchBusy = (busy) => {
    if (searchProgress) {
      searchProgress.hidden = !busy;
      searchProgress.setAttribute("aria-busy", busy ? "true" : "false");
    }
    if (searchBtn) searchBtn.disabled = Boolean(busy);
  };

  const setResultBusy = (button, label = "Saving match...") => {
    for (const result of resultsEl.querySelectorAll(".fix-match-result")) {
      result.disabled = true;
      result.classList.toggle("is-rematching", result === button);
    }
    let progress = button.querySelector(".fix-match-result-progress");
    if (!progress) {
      progress = document.createElement("span");
      progress.className = "fix-match-result-progress";
      (button.querySelector(".shared-media-card-body") || button).appendChild(progress);
    }
    progress.innerHTML = `
      <span class="fix-match-result-progress-spinner" aria-hidden="true"></span>
      <span class="fix-match-result-progress-label">${escapeHtml(label)}</span>
    `;
  };

  const doTvRematch = async (tvdbId, title, resultButton, traktMatch = null) => {
    const rows = fullShowWatchedRows(currentTitle);
    status.textContent = "";
    if (resultButton) setResultBusy(resultButton, "Updating show match...");
    const result = await apiRematchShow(
      id,
      currentTitle,
      tvdbId,
      title,
      traktMatch,
      resultButton?.dataset.matchPosterUrl || "",
    );
    if (traktMatch) {
      overlay.remove();
      _setMessage(
        `Trakt match updated for ${Number(result.updated_rows || 0) || 1} episode${Number(result.updated_rows || 0) === 1 ? "" : "s"}. The TVDB show match was kept unchanged.`,
        "success",
      );
      await Promise.resolve(onSaved?.({
        tmdb_id: "",
        tvdb_id: tvdbId,
        title: currentTitle,
        show_title: currentTitle,
        trakt_tmdb_id: traktMatch.tmdbId,
        trakt_source_season: traktMatch.sourceSeason,
        trakt_target_season: traktMatch.targetSeason,
        updated_rows: result.updated_rows,
        refreshed: true,
      })).catch((error) => {
        console.error("Failed refreshing show after Trakt match", error);
        _setMessage("Trakt match saved, but the sync activity could not be refreshed automatically.", "warning");
      });
      return;
    }
    // The identity change is durable here; callers can show it as saved while the metadata still loads.
    try { options.onRematched?.(); } catch (error) { console.warn("onRematched failed", error); }
    let metadataReady = false;
    if (resultButton) setResultBusy(resultButton, "Loading show metadata...");
    try {
      await warmRematchedShowMetadata(tvdbId, title || currentTitle);
      metadataReady = true;
    } catch (error) {
      // The identity update is already durable. Keep the successful Fix Match
      // result even when TMDB/TVDB is temporarily unavailable; the server-side
      // queue and the next show visit can retry the enrichment.
      console.warn("Failed to warm metadata after Fix Match", error);
    }
    const renamed = Boolean(result.renamed);
    const nextTitle = String(result.show_title || title || currentTitle);
    for (const row of rows) {
      row.tvdb_id = tvdbId;
      row.tmdb_id = "";
      row.poster_url = "";
      row.logo_url = "";
      row.backdrop_url = "";
      if (!renamed) continue;
      // Swap the show name but keep the SxxEyy coordinates and episode name.
      row.title = String(row.title || "").replace(/^.*?(?=\s+-\s+S\d{1,3}E\d{1,3}\b)/i, () => nextTitle);
      row.show_title = nextTitle;
    }
    const showKey = slug(currentTitle);
    const show = state.showsRaw.find((item) => slug(item.title) === showKey);
    if (show) {
      show.tvdb_id = tvdbId;
      show.tmdb_id = "";
      show.poster_url = "";
      show.logo_url = "";
      show.backdrop_url = "";
      if (renamed) show.title = nextTitle;
    }
    state.tmdbDetailsCache.clear();
    state.tmdbSeasonCache.clear();
    _clearDerivedUiCaches({ resetExplorer: true });
    // Refresh the compact dashboard snapshot with the corrected identity and
    // any newly cached show poster. `force` bypasses the 30-second dashboard
    // response cache, while `silent` avoids repainting the page underneath the
    // still-open Fix Match dialog.
    await _loadHistory({ force: true, silent: true }).catch((error) => {
      console.warn("Failed to refresh dashboard history after Fix Match", error);
    });
    overlay.remove();
    const updatedRows = Number(result.updated_rows || rows.length || 1);
    _setMessage(
      `Match updated for ${updatedRows} episode${updatedRows === 1 ? "" : "s"}. ${metadataReady ? "Show metadata is ready." : "Metadata refresh will continue in the background."}`,
      metadataReady ? "success" : "warning",
    );

    const savedMatch = {
      tmdb_id: "",
      tvdb_id: tvdbId,
      title,
      show_title: nextTitle,
      updated_rows: result.updated_rows,
      refreshed: true,
    };
    const notifySaved = () => Promise.resolve(onSaved?.(savedMatch)).catch((error) => {
      console.error("Failed refreshing show after Fix Match", error);
      _setMessage("Match saved. Reload the show to see refreshed metadata.", "warning");
    });

    // A rematch changes the provider identity, not just the display title. If
    // the dialog was opened from a show detail route, keep the new TVDB id in
    // the URL so the old TMDB id cannot rehydrate the previous same-title show
    // on the next render. Complete the callback first because navigation
    // unloads the current detail view.
    const onShowDetailRoute = /^\/tvshow\//i.test(window.location.pathname);
    if (onShowDetailRoute && tvdbId) {
      await notifySaved();
      const hash = window.location.hash || "";
      _navigateTo(`${tvShowTvdbHref(tvdbId, nextTitle)}${hash}`);
      return;
    }

    await notifySaved();
  };

  const matchArtworkUrl = (item) => {
    // Prefer catalogue artwork when results from several sources were merged.
    // A local row can carry stale or missing artwork even when TMDB/TVDB has
    // the correct poster for the selected show.
    if (item.poster_path) return tmdbPoster(item.poster_path, item.tmdb_id, tmdbType);
    if (item.image_url) return proxiedArtworkUrl(item.image_url, "poster");
    if (item.poster_url) return proxiedArtworkUrl(item.poster_url, "poster");
    return "";
  };
  const matchPosterUrl = (item) => matchArtworkUrl(item) || "/favicon.svg";

  const renderMatchResults = (results) => {
    const providerConflict = hasProviderSplitConflict(currentTvdbId, currentTitle, results, options);
    const providerWarning = providerConflict
      ? `<div class="fix-match-provider-warning" role="alert"><strong>Possible provider split detected.</strong><span>TVDB and TMDB/Trakt appear to use different series identities for this show. Your media apps use Season ${escapeHtml(options.traktSourceSeason)} of the TVDB show, so splitting it could create misleading show history. Skip Trakt for now unless you have confirmed the separate provider series is correct.</span>${options.onSkip ? `<button class="button-ghost edit-dialog-skip-warning" type="button">${escapeHtml(options.onSkipLabel || "Skip Trakt for now")}</button>` : ""}</div>`
      : "";
    resultsEl.innerHTML = results.map((item) => {
      const isCurrentMatch = Boolean(currentTvdbId && String(item.tvdb_id || "").trim() === currentTvdbId);
      const isProviderSplit = isTv && isProviderSplitMatch(currentTvdbId, currentTitle, item, options);
      const providerIds = [
        item.tvdb_id ? `TVDB ${item.tvdb_id}` : "",
        item.tmdb_id ? `TMDB ${item.tmdb_id}` : "",
        item.imdb_id ? `IMDb ${item.imdb_id}` : "",
      ].filter(Boolean);
      const sourceLabels = Array.isArray(item.source_labels) ? item.source_labels.filter(Boolean) : [];
      const identityParts = [...sourceLabels, ...providerIds];
      if (isCurrentMatch) identityParts.push("Current match");
      if (isProviderSplit) identityParts.push("Trakt/TMDB-only");
      const identityText = identityParts.join(" · ") || "Provider ID unavailable";
      const description = isProviderSplit
        ? "Unsplit for Trakt/TMDB - keep the TVDB show and local season numbering."
        : (item.overview || item.summary || "No summary available.");
      // Shows Plekt already holds: poster, title and summary on top, Plekt's own history underneath. The
      // provider id line is left out there; the history lines say what each candidate is.
      const plektLines = options.candidateDetails?.[String(item.tvdb_id || "")] || [];
      // A show Plekt holds can be marked Never watched right on its card (two same-named shows, only one watched).
      const canNeverWatch = Boolean(plektLines.length && typeof options.onNeverWatched === "function" && options.neverWatchedRows?.[String(item.tvdb_id || "")]);
      const card = `
        <button class="fix-match-result shared-media-card shared-media-card--discover is-compact fix-match-result--discover${plektLines.length ? " fix-match-result--plekt" : ""}${isCurrentMatch ? " is-current-match" : ""}" type="button"
          data-match-source="${escapeAttribute(item.source || "")}"
          data-tmdb-id="${escapeAttribute(item.tmdb_id || "")}"
          data-tvdb-id="${escapeAttribute(item.tvdb_id || "")}"
          data-match-poster-url="${escapeAttribute(matchArtworkUrl(item))}"
          data-title="${escapeAttribute(item.title || "")}">
          <span class="shared-media-card-poster-wrap">
            <span class="shared-media-card-poster"><img class="shared-media-card-poster-image" src="${escapeAttribute(matchPosterUrl(item))}" alt="" data-err="fav" /></span>
          </span>
          <span class="shared-media-card-body">
            <span class="shared-media-card-title">${escapeHtml(item.title || "Unknown title")}${matchYear(item) ? ` <span class="fix-match-result-year">(${escapeHtml(matchYear(item))})</span>` : ""}</span>
            ${plektLines.length ? "" : `<span class="shared-media-card-meta" title="${escapeAttribute(identityText)}">${escapeHtml(identityText)}</span>`}
            <span class="shared-media-card-description"><span class="shared-media-card-description-text">${escapeHtml(description)}</span></span>
          </span>
          ${plektLines.length ? `<span class="fix-match-plekt-details">${plektLines.map((line) => `<span>${escapeHtml(line)}</span>`).join("")}</span>` : ""}
        </button>
      `;
      return canNeverWatch
        ? `<div class="fix-match-result-wrap">${card}<button type="button" class="button-ghost button-small fix-match-never" data-tvdb-id="${escapeAttribute(item.tvdb_id || "")}" data-title="${escapeAttribute(item.title || "")}" data-year="${escapeAttribute(matchYear(item))}">Never watched this one</button></div>`
        : card;
    }).join("");
    if (providerWarning) resultsEl.insertAdjacentHTML("afterbegin", providerWarning);
    const skipWarning = resultsEl.querySelector(".edit-dialog-skip-warning");
    if (skipWarning && typeof options.onSkip === "function") {
      skipWarning.addEventListener("click", () => {
        overlay.remove();
        options.onSkip();
      });
    }
  };

  const resolveTvdbIdFromTmdb = async (tmdbId, title = "") => {
    if (!tmdbId) throw new Error("This result has no TVDB series identity to rematch.");
    const params = new URLSearchParams({ mediaType: "tv", tmdbId });
    if (title) params.set("title", title);
    const res = await fetch(`/api/tmdb-details?${params.toString()}`, { headers: authHeaders() });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Could not resolve the TVDB match (HTTP ${res.status})`);
    const tvdbId = String(body.tvdb_id || body.external_ids?.tvdb_id || "").trim();
    if (!tvdbId) throw new Error("TMDB did not provide a TVDB series ID for this result. Choose the matching TVDB result instead, or search again.");
    return tvdbId;
  };

  const bindMatchResults = () => {
    resultsEl.querySelectorAll(".fix-match-never").forEach((btn) => {
      btn.addEventListener("click", async () => {
        status.textContent = "";
        btn.disabled = true;
        try {
          const done = await options.onNeverWatched({ tvdb: btn.dataset.tvdbId, title: btn.dataset.title, year: btn.dataset.year });
          if (done) overlay.remove();
        } catch (err) {
          status.textContent = `Error: ${err.message}`;
        } finally {
          btn.disabled = false;
        }
      });
    });
    resultsEl.querySelectorAll(".fix-match-result").forEach((btn) => {
      btn.addEventListener("click", async () => {
        status.textContent = "";
        const isAlternateTraktMatch = isProviderSplitMatch(currentTvdbId, currentTitle, {
          tvdb_id: btn.dataset.tvdbId,
          tmdb_id: btn.dataset.tmdbId,
          title: btn.dataset.title,
        }, options);
        setResultBusy(btn, isTv && !btn.dataset.tvdbId && !isAlternateTraktMatch
          ? "Resolving show match..."
          : (isAlternateTraktMatch ? "Unsplitting for Trakt/TMDB..." : (isTv ? "Preparing rematch..." : "Saving match...")));
        // A caller that wants the list back at once (the Initial sync page) lets the dialog close now; the match,
        // the metadata and the history refresh then finish in the background and report through a message.
        const background = Boolean(options.background);
        if (background) {
          overlay.remove();
          try { options.onStart?.(); } catch (error) { console.warn("onStart failed", error); }
        }
        try {
          if (isTv) {
            const traktMatch = isAlternateTraktMatch
              ? {
                tmdbId: btn.dataset.tmdbId,
                sourceSeason: Number(options.traktSourceSeason),
                sourceEpisode: options.traktSourceEpisode == null ? null : Number(options.traktSourceEpisode),
                targetSeason: Number(options.traktTargetSeason || 1),
              }
              : null;
            const tvdbId = btn.dataset.tvdbId || (traktMatch ? currentTvdbId : await resolveTvdbIdFromTmdb(btn.dataset.tmdbId, btn.dataset.title));
            await doTvRematch(tvdbId, traktMatch ? currentTitle : btn.dataset.title, btn, traktMatch);
            return;
          }

          if (!btn.dataset.tmdbId) throw new Error("This result has no TMDB movie identity.");
          await saveMatch({ tmdb_id: btn.dataset.tmdbId });
          try { options.onRematched?.(); } catch (error) { console.warn("onRematched failed", error); }
          state.tmdbDetailsCache.clear();
          state.tmdbSeasonCache.clear();
          _clearDerivedUiCaches({ resetExplorer: true });
          setResultBusy(btn, "Refreshing artwork and metadata...");
          await onSaved?.({ tmdb_id: btn.dataset.tmdbId, title: btn.dataset.title, refreshed: true });
          overlay.remove();
        } catch (err) {
          if (background) {
            try { options.onFail?.(err); } catch (error) { console.warn("onFail failed", error); }
            _setMessage(`Match was not saved: ${err.message}`, "error");
            return;
          }
          status.textContent = `Error: ${err.message}`;
          btn.classList.remove("is-rematching");
          btn.querySelector(".fix-match-result-progress")?.remove();
          for (const result of resultsEl.querySelectorAll(".fix-match-result")) result.disabled = false;
        }
      });
    });
  };

  let searchRequestId = 0;
  const doSearch = async () => {
    const query = input.value.trim();
    if (!query) {
      setSearchBusy(false);
      status.textContent = "Enter a title to search.";
      return;
    }
    const requestId = ++searchRequestId;
    setSearchBusy(true);
    status.textContent = "";
    resultsEl.innerHTML = "";
    try {
      const res = await fetch(`/api/fix-match-search?mediaType=${encodeURIComponent(tmdbType)}&query=${encodeURIComponent(query)}`, { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (requestId !== searchRequestId) return;

      let results = Array.isArray(data.results) ? data.results : [];
      // The Initial sync page passes the TVDB ids of the shows Plekt already holds under this name: those
      // come first, labelled, with every other match tucked behind a button.
      const pinnedIds = new Set((Array.isArray(options.candidateTvdbIds) ? options.candidateTvdbIds : []).map(String).filter(Boolean));
      const pinned = pinnedIds.size ? results.filter((item) => pinnedIds.has(String(item.tvdb_id || ""))) : [];
      if (pinned.length) {
        for (const item of pinned) item.source_labels = ["In Plekt", ...(Array.isArray(item.source_labels) ? item.source_labels : [])];
        results = [...pinned, ...results.filter((item) => !pinned.includes(item))];
      }
      renderMatchResults(results);
      bindMatchResults();
      if (pinned.length && results.length > pinned.length) {
        const others = [...resultsEl.querySelectorAll(".fix-match-result")].slice(pinned.length);
        others.forEach((btn) => { btn.hidden = true; });
        const more = document.createElement("button");
        more.type = "button";
        more.className = "button-ghost button-small fix-match-show-others";
        more.textContent = `Show other matches (${others.length})`;
        more.addEventListener("click", () => { others.forEach((btn) => { btn.hidden = false; }); more.remove(); });
        resultsEl.appendChild(more);
      }
      const unavailable = Object.entries(data.sources || {})
        .filter(([, source]) => source && source.ok === false)
        .map(([source]) => source === "local" ? "Local library" : source.toUpperCase());
      if (!results.length) {
        status.textContent = unavailable.length
          ? `No results found. Unavailable sources: ${unavailable.join(", ")}.`
          : "No results found across the available sources.";
      } else {
        status.textContent = unavailable.length
          ? `Some sources were unavailable: ${unavailable.join(", ")}.`
          : "";
      }
    } catch (err) {
      if (requestId === searchRequestId) status.textContent = `Search failed: ${err.message}`;
    } finally {
      if (requestId === searchRequestId) setSearchBusy(false);
    }
  };

  const doYtFetch = async () => {
    if (isDemoMode()) {
      status.textContent = "YouTube metadata is unavailable in the offline demo.";
      return;
    }
    const url = ytInput.value.trim();
    const videoId = extractYouTubeId(url);
    if (!videoId) { status.textContent = "Could not find a YouTube video ID in that URL."; return; }
    setQuietStatus(status, "Fetching YouTube metadata…");
    ytPreview.style.display = "none";
    try {
      const res = await fetch(`/api/youtube-meta?url=${encodeURIComponent(url)}`, { headers: authHeaders() });
      const meta = await res.json();
      if (meta.error) { status.textContent = `YouTube: ${meta.error}`; return; }
      status.textContent = "";

      const thumbHtml = meta.thumbnails?.length
        ? `<img src="${escapeAttribute(meta.thumbnails[0])}" alt="thumbnail" style="width:120px;height:68px;object-fit:cover;border-radius:var(--poster-radius);flex-shrink:0;" data-err="hide" />`
        : "";
      const descHtml = meta.description
        ? `<p style="font-size:0.8rem;color:var(--muted);margin:0.4rem 0 0;max-height:4.5rem;overflow:hidden;">${escapeHtml(meta.description)}</p>`
        : "";
      const dateHtml = meta.publishedAt ? `<small style="color:var(--muted);">${escapeHtml(meta.publishedAt.slice(0, 10))}</small>` : "";

      ytPreview.style.display = "block";
      ytPreview.innerHTML = `
        <div style="display:flex;gap:0.75rem;align-items:flex-start;background:var(--surface-raised,rgba(255,255,255,0.04));border-radius:8px;padding:0.6rem;">
          ${thumbHtml}
          <div style="flex:1;min-width:0;">
            <b style="display:block;">${escapeHtml(meta.title || "Unknown title")}</b>
            <small style="color:var(--muted);">${escapeHtml(meta.channelName || "")}${dateHtml ? " &middot; " + dateHtml : ""}</small>
            ${descHtml}
          </div>
        </div>
        <button class="button-primary fix-match-yt-confirm-btn" type="button" style="margin-top:0.6rem;width:100%;">Match as YouTube video</button>
      `;

      ytPreview.querySelector(".fix-match-yt-confirm-btn").addEventListener("click", async () => {
        setQuietStatus(status, "Saving…");
        try {
          const updates = { youtube_url: url, poster_url: meta.thumbnails?.[0] || "" };
          if (meta.title && meta.title !== currentTitle) updates.title = meta.title;
          await saveMatch(updates);
          state.tmdbDetailsCache.clear();
          overlay.remove();
          onSaved?.({ youtube_url: url, poster_url: updates.poster_url, title: updates.title || currentTitle });
        } catch (err) {
          status.textContent = `Error: ${err.message}`;
        }
      });
    } catch (err) {
      status.textContent = `Fetch failed: ${err.message}`;
    }
  };

  searchBtn.addEventListener("click", doSearch);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
  ytFetchBtn?.addEventListener("click", doYtFetch);
  ytInput?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doYtFetch(); } });
  const skipBtn = overlay.querySelector(".edit-dialog-skip");
  if (skipBtn && typeof options.onSkip === "function") {
    skipBtn.addEventListener("click", () => {
      overlay.remove();
      options.onSkip();
    });
  }

  overlay.querySelector(".edit-dialog-cancel").addEventListener("click", () => {
    overlay.remove();
    if (typeof options.onCancel === "function") options.onCancel();
  });

  document.body.appendChild(overlay);
  doSearch();
}

// ── Merge show dialog ──────────────────────────────────────────────────────

export function openMergeShowDialog(targetTitle) {
  document.querySelectorAll(".edit-dialog-overlay").forEach((el) => el.remove());

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay";
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.innerHTML = `
    <div class="edit-dialog edit-dialog--wide glass-panel">
      <h3>Merge Into "${escapeHtml(targetTitle)}"</h3>
      <p class="muted-copy" style="margin-bottom: 0.75rem;">Select a duplicate show to merge into this one. Its episodes will be moved here and the duplicate removed.</p>
      <div class="merge-show-history" style="margin-bottom: 1rem;"></div>
      <div style="display: flex; gap: 0.5rem;">
        <input type="search" class="field merge-show-input" placeholder="Search shows…" value="${escapeAttribute(targetTitle)}" style="flex: 1;" />
        <button class="button-primary merge-show-search-btn" type="button">Search</button>
      </div>
      <div class="fix-match-results merge-show-results"></div>
      <p class="edit-dialog-status"></p>
      <div class="edit-dialog-actions" style="margin-top: 0.5rem;">
        <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
      </div>
    </div>
  `;

  const resultsEl = overlay.querySelector(".merge-show-results");
  const status = overlay.querySelector(".edit-dialog-status");
  const input = overlay.querySelector(".merge-show-input");
  const historyEl = overlay.querySelector(".merge-show-history");

  const loadMergeHistory = async () => {
    try {
      const response = await fetch(`/api/merge-shows?target_title=${encodeURIComponent(targetTitle)}`, { headers: authHeaders() });
      const body = await response.json().catch(() => ({}));
      const merges = (body.merges || []).filter((merge) => merge.active);
      if (!merges.length) {
        historyEl.innerHTML = `<p class="muted-copy">No recorded merges into this show.</p>`;
        return;
      }
      historyEl.innerHTML = `
        <p class="muted-copy" style="margin-bottom: 0.5rem;"><strong>Merged shows</strong></p>
        <div class="fix-match-results">
          ${merges.map((merge) => `
            <div class="fix-match-result" style="display:flex; justify-content:space-between; gap:0.75rem; align-items:center;">
              <span>${escapeHtml(merge.sourceTitle)}</span>
              <button class="button-ghost merge-show-undo" type="button" data-merge-id="${escapeAttribute(merge.id)}" data-source-title="${escapeAttribute(merge.sourceTitle)}">Undo merge</button>
            </div>
          `).join("")}
        </div>`;
      historyEl.querySelectorAll(".merge-show-undo").forEach((button) => {
        button.addEventListener("click", async () => {
          const sourceTitle = button.dataset.sourceTitle;
          if (!confirm(`Restore "${sourceTitle}" as a separate show?`)) return;
          button.disabled = true;
          setQuietStatus(status, "Undoing merge…");
          try {
            const resultResponse = await fetch("/api/merge-shows", {
              method: "POST",
              headers: { ...authHeaders(), "Content-Type": "application/json" },
              body: JSON.stringify({ action: "unmerge", id: button.dataset.mergeId }),
            });
            const result = await resultResponse.json().catch(() => ({}));
            if (!resultResponse.ok) throw new Error(result.error || "Could not undo merge");
            setQuietStatus(status, `Restored "${sourceTitle}" as a separate show.`, "success");
            await loadMergeHistory();
          } catch (err) {
            button.disabled = false;
            status.textContent = `Error: ${err.message}`;
          }
        });
      });
    } catch (err) {
      historyEl.innerHTML = `<p class="muted-copy">Could not load merge history: ${escapeHtml(err.message)}</p>`;
    }
  };

  const doSearch = async () => {
    const query = input.value.trim();
    if (!query) return;
    setQuietStatus(status, "Searching…");
    resultsEl.innerHTML = "";
    try {
      const res = await fetch(`/api/shows?search=${encodeURIComponent(query)}&limit=20`, { headers: authHeaders() });
      const body = await res.json().catch(() => ({}));
      const shows = (body.shows || []).filter((s) => (sanitizeTitle(s.title) || "").toLowerCase() !== targetTitle.toLowerCase());
      status.textContent = shows.length ? "" : "No other shows found.";
      resultsEl.innerHTML = shows.map((s) => {
        const title = sanitizeTitle(s.title) || "Unknown Show";
        const count = s.episode_count || s.episodes?.length || 0;
        const posterUrl = s.poster_url || "";
        return `
          <button class="fix-match-result" type="button" data-source-title="${escapeAttribute(title)}">
            ${posterUrl ? `<img src="${escapeAttribute(posterUrl)}" alt="" data-err="hide" />` : ""}
            <span>${escapeHtml(title)}${count ? ` <small>(${count} eps)</small>` : ""}</span>
          </button>
        `;
      }).join("");

      resultsEl.querySelectorAll(".fix-match-result").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const sourceTitle = btn.dataset.sourceTitle;
          if (!confirm(`Merge "${sourceTitle}" into "${targetTitle}"? You can undo this later from the Merge menu.`)) return;
          setQuietStatus(status, "Merging…");
          try {
            const r = await fetch("/api/merge-shows", {
              method: "POST",
              headers: { ...authHeaders(), "Content-Type": "application/json" },
              body: JSON.stringify({ source_title: sourceTitle, target_title: targetTitle }),
            });
            const result = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(result.error || "Merge failed");
            overlay.remove();
            state.showsRaw = state.showsRaw.filter((s) => (sanitizeTitle(s.title) || "") !== sourceTitle);
            _setMessage(`Merged "${sourceTitle}" into "${targetTitle}"`, "success");
            _navigateTo("/tvshows");
          } catch (err) {
            status.textContent = `Error: ${err.message}`;
          }
        });
      });
    } catch (err) {
      status.textContent = `Search failed: ${err.message}`;
    }
  };

  overlay.querySelector(".merge-show-search-btn").addEventListener("click", doSearch);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
  overlay.querySelector(".edit-dialog-cancel").addEventListener("click", () => overlay.remove());

  document.body.appendChild(overlay);
  loadMergeHistory();
  doSearch();
}
