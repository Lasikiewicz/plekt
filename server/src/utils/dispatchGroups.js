// Groups retry candidates by the item they are about.
import { mediaKeyFor, normalizeMediaType, showTitleFrom, recognisedTitleKey } from "./mediaRecordIdentity.js";

// Classify retry candidates using the complete history as identity context.
// Rows describing one remote item share a dispatch group and must be serialized
// to preserve loop-detection semantics; distinct groups may run concurrently.
// Same-event subgroups retain the repository's existing chained ten-minute
// duplicate policy, but callers must not inherit outcomes for low-confidence
// title-only groups.
//
// Written as steps (eventLoop.js), because the context is every row of the library.
export function createDispatchGroupSteps({ showGroupKeySteps, movieGroupKeySteps }) {
  function* contextKeys(type, candidates, contextRows, keySteps) {
    if (!candidates.some((row) => normalizeMediaType(row.media_type) === type)) return new Map();
    const context = [];
    let seen = 0;
    for (const row of contextRows) {
      if (row && normalizeMediaType(row.media_type) === type) context.push(row);
      if (++seen % 256 === 0) yield;
    }
    return yield* keySteps(context);
  }

  return function* dispatchGroupSteps(candidateRows, contextRows, windowMs) {
    const candidates = candidateRows.filter(Boolean);
    const episodeKeys = yield* contextKeys("episode", candidates, contextRows, showGroupKeySteps);
    const movieKeys = yield* contextKeys("movie", candidates, contextRows, movieGroupKeySteps);
    const groups = new Map();

    for (const row of candidates) {
      const type = normalizeMediaType(row.media_type);
      let identityKey;
      if (type === "episode") {
        const showKey = episodeKeys.get(row)
          || `title:${recognisedTitleKey(row.show_title || showTitleFrom(row.title)) || "unknown-show"}`;
        identityKey = `episode|${showKey}|s:${row.season ?? "unknown"}|e:${row.episode ?? "unknown"}`;
      } else if (type === "movie") {
        identityKey = `movie|${movieKeys.get(row) || `title:${recognisedTitleKey(row.title) || "unknown-movie"}`}`;
      } else {
        identityKey = `${type || "media"}|${mediaKeyFor(row)}`;
      }
      if (!groups.has(identityKey)) {
        groups.set(identityKey, {
          key: identityKey,
          confidence: identityKey.includes("|title:") ? "low" : "high",
          rows: [],
          sameEventGroups: [],
        });
      }
      groups.get(identityKey).rows.push(row);
    }

    for (const group of groups.values()) {
      const ordered = [...group.rows].sort((a, b) => (Date.parse(a.watched_at) || 0) - (Date.parse(b.watched_at) || 0));
      let event = [];
      let previous = null;
      for (const row of ordered) {
        const current = Date.parse(row.watched_at) || 0;
        if (event.length && current - previous > windowMs) {
          group.sameEventGroups.push(event);
          event = [];
        }
        event.push(row);
        previous = current;
      }
      if (event.length) group.sameEventGroups.push(event);
    }

    return [...groups.values()];
  };
}
