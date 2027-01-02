// Settings -> Tools -> Check my library: one button runs seven read-only scans, one
// at a time, and lists only the problems found. Each result is the repair's own
// box, with its review list and its separate confirmed fix. Nothing here changes
// a watch: the fixes live in the repair modules. What a fix did, or why it
// failed, goes on a plain line inside that result.
//
// A result is hidden by CSS until it has something to say or is open, so a link
// to it (#playstate-aliases, for example) works by opening it.

import { initDuplicateWatchTools, loadKeptWatches, scanDuplicateWatches } from "./tools-duplicates.js?v=2.8.0.0.12";
import { initIdentityRepairTools, scanFilmIdentities } from "./tools-identity-repair.js?v=2.8.0.0.12";
import { initLostWatchTools, scanLostWatches } from "./tools-lost-watches.js?v=2.8.0.0.12";
import { HISTORY_BOX, revealBoxMessage, showBoxMessage } from "./tools-library-rows.js?v=2.8.0.0.12";
import { initPlaystateAliasTools, loadDismissedAliases, scanPlaystateAliases } from "./tools-playstate-aliases.js?v=2.8.0.0.12";
import { initSplitEpisodeRepairTools, loadSplitEpisodeRuns, scanSplitEpisodes } from "./tools-split-episode-repair.js?v=2.8.0.0.12";
import { initWatchRepairTools, loadKeptSuspiciousWatches, scanEpisodeNames, scanSuspiciousWatches } from "./tools-watch-repairs.js?v=2.8.0.0.12";

// Each scan resolves to { fix, look, status, error }: how many things its fix
// would change, how many are only for the reader to look at, the words for its
// status, and what could not be checked. It rejects when nothing was checked.
export const LIBRARY_CHECKS = Object.freeze([
  { id: "phantom-watch-audit", name: "Suspicious watches", scan: scanSuspiciousWatches },
  { id: "remove-duplicate-watches", name: "Duplicate watches", scan: scanDuplicateWatches },
  { id: "episode-title-gap-fix", name: "Missing episode names", scan: scanEpisodeNames },
  { id: "playstate-aliases", name: "Episodes not linked to a show", scan: scanPlaystateAliases },
  { id: "split-episode-repair", name: "Shows split into separate episodes", scan: scanSplitEpisodes },
  { id: "identity-repair", name: "Films stored without an ID", scan: scanFilmIdentities },
  { id: "lost-watch-restore", name: "Watches removed by mistake", scan: scanLostWatches },
]);

let checks = LIBRARY_CHECKS;
let outcomes = new Map();
let running = false;
let fullCheckDone = false;
const rechecking = new Map();

const byId = (id) => document.getElementById(id);

export function outcomeState({ fix = 0, look = 0, error = "" } = {}) {
  if (fix) return "fix";
  if (error) return "failed";
  return look ? "look" : "clear";
}

const TONES = { fix: "warning", failed: "error", look: "muted", clear: "ready" };

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

// "No problems found" needs every check to have finished and found nothing.
export function checkSummary(results = []) {
  const names = (list) => list.map(({ name }) => name).join(", ");
  const failed = results.filter(({ outcome }) => outcome.error);
  const fix = results.filter(({ outcome }) => outcome.fix);
  const look = results.filter(({ outcome }) => !outcome.fix && outcome.look);
  const parts = [];
  if (fix.length) parts.push(`${plural(fix.length, "problem")} found that Plekt can help fix.`);
  if (look.length) parts.push(`${plural(look.length, "result")} to look at yourself.`);
  if (failed.length) {
    if (!parts.length && results.length > failed.length) parts.push("The checks that finished found nothing.");
    parts.push(`Not fully checked: ${names(failed)}. Run the check again to retry.`);
  }
  if (!parts.length) return { text: "No problems found.", tone: "ready" };
  return { text: parts.join(" "), tone: failed.length ? "error" : fix.length ? "warning" : "muted" };
}

function showSummary() {
  const summary = byId("libraryCheckSummary");
  if (!summary || running) return;
  const results = checks.filter(({ id }) => outcomes.has(id)).map(({ id, name }) => ({ name, outcome: outcomes.get(id) }));
  if (!results.length) return;
  const { text, tone } = fullCheckDone
    ? checkSummary(results)
    : { text: `Only checked: ${results.map(({ name }) => name).join(", ")}. Check my library to look for everything.`, tone: "muted" };
  summary.textContent = text;
  summary.dataset.tone = tone;
  summary.classList.remove("hidden");
}

