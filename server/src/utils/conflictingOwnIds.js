import { loadRuntimeState, setRuntimeState } from "./configStore.js";

// Decision 73: a movie request whose own IMDb and TMDB ids name two different films on a server is
// blocked from writing there. Each block is recorded here (runtime state, key `conflictingOwnIds`) so
// the Full Sync preview can list it under "Couldn't match". Read-only: nothing is written or queued
// from these entries, and no extra provider lookup is made.
//
// Shape, keyed by `${connectionId}|${imdb}|${tmdb}` (the request's movie ids on that server):
//   { connectionId, title, imdb, tmdb, kind, lastSeenAt }
// `kind` is the blocked lookup ("provider_id_lookup"). The entry is refreshed each time the block
// fires and removed when a later lookup for the same key on that server no longer conflicts.
const STATE_KEY = "conflictingOwnIds";
const MAX_ENTRIES = 200;

let chain = Promise.resolve();
const serialized = (task) => { const run = chain.then(task); chain = run.catch(() => {}); return run; };

const idOf = (media, key) => String(media?.ids?.[key] || media?.[`${key}_id`] || "").trim().toLowerCase();

export const conflictingOwnIdsKey = (connectionId, imdb, tmdb) => `${connectionId || ""}|${imdb}|${tmdb}`;

/** Records (blocked) or clears (not blocked) the entry for a movie request on one server. */
export function noteMovieIdsLookup(config, media, { blocked, kind = "provider_id_lookup" } = {}) {
  const imdb = idOf(media, "imdb");
  const tmdb = idOf(media, "tmdb");
  const connectionId = String(config?.connectionId || "");
  if (!imdb || !tmdb || !connectionId) return Promise.resolve();
  const key = conflictingOwnIdsKey(connectionId, imdb, tmdb);
  return serialized(async () => {
    const current = (await loadRuntimeState())[STATE_KEY] || {};
    if (!blocked && !current[key]) return;
    const next = { ...current };
    if (blocked) next[key] = { connectionId, title: String(media?.title || ""), imdb, tmdb, kind, lastSeenAt: Date.now() };
    else delete next[key];
    const kept = Object.entries(next).sort(([, a], [, b]) => (a.lastSeenAt || 0) - (b.lastSeenAt || 0)).slice(-MAX_ENTRIES);
    await setRuntimeState({ [STATE_KEY]: Object.fromEntries(kept) });
  }).catch(() => {});
}

export async function listConflictingOwnIds() {
  return Object.values((await loadRuntimeState())[STATE_KEY] || {});
}

/** Preview items (the unresolved shape) for the Full Sync "Couldn't match" list. */
export function conflictingOwnIdsUnresolved(entries = []) {
  return entries.map((entry) => ({
    reason: "conflicting_own_ids", connectionId: entry.connectionId, title: entry.title || "", season: null, episode: null,
    ids: `IMDb ${entry.imdb}, TMDB ${entry.tmdb}`,
  }));
}
