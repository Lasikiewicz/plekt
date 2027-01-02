import { state } from "./state.js?v=2.8.0.0.13";
import { escapeHtml, escapeAttribute, slug, showTitleFrom, isDemoMode, setQuietStatus } from "./utils.js?v=2.8.0.0.13";
import { tmdbPoster, tmdbImage, proxiedArtworkUrl } from "./images.js?v=2.8.0.0.13";
import { createSeasonPostersPanel } from "./season-posters-panel.js?v=2.8.0.0.13";
import { _loadPersonalMedia, authHeaders, apiUpdateWatch } from "./edit-dialog-context.js?v=2.8.0.0.13";

function normalizedArtworkIdentityValue(value) {
  return String(value ?? "").trim().toLowerCase();
}

function artworkIdentityValues(record = {}) {
  const values = [];
  for (const field of ["tmdb", "tvdb", "imdb"]) {
    const scoped = normalizedArtworkIdentityValue(record[`show_${field}_id`]);
    // Flat ids on an episode identify the episode, not the parent show. Only
    // use them for show records and the explicit show identity payload.
    const flat = record.media_type === "episode"
      ? ""
      : normalizedArtworkIdentityValue(record[`${field}_id`]);
    const value = scoped || flat;
    if (value) values.push(`${field}:${value}`);
  }
  return values;
}

function artworkTitleKey(record = {}) {
  const rawTitle = typeof record === "string"
    ? record
    : record.show_title || record.title || "";
  if (!String(rawTitle || "").trim()) return "";
  return slug(showTitleFrom(rawTitle));
}

function matchesShowArtworkRecord(record, showIdentity = {}) {
  const identityValues = artworkIdentityValues(showIdentity);
  const recordValues = artworkIdentityValues(record);
  if (identityValues.some((value) => recordValues.includes(value))) return true;
  // A provider-identified record must not absorb a same-title reboot. A
  // title fallback is only safe for records that carry no show identity.
  if (recordValues.length) return false;
  const titleKey = artworkTitleKey(showIdentity);
  return Boolean(titleKey && titleKey === artworkTitleKey(record));
}

function applyShowArtworkToRecord(record, posterUrl) {
  if (!record) return;
  record.poster_url = posterUrl;
  record.show_poster_url = posterUrl;
  record.canonical_poster_url = posterUrl;
  // Episode rows retain their own poster_url, but can use the new show poster
  // whenever they have no episode-specific artwork.
  for (const episode of record.episodes || []) {
    if (!episode) continue;
    episode.show_poster_url = posterUrl;
    episode.canonical_poster_url = posterUrl;
  }
  if (record.representative_episode) {
    record.representative_episode.show_poster_url = posterUrl;
    record.representative_episode.canonical_poster_url = posterUrl;
  }
}

function sameArtworkUrl(left, right) {
  const normalize = (value) => String(value || "").trim().replace(/[?&]v=\d+(?=&|$)/i, "").replace(/[?&]$/, "");
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
}

