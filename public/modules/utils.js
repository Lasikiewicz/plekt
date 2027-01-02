// Pure utility functions - no state, no DOM, no side effects.

// The public demo is intentionally self-contained. Keep the check in a small
// shared utility so image helpers, onboarding, and detail renderers all agree
// on whether external artwork is allowed. A server running in demo mode marks
// its index.html with data-plekt-demo; the port says nothing about demo mode.
export function isDemoMode() {
  if (typeof window === "undefined") return false;
  const explicitFlag = window.__PLEMBFIN_DEMO__ ?? window.document?.documentElement?.dataset?.plektDemo;
  if (["1", "true", "yes", "on"].includes(String(explicitFlag || "").trim().toLowerCase())) return true;
  const hostname = String(window.location?.hostname || "").toLowerCase();
  return hostname === "demo.plekt.net";
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

/** Writes progress or a result to a dialog's `.edit-dialog-status`, which is red for what is written to it directly. */
export function setQuietStatus(element, text, tone = "muted") {
  element.innerHTML = text ? `<span class="is-${tone}">${escapeHtml(text)}</span>` : "";
}

export function escapeAttribute(value) {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

export function sanitizeTitle(value) {
  const raw = String(value || "").trim();
  if (!raw || /^[a-z][a-z0-9+\-.]*:\/\//i.test(raw)) return "";
  return raw;
}

export function safeHttpUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return url.href;
  } catch {
    return "";
  }
}

export function safeCssBackgroundUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || /[\r\n\u0000]/.test(raw)) return "";
  let normalized = "";
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    normalized = raw;
  } else {
    normalized = safeHttpUrl(raw);
  }
  if (!normalized) return "";
  return normalized.replace(/['"()\\\s]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

export function safeImageUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw, window.location.origin);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    if (window.location.protocol === "https:" && url.protocol === "http:") return "";
    return /^https?:\/\//i.test(raw) ? url.toString() : "";
  } catch {
    return "";
  }
}

