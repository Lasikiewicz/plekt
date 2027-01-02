import { db } from "../db.js";
import { isUpNextMirrorOn } from "./connectionConfig.js";
import { createDroppedTitleFilter } from "./droppedTitles.js";
import { getPlaystateForMediaSync } from "./dataRepo.js";
import { createUpNextDismissalFilter } from "./upNextDismissals.js";
import { normalizeUpNextCandidate, upNextIdentityAliases, upNextSlug } from "./upNextIdentity.js";
import { personalTitlePart } from "./personalTitleKey.js";
import { upNextMirrorInactiveReason } from "./upNextMirror.js";
import { isPlektPrimaryUpNextFeed } from "./upNextRepository.js";

export const UP_NEXT_RAIL_OUTCOMES = Object.freeze([
  "matched",
  "corrected",
  "protected",
  "unavailable",
  "unsupported",
  "conflict",
  "failed",
  "unverified",
]);

export const UP_NEXT_RAIL_OUTCOME_LABELS = Object.freeze({
  matched: "Matched",
  corrected: "Corrected",
  protected: "Protected",
  unavailable: "Unavailable",
  unsupported: "Unsupported",
  conflict: "Conflict",
  failed: "Failed",
  unverified: "Unverified",
});

function text(value = "") {
  return String(value ?? "").trim();
}

function intOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function emptyOutcomeCounts() {
  return Object.fromEntries(UP_NEXT_RAIL_OUTCOMES.map((outcome) => [outcome, 0]));
}

function normalizeOutcome(raw) {
  const value = text(raw).toLowerCase();
  return UP_NEXT_RAIL_OUTCOMES.includes(value) ? value : "unverified";
}

const selectWatchedSeasonsByShowStmt = db.prepare(`
  SELECT season, tmdb_id, tvdb_id, imdb_id
    FROM watch_history
   WHERE media_type = 'episode'
     AND COALESCE(sync_action, 'watched') = 'watched'
     AND show_title_lower = ?
     AND season IS NOT NULL
`);

function maxWatchedSeasonForShow(candidate = {}, matchingShow = null) {
  const showTitle = text(matchingShow?.title || candidate.show_title || candidate.title).toLowerCase();
  if (!showTitle) return 0;
  try {
    const rows = selectWatchedSeasonsByShowStmt.all(showTitle);
    let maxSeason = 0;
    for (const row of rows) {
      const s = Number(row?.season);
      if (Number.isInteger(s) && s > maxSeason) maxSeason = s;
    }
    return maxSeason;
  } catch {
    return 0;
  }
}

function showTitleSlug(value = "") {
  return personalTitlePart(text(value).replace(/\(\d{4}\)/g, ""), upNextSlug);
}

function itemCoordinate(item = {}) {
  const season = intOrNull(item.season ?? item.season_number ?? item.seasonNumber ?? item.ParentIndexNumber ?? item.parentIndex);
  const episode = intOrNull(item.episode ?? item.episode_number ?? item.episodeNumber ?? item.IndexNumber ?? item.index);
  if (season === null || season < 0 || episode === null || episode <= 0) return null;
  return { season, episode };
}

function episodeCode(season, episode) {
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode <= 0) return "";
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function targetIdsFor(item = {}, provider = "") {
  const providerItems = item.provider_items || item.providerItems || {};
  const fromMap = provider && Array.isArray(providerItems[provider]) ? providerItems[provider] : [];
  const sourceProvider = text(item.provider || item.source).toLowerCase();
  const directSelf = !provider || sourceProvider === provider ? [item.provider_item_id, item.providerItemId] : [];
  return [...new Set([
    ...fromMap,
    ...directSelf,
    ...(Array.isArray(item.target_item_ids) ? item.target_item_ids : []),
    ...(Array.isArray(item.targetItemIds) ? item.targetItemIds : []),
  ].map((value) => text(value)).filter(Boolean))];
}

function candidateForProvider(provider, feedKind, raw = {}) {
  if (provider === "silo") {
    const item = raw?.item && typeof raw.item === "object" ? { ...raw.item, ...raw } : raw;
    const id = text(item.provider_item_id || item.content_id || item.contentId || item.media_item_id || item.id);
    const mediaType = text(item.media_type || item.type || item.kind).toLowerCase() === "movie" ? "movie" : "episode";
    const showTitle = text(item.show_title || item.series_title || item.series_name || item.show_name || item.seriesName || item.SeriesName);
    const title = text(item.title || item.name) || showTitle || "Untitled";
    const coord = itemCoordinate(item);
    const ids = item.provider_ids || item.providerIds || {};
    const showIds = item.series_provider_ids || item.seriesIds || item.show_ids || {};
    const positionSec = Number(item.position_seconds ?? item.user_data?.position_seconds ?? 0);
    const positionMs = Number.isFinite(Number(item.position_ms))
      ? Math.max(0, Math.round(Number(item.position_ms)))
      : (Number.isFinite(positionSec) && positionSec > 0 ? Math.round(positionSec * 1000) : 0);
    return {
      provider: "silo",
      feed_kind: feedKind || "resume",
      provider_item_id: id,
      media_type: mediaType,
      title: mediaType === "episode" && showTitle && coord ? `${showTitle} - ${episodeCode(coord.season, coord.episode)}` : title,
      show_title: showTitle || (mediaType === "episode" ? title.split(" - S")[0].trim() : ""),
      episode_title: text(item.episode_title || (mediaType === "episode" ? item.name || item.title : "")),
      season: coord?.season ?? null,
      episode: coord?.episode ?? null,
      show_imdb_id: text(item.show_imdb_id || showIds.imdb || showIds.Imdb),
      show_tmdb_id: text(item.show_tmdb_id || showIds.tmdb || showIds.Tmdb),
      show_tvdb_id: text(item.show_tvdb_id || showIds.tvdb || showIds.Tvdb),
      episode_imdb_id: text(item.episode_imdb_id || ids.imdb || ids.Imdb),
      episode_tmdb_id: text(item.episode_tmdb_id || ids.tmdb || ids.Tmdb),
      episode_tvdb_id: text(item.episode_tvdb_id || ids.tvdb || ids.Tvdb),
      position_ms: positionMs,
      playback_position_known: positionMs > 0,
      provider_items: id ? { silo: [id] } : {},
    };
  }
  return normalizeUpNextCandidate({ ...raw, provider, feed_kind: feedKind });
}

