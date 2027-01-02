import fs from "node:fs";
import nodePath from "node:path";
import { clearSessionCookie, requireInstallAdmin } from "../utils/auth.js";
import { readJson } from "../utils/requestBody.js";
import { sendJson, sendOptions, methodNotAllowed } from "../utils/http.js";
import { db, writeAuditLog, bumpDataVersion } from "../db.js";
import { invalidateHistoryDerivedCaches } from "../utils/dataRepo.js";
import { scheduleShowProgressRebuild } from "../utils/showProgressCache.js";
import { clearWatchlistRestorePending } from "../utils/personalWatchlistRepository.js";
import { resetAdminAccount } from "../appConfig.js";
import { POSTERS_DIR, BACKDROPS_DIR, PROFILES_DIR } from "../paths.js";
import { isNonAdminTenantContext, ownsArtworkFiles } from "../utils/userContext.js";
import { clearSharedProviderCaches, isSharedProviderCacheTable } from "../utils/sharedMetadataStore.js";
import { withoutHistoryRowTriggers } from "../utils/bulkHistoryWrite.js";
import { discardAllTrackerWrites } from "../utils/trackerWriteDiscard.js";
import { replaceCompanionHistory } from "../utils/companion/history.js";
import { fenceRewatchOutboundWork, rewatchWipeRevisionMatches, rewatchWipeSummary } from "../utils/rewatchState.js";

// ---------------------------------------------------------------------------
// Wipe data (Settings -> Tools -> Wipe Data)
//
// The history, watchlist, logs, and everything-tracked scopes are deliberately
// limited to tracked watch/sync data only - never settings, connections,
// credentials, or the admin account. The separate "factory" scope is the one
// genuine exception: a real fresh-start reset, requested
// explicitly as its own option, that also clears every remaining table
// (settings, caches, tracker connections, everything except schema_migrations)
// and the on-disk image cache, then resets data/config.json back to a
// pristine, unclaimed install via resetAdminAccount(). That changes the
// session secret, so it also signs out every current session - the response
// still succeeds for this request, but the client is expected to sign out and
// reload once it sees signOutRequired in the response.
//
// Kept as its own route module (rather than folded into maintenance.js, which
// is already near CLAUDE.md's frontend/backend module size limits) so a
// destructive, security-sensitive feature like this stays easy to find and
// review on its own.
// ---------------------------------------------------------------------------

