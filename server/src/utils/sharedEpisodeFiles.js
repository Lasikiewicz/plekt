// One file can hold several episodes (Emby and Jellyfin IndexNumberEnd). The
// server keeps one played mark for the file, so it stands for each of them: an
// import records each, and a write is held while Plekt holds one otherwise.
import { getCachedHistory, mediaKeyFor } from "./dataRepo.js";
import { byNewest, plannedItemStateSync, plektShowsDiffer } from "./plannedItemState.js";
import { isEmbyLikePlayed } from "./watchDates.js";
import { sameTitleIgnoringYear } from "./titleMatch.js";
import { compareIds, idsClash, idsOf, showNameOf } from "./titleResolver.js";

const MOST_EPISODES = 10; // as a webhook records a range

// The episode numbers a server item holds, whether it is the server's own row or a scanned item.
// At most MOST_EPISODES are listed; a file claiming more also says its claimedEnd.
export function fileEpisodes(item = {}) {
  const first = Number(item.IndexNumber ?? item.episode);
  const end = Number(item.IndexNumberEnd ?? item.episodeEnd);
  if (!Number.isInteger(first)) return [];
  const count = Number.isInteger(end) && end > first ? end - first + 1 : 1;
  const numbers = Array.from({ length: Math.min(count, MOST_EPISODES) }, (_, at) => first + at);
  if (count > MOST_EPISODES) numbers.claimedEnd = end;
  return numbers;
}

const holds = (numbers, episode) => numbers.includes(episode)
  || (episode > numbers[0] && episode <= numbers.claimedEnd);

// Same ids, or the same name unless the ids are those of two shows of that name.
function sameShow(left, media) {
  const [ids, other] = [idsOf(left), idsOf(media)];
  if (compareIds(ids, other) === "same") return true;
  if (idsClash(ids, other, { type: "episode" }) && (media.sharedIdOnly || plektShowsDiffer(showNameOf(media.title), ids, other))) return false;
  return sameTitleIgnoringYear(showNameOf(left.title), showNameOf(media.title));
}

// The scanned items on one destination whose file holds this episode and another.
export function sharedFilesOn(items, target, media) {
  if (media.type !== "episode") return [];
  const here = (item) => (target.connectionId
    ? [item.targetKey, item.connectionId].some((key) => key && (key === target.targetKey || key === target.connectionId))
    : item.source === target.provider);
  return items.filter((item) => here(item) && item.season === media.season
    && holds(fileEpisodes(item), media.episode) && sameShow(item, media));
}

const label = (season, number) => `S${String(season).padStart(2, "0")}E${String(number).padStart(2, "0")}`;

// Does this server item's file hold that episode? Only for leaving a watch as it
// is, so a file over the cap holds all it claims.
export const fileHolds = (item, media) => media.type === "episode" && item.season === media.season
  && holds(fileEpisodes(item), media.episode) && sameShow(item, media);

// The same question for many episodes of one set of items.
export function fileIndex(items = []) {
  const byEpisode = new Map();
  const long = []; // a file over the cap holds more than it lists
  for (const item of items) {
    const numbers = fileEpisodes(item);
    if (numbers.claimedEnd) { long.push(item); continue; }
    for (const number of numbers) {
      const key = `${item.season}:${number}`;
      if (!byEpisode.has(key)) byEpisode.set(key, []);
      byEpisode.get(key).push(item);
    }
  }
  return (media) => [...(byEpisode.get(`${media.season}:${media.episode}`) || []), ...long].some((item) => fileHolds(item, media));
}

// For an import. A server lists a file as its first episode; every other one gets
// its own entry, without what belongs to the first alone: its title and its own
// ids. A file claiming more than can be checked adds none.
function episodesOf(item, numbers, onHeld, showName, entry) {
  if (numbers.length < 2) return [item];
  const first = { ...item, sharedFile: true };
  if (!numbers.claimedEnd) return [first, ...numbers.slice(1).map((number) => entry(number))];
  const season = item.ParentIndexNumber ?? item.season;
  onHeld(item, `"${showName} - ${label(season, numbers[0])}": one file claims episodes ${label(season, numbers[0])}-E${String(numbers.claimedEnd).padStart(2, "0")}, more than ${MOST_EPISODES}, so only ${label(season, numbers[0])} was imported. Check the file's episode numbers on the server.`);
  return [first];
}

// Items as the Force Sync planner maps them.
export function withEveryScannedEpisode(items = [], onHeld = () => {}) {
  return items.flatMap((item) => {
    const numbers = item.type === "episode" && item.season != null ? fileEpisodes(item) : [];
    const showName = numbers.length > 1 ? showNameOf(item.title) : "";
    return episodesOf(item, numbers, onHeld, showName, (episode) => {
      const { episodeEnd, episodeIds, ...shared } = item;
      return { ...shared, episode, title: `${showName} - ${label(item.season, episode)}`, episodeTitle: null, sharedFile: true };
    });
  });
}

// Items as Emby and Jellyfin list them.
export function withEveryListedEpisode(rows = [], onHeld = () => {}) {
  return rows.flatMap((row) => {
    const numbers = row.Type === "Episode" && row.ParentIndexNumber != null ? fileEpisodes(row) : [];
    return episodesOf(row, numbers, onHeld, row.SeriesName, (number) => ({
      ...row, IndexNumber: number, IndexNumberEnd: undefined, Name: "", ProviderIds: {}, sharedFile: true, addedFromFile: true,
    }));
  });
}

