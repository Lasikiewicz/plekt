// Netflix gives a season's episodes ids that follow each other, and the next season starts after a gap.
// So an id says which episode something is, even when Netflix only calls it "Episode 5" or uses a
// name TMDB does not have. Pure. docs/companion.md has how often each rule was right on a real history.
const DAY = 86_400_000;
const MOST_ANSWERS = 400;
const MOST_GROUPS = 40;
const LEAST_NEIGHBOURS = 3;
const NEAR = 3;

const keyOf = (season, episode) => `${season}:${episode}`;

function seasonsOf(episodes) {
  const seasons = new Map();
  for (const episode of episodes) {
    if (!(episode.season_number > 0)) continue;
    if (!seasons.has(episode.season_number)) seasons.set(episode.season_number, new Map());
    seasons.get(episode.season_number).set(episode.episode_number, episode);
  }
  return new Map([...seasons].sort(([a], [b]) => a - b));
}

/** Immediate known neighbours on both sides, in one unbroken run of ids, say which episode lies between them. Wider gaps or one side make it likely. */
function besideKnown(item, known, byKey) {
  const below = known.findLast((other) => other.id < item.id);
  const above = known.find((other) => other.id > item.id);
  const from = (other) => {
    const run = other ? known.filter((each) => each.season === other.season && each.id - each.episode === other.id - other.episode) : [];
    return run.length < LEAST_NEIGHBOURS ? undefined : byKey.get(keyOf(other.season, other.episode + item.id - other.id));
  };
  const near = (other) => (other && Math.abs(other.id - item.id) <= NEAR ? from(other) : undefined);
  const both = from(below);
  if (both && both === from(above)) {
    const immediate = item.id - below.id === 1 && above.id - item.id === 1;
    return { episode: both, certain: Boolean(item.number || immediate) };
  }
  const [one, other] = [near(below), near(above)];
  return one && other && one !== other ? {} : { episode: one || other, certain: false };
}

/**
 * Every way to give the groups seasons that never go down. A group is a run of ids whose numbers belong
 * together: { base, numbers: Map(number -> watchedAt), season? }. Netflix can split one season into two
 * runs, so neighbours may share a season when no number is in both. `specials` are known ones, { id, aired }:
 * a season with lower ids was shown before it and one with higher ids after it.
 */
function placements(groups, seasons, specials) {
  const list = [...seasons.keys()];
  const size = (season) => Math.max(...seasons.get(season).keys());
  const fits = ({ base, numbers, season: known }, season) => (known !== undefined ? known === season
    : [...numbers].every(([number, watchedAt]) => {
      const episode = seasons.get(season).get(number);
      const aired = Date.parse(episode?.air_date || "");
      return episode && !(aired > watchedAt + DAY)
        && !specials.some((special) => (base < special.id ? aired > special.aired : aired < special.aired));
    }));
  const apart = (index, chosen, season) => groups.every((group, other) => other >= index || chosen[other] !== season
    || [...groups[index].numbers.keys()].every((number) => !group.numbers.has(number)));
  const answers = [];
  const place = (index, chosen) => {
    if (answers.length > MOST_ANSWERS) return;
    if (index === groups.length) { answers.push(chosen); return; }
    const before = chosen.at(-1);
    const gap = index ? groups[index].base - groups[index - 1].base : 0;
    for (const season of list) {
      if (index && (season < before || (season === before && !apart(index, chosen, season)))) continue;
      if (index && season !== before) {
        if (gap < size(before)) continue;
        // One id lies between two seasons that follow each other: the second season itself.
        if (gap === size(before) + 1 && season !== list[list.indexOf(before) + 1]) continue;
      }
      if (fits(groups[index], season)) place(index + 1, [...chosen, season]);
    }
  };
  place(0, []);
  return { answers, list };
}