function buildFeedIndex(provider, feed = null) {
  const status = text(feed?.status || (feed ? "succeeded" : "missing")).toLowerCase();
  const ok = status === "succeeded";
  const rawItems = ok && Array.isArray(feed?.items) ? feed.items : [];
  const items = rawItems.map((raw, index) => ({
    rank: index + 1,
    candidate: candidateForProvider(provider, feed?.feed_kind || feed?.feedKind || "resume", raw),
  }));
  const byId = new Map();
  const byAlias = new Map();
  const byShowSlug = new Map();
  for (const entry of items) {
    const id = text(entry.candidate.provider_item_id);
    if (id && !byId.has(id)) byId.set(id, entry);
    for (const alias of upNextIdentityAliases(entry.candidate)) {
      if (!byAlias.has(alias)) byAlias.set(alias, []);
      byAlias.get(alias).push(entry);
    }
    const slug = showTitleSlug(entry.candidate.show_title || entry.candidate.title);
    if (slug) {
      if (!byShowSlug.has(slug)) byShowSlug.set(slug, []);
      byShowSlug.get(slug).push(entry);
    }
  }
  return { status, ok, items, byId, byAlias, byShowSlug };
}

function sameShow(left = {}, right = {}) {
  const shared = ["imdb", "tmdb", "tvdb"]
    .map((kind) => [text(left[`show_${kind}_id`] || left[`show${kind[0].toUpperCase()}${kind.slice(1)}Id`]), text(right[`show_${kind}_id`] || right[`show${kind[0].toUpperCase()}${kind.slice(1)}Id`])])
    .filter(([a, b]) => a && b);
  if (shared.length) return shared.every(([a, b]) => a.toLowerCase() === b.toLowerCase());
  const leftSlug = showTitleSlug(left.show_title || left.showTitle || left.title);
  const rightSlug = showTitleSlug(right.show_title || right.showTitle || right.title);
  return Boolean(leftSlug && rightSlug && leftSlug === rightSlug);
}

function sameEpisodeCoordinate(left = {}, right = {}) {
  const lc = itemCoordinate(left);
  const rc = itemCoordinate(right);
  return Boolean(lc && rc && lc.season === rc.season && lc.episode === rc.episode);
}

function matchDesiredEntriesInIndex(desiredItem, index, provider) {
  if (!index?.ok) return [];
  const ids = targetIdsFor(desiredItem, provider);
  const matched = [];
  const seen = new Set();
  for (const id of ids) {
    const entry = index.byId.get(id);
    if (entry && !seen.has(entry.candidate.provider_item_id)) {
      seen.add(entry.candidate.provider_item_id);
      matched.push(entry);
    }
  }
  const normalizedDesired = normalizeUpNextCandidate(desiredItem);
  for (const alias of upNextIdentityAliases(normalizedDesired)) {
    for (const entry of index.byAlias.get(alias) || []) {
      const id = text(entry.candidate.provider_item_id);
      if (id && !seen.has(id) && sameShow(normalizedDesired, entry.candidate)
        && (normalizedDesired.media_type !== "episode" || sameEpisodeCoordinate(normalizedDesired, entry.candidate))) {
        seen.add(id);
        matched.push(entry);
      }
    }
  }
  if (!matched.length && normalizedDesired.media_type === "episode") {
    const slug = showTitleSlug(normalizedDesired.show_title || normalizedDesired.title);
    for (const entry of index.byShowSlug.get(slug) || []) {
      const id = text(entry.candidate.provider_item_id);
      if (id && !seen.has(id) && sameShow(normalizedDesired, entry.candidate) && sameEpisodeCoordinate(normalizedDesired, entry.candidate)) {
        seen.add(id);
        matched.push(entry);
      }
    }
  }
  return matched.sort((a, b) => a.rank - b.rank);
}

function findOtherEpisodeForShow(desiredItem, index) {
  if (!index?.ok || desiredItem.media_type !== "episode") return null;
  const slug = showTitleSlug(desiredItem.show_title || desiredItem.title);
  const candidates = slug ? (index.byShowSlug.get(slug) || []) : index.items;
  return candidates.find((entry) => (
    sameShow(desiredItem, entry.candidate) && !sameEpisodeCoordinate(desiredItem, entry.candidate)
  )) || null;
}

function expectedIdsSnapshot(item = {}) {
  return {
    imdb: text(item.episode_imdb_id || item.imdb_id) || null,
    tmdb: text(item.episode_tmdb_id || item.tmdb_id) || null,
    tvdb: text(item.episode_tvdb_id || item.tvdb_id) || null,
  };
}

function expectedSummary(item = {}, rank = null, exclusionReason = null) {
  const coord = itemCoordinate(item);
  return {
    present: !exclusionReason,
    media_type: text(item.media_type || item.mediaType) || "episode",
    title: text(item.title || item.show_title || "Untitled"),
    show_title: text(item.show_title || item.showTitle) || null,
    season: coord?.season ?? null,
    episode: coord?.episode ?? null,
    episode_ids: expectedIdsSnapshot(item),
    rank,
    position_ms: Number(item.position_ms ?? item.positionMs ?? 0) || 0,
    ...(exclusionReason ? { exclusion_reason: exclusionReason } : {}),
  };
}

function observedSummary(matches = [], { otherEpisode = null, verified = true } = {}) {
  if (!verified) {
    return {
      present: null,
      media_type: null,
      title: null,
      show_title: null,
      season: null,
      episode: null,
      episode_ids: null,
      rank: null,
      position_ms: null,
    };
  }
  const primary = matches[0] || null;
  if (!primary) {
    return {
      present: false,
      media_type: null,
      title: null,
      show_title: null,
      season: null,
      episode: null,
      episode_ids: null,
      rank: null,
      position_ms: null,
      ...(otherEpisode ? {
        substitute_on_rail: {
          provider_item_id: text(otherEpisode.candidate.provider_item_id),
          title: text(otherEpisode.candidate.title),
          season: otherEpisode.candidate.season ?? null,
          episode: otherEpisode.candidate.episode ?? null,
          rank: otherEpisode.rank,
        },
      } : {}),
    };
  }
  return {
    present: true,
    media_type: primary.candidate.media_type || "episode",
    title: text(primary.candidate.title),
    show_title: text(primary.candidate.show_title) || null,
    season: primary.candidate.season ?? null,
    episode: primary.candidate.episode ?? null,
    episode_ids: expectedIdsSnapshot(primary.candidate),
    rank: primary.rank,
    position_ms: Number(primary.candidate.position_ms || 0) || 0,
  };
}

