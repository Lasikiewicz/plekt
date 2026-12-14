// Build conservative logical-media groups for reconciliation. Provider IDs for
// episodes MUST identify the series, not the individual episode. Callers must
// resolve that distinction before providing a record to this module.
const NAMESPACES = ["imdb", "tmdb", "tvdb"];

function mediaOf(record) {
  return record.media || record;
}

function normalizeRecord(record, index) {
  const media = mediaOf(record);
  const type = String(media.media_type || media.mediaType || media.type || "").toLowerCase();
  const normalizedType = type === "show" ? "episode" : type;
  const season = Number(media.season);
  const episode = Number(media.episode);
  const coordinateValid = normalizedType !== "episode"
    || (media.season != null && media.episode != null && Number.isInteger(season) && season >= 0 && Number.isInteger(episode) && episode > 0);
  const ids = {};
  for (const namespace of NAMESPACES) {
    const raw = media.ids?.[namespace] ?? media[`${namespace}_id`] ?? media[`${namespace}Id`];
    const value = String(raw ?? "").trim().toLowerCase();
    if (value) ids[namespace] = value;
  }
  const coordinate = normalizedType === "episode" ? `${season}:${episode}` : "";
  const episodeIds = {};
  for (const namespace of NAMESPACES) {
    const value = String(media.episodeIds?.[namespace] ?? "").trim().toLowerCase();
    if (value) episodeIds[namespace] = value;
  }
  const title = String(media.title || "").trim().toLowerCase();
  // Provider adapters declare idScope "series" for episodes. A record with no
  // declared scope (a Plekt row) may hold episode-level IDs; it is classified
  // against the episode IDs the providers report in groupReconciliationRecords.
  const scopeUnknown = normalizedType === "episode" && !media.idScope;
  return { index, record, type: normalizedType, coordinate, ids, episodeIds, title, scopeUnknown,
    baseReason: !["movie", "episode"].includes(normalizedType) ? "unsupported_media_type"
      : !coordinateValid ? "invalid_episode_coordinate"
        : normalizedType === "episode" && media.idScope === "episode" ? "episode_id_not_series_id" : null };
}

function finalizeReason(row) {
  row.reason = row.baseReason || (!Object.keys(row.ids).length ? "missing_verified_id" : null);
  return row;
}

function conflicts(left, right) {
  return NAMESPACES.some((name) => left.ids[name] && right.ids[name] && left.ids[name] !== right.ids[name]);
}

// Surface, never resolve, groups that need Manual Review: alias joins, same
// title remakes, alternate episode ordering and ID reuse across media types.
function flagGroups(groups, groupRows) {
  const flagged = [];
  const push = (reason, indexes) => flagged.push({ reason, groups: indexes.map((index) => groups[index]) });
  groups.forEach((group, index) => { if (group.multipleIds) push("multiple_ids", [index]); });
  const byTitle = new Map();
  const byEpisodeId = new Map();
  const byIdType = new Map();
  groupRows.forEach((rows, index) => {
    const first = rows[0];
    if (first.title) {
      const key = `${first.type}|${first.coordinate}|${first.title}`;
      if (!byTitle.has(key)) byTitle.set(key, new Set());
      byTitle.get(key).add(index);
    }
    for (const row of rows) {
      for (const [namespace, value] of Object.entries(row.episodeIds)) {
        const key = `${namespace}|${value}`;
        if (!byEpisodeId.has(key)) byEpisodeId.set(key, new Set());
        byEpisodeId.get(key).add(index);
      }
      for (const [namespace, value] of Object.entries(row.ids)) {
        if (namespace === "tmdb") continue; // TMDB reuses numbers across movies and shows
        const key = `${namespace}|${value}`;
        if (!byIdType.has(key)) byIdType.set(key, new Map());
        const types = byIdType.get(key);
        if (!types.has(row.type)) types.set(row.type, new Set());
        types.get(row.type).add(index);
      }
    }
  });
  // Same title and position but no shared verified ID: a possible remake.
  // Movies with different verified IMDb/TMDB ids are different films, not a
  // remake to review; only same-title movie groups with no conflicting shared
  // id (for example IMDb on one, TMDB on the other) stay flagged.
  const groupIds = (index) => {
    const ids = {};
    for (const row of groupRows[index]) for (const [name, value] of Object.entries(row.ids)) ids[name] ??= value;
    return { ids };
  };
  for (const indexes of byTitle.values()) {
    let list = [...indexes];
    if (groupRows[list[0]][0].type === "movie") {
      list = list.filter((a) => list.some((b) => b !== a && !conflicts(groupIds(a), groupIds(b))));
    }
    if (list.length > 1) push("ambiguous_same_title", list);
  }
  // The same episode ID at two coordinates means the providers order episodes differently.
  for (const indexes of byEpisodeId.values()) if (indexes.size > 1) push("alternate_episode_order", [...indexes]);
  // One ID value used as both a movie ID and a series/episode ID.
  for (const types of byIdType.values()) {
    if (types.size > 1) push("episode_series_id_mismatch", [...new Set([...types.values()].flatMap((set) => [...set]))]);
  }
  return flagged;
}

/**
 * Group only by shared verified IDs and media coordinates; never by title.
 * Any connected component containing conflicting IDs is wholly ambiguous,
 * including its bridge records, rather than silently choosing one identity.
 * Input records remain intact to retain per-connection copies and states.
 */
