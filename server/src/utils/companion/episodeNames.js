// Finds an episode whose name the service writes a little differently from TMDB. Pure.
// docs/companion.md has how often this was right on a real history.
const ARTICLES = new Set(["a", "an", "the"]);
const LEAST_WORDS = 4;
const NEAR = 0.85;
const RIVAL = 0.6;
const LIKELY = 0.5;

const words = (text) => String(text || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/['’]/g, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N}*]+/gu, " ").trim().split(" ").filter(Boolean);

/** An episode's own words: without a counter in front, the show's name in front, and articles. */
function nameWords(name, showTitle) {
  let own = words(String(name || "").replace(/^\s*(?:S\d+\.?\s*E\d+\s*[∙·:.-]|\d{1,3}\.)\s*/iu, ""));
  const show = words(showTitle);
  if (show.length > 1 && own.length > show.length && show.every((word, index) => own[index] === word)) own = own.slice(own[show.length] === "presents" ? show.length + 1 : show.length);
  const kept = own.filter((word) => !ARTICLES.has(word));
  return kept.length ? kept : own;
}

const numbersIn = (list) => list.filter((word) => /^\d+$/.test(word)).join(" ");

function likeness(one, other) {
  if (!one.length || !other.length || numbersIn(one) !== numbersIn(other)) return 0;
  const [a, b] = [new Set(one), new Set(other)];
  return (2 * [...a].filter((word) => b.has(word)).length) / (a.size + b.size);
}

/** The one episode with this name, or null. A long name may differ in a word when no other episode comes close. */
export function closeEpisode(name, showTitle, episodes) {
  if (/^\s*(?:episode|part|chapter)\s+\d+\s*$/i.test(name)) return null;
  const wanted = nameWords(name, showTitle);
  const rated = episodes.map((episode) => ({ episode, own: nameWords(episode.name, showTitle) }))
    .map(({ episode, own }) => ({ episode, own, value: own.join(" ") === wanted.join(" ") ? 2 : likeness(wanted, own) })).sort((a, b) => b.value - a.value);
  const [best, next] = rated;
  if (!best || !wanted.length) return null;
  if (best.value === 2) return next?.value === 2 ? null : best.episode;
  const long = Math.min(wanted.length, best.own.length) >= LEAST_WORDS;
  return long && best.value >= NEAR && !(next?.value > RIVAL) ? best.episode : null;
}

/** True when a name supports an episode that something else already points to. */
export const supportsEpisode = (name, showTitle, episode) => likeness(nameWords(name, showTitle), nameWords(episode.name, showTitle)) >= LIKELY;
