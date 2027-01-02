// One comparison for film and show titles, in any script. Title searches, Force
// Sync, imports and tracker writes use it to decide that two records are the
// same item, so it must never treat two titles as equal because their letters
// were thrown away.
//
// - A title whose letters and digits are all ASCII gives exactly what the older
//   ASCII-only comparison gave, whatever punctuation or symbols it contains.
// - Any other title keeps every letter, digit and vowel sign of its script.
//   Composed and decomposed, and full-width and half-width, spellings are equal.
//   Apostrophes typed as letters ("Hawaiʻi", "Сімʼя") count as punctuation.
//   Accents count: "Bão" is not "Bảo", and "Pokémon" is not "Pokemon".
// - An empty key means "no title to compare" and must never match.

const ASCII_ONLY = /^[\x00-\x7f]*$/;
const WORD = /[\p{L}\p{N}\p{M}]/u;
// U+02B9 to U+02BF are apostrophes, primes and half rings that Unicode calls letters.
const NON_WORD = /(?:[^\p{L}\p{N}\p{M}]|[\u02b9-\u02bf])+/gu;
// Joiners, variation selectors, keycap marks and the Arabic stretching line (U+0640)
// change how text is drawn, not what it says.
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Me}\u0640]+/gu;

// NFKC turns "Alien³" into "Alien3" and "1½" into "11⁄2", which could equal an
// unrelated title, so superscripts, fractions and circled numbers (\p{No}) stay.
function joinForms(value, storage) {
  if (!storage) return value.replace(/[^\p{No}]+/gu, (run) => run.normalize("NFKC"));
  // Storage keeps symbols such as ™, which a comparison removes before NFKC
  // can expand them to letters. Normalize runs to join half-width kana.
  return value.replace(/[\p{L}\p{Nd}\p{Nl}\p{M}]+|[^\p{No}]/gu, run => {
    const folded = run.normalize("NFKC");
    return !WORD.test(run) && WORD.test(folded) ? run : folded;
  });
}

// One spelling for every Unicode form of a title, with its punctuation kept.
// The stored keys for titles without provider ids build on this too.
export function unifyTitleText(value = "", storage = false) {
  const text = String(value ?? "");
  if (ASCII_ONLY.test(text)) return text.toLowerCase().replace(/\s+/g, " ").trim();
  return joinForms(joinForms(text.normalize("NFC").replace(INVISIBLE, ""), storage === true).toLowerCase(), storage === true)
    // Lower-casing splits "İ" into "i" and a dot, and writes a final Greek sigma its own way.
    .replace(/i\u0307/g, "i")
    .replace(/ς/g, "σ")
    .replace(/\s+/g, " ")
    .trim();
}

function asciiKey(text, separator) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, separator).trim();
}

function hasNonAsciiWord(text) {
  if (ASCII_ONLY.test(text)) return false;
  return WORD.test(text.replace(INVISIBLE, "").replace(NON_WORD, "").replace(/[\x00-\x7f]+/g, ""));
}

// The letters and digits of a title, joined by `separator`. Empty for a title without any.
export function titleMatchKey(value = "", { separator = "" } = {}) {
  const text = String(value ?? "");
  if (!hasNonAsciiWord(text)) return asciiKey(text, separator);
  // Symbols go before the forms are joined, or "™" would become the letters "TM".
  const words = text.normalize("NFC").replace(INVISIBLE, "").replace(NON_WORD, separator || "");
  return unifyTitleText(words).replace(NON_WORD, separator).trim();
}

// As titleMatchKey, but a title made only of punctuation ("$", "!!!") is
// identified by that punctuation. Empty only for a title with no text.
export function titleIdentityKey(value = "") {
  const key = titleMatchKey(value);
  if (key) return key;
  const text = unifyTitleText(value);
  return text ? `=${text}` : "";
}

export function sameTitle(left = "", right = "") {
  const key = titleIdentityKey(left);
  return key !== "" && key === titleIdentityKey(right);
}

// Ignores a "(YYYY)" anywhere in either title. The caller compares the years.
export function sameTitleIgnoringYear(left = "", right = "") {
  const withoutYear = (value) => String(value ?? "").replace(/\(\d{4}\)/g, "");
  return sameTitle(withoutYear(left), withoutYear(right));
}

// True when the stored key of a title without provider ids cannot hold its
// letters, so that other titles can have the same stored key.
export function titleSharesStoredKey(value = "") {
  return hasNonAsciiWord(String(value ?? "")) || titleMatchKey(value) === "";
}

// titleMatchKey for lookups that choose or rewrite provider ids. They have
// always skipped a title without an ASCII letter or digit, and still do: the
// stored rows of those titles share one key until each has its own.
export function titleKeyWithAsciiPart(value = "", { separator = " " } = {}) {
  return asciiKey(String(value ?? ""), separator) ? titleMatchKey(value, { separator }) : "";
}

// Personal data (ratings, watchlist, playlists, Up Next) compares titles two
// ways. An ordinary title keeps the caller's own ASCII slug for both.

// As the stored key tells titles apart. The server hashes the same spelling
// that the browser compares here.
export function exactTitleName(title = "", slug) {
  const text = String(title ?? "").trim();
  if (!titleSharesStoredKey(text)) return slug(text);
  const folded = unifyTitleText(text, true);
  if (!folded) return slug(text);
  return /^[a-z0-9]+$/.test(folded) ? folded : `u.${folded}`;
}

// Names that differ only in punctuation are one title, as for English.
export function recognisedTitleName(title = "", slug) {
  const text = String(title ?? "").trim();
  return titleSharesStoredKey(text) ? titleIdentityKey(text) : slug(text);
}