function findMatchingRailResult(item, targetIds, railResults = []) {
  const idSet = new Set(targetIds);
  const itemKey = text(item.id || item.media_key);
  return railResults.find((result) => {
    if (!result) return false;
    if (itemKey && text(result.item_key) === itemKey) return true;
    const resultIds = targetIdsFor(result);
    if (resultIds.some((id) => idSet.has(id))) return true;
    return text(result.title) && text(result.title) === text(item.title);
  }) || null;
}

function findMatchingUnresolved(item, unresolved = []) {
  const itemKey = text(item.id || item.media_key);
  const title = text(item.title || item.show_title);
  return unresolved.find((entry) => (
    (itemKey && text(entry.item_key) === itemKey)
    || (title && text(entry.title) === title)
  )) || null;
}

function findMatchingProgress(item, progress = []) {
  const itemKey = text(item.media_key || item.id);
  const title = text(item.title || item.show_title);
  return progress.find((entry) => (
    (itemKey && text(entry.id) === itemKey)
    || (title && text(entry.title) === title)
  )) || null;
}

function inferOutcomeFromReason(reason = "", status = "") {
  const lower = text(reason).toLowerCase();
  if (status === "unverified") return "unverified";
  if (status === "refreshed") return "corrected";
  if (status === "partial") return "failed";
  if (status === "failed") {
    if (lower.includes("could not be read")
      || lower.includes("series lookup failed")
      || lower.includes("could not verify")
      || lower.includes("queue changed while preparing")
      || lower.includes("stale")) {
      return "unverified";
    }
    return "failed";
  }
  if (lower.includes("already shown")) return "matched";
  if (lower.includes("genuine resume") || lower.includes("resume progress") || lower.includes("completed view newer")) return "protected";
  if (lower.includes("not found in the provider library")
    || lower.includes("not returned by its series inventory")
    || lower.includes("outside monitored")
    || lower.includes("no libraries selected")) {
    return "unavailable";
  }
  if (lower.includes("ids or numbering disagree")
    || lower.includes("another copy of the target is watched")
    || lower.includes("already watched in")
    || lower.includes("has the preceding episode as unwatched")
    || lower.includes("immediately preceding episode is not watched")
    || lower.includes("no usable season and episode")) {
    return "conflict";
  }
  if (lower.includes("queue or watched predecessor changed")
    || lower.includes("connection changed")
    || lower.includes("could not be read")
    || lower.includes("readback")) {
    return "unverified";
  }
  return "unsupported";
}

function evaluateExpectedItem({
  provider,
  item,
  rank,
  baselineIndex,
  observedIndex,
  observedVerified,
  feedFailureReason,
  targetEntry,
  unresolvedEntry,
  railResult,
  progressEntry,
  otherEpisodeOnRail,
  isMirrorOrder,
}) {
  const baseMatches = matchDesiredEntriesInIndex(item, baselineIndex, provider);
  const obsMatches = observedVerified ? matchDesiredEntriesInIndex(item, observedIndex, provider) : [];
  const targetIds = [...new Set([
    ...targetIdsFor(item, provider),
    ...(targetEntry?.providerItemId ? [text(targetEntry.providerItemId)] : []),
    ...targetIdsFor(railResult || {}),
  ].filter(Boolean))];
  const baselineCopyIds = baseMatches.map((entry) => entry.candidate.provider_item_id);
  const observedCopyIds = obsMatches.map((entry) => entry.candidate.provider_item_id);
  const predecessorIds = Array.isArray(railResult?.predecessor_item_ids)
    ? railResult.predecessor_item_ids
    : (railResult?.predecessor_item_id ? [railResult.predecessor_item_id] : []);
  const affectedCopies = {
    target_ids: targetIds,
    baseline_copy_ids: baselineCopyIds,
    observed_copy_ids: observedCopyIds,
    predecessor_ids: predecessorIds,
    duplicate_copies_on_rail: observedCopyIds.length > 1,
  };
  const expected = expectedSummary(item, rank);
  const observed = observedSummary(obsMatches, { otherEpisode: otherEpisodeOnRail, verified: observedVerified });

  // 1. Feed / readback missing or stale
  if (feedFailureReason || !observedVerified) {
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: railResult?.write_accepted ? "refresh_rail" : "none",
      outcome: "unverified",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.unverified,
      reason: feedFailureReason || railResult?.reason || `Reliable ${provider} rail evidence is missing or stale.`,
    };
  }

  // 2. Provider has no write-level rail push (e.g. Silo read-only comparison)
  if (provider === "silo") {
    if (obsMatches.length > 0) {
      return {
        check_kind: "expected",
        provider,
        title: expected.title,
        expected,
        observed,
        affected_copies: affectedCopies,
        action: "none",
        outcome: "matched",
        outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.matched,
        reason: "Silo Continue Watching shows the expected episode.",
      };
    }
    if (otherEpisodeOnRail) {
      return {
        check_kind: "expected",
        provider,
        title: expected.title,
        expected,
        observed,
        affected_copies: affectedCopies,
        action: "none",
        outcome: "conflict",
        outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.conflict,
        reason: `Plekt expects ${episodeCode(expected.season, expected.episode)}, while Silo Continue Watching shows ${episodeCode(otherEpisodeOnRail.candidate.season, otherEpisodeOnRail.candidate.episode)}.`,
      };
    }
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: "none",
      outcome: "unsupported",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.unsupported,
      reason: "Silo calculates its own Continue Watching rail and has no Plekt rail-push API.",
    };
  }

  // 3. Unresolved library target
  if (unresolvedEntry) {
    const outcome = unresolvedEntry.lookup_failed ? "unverified" : normalizeOutcome(unresolvedEntry.outcome || (unresolvedEntry.status === "failed" ? "unverified" : "unavailable"));
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: "none",
      outcome,
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
      reason: unresolvedEntry.reason,
    };
  }

  // 4. Rail refresh / verification outcome
  if (railResult) {
    if (railResult.verification?.outcome) {
      const outcome = normalizeOutcome(railResult.status === "partial" ? "failed" : railResult.verification.outcome);
      return {
        check_kind: "expected",
        provider,
        title: expected.title,
        expected,
        observed,
        affected_copies: affectedCopies,
        action: railResult.write_accepted ? (isMirrorOrder ? "reorder_rail" : "refresh_rail") : "none",
        outcome,
        outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
        reason: railResult.reason || railResult.verification.reason || `Rail refresh ${outcome}.`,
      };
    }
    const outcome = normalizeOutcome(railResult.outcome_hint || inferOutcomeFromReason(railResult.reason, railResult.status));
    const reasonWithConflict = outcome === "unsupported" && otherEpisodeOnRail
      ? `${railResult.reason} ${provider} currently lists ${episodeCode(otherEpisodeOnRail.candidate.season, otherEpisodeOnRail.candidate.episode)} for this show instead.`
      : (railResult.reason || "No change needed.");
    const finalOutcome = outcome === "unsupported" && otherEpisodeOnRail && expected.season === 1 && expected.episode === 1
      ? "conflict"
      : outcome;
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: railResult.write_accepted ? (isMirrorOrder ? "reorder_rail" : "refresh_rail") : "none",
      outcome: finalOutcome,
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[finalOutcome],
      reason: reasonWithConflict,
    };
  }

  // 5. Genuine resume / movie progress propagation
  const targetState = (Array.isArray(progressEntry?.targetStates) ? progressEntry.targetStates : [])
    .find((state) => state?.target === provider);
  if (targetState) {
    if (targetState.verification?.outcome) {
      const outcome = normalizeOutcome(targetState.verification.outcome);
      return {
        check_kind: "expected",
        provider,
        title: expected.title,
        expected,
        observed,
        affected_copies: affectedCopies,
        action: "sync_progress",
        outcome,
        outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
        reason: targetState.verification.reason || (outcome === "corrected" ? `Resume progress confirmed on ${provider}.` : `Resume sync ${outcome}.`),
      };
    }
    if (["failed", "error", "rejected"].includes(targetState.status)) {
      return {
        check_kind: "expected",
        provider,
        title: expected.title,
        expected,
        observed,
        affected_copies: affectedCopies,
        action: "sync_progress",
        outcome: "failed",
        outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.failed,
        reason: targetState.detail || progressEntry?.details || `${provider} rejected the resume progress write.`,
      };
    }
    if (targetState.status === "skipped") {
      const outcome = inferOutcomeFromReason(targetState.detail || progressEntry?.details, "skipped");
      return {
        check_kind: "expected",
        provider,
        title: expected.title,
        expected,
        observed,
        affected_copies: affectedCopies,
        action: "none",
        outcome,
        outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
        reason: targetState.detail || progressEntry?.details || `Genuine playback progress preserved on ${provider}.`,
      };
    }
  }

  if (progressEntry?.status === "skipped") {
    const isProtected = /already holds this resume position|newer/i.test(progressEntry.details || "")
      || Number(expected.position_ms || 0) > 0;
    const outcome = isProtected && obsMatches.length > 0 ? "matched" : (isProtected ? "protected" : "unsupported");
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: "none",
      outcome,
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
      reason: progressEntry.details || `Genuine playback progress preserved on ${provider}.`,
    };
  }

  // 6. Read-only / Mirror-omitted visible item
  if (obsMatches.length > 0) {
    const isGenuineResume = Number(expected.position_ms || 0) > 0 || Number(obsMatches[0]?.candidate?.position_ms || 0) > 0;
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: "none",
      outcome: isGenuineResume ? "protected" : "matched",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[isGenuineResume ? "protected" : "matched"],
      reason: isGenuineResume
        ? `Genuine playback progress on ${provider} was preserved.`
        : `Fresh evidence confirms ${expected.title} is on ${provider}'s native rail.`,
    };
  }

  if (otherEpisodeOnRail) {
    return {
      check_kind: "expected",
      provider,
      title: expected.title,
      expected,
      observed,
      affected_copies: affectedCopies,
      action: "none",
      outcome: "conflict",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.conflict,
      reason: `Plekt expects ${episodeCode(expected.season, expected.episode)}, while ${provider} lists ${episodeCode(otherEpisodeOnRail.candidate.season, otherEpisodeOnRail.candidate.episode)}.`,
    };
  }

  return {
    check_kind: "expected",
    provider,
    title: expected.title,
    expected,
    observed,
    affected_copies: affectedCopies,
    action: "none",
    outcome: expected.media_type === "movie" ? "unsupported" : "unverified",
    outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[expected.media_type === "movie" ? "unsupported" : "unverified"],
    reason: expected.media_type === "movie"
      ? `${provider} only lists movies on Continue Watching when they have a genuine resume position.`
      : `Could not confirm why ${expected.title} is absent from ${provider}'s rail.`,
  };
}

