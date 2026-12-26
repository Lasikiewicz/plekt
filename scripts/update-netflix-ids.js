// Refreshes server/resources/netflix-ids.json: which TMDB title a Netflix title number belongs to.
// The pairs come from Wikidata (CC0). Run by hand: node scripts/update-netflix-ids.js
import fs from "node:fs";

const OUTPUT = new URL("../server/resources/netflix-ids.json", import.meta.url);
const NETFLIX_ID = "P1874";
const TMDB_ID = { movie: "P4947", tv: "P4983" };

async function pairs(property) {
  const query = `SELECT ?netflix ?tmdb WHERE { ?item wdt:${NETFLIX_ID} ?netflix; wdt:${property} ?tmdb }`;
  const response = await fetch(`https://query.wikidata.org/sparql?query=${encodeURIComponent(query)}`, { headers: { Accept: "text/csv", "User-Agent": "plekt-netflix-ids/1.0 (https://github.com/Lasikiewicz/plekt)" } });
  if (!response.ok) throw new Error(`Wikidata answered ${response.status}`);
  const found = new Map();
  for (const line of (await response.text()).trim().split(/\r?\n/).slice(1)) {
    const [netflix, tmdb] = line.split(",");
    if (!/^\d+$/.test(netflix) || !/^\d+$/.test(tmdb)) continue;
    // A number with two titles says nothing.
    found.set(netflix, found.has(netflix) && found.get(netflix) !== Number(tmdb) ? 0 : Number(tmdb));
  }
  return Object.fromEntries([...found].filter(([, tmdb]) => tmdb));
}

const [movie, tv] = await Promise.all([pairs(TMDB_ID.movie), pairs(TMDB_ID.tv)]);
if (Object.keys(movie).length < 20_000 || Object.keys(tv).length < 4_000) throw new Error("Wikidata answered with too few titles, so the file is left as it is");
fs.writeFileSync(OUTPUT, `${JSON.stringify({ schemaVersion: 1, source: "https://www.wikidata.org/", licence: "CC0-1.0", generatedAt: new Date().toISOString(), movie, tv })}\n`);
console.log(`Wrote ${Object.keys(movie).length} films and ${Object.keys(tv).length} shows.`);
