// Copies of one Plex title: the same item listed twice, or one episode or movie in several libraries.

export function dedupePlexItemsByRatingKey(items = []) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = String(item?.ratingKey || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * One item for each separate watched state. Plex keeps that state per `guid`, so marking one copy marks
 * every copy with the same guid, and marking each of them would count a play for each. A copy whose guid
 * cannot be read keeps its own write.
 */
export async function onePlexItemPerWatchState(items = [], readItem) {
  if (items.length < 2) return items;
  const guids = await Promise.all(items.map(async (item) => (
    item.guid || (await readItem(item.ratingKey).catch(() => null))?.guid || `item:${item.ratingKey}`
  )));
  return items.filter((_, index) => guids.indexOf(guids[index]) === index);
}
