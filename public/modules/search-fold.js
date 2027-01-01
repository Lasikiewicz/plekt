// The one rule for matching a search against stored text, used by the server
// (server/src/utils/searchText.js) and by the browser's own filters, so both
// find the same rows. No imports: Node loads this file as it is.

export const SEARCH_TERM_LIMIT = 120;

// Cuts by code point, so an emoji at the limit is not split in two, and never
// between a letter and its accent, which would search for a different letter.
export function clipSearch(value) {
  const text = String(value || "");
  if (text.length <= SEARCH_TERM_LIMIT) return text;
  const points = Array.from(text.normalize("NFC"));
  let end = SEARCH_TERM_LIMIT;
  while (end > 0 && /^\p{M}$/u.test(points[end] || "")) end -= 1;
  return points.slice(0, end || SEARCH_TERM_LIMIT).join("");
}

export function isAsciiSearch(search) {
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7f]*$/.test(String(search || ""));
}

// Lower case, one form for accented letters and one Greek sigma. Accents stay.
function foldSearchText(value) {
  return String(value).toLowerCase().normalize("NFC").replaceAll("ς", "σ");
}

// A literal substring test. An ASCII term is matched as it always was; any
// other term is folded, and so is the text. No text never matches.
export function searchTextMatcher(search) {
  const fold = isAsciiSearch(search) ? (value) => String(value).toLowerCase() : foldSearchText;
  const needle = fold(search || "");
  return (text) => text !== null && text !== undefined && fold(text).includes(needle);
}
