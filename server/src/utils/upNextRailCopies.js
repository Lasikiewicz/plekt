import { orderCoordinate } from "./episodeOrderUpNext.js";
import { normalizeUpNextCandidate } from "./upNextIdentity.js";
import { providerEpisodeId } from "./upNextLibraryLookup.js";

const same = (a, b) => a?.season === b.season && a.episode === b.episode;

function conflictingIds(provider, copies, expected = {}) {
  const ids = copies.map(({ episode }) => normalizeUpNextCandidate({ provider, item: episode }));
  return ["tvdb", "tmdb", "imdb"].some(kind => {
    const field = `episode_${kind}_id`;
    return new Set([expected, ...ids].map(row => row[field]).filter(Boolean).map(String)).size > 1;
  });
}

// A provider may expose several native versions at one coordinate. Only one
// rail nudge is needed, but every copy must be safe before choosing it.
export function checkRailCopies({ provider, item, coordinate, ordered, target, predecessor, played, position }) {
  const targets = ordered.filter(row => same(row.coordinate, target.coordinate));
  const previous = predecessor ? ordered.filter(row => same(row.coordinate, predecessor.coordinate)) : [];
  const targetIds = targets.map(row => providerEpisodeId(provider, row.episode));
  const predecessorIds = previous.map(row => providerEpisodeId(provider, row.episode));
  const result = { targetIds, predecessorIds };
  if (targets.some(row => !same(orderCoordinate(provider, row.episode, item, row.coordinate), coordinate))
      || conflictingIds(provider, targets, item) || conflictingIds(provider, previous)) {
    return { ...result, reason: "Episode IDs or numbering disagree. Verify the episode before refreshing the rail." };
  }
  if (targets.some(row => row !== target && played(provider, row.episode))) {
    return { ...result, reason: "Another copy of the target is watched. Check watched state in Full Sync." };
  }
  if ([...targets, ...previous].some(row => row !== target && position(provider, row.episode) > 0)) {
    return { ...result, reason: "A target or predecessor copy has resume progress. It was left untouched." };
  }
  return result;
}
