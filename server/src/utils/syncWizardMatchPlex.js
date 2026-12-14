import { db } from "../db.js";
import { updateWatchRecord } from "./dataRepo.js";
import { fetchPlexMetadataItem } from "./plexClient.js";
import { ID_NAMESPACES, idsOf } from "./syncWizardMatchCore.js";

// Pull in "Fix match" for Plex, by Plekt's own identity (design decision, 14 December 2026).
//
// A Plex movie matched to other IDs than every other copy of the title (`fix: "wrong_ids"`, see
// syncWizardIdentityFixes.wrongMatchActions) is fixed by the user searching Plekt's own identity sources (the same search
// the media page's Fix Match uses: TMDB, TVDB and the local library) and picking the right film. The pick is stored on the
// action (`payload.pickedIdentity`, see syncWizardRuntime.pickWizardCandidate) and approved through the normal approval
// flow.
//
//   recheck   read-only: the Plex item still exists, a pick was made, and it names the same film as Plekt's copies.
//   apply     writes the picked identity into Plekt's copy of the movie through updateWatchRecord, the function behind the
//             media page's Fix Match (PATCH /api/update-watch). It never writes to Plex: Plex receives the IDs in Push out
//             (`push_ids`, syncWizardPushOut.js), which reads this action's `approvedIds` from its outcome.
//   readback  reads Plekt's own rows (the write landed) and the Plex item's Guids (read-only, reported only).
//
// Plex's own match candidates are no longer listed or written, so nothing here talks to Plex's match endpoints.

export { MATCH_ACTION_KIND, matchOnServerAction, plektIdsForMovie } from "./syncWizardMatchCore.js";

const clean = (value) => String(value ?? "").trim();

/** `[{ id: "imdb://tt1" }, { id: "tmdb://2" }, ...]` (or a bare `imdb://tt1` list) to `{ imdb, tmdb, tvdb }`, lower case. */
export function idsFromPlexGuids(guids) {
  const ids = {};
  for (const entry of Array.isArray(guids) ? guids : guids ? [guids] : []) {
    const match = clean(typeof entry === "string" ? entry : entry?.id).match(/^(imdb|tmdb|tvdb):\/\/(.+)$/i);
    if (match && !ids[match[1].toLowerCase()]) ids[match[1].toLowerCase()] = match[2].trim().toLowerCase();
  }
  return ids;
}

/**
 * A search result the user picked in the Fix match popup, as Plekt's identity: `{ tmdb, tvdb, imdb, title, year }`
 * (lower-case IDs, only the ones the result carries), or null when it carries no ID at all.
 */
export function normalizePickedIdentity(pick = {}) {
  const read = (...keys) => clean(keys.map((key) => pick?.[key]).find((value) => clean(value))).toLowerCase();
  const ids = Object.fromEntries([["tmdb", read("tmdb", "tmdbId", "tmdb_id")], ["tvdb", read("tvdb", "tvdbId", "tvdb_id")], ["imdb", read("imdb", "imdbId", "imdb_id")]].filter(([, value]) => value));
  if (!Object.keys(ids).length) return null;
  const year = Number.parseInt(clean(pick.year), 10) || null;
  return { ...ids, title: clean(pick.title).slice(0, 200), year };
}

/**
 * How a pick relates to the IDs Plekt's own copies agree on: "same" (every shared IMDb/TMDB ID is equal, at least one is
 * shared), "differs" (a shared ID is different) or "unknown" (no ID in common, so the pick cannot be compared).
 */
export function comparePickToPlekt(pick, plektIds) {
  const own = idsOf(plektIds);
  const theirs = idsOf(pick);
  const shared = ID_NAMESPACES.filter((name) => own[name] && theirs[name]);
  if (!shared.length) return "unknown";
  return shared.every((name) => own[name] === theirs[name]) ? "same" : "differs";
}

const ALL_NAMESPACES = ["imdb", "tmdb", "tvdb"];

/** Plekt's agreed IDs plus the picked identity's (the pick wins; a shared ID is equal by the recheck). */
export function approvedIdsOf(plektIds, pickedIdentity) {
  const merged = {};
  for (const source of [plektIds, pickedIdentity]) for (const name of ALL_NAMESPACES) if (clean(source?.[name])) merged[name] = clean(source[name]).toLowerCase();
  return merged;
}

