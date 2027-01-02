// The title part of a ratings, watchlist, playlist, Up Next or artwork key. An
// ordinary title keeps each store's ASCII slug byte for byte. A title that slug
// cannot hold takes the watch-history rule (titleKeyPart). Frozen on disk.
import { titleKeyPart } from "./mediaRecordIdentity.js";
import { titleSharesStoredKey } from "./titleMatch.js";

export function personalTitlePart(title, slug) {
  const text = String(title ?? "").trim();
  return titleSharesStoredKey(text) ? titleKeyPart(text) : slug(text);
}
