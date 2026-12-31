import {
  fetchPlexContinueWatchingItems,
} from "./plexClient.js";
import {
  fetchEmbyResumableItems,
} from "./embyClient.js";
import {
  fetchJellyfinNextUpItems,
  fetchJellyfinResumableItems,
} from "./jellyfinClient.js";
import {
  completeUpNextProviderFeed,
  failUpNextProviderFeed,
  isPlektPrimaryUpNextFeed,
  startUpNextProviderFeed,
  withUpNextFeedSeriesIdentity,
} from "./upNextRepository.js";
import { normalizeUpNextCandidate, upNextIdentityAliases } from "./upNextIdentity.js";
import { airedObservation } from "./episodeOrderUpNext.js";

const RESUME_POSITION_MATCH_TOLERANCE_MS = 2_000;

function text(value = "") {
  return String(value ?? "").trim();
}

function primaryFeedKind(provider) {
  return provider === "jellyfin" ? "next_up" : "resume";
}

function providerCandidates(provider, feedKind, rawItems = []) {
  const seen = new Set();
  const candidates = [];
  for (const item of Array.isArray(rawItems) ? rawItems : []) {
    const candidate = normalizeUpNextCandidate({ provider, feed_kind: feedKind, item });
    const id = text(candidate.provider_item_id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    candidates.push(candidate);
  }
  return candidates;
}

async function fetchStrictNativeFeed(provider, feedKind, config = {}) {
  const providerConfig = config?.[provider] || {};
  if (provider === "plex") {
    return fetchPlexContinueWatchingItems(providerConfig, { limit: 0, strictNative: true });
  }
  if (provider === "emby") {
    return fetchEmbyResumableItems(providerConfig, { limit: 0, strictNative: true });
  }
  if (feedKind === "resume") {
    return fetchJellyfinResumableItems(providerConfig, { limit: 0 });
  }
  return fetchJellyfinNextUpItems(providerConfig, { limit: 0, strictNative: true });
}

/**
 * Re-reads a provider's native rail after writes and records the fresh snapshot
 * without emitting an auto-sync loop trigger. Returns status "succeeded",
 * "failed", "incomplete", "stale", or "superseded".
 */
export async function readNativeRailSnapshot(provider, config = {}, {
  feedKind = primaryFeedKind(provider),
  isStale = null,
  writeStartedAt = 0,
  fetchFeed = null,
  recordFeed = true,
} = {}) {
  if (isStale?.()) {
    return {
      provider,
      feed_kind: feedKind,
      status: "stale",
      stale: true,
      incomplete: false,
      items: [],
      error: "Queue or canonical state changed before post-write verification completed.",
    };
  }
  const generation = recordFeed && !fetchFeed ? startUpNextProviderFeed(provider, feedKind) : 0;
  try {
    const response = fetchFeed
      ? await fetchFeed()
      : await fetchStrictNativeFeed(provider, feedKind, config);
    const descriptor = response && !Array.isArray(response) && typeof response === "object" ? response : null;
    const rawItems = descriptor ? (Array.isArray(descriptor.items) ? descriptor.items : []) : response;
    const fetchedAtMs = descriptor?.fetchedAt ? Date.parse(String(descriptor.fetchedAt)) : NaN;
    const staleByClock = Number.isFinite(fetchedAtMs) && writeStartedAt > 0 && fetchedAtMs < writeStartedAt;
    const stale = Boolean(isStale?.() || descriptor?.stale || descriptor?.status === "stale" || staleByClock);
    const incomplete = Boolean(descriptor?.incomplete || descriptor?.status === "incomplete");

    if (stale || incomplete) {
      if (generation) {
        failUpNextProviderFeed(provider, feedKind, generation, new Error(stale ? "Stale post-write readback" : "Incomplete post-write readback"), { partial: incomplete });
      }
      return {
        provider,
        feed_kind: feedKind,
        status: stale ? "stale" : "incomplete",
        stale,
        incomplete,
        items: [],
        error: stale
          ? "Post-write native rail readback was stale."
          : "Post-write native rail readback was incomplete.",
      };
    }

    const enriched = !fetchFeed && config?.[provider]
      ? await withUpNextFeedSeriesIdentity(provider, rawItems, config[provider])
      : rawItems;
    const items = providerCandidates(provider, feedKind, enriched);
    if (generation) {
      const completion = completeUpNextProviderFeed(provider, feedKind, generation, enriched, {
        triggerAutoSync: false,
        triggerOnRecovery: false,
      });
      if (completion.ignored) {
        return {
          provider,
          feed_kind: feedKind,
          status: "superseded",
          stale: true,
          incomplete: false,
          items: [],
          error: "Post-write native rail readback was superseded by a newer feed read.",
        };
      }
    }
    if (isStale?.()) {
      return {
        provider,
        feed_kind: feedKind,
        status: "stale",
        stale: true,
        incomplete: false,
        items: [],
        error: "Queue or canonical state changed during post-write verification.",
      };
    }
    return {
      provider,
      feed_kind: feedKind,
      status: "succeeded",
      stale: false,
      incomplete: false,
      items,
      error: null,
    };
  } catch (error) {
    const incomplete = Boolean(error?.incomplete);
    if (generation) failUpNextProviderFeed(provider, feedKind, generation, error, { partial: incomplete });
    return {
      provider,
      feed_kind: feedKind,
      status: incomplete ? "incomplete" : "failed",
      stale: false,
      incomplete,
      items: [],
      error: text(error?.message || error) || "Post-write native rail readback failed.",
    };
  }
}

function buildRankIndex(items = []) {
  const rankById = new Map();
  const byId = new Map();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const id = text(item?.provider_item_id || item?.providerItemId);
    if (!id) continue;
    if (!rankById.has(id)) rankById.set(id, index + 1);
    if (!byId.has(id)) byId.set(id, item);
  }
  return { rankById, byId };
}