// Plekt's own history rows of this movie: the rows that already carry one of Plekt's agreed IMDb/TMDB IDs.
export function plektMovieRows(plektIds) {
  const own = idsOf(plektIds);
  const where = ["imdb", "tmdb"].filter((name) => own[name]).map((name) => `(${name}_id <> '' AND lower(${name}_id) = ?)`);
  if (!where.length) return [];
  return db.prepare(`SELECT id, imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type = 'movie' AND (${where.join(" OR ")})`).all(...["imdb", "tmdb"].filter((name) => own[name]).map((name) => own[name]));
}
const rowIds = (row) => ({ imdb: clean(row.imdb_id).toLowerCase(), tmdb: clean(row.tmdb_id).toLowerCase(), tvdb: clean(row.tvdb_id).toLowerCase() });
/** The `updateWatchRecord` fields still missing on a row: only an ID the row lacks (a held ID is never overwritten). */
const missingFields = (row, ids) => Object.fromEntries(ALL_NAMESPACES.filter((name) => ids[name] && !rowIds(row)[name]).map((name) => [`${name}_id`, ids[name]]));

const defaultOps = Object.freeze({
  readItem: (config, ratingKey) => fetchPlexMetadataItem(config, ratingKey, { lane: "interactive" }),
  plektRows: plektMovieRows,
  // The media page's Fix Match write. Dispatch state is kept (as the identity merge does), so a corrected ID is not re-sent to every target.
  updateWatch: (id, fields) => updateWatchRecord(id, fields, { preserveDispatchState: true, auditSource: "full_sync_wizard" }),
});

/** Handlers for Plex `match_server` actions. `connectionOf(ctx, connectionId)` returns the Plex connection config. */
export function createMatchHandlers({ connectionOf, ops = defaultOps }) {
  const readItem = ops.readItem || defaultOps.readItem;
  const plektRows = ops.plektRows || defaultOps.plektRows;
  const updateWatch = ops.updateWatch || defaultOps.updateWatch;
  return {
    async recheck(action, ctx) {
      const { connectionId, itemId, plektIds, pickedIdentity } = action.payload;
      const config = await connectionOf(ctx, connectionId);
      if (!config) return { skip: true, reason: "connection_unavailable" };
      if (!await readItem(config, itemId)) return { skip: true, reason: "server_item_gone" };
      if (!pickedIdentity) return { skip: true, reason: "no_identity_picked" };
      const relation = comparePickToPlekt(pickedIdentity, plektIds);
      // Plekt's copies agree on one film. A pick of another film is not applied here: it would rewrite Plekt's own
      // history, which the media page's Fix Match does with its own safeguards.
      if (relation === "differs") return { skip: true, reason: "pick_differs_from_plekt_copies" };
      if (relation === "unknown") return { skip: true, reason: "pick_cannot_be_compared" };
      return { ok: true };
    },

    // Plekt's copy gets the picked IDs through the media page's Fix Match write. Nothing is written to Plex. Idempotent: a row
    // that already holds every ID is not touched, so a repeat run writes nothing.
    async apply(action) {
      const identity = action.payload.pickedIdentity;
      if (!identity) throw new Error("No Plekt identity was picked for this action.");
      const approvedIds = approvedIdsOf(action.payload.plektIds, identity);
      const updated = [];
      let alreadyHeld = 0;
      // The lookup matches IMDb OR TMDB. A row can share one and contradict another.
      // Check the entire set before writing so a later conflict cannot leave a partial edit.
      const rows = plektRows(action.payload.plektIds);
      for (const row of rows) {
        const held = rowIds(row);
        if (ALL_NAMESPACES.some((name) => approvedIds[name] && held[name] && held[name] !== approvedIds[name])) {
          throw new Error("Watch history contains conflicting IDs for this film. Review the copies before fixing the match.");
        }
      }
      for (const row of rows) {
        const fields = missingFields(row, approvedIds);
        if (!Object.keys(fields).length) { alreadyHeld += 1; continue; }
        const result = await updateWatch(row.id, fields);
        if (!result?.ok) throw new Error(result?.error || `Watch record ${row.id} could not be updated`);
        updated.push(String(row.id));
      }
      return { outcome: { verifiedIdentity: identity, approvedIds, plektRowsUpdated: updated, plektRowsAlreadyHeld: alreadyHeld, plexWrite: false, note: "Written to Plekt's copy. Plex gets the IDs through Push out." } };
    },

    // Plekt's own rows now hold the approved IDs. The Plex Guids are read only to report what Plex still holds.
    async readback(action, ctx) {
      const approvedIds = approvedIdsOf(action.payload.plektIds, action.payload.pickedIdentity);
      const rows = plektRows(action.payload.plektIds);
      const holds = rows.length > 0 && rows.every((row) => ALL_NAMESPACES.every((name) => !approvedIds[name] || rowIds(row)[name] === approvedIds[name]));
      const outcome = { plexWrite: false };
      const config = await connectionOf(ctx, action.payload.connectionId);
      const item = config ? await readItem(config, action.payload.itemId) : null;
      if (item) outcome.serverIds = idsFromPlexGuids(item.Guid);
      return { applied: Boolean(action.payload.pickedIdentity) && holds, outcome };
    },
  };
}
