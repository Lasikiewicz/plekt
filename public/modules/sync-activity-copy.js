import { showTitleFrom } from "./utils.js?v=2.8.0.0.12";
import { providerDisplayName } from "./server-disambiguation.js?v=2.8.0.0.12";

const TRACKER_PROVIDERS = new Set(["trakt", "simkl"]);
const PENDING_STATUSES = new Set(["pending", "queued", "in_progress", "in progress", "checking"]);

export function formatCount(count, singular, plural = `${singular}s`) {
  const value = Math.max(Number(count) || 0, 0);
  return `${value} ${value === 1 ? singular : plural}`;
}

export function plainProviderLabel(value) {
  const raw = String(value || "").trim();
  const key = raw.toLowerCase();
  if (!key) return "App";
  if (key.startsWith("manual") || key.startsWith("force_sync") || key === "plekt") return "Plekt";
  return providerDisplayName(key) || (raw.charAt(0).toUpperCase() + raw.slice(1));
}

export function plainActionLabel(entry = {}) {
  const action = String(entry.action || "").trim().toLowerCase();
  if (action === "progress") return "Resume point";
  if (action === "unwatched" || action === "unplayed") return "Unwatched";
  if (action === "mapping") return "Episode order";
  if (action === "import") return "Import";
  if (action === "rewatch_reset") return "Rewatch reset";
  if (action === "rewatch_restore") return "Rewatch restore";
  if (["active", "ended", "completed", "ignored"].includes(action)) return "Playback event";
  if (action === "watched" || !action) return "Watched";
  return action.charAt(0).toUpperCase() + action.slice(1);
}

export function plainStatusLabel(status, { hasIssues = false, awaitingRetry = false } = {}) {
  if (awaitingRetry) return "Waiting to retry";
  const key = String(status || "").trim().toLowerCase();
  if (hasIssues || key === "error" || key === "failed") return "Failed";
  if (key === "success") return "Synced";
  if (key === "partial") return "Partial";
  if (key === "skipped") return "Skipped";
  if (PENDING_STATUSES.has(key)) return "Syncing…";
  if (key === "cancelled") return "Cancelled";
  if (key === "historical") return "Older attempt";
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : "Unknown";
}

export function plainTargetStatus(status) {
  const key = String(status || "").trim().toLowerCase();
  if (key === "success") return "Synced";
  if (key === "error" || key === "failed") return "Failed";
  if (["skipped", "not_found", "not_attempted", "unavailable"].includes(key)) return "Skipped";
  if (key === "deferred") return "Waiting";
  if (PENDING_STATUSES.has(key)) return "Syncing…";
  if (key === "cancelled") return "Cancelled";
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : "Unknown";
}