function targetIdsFor(entry = {}) {
  return [...new Set([
    entry.provider_item_id,
    entry.providerItemId,
    ...(Array.isArray(entry.target_item_ids) ? entry.target_item_ids : []),
    ...(Array.isArray(entry.targetItemIds) ? entry.targetItemIds : []),
  ].map((value) => text(value)).filter(Boolean))];
}

function minRankFor(ids, rankById) {
  let best = null;
  for (const id of ids) {
    const rank = rankById.get(id);
    if (rank != null && (best === null || rank < best)) best = rank;
  }
  return best;
}

function showEntriesOnRail(result, actualItems = []) {
  const title = text(result?.title);
  const showPrefix = title.includes(" - S") ? title.split(" - S")[0].trim().toLowerCase() : "";
  if (!showPrefix) return [];
  return actualItems
    .map((item, idx) => ({ item, rank: idx + 1 }))
    .filter(({ item }) => text(item.show_title).toLowerCase() === showPrefix)
    .map(({ item, rank }) => ({
      provider_item_id: item.provider_item_id,
      season: item.season ?? null,
      episode: item.episode ?? null,
      rank,
    }));
}

function unverifiedReasonFor(readback, isStale) {
  if (isStale?.()) return "Queue or canonical state changed before post-write verification completed.";
  if (!readback) return "Post-write native rail readback was not available.";
  if (readback.stale || readback.status === "stale" || readback.status === "superseded") {
    return readback.error || "Post-write native rail readback was stale.";
  }
  if (readback.incomplete || readback.status === "incomplete") {
    return readback.error || "Post-write native rail readback was incomplete.";
  }
  if (readback.status !== "succeeded") {
    return readback.error || "Post-write native rail readback failed.";
  }
  return "";
}