export function groupReconciliationRecords(records = []) {
  const normalized = records.map(normalizeRecord);
  // Episode-level IDs reported by providers. A scope-unknown episode ID that
  // matches one is episode scope and is never compared against series IDs.
  const knownEpisodeIds = new Set();
  for (const row of normalized) for (const [name, value] of Object.entries(row.episodeIds)) knownEpisodeIds.add(`${name}|${value}`);
  for (const row of normalized) {
    if (row.scopeUnknown) {
      for (const [name, value] of Object.entries(row.ids)) {
        if (knownEpisodeIds.has(`${name}|${value}`)) { row.episodeIds[name] ??= value; delete row.ids[name]; }
      }
    }
    finalizeReason(row);
  }
  const parents = normalized.map((_, index) => index);
  const find = (index) => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  };
  const indexById = new Map();
  for (const row of normalized) {
    if (row.reason) continue;
    for (const [namespace, value] of Object.entries(row.ids)) {
      const token = `${row.type}|${row.coordinate}|${namespace}|${value}`;
      const previous = indexById.get(token);
      if (previous !== undefined) {
        const a = find(row.index);
        const b = find(previous);
        if (a !== b) parents[a] = b;
      } else indexById.set(token, row.index);
    }
  }
  const components = new Map();
  for (const row of normalized) {
    if (row.reason) continue;
    const root = find(row.index);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(row);
  }
  const groups = [];
  const groupRows = [];
  const ambiguous = normalized.filter((row) => row.reason).map((row) => ({ reason: row.reason, records: [row.record] }));
  for (const rows of components.values()) {
    const ids = {};
    let conflict = false;
    for (const row of rows) {
      if (conflicts({ ids }, row)) conflict = true;
      for (const [name, value] of Object.entries(row.ids)) ids[name] ??= value;
    }
    if (conflict) {
      // Conflicts involving an unclassifiable episode scope are not proof of
      // a real clash, so they go to review as ambiguous scope instead.
      ambiguous.push({ reason: rows.some((row) => row.scopeUnknown) ? "unclassified_id_scope" : "conflicting_verified_ids",
        records: rows.map((row) => row.record) });
      continue;
    }
    const idSets = new Set(rows.map((row) => JSON.stringify(Object.entries(row.ids).sort())));
    groupRows.push(rows);
    groups.push({ type: rows[0].type, season: rows[0].type === "episode" ? Number(mediaOf(rows[0].record).season) : undefined,
      episode: rows[0].type === "episode" ? Number(mediaOf(rows[0].record).episode) : undefined,
      ids, multipleIds: idSets.size > 1, records: rows.map((row) => row.record) });
  }
  return { groups, ambiguous, flagged: flagGroups(groups, groupRows) };
}

/** Resolve policy from known observations only. Missing state is not unwatched. */
export function resolveReconciliationState(records, { mode, connectionId } = {}) {
  const canonical = records.filter((record) => record.source === "plekt");
  const providers = records.filter((record) => record.source === "provider"
    && (mode !== "merge_app" || record.connectionId === connectionId));
  if (!["plekt", "merge_all", "merge_app"].includes(mode) || (mode === "merge_app" && !connectionId)) {
    throw new Error("Invalid reconciliation mode or missing connection");
  }
  const relevant = mode === "plekt" ? canonical : [...canonical, ...providers];
  const current = relevant.filter((record) => record.kind === "playstate" && ["watched", "unwatched"].includes(record.state));
  // History is fallback only when no current canonical state exists. In merge
  // modes provider observations are current and must not be overridden by an
  // older canonical history entry.
  const canonicalCurrent = canonical.filter((record) => record.kind === "playstate" && ["watched", "unwatched"].includes(record.state));
  const canonicalHistory = canonical.filter((record) => record.kind === "history" && ["watched", "unwatched"].includes(record.state))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const selected = [...current, ...(!canonicalCurrent.length && canonicalHistory.length ? [canonicalHistory[0]] : [])];
  const canonicalConflict = mode === "plekt" && new Set(canonicalCurrent.map((record) => record.state)).size > 1;
  const state = canonicalConflict ? null : selected.some((record) => record.state === "watched") ? "watched"
    : selected.some((record) => record.state === "unwatched") ? "unwatched" : null;
  const progress = relevant.filter((record) => record.kind === "progress" && record.updatedAt != null && record.positionMs != null
    && Number.isFinite(Number(record.updatedAt)) && Number(record.updatedAt) > 0
    && Number.isFinite(Number(record.positionMs)) && Number(record.positionMs) >= 0)
    .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
  // Equal-time divergent positions are ambiguous; do not choose by array order.
  const newest = progress[0];
  const progressConflict = newest && progress.some((record) => Number(record.updatedAt) === Number(newest.updatedAt)
    && Number(record.positionMs) !== Number(newest.positionMs));
  const plektUnwatch = state === "unwatched" && canonicalCurrent.some((record) => record.state === "unwatched" && record.plektUnwatch === true);
  return { state, plektUnwatch, canonicalConflict, progress: newest && !progressConflict ? { positionMs: Number(newest.positionMs), updatedAt: Number(newest.updatedAt) } : null,
    progressConflict: Boolean(progressConflict) };
}
