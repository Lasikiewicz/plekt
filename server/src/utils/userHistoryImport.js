// One-time past-history import for a user added from the administrator's
// server ("Add users from your server", step 2 task c). Runs in the background
// in the target user's context:
//   1. Back up the target user's watch history (createWatchHistoryBackup, as
//      the Tautulli import does). If that fails, nothing is imported.
//   2. Emby/Jellyfin: for each link, the onboarding "Import Watched Status"
//      pull (forceSyncLibraryState mode "pull"), which reads the linked config
//      from loadMediaConfig() (the administrator's server, the linked user ID).
//   3. Plex: the Tautulli importer (commitTautulliImport) with the
//      administrator's Tautulli, filtered to one Tautulli user. It is called
//      without review decisions, so ambiguous rows (possible rewatches and
//      several matching records) are left out rather than guessed.
// Every new row gets settled dispatch telemetry, so nothing is sent on to the
// user's servers, Trakt or Simkl. The counts are saved in the user's
// `settings` row `user_history_import` for the Dashboard card, and an entry is
// added to the administrator's sync history.
//
// The administrator's Tautulli URL and key are read from the administrator's
// data for each run, kept in memory only, and never written to the user.
import { DATA_DIR } from "../paths.js";
import { db } from "../db.js";
import { appendSyncHistory, loadMediaConfig } from "./configStore.js";
import { forceSyncLibraryState } from "./libraryForceSync.js";
import { hasPersonalConnection } from "./linkedProviderConfig.js";
import { fetchWithTimeout } from "./outbound.js";
import { createTautulliClient } from "./tautulliClient.js";
import { commitTautulliImport, fetchTautulliUserHistory } from "./tautulliImport.js";
import { normalizeUserName, tenantDataDir } from "./tenancy.js";
import { settledTrackerHistoryTelemetry } from "./trackers/telemetry.js";
import { runAsAdmin, runWithUserContext } from "./userContext.js";
import { createWatchHistoryBackup } from "./watchHistoryBackups.js";

const SUMMARY_ID = "user_history_import";
const EMBY_LIKE = ["emby", "jellyfin"];
const PROVIDERS = ["emby", "jellyfin", "plex"];
const SETTLED_DETAIL = "One-time history import for a user added from the server; not re-propagated";
export const TAUTULLI_USER_ID_PATTERN = /^\d{1,20}$/;

const running = new Set();
const jobs = new Map();
let hooks = {};

// Test hooks: { backup, tautulliFetcher }.
export function __setHistoryImportHooks(next = {}) {
  hooks = next || {};
}

// Test helper: resolves once every queued import has finished.
export async function __waitForHistoryImports() {
  while (jobs.size) await Promise.allSettled([...jobs.values()]);
}

export function isHistoryImportRunning(username) {
  return running.has(normalizeUserName(username));
}

function userContext(name) {
  return { name, role: "user", dataDir: tenantDataDir(name, DATA_DIR) };
}

// --- Summary (current user's data) -------------------------------------