function verifyProgressTargets(provider, progress = [], feed, fallbackUnverifiedReason = "") {
  const results = [];
  const items = Array.isArray(feed?.items) ? feed.items : [];
  for (const entry of Array.isArray(progress) ? progress : []) {
    const state = (Array.isArray(entry?.targetStates) ? entry.targetStates : []).find((target) => target?.target === provider);
    if (!state || state.status !== "success") continue;
    if (fallbackUnverifiedReason || !feed || feed.status !== "succeeded") {
      const reason = fallbackUnverifiedReason || feed?.error || "Post-write resume feed readback was unavailable.";
      state.verification = { status: "unverified", outcome: "unverified", reason };
      results.push({ id: entry.id, title: entry.title, status: "unverified", reason });
      continue;
    }
    const expectedPos = Number(entry.position_ms ?? entry.positionMs ?? 0);
    const aliases = new Set(entry.identity_aliases || upNextIdentityAliases(entry));
    // The item the server says it wrote, or else the same episode by its identity.
    const writtenIds = new Set([state.itemId, ...(state.itemIds || [])].map(text).filter(Boolean));
    const matched = items.find((candidate) => (
      writtenIds.has(text(candidate.provider_item_id))
      || upNextIdentityAliases(airedObservation(candidate)).some((alias) => aliases.has(alias))
    ));
    if (!matched) {
      const reason = `${provider} accepted resume progress, but the item did not appear on the resume feed.`;
      state.verification = { status: "failed", outcome: "failed", reason, expected_position_ms: expectedPos, observed_position_ms: null };
      results.push({ id: entry.id, title: entry.title, status: "failed", reason });
      continue;
    }
    const observedPos = Number(matched.position_ms || 0);
    if (expectedPos > 0 && Math.abs(observedPos - expectedPos) > RESUME_POSITION_MATCH_TOLERANCE_MS) {
      const reason = `${provider} accepted resume progress, but readback reported ${observedPos} ms instead of ${expectedPos} ms.`;
      state.verification = { status: "failed", outcome: "failed", reason, expected_position_ms: expectedPos, observed_position_ms: observedPos };
      results.push({ id: entry.id, title: entry.title, status: "failed", reason });
      continue;
    }
    state.verification = { status: "verified", outcome: "corrected", expected_position_ms: expectedPos, observed_position_ms: observedPos };
    results.push({ id: entry.id, title: entry.title, status: "verified" });
  }
  return results;
}

/**
 * Compares post-write native rail readback against baseline and attempted
 * writes, checking expected episodes, hidden entries, duplicate copies, and
 * relative order independently. Mutates `rail` and `mirrorHides` entries with
 * per-item verification evidence and preserves failed/stale readbacks as
 * "unverified".
 */