function stripJsonBlobs(text = "") {
  return String(text || "")
    .replace(/\s*\(not_found:\s*\{[\s\S]*\}\)\s*$/i, "")
    .replace(/\s*not_found:\s*\{[\s\S]*\}\s*$/i, "")
    .replace(/\s*\(\{\s*"[\s\S]*\}\)\s*$/i, "")
    .trim();
}

export function plainTargetReason(target = {}) {
  const status = String(target.status || "").trim().toLowerCase();
  const raw = String(target.reason || target.detail || target.message || "").trim();
  const cleanRaw = stripJsonBlobs(raw);
  if (!cleanRaw && !/not[_ -]?found/i.test(raw)) {
    if (status === "error" || status === "failed") return "No response details recorded";
    if (status === "deferred") return "Waiting for next sync";
    if (status === "skipped") return "Skipped";
    return "";
  }
  if (/no matching item/i.test(raw)) return "Not in library";
  if (/\b401\b|unauthori[sz]ed|invalid (?:api key|token)|expired (?:access |refresh )?token|token expired/i.test(raw)) return "Sign-in expired";
  if (/\b403\b|forbidden|permission denied/i.test(raw)) return "Access denied";
  if (/\b429\b|rate.limit|too many requests/i.test(raw)) return "Temporarily rate-limited";
  if (/econnrefused|enotfound|econnreset|etimedout|timed? ?out|unreachable|offline|fetch failed|\b50[234]\b/i.test(raw)) return "Didn’t respond";
  if (/dismissed.*not_found|does not have this show/i.test(raw)) return "Ignored — not on Trakt";
  if (/^dismissed by user$/i.test(cleanRaw)) return "Dismissed";
  if (/^held simkl write cancelled$/i.test(cleanRaw)) return "Cancelled";
  if (/not[_ -]?found|could not match this (?:item|title)/i.test(raw)) return "Not found";
  if (/preserved newer local state/i.test(raw)) return "Already had a newer watch state";
  if (/does not support alternate episode orders|could not verify this episode's alternate numbering/i.test(raw)) {
    return "Skipped (alternate episode order)";
  }
  if (/historical sync policy|historical .* sync disabled/i.test(raw)) return "Skipped (older watch setting)";
  if (/needs a (?:verified media identity|trakt, imdb)/i.test(raw)) return "Missing title match";
  if (/already (?:matching|confirmed|watched|marked)/i.test(raw)) return "Already up to date";
  if (status === "success" && (/^200\s*ok$/i.test(cleanRaw) || /^marked (?:watched|unwatched|played|unplayed) on /i.test(cleanRaw))) {
    return "";
  }
  return cleanRaw;
}

export function hasSimklEpisodeOrderSkip(entry = {}) {
  return Array.isArray(entry?.targetStates) && entry.targetStates.some(({ target, status, detail, reason }) => {
    const text = detail || reason || "";
    return String(target || "").toLowerCase() === "simkl"
      && String(status || "").toLowerCase() === "skipped"
      && /^Simkl (?:does not support alternate episode orders|could not verify this episode's alternate numbering)\b/i.test(text);
  });
}

function padTwo(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? String(n).padStart(2, "0") : "";
}

export function extractShowAndEpisode(entry = {}) {
  const debug = entry.rawPayloadDebug || {};
  const mediaType = String(entry.mediaType || entry.media_type || "").trim().toLowerCase();
  const title = String(entry.title || "").trim();
  const titleCoord = title.match(/\bS(\d{1,3})E(\d{1,3})\b/i);
  const detailCoord = String(entry.details || "").match(/\(\s*S(\d{1,3})E(\d{1,3})\s*\)/i);
  const rawSeason = debug.season ?? debug.media?.season ?? entry.season ?? titleCoord?.[1] ?? detailCoord?.[1];
  const rawEpisode = debug.episode ?? debug.media?.episode ?? entry.episode ?? titleCoord?.[2] ?? detailCoord?.[2];
  const season = Number.isInteger(Number(rawSeason)) && rawSeason !== "" && rawSeason != null ? Number(rawSeason) : null;
  const episode = Number.isInteger(Number(rawEpisode)) && rawEpisode !== "" && rawEpisode != null ? Number(rawEpisode) : null;
  const episodeCode = season != null && episode != null ? `S${padTwo(season)}E${padTwo(episode)}` : "";
  const explicitShow = String(debug.showTitle || debug.show_title || entry.showTitle || entry.show_title || "").trim();
  const parsedShow = mediaType === "episode" || episodeCode ? showTitleFrom(title) : "";
  const showTitle = explicitShow || (parsedShow && parsedShow !== "Unknown Show" ? parsedShow : "");
  return { showTitle, episodeCode, season, episode };
}

const DVD_ORDER_WARNING_RE = /DVD order mapping warning:\s*([a-z0-9_-]+) cannot safely match TVDB episode (\d+)\s*\(S(\d+)E(\d+)\)(?::\s*(.*))?/i;

export function describeDvdOrderWarning(details = "") {
  const match = DVD_ORDER_WARNING_RE.exec(String(details || "").trim());
  if (!match) return null;
  const provider = match[1].toLowerCase();
  const app = plainProviderLabel(provider);
  const episodeId = match[2];
  const episodeCode = `S${padTwo(match[3])}E${padTwo(match[4])}`;
  const reason = String(match[5] || "").trim();

  if (/multiple episodes .* share the same TVDB/i.test(reason)) {
    return {
      provider,
      episodeId,
      episodeCode,
      summary: `${app} has more than one episode matching ${episodeCode} (TVDB #${episodeId}). Fix or remove the duplicate in ${app}, then dismiss.`,
      cardMessage: `${app} has multiple episodes with the same TVDB ID. Check ${app} for duplicate or misidentified files, then dismiss or retry.`,
    };
  }
  if (/no episode with an exact matching TVDB/i.test(reason)) {
    return {
      provider,
      episodeId,
      episodeCode,
      summary: `${app} has no episode with TVDB ID #${episodeId} for ${episodeCode}. Refresh metadata in ${app} or open Episode order.`,
      cardMessage: `${app} couldn’t find an episode with the matching TVDB ID. Refresh metadata in ${app} or open Episode order.`,
    };
  }
  if (/spans multiple episodes/i.test(reason)) {
    return {
      provider,
      episodeId,
      episodeCode,
      summary: `${app} matched a multi-episode file for ${episodeCode}, so Plekt skipped updating it.`,
      cardMessage: `${app} combines this episode into a multi-episode file, so Plekt can’t safely update just one episode.`,
    };
  }
  if (/no unique, single-episode exact TVDB-id match/i.test(reason)) {
    return {
      provider,
      episodeId,
      episodeCode,
      summary: `${app} couldn’t find a single unique match for ${episodeCode} using DVD order. Check ${app} for duplicate or missing TVDB episode metadata, or open Episode order.`,
      cardMessage: `${app} couldn’t find a single unique episode for this DVD order match. Check ${app} for duplicate or missing TVDB episode metadata, or open Episode order.`,
    };
  }
  return {
    provider,
    episodeId,
    episodeCode,
    summary: `${app} couldn’t match ${episodeCode} using DVD order. Link it to the aired episode.`,
    cardMessage: `${app} couldn’t match using DVD order. Open Episode order and link the missing episode to its aired episode.`,
  };
}

export function plainActivitySummary(entry = {}, targets = []) {
  let raw = String(entry.details || "").trim();
  if (!raw) return "";

  raw = raw.replace(/^Retry of queued watch \d+:\s*/i, "");

  const dvdWarning = describeDvdOrderWarning(raw);
  if (dvdWarning) return dvdWarning.summary;
  if (/^DVD order mapping warning:/i.test(raw)) {
    return "Couldn’t match this episode using DVD order. Link it to the aired episode.";
  }

  if (hasSimklEpisodeOrderSkip(entry) && /(?:Plex & )?Simkl skipped by the historical sync policy/i.test(raw)) {
    const orderSkip = "Simkl skipped because of episode numbering";
    return raw.replace(/(?:Plex & )?Simkl skipped by the historical sync policy/i, (note) =>
      note.startsWith("Plex") ? `Plex skipped by the historical sync policy. ${orderSkip}` : orderSkip);
  }

  if (/looks like a mass false-unwatch burst/i.test(raw)) {
    return "Paused — too many unwatches at once (safety check).";
  }

  const ignoredUser = raw.match(/Webhook ignored because (\w+) user did not match configured user/i);
  if (ignoredUser) {
    return `Ignored — watched by a different ${plainProviderLabel(ignoredUser[1])} user.`;
  }

  if (/^Settings Import Watched Status:/i.test(raw)) {
    return "Imported into Plekt.";
  }

  const sotMatch = raw.match(/^Settings Set Plekt as Source of Truth:\s*(.*)$/i);
  if (sotMatch) {
    const remainder = sotMatch[1].trim();
    if (/^Synced to no targets;\s*no match on /i.test(remainder)) {
      return targets.some((t) => /no matching item/i.test(t.reason || ""))
        ? "Full Sync · Not in connected libraries."
        : `Full Sync · ${remainder.replace(/^Synced to no targets;\s*no match on\s*/i, "Not found on ")}`;
    }
    const newerMatch = remainder.match(/^skipped\s+([^(]+?)(?:\s*\([^)]+\))?\s*\([^)]*preserved newer local state/i);
    if (newerMatch) {
      return `Full Sync · Skipped on ${newerMatch[1].trim()} (already had a newer watch state).`;
    }
    if (/^Successfully synced/i.test(remainder)) {
      return targets.length ? "" : "Full Sync · Synced.";
    }
    return `Full Sync · ${remainder}`;
  }

  if (/^No enabled sync destinations/i.test(raw)) {
    return "No other apps needed updating.";
  }
  if (/^Issue dismissed by user\.?$/i.test(raw)) {
    return "Dismissed.";
  }

  if (targets.length > 0) {
    if (/^Successfully synced(?: resume progress)? to [^;]+$/i.test(raw)) return "";
    if (/^Trakt marked watched in a grouped history request\.?$/i.test(raw)) return "";
    if (/^Synced to no targets;\s*no match on /i.test(raw) && targets.some((t) => /no matching item/i.test(t.reason || ""))) {
      return "";
    }
  }

  return stripJsonBlobs(raw);
}

export function plainDiagnosis(target = {}, details = "") {
  const reason = String(target.reason || target.detail || details || "").trim();
  const provider = String(target.provider || target.target || "").trim().toLowerCase();
  const name = target.displayLabel || plainProviderLabel(provider);
  const tracker = TRACKER_PROVIDERS.has(provider);
  const href = tracker ? "/settings/connections" : "/settings/media-servers";

  if (/\b401\b|unauthori[sz]ed|invalid (?:api key|token)|expired (?:access |refresh )?token|token expired/i.test(reason)) {
    return {
      cause: "login",
      heading: `${name} sign-in expired`,
      message: tracker
        ? `Reconnect ${name} in Connections and approve access, then retry.`
        : `Update the sign-in details for ${name} in Media Servers, test the connection, then retry.`,
      href,
      label: `Reconnect ${name}`,
    };
  }
  if (/\b403\b|forbidden|permission denied/i.test(reason)) {
    return {
      cause: "permission",
      heading: `${name} denied access`,
      message: `Ask the account owner to allow watch-history updates on ${name}, then reconnect.`,
      href,
      label: "Check access",
    };
  }
  if (/\b429\b|rate.limit|too many requests/i.test(reason)) {
    return {
      cause: "limit",
      heading: `${name} temporarily limited requests`,
      message: "Wait a moment for the rate limit to reset before retrying.",
    };
  }
  if (/econnrefused|enotfound|econnreset|etimedout|timed? ?out|unreachable|offline|fetch failed|\b50[234]\b/i.test(reason)) {
    return {
      cause: "offline",
      heading: `${name} isn’t responding`,
      message: tracker
        ? `Check that ${name} is reachable, then retry.`
        : `Open Media Servers and test ${name}, or check that it’s running, then retry.`,
      href,
      label: tracker ? "Check connection" : "Test connection",
    };
  }
  if (/ambiguous|no match|wrong (?:title|episode)|identity|not found in (?:trakt|simkl)/i.test(reason)) {
    return {
      cause: "match",
      heading: `Title mismatch on ${name}`,
      message: "Open Full Sync and compare the title, year, and episode number before retrying.",
      href: "/settings/sync#sync-tools-full-sync",
      label: "Review in Full Sync",
    };
  }
  return {
    cause: "unknown",
    heading: `${name} update failed`,
    message: "Review the error below and retry, or dismiss if the change is already there.",
  };
}

export function beginButtonBusy(button, busyLabel = "") {
  if (!button) return () => {};
  const prevDisabled = Boolean(button.disabled);
  const prevText = button.textContent;
  const hadBusyAttr = typeof button.hasAttribute === "function" ? button.hasAttribute("aria-busy") : false;
  const prevBusyAttr = hadBusyAttr && typeof button.getAttribute === "function" ? button.getAttribute("aria-busy") : null;
  button.disabled = true;
  if (typeof button.setAttribute === "function") button.setAttribute("aria-busy", "true");
  if (busyLabel) button.textContent = busyLabel;
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (button.isConnected === false) return;
    if (typeof button.removeAttribute === "function") {
      if (hadBusyAttr && prevBusyAttr != null && typeof button.setAttribute === "function") {
        button.setAttribute("aria-busy", prevBusyAttr);
      } else {
        button.removeAttribute("aria-busy");
      }
    }
    if (busyLabel && typeof prevText === "string") button.textContent = prevText;
    button.disabled = prevDisabled;
  };
}
