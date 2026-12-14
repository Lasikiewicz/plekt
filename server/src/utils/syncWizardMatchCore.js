// Shared by the Jellyfin and Emby "Match on server" adapters (syncWizardMatchJellyfin/Emby.js): Plekt's own identity for a
// title, the Pull in action, and the recheck/apply/readback handlers. Each adapter supplies its server's candidate check,
// write and readback; the contract and the safety rules (recheck before any write, readback after) are the same.
export const MATCH_VERDICTS = Object.freeze({ match: "match", differs: "differs", none: "no_candidate" });
export const ID_NAMESPACES = ["imdb", "tmdb"];
const clean = (value) => String(value ?? "").trim();
export const idsOf = (ids = {}) => Object.fromEntries(ID_NAMESPACES.map((name) => [name, clean(ids?.[name]).toLowerCase()]).filter(([, value]) => value));

// ---- Plekt's own IDs for the server item (read from the snapshot records; no title is ever written) ----
const norm = (value) => clean(value).toLowerCase().replace(/\s+/g, " ");
const recordIds = (media = {}) => idsOf({ imdb: media.ids?.imdb ?? media.imdb_id ?? media.imdbId, tmdb: media.ids?.tmdb ?? media.tmdb_id ?? media.tmdbId });

/**
 * The one IMDb/TMDB identity Plekt holds for a movie title (same title, and the same year when both are known).
 * Several different identities (a remake, a duplicate) return null: the item is left unresolved, never guessed.
 */
export function plektIdsForMovie(records = [], { title = "", year = null } = {}) {
  const wanted = norm(title);
  if (!wanted) return null;
  const identities = [];
  for (const record of records) {
    if (record.source !== "plekt" || !["playstate", "history"].includes(record.kind)) continue;
    const media = record.media || {};
    if (clean(media.media_type || media.type).toLowerCase() !== "movie" || norm(media.title) !== wanted) continue;
    const rowYear = Number(media.year) || null;
    if (year && rowYear && rowYear !== Number(year)) continue;
    const ids = recordIds(media);
    if (!ids.imdb && !ids.tmdb) continue;
    const known = identities.find((entry) => ID_NAMESPACES.every((name) => !entry[name] || !ids[name] || entry[name] === ids[name]));
    if (known) { for (const name of ID_NAMESPACES) known[name] ||= ids[name]; } else identities.push({ ...ids });
  }
  return identities.length === 1 && identities[0].imdb && identities[0].tmdb ? identities[0] : null;
}

// ---- Pull in wiring ----
export const MATCH_ACTION_KIND = "match_server";
// Plex is not here: its IDs are corrected by the user picking a Plekt identity (syncWizardMatchPlex.js), never by a Plex match write.
export const MATCH_PROVIDERS = Object.freeze(["jellyfin", "emby"]);
const LABELS = { jellyfin: "Jellyfin", emby: "Emby" };

/**
 * The Pull in action for one server side whose own copy has no verified ID: Jellyfin and Emby movies, one native item,
 * and exactly one IMDb+TMDB identity in Plekt. Anything else stays an unresolved item, as before.
 */
export function matchOnServerAction(side, records) {
  const media = side.record?.media || {};
  const itemIds = [...new Set((side.itemIds || []).map(String))];
  if (!MATCH_PROVIDERS.includes(side.provider) || String(media.type).toLowerCase() !== "movie" || itemIds.length !== 1) return null;
  const year = Number.parseInt(String(side.releaseDate || "").slice(0, 4), 10) || null;
  const plektIds = plektIdsForMovie(records, { title: media.title, year });
  if (!plektIds) return null;
  return { key: `match:${side.connectionId}:${itemIds[0]}`, connectionId: side.connectionId, kind: MATCH_ACTION_KIND, payload: {
    connectionId: side.connectionId, provider: side.provider, itemId: itemIds[0], year, plektIds,
    media: { type: "movie", title: clean(media.title), ids: { ...plektIds }, isValid: true },
    wizard: { provider: side.provider, libraryIds: side.libraryIds || [], itemIds, watchedItemIds: [...new Set((side.watchedItemIds || []).map(String))], copies: [...new Set(side.copies || [])] },
    observedWatchedAt: side.lastPlayedAt > 0 ? new Date(side.lastPlayedAt).toISOString() : null,
  } };
}

/**
 * recheck / apply / readback for `match_server` actions on Jellyfin and Emby. `connectionOf(ctx, connectionId)` returns the
 * server connection config; `queueReview(action, reason)` sends the item to Manual Review (the differs verdict). The
 * candidate chosen by the recheck is the only thing apply writes, and apply refuses to run without one.
 * Plex does not use this path: its match is never written (syncWizardMatchPlex.js).
 */
export function createMatchHandlers({ adapter, connectionOf, queueReview, ops = adapter.ops, readbackOptions = {} }) {
  const label = LABELS[adapter.provider] || "The server";
  const chosen = new Map();
  const runCheck = async (action, ctx) => {
    const { connectionId, itemId, plektIds, year, media } = action.payload;
    const config = await connectionOf(ctx, connectionId);
    if (!config) return { verdict: "unavailable", candidates: [], chosen: null };
    return adapter.recheck({ config, itemId, plektIds, title: media.title, year }, ops);
  };
  return {
    async recheck(action, ctx) {
      const result = await runCheck(action, ctx);
      if (result.verdict === "unavailable") return { skip: true, reason: "connection_unavailable" };
      if (result.verdict === "gone") return { skip: true, reason: "server_item_gone" };
      if (result.verdict === "already_has_ids") return { skip: true, reason: "server_already_has_ids" };
      const names = () => result.candidates.map((c) => `${c.name} ${c.year || ""}`.trim()).slice(0, 3).join("; ");
      if (result.verdict === MATCH_VERDICTS.none) return { skip: true, reason: "no_match_candidate" };
      if (result.verdict === MATCH_VERDICTS.differs) {
        await queueReview(action, `${label}'s match candidates for this title have different IDs than Plekt's (${names()}). Nothing was written to the server.`, ctx);
        return { skip: true, reason: "candidate_ids_differ_sent_to_review" };
      }
      chosen.set(action.id, result.chosen);
      return { ok: true };
    },

    async apply(action, ctx) {
      const candidate = chosen.get(action.id);
      if (!candidate) throw new Error("No verified match candidate for this action; run the check first.");
      const config = await connectionOf(ctx, action.payload.connectionId);
      if (!config) throw new Error("The server connection is unavailable.");
      await adapter.apply({ config, itemId: action.payload.itemId, candidate }, ops);
      return { outcome: { matchedTo: candidate.guid || candidate.key, matchedName: candidate.name } };
    },

    async readback(action, ctx) {
      const config = await connectionOf(ctx, action.payload.connectionId);
      if (!config) return { applied: null };
      const result = await adapter.readback({ config, itemId: action.payload.itemId, plektIds: action.payload.plektIds }, ops, readbackOptions);
      return { applied: result.applied, outcome: { serverIds: result.ids } };
    },
  };
}
