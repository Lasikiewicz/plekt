// Sync Activity text for an item a media server does hold, but only in libraries
// the user has not ticked for monitoring. The wording keeps the "No matching ..."
// opening that not-found checks (Manual Watch review, notification suppression)
// already accept, because nothing was written there.

/** Library ids, only when every denial is an unselected library with a known id. */
export function unmonitoredLibraryIds(decisions = []) {
  const list = Array.isArray(decisions) ? decisions : [];
  if (!list.length || !list.every((decision) => decision?.status === "unselected" && String(decision.libraryId ?? "").trim())) return [];
  return [...new Set(list.map((decision) => String(decision.libraryId).trim()))];
}

export function unmonitoredLibraryDetail(label, media = {}, libraryIds = []) {
  const ids = Array.isArray(libraryIds) ? libraryIds.filter(Boolean) : [];
  if (!ids.length) return "";
  const opening = media?.type === "episode" ? "No matching episode was found" : "No matching item found";
  const where = ids.length === 1 ? `${label} library ${ids[0]}, which is` : `${label} libraries ${ids.join(", ")}, which are`;
  return `${opening} in monitored libraries; it is only in ${where} not monitored`;
}