// Keep the already-loaded library snapshots in step with an image edit. The
// next server load is still important for other tabs, but it should not be the
// first point at which the current Movies/TV Shows/History cards see the new
// artwork.
export function applyArtworkToLocalWatchRecords({
  id = "",
  mediaType = "movie",
  posterUrl = "",
  updatedIds = [],
  showIdentity = {},
  previousPosterUrl = "",
} = {}) {
  const url = String(posterUrl || "").trim();
  if (!url) return { movies: 0, shows: 0, history: 0 };

  const isMovie = String(mediaType || "").toLowerCase() === "movie";
  const updatedIdSet = new Set(
    [id, ...(Array.isArray(updatedIds) ? updatedIds : [updatedIds])]
      .map(normalizedArtworkIdentityValue)
      .filter(Boolean),
  );
  const result = { movies: 0, shows: 0, history: 0 };

  if (isMovie) {
    const matchesMovie = (row) => {
      if (!row) return false;
      if (updatedIdSet.has(normalizedArtworkIdentityValue(row.id))) return true;
      if (updatedIdSet.has(normalizedArtworkIdentityValue(row.media_key))) return true;
      return (row.playHistory || []).some((watch) => updatedIdSet.has(normalizedArtworkIdentityValue(watch?.id)));
    };
    for (const movie of state.moviesRaw || []) {
      if (!matchesMovie(movie)) continue;
      movie.poster_url = url;
      result.movies += 1;
    }
    for (const rows of [state.history || [], state.historyViewRaw || []]) {
      for (const row of rows) {
        if (row?.media_type !== "movie" || !matchesMovie(row)) continue;
        row.poster_url = url;
        result.history += 1;
      }
    }
    return result;
  }

  for (const show of state.showsRaw || []) {
    if (!matchesShowArtworkRecord(show, showIdentity)) continue;
    applyShowArtworkToRecord(show, url);
    result.shows += 1;
  }

  const activeContextShow = state.activeShowRenderContext?.show;
  if (activeContextShow && matchesShowArtworkRecord(activeContextShow, showIdentity)) {
    applyShowArtworkToRecord(activeContextShow, url);
  }

  for (const rows of [state.history || [], state.historyViewRaw || []]) {
    for (const row of rows) {
      if (row?.media_type !== "episode" || !matchesShowArtworkRecord(row, showIdentity)) continue;
      row.show_poster_url = url;
      row.canonical_poster_url = url;
      // Preview rows can contain the old shared poster in poster_url. Update
      // that value only when it was the shared artwork; an episode-specific
      // still must remain independent.
      if (!row.poster_url || sameArtworkUrl(row.poster_url, previousPosterUrl)) row.poster_url = url;
      result.history += 1;
    }
  }

  return result;
}

// ── Edit image dialog ──────────────────────────────────────────────────────

export function extractYouTubeId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be") return u.pathname.slice(1).split("?")[0];
    if (host === "youtube.com" || host === "m.youtube.com") return u.searchParams.get("v") || null;
  } catch { /* invalid URL */ }
  return null;
}

