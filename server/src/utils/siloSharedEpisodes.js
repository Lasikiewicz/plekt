// Silo (v0.24 and later) lists a file holding several episodes, such as S01E01-E02, as one row:
// the first episode, with the later ones under spanned_episodes. Its season and series counts still
// include every episode. A later episode carries only its ID, number and title, so its watched state
// and copies are unknown here and must be read from the episode itself, never assumed.
const idOf = (episode) => String(episode?.content_id ?? episode?.contentId ?? episode?.id ?? "").trim();

export function expandSharedEpisodes(episodes) {
  const rows = Array.isArray(episodes) ? episodes : [];
  const seen = new Set(rows.map(idOf));
  return rows.flatMap((row) => {
    const parts = row?.spanned_episodes ?? row?.spannedEpisodes;
    if (!Array.isArray(parts)) return [row];
    const season = row.season_number ?? row.seasonNumber ?? row.season;
    const added = [];
    for (const part of parts) {
      const id = idOf(part);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      added.push({ content_id: id, type: "episode", season_number: season, episode_number: part.episode_number ?? part.episodeNumber, title: part.title, shared_file_of: idOf(row) });
    }
    return [row, ...added];
  });
}

// The same list with the later episodes' own watched state. readDetail(contentId) returns { item, notFound }.
export async function expandSharedEpisodesWithState(episodes, readDetail) {
  const result = [];
  for (const episode of expandSharedEpisodes(episodes)) {
    if (!episode?.shared_file_of) { result.push(episode); continue; }
    const detail = await readDetail(episode.content_id);
    if (!detail?.item || detail.notFound) continue;
    result.push({ ...episode, user_state: detail.item.user_state ?? detail.item.userState ?? detail.item.user_data ?? detail.item.userData });
  }
  return result;
}