function classifyExclusion({
  provider,
  candidate,
  mirrorHide = null,
  desiredItems = [],
  mirrorEnabled = false, mirrorWaiting = false,
  dismissalFilter = null,
  droppedFilter = null,
  lookupPlaystate = getPlaystateForMediaSync,
  cachedShows = [],
}) {
  if (mirrorHide) {
    if (mirrorHide.verification?.outcome) {
      const outcome = normalizeOutcome(mirrorHide.verification.outcome);
      return {
        outcome,
        action: "hide_mirror",
        exclusionReason: mirrorHide.reason || "mirror_hide",
        reason: outcome === "corrected"
          ? `Mirror hid "${candidate.title}" (${mirrorHide.reason || "excluded"}) and fresh readback confirmed removal from ${provider}.`
          : (mirrorHide.reason || `Mirror hide ${outcome}.`),
      };
    }
    const outcome = mirrorHide.status === "hidden"
      ? "corrected"
      : mirrorHide.status === "unverified"
        ? "unverified"
        : mirrorHide.status === "skipped"
          ? (candidate.position_ms > 0 ? "protected" : "unsupported")
          : "failed";
    return {
      outcome,
      action: "hide_mirror",
      exclusionReason: mirrorHide.reason || "mirror_hide",
      reason: mirrorHide.reason || `Mirror hide ${mirrorHide.status} on ${provider}.`,
    };
  }

  const dismissedAt = dismissalFilter?.dismissedAt ? dismissalFilter.dismissedAt(candidate) : null;
  if (dismissedAt) {
    const scopeLabel = candidate.season != null ? "Show/season dismissed in Plekt" : "Title dismissed in Plekt";
    const limitation = provider === "jellyfin"
      ? "Jellyfin Next Up does not support independent hides."
      : provider === "silo"
        ? "Silo calculates its own Continue Watching rail and has no Plekt hide API."
        : (mirrorEnabled
          ? (candidate.position_ms > 0
            ? "Genuine playback progress protected this dismissed item from hiding."
            : "Item remained on the rail inside the Mirror protection grace period or without Mirror hide eligibility.")
          : upNextMirrorInactiveReason(provider, mirrorWaiting));
    const outcome = provider !== "jellyfin" && provider !== "silo" && mirrorEnabled && candidate.position_ms > 0
      ? "protected"
      : "unsupported";
    return {
      outcome,
      action: "none",
      exclusionReason: "dismissed",
      reason: `${scopeLabel}; ${limitation}`,
    };
  }

  if (droppedFilter?.isDropped?.(candidate)) {
    const limitation = provider === "jellyfin"
      ? "Jellyfin Next Up does not support independent hides."
      : provider === "silo"
        ? "Silo calculates its own Continue Watching rail."
        : (mirrorEnabled ? "Mirror did not hide this dropped item." : upNextMirrorInactiveReason(provider, mirrorWaiting));
    return {
      outcome: "unsupported",
      action: "none",
      exclusionReason: "dropped",
      reason: `Title dropped by the user in Plekt; ${limitation}`,
    };
  }

  const desiredForShow = desiredItems.find((item) => item.media_type === "episode" && candidate.media_type === "episode" && sameShow(item, candidate));
  if (desiredForShow) {
    if (desiredForShow.up_next_lane === "new") {
      return {
        outcome: "unsupported",
        action: "none",
        exclusionReason: "rewatch_lane",
        reason: `Plekt tracks ${episodeCode(desiredForShow.season, desiredForShow.episode)} separately while ${provider} holds one episode per show.`,
      };
    }
    return {
      outcome: "conflict",
      action: "inspect_full_sync",
      exclusionReason: "episode_mismatch",
      reason: `Plekt expects ${episodeCode(desiredForShow.season, desiredForShow.episode)} (earlier unwatched episode), while ${provider} shows ${episodeCode(candidate.season, candidate.episode)}.`,
    };
  }

  if (candidate.media_type === "episode") {
    try {
      const playstate = lookupPlaystate?.({
        type: "episode",
        media_type: "episode",
        title: candidate.title,
        show_title: candidate.show_title,
        season: candidate.season,
        episode: candidate.episode,
        ids: {
          imdb: candidate.show_imdb_id,
          tmdb: candidate.show_tmdb_id,
          tvdb: candidate.show_tvdb_id,
        },
      });
      if (playstate?.state === "watched") {
        return {
          outcome: "conflict",
          action: "inspect_full_sync",
          exclusionReason: "watched_in_plekt",
          reason: `Plekt already marks ${candidate.title} watched, while ${provider} still lists it on its native rail.`,
        };
      }
    } catch {
      // Ignore playstate lookup errors in report classification.
    }
    const matchingShow = cachedShows.find((show) => sameShow({
      show_imdb_id: show.imdb_id,
      show_tmdb_id: show.tmdb_id,
      show_tvdb_id: show.tvdb_id,
      show_title: show.title,
    }, candidate));
    const watchedSeasons = (Array.isArray(matchingShow?.episodes) ? matchingShow.episodes : [])
      .filter((ep) => !ep?.sync_action || ep.sync_action === "watched")
      .map((ep) => Number(ep?.season))
      .filter((s) => Number.isInteger(s) && s > 0);
    const latestSeason = watchedSeasons.length
      ? Math.max(...watchedSeasons)
      : Math.max(
        Number(matchingShow?.latest_season ?? matchingShow?.max_season ?? 0),
        maxWatchedSeasonForShow(candidate, matchingShow),
      );
    if (matchingShow && Number.isInteger(candidate.season) && latestSeason > candidate.season) {
      return {
        outcome: "conflict",
        action: "inspect_full_sync",
        exclusionReason: "later_seasons_watched",
        reason: `Plekt has watched episodes in later season ${latestSeason}, while ${provider}'s selected library stops before that season.`,
      };
    }
    if (matchingShow && Number(matchingShow.total_episodes) > 0 && Number(matchingShow.episode_count) >= Number(matchingShow.total_episodes)) {
      return {
        outcome: "unsupported",
        action: "none",
        exclusionReason: "finished_show",
        reason: `Show is completed in Plekt; ${mirrorEnabled && provider !== "jellyfin" && provider !== "silo" ? "item did not qualify for Mirror hide yet." : provider === "jellyfin" || provider === "silo" ? `Mirror hides are unsupported for ${provider}.` : upNextMirrorInactiveReason(provider, mirrorWaiting)}`,
      };
    }
  }

  if (candidate.position_ms > 0) {
    return {
      outcome: "protected",
      action: "none",
      exclusionReason: "native_resume",
      reason: `${provider}-only genuine playback progress was preserved without hiding.`,
    };
  }

  return {
    outcome: "unsupported",
    action: "none",
    exclusionReason: "native_only",
    reason: provider === "silo"
      ? "Silo-only item retained because Silo calculates its own Continue Watching rail."
      : `${provider}-only item left in place (absence from Plekt's queue alone never hides native items).`,
  };
}