export function openEditImageDialog(_container, id, currentPosterUrl, tmdbData, onSaved, options = {}) {
  document.querySelectorAll(".edit-dialog-overlay").forEach((el) => el.remove());

  let activeTab = "poster";
  const mediaTitle = tmdbData?.title || tmdbData?.name || options.title || "";
  // Identifiers used to resolve artwork. Overridable via the manual match search
  // box so images still load when the automatic match failed.
  const match = {
    tmdbId: tmdbData?.id ? String(tmdbData.id) : "",
    tvdbId: String(tmdbData?.tvdb_id || tmdbData?.external_ids?.tvdb_id || "").trim(),
    title: mediaTitle,
  };
  const imageSections = {
    poster: { label: "Poster", searchLabel: "posters", saveLabel: "Save poster", field: "poster_url" },
    seasons: { label: "Season Posters", searchLabel: "season posters", saveLabel: "Save season poster", field: "poster_url" },
    logo: { label: "Logo", searchLabel: "logo art", saveLabel: "Save logo", field: "logo_url" },
    background: { label: "Background", searchLabel: "background art", saveLabel: "Save background", field: "backdrop_url" },
    youtube: { label: "YouTube Show", searchLabel: "", saveLabel: "Save YouTube show", field: "youtube_url" },
  };

  const searchLinks = (kind) => {
    const query = encodeURIComponent(`${match.title || "media"} ${imageSections[kind]?.searchLabel || "artwork"}`);
    return `
      <div class="edit-image-search-links">
        <a href="https://www.google.com/search?tbm=isch&q=${query}" target="_blank" rel="noopener noreferrer">Google</a>
        <a href="https://www.bing.com/images/search?q=${query}" target="_blank" rel="noopener noreferrer">Bing</a>
        <a href="https://duckduckgo.com/?iax=images&ia=images&q=${query}" target="_blank" rel="noopener noreferrer">DuckDuckGo</a>
      </div>
    `;
  };

  const resolvedMediaType = () => {
    if (tmdbData?.media_type === "movie" || tmdbData?.mediaType === "movie") return "movie";
    if (tmdbData?.media_type === "tv" || tmdbData?.mediaType === "tv") return "tv";
    return tmdbData?.title !== undefined && tmdbData?.name === undefined ? "movie" : "tv";
  };

  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay";
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.innerHTML = `
    <div class="edit-dialog edit-dialog--wide edit-image-dialog glass-panel">
      <div class="edit-image-tabs edit-image-sidebar">
        <button class="edit-image-tab active" type="button" data-tab="poster">Poster</button>
        <button class="edit-image-tab" type="button" data-tab="seasons">Season Posters</button>
        <button class="edit-image-tab" type="button" data-tab="logo">Logo</button>
        <button class="edit-image-tab" type="button" data-tab="background">Background</button>
        <button class="edit-image-tab" type="button" data-tab="youtube">YouTube Show</button>
      </div>
      <div class="edit-image-main">
        <div class="edit-image-header">
          <div>
            <h3 class="edit-image-title">Poster</h3>
            <p class="muted-copy edit-image-subtitle">Choose TMDB or TVDB artwork, use fanart.tv fallback, or upload your own image.</p>
          </div>
          <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
        </div>
        <div class="edit-image-match-row">
          <input type="search" class="field edit-image-match-input" placeholder="Search for the correct title…" value="${escapeAttribute(mediaTitle)}" />
          <button class="button-ghost edit-image-match-btn" type="button">Search</button>
        </div>
        <div class="fix-match-results edit-image-match-results" style="display:none;"></div>
        <p class="edit-dialog-status" style="margin:0;"></p>
        <div class="edit-image-yt-row" style="display:none;">
          <label class="field-label" style="margin-top: 0.75rem;">
            YouTube URL <span class="muted-copy" style="font-weight:normal;">(paste to fetch thumbnails)</span>
            <div style="display:flex;gap:0.5rem;">
              <input type="url" class="field yt-url-input" placeholder="https://www.youtube.com/watch?v=..." style="flex:1;" />
              <button class="button-ghost yt-fetch-btn" type="button">Fetch</button>
            </div>
          </label>
        </div>
        <div class="edit-image-grid poster-search-grid"></div>
        <div class="edit-image-tools">
          <button class="button-ghost edit-image-custom-toggle" type="button">Custom Image</button>
          <div class="edit-image-custom-panel" hidden>
            <div class="edit-image-links-slot">${searchLinks("poster")}</div>
            <label class="button-primary edit-image-upload-label">
              Upload Image
              <input class="edit-image-file-input" type="file" accept="image/*" />
            </label>
          </div>
        </div>
        <input type="hidden" class="edit-image-input" value="" />
        <div class="edit-dialog-actions">
          <button class="button-primary edit-dialog-save" type="button">Save poster</button>
        </div>
      </div>
    </div>
  `;

  const gridEl = overlay.querySelector(".poster-search-grid");
  const status = overlay.querySelector(".edit-dialog-status");
  const urlInput = overlay.querySelector(".edit-image-input");
  const ytRow = overlay.querySelector(".edit-image-yt-row");
  const fileInput = overlay.querySelector(".edit-image-file-input");
  const customToggle = overlay.querySelector(".edit-image-custom-toggle");
  const customPanel = overlay.querySelector(".edit-image-custom-panel");
  const ytInput = overlay.querySelector(".yt-url-input");
  const ytFetchBtn = overlay.querySelector(".yt-fetch-btn");
  const saveBtn = overlay.querySelector(".edit-dialog-save");
  const titleEl = overlay.querySelector(".edit-image-title");
  const subtitleEl = overlay.querySelector(".edit-image-subtitle");
  const toolsEl = overlay.querySelector(".edit-image-tools");
  const linksSlot = overlay.querySelector(".edit-image-links-slot");
  const matchRow = overlay.querySelector(".edit-image-match-row");
  const matchInput = overlay.querySelector(".edit-image-match-input");
  const matchBtn = overlay.querySelector(".edit-image-match-btn");
  const matchResults = overlay.querySelector(".edit-image-match-results");

  const setDialogStatus = (message = "", tone = "error") => {
    status.textContent = message;
    status.classList.toggle("is-success", tone === "success");
    status.classList.toggle("is-muted", tone === "muted");
  };

  customToggle.addEventListener("click", () => {
    customPanel.hidden = !customPanel.hidden;
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) { status.textContent = "Please choose an image file."; return; }
    if (file.size > 10 * 1024 * 1024) { status.textContent = "Please choose an image under 10 MB."; return; }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || "");
      urlInput.value = url;
      customPanel.hidden = true;
      renderGrid([{ url, source: "Upload" }], activeTab === "logo", true, activeTab === "background");
      status.textContent = "";
    };
    reader.onerror = () => { status.textContent = "Could not read that image file."; };
    reader.readAsDataURL(file);
  });

  const renderGrid = (items, isLogo = false, selectFirst = true, isBackdrop = false) => {
    gridEl.classList.toggle("edit-image-grid--logo", isLogo);
    gridEl.classList.toggle("edit-image-grid--backdrop", isBackdrop);
    gridEl.innerHTML = items.map((item, i) => {
      const url = typeof item === "string" ? item : item.url;
      const lang = typeof item === "object" && item.lang ? item.lang : null;
      const source = typeof item === "object" && item.source ? item.source : null;
      const hasBadges = lang || source;
      // The tile previews through the caching proxy when the source host is one
      // the browser may not reach; data-url keeps the original so the saved
      // record still points at the upstream image.
      const previewUrl = proxiedArtworkUrl(url, isLogo ? "logo" : isBackdrop ? "backdrop" : "poster");
      // Artwork already known to be unfetchable renders no tile at all, which is
      // where a failed one would end up anyway via `hide-closest-btn`.
      if (!previewUrl) return "";
      return `
        <button class="edit-image-option${isLogo ? " edit-image-option--logo" : ""}${isBackdrop ? " edit-image-option--backdrop" : ""}" type="button" data-url="${escapeAttribute(url)}">
          <img src="${escapeAttribute(previewUrl)}" alt="${isLogo ? "Logo" : isBackdrop ? "Background" : "Poster"} ${i + 1}" loading="lazy" data-err="hide-closest-btn" />
          ${hasBadges ? `<span class="edit-image-badge-row">${lang ? `<span class="edit-image-logo-lang">${escapeAttribute(lang.toUpperCase())}</span>` : ""}${source ? `<span class="edit-image-source-badge edit-image-source-badge--${escapeAttribute(source.toLowerCase())}">${escapeAttribute(source)}</span>` : ""}</span>` : ""}
        </button>
      `;
    }).join("");
    gridEl.querySelectorAll(".edit-image-option").forEach((btn) => {
      btn.addEventListener("click", () => {
        urlInput.value = btn.dataset.url;
        gridEl.querySelectorAll(".edit-image-option").forEach((b) => b.classList.remove("selected"));
        btn.classList.add("selected");
      });
    });
    // Preselect the first tile that actually rendered, so a skipped unfetchable
    // image is never the value waiting in the save box.
    const firstTile = gridEl.querySelector(".edit-image-option");
    if (selectFirst && firstTile?.dataset.url) {
      urlInput.value = firstTile.dataset.url;
      firstTile.classList.add("selected");
    }
  };

  const fetchYouTubeThumbnails = async () => {
    if (isDemoMode()) {
      status.textContent = "YouTube thumbnails are unavailable in the offline demo.";
      return;
    }
    const videoId = extractYouTubeId(ytInput.value.trim());
    if (!videoId) { status.textContent = "Could not find a YouTube video ID in that URL."; return; }
    setQuietStatus(status, "Fetching YouTube thumbnails…");
    const candidates = [
      `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
      `https://img.youtube.com/vi/${videoId}/sddefault.jpg`,
      `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
    ];
    const valid = await Promise.all(candidates.map((url) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth > 120 ? url : null);
      img.onerror = () => resolve(null);
      img.src = url;
    })));
    const found = valid.filter(Boolean);
    if (!found.length) { status.textContent = "No thumbnails found for that video."; return; }
    status.textContent = "";
    renderGrid(found, false);
  };

  ytFetchBtn.addEventListener("click", fetchYouTubeThumbnails);
  ytInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); fetchYouTubeThumbnails(); } });

  let tmdbImages = null;
  const getTmdbImages = async () => {
    if (tmdbImages) return tmdbImages;
    if (isDemoMode()) {
      tmdbImages = {
        posters: Array.isArray(tmdbData?.images?.posters) ? tmdbData.images.posters : [],
        backdrops: Array.isArray(tmdbData?.images?.backdrops) ? tmdbData.images.backdrops : [],
        logos: Array.isArray(tmdbData?.images?.logos) ? tmdbData.images.logos : [],
      };
      return tmdbImages;
    }
    const tmdbId = match.tmdbId;
    const mediaType = resolvedMediaType();
    const canResolve = tmdbId || (mediaType === "tv" && (match.tvdbId || match.title));
    if (state.savedConfig?.tmdb?.configured && canResolve) {
      try {
        const params = new URLSearchParams({ mediaType });
        if (tmdbId) params.set("tmdbId", String(tmdbId));
        if (match.title) params.set("title", match.title);
        if (mediaType === "tv" && match.tvdbId) params.set("tvdbId", match.tvdbId);
        const res = await fetch(`/api/tmdb-images?${params.toString()}`, { headers: authHeaders() });
        tmdbImages = await res.json();
      } catch { tmdbImages = {}; }
    } else {
      tmdbImages = {};
    }
    return tmdbImages;
  };

  let tvdbImages = null;
  const getTvdbImages = async () => {
    if (tvdbImages) return tvdbImages;
    const mediaType = resolvedMediaType();
    if (isDemoMode() || mediaType !== "tv") { tvdbImages = {}; return tvdbImages; }
    try {
      const params = new URLSearchParams();
      if (match.tvdbId) params.set("tvdbId", match.tvdbId);
      if (match.title) params.set("title", match.title);
      if (match.tmdbId) params.set("tmdbId", match.tmdbId);
      const res = await fetch(`/api/tvdb-images?${params.toString()}`, { headers: authHeaders() });
      tvdbImages = await res.json();
    } catch { tvdbImages = {}; }
    return tvdbImages;
  };

  let fanartImages = null;
  let tabLoadVersion = 0;
  const getFanartImages = async () => {
    if (fanartImages) return fanartImages;
    if (isDemoMode()) { fanartImages = {}; return fanartImages; }
    const tmdbId = match.tmdbId;
    const mediaType = resolvedMediaType();
    if (tmdbId) {
      try {
        const params = new URLSearchParams({ mediaType, tmdbId: String(tmdbId) });
        const res = await fetch(`/api/fanart-images?${params.toString()}`, { headers: authHeaders() });
        fanartImages = await res.json();
      } catch { fanartImages = {}; }
    } else {
      fanartImages = {};
    }
    return fanartImages;
  };

  const sourceItems = (sourceData, kind, seen, sourceLabel) => {
    const key = kind === "background" ? "backdrops" : `${kind}s`;
    return (sourceData?.[key] || []).reduce((items, item) => {
      if (item.url && !seen.has(item.url)) {
        seen.add(item.url);
        items.push({ url: item.url, lang: item.lang || "", source: sourceLabel });
      }
      return items;
    }, []);
  };
  const fanartItems = (fanartData, kind, seen) => sourceItems(fanartData, kind, seen, "Fanart");
  const tvdbItems = (data, kind, seen) => sourceItems(data, kind, seen, "TVDB");

  const loadPosters = async (version = tabLoadVersion) => {
    setQuietStatus(status, "Loading posters…");
    urlInput.value = "";
    const tmdbData_ = await getTmdbImages();
    if (version !== tabLoadVersion || activeTab !== "poster") return;
    const seen = new Set();
    const items = [];
    for (const p of (tmdbData_.posters || []).slice(0, 20)) {
      const url = tmdbPoster(p.file_path);
      if (url && !seen.has(url)) { seen.add(url); items.push({ url, source: "TMDB" }); }
    }
    setQuietStatus(status, "Checking TVDB and fanart.tv...");
    const tvdbData = await getTvdbImages();
    if (version !== tabLoadVersion || activeTab !== "poster") return;
    const tvdbPosterItems = tvdbItems(tvdbData, "poster", seen);
    items.push(...tvdbPosterItems);
    const fanartData = await getFanartImages();
    if (version !== tabLoadVersion || activeTab !== "poster") return;
    const fanartPosterItems = fanartItems(fanartData, "poster", seen);
    items.push(...fanartPosterItems);
    if (items.length) { status.textContent = ""; renderGrid(items, false); return; }
    const fallback = [];
    if (tmdbData?.poster_path) fallback.push(tmdbPoster(tmdbData.poster_path));
    if (currentPosterUrl) fallback.push(currentPosterUrl);
    if (fallback.length) { status.textContent = ""; renderGrid(fallback, false); }
    else { status.textContent = state.savedConfig?.tmdb?.configured ? "No posters found." : "Configure a TMDB API key to browse posters."; gridEl.innerHTML = ""; }
  };

  const loadLogos = async (version = tabLoadVersion) => {
    setQuietStatus(status, "Loading logos…");
    urlInput.value = "";
    gridEl.innerHTML = "";
    const tmdbData_ = await getTmdbImages();
    if (version !== tabLoadVersion || activeTab !== "logo") return;
    const seen = new Set();
    const items = [];
    const logos = (tmdbData_.logos || []);
    const enLogos = logos.filter(l => l.iso_639_1 === "en");
    const otherLogos = logos.filter(l => l.iso_639_1 !== "en");
    for (const l of [...enLogos, ...otherLogos].slice(0, 16)) {
      const url = tmdbImage(l.file_path, "original");
      if (!seen.has(url)) {
        seen.add(url);
        items.push({ url, lang: l.iso_639_1 ? l.iso_639_1.toUpperCase() : "-", source: "TMDB" });
      }
    }
    setQuietStatus(status, "Checking TVDB and fanart.tv...");
    const tvdbData = await getTvdbImages();
    if (version !== tabLoadVersion || activeTab !== "logo") return;
    const tvdbLogoItems = tvdbItems(tvdbData, "logo", seen);
    items.push(...tvdbLogoItems);
    const fanartData = await getFanartImages();
    if (version !== tabLoadVersion || activeTab !== "logo") return;
    const fanartLogoItems = fanartItems(fanartData, "logo", seen);
    items.push(...fanartLogoItems);
    if (items.length) {
      const hasEnTmdb = enLogos.length > 0;
      const hasEnFallback = items.some(l => l.source !== "TMDB" && String(l.lang || "").toLowerCase() === "en");
      setQuietStatus(status, (!hasEnTmdb && !hasEnFallback && items.length > 0) ? "No English logo found - showing other languages." : "");
      renderGrid(items, true, true);
      return;
    }
    status.textContent = state.savedConfig?.tmdb?.configured ? "No logo art found for this title." : "Configure a TMDB API key to browse logos.";
  };

  const loadBackgrounds = async (version = tabLoadVersion) => {
    setQuietStatus(status, "Loading backgrounds...");
    urlInput.value = "";
    gridEl.innerHTML = "";
    const tmdbData_ = await getTmdbImages();
    if (version !== tabLoadVersion || activeTab !== "background") return;
    const seen = new Set();
    const items = [];
    for (const b of (tmdbData_.backdrops || []).slice(0, 24)) {
      const url = tmdbImage(b.file_path, "original");
      if (url && !seen.has(url)) { seen.add(url); items.push({ url, source: "TMDB" }); }
    }
    setQuietStatus(status, "Checking TVDB and fanart.tv...");
    const tvdbData = await getTvdbImages();
    if (version !== tabLoadVersion || activeTab !== "background") return;
    const tvdbBackgroundItems = tvdbItems(tvdbData, "background", seen);
    items.push(...tvdbBackgroundItems);
    const fanartData = await getFanartImages();
    if (version !== tabLoadVersion || activeTab !== "background") return;
    const fanartBackgroundItems = fanartItems(fanartData, "background", seen);
    items.push(...fanartBackgroundItems);
    if (items.length) { status.textContent = ""; renderGrid(items, false, true, true); return; }
    const fallback = [];
    if (tmdbData?.backdrop_path) fallback.push(tmdbImage(tmdbData.backdrop_path, "original"));
    if (fallback.length) { status.textContent = ""; renderGrid(fallback, false, true, true); }
    else { status.textContent = state.savedConfig?.tmdb?.configured ? "No backgrounds found." : "Configure a TMDB API key to browse backgrounds."; gridEl.innerHTML = ""; }
  };

  const reloadActiveTab = () => {
    const version = ++tabLoadVersion;
    if (activeTab === "poster") loadPosters(version);
    else if (activeTab === "logo") loadLogos(version);
    else if (activeTab === "background") loadBackgrounds(version);
  };

  const doMatchSearch = async () => {
    const query = matchInput.value.trim();
    if (!query) return;
    if (!state.savedConfig?.tmdb?.configured) { status.textContent = "Configure a TMDB API key to search for a match."; return; }
    setQuietStatus(status, "Searching…");
    matchResults.style.display = "none";
    matchResults.innerHTML = "";
    try {
      const mediaType = resolvedMediaType();
      const res = await fetch(`/api/tmdb-search?mediaType=${encodeURIComponent(mediaType)}&query=${encodeURIComponent(query)}`, { headers: authHeaders() });
      const data = await res.json();
      const results = (data.results || []).slice(0, 10);
      if (!results.length) { status.textContent = "No matches found."; return; }
      status.textContent = "";
      matchResults.style.display = "";
      matchResults.innerHTML = results.map((item) => {
        const poster = tmdbPoster(item.poster_path) || "/favicon.svg";
        const title = item.title || item.name || "Unknown";
        const year = (item.release_date || item.first_air_date || "").slice(0, 4);
        return `
          <button class="fix-match-result" type="button" data-tmdb-id="${escapeAttribute(item.id)}" data-title="${escapeAttribute(title)}">
            <img src="${escapeAttribute(poster)}" alt="" data-err="fav" />
            <span>${escapeHtml(title)}${year ? ` <small>(${escapeHtml(year)})</small>` : ""}</span>
          </button>
        `;
      }).join("");
      matchResults.querySelectorAll(".fix-match-result").forEach((btn) => {
        btn.addEventListener("click", () => {
          match.tmdbId = btn.dataset.tmdbId;
          match.title = btn.dataset.title;
          match.tvdbId = "";
          matchInput.value = btn.dataset.title;
          matchResults.style.display = "none";
          matchResults.innerHTML = "";
          tmdbImages = null;
          tvdbImages = null;
          fanartImages = null;
          linksSlot.innerHTML = searchLinks(activeTab);
          reloadActiveTab();
        });
      });
    } catch (err) {
      status.textContent = `Search failed: ${err.message}`;
    }
  };

  matchBtn.addEventListener("click", doMatchSearch);
  matchInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doMatchSearch(); } });

  // The show identity is read at call time so a match-search correction applies to season artwork too.
  const seasonPanel = createSeasonPostersPanel({
    gridEl,
    status,
    getIdentity: () => ({
      title: match.title || mediaTitle,
      tmdb_id: match.tmdbId,
      tvdb_id: match.tvdbId,
      imdb_id: String(tmdbData?.imdb_id || tmdbData?.external_ids?.imdb_id || ""),
    }),
    seasons: Array.isArray(tmdbData?.seasons) ? tmdbData.seasons : [],
    demo: isDemoMode(),
    authHeaders,
    renderOptions: (items) => renderGrid(items, false, true, false),
    setPickedUrl: (url) => { urlInput.value = url; },
  });

  const switchTab = (tab) => {
    activeTab = tab;
    const version = ++tabLoadVersion;
    seasonPanel.hide();
    overlay.querySelectorAll(".edit-image-tab").forEach(btn => btn.classList.toggle("active", btn.dataset.tab === tab));
    urlInput.value = "";
    fileInput.value = "";
    customPanel.hidden = true;
    gridEl.style.display = "";
    gridEl.classList.remove("edit-image-grid--logo", "edit-image-grid--backdrop");
    ytRow.style.display = "none";
    matchRow.style.display = tab === "youtube" || tab === "seasons" ? "none" : "";
    matchResults.style.display = "none";
    matchResults.innerHTML = "";
    toolsEl.style.display = tab === "youtube" ? "none" : "";
    titleEl.textContent = imageSections[tab]?.label || "Poster";
    subtitleEl.textContent = tab === "youtube"
      ? "Paste a YouTube URL and choose the thumbnail to use."
      : tab === "seasons"
        ? "Choose a season, then pick its poster from TMDB, TVDB or fanart.tv, or upload your own image."
        : "Choose TMDB or TVDB artwork, use fanart.tv fallback, or upload your own image.";
    saveBtn.textContent = imageSections[tab]?.saveLabel || "Save";
    linksSlot.innerHTML = tab === "youtube" || tab === "seasons" ? "" : searchLinks(tab);
    if (tab === "poster") {
      loadPosters(version);
    } else if (tab === "seasons") {
      seasonPanel.show();
    } else if (tab === "logo") {
      loadLogos(version);
    } else if (tab === "background") {
      loadBackgrounds(version);
    } else if (tab === "youtube") {
      gridEl.innerHTML = "";
      setDialogStatus("");
      ytRow.style.display = "";
    }
  };

  overlay.querySelectorAll(".edit-image-tab").forEach(btn => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  overlay.querySelector(".edit-dialog-cancel").addEventListener("click", () => overlay.remove());
  saveBtn.addEventListener("click", async () => {
    const url = urlInput.value.trim();
    if (activeTab === "youtube" && !ytInput.value.trim()) { setDialogStatus("Please enter a YouTube URL."); return; }
    if (activeTab !== "youtube" && !url) { setDialogStatus("Please select or upload an image."); return; }
    if (activeTab === "seasons" && seasonPanel.selectedSeason() === null) { setDialogStatus("Choose a season first."); return; }
    const originalLabel = saveBtn.textContent;
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    setDialogStatus("Saving...", "muted");
    try {
      const field = imageSections[activeTab]?.field || "poster_url";
      const payload = activeTab === "youtube"
        ? { youtube_url: ytInput.value.trim(), ...(url ? { poster_url: url } : {}) }
        : { [field]: url };
      const artworkIdentity = options.artworkScope === "show" ? (options.artworkIdentity || {}) : null;
      const savePayload = activeTab === "seasons" ? seasonPanel.savePayload(url) : artworkIdentity
        ? {
          ...payload,
          artwork_scope: "show",
          show_title: artworkIdentity.title || options.title || mediaTitle,
          show_tmdb_id: artworkIdentity.tmdb_id || "",
          show_tvdb_id: artworkIdentity.tvdb_id || "",
          show_imdb_id: artworkIdentity.imdb_id || "",
        }
        : payload;
      const saved = await apiUpdateWatch(id, savePayload);
      // A season poster must not reach the caller's show-poster update: that would overwrite the episode card's poster.
      if (activeTab === "seasons") seasonPanel.recordSaved(saved);
      else onSaved?.({
        ...payload,
        ...(saved?.poster_url ? { poster_url: saved.poster_url } : {}),
        ...(saved?.backdrop_url ? { backdrop_url: saved.backdrop_url } : {}),
        ...(saved?.canonical_poster_url ? { canonical_poster_url: saved.canonical_poster_url } : {}),
        ...(saved?.show_poster_url ? { show_poster_url: saved.show_poster_url } : {}),
        storage_url: saved?.poster_url,
        updated_ids: saved?.updated_ids,
      });
      if (artworkIdentity) _loadPersonalMedia({ force: true }).catch(() => { });
      setDialogStatus("Saved.", "success");
      saveBtn.textContent = "Saved";
      window.setTimeout(() => {
        if (!saveBtn.isConnected) return;
        saveBtn.textContent = imageSections[activeTab]?.saveLabel || originalLabel || "Save";
      }, 1200);
    } catch (err) {
      setDialogStatus(`Error: ${err.message}`);
    } finally {
      saveBtn.disabled = false;
    }
  });

  document.body.appendChild(overlay);
  loadPosters(++tabLoadVersion);
}