export function slug(value) {
  return String(value || "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

export function movieSlug(movie = {}) {
  return slug(movie.title || movie.name || movie.id);
}

export function movieHref(movie = {}) {
  const tmdbId = String(movie.tmdb_id || "").trim();
  return /^\d+$/.test(tmdbId) ? movieTmdbHref(tmdbId, movie.title) : `/movie/${movieSlug(movie)}`;
}

// Appends a decorative, ignored slug after a numeric tmdb/tvdb route id (e.g.
// tmdb/202555-daredevil-born-again) so an id-based link - the entry point for
// anything with no local watch history yet, like a search result or a
// recommendation card - is still readable in the address bar immediately.
// The id alone resolves the route (see the tmdb/tvdb regexes in app.js); the
// slug is never treated as identity on its own, unlike the local-key route,
// so two different real titles that happen to share a name can't collide.
function idSlugSuffix(title) {
  const value = slug(title);
  return value && value !== "unknown" ? `-${value}` : "";
}

export function tvShowTmdbHref(id, title) {
  return `/tvshow/tmdb/${id}${idSlugSuffix(title)}`;
}

export function tvShowTvdbHref(id, title) {
  return `/tvshow/tvdb/${id}${idSlugSuffix(title)}`;
}

// Episode records often carry provider ids for the episode itself in the
// flat tmdb_id/tvdb_id fields. Those ids must never be used to build a series
// route. Only the explicit show_* fields are valid series identity. Prefer
// TVDB when both provider ids are present because it is the stable series
// identity used by rematches; a stale TMDB id can otherwise send history back
// to the previously matched show.
export function tvShowBaseHrefFromEpisode(entry = {}, title = "") {
  const showTitle = String(
    title || entry.show_title || entry.showTitle || showTitleFrom(entry.title || "")
  ).trim();
  const showTmdbId = String(entry.show_tmdb_id || entry.showTmdbId || "").trim();
  const showTvdbId = String(entry.show_tvdb_id || entry.showTvdbId || "").trim();

  if (showTvdbId) return tvShowTvdbHref(showTvdbId, showTitle);
  if (showTmdbId) return tvShowTmdbHref(showTmdbId, showTitle);
  return `/tvshow/${slug(showTitle)}`;
}

export function tvShowHrefFromEpisode(entry = {}, title = "") {
  const href = tvShowBaseHrefFromEpisode(entry, title);
  const season = Number(entry.season ?? entry.seasonNumber);
  const episode = Number(entry.episode ?? entry.episodeNumber);
  if (Number.isInteger(season) && season >= 0 && Number.isInteger(episode) && episode >= 1) {
    return `${href}/season/${season}/episode/${episode}`;
  }
  return href;
}

export function movieTmdbHref(id, title) {
  return `/movie/tmdb/${id}${idSlugSuffix(title)}`;
}

export function showName(title) {
  const text = String(title || "Unknown Show").trim();
  const seasonMatch = text.match(/^(.*?)(?:\s+-\s+S\d{1,2}E\d{1,2})(?:\s+-\s+.*)?$/i);
  if (seasonMatch?.[1]) return seasonMatch[1].trim() || "Unknown Show";
  const alternateMatch = text.match(/^(.*?)(?:\s+-\s+Season\s+\d+.*)$/i);
  if (alternateMatch?.[1]) return alternateMatch[1].trim() || "Unknown Show";
  return text.split(" - ")[0].trim() || "Unknown Show";
}

export function showTitleFrom(title = "") {
  const text = String(title || "").trim() || "Unknown Show";
  const seasonMatch = text.match(/^(.*?)(?:\s+-\s+S\d{1,2}E\d{1,2})(?:\s+-\s+.*)?$/i);
  if (seasonMatch?.[1]) return seasonMatch[1].trim() || "Unknown Show";
  const alternateMatch = text.match(/^(.*?)(?:\s+-\s+Season\s+\d+.*)$/i);
  if (alternateMatch?.[1]) return alternateMatch[1].trim() || "Unknown Show";
  return text.split(" - ")[0].trim() || "Unknown Show";
}

export function episodeTitle(title, episodeNumber) {
  const text = String(title || "Episode").trim();
  const suffixMatch = text.match(/S\d{1,2}E\d{1,2}\s+-\s+(.+)$/i);
  if (suffixMatch?.[1]) return suffixMatch[1].trim();
  const parts = text.split(" - ");
  if (parts.length > 1) {
    const candidate = parts.slice(1).join(" - ").trim();
    if (candidate && !/^S\d{1,2}E\d{1,2}$/i.test(candidate)) return candidate;
  }
  return episodeNumber ? `Episode ${String(episodeNumber).padStart(2, "0")}` : text;
}

// Resolves a watch-history entry's episode title from its stored fields,
// falling back to parsing it out of the combined "Show - S01E02 - Title"
// history title. `needsResolve` signals the caller should kick off an async
// TMDB lookup (title wasn't stored and couldn't be parsed from the row).
export function resolveEpisodeTitle(entry) {
  if (String(entry.episode_title_status || "").toLowerCase() === "no_title_provided") {
    return { epTitle: "No title provided", needsResolve: false };
  }
  let epTitle = entry.episode_title;
  let needsResolve = false;
  if (!epTitle || /^Episode \d+$/i.test(String(epTitle).trim()) || /^\d{1,3}$/.test(String(epTitle).trim())) {
    const text = String(entry.title || "").trim();
    const suffixMatch = text.match(/S\d{1,2}E\d{1,2}\s+-\s+(.+)$/i);
    if (suffixMatch?.[1]) {
      epTitle = suffixMatch[1].trim();
    } else {
      if (!epTitle) {
        epTitle = `Episode ${entry.episode}`;
      }
      needsResolve = true;
    }
  }
  return { epTitle, needsResolve };
}

export function startOfWeek(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return startOfWeek(new Date());
  date.setHours(0, 0, 0, 0);
  const day = date.getDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  date.setDate(date.getDate() + mondayOffset);
  return date;
}

export function addDays(value, days) {
  const date = new Date(value);
  date.setDate(date.getDate() + Number(days || 0));
  return date;
}

export function toDateInputValue(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Local "YYYY-MM-DDTHH:MM" string for <input type="datetime-local"> values.
export function toDateTimeInputValue(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${toDateInputValue(date)}T${hours}:${minutes}`;
}

export function formatShortTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
}

export function formatNumber(value) {
  return new Intl.NumberFormat().format(Number(value) || 0);
}

export function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function shortMonthLabel(isoMonth = "") {
  if (!isoMonth) return "";
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const [year, month] = isoMonth.split("-");
  const idx = parseInt(month, 10) - 1;
  return `${monthNames[idx] || month} '${(year || "").slice(2)}`;
}

export function normalizePlatformSource(value) {
  const source = String(value || "").trim().toLowerCase();
  // An empty source is an old row: the server has always defaulted it to Plex.
  if (!source || source.startsWith("plex")) return "plex";
  if (source.startsWith("emby")) return "emby";
  if (source.startsWith("jellyfin")) return "jellyfin";
  if (source.startsWith("silo")) return "silo";
  if (source.startsWith("netflix") || source === "companion_netflix") return "netflix";
  if (source.startsWith("primevideo") || source.startsWith("prime_video") || source === "prime video" || source === "companion_primevideo") return "primevideo";
  if (source.startsWith("trakt") || source === "scheduled_trakt_reconciliation") return "trakt";
  if (source.startsWith("simkl")) return "simkl";
  if (source.startsWith("tautulli")) return "tautulli";
  if (source.startsWith("seerr")) return "seerr";
  if (source.startsWith("plektvr")) return "plektvr";
  // Bundled demo activity is local-only simulated playback, not Plex. Keep it
  // in the Plekt styling/icon lane while giving the UI a truthful label.
  if (source.startsWith("demo")) return "plembfin";
  // Plekt's own actions.
  if (/^(manual|force_sync|media_force_sync|full_sync_wizard|restore|rewatch|plembfin|plekt(?!vr))/.test(source)) return "plembfin";
  if (source.startsWith("local")) return normalizePlatformSource("manual");
  if (source.startsWith("companion")) return "companion";
  return "other";
}

export function entrySourceValue(entry = {}) {
  const rawSource = String(entry?.source || "").trim();
  if (normalizePlatformSource(rawSource) === "companion") {
    const client = String(entry?.watch_provenance?.client || entry?.watchProvenance?.client || "").trim().toLowerCase();
    if (client.includes("netflix")) return "netflix";
    if (client.includes("prime")) return "primevideo";
  }
  return rawSource;
}

export function platformName(value) {
  if (String(value || "").trim().toLowerCase().startsWith("demo")) return "Demo Preview";
  const normalized = normalizePlatformSource(value);
  if (normalized === "plembfin") return "Plekt";
  if (normalized === "netflix") return "Netflix";
  if (normalized === "primevideo") return "Prime Video";
  if (normalized === "plektvr") return "PlektVR";
  if (normalized === "other") return "Other source";
  const text = normalized.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function platformBadge(value) {
  return platformName(value);
}

export function sourceClass(value) {
  return `source-${normalizePlatformSource(value)}`;
}

export function platformSourceValues(entry = {}) {
  // An explicit manual/force-sync row is the user's Plekt action. Provider
  // echoes may still be present in `sources` and `playHistory`, but they are
  // sync targets rather than the origin to display for this watch event.
  if (normalizePlatformSource(entry.source) === "plembfin") return ["plembfin"];

  const resolvedEntrySource = entrySourceValue(entry);
  const rawSources = [
    ...(Array.isArray(entry.sources) ? entry.sources : (entry.sources ? [entry.sources] : [])),
    resolvedEntrySource,
    ...(Array.isArray(entry.playHistory) ? entry.playHistory.map((play) => play?.source) : []),
  ];
  const seen = new Set();
  const normalizedSources = rawSources
    .filter((source) => String(source || "").trim())
    .map((source) => normalizePlatformSource(source))
    .filter((source) => {
      if (!source || seen.has(source)) return false;
      seen.add(source);
      return true;
    });
  const hasCompanionStreamingService = normalizedSources.some((source) => source === "netflix" || source === "primevideo");
  const withoutGenericCompanion = hasCompanionStreamingService
    ? normalizedSources.filter((source) => source !== "companion")
    : normalizedSources;
  const plektSource = normalizePlatformSource("manual");
  const hasMediaAppSource = withoutGenericCompanion.some((source) => source !== plektSource);
  return hasMediaAppSource
    ? withoutGenericCompanion.filter((source) => source !== plektSource)
    : withoutGenericCompanion;
}

// Plekt Companion shows Plekt's own icon.
function iconSource(value) {
  const normalized = normalizePlatformSource(value);
  return normalized === "companion" ? normalizePlatformSource("manual") : normalized;
}

export function platformIconUrl(value) {
  const normalized = iconSource(value);
  if (normalized === "plembfin") return "/icons/plekt.png?v=2.8.0.0.12";
  if (!SERVICE_ICONS.has(normalized)) return "";
  return `/icons/${normalized}.svg?v=2.8.0.0.12`;
}

export function platformIconMarkup(value, className = "source-badge-icon", wrapperClass = "source-badge-icon-set") {
  const safeClassName = escapeAttribute(className);
  const normalized = iconSource(value);
  if (normalized !== "plembfin") {
    const iconUrl = platformIconUrl(value);
    if (!iconUrl) return "";
    return `<img class="${safeClassName}" src="${escapeAttribute(iconUrl)}" alt="" loading="eager" decoding="async" />`;
  }

  return `<span class="${escapeAttribute(wrapperClass)} theme-aware-icon-set" aria-hidden="true">
    <img class="${safeClassName} theme-aware-icon--light" src="/icons/plekt-light.png?v=2.8.0.0.12" alt="" loading="eager" decoding="async" />
    <img class="${safeClassName} theme-aware-icon--dark" src="/icons/plekt.png?v=2.8.0.0.12" alt="" loading="eager" decoding="async" />
  </span>`;
}

const SERVICE_ICONS = new Set(["backblaze", "emby", "fanart", "imdb", "jellyfin", "netflix", "omdb", "plex", "primevideo", "seerr", "silo", "simkl", "tautulli", "tmdb", "trakt", "tvdb", "youtube"]);
// OMDb has no separate brand mark in public/icons; the IMDb badge matches what
// OMDb ratings surface on movie pages.
const SERVICE_ICON_FILES = Object.freeze({ omdb: "imdb" });

/** Decorative icon beside a named service; empty for a service with no artwork in public/icons. */
export function serviceIconMarkup(service) {
  const id = String(service || "").trim().toLowerCase();
  if (!SERVICE_ICONS.has(id)) return "";
  const file = SERVICE_ICON_FILES[id] || id;
  return `<img class="settings-service-icon" src="/icons/${file}.svg?v=2.8.0.0.12" alt="" />`;
}

export function sourceBadgeHtml(value, { iconOnly = false, title = "", label = "" } = {}) {
  if (!value) return "";
  const badgeLabel = label || platformBadge(value);
  const icon = platformIconMarkup(value);
  if (iconOnly && icon) {
    const tooltip = title || badgeLabel;
    return `<span class="source-badge source-badge--icon source-badge--icon-only ${sourceClass(value)}" title="${escapeAttribute(tooltip)}" aria-label="${escapeAttribute(tooltip)}">${icon}</span>`;
  }
  return `<span class="source-badge source-badge--icon ${sourceClass(value)}"${title ? ` title="${escapeAttribute(title)}"` : ""}>${icon}<span>${escapeHtml(badgeLabel)}</span></span>`;
}

export function computeProgress(offsetMs = 0, durationMs = 0) {
  if (!durationMs) return 0;
  return Math.max(0, Math.min(100, Math.round((Number(offsetMs || 0) / Number(durationMs || 1)) * 100)));
}

export function formatRemainingDuration(positionMs = 0, durationMs = 0) {
  const duration = Number(durationMs);
  if (!Number.isFinite(duration) || duration <= 0) return "";
  const position = Number(positionMs);
  const safePosition = Number.isFinite(position) && position > 0 ? position : 0;
  const remainingMs = Math.max(0, duration - safePosition);
  if (remainingMs <= 0) return "";
  if (remainingMs < 60_000) return "<1m left";
  const totalMinutes = Math.round(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}m left`;
  return minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`;
}

export function formatDuration(value) {
  const totalSeconds = Math.max(0, Math.floor(Number(value || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatPlaybackClock(offsetMs = 0, durationMs = 0) {
  return `${formatDuration(offsetMs)} / ${formatDuration(durationMs)}`;
}

export function csvRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (char === '"' && inQuotes && next === '"') {
      field += '"';
      index += 1;
    } else if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === "," && !inQuotes) {
      row.push(field);
      field = "";
    } else if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(field);
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

export function normalizeHeader(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

// ── TMDB / episode formatting helpers ────────────────────────────────────────

export function formatTmdbDate(dateStr) {
  if (!dateStr) return "";
  const value = String(dateStr).trim();
  const formatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
  const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (dateOnly) {
    const date = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    if (!Number.isNaN(date.getTime())) return formatter.format(date);
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return formatter.format(parsed);
}

export function ordinalDay(day) {
  const value = Number(day) || 0;
  const suffix = (value % 100 >= 11 && value % 100 <= 13)
    ? "th"
    : ({ 1: "st", 2: "nd", 3: "rd" }[value % 10] || "th");
  return `${value}${suffix}`;
}

export function formatLongAiringDate(dateStr) {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  const date = new Date(parts[0], parts[1] - 1, parts[2]);
  if (Number.isNaN(date.getTime())) return dateStr;
  const month = new Intl.DateTimeFormat(undefined, { month: "long" }).format(date);
  return `${ordinalDay(date.getDate())} ${month} ${date.getFullYear()}`;
}

export function knownShowAirtime(showTitle = "") {
  return String(showTitle || "").trim().toLowerCase() === "from" ? "9:00 p.m. ET" : "";
}

export function formatEpisodeAirtime(episode = {}, showTitle = "") {
  const raw = episode.airTime || episode.air_time || episode.airtime || "";
  if (!raw) return knownShowAirtime(showTitle) || "Airtime TBA";
  const text = String(raw).trim();
  if (/^\d{1,2}:\d{2}$/.test(text)) return text;
  const date = new Date(text);
  if (!Number.isNaN(date.getTime())) return formatShortTime(date);
  return text;
}

export function showEpisodeKey(seasonNumber, episodeNumber) {
  return episodeCode(seasonNumber, episodeNumber);
}

export function episodeCode(seasonNumber, episodeNumber) {
  const season = seasonNumber == null || seasonNumber === "" ? "??" : String(seasonNumber).padStart(2, "0");
  const episode = episodeNumber == null || episodeNumber === "" ? "??" : String(episodeNumber).padStart(2, "0");
  return `S${season}E${episode}`;
}

export function seasonLabel(seasonNumber) {
  return `Season ${seasonNumber}`;
}

export function formatSeasonTitle(seasonNumber, rawName = "") {
  const num = Number(seasonNumber);
  const name = String(rawName || "").trim();
  if (num === 0) {
    if (!name || name.toLowerCase() === "specials") return "Specials";
    if (/^specials?\b/i.test(name)) return name;
    return `Specials - ${name}`;
  }
  const defaultLabel = `Season ${num}`;
  if (!name || name === defaultLabel || name === String(num)) {
    return defaultLabel;
  }
  const prefixRegex = new RegExp(`^(?:Season\\s+0*${num}|S0*${num})\\b[:\\s–—\\-]*`, "i");
  if (prefixRegex.test(name)) {
    const subtitle = name.replace(prefixRegex, "").trim();
    return subtitle ? `${defaultLabel} - ${subtitle}` : defaultLabel;
  }
  return `${defaultLabel} - ${name}`;
}

// The server removes same-event propagation echoes before it builds
// playHistory. Keep the UI defensive for older cached rows, and always count a
// missing history array as one watch rather than zero.
export function actualWatchHistory(watched = {}) {
  const raw = Array.isArray(watched?.playHistory) ? watched.playHistory : [];
  const entries = raw
    .map((entry) => (typeof entry === "string" ? { watched_at: entry } : entry))
    .filter((entry) => entry?.watched_at);
  if (!entries.length && watched?.watched_at) {
    return [{ id: watched.id, watched_at: watched.watched_at, source: watched.source }];
  }
  const seen = new Set();
  return entries.filter((entry) => {
    const key = entry.id || `${entry.watched_at}|${entry.source || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Short dates for lists and the changelog ("14 Sept 2026"). Core, so a screen
// that shows dates never depends on the Stats route module being loaded.
export function formatListDate(isoString) {
  if (!isoString) return "";
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }).format(d);
}

// Build versions are five segments, major.minor.patch.alpha.dev. Trim trailing
// zero segments so a release reads "1.1.0" and an alpha build reads "1.1.0.1",
// but never go below three segments and never touch a zero that is not
// trailing, so a develop build stays "1.1.0.0.2".
//
// docs/decisions.md entry 7 cut an earlier fifth segment precisely because it
// was always zero and rendered as noise ("v0.14.0.3.0"). This trimming is what
// makes a meaningful fifth segment acceptable - do not render the raw string.
//
// Core rather than changelog-only: the sidebar version badge renders it on
// every page, before any Settings module has loaded.
export function formatBuildVersion(value) {
  const text = String(value ?? "").trim().replace(/^v/i, "");
  if (!text) return "";
  const parts = text.split(".");
  if (parts.length > 5 || !parts.every((part) => /^\d+$/.test(part))) return text;
  const segments = parts.map(Number);
  while (segments.length < 5) segments.push(0);
  while (segments.length > 3 && segments[segments.length - 1] === 0) segments.pop();
  return segments.join(".");
}

// Turns the raw version into the label shown in the sidebar, About, and the
// Changelog heading. Develop no longer appends "Build N": the build number IS
// the fifth segment.
export function versionDisplayLabel(version, channel, alphaBuild, developBuild) {
  if (channel === "develop") {
    // All five segments stay: trimming the zeros would show build 0 as the release.
    const developFull = String(developBuild?.version ?? "").trim().replace(/^v/i, "");
    if (/^\d+(\.\d+){4}$/.test(developFull)) return `${developFull} (Develop)`;
    const developVersion = formatBuildVersion(developBuild?.version);
    if (developVersion) return developVersion;
    return developBuild?.build != null ? `Develop Build ${developBuild.build}` : "Develop";
  }
  if (channel === "alpha") {
    const full = formatBuildVersion(alphaBuild?.shortVersion || alphaBuild?.version)
      || (alphaBuild?.baseVersion && alphaBuild?.build != null ? formatBuildVersion(`${alphaBuild.baseVersion}.${alphaBuild.build}`) : (version ? formatBuildVersion(`${version}.${alphaBuild?.build || 1}`) : "alpha"));
    return `${full} (Alpha)`;
  }
  return formatBuildVersion(version) || "";
}

// Hands the rest of a long list to `append` a chunk at a time in idle time, so
// a page can paint its first screen without building every row first. The
// caller does the DOM writes; `append` returns false when its list has gone,
// which stops the run. A newer run for the same key cancels the older one
// (including a run with nothing left to append), so a re-render never gets
// stale rows added to it. `onComplete` runs once every chunk is in.
const chunkRuns = new Map();
function scheduleIdleChunk(step) {
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(step, { timeout: 200 });
  } else {
    setTimeout(step, 0);
  }
}
export function appendRestInChunks(key, rest, { append, onComplete, chunkSize = 60, schedule = scheduleIdleChunk } = {}) {
  const run = {};
  chunkRuns.set(key, run);
  let index = 0;
  const step = () => {
    if (chunkRuns.get(key) !== run) return;
    if (index < rest.length) {
      if (append(rest.slice(index, index + chunkSize)) === false) {
        chunkRuns.delete(key);
        return;
      }
      index += chunkSize;
      if (index < rest.length) {
        schedule(step);
        return;
      }
    }
    chunkRuns.delete(key);
    onComplete?.();
  };
  if (rest.length) schedule(step);
  else step();
}
export function storageGet(key) {
  try { return globalThis.localStorage.getItem(key); } catch { return null; }
}
export function storageSet(key, value) {
  try { globalThis.localStorage.setItem(key, value); } catch { /* Storage is optional. */ }
}
export function storageRemove(key) {
  try { globalThis.localStorage.removeItem(key); } catch { /* Storage is optional. */ }
}

let cancelConfirmDialog;
export function registerConfirmDialog(cancel) {
  cancelConfirmDialog?.();
  cancelConfirmDialog = cancel;
}
export function releaseConfirmDialog(cancel) {
  if (cancelConfirmDialog !== cancel) return false;
  cancelConfirmDialog = undefined;
  return true;
}
export function dismissActiveConfirmDialog() {
  cancelConfirmDialog?.();
}
export function trapDialogKey(event, overlay, onEscape) {
  if (cancelConfirmDialog && !String(overlay?.className || "").split(/\s+/).includes("confirm-dialog-overlay")) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onEscape?.();
    return;
  }
  if (event.key !== "Tab") return;
  const controls = [...(overlay?.querySelectorAll?.(
    "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]:not([tabindex=\"-1\"])",
  ) || [])].filter((el) => !el.hidden && !el.closest?.(".hidden"));
  if (!controls.length) return;
  const first = controls[0];
  const last = controls.at(-1);
  if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus?.();
  }
}

export function openConfirmDialog({ title = "Are you sure?", body = "", mediaHtml = "", confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false, runOnConfirm, pendingLabel = "Working…", note = "", alternateLabel = "" } = {}) {
  // alternateLabel adds a second action between Cancel and Confirm; choosing it resolves "alternate".
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const overlay = document.createElement("div");
    overlay.className = "edit-dialog-overlay confirm-dialog-overlay";
    const finish = (value) => {
      if (!releaseConfirmDialog(cancel)) return;
      document.removeEventListener("keydown", onKeydown, true);
      overlay.remove();
      if (opener && opener.isConnected !== false) opener.focus?.();
      resolve(value);
    };
    let running = false;
    let started = false;
    const cancel = () => finish(started);
    const dismiss = () => { if (!running) cancel(); };
    const onKeydown = (event) => trapDialogKey(event, overlay, dismiss);
    registerConfirmDialog(cancel);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) dismiss(); });
    overlay.innerHTML = `<div class="edit-dialog confirm-dialog${danger ? " confirm-dialog--danger" : ""}" role="dialog" aria-modal="true" aria-label="${escapeAttribute(title)}"><div class="confirm-dialog-header"><h3>${escapeHtml(title)}</h3></div><div class="confirm-dialog-content">${mediaHtml ? `<div class="confirm-modal-media confirm-dialog-media">${mediaHtml}</div>` : ""}${body ? `<p class="confirm-dialog-body">${escapeHtml(body)}</p>` : ""}${note ? `<p class="confirm-dialog-body">${escapeHtml(note)}</p>` : ""}</div><div class="edit-dialog-actions confirm-dialog-actions${alternateLabel ? " confirm-dialog-actions--wrap" : ""}"><button class="button-ghost confirm-dialog-cancel" type="button">${escapeHtml(cancelLabel)}</button>${alternateLabel ? `<button class="button-primary confirm-dialog-alternate" type="button">${escapeHtml(alternateLabel)}</button>` : ""}<button class="${danger ? "button-danger" : "button-primary"} confirm-dialog-confirm" type="button">${escapeHtml(confirmLabel)}</button></div></div>`;
    const confirmButton = overlay.querySelector(".confirm-dialog-confirm");
    const cancelButton = overlay.querySelector(".confirm-dialog-cancel");
    if (alternateLabel) overlay.querySelector(".confirm-dialog-alternate")?.addEventListener("click", () => { if (!running) finish("alternate"); });
    confirmButton.addEventListener("click", async () => {
      if (!runOnConfirm) return finish(true);
      if (started) return;
      started = running = true;
      confirmButton.disabled = cancelButton.disabled = true;
      confirmButton.textContent = pendingLabel;
      const status = document.createElement("p");
      status.className = "confirm-dialog-body confirm-dialog-status";
      status.tabIndex = 0;
      status.setAttribute("role", "status");
      confirmButton.parentElement.before(status);
      status.textContent = pendingLabel;
      status.focus();
      try {
        status.textContent = await runOnConfirm();
      } catch (error) {
        status.textContent = error.message || "The operation failed.";
      } finally {
        running = false;
        status.tabIndex = -1;
        confirmButton.remove();
        cancelButton.disabled = false;
        cancelButton.textContent = "Close";
        if (overlay.isConnected) cancelButton.focus();
      }
    });
    cancelButton.addEventListener("click", dismiss);
    document.addEventListener("keydown", onKeydown, true);
    document.body.appendChild(overlay);
    overlay.querySelector(danger ? ".confirm-dialog-cancel" : ".confirm-dialog-confirm")?.focus?.();
  });
}

// Movie and show pages use the stacked (phone) layout up to this width. Matches the 1023px blocks in styles/.
export const DETAIL_STACKED_MAX = 1023;
export const isStackedDetail = () => window.innerWidth <= DETAIL_STACKED_MAX;