function buildOrderReport({
  provider,
  desiredItems = [],
  observedIndex,
  observedVerified,
  feedFailureReason = "",
  rail = null,
  mirror = null,
  mirrorEnabled = false, mirrorWaiting = false,
}) {
  const shared = [];
  for (let i = 0; i < desiredItems.length; i += 1) {
    const item = desiredItems[i];
    const matches = observedVerified ? matchDesiredEntriesInIndex(item, observedIndex, provider) : [];
    if (!matches.length) continue;
    const primary = matches[0];
    shared.push({
      title: text(item.title || item.show_title),
      season: itemCoordinate(item)?.season ?? null,
      episode: itemCoordinate(item)?.episode ?? null,
      expected_rank: i + 1,
      observed_rank: primary.rank,
      provider_item_id: primary.candidate.provider_item_id,
      copy_ids: matches.map((m) => m.candidate.provider_item_id),
      is_resume: Number(item.position_ms ?? item.positionMs ?? 0) > 0 || Number(primary.candidate.position_ms || 0) > 0,
    });
  }

  const expected = shared.map((entry, idx) => ({
    title: entry.title,
    season: entry.season,
    episode: entry.episode,
    expected_position: idx + 1,
    queue_rank: entry.expected_rank,
    provider_item_id: entry.provider_item_id,
  }));
  const observed = [...shared]
    .sort((a, b) => a.observed_rank - b.observed_rank)
    .map((entry, idx) => ({
      title: entry.title,
      season: entry.season,
      episode: entry.episode,
      observed_position: idx + 1,
      rail_rank: entry.observed_rank,
      provider_item_id: entry.provider_item_id,
    }));

  const differences = [];
  for (let i = 0; i < shared.length; i += 1) {
    const entry = shared[i];
    const outOfRelativeOrder = i > 0 && entry.observed_rank <= shared[i - 1].observed_rank;
    const rankChanged = entry.expected_rank !== entry.observed_rank;
    if (outOfRelativeOrder || rankChanged) {
      differences.push({
        title: entry.title,
        season: entry.season,
        episode: entry.episode,
        expected_rank: entry.expected_rank,
        observed_rank: entry.observed_rank,
        relative_order_broken: outOfRelativeOrder,
        provider_item_id: entry.provider_item_id,
      });
    }
  }
  const relativeBrokenCount = differences.filter((d) => d.relative_order_broken).length;
  const affectedCopies = [...new Set(shared.flatMap((entry) => entry.copy_ids))];

  if (feedFailureReason || !observedVerified) {
    return {
      provider,
      checked: false,
      outcome: "unverified",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.unverified,
      action: mirror?.orderChanged ? "reorder_rail" : "none",
      mirror_enabled: mirrorEnabled,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences,
      out_of_order_count: relativeBrokenCount,
      reason: feedFailureReason || rail?.reason || `Reliable ${provider} rail evidence is missing or stale, so display order is unverified.`,
    };
  }

  if (mirror?.orderChanged) {
    const orderVerified = rail?.verification?.order;
    const passed = orderVerified?.checked ? Boolean(orderVerified.passed) : relativeBrokenCount === 0;
    const outcome = passed ? "corrected" : "failed";
    return {
      provider,
      checked: true,
      outcome,
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
      action: "reorder_rail",
      mirror_enabled: true,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences,
      out_of_order_count: relativeBrokenCount,
      reason: passed
        ? `Mirror reordered ${provider}'s native rail and readback confirmed the relative display order.`
        : (rail?.reason || `Mirror ordering did not match on ${provider}'s native rail (${relativeBrokenCount} out-of-order item(s)).`),
    };
  }

  if (relativeBrokenCount === 0 && differences.length === 0) {
    return {
      provider,
      checked: true,
      outcome: "matched",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.matched,
      action: "none",
      mirror_enabled: mirrorEnabled,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences: [],
      out_of_order_count: 0,
      reason: shared.length
        ? `${provider} display order matches Plekt for all ${shared.length} shared item(s).`
        : `No shared items on ${provider} to compare display order.`,
    };
  }

  if (relativeBrokenCount === 0 && differences.length > 0) {
    return {
      provider,
      checked: true,
      outcome: "matched",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.matched,
      action: "none",
      mirror_enabled: mirrorEnabled,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences,
      out_of_order_count: 0,
      reason: `Relative order of shared items matches Plekt; absolute ranks differ (${differences.length} item(s)) because ${provider} also lists native-only items.`,
    };
  }

  if (provider === "silo") {
    return {
      provider,
      checked: true,
      outcome: "unsupported",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.unsupported,
      action: "none",
      mirror_enabled: false,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences,
      out_of_order_count: relativeBrokenCount,
      reason: `Display order differs for ${shared.length} shared episode(s) (${relativeBrokenCount} out of relative order); episode membership is unaffected. Silo calculates its own Continue Watching order.`,
    };
  }

  if (!mirrorEnabled) {
    return {
      provider,
      checked: true,
      outcome: "unsupported",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.unsupported,
      action: "none",
      mirror_enabled: false,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences,
      out_of_order_count: relativeBrokenCount,
      reason: `Display order differs (${relativeBrokenCount} out of relative order); episode membership is unaffected. ${upNextMirrorInactiveReason(provider, mirrorWaiting, "ordering is")}`,
    };
  }

  const allResumeDiff = differences.filter((d) => d.relative_order_broken).every((d) => shared.find((s) => s.provider_item_id === d.provider_item_id)?.is_resume);
  if (allResumeDiff) {
    return {
      provider,
      checked: true,
      outcome: "protected",
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.protected,
      action: "none",
      mirror_enabled: true,
      expected,
      observed,
      affected_copies: affectedCopies,
      differences,
      out_of_order_count: relativeBrokenCount,
      reason: `${provider} keeps its own display order for genuine resume items; episode membership is unaffected.`,
    };
  }

  return {
    provider,
    checked: true,
    outcome: "failed",
    outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS.failed,
    action: "none",
    mirror_enabled: true,
    expected,
    observed,
    affected_copies: affectedCopies,
    differences,
    out_of_order_count: relativeBrokenCount,
    reason: `Display order on ${provider} differs (${relativeBrokenCount} out of relative order) despite Mirror being enabled; episode membership is unaffected.`,
  };
}