function setPill(check, text, tone) {
  const pill = byId(check.id)?.querySelector("summary > .status-pill");
  if (!pill) return;
  pill.textContent = text;
  pill.className = `status-pill status-${tone}`;
}

function showOutcome(check, outcome) {
  outcomes.set(check.id, outcome);
  const box = byId(check.id);
  if (!box) return;
  const state = outcomeState(outcome);
  box.dataset.checkState = state;
  setPill(check, state === "failed" ? "Not fully checked" : outcome.status || "Nothing found", TONES[state]);
  const error = box.querySelector("[data-check-error]");
  if (error) {
    error.textContent = outcome.error ? `This check could not finish: ${outcome.error}` : "";
    error.classList.toggle("hidden", !outcome.error);
  }
}

async function runCheck(check) {
  setPill(check, "Checking...", "warning");
  let outcome;
  try {
    outcome = await check.scan();
  } catch (error) {
    outcome = { fix: 0, look: 0, error: error?.message || "Unknown error" };
  }
  showOutcome(check, outcome);
}

// One check on its own: after its fix, or when a link opens its result. `fresh`
// is for after a change: a scan already under way may have read the old list.
export function recheckLibraryItem(id, { fresh = false } = {}) {
  const check = checks.find((entry) => entry.id === id);
  if (!check) return Promise.resolve();
  if (fresh && rechecking.has(id)) return rechecking.get(id).then(() => recheckLibraryItem(id));
  if (!rechecking.has(id)) {
    rechecking.set(id, runCheck(check).finally(() => {
      rechecking.delete(id);
      showSummary();
    }));
  }
  return rechecking.get(id);
}

function resetResults() {
  outcomes = new Map();
  fullCheckDone = false;
  showBoxMessage(HISTORY_BOX);
  for (const { id } of checks) {
    const box = byId(id);
    if (!box) continue;
    delete box.dataset.checkState;
    showBoxMessage(id);
    box.open = false;
  }
}

export async function runLibraryCheck() {
  if (running) return;
  running = true;
  const button = byId("libraryCheckButton");
  const summary = byId("libraryCheckSummary");
  if (button) { button.disabled = true; button.textContent = "Checking..."; }
  // A single check already under way finishes first, so scans never overlap.
  await Promise.allSettled([...rechecking.values()]);
  resetResults();
  try {
    for (const [index, check] of checks.entries()) {
      if (summary) {
        summary.textContent = `Checking ${index + 1} of ${checks.length}: ${check.name}`;
        summary.dataset.tone = "muted";
        summary.classList.remove("hidden");
      }
      await runCheck(check);
    }
    fullCheckDone = true;
  } finally {
    running = false;
    if (button) { button.disabled = false; button.textContent = "Check my library"; }
    showSummary();
  }
}

// Undo and restore stay reachable when the check finds nothing, and need no
// media server to be online.
async function loadHistoryLists() {
  const results = await Promise.allSettled([loadSplitEpisodeRuns(), loadDismissedAliases(), loadKeptWatches(), loadKeptSuspiciousWatches()]);
  const failed = results.find(({ status }) => status === "rejected");
  const error = byId("libraryCheckHistoryError");
  if (!error) return;
  error.textContent = failed ? `Could not load this list: ${failed.reason?.message || "Unknown error"}` : "";
  error.classList.toggle("hidden", !failed);
}

function checkOpenedResult(box) {
  if (box?.open && !running && !outcomes.has(box.id)) recheckLibraryItem(box.id);
}

export function initLibraryCheck(callbacks = {}, { checkList = LIBRARY_CHECKS } = {}) {
  checks = checkList;
  outcomes = new Map();
  fullCheckDone = false;
  // The list drawn again after an action can push its message off screen.
  const shared = { ...callbacks, recheck: (id) => recheckLibraryItem(id, { fresh: true }).then(() => revealBoxMessage()) };
  initWatchRepairTools(shared);
  initDuplicateWatchTools(shared);
  initPlaystateAliasTools(shared);
  initSplitEpisodeRepairTools(shared);
  initIdentityRepairTools(shared);
  initLostWatchTools(shared);
  byId("libraryCheckButton")?.addEventListener("click", () => runLibraryCheck());
  for (const { id } of checks) {
    const box = byId(id);
    box?.addEventListener("toggle", () => checkOpenedResult(box));
    // A link can open a result before this module has loaded.
    checkOpenedResult(box);
  }
  const history = byId("libraryCheckHistory");
  history?.addEventListener("toggle", () => { if (history.open) loadHistoryLists(); });
}