const WIPE_SCOPES = {
  history: {
    label: "Watch History",
    tables: [
      "watch_history",
      "lost_watch_candidates",
      "initial_sync_items",
      "left_out_titles",
      "managed_profile_plays",
      "managed_profile_moves",
      "managed_profile_runs",
      "managed_profile_imported",
      "managed_profile_accounts",
      "managed_profile_sends",
      "simkl_full_sync_items",
      "simkl_full_sync_runs",
      "playstate",
      "manual_watch_reviews",
      "playback_progress",
      "active_sessions",
      "live_tracking_cache",
      "tracker_item_state",
      "tracker_play_history",
      "dropped_title_tracker_state",
      "dropped_title_tracker_cursors",
      "up_next_provider_items",
      "up_next_provider_feed_state",
      "up_next_manual_shows",
      "dropped_titles",
      "season_offer_dismissals",
      // Targets before episodes before runs (foreign keys).
      "rewatch_targets",
      "rewatch_episodes",
      "rewatch_runs",
      // Links before the observations they point to (foreign key).
      "companion_watch_links",
      "companion_observations",
      "companion_first_syncs",
      "companion_deletions",
    ],
  },
  watchlist: {
    label: "Personal Watchlist",
    tables: [
      "personal_watchlist",
      "personal_watchlist_meta",
      "personal_watchlist_mutations",
      "personal_watchlist_provider_items",
      "personal_watchlist_sync_queue",
      "personal_watchlist_sync_runs",
      "personal_watchlist_activity",
    ],
  },
  logs: {
    label: "Sync History & Logs",
    tables: ["sync_history", "watch_audit_events", "diagnostic_log"],
  },
};
// "all" always means "every table listed above", not a literal third table
// list - keeping it derived avoids the two ever drifting apart.
WIPE_SCOPES.all = {
  label: "Everything Tracked",
  tables: [...new Set([
    ...WIPE_SCOPES.history.tables,
    ...WIPE_SCOPES.watchlist.tables,
    ...WIPE_SCOPES.logs.tables,
  ])],
};
// Every table in schema.sql except schema_migrations and AniDB request guards
// (provider limits must survive resets as well as cache clears). Schema-version
// bookkeeping, not user data). Listed explicitly rather than derived, so a
// schema change is caught by a reviewer here instead of silently expanding
// (or shrinking) what a factory reset touches.
WIPE_SCOPES.factory = {
  label: "Everything (Factory Reset)",
  resetAuth: true,
  tables: [
    "show_merge_history",
    "lost_watch_candidates",
    "initial_sync_items",
    "left_out_titles",
    "managed_profile_plays",
    "managed_profile_moves",
    "managed_profile_runs",
    "managed_profile_imported",
    "managed_profile_accounts",
    "managed_profile_sends",
    "managed_profile_connections",
    "managed_profile_pause",
    "simkl_full_sync_items",
    "simkl_full_sync_runs",
    "watch_history",
    "playstate",
    "manual_watch_reviews",
    "playback_progress",
    "outbound_state_leases",
    "active_sessions",
    "live_tracking_cache",
    "sync_history",
    "watch_audit_events",
    "runtime_state",
    "settings",
    // The pristine-install detector uses this table to decide whether the
    // instance has already been configured. It must be cleared before
    // resetAdminAccount() runs, or Fresh Start falls back to the login screen.
    "media_connections",
    "loop_keys",
    "media_artwork",
    "season_artwork",
    "poster_cache",
    "tmdb_metadata_cache",
    "anidb_metadata_cache",
    "anidb_matches",
    "tmdb_search_cache",
    "tmdb_season_cache",
    "tmdb_person_cache",
    "recommendation_exclusions",
    "tvdb_metadata_cache",
    "tvdb_season_cache",
    "omdb_cache",
    "fanart_cache",
    "youtube_meta_cache",
    "audit_log",
    "diagnostic_log",
    "cache_versions",
    "scheduler_lease",
    "background_job_logs",
    "background_jobs",
    "sync_plans",
    "tracker_connections",
    "tracker_auth_flows",
    "tracker_item_state",
    "tracker_play_history",
    "dropped_title_tracker_state",
    "dropped_title_tracker_cursors",
    "personal_watchlist",
    "personal_watchlist_meta",
    "personal_watchlist_mutations",
    "personal_watchlist_provider_items",
    "personal_watchlist_sync_queue",
    "personal_watchlist_sync_runs",
    "personal_watchlist_activity",
    "up_next_provider_items",
    "up_next_provider_feed_state",
    "up_next_manual_shows",
    "up_next_library_items",
    "dropped_titles",
    "season_offer_dismissals",
    "rewatch_targets",
    "rewatch_episodes",
    "rewatch_runs",
    "companion_watch_links",
    "companion_observations",
    "companion_first_syncs",
    "companion_deletions",
    "companion_matches",
    "companion_tokens",
    "seerr_matches",
    "seerr_proxy_problem",
    "companion_state",
  ],
};

// The tick-box scopes a request may combine. They are deleted in one
// transaction, so either every chosen scope is wiped or none is.
const COMBINABLE_SCOPES = ["history", "watchlist", "logs"];

// Resolves a request to { scope, def }. `scopes: [...]` combines tick boxes;
// `scope: "..."` names one entry of WIPE_SCOPES. Null when either is invalid.
function requestedWipe(body = {}) {
  if (body?.scopes === undefined) {
    const scope = String(body?.scope || "").trim();
    return Object.hasOwn(WIPE_SCOPES, scope) ? { scope, def: WIPE_SCOPES[scope] } : null;
  }
  if (body.scope !== undefined || !Array.isArray(body.scopes) || !body.scopes.length) return null;
  if (body.scopes.some((scope) => !COMBINABLE_SCOPES.includes(scope))) return null;
  const chosen = COMBINABLE_SCOPES.filter((scope) => body.scopes.includes(scope));
  return {
    // Rewatch revisions are per scope, and only history discards rewatches.
    scope: chosen[0],
    def: {
      label: chosen.map((scope) => WIPE_SCOPES[scope].label).join(", "),
      tables: [...new Set(chosen.flatMap((scope) => WIPE_SCOPES[scope].tables))],
    },
  };
}

function wipeScopeCounts(scope, def = WIPE_SCOPES[scope]) {
  if (!def) throw new Error(`Unknown wipe scope: ${scope}`);
  const canWipeShared = ownsArtworkFiles();
  const counts = {};
  let total = 0;
  for (const table of def.tables) {
    if (!canWipeShared && isSharedProviderCacheTable(table)) {
      counts[table] = 0;
      continue;
    }
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
    counts[table] = row.c;
    total += row.c;
  }
  // Decision 9: history, all and factory wipes carry the rewatch state they
  // would discard and a revision the wipe request must echo back.
  const rewatch = rewatchWipeSummary(scope);
  return { scope, label: def.label, tables: counts, total, ...(rewatch ? { rewatch } : {}) };
}