/**
 * Builds an independent, reconciled comparison report for one provider,
 * keeping episode membership and display order separate and assigning each
 * check exactly one of the eight canonical outcomes.
 */
export function buildProviderRailReport({
  provider,
  desiredItems = [],
  baselineFeed = null,
  readback = null,
  rail = null,
  mirror = null,
  mirrorHides = [],
  progress = [],
  targetsResult = null,
  mirrorEnabled = false, mirrorWaiting = false,
  configured = true,
  feedFailureReason = "",
  dismissalFilter = null,
  droppedFilter = null,
  lookupPlaystate = getPlaystateForMediaSync,
  cachedShows = null,
  extraExclusions = [],
} = {}) {
  const safeDesired = Array.isArray(desiredItems) ? desiredItems : [];
  const baselineIndex = buildFeedIndex(provider, baselineFeed);
  const effectiveReadback = readback || (baselineIndex.ok && !feedFailureReason ? { ...baselineFeed, status: "succeeded", reused_baseline: true } : readback);
  const readbackIndex = buildFeedIndex(provider, effectiveReadback);
  const observedVerified = Boolean(configured && !feedFailureReason && readbackIndex.ok);
  const resolvedTargets = Array.isArray(targetsResult?.resolved) ? targetsResult.resolved : [];
  const unresolvedTargets = Array.isArray(targetsResult?.unresolved) ? targetsResult.unresolved : [];
  const railResults = Array.isArray(rail?.results) ? rail.results : [];
  const providerHides = (Array.isArray(mirrorHides) ? mirrorHides : []).filter((entry) => entry?.provider === provider);

  let activeDismissals = dismissalFilter;
  let activeDropped = droppedFilter;
  let shows = cachedShows;
  if (!activeDismissals) {
    try { activeDismissals = createUpNextDismissalFilter(); } catch { activeDismissals = null; }
  }
  if (!activeDropped) {
    try { activeDropped = createDroppedTitleFilter(); } catch { activeDropped = null; }
  }
  if (!Array.isArray(shows)) {
    shows = [];
  }

  const checks = [];
  const accountedBaselineIds = new Set();
  const accountedObservedIds = new Set();

  for (let i = 0; i < safeDesired.length; i += 1) {
    const item = safeDesired[i];
    const targetIds = targetIdsFor(item, provider);
    const targetEntry = resolvedTargets.find((t) => targetIds.includes(text(t.providerItemId)) || text(t.item?.id || t.item?.media_key) === text(item.id || item.media_key)) || null;
    const allIds = [...new Set([...targetIds, ...(targetEntry?.providerItemId ? [text(targetEntry.providerItemId)] : [])])];
    const unresolvedEntry = findMatchingUnresolved(item, unresolvedTargets);
    const railResult = findMatchingRailResult(item, allIds, railResults);
    const progressEntry = findMatchingProgress(item, progress);
    const otherEpisodeOnRail = observedVerified ? findOtherEpisodeForShow(item, readbackIndex) : null;

    const check = evaluateExpectedItem({
      provider,
      item,
      rank: i + 1,
      baselineIndex,
      observedIndex: readbackIndex,
      observedVerified,
      feedFailureReason: configured ? feedFailureReason : `${provider} is not configured.`,
      targetEntry,
      unresolvedEntry,
      railResult,
      progressEntry,
      otherEpisodeOnRail,
      isMirrorOrder: Boolean(mirror?.orderChanged),
    });
    for (const id of check.affected_copies.baseline_copy_ids) accountedBaselineIds.add(id);
    for (const id of check.affected_copies.observed_copy_ids) accountedObservedIds.add(id);
    checks.push(check);
  }

  // Native-only / Mirror-hide items on baseline or observed rails.
  const nativeExtraIds = new Set([
    ...baselineIndex.items.map((e) => e.candidate.provider_item_id),
    ...readbackIndex.items.map((e) => e.candidate.provider_item_id),
    ...providerHides.map((h) => text(h.providerItemId)),
  ].filter(Boolean));

  for (const nativeId of nativeExtraIds) {
    if (accountedBaselineIds.has(nativeId) || accountedObservedIds.has(nativeId)) continue;
    const baseEntry = baselineIndex.byId.get(nativeId) || null;
    const obsEntry = observedVerified ? (readbackIndex.byId.get(nativeId) || null) : null;
    const mirrorHide = providerHides.find((h) => text(h.providerItemId) === nativeId) || null;
    const candidate = obsEntry?.candidate || baseEntry?.candidate || normalizeUpNextCandidate({
      provider,
      provider_item_id: nativeId,
      title: mirrorHide?.title || "Item",
    });
    const detail = classifyExclusion({
      provider,
      candidate,
      mirrorHide,
      desiredItems: safeDesired,
      mirrorEnabled, mirrorWaiting,
      dismissalFilter: activeDismissals,
      droppedFilter: activeDropped,
      lookupPlaystate,
      cachedShows: Array.isArray(shows) ? shows : [],
    });

    if (baseEntry) accountedBaselineIds.add(nativeId);
    if (obsEntry) accountedObservedIds.add(nativeId);
    checks.push({
      check_kind: "exclusion",
      provider,
      title: text(candidate.title || mirrorHide?.title || "Item"),
      expected: expectedSummary(candidate, null, detail.exclusionReason),
      observed: observedSummary(obsEntry ? [obsEntry] : [], { verified: observedVerified }),
      affected_copies: {
        target_ids: [nativeId],
        baseline_copy_ids: baseEntry ? [nativeId] : [],
        observed_copy_ids: obsEntry ? [nativeId] : [],
        predecessor_ids: [],
        duplicate_copies_on_rail: false,
      },
      action: detail.action,
      outcome: detail.outcome,
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[detail.outcome],
      reason: detail.reason,
    });
  }

  // Cross-app intentional exclusions absent on this provider (so every dismissed/dropped show seen elsewhere is explained on every app).
  for (const extra of Array.isArray(extraExclusions) ? extraExclusions : []) {
    const coordMatch = checks.some((c) => c.check_kind === "exclusion" && sameShow(c.expected, extra));
    if (coordMatch) continue;
    const candidate = candidateForProvider(provider, "resume", extra);
    const dismissedAt = activeDismissals?.dismissedAt ? activeDismissals.dismissedAt(candidate) : null;
    const dropped = activeDropped?.isDropped?.(candidate);
    if (!dismissedAt && !dropped) continue;
    const reasonText = dismissedAt
      ? `Show/episode was dismissed in Plekt; also absent from ${provider}'s native rail.`
      : `Title was dropped in Plekt; also absent from ${provider}'s native rail.`;
    const outcome = observedVerified ? "matched" : "unverified";
    checks.push({
      check_kind: "exclusion",
      provider,
      title: text(candidate.title || extra.title || "Item"),
      expected: expectedSummary(candidate, null, dismissedAt ? "dismissed" : "dropped"),
      observed: observedSummary([], { verified: observedVerified }),
      affected_copies: {
        target_ids: [],
        baseline_copy_ids: [],
        observed_copy_ids: [],
        predecessor_ids: [],
        duplicate_copies_on_rail: false,
      },
      action: "none",
      outcome,
      outcome_label: UP_NEXT_RAIL_OUTCOME_LABELS[outcome],
      reason: observedVerified ? reasonText : (feedFailureReason || `${provider} rail evidence is missing.`),
    });
  }

  const outcomeCounts = emptyOutcomeCounts();
  for (const check of checks) outcomeCounts[check.outcome] += 1;
  const outcomeSum = Object.values(outcomeCounts).reduce((sum, count) => sum + count, 0);
  const expectedChecks = checks.filter((c) => c.check_kind === "expected").length;
  const exclusionChecks = checks.filter((c) => c.check_kind === "exclusion").length;
  const baselineIds = [...baselineIndex.byId.keys()];
  const observedIds = [...readbackIndex.byId.keys()];
  const baselineReconciled = !baselineIndex.ok || (
    baselineIds.length === accountedBaselineIds.size
    && baselineIds.every((id) => accountedBaselineIds.has(id))
  );
  const readbackReconciled = !observedVerified || (
    observedIds.length === accountedObservedIds.size
    && observedIds.every((id) => accountedObservedIds.has(id))
  );

  const order = buildOrderReport({
    provider,
    desiredItems: safeDesired,
    observedIndex: readbackIndex,
    observedVerified,
    feedFailureReason: configured ? feedFailureReason : `${provider} is not configured.`,
    rail,
    mirror,
    mirrorEnabled, mirrorWaiting,
  });

  const membershipOutcome = outcomeCounts.failed > 0
    ? (outcomeCounts.matched > 0 || outcomeCounts.corrected > 0 ? "partial" : "failed")
    : outcomeCounts.unverified > 0 && outcomeCounts.matched === 0 && outcomeCounts.corrected === 0
      ? "unverified"
      : outcomeCounts.corrected > 0
        ? "corrected"
        : "matched";

  return {
    provider,
    configured: Boolean(configured),
    feed_kind: provider === "jellyfin" ? "next_up" : "resume",
    baseline: {
      status: baselineIndex.status,
      item_count: baselineIndex.ok ? baselineIndex.items.length : null,
      item_ids: baselineIds,
    },
    readback: {
      status: effectiveReadback ? (observedVerified ? "succeeded" : text(effectiveReadback.status || "failed")) : "not_run",
      reused_baseline: Boolean(effectiveReadback?.reused_baseline),
      item_count: observedVerified ? readbackIndex.items.length : null,
      item_ids: observedVerified ? observedIds : [],
    },
    membership: {
      outcome: membershipOutcome,
      expected_count: safeDesired.length,
      outcome_counts: outcomeCounts,
      reconciliation: {
        checks_total: checks.length,
        outcome_sum: outcomeSum,
        expected_checks: expectedChecks,
        exclusion_checks: exclusionChecks,
        baseline_item_count: baselineIndex.ok ? baselineIds.length : null,
        baseline_accounted_count: accountedBaselineIds.size,
        baseline_reconciled: baselineReconciled,
        readback_item_count: observedVerified ? observedIds.length : null,
        readback_accounted_count: accountedObservedIds.size,
        readback_reconciled: readbackReconciled,
        reconciled: checks.length === outcomeSum
          && expectedChecks === safeDesired.length
          && baselineReconciled
          && readbackReconciled,
      },
      checks,
    },
    order,
  };
}

