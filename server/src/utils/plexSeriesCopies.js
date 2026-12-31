// Plex lists a show once for each library it is in, such as one for 4K. These readers cover every copy.
import { fetchPlexMetadataItem, fetchPlexSeriesEpisodes, findPlexSeries, invalidatePlexSeriesIdentity, plexSectionMonitored, samePlexIdentityAcrossLibraries } from "./plexClient.js";
import { parsePlexGuids } from "./parsers.js";

// The show Plex named by its rating key, or by that of one of its seasons. Null when its details cannot be read.
async function announcedShow(config, ratingKey) {
  try {
    const item = await fetchPlexMetadataItem(config, ratingKey);
    return item?.type === "season" ? await fetchPlexMetadataItem(config, item.parentRatingKey) : item;
  } catch (error) {
    console.warn(`Plex show ${ratingKey} could not be read: ${error.message}`);
    return null;
  }
}

// Of the copies found, the ones that are the announced show. A title search can also give another show with the same title.
async function copiesOfAnnounced(config, announced, ratingKey, copies, unreadCopies) {
  const kept = [announced || { ratingKey }];
  for (const copy of announced ? copies : []) {
    if (String(copy.ratingKey) === String(kept[0].ratingKey)) continue;
    let known = copy;
    if (!samePlexIdentityAcrossLibraries(announced, copy) && !copy.Guid?.length) {
      try { known = await fetchPlexMetadataItem(config, copy.ratingKey) || copy; } catch { unreadCopies.push(copy); }
    }
    if (samePlexIdentityAcrossLibraries(announced, known)) kept.push(copy);
  }
  return kept;
}

/**
 * The episode lists of a show, one per copy, in the order Plex lists the copies. `failures` holds the error of each
 * copy that could not be read, also one a title search could not identify. Throws when no copy could be read.
 *
 * `monitoredOnly` leaves out copies in libraries Plekt does not monitor and gives those libraries in
 * `unmonitoredLibraryIds`. `refresh` looks the copies up again, for a copy that was only just added, and
 * `announcedKey` is the rating key Plex gave for that show or season. Then only copies that are that same show count, and
 * `announced` holds its details.
 */
export async function fetchPlexSeriesCopies(config, media, { monitoredOnly = false, refresh = false, announcedKey = "" } = {}) {
  const announced = announcedKey ? await announcedShow(config, String(announcedKey)) : null;
  const ownIds = announced ? parsePlexGuids(announced) : {};
  const lookup = { ...media, unreadCopies: [], ...(announced ? { title: announced.title || media.title } : {}), ...(Object.values(ownIds).some(Boolean) ? { ids: ownIds } : {}) };
  if (refresh) invalidatePlexSeriesIdentity(config, lookup);
  const found = await findPlexSeries(config, lookup);
  let copies = found?.ratingKey ? found.__compoundItems || [found] : [];
  if (announcedKey) copies = await copiesOfAnnounced(config, announced, String(announcedKey), copies, lookup.unreadCopies);
  media.unreadCopies?.push(...lookup.unreadCopies);
  const unmonitored = new Set();
  const monitored = (item) => {
    const kept = !monitoredOnly || plexSectionMonitored(config, item.librarySectionID);
    if (!kept) unmonitored.add(String(item.librarySectionID));
    return kept;
  };
  const wanted = copies.filter(monitored);
  // A copy whose IDs could not be read may be this show, so the answer without it is not complete.
  const unread = lookup.unreadCopies.filter(monitored)
    .map((copy) => new Error(`Plex could not read the IDs of "${copy.title}" (${copy.ratingKey}), which may be another copy of this show`));
  const read = await Promise.allSettled(wanted.map((copy) => fetchPlexSeriesEpisodes(config, media, copy)));
  const failures = [...read.filter((result) => result.status === "rejected").map((result) => result.reason), ...unread];
  const lists = read.filter((result) => result.status === "fulfilled").map((result) => result.value || []);
  if (failures.length && !lists.length) throw failures[0];
  // Plex may name the library only on the episodes.
  const kept = lists.map((list) => ({ list: list.filter(monitored), left: list.length })).filter(({ list, left }) => list.length || !left);
  return { copies: kept.map(({ list }) => list), failures, unmonitoredLibraryIds: [...unmonitored], announced };
}

/**
 * The episodes of every copy in one list, so an episode in two libraries is there twice. The list has `incomplete`
 * set when a copy could not be read; with `strict` that throws instead. Do not match a TVDB order against this list:
 * it takes an episode that is there twice for a wrong file. Use the separate lists for that.
 */
export async function fetchEveryPlexCopyEpisodes(config, media, { strict = false, ...options } = {}) {
  const { copies, failures } = await fetchPlexSeriesCopies(config, media, options);
  if (strict && failures.length) throw failures[0];
  return Object.assign(copies.flat(), failures.length ? { incomplete: true } : {});
}