// Deletes every cached image file on disk - the same three directories
// handleClearCache's "all" type clears - without touching the poster_cache
// table (the caller already deletes that as part of the table wipe).
async function deleteAllCachedImages() {
  let deleted = 0;
  for (const dir of [POSTERS_DIR, BACKDROPS_DIR, PROFILES_DIR]) {
    try {
      const files = await fs.promises.readdir(dir);
      for (const file of files) {
        try {
          await fs.promises.unlink(nodePath.join(dir, file));
          deleted++;
        } catch {}
      }
    } catch {}
  }
  return deleted;
}

export async function handleWipeDataPreview(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "GET") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  try {
    const preview = Object.keys(WIPE_SCOPES).map((scope) => wipeScopeCounts(scope));
    return sendJson(res, { ok: true, scopes: preview }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    console.error("Wipe data preview failed", error);
    return sendJson(res, { error: "Wipe data preview failed" }, 500);
  }
}

export async function handleWipeData(req, res) {
  if (req.method === "OPTIONS") return sendOptions(res);
  if (req.method !== "POST") return methodNotAllowed(res);
  if (!(await requireInstallAdmin(req, res))) return;
  try {
    const body = await readJson(req);
    const request = requestedWipe(body);
    if (!request) return sendJson(res, { error: "scope must be one of: history, watchlist, logs, all, factory, or scopes must list one or more of: history, watchlist, logs" }, 400);
    const { scope, def } = request;
    // A second, explicit typed confirmation from the client - on top of the two
    // confirm dialogs already shown in the browser - so this can never fire from
    // a stray click or a replayed request.
    if (String(body?.confirm || "").trim().toUpperCase() !== "DELETE") {
      return sendJson(res, { error: "Type DELETE to confirm this action" }, 400);
    }

    const canWipeShared = ownsArtworkFiles();
    const before = wipeScopeCounts(scope, def);
    // The revision check runs under the same write lock as the deletion, so a
    // rewatch started, stopped or replaced after the preview is never wiped
    // unseen. Fencing and clearing stay local: nothing is sent to any server.
    const stale = db.transaction(() => {
      if (!rewatchWipeRevisionMatches(scope, body?.rewatchRevision)) return true;
      if (def.tables.includes("rewatch_runs")) fenceRewatchOutboundWork();
      if (def.tables.includes("watch_history")) {
        discardAllTrackerWrites(db);
        replaceCompanionHistory();
      }
      const deleteRows = () => {
        for (const table of def.tables) {
          if (isSharedProviderCacheTable(table)) continue;
          db.prepare(`DELETE FROM ${table}`).run();
        }
      };
      if (def.tables.includes("watch_history")) withoutHistoryRowTriggers(db, deleteRows);
      else deleteRows();
      if (def.tables.includes("watch_history")) db.prepare("DELETE FROM settings WHERE id='initial-outward-sync'").run();
      return false;
    }).immediate();
    if (stale) {
      return sendJson(res, {
        error: "Rewatch progress changed since this wipe was previewed. Review the new preview and confirm again.",
        code: "REWATCH_PREVIEW_STALE",
        preview: wipeScopeCounts(scope, def),
      }, 409, { "Cache-Control": "no-store" });
    }
    if (canWipeShared && def.tables.some((table) => isSharedProviderCacheTable(table))) {
      clearSharedProviderCaches();
    }

    // The restore gate lives in settings rather than the watchlist tables so a
    // restored local list cannot remain paused after the user explicitly wipes
    // that list. Factory reset removes settings entirely below.
    if (!def.resetAuth && def.tables.includes("personal_watchlist")) {
      clearWatchlistRestorePending();
    }

    let imagesDeleted = 0;
    if (def.resetAuth && canWipeShared) imagesDeleted = await deleteAllCachedImages();

    if (def.tables.includes("watch_history")) {
      await invalidateHistoryDerivedCaches("handleWipeData").catch(() => null);
      // Wiped shows would otherwise stay in the progress cache until a restart.
      scheduleShowProgressRebuild("data wipe");
    } else {
      bumpDataVersion();
    }

    // Reset the admin account after the database wipe (not before), so the
    // onboarding-state re-detection this triggers sees a clean settings
    // table rather than one about to be deleted out from under it.
    if (def.resetAuth) {
      resetAdminAccount();
      // Resetting one added user's data does not end the administrator's session.
      if (!isNonAdminTenantContext()) clearSessionCookie(res);
    }

    writeAuditLog("data.wiped", {
      ip: req.ip || req.socket?.remoteAddress,
      detail: { scope: body.scopes ? body.scopes.join(",") : scope, label: def.label, tables: before.tables, total: before.total, imagesDeleted, resetAuth: Boolean(def.resetAuth) },
    });

    return sendJson(res, {
      ok: true,
      scope,
      label: def.label,
      deleted: before.tables,
      total: before.total,
      imagesDeleted,
      signOutRequired: Boolean(def.resetAuth),
    }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    console.error("Wipe data failed", error);
    return sendJson(res, { error: "Wipe data failed" }, 500);
  }
}