// Plekt's state of one episode of a file: its saved state, else its newest
// history row, else null.
function episodeStates(historyRows, getState) {
  let byPlace = null;
  const place = (season, number) => `${Number(season)}:${Number(number)}`;
  const rowsAt = (season, number) => {
    if (!byPlace) {
      byPlace = new Map();
      for (const row of historyRows) {
        if (row.media_type !== "episode" || row.season == null || row.episode == null) continue;
        const key = place(row.season, row.episode);
        if (!byPlace.has(key)) byPlace.set(key, []);
        byPlace.get(key).push(row);
      }
    }
    return byPlace.get(place(season, number)) || [];
  };
  return (media, season, number) => {
    const sibling = {
      title: `${showNameOf(media.title)} - ${label(season, number)}`, type: "episode", season, episode: number, ids: media.ids || {},
      ...(media.sharedIdOnly ? { sharedIdOnly: true } : {}),
    };
    let saved = getState?.(sibling, mediaKeyFor(sibling), { sharedIdOnly: media.sharedIdOnly === true });
    // Found by name alone, and another show's: only a state under this show's own ids counts.
    if (saved && typeof saved === "object" && saved.title && !sameShow(saved, sibling)) saved = getState(sibling, mediaKeyFor(sibling), { sharedIdOnly: true });
    if (saved?.state) return saved.state;
    const [newest] = rowsAt(season, number).filter((row) => sameShow(row, media)).sort(byNewest);
    if (!newest) return null;
    return ["unwatched", "unplayed"].includes(String(newest.sync_action || "").toLowerCase()) ? "unwatched" : "watched";
  };
}

// An import never records an episode of a shared file that Plekt does not hold as
// watched but knows: that would undo the hold on writing to the file.
export function sharedEpisodeHeldUnwatched(historyRows = []) {
  const stateOf = episodeStates(historyRows, plannedItemStateSync);
  return (media) => media.type === "episode" && ![null, "watched"].includes(stateOf(media, media.season, media.episode));
}

// Why marking a file `expected` would change an episode Plekt holds otherwise, or
// "". An episode Plekt knows nothing about holds nothing to change. The state of
// `written`, the episode a write is for, is that write and is not checked.
export function sharedFileConflicts(historyRows = [], getState = null) {
  const stateOf = episodeStates(historyRows, getState);
  return (media, season, numbers, expected, written = null) => {
    if (numbers.length < 2) return "";
    if (numbers.claimedEnd) return `Not marked ${expected}: one file claims episodes ${label(season, numbers[0])}-E${String(numbers.claimedEnd).padStart(2, "0")}, more than ${MOST_EPISODES}, so they cannot all be checked. Check the file's episode numbers on the server.`;
    const others = numbers.filter((number) => number !== written && ![null, expected].includes(stateOf(media, season, number)));
    if (!others.length) return "";
    return `Not marked ${expected}: one file holds episodes ${label(season, numbers[0])}-E${String(numbers.at(-1)).padStart(2, "0")}, and Plekt does not hold ${others.map((number) => label(season, number)).join(", ")} as ${expected}. Mark them the same in Plekt, then run the sync again.`;
  };
}

// A media's own season or episode number, else the one in its title.
const numberOf = (media, field, group) => Number((media[field] ?? "") !== "" ? media[field] : String(media.title || "").match(/S(\d+)E(\d+)/i)?.[group]);
const episodeOf = (media) => numberOf(media, "episode", 2);

// What the file holds is unknown, so nothing is written. As a 404 the client looks the
// episode up again, and reports a failed write if that finds no file it can read.
async function readFile(readItem, id) {
  const item = await readItem(id);
  if (item) return item;
  throw Object.assign(new Error(`Could not read item ${id} to see which episodes its file holds, so nothing was written to it`), { status: 404 });
}

// For a write: the client asks once it has found the item, which can hold more
// episodes than the one meant. An item known only by its ID is first read with
// `readItem`. Plekt's state is read at that moment.
export function sharedFileHold(media, expected, readItem = null) {
  return async (items) => {
    if (media.type !== "episode") return "";
    const listed = await Promise.all(items.map(async (item) => (item.IndexNumber == null && readItem ? readFile(readItem, item.Id) : item)));
    const shared = listed.filter((item) => fileEpisodes(item).length > 1);
    if (!shared.length) return "";
    const conflict = sharedFileConflicts(await getCachedHistory(), plannedItemStateSync);
    const why = shared.map((item) => conflict(media, item.ParentIndexNumber, fileEpisodes(item), expected, episodeOf(media))).find(Boolean) || "";
    if (why) console.log(`[HELD] ${media.title}: ${why}`);
    return why;
  };
}

// A resume position is written with Played: false, which takes the played mark
// off the whole file. Only a file the server has as played can lose one.
export function sharedFileResumeHold(media, readItem) {
  return async (items) => {
    if (media.type !== "episode") return "";
    const played = [];
    for (const item of items) {
      if (item.IndexNumber != null && fileEpisodes(item).length < 2) continue;
      if (!readItem) continue;
      const now = await readFile(readItem, item.Id);
      if (isEmbyLikePlayed(now)) played.push(now);
    }
    const why = await sharedFileHold(media, "unwatched")(played);
    return why && `Resume position not sent, as it would unmark the whole file. ${why}`;
  };
}

// The files that hold an episode as a later one of theirs. A server lists a file
// under its first episode only, so a mark of the second would find nothing.
export function filesHolding(episodesByCoordinate, media) {
  const season = numberOf(media, "season", 1);
  const episode = episodeOf(media);
  return [...episodesByCoordinate.values()].flat().filter((item) => {
    const numbers = fileEpisodes(item);
    return numbers.length > 1 && Number(item.ParentIndexNumber) === season && holds(numbers, episode);
  });
}
