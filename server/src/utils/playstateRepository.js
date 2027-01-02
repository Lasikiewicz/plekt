import { selectPlaystateStmt } from "./watchHistoryStatements.js";
import {
  cleanString, normalizeMediaType, canonicalTitleKey, recognisedShowTitleKey, recognisedTitleKey, canonicalShowTitleKey, showTitleFrom, mediaKeyFor,
  sameEpisodeCoordinates, newestByUpdatedAt, identityRows, namesDifferToChange, namesDifferToRecognise,
} from "./mediaRecordIdentity.js";
import { db, parseJson, toJson } from "../db.js";
import { assertOrderInsert } from "./episodeOrder.js";
import { recordWatchAuditEvent } from "./watchAudit.js";
import { decodeStoredWatchTitle as decodeBasicHtmlEntities } from "./watchDerivedFields.js";
import { playstateRowsForShowKey } from "./titleCandidates.js";
import { episodeRecordsNameDifferentShows, mediaIdsForShowMatch, seriesIdsForEpisodeMedia } from "./historySeriesIdentity.js";

export function createPlaystateRepository({
  assertRestoreWriteAllowed, normalizeWatchedAt, normalizeWatchRecord, mediaToWatchRecord,
  validateWatchRecord, invalidateHistoryDerivedCaches, findWatchedByAnyMediaKey,
}) {
  // --- Playstate -------------------------------------------------------------
  const selectPlaystateByTitleStmt = db.prepare("SELECT * FROM playstate WHERE media_type = ? AND title_lower = ?");
  const selectPlaystateByImdbStmt = db.prepare("SELECT * FROM playstate WHERE media_type = ? AND imdb_id = ?");
  const selectPlaystateByTmdbStmt = db.prepare("SELECT * FROM playstate WHERE media_type = ? AND tmdb_id = ?");
  const selectPlaystateByTvdbStmt = db.prepare("SELECT * FROM playstate WHERE media_type = ? AND tvdb_id = ?");
  const upsertPlaystateStmt = db.prepare(
    `INSERT INTO playstate (media_key, title, title_lower, media_type, state, watched_at, last_source, sources, imdb_id, tmdb_id, tvdb_id, season, episode, poster_url, updated_at)
     VALUES (@media_key, @title, @title_lower, @media_type, @state, @watched_at, @last_source, @sources, @imdb_id, @tmdb_id, @tvdb_id, @season, @episode, @poster_url, @updated_at)
     ON CONFLICT(media_key) DO UPDATE SET title=excluded.title, title_lower=excluded.title_lower, media_type=excluded.media_type,
       state=excluded.state, watched_at=excluded.watched_at, last_source=excluded.last_source, sources=excluded.sources,
       imdb_id=excluded.imdb_id, tmdb_id=excluded.tmdb_id, tvdb_id=excluded.tvdb_id, season=excluded.season, episode=excluded.episode,
       poster_url=excluded.poster_url, updated_at=excluded.updated_at`,
  );
  const selectWatchedPlaystateStmt = db.prepare(
    "SELECT * FROM playstate WHERE state = 'watched' ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC LIMIT ? OFFSET ?",
  );
  const selectWatchedPlaystateSnapshotStmt = db.prepare(
    "SELECT * FROM playstate WHERE state = 'watched' AND COALESCE(updated_at, 0) <= ? ORDER BY COALESCE(updated_at, 0) DESC, media_key DESC LIMIT ? OFFSET ?",
  );
  const countWatchedPlaystateStmt = db.prepare("SELECT COUNT(*) AS c FROM playstate WHERE state = 'watched'");
  const countWatchedPlaystateSnapshotStmt = db.prepare(
    "SELECT COUNT(*) AS c FROM playstate WHERE state = 'watched' AND COALESCE(updated_at, 0) <= ?",
  );

  function playstateFromRow(row) {
    return {
      id: row.media_key,
      media_key: row.media_key,
      title: decodeBasicHtmlEntities(row.title || ""),
      media_type: row.media_type || "",
      watched_at: row.watched_at || "",
      state: row.state || "watched",
      source: row.last_source || "",
      sources: parseJson(row.sources, []) || [],
      imdb_id: row.imdb_id || null,
      tmdb_id: row.tmdb_id || null,
      tvdb_id: row.tvdb_id || null,
      season: row.season ?? null,
      episode: row.episode ?? null,
      poster_url: row.poster_url || null,
      updated_at: Number(row.updated_at || 0),
    };
  }

  function normalizePlaystateState(value = "watched") {
    const state = cleanString(value).toLowerCase();
    return ["unwatched", "unplayed"].includes(state) ? "unwatched" : "watched";
  }

  function playstateRecordFromMedia(media = {}, state = media?.syncAction || "watched", watchedAt = undefined) {
    const record = mediaToWatchRecord(
      {
        ...media,
        syncAction: normalizePlaystateState(state) === "unwatched" ? "unwatched" : "watched",
      },
      media?.source || "webhook",
    );
    if (watchedAt) record.watched_at = normalizeWatchedAt(watchedAt);
    return record;
  }

  // `mediaKey` pins the write to one exact key instead of the newest row that
  // shares any id: a caller that has just written a history row passes that row's
  // key, so an episode-id alias cannot take the write (the 19 September Slow
  // Horses review approval).
  // A new episode row goes under the show's single proven profile (decision 34
  // guard, as seriesIdsForEpisodeMedia applies it), not under the episode's own
  // ids or its title: those made alias and title-keyed rows the identity repair
  // then had to fold. Null when no profile applies; the row keeps its own key.
  function playstateRecordOnProvenProfile(normalized = {}) {
    if (normalized.media_type !== "episode") return null;
    const seriesIds = seriesIdsForEpisodeMedia(normalized);
    if (!seriesIds || !(seriesIds.imdb || seriesIds.tmdb || seriesIds.tvdb)) return null;
    return {
      ...normalized,
      imdb_id: seriesIds.imdb || null,
      tmdb_id: seriesIds.tmdb || null,
      tvdb_id: seriesIds.tvdb || null,
    };
  }

  function upsertPlaystateSync(record, stateOverride = undefined, { allowDuringRestore = false, mediaKey: pinnedKey = "", strictAudit = false } = {}) {
    let normalized = normalizeWatchRecord(record, record.source || "webhook"); assertOrderInsert(normalized);
    const errors = validateWatchRecord(normalized);
    if (errors.length) throw new Error(errors.join(", "));
    assertRestoreWriteAllowed(normalized.source, { allowDuringRestore });

    const state = normalizePlaystateState(stateOverride || normalized.sync_action);
    let identityMatches = pinnedKey ? [] : playstateRowsForIdentity(normalized);
    if (!pinnedKey && !identityMatches.length) {
      const keyed = playstateRecordOnProvenProfile(normalized);
      if (keyed) {
        normalized = keyed;
        identityMatches = playstateRowsForIdentity(normalized);
      }
    }
    const mediaKey = pinnedKey || identityMatches[0]?.media_key || mediaKeyFor(normalized);
    const existing = selectPlaystateStmt.get(mediaKey) || identityMatches[0];
    const sources = new Set(parseJson(existing?.sources, []) || []);
    if (normalized.source) sources.add(normalized.source);

    upsertPlaystateStmt.run({
      media_key: mediaKey,
      title: normalized.title,
      title_lower: normalized.title.toLowerCase(),
      media_type: normalized.media_type,
      state,
      watched_at: normalized.watched_at,
      last_source: normalized.source,
      sources: toJson([...sources].sort()),
      imdb_id: normalized.imdb_id || existing?.imdb_id || null,
      tmdb_id: normalized.tmdb_id || existing?.tmdb_id || null,
      tvdb_id: normalized.tvdb_id || existing?.tvdb_id || null,
      season: normalized.season,
      episode: normalized.episode,
      poster_url: normalized.poster_url || existing?.poster_url || null,
      updated_at: Date.now(),
    });
    // The same item can also sit under an older key (an episode first stored under its own IMDb ID). Left behind, that
    // row contradicts this one, so it follows the new state. A row with another IMDb or TMDB ID is not the same item.
    for (const row of playstateRowsForIdentity(normalized)) {
      const other = ["imdb_id", "tmdb_id"].some((name) => row[name] && normalized[name] && String(row[name]).toLowerCase() !== String(normalized[name]).toLowerCase());
      if (row.media_key === mediaKey || row.state === state || other) continue;
      updatePlaystateStateStmt.run(state, normalized.watched_at, normalized.source, row.sources, Date.now(), row.media_key);
    }

    recordWatchAuditEvent({
      eventType: "playstate_updated",
      timestamp: Date.now(),
      action: state,
      mediaKey,
      mediaType: normalized.media_type,
      title: normalized.title,
      source: normalized.source,
      ids: { imdb: normalized.imdb_id, tmdb: normalized.tmdb_id, tvdb: normalized.tvdb_id },
      season: normalized.season,
      episode: normalized.episode,
      details: `Plekt playstate set to ${state}.`,
      payload: { state, watchedAt: normalized.watched_at, sources: [...sources].sort() },
    }, { strict: strictAudit });

    return { mediaKey, state, record: normalized };
  }

  async function upsertPlaystate(record, stateOverride = undefined, { skipInvalidate = false, allowDuringRestore = false, mediaKey = "" } = {}) {
    const result = upsertPlaystateSync(record, stateOverride, { allowDuringRestore, mediaKey });
    if (!skipInvalidate) await invalidateHistoryDerivedCaches("upsertPlaystate");
    return result;
  }

  function upsertPlaystateForMediaSync(media, state = "watched", watchedAt = undefined, options = {}) {
    return upsertPlaystateSync(playstateRecordFromMedia(media, state, watchedAt), state, options);
  }

  async function upsertPlaystateForMedia(media, state = "watched", watchedAt = undefined, options = {}) {
    return upsertPlaystate(playstateRecordFromMedia(media, state, watchedAt), state, options);
  }

  function playstateRowsForIdentity(record = {}) {
    return identityRows(record, {
      imdb: selectPlaystateByImdbStmt,
      tmdb: selectPlaystateByTmdbStmt,
      tvdb: selectPlaystateByTvdbStmt,
    });
  }

  const updatePlaystateStateStmt = db.prepare(
    `UPDATE playstate
        SET state = ?, watched_at = ?, last_source = ?, sources = ?, updated_at = ?
      WHERE media_key = ?`,
  );

  function playstateRowsForMediaIdentity(record = {}) {
    const rows = [];
    const add = (row) => {
      if (row && !rows.some((existing) => existing.media_key === row.media_key)) rows.push(row);
    };
    add(selectPlaystateStmt.get(mediaKeyFor(record)));
    playstateRowsForIdentity(record).forEach(add);
    const sameShow = sameShowAs(record, namesDifferToChange);
    selectPlaystateByTitleStmt
      .all(record.media_type, record.title.toLowerCase())
      .filter((row) => sameEpisodeCoordinates(record, row) && sameShow(row))
      .forEach(add);
    if (record.media_type === "episode" && record.season != null && record.episode != null) {
      const showKey = canonicalShowTitleKey(showTitleFrom(record.title));
      if (showKey) playstateRowsForShowKey(record.season, record.episode, showKey)
        .filter((row) => canonicalShowTitleKey(showTitleFrom(row.title)) === showKey && sameShow(row))
        .forEach(add);
    }
    return rows;
  }

  // Row filter for title-only movie matches (exact-id rule): when both sides
  // carry an IMDb or TMDB id they must be equal, and a shared id that differs is
  // another film. When a side has no id the title match stands only if the years
  // agree; a trailing "(YYYY)" is the only year stored, so an unknown year agrees.
  // Movie TVDB ids are too sparse across providers to prove a different film.
  function sameFilmAs(media = {}, namesDiffer = namesDifferToChange) {
    const ids = media.ids || {};
    const imdb = cleanString(ids.imdb || media.imdb_id).toLowerCase();
    const tmdb = cleanString(ids.tmdb || media.tmdb_id);
    const titleYear = (value) => cleanString(value).match(/\((\d{4})\)\s*$/)?.[1] || "";
    const year = titleYear(media.title);
    return (row) => !namesDiffer(media, row)
      && !(imdb && cleanString(row.imdb_id) && cleanString(row.imdb_id).toLowerCase() !== imdb)
      && !(tmdb && cleanString(row.tmdb_id) && cleanString(row.tmdb_id) !== tmdb)
      && !(year && titleYear(row.title) && titleYear(row.title) !== year);
  }

  // Row filter for title/coordinate episode matches: false only for a row whose
  // ids prove it belongs to another show of the same title.
  function sameShowAs(reference = {}, namesDiffer = namesDifferToChange) {
    const referenceType = normalizeMediaType(reference.media_type || reference.mediaType || reference.type);
    if (referenceType === "movie") return sameFilmAs(reference, namesDiffer);
    if (referenceType !== "episode") return () => true;
    const showTitle = showTitleFrom(reference.show_title || reference.showTitle || reference.title || "");
    const referenceIds = mediaIdsForShowMatch(reference);
    return (row) => !namesDiffer(reference, row, true)
      && !episodeRecordsNameDifferentShows(showTitle, referenceIds, mediaIdsForShowMatch(row));
  }

  // A rematch can leave one playstate row per provider identity. Updating only
  // the key selected by upsertPlaystateSync lets a newer alias win on the next
  // lookup, which is why an episode that was just marked unwatched could appear
  // watched again after an SSE refresh. Explicit state transitions converge all
  // known aliases while preserving the historical watched_at on watch rows.
  function setPlaystateForMediaIdentitySync(
    media,
    state = "watched",
    watchedAt = undefined,
    options = {},
  ) {
    const normalized = playstateRecordFromMedia(media, state, watchedAt);
    const result = upsertPlaystateSync(normalized, state, options);
    const rows = playstateRowsForMediaIdentity(normalized);
    const keys = new Set(rows.map((row) => row.media_key).filter(Boolean));
    if (result.mediaKey) keys.add(result.mediaKey);
    const normalizedState = normalizePlaystateState(state);
    const timestamp = Date.now();
    const watchedStamp = normalized.watched_at;
    for (const row of rows) {
      const sources = new Set(parseJson(row.sources, []) || []);
      if (normalized.source) sources.add(normalized.source);
      updatePlaystateStateStmt.run(
        normalizedState,
        watchedStamp,
        normalized.source || row.last_source || "",
        toJson([...sources].sort()),
        timestamp,
        row.media_key,
      );
    }
    return { ...result, mediaKeys: [...keys] };
  }

  async function setPlaystateForMediaIdentity(media, state = "watched", watchedAt = undefined, options = {}) {
    const result = setPlaystateForMediaIdentitySync(media, state, watchedAt, options);
    if (!options.skipInvalidate) await invalidateHistoryDerivedCaches("setPlaystateForMediaIdentity");
    return result;
  }

  let storedTitleFilms;
  function selectStoredTitleFilms() {
    storedTitleFilms ||= db.prepare("SELECT * FROM playstate WHERE media_type = 'movie' AND media_key LIKE '%:title:u.%'");
    return storedTitleFilms.all();
  }

  // `accepts` can turn down a row before the newest is chosen (see plannedItemState.js).
  function getPlaystateForMediaSync(media, { accepts = null } = {}) {
    const record = playstateRecordFromMedia(media, media?.syncAction || "watched");
    const exact = selectPlaystateStmt.get(mediaKeyFor(record));
    const sameShow = sameShowAs(record, namesDifferToRecognise);
    const related = selectPlaystateByTitleStmt
      .all(record.media_type, record.title.toLowerCase())
      .filter((row) => sameEpisodeCoordinates(record, row) && sameShow(row));
    // Same rematch/legacy-normalization gap as findWatchedByAnyMediaKey: none
    // of the exact matches above catch a show whose title changed (a trailing
    // "(YYYY)" only one side carries) alongside a provider-id rematch. Compare
    // every playstate row at this season+episode by normalized show title
    // before concluding there's no existing state for this episode.
    // A film's punctuation makes another stored key ("u."), which the exact
    // title read above misses. Only those rows are compared by title.
    const titleKey = record.media_type === "movie" ? canonicalTitleKey(record.title) : "";
    if (titleKey && /:title:u\./.test(mediaKeyFor({ ...record, ids: {} }))) {
      const recognised = recognisedTitleKey(record.title);
      related.push(...selectStoredTitleFilms().filter((row) => recognisedTitleKey(row.title) === recognised && sameShow(row)));
    }
    let identities;
    let byShowTitle = [];
    if (record.media_type === "episode" && record.season != null && record.episode != null) {
      const showKey = canonicalShowTitleKey(showTitleFrom(record.title));
      const rows = playstateRowsForShowKey(record.season, record.episode, showKey, record);
      const recognised = recognisedShowTitleKey(showTitleFrom(record.title));
      if (showKey) byShowTitle = rows.filter(row => recognisedShowTitleKey(showTitleFrom(row.title)) === recognised && sameShow(row));
      // That read already contains every possible ID match. Preserve
      // identityRows' provider priority for ties without loading whole series.
      identities = [];
      const seen = new Set();
      for (const field of ["imdb_id", "tmdb_id", "tvdb_id"]) {
        if (!record[field]) continue;
        const id = String(record[field]);
        for (const row of rows) {
          if (row[field] !== id || seen.has(row.media_key)) continue;
          seen.add(row.media_key);
          identities.push(row);
        }
      }
    } else {
      identities = playstateRowsForIdentity(record);
    }
    // A rematch can leave more than one playstate row for the same real item.
    // The exact key is not automatically canonical: it can be an older watched
    // pointer while a newer unwatched decision lives under a provider-id alias
    // (or the reverse). Compare it with every related identity and title row so
    // the latest transition wins across the whole item, not merely within the
    // key shape supplied by the current caller.
    const found = [exact, ...identities, ...related, ...byShowTitle];
    const row = newestByUpdatedAt(accepts ? found.filter((entry) => entry && accepts(playstateFromRow(entry))) : found);
    return row ? playstateFromRow(row) : null;
  }

  async function getPlaystateForMedia(media) {
    return getPlaystateForMediaSync(media);
  }

  // The playstate table is the current canonical pointer.  The history fallback
  // keeps older databases (including imports created before playstate rows were
  // written) authoritative until their next dispatch repairs that pointer.
  async function getCanonicalWatchState(media) {
    const playstate = await getPlaystateForMedia(media);
    if (playstate?.state === "watched" || playstate?.state === "unwatched") return playstate.state;
    const watched = await findWatchedByAnyMediaKey(media).catch(() => null);
    return watched ? "watched" : null;
  }

  async function listWatchedPlaystateRowsForReplay({ limit = 25, offset = 0, snapshotAt = undefined } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    const safeSnapshotAt = Number(snapshotAt);
    const rows = Number.isFinite(safeSnapshotAt) && safeSnapshotAt > 0
      ? selectWatchedPlaystateSnapshotStmt.all(safeSnapshotAt, safeLimit, safeOffset)
      : selectWatchedPlaystateStmt.all(safeLimit, safeOffset);
    return rows.map(playstateFromRow);
  }

  async function countWatchedPlaystateRows({ snapshotAt = undefined } = {}) {
    const safeSnapshotAt = Number(snapshotAt);
    const row = Number.isFinite(safeSnapshotAt) && safeSnapshotAt > 0
      ? countWatchedPlaystateSnapshotStmt.get(safeSnapshotAt)
      : countWatchedPlaystateStmt.get();
    return row.c || 0;
  }

  return {
    playstateRecordFromMedia, upsertPlaystateSync, upsertPlaystate, upsertPlaystateForMediaSync,
    upsertPlaystateForMedia, setPlaystateForMediaIdentitySync, setPlaystateForMediaIdentity,
    getPlaystateForMediaSync, getPlaystateForMedia, getCanonicalWatchState,
    listWatchedPlaystateRowsForReplay, countWatchedPlaystateRows, upsertPlaystateStmt,
    playstateRowsForIdentity, sameFilmAs, sameShowAs,
  };
}