function readSummary() {
  const raw = db.prepare("SELECT data FROM settings WHERE id = ?").get(SUMMARY_ID)?.data;
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function writeSummary(summary) {
  db.prepare("INSERT INTO settings (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
    .run(SUMMARY_ID, JSON.stringify(summary), Date.now());
  return summary;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

// Counts only: no titles, URLs, keys or upstream error text.
function publicSummary(summary) {
  if (!summary) return null;
  const providers = {};
  for (const provider of PROVIDERS) {
    const entry = summary.providers?.[provider];
    if (!entry) continue;
    providers[provider] = {
      status: String(entry.status || ""),
      imported: count(entry.imported),
      skipped: count(entry.skipped),
      failed: count(entry.failed),
      ...(entry.ambiguous ? { ambiguous: count(entry.ambiguous) } : {}),
      ...(entry.code ? { code: String(entry.code) } : {}),
    };
  }
  return {
    status: String(summary.status || ""),
    startedAt: summary.startedAt || null,
    completedAt: summary.completedAt || null,
    backupFailed: summary.backupFailed === true,
    dismissed: Boolean(summary.dismissedAt),
    providers,
  };
}

// The signed-in user's import summary for the Dashboard card.
export function loadImportSummary() {
  return publicSummary(readSummary());
}

export function dismissImportSummary() {
  const summary = readSummary();
  if (!summary) return null;
  if (summary.status === "running") return publicSummary(summary);
  return publicSummary(writeSummary({ ...summary, dismissedAt: Date.now() }));
}

// --- Import ------------------------------------------------------------

function settledTelemetry(media) {
  return settledTrackerHistoryTelemetry(media.source || "history_import", SETTLED_DETAIL);
}

async function pullEmbyLike(provider, link) {
  const config = await loadMediaConfig();
  const section = config?.[provider] || {};
  // Only the linked connection: a personal connection is the user's own (it
  // overrides the link, PERSONAL_CONNECTION), and a link for another server no
  // longer applies (NOT_LINKED).
  if (section.linkedViaAdmin !== true || String(section.userId || "") !== link.remoteUserId) {
    const stored = await loadMediaConfig({ resolveConnections: false });
    const code = hasPersonalConnection(provider, stored?.[provider]) ? "PERSONAL_CONNECTION" : "NOT_LINKED";
    return { status: "failed", imported: 0, skipped: 0, failed: 0, code };
  }
  const result = await forceSyncLibraryState({ mode: "pull", source: provider }, { config, settledTelemetry });
  if (result.cancelled) return { status: "failed", imported: count(result.imported), skipped: count(result.existing), failed: count(result.errors), code: "INTERRUPTED" };
  const scanFailed = (result.scanErrors || []).length > 0;
  return {
    status: scanFailed ? "failed" : "complete",
    imported: count(result.imported),
    // Titles sent to Manual Watch review were not imported either.
    skipped: count(result.existing) + result.results.filter((entry) => entry.status === "review").length,
    failed: count(result.errors),
    ...(scanFailed ? { code: "SERVER_UNREACHABLE" } : {}),
  };
}

async function importTautulli(tautulli, tautulliUserId) {
  if (!tautulli.configured) return { status: "failed", imported: 0, skipped: 0, failed: 0, code: "TAUTULLI_NOT_CONNECTED" };
  const client = createTautulliClient({ baseUrl: tautulli.baseUrl, apiKey: tautulli.apiKey, fetcher: hooks.tautulliFetcher || fetchWithTimeout });
  const user = (await client.getUsers()).find((entry) => entry.id === tautulliUserId);
  if (!user) return { status: "failed", imported: 0, skipped: 0, failed: 0, code: "TAUTULLI_USER_NOT_FOUND" };
  const rows = await fetchTautulliUserHistory(client, tautulliUserId);
  // No review decisions: ambiguous rows stay out. No selected targets: the
  // rows are stored with settled telemetry and never dispatched.
  const result = await commitTautulliImport(rows, { userId: tautulliUserId, userName: user.name, selectedTargets: [] });
  return {
    status: "complete",
    imported: count(result.inserted),
    // Ambiguous rows are reported only as `ambiguous`, never also as skipped.
    skipped: count(result.merged) + count(result.skipped_newer_unwatch) + count(result.skipped_incomplete) + count(result.skipped),
    failed: count(result.rejected) + count(result.rejectedRows),
    ambiguous: count(result.needs_review),
  };
}

function adminTautulli() {
  return runAsAdmin(() => loadMediaConfig()).then((config) => {
    const tautulli = config?.tautulli || {};
    return { configured: Boolean(tautulli.baseUrl && tautulli.apiKey && !tautulli.disabled), baseUrl: tautulli.baseUrl || "", apiKey: tautulli.apiKey || "" };
  });
}

async function recordAdminSyncHistory(name, summary, ran) {
  const parts = ran.map((provider) => [provider, summary.providers?.[provider] || {}])
    .map(([provider, entry]) => `${provider}: ${count(entry.imported)} imported, ${count(entry.skipped)} skipped, ${count(entry.failed)} failed${entry.code ? ` (${entry.code})` : ""}`);
  const details = summary.backupFailed
    ? `History import for ${name} stopped: the backup failed, so nothing was imported.`
    : `History import for ${name}. ${parts.join("; ") || "Nothing to import."}`;
  await runAsAdmin(() => appendSyncHistory({
    mediaType: "unknown",
    title: `History import for ${name}`,
    source: "history_import",
    status: summary.status === "complete" ? "success" : "error",
    details,
    action: "import",
    targetStates: [],
    rawPayloadDebug: { event: "user_history_import", user: name, providers: ran },
  })).catch(() => null);
}

async function runImport(name, plan) {
  const ran = [...plan.links.map((link) => link.provider), ...(plan.tautulliUserId ? ["plex"] : [])];
  const tautulli = plan.tautulliUserId ? await adminTautulli() : null;
  const summary = await runWithUserContext(userContext(name), async () => {
    const previous = readSummary();
    const providers = { ...(previous?.status === "running" ? {} : previous?.providers || {}) };
    for (const link of plan.links) providers[link.provider] = { status: "pending" };
    if (plan.tautulliUserId) providers.plex = { status: "pending" };
    const state = writeSummary({ status: "running", startedAt: Date.now(), completedAt: null, dismissedAt: null, backupFailed: false, providers });

    const backup = hooks.backup || createWatchHistoryBackup;
    try {
      await backup({ reason: "pre_history_import", mirrorRemote: false });
    } catch {
      for (const provider of Object.keys(providers)) {
        if (providers[provider].status === "pending") providers[provider] = { status: "failed", imported: 0, skipped: 0, failed: 0, code: "BACKUP_FAILED" };
      }
      return writeSummary({ ...state, status: "failed", backupFailed: true, completedAt: Date.now(), providers });
    }

    for (const link of plan.links) {
      providers[link.provider] = await pullEmbyLike(link.provider, link)
        .catch(() => ({ status: "failed", imported: 0, skipped: 0, failed: 0, code: "IMPORT_FAILED" }));
      writeSummary({ ...state, providers });
    }
    if (plan.tautulliUserId) {
      providers.plex = await importTautulli(tautulli, plan.tautulliUserId)
        .catch(() => ({ status: "failed", imported: 0, skipped: 0, failed: 0, code: "IMPORT_FAILED" }));
    }
    const allFailed = ran.every((provider) => providers[provider]?.status === "failed");
    return writeSummary({ ...state, status: allFailed ? "failed" : "complete", completedAt: Date.now(), providers });
  });
  await recordAdminSyncHistory(name, summary, ran);
  return summary;
}

// An unexpected error must not leave the card showing "running" for ever.
async function markFailed(name) {
  await runWithUserContext(userContext(name), async () => {
    const summary = readSummary();
    if (summary?.status === "running") writeSummary({ ...summary, status: "failed", completedAt: Date.now() });
  }).catch(() => null);
}

// Backs up the current user's watch history before Settings > Users replaces
// their personal Emby/Jellyfin connection with a link (the test backup hook
// applies). Throws when the backup fails, so nothing is changed.
export async function backupBeforeLinkReplace() {
  const backup = hooks.backup || createWatchHistoryBackup;
  await backup({ reason: "pre_link_replace", mirrorRemote: false });
}

// Queues the import for `username` and returns at once. `links` are the
// user's saved links (only Emby/Jellyfin are imported here; Plex history
// comes from Tautulli with `tautulliUserId`). One import per user at a time.
export async function startHistoryImport(username, links = [], { tautulliUserId = "" } = {}) {
  const name = normalizeUserName(username);
  const seen = new Set();
  const embyLike = (Array.isArray(links) ? links : [])
    .filter((link) => EMBY_LIKE.includes(link?.provider) && !seen.has(link.provider) && seen.add(link.provider))
    .map((link) => ({ provider: link.provider, remoteUserId: String(link.remoteUserId || "") }));
  const tautulliId = String(tautulliUserId || "").trim();
  if (tautulliId && !TAUTULLI_USER_ID_PATTERN.test(tautulliId)) return { queued: false, code: "INVALID_TAUTULLI_USER" };
  if (!name || (!embyLike.length && !tautulliId)) return { queued: false, code: "NOTHING_TO_IMPORT" };
  if (running.has(name)) return { queued: false, code: "IMPORT_RUNNING" };
  running.add(name);
  const job = runImport(name, { links: embyLike, tautulliUserId: tautulliId })
    .catch(() => markFailed(name))
    .finally(() => {
      running.delete(name);
      jobs.delete(name);
    });
  jobs.set(name, job);
  return { queued: true };
}