/**
 * Builds the multi-provider Up Next consistency report across all participating
 * apps (Plex, Emby, Jellyfin, and optionally Silo).
 */
export function buildUpNextRailReport({
  desiredItems = [],
  providers = [],
  feeds = [],
  readbackFeeds = [],
  providerRails = [],
  mirrorPlans = new Map(),
  mirrorHides = [], mirrorWaiting = [],
  progress = [],
  targetsByProvider = {},
  unreachableProviders = new Set(), incompleteMirrorFeeds = new Set(),
  isStale = null, config = {},
  dismissalFilter = null, droppedFilter = null,
  lookupPlaystate = getPlaystateForMediaSync,
  cachedShows = null,
} = {}) {
  const safeProviders = [...new Set((Array.isArray(providers) ? providers : []).filter(Boolean))];
  const staleNow = Boolean(isStale?.());

  // Gather any dismissed/dropped native items observed on at least one app so
  // apps that already exclude them report an explicit Matched exclusion.
  const extraExclusions = [];
  const seenExclusions = new Set();
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    if (feed?.status !== "succeeded") continue;
    if (feed.provider !== "silo" && !isPlektPrimaryUpNextFeed(feed.provider, feed.feed_kind)) continue;
    for (const raw of Array.isArray(feed.items) ? feed.items : []) {
      const candidate = candidateForProvider(feed.provider, feed.feed_kind, raw);
      const slug = showTitleSlug(candidate.show_title || candidate.title);
      if (!slug || seenExclusions.has(slug)) continue;
      seenExclusions.add(slug);
      extraExclusions.push(candidate);
    }
  }

  const providerReports = safeProviders.map((provider) => {
    const providerFeeds = (Array.isArray(feeds) ? feeds : []).filter((f) => f?.provider === provider);
    const baselineFeed = provider === "silo"
      ? (providerFeeds[0] || null)
      : (providerFeeds.find((f) => isPlektPrimaryUpNextFeed(provider, f.feed_kind)) || providerFeeds[0] || null);
    const providerReadbacks = (Array.isArray(readbackFeeds) ? readbackFeeds : []).filter((f) => f?.provider === provider);
    const readback = provider === "silo"
      ? (providerReadbacks[0] || null)
      : (providerReadbacks.find((f) => isPlektPrimaryUpNextFeed(provider, f.feed_kind)) || null);
    const rail = (Array.isArray(providerRails) ? providerRails : []).find((r) => r?.provider === provider) || null;
    const mirror = mirrorPlans instanceof Map ? (mirrorPlans.get(provider) || null) : (mirrorPlans?.[provider] || null);
    const waits = mirrorWaiting.includes(provider) && (config[provider]?.linkedViaAdmin ? "linked" : true);
    const mirrorEnabled = isUpNextMirrorOn(config, provider) && !waits;
    const targetsResult = targetsByProvider?.[provider] || null;
    const feedFailureReason = staleNow
      ? "Queue or canonical state changed before verification completed."
      : unreachableProviders?.has?.(provider)
        ? (baselineFeed?.error || `${provider} had no current Up Next feed.`)
        : incompleteMirrorFeeds?.has?.(provider)
          ? `${provider} had an incomplete Up Next feed for Mirror.`
          : targetsResult?.lookupError
            ? targetsResult.lookupError
            : (readback && readback.status !== "succeeded"
              ? (readback.error || `Post-write readback ${readback.status}.`)
              : (baselineFeed && baselineFeed.status !== "succeeded"
                ? (baselineFeed.error || `${provider} feed ${baselineFeed.status}.`)
                : ""));

    return buildProviderRailReport({
      provider,
      desiredItems,
      baselineFeed,
      readback,
      rail,
      mirror,
      mirrorHides,
      progress,
      targetsResult,
      mirrorEnabled, mirrorWaiting: waits,
      configured: baselineFeed?.status !== "not_configured" && baselineFeed?.status !== "disabled",
      feedFailureReason,
      dismissalFilter,
      droppedFilter,
      lookupPlaystate,
      cachedShows,
      extraExclusions,
    });
  });

  const totalCounts = emptyOutcomeCounts();
  for (const report of providerReports) {
    for (const outcome of UP_NEXT_RAIL_OUTCOMES) {
      totalCounts[outcome] += Number(report.membership.outcome_counts[outcome] || 0);
    }
  }
  const providersByName = Object.fromEntries(providerReports.map((report) => [report.provider, report]));
  const orderOnlyDiffProviders = providerReports
    .filter((report) => (
      report.membership.outcome_counts.failed === 0
      && report.membership.outcome_counts.conflict === 0
      && (report.order.outcome === "unsupported" || report.order.outcome === "failed")
      && report.order.out_of_order_count > 0
    ))
    .map((report) => report.provider);

  return {
    generated_at: new Date().toISOString(),
    desired_count: Array.isArray(desiredItems) ? desiredItems.length : 0,
    providers: providersByName,
    provider_reports: providerReports,
    summary: {
      outcome_counts: totalCounts,
      all_reconciled: providerReports.every((report) => report.membership.reconciliation.reconciled),
      providers_with_order_only_diff: orderOnlyDiffProviders,
    },
  };
}
