// The Options step of guided setup. A choice is saved when it is changed, one save at a time, so a refresh keeps it.
// Leaving the step waits for the saves. Up Next is the exception: saving it asks for a push to the apps at once, so it
// is kept as a draft and put in force by Continue on Import & sync.
import { plexHistoricalSyncEnabled } from "./plex-history-policy.js?v=2.8.0.0.13";

export const WATCH_IMPORT_MODES = Object.freeze([
  { value: "review", label: "Require review", description: "Hold the item for a decision in Manual Watch review." },
  { value: "now", label: "Mark as watched now", description: "Use the time the scanner sees the watched flag." },
  { value: "release_day", label: "Mark as watched on release day", description: "Use the movie or episode release date." },
  { value: "episode_timing", label: "Mark as watched at the same time as other episodes", description: "Use the before/after timing from the media pages." },
]);

// What the initial sync dates a watch with when its date is not known (none, a placeholder, or only the import day).
export const UNKNOWN_WATCH_DATE_CHOICES = Object.freeze([
  { value: "hold", label: "Ask me for each title", description: "Hold each one on the Initial sync page until I choose a date." },
  { value: "release_date", label: "Use the release date", description: "Movies use the release date and episodes their air date." },
  { value: "neighbour_episode", label: "Use the nearby episode date", description: "Episodes borrow the date of the closest watched episode of the show. Movies use the release date." },
]);

const FIELDS = [
  ["[data-setup-watch-import-mode]", "watchImportMode", (input) => input.value],
  ["[data-setup-fast-local-sync]", "fastLocalPacing", (input) => input.checked],
  ["[data-setup-up-next-sync]", "upNextSync", (input) => input.checked],
  ["[data-setup-unknown-watch-date]", "unknownWatchDate", (input) => input.value],
  ["[data-setup-plex-historical-sync]", "plexHistoricalSync", (input) => input.value === "on"],
];

export function createSetupOptions({ api, state, getStatus, reloadStatus, onSaveResult = () => {} }) {
  // Changed and not saved yet.
  const pending = new Map();
  let queue = Promise.resolve();
  let savedSinceReload = false;

  const config = () => state.savedConfig || {};
  const options = () => getStatus()?.options || {};
  const canChangeShared = () => document.documentElement?.classList?.contains("user-role-session") !== true;
  const current = (key, saved) => (pending.has(key) ? pending.get(key) : saved());

  function watchImportMode() {
    return current("watchImportMode", () => {
      const configured = config().tuning?.watchImportMode ?? options().watchImportMode;
      const value = typeof configured === "object" ? configured?.value : configured;
      return WATCH_IMPORT_MODES.some((option) => option.value === value) ? value : "review";
    });
  }
  const fastLocalPacing = () => current("fastLocalPacing", () => (config().pacing?.profile ? config().pacing.profile === "fast" : options().fastLocalPacing === true));
  const plexHistoricalSync = () => current("plexHistoricalSync", () => (config().tuning?.plexHistoricalWatchedSync !== undefined
    ? plexHistoricalSyncEnabled(config()) : options().plexHistoricalWatchedSync !== false));
  const savedUpNext = () => (config().upNextSync?.enabled !== undefined ? config().upNextSync.enabled !== false : options().upNextSync !== false);
  const upNextDraft = () => (typeof options().upNextSyncDraft === "boolean" ? options().upNextSyncDraft : null);
  const upNextSync = () => current("upNextSync", () => upNextDraft() ?? savedUpNext());
  const unknownWatchDate = () => current("unknownWatchDate", () => (UNKNOWN_WATCH_DATE_CHOICES.some((option) => option.value === options().unknownWatchDate) ? options().unknownWatchDate : "hold"));

  // keepalive: a refresh straight after a click must not drop the save.
  const post = (url, body) => api(url, { method: "POST", keepalive: true, body: JSON.stringify(body) });

  // The two requests for a set of changes. Either can be null.
  function requestsFor(changes) {
    const tuning = {
      ...(changes.has("watchImportMode") ? { watchImportMode: changes.get("watchImportMode") } : {}),
      ...(changes.has("plexHistoricalSync") ? { plexHistoricalWatchedSync: changes.get("plexHistoricalSync") } : {}),
    };
    const shared = {
      ...(Object.keys(tuning).length ? { tuning } : {}),
      ...(changes.has("fastLocalPacing") ? { pacing: { profile: changes.get("fastLocalPacing") ? "fast" : "standard" } } : {}),
    };
    const step = {
      ...(changes.has("unknownWatchDate") ? { unknownWatchDate: changes.get("unknownWatchDate") } : {}),
      // Back to the saved value means there is nothing left to apply.
      ...(changes.has("upNextSync") ? { upNextSyncDraft: changes.get("upNextSync") === savedUpNext() ? null : changes.get("upNextSync") } : {}),
    };
    return { shared: Object.keys(shared).length ? shared : null, step: Object.keys(step).length ? step : null };
  }

  async function savePending() {
    const saving = new Map(pending);
    if (!saving.size) return;
    const session = state.token;
    const { shared, step } = requestsFor(saving);
    if (shared) {
      const body = await post("/api/config", shared);
      if (session !== state.token) return;
      if (body?.config) state.savedConfig = body.config;
    }
    if (step) {
      await post("/api/setup/step", step);
      if (session !== state.token) return;
      if (getStatus()) Object.assign(getStatus().options ||= {}, step);
    }
    savedSinceReload = true;
    // A choice changed again meanwhile stays pending for the next save in the queue.
    for (const [key, value] of saving) if (pending.get(key) === value) pending.delete(key);
  }

  // The page is closing or being refreshed: nothing queued would run any more, so send what is not saved yet now.
  function saveBeforeUnload() {
    const { shared, step } = requestsFor(pending);
    if (shared) post("/api/config", shared).catch(() => {});
    if (step) post("/api/setup/step", step).catch(() => {});
  }

  function save() {
    queue = queue.catch(() => {}).then(savePending);
    return queue;
  }

  function handleChange(input) {
    const field = FIELDS.find(([selector]) => input.matches(selector));
    if (!field) return false;
    pending.set(field[1], field[2](input));
    save().then(() => onSaveResult(null), (error) => onSaveResult(error));
    return true;
  }

  // Leaving the step. These choices shape the imports and the first sync, and the Plex switch is part of the revision
  // Continue approves, so that revision is loaded again. confirm: Continue also accepts the choices shown as they are.
  async function finish({ confirm = false } = {}) {
    if (confirm && canChangeShared()) {
      const shown = { watchImportMode: watchImportMode(), plexHistoricalSync: plexHistoricalSync(), fastLocalPacing: fastLocalPacing() };
      for (const [key, value] of Object.entries(shown)) if (!pending.has(key)) pending.set(key, value);
    }
    await save();
    if (!savedSinceReload) return;
    await reloadStatus();
    savedSinceReload = false;
  }

  /** Puts the Up Next draft in force. Pass true or false to apply it only when it turns Up Next on or off. */
  async function applyUpNextDraft(only = null) {
    await save();
    const enabled = upNextDraft();
    if (enabled === null || (only !== null && enabled !== only)) return;
    // The server drops the draft in the same request.
    const body = await post("/api/config", { upNextSync: { enabled } });
    if (body?.config) state.savedConfig = body.config;
    if (getStatus()?.options) getStatus().options.upNextSyncDraft = null;
  }

  return {
    watchImportMode, fastLocalPacing, plexHistoricalSync, upNextSync, unknownWatchDate,
    canChangeShared, handleChange, finish, applyUpNextDraft, saveBeforeUnload,
  };
}