function seasonOfGroups(groups, seasons, specials) {
  const found = new Map();
  if (!groups.length || groups.length > MOST_GROUPS) return found;
  const { answers, list } = placements(groups, seasons, specials);
  if (!answers.length || answers.length > MOST_ANSWERS) return found;
  const known = groups.filter((group) => group.season !== undefined);
  // Inverted known seasons or one known season split across multiple id blocks mean the show's ids are not strictly monotonic.
  const monotonic = known.every((group, index) => !index || (group.base > known[index - 1].base && group.season > known[index - 1].season));
  // Somebody with several seasons, each from its first episode, began at the first one.
  const inOrder = list.slice(0, groups.length);
  const fromTheStart = groups.length > 1 && groups.every((group) => group.season === undefined && group.numbers.has(1))
    && answers.some((answer) => answer.every((season, index) => season === inOrder[index]));
  for (const [index, group] of groups.entries()) {
    if (group.season !== undefined) continue;
    const possible = [...new Set(answers.map((answer) => answer[index]))];
    if (possible.length === 1) {
      const fullSeason = !known.length || (group.numbers.has(1) && group.numbers.size >= LEAST_NEIGHBOURS);
      found.set(group, { season: possible[0], certain: monotonic && fullSeason });
    } else if (fromTheStart) found.set(group, { season: inOrder[index], certain: true });
    else {
      // Begun at episode 1 after the season before it: very likely the next one, but the user confirms it.
      const last = groups[index - 1];
      const before = last && (last.season ?? found.get(last)?.season);
      const next = before && list[list.indexOf(before) + 1];
      const started = Math.min(...group.numbers.values());
      if (next && group.numbers.has(1) && possible.includes(next) && started > Math.min(...last.numbers.values())) found.set(group, { season: next, certain: false });
    }
  }
  return found;
}

/**
 * `items` are one show's Netflix episodes: { id, number, watchedAt, season, episode }, with season and
 * episode when they are matched and number for "Episode 5". `episodes` is the show's TMDB list.
 * Returns a Map of id to { episode, certain } for those that are not matched.
 */
export function episodesByNumber(items, episodes) {
  const answers = new Map();
  const seasons = seasonsOf(episodes);
  if (!seasons.size) return answers;
  const byKey = new Map([...seasons].flatMap(([season, list]) => [...list].map(([number, episode]) => [keyOf(season, number), episode])));
  const known = items.filter((item) => item.season > 0 && byKey.has(keyOf(item.season, item.episode))).sort((a, b) => a.id - b.id);
  const open = items.filter((item) => item.season == null);
  const taken = new Set(known.map((item) => keyOf(item.season, item.episode)));
  const give = (item, episode, certain) => {
    const key = episode && keyOf(episode.season_number, episode.episode_number);
    if (!episode || taken.has(key) || Date.parse(episode.air_date || "") > item.watchedAt + DAY) return;
    taken.add(key);
    answers.set(item.id, { episode, certain });
  };
  for (const item of open) {
    const { episode, certain } = besideKnown(item, known, byKey);
    // A plain number has its own rules below, which are better than a neighbour on one side.
    if (item.number ? certain && item.number === episode.episode_number : episode) give(item, episode, certain);
  }
  const groups = new Map();
  const add = (id, number, watchedAt, season) => {
    const key = `${id - number}|${season ?? ""}`;
    if (!groups.has(key)) groups.set(key, { base: id - number, numbers: new Map(), season, items: [] });
    groups.get(key).numbers.set(number, watchedAt);
    return groups.get(key);
  };
  for (const item of known) add(item.id, item.episode, item.watchedAt, item.season);
  const left = open.filter((item) => item.number && !answers.has(item.id));
  for (const item of left) {
    const same = [...groups.values()].filter((group) => group.season !== undefined && group.base === item.id - item.number);
    if (same.length === 1) give(item, byKey.get(keyOf(same[0].season, item.number)), true);
    else add(item.id, item.number, item.watchedAt).items.push(item);
  }
  const dates = new Map(episodes.filter((episode) => episode.season_number === 0).map((episode) => [episode.episode_number, Date.parse(episode.air_date || "")]));
  const specials = items.filter((item) => item.season === 0 && dates.get(item.episode) > 0).map((item) => ({ id: item.id, aired: dates.get(item.episode) }));
  const ordered = [...groups.values()].sort((a, b) => a.base - b.base);
  for (const [group, { season, certain }] of seasonOfGroups(ordered, seasons, specials)) {
    for (const item of group.items) give(item, byKey.get(keyOf(season, item.number)), certain);
  }
  return answers;
}