export function verifyProviderRail({
  provider,
  baselineFeed = null,
  readback = null,
  resumeReadback = null,
  rail = null,
  mirror = null,
  mirrorHides = [],
  progress = [],
  legacyCleanup = [],
  isStale = null,
} = {}) {
  const baselineItems = Array.isArray(baselineFeed?.items) ? baselineFeed.items : [];
  const { rankById: baselineRankById } = buildRankIndex(baselineItems);
  const railResults = Array.isArray(rail?.results) ? rail.results : [];
  const providerHides = Array.isArray(mirrorHides) ? mirrorHides.filter((entry) => entry?.provider === provider) : [];
  const providerCleanups = Array.isArray(legacyCleanup) ? legacyCleanup.filter((entry) => entry?.provider === provider) : [];
  const unverifiedReason = unverifiedReasonFor(readback, isStale);

  if (unverifiedReason) {
    let unverifiedHides = 0;
    for (const result of railResults) {
      const ids = targetIdsFor(result);
      const baseIds = ids.filter((id) => baselineRankById.has(id));
      const baseRank = minRankFor(baseIds, baselineRankById);
      if (result.write_accepted === true) {
        result.write_status = "accepted";
        result.status = "unverified";
        result.reason = text(`${result.reason || ""} Readback unverified: ${unverifiedReason}`);
        result.verification = {
          status: "unverified",
          outcome: "unverified",
          reason: unverifiedReason,
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          baseline_copy_ids: baseIds,
          readback_present: null,
          readback_rank: null,
        };
      } else {
        result.verification = {
          status: result.status === "failed" ? "failed" : "unverified",
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          baseline_copy_ids: baseIds,
          readback_present: null,
          readback_rank: null,
        };
      }
    }
    for (const hide of providerHides) {
      const hideIds = targetIdsFor(hide);
      const baseIds = hideIds.filter((id) => baselineRankById.has(id));
      const baseRank = minRankFor(baseIds, baselineRankById);
      if (hide.status === "hidden") {
        unverifiedHides += 1;
        hide.write_status = "accepted";
        hide.status = "unverified";
        hide.reason = text(`${hide.reason ? `${hide.reason} — ` : ""}Readback unverified: ${unverifiedReason}`);
        hide.verification = {
          status: "unverified",
          outcome: "unverified",
          reason: unverifiedReason,
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          readback_present: null,
          readback_rank: null,
        };
      }
    }
    for (const cleanup of providerCleanups) {
      if (cleanup.status === "cleared") {
        cleanup.verification = { status: "unverified", outcome: "unverified", reason: unverifiedReason };
      }
    }
    const progressVerification = verifyProgressTargets(provider, progress, null, unverifiedReason);
    if (rail) {
      const confirmedRefreshed = railResults.filter((entry) => entry.status === "refreshed").length;
      const unverifiedItems = railResults.filter((entry) => entry.status === "unverified").length;
      const failedItems = railResults.filter((entry) => entry.status === "failed" || entry.status === "partial").length;
      rail.refreshed_count = confirmedRefreshed;
      rail.promoted_count = confirmedRefreshed;
      rail.unverified_count = unverifiedItems;
      rail.failed_count = failedItems;
      rail.status = failedItems > 0
        ? (confirmedRefreshed > 0 || unverifiedItems > 0 ? "partial" : "failed")
        : (unverifiedItems > 0 || unverifiedHides > 0 ? "unverified" : rail.status);
      rail.reason = unverifiedReason;
      rail.verification = {
        status: "unverified",
        reason: unverifiedReason,
        baseline_count: baselineItems.length,
        readback_count: null,
        membership: { checked: false, passed: null },
        duplicate_copies: { checked: false, passed: null },
        hides: { checked: false, passed: null, unverified_count: unverifiedHides },
        order: { checked: Boolean(mirror?.orderChanged), passed: null },
        progress: progressVerification,
      };
    }
    return {
      verified: false,
      unverified: true,
      orderPassed: false,
      railVerification: rail?.verification || { status: "unverified", reason: unverifiedReason },
    };
  }

  const actualItems = Array.isArray(readback.items) ? readback.items : [];
  const { rankById: actualRankById } = buildRankIndex(actualItems);
  let membershipChecked = 0;
  let membershipFailed = 0;
  let duplicateCopiesObserved = 0;

  for (const result of railResults) {
    const ids = targetIdsFor(result);
    const baseIds = ids.filter((id) => baselineRankById.has(id));
    const baseRank = minRankFor(baseIds, baselineRankById);
    const obsIds = ids.filter((id) => actualRankById.has(id));
    const obsRank = minRankFor(obsIds, actualRankById);
    const dupCopies = obsIds.length > 1;
    if (dupCopies) duplicateCopiesObserved += 1;

    if (result.write_accepted === true) {
      membershipChecked += 1;
      if (obsIds.length > 0) {
        result.write_status = "accepted";
        result.status = result.status === "partial" ? "partial" : "refreshed";
        result.verification = {
          status: "verified",
          outcome: "corrected",
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          baseline_copy_ids: baseIds,
          readback_present: true,
          readback_rank: obsRank,
          observed_copy_ids: obsIds,
          duplicate_copies_on_rail: dupCopies,
        };
      } else {
        membershipFailed += 1;
        const otherShowEntries = showEntriesOnRail(result, actualItems);
        result.write_status = "accepted";
        result.status = "failed";
        result.reason = `${provider} accepted the rail refresh, but the target episode did not appear on the native rail.`;
        result.verification = {
          status: "failed",
          outcome: "failed",
          reason: result.reason,
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          baseline_copy_ids: baseIds,
          readback_present: false,
          readback_rank: null,
          observed_copy_ids: [],
          duplicate_copies_on_rail: false,
          ...(otherShowEntries.length ? { observed_show_entries: otherShowEntries } : {}),
        };
      }
    } else {
      result.verification = {
        status: result.status === "failed" ? "failed" : (obsIds.length > 0 ? "matched" : "not_on_rail"),
        baseline_present: baseIds.length > 0,
        baseline_rank: baseRank,
        baseline_copy_ids: baseIds,
        readback_present: obsIds.length > 0,
        readback_rank: obsRank,
        observed_copy_ids: obsIds,
        duplicate_copies_on_rail: dupCopies,
      };
    }
  }

  let hidesChecked = 0;
  let hidesFailed = 0;
  for (const hide of providerHides) {
    const hideIds = targetIdsFor(hide);
    const baseIds = hideIds.filter((id) => baselineRankById.has(id));
    const baseRank = minRankFor(baseIds, baselineRankById);
    const obsIds = hideIds.filter((id) => actualRankById.has(id));
    const obsRank = minRankFor(obsIds, actualRankById);
    if (hide.status === "hidden") {
      hidesChecked += 1;
      if (obsIds.length === 0) {
        hide.write_status = "accepted";
        hide.verification = {
          status: "verified",
          outcome: "corrected",
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          readback_present: false,
          readback_rank: null,
        };
      } else {
        hidesFailed += 1;
        hide.write_status = "accepted";
        hide.status = "failed";
        hide.reason = text(`${hide.reason ? `${hide.reason} — ` : ""}${provider} accepted the hide request, but the item remained on the native rail.`);
        hide.verification = {
          status: "failed",
          outcome: "failed",
          reason: hide.reason,
          baseline_present: baseIds.length > 0,
          baseline_rank: baseRank,
          readback_present: true,
          readback_rank: obsRank,
          observed_copy_ids: obsIds,
        };
      }
    } else {
      hide.verification = {
        status: hide.status === "failed" ? "failed" : "skipped",
        baseline_present: baseIds.length > 0,
        baseline_rank: baseRank,
        readback_present: obsIds.length > 0,
        readback_rank: obsRank,
      };
    }
  }

  for (const cleanup of providerCleanups) {
    if (cleanup.status === "cleared") {
      const cleanupFeed = provider === "jellyfin" && resumeReadback ? resumeReadback : readback;
      const onResume = cleanupFeed?.status === "succeeded"
        ? cleanupFeed.items.some((item) => item.provider_item_id === cleanup.providerItemId && item.position_ms > 0)
        : null;
      cleanup.verification = onResume === null
        ? { status: "unverified", outcome: "unverified", reason: "Resume feed readback unavailable." }
        : onResume
          ? { status: "failed", outcome: "failed", reason: "Legacy seed position remained on the feed after cleanup." }
          : { status: "verified", outcome: "corrected" };
    }
  }

  const progressVerification = verifyProgressTargets(
    provider,
    progress,
    provider === "jellyfin" ? resumeReadback : readback,
  );

  // Relative order check (independent of membership).
  const expectedOrderTargets = [];
  if (mirror?.orderChanged) {
    for (const target of mirror.eligible || []) {
      const matchingResult = railResults.find((entry) => entry.provider_item_id === target.providerItemId && entry.write_accepted === true);
      if (!matchingResult) continue;
      const ids = targetIdsFor(matchingResult);
      const baseRank = minRankFor(ids.filter((id) => baselineRankById.has(id)), baselineRankById);
      const obsRank = minRankFor(ids.filter((id) => actualRankById.has(id)), actualRankById);
      expectedOrderTargets.push({
        providerItemId: target.providerItemId,
        result: matchingResult,
        baselineRank: baseRank,
        obsRank,
      });
    }
  }

  const orderChecked = Boolean(mirror?.orderChanged && expectedOrderTargets.length > 0);
  const presentTargets = expectedOrderTargets.filter((entry) => entry.obsRank !== null);
  const missingFromOrder = expectedOrderTargets.filter((entry) => entry.obsRank === null);
  const outOfOrderIds = [];
  for (let index = 1; index < presentTargets.length; index += 1) {
    if (presentTargets[index].obsRank <= presentTargets[index - 1].obsRank) {
      outOfOrderIds.push(presentTargets[index].providerItemId);
    }
  }
  const relativeOrderPassed = !orderChecked || outOfOrderIds.length === 0;
  const orderPassed = !orderChecked || (missingFromOrder.length === 0 && relativeOrderPassed);

  if (orderChecked) {
    for (const entry of expectedOrderTargets) {
      if (entry.result.verification) {
        entry.result.verification.order_matched = entry.obsRank !== null && !outOfOrderIds.includes(entry.providerItemId);
      }
    }
  }

  const confirmedRefreshed = railResults.filter((entry) => entry.status === "refreshed").length;
  const itemFailedCount = railResults.filter((entry) => entry.status === "failed" || entry.status === "partial").length;
  const orderOnlyFailure = orderChecked && !relativeOrderPassed && membershipFailed === 0;
  const totalFailedCount = itemFailedCount + (orderOnlyFailure ? 1 : 0);

  if (rail) {
    rail.refreshed_count = confirmedRefreshed;
    rail.promoted_count = confirmedRefreshed;
    rail.unverified_count = 0;
    rail.failed_count = totalFailedCount;
    rail.status = totalFailedCount
      ? (confirmedRefreshed ? "partial" : "failed")
      : (confirmedRefreshed ? "succeeded" : "skipped");
    if (orderChecked && !orderPassed) {
      if (membershipFailed > 0 && relativeOrderPassed) {
        rail.reason = "The native rail did not confirm all expected episodes after refresh.";
      } else if (membershipFailed === 0 && !relativeOrderPassed) {
        rail.reason = "The native rail confirmed episode membership, but not the requested Mirror order.";
      } else {
        rail.reason = "The native rail did not confirm the requested episodes and Mirror order.";
      }
    } else if (membershipFailed > 0) {
      rail.reason = `${membershipFailed} expected episode${membershipFailed === 1 ? "" : "s"} did not appear on ${provider}'s native rail after refresh.`;
    }
    rail.verification = {
      status: totalFailedCount > 0 || hidesFailed > 0 || progressVerification.some((p) => p.status === "failed")
        ? "failed"
        : progressVerification.some((p) => p.status === "unverified")
          ? "unverified"
          : "verified",
      baseline_count: baselineItems.length,
      readback_count: actualItems.length,
      membership: {
        checked: membershipChecked > 0,
        passed: membershipChecked > 0 ? membershipFailed === 0 : null,
        expected_count: membershipChecked,
        confirmed_count: membershipChecked - membershipFailed,
        failed_count: membershipFailed,
      },
      duplicate_copies: {
        checked: true,
        multi_copy_items: duplicateCopiesObserved,
      },
      hides: {
        checked: hidesChecked > 0,
        passed: hidesChecked > 0 ? hidesFailed === 0 : null,
        expected_count: hidesChecked,
        confirmed_count: hidesChecked - hidesFailed,
        failed_count: hidesFailed,
      },
      order: {
        checked: orderChecked,
        passed: orderChecked ? orderPassed : null,
        relative_order_passed: orderChecked ? relativeOrderPassed : null,
        expected_ids: expectedOrderTargets.map((entry) => entry.providerItemId),
        out_of_order_ids: outOfOrderIds,
        actual_ranks: presentTargets.map((entry) => ({
          id: entry.providerItemId,
          baseline_rank: entry.baselineRank,
          readback_rank: entry.obsRank,
        })),
      },
      progress: progressVerification,
    };
  }

  return {
    verified: totalFailedCount === 0 && hidesFailed === 0 && !progressVerification.some((p) => p.status !== "verified"),
    unverified: progressVerification.some((p) => p.status === "unverified") && totalFailedCount === 0 && hidesFailed === 0,
    orderPassed,
    railVerification: rail?.verification || null,
  };
}

export function providerHadAttemptedRailChanges({
  provider,
  rail = null,
  mirrorHides = [],
  legacyRailCleanup = [],
  progress = [],
} = {}) {
  if (Array.isArray(rail?.results) && rail.results.some((entry) => entry?.write_accepted === true)) return true;
  if (Array.isArray(mirrorHides) && mirrorHides.some((entry) => entry?.provider === provider && entry?.status === "hidden")) return true;
  if (Array.isArray(legacyRailCleanup) && legacyRailCleanup.some((entry) => entry?.provider === provider && entry?.status === "cleared")) return true;
  return Array.isArray(progress) && progress.some((entry) => (
    Array.isArray(entry?.targetStates) && entry.targetStates.some((state) => state?.target === provider && state?.status === "success")
  ));
}

export { isPlektPrimaryUpNextFeed };
