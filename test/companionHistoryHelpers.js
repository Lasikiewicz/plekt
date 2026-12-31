// A made-up browser for the Companion history tests: it uploads plays and runs the
// Companion job. Call makeTempDataDir() before importing this file.
import assert from "node:assert/strict";

process.env.TMDB_API_KEY = "test-key";
process.env.PLEKT_DISABLE_METADATA_PREFETCH = "1";
process.env.PLEKT_CREDENTIAL_KEY ||= "11".repeat(32);
const { db } = await import("../server/src/db.js");
const { runCompanionChunk } = await import("../server/src/utils/companion/job.js");
const { rememberMatch } = await import("../server/src/utils/companion/matches.js");
const { applyCompanionFirstSync, storeCompanionUpload } = await import("../server/src/utils/companion/observations.js");
const { companionState } = await import("../server/src/utils/companion/history.js");
const { createCompanionToken } = await import("../server/src/utils/companion/tokens.js");
const trackerRepo = await import("../server/src/utils/trackerConnectionRepo.js");
const { invalidateHistoryDerivedCaches } = await import("../server/src/utils/dataRepo.js");

export { db };
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const iso = (time) => new Date(time).toISOString();

// Runtime in minutes. `films` have tmdb ids 10 and up, the show has tmdb id 900.
export const FILMS = { arrival: ["10", "Arrival", 116], heat: ["11", "Heat", 170], unknown: ["12", "No Runtime", 0] };
const indexRuntimes = () => new Map(Object.values(FILMS).map(([id, , runtime]) => [id, runtime]));
let runtimes = indexRuntimes();
export const SHOW = { tmdbId: "900", title: "The Boys", runtime: 60 };
const filmMatch = ([tmdbId, title]) => ({ mediaType: "movie", tmdbId, title, year: "2016", posterPath: "/p.jpg", releaseDate: "2016-11-10" });
const episodeMatch = (...episodes) => ({ mediaType: "episode", tmdbId: SHOW.tmdbId, title: SHOW.title, year: "2019", posterPath: "", releaseDate: "2019-07-25",
  episodes: episodes.map((episode) => ({ season: 1, episode, title: `Part ${episode}`, airDate: "2019-07-25" })) });

export const outages = { runtimes: false };
export const jobOptions = {
  metadataAnswers: async () => !outages.runtimes,
  getRuntimeDetails: async ({ mediaType, tmdbId }) => {
    if (outages.runtimes) throw Object.assign(new Error("TMDB request failed with 503"), { status: 503 });
    if (mediaType === "tv") return { id: Number(tmdbId), external_ids: { imdb_id: "tt900", tvdb_id: 9000 } };
    return { id: Number(tmdbId), imdb_id: `tt${tmdbId}`, runtime: runtimes.get(tmdbId) ?? 100 };
  },
  getSeasonLists: async () => [{ season: 1, episodes: Array.from({ length: 30 }, (_, index) => ({ id: 9000 + index, season_number: 1, episode_number: index + 1, name: `Part ${index + 1}`, runtime: SHOW.runtime })) }],
};

const TABLES = ["companion_watch_links", "companion_observations", "companion_first_syncs", "companion_matches", "companion_tokens", "companion_deletions", "companion_state",
  "background_jobs", "rewatch_runs", "manual_watch_reviews", "tracker_write_intents", "tracker_item_state", "tracker_play_history", "tracker_connections", "sync_history",
  "watch_history", "playstate", "playback_progress", "personal_watchlist", "loop_keys"];

/** One browser. `finished` profiles upload normally; `importing` ones are in their first sync. */
export function browser({ service = "netflix", profileId = "P1", mode = "finished", cutoff = Date.now() - 30 * DAY, timeZone = "UTC" } = {}) {
  const token = { id: createCompanionToken("Chrome").browser.id };
  const base = { service, profileId, profileName: "Jason", client: { version: "1", browser: "chrome" }, timeZone };
  const firstSync = (action, now, importId = "", takeover = false) => applyCompanionFirstSync({ ...base, historyId: companionState().history_id, importId, action, takeover }, token, now);
  let importId = mode === "importing" ? firstSync("start", cutoff, "", true).importId : "";
  if (mode === "finished") firstSync("skip", cutoff);
  return {
    upload(items, now = Date.now()) {
      return storeCompanionUpload({ ...base, historyId: companionState().history_id, importId, items: [items].flat().map((item) => ({ item })) }, token, now).map((entry) => entry.reason || entry.result);
    },
    finish() { firstSync("finish", Date.now(), importId); importId = ""; },
    restart() { importId = firstSync("start", Date.now(), "", true).importId; },
    /** The user gave this browser a new token. What it remembers of the import stays. */
    reconnect() { token.id = createCompanionToken("Chrome again").browser.id; },
  };
}

const remember = (service, serviceItemId, serviceTitle, match) => rememberMatch({ service, serviceItemId, serviceTitle, match, now: 1 });
const play = (kind, serviceItemId, title, watchedAt, extra) => ({ kind, contentType: "main", serviceItemId, title, episodeTitle: "", season: null, episode: null, year: null, watchedAt, progress: 96, serviceFinished: false, ...extra });

/** Items as the extension reports them, already matched to a title. */
export function film(name, watchedAt, extra = {}) {
  const found = FILMS[name];
  for (const service of ["netflix", "primevideo"]) remember(service, name, found[1], filmMatch(found));
  return play("movie", name, found[1], watchedAt, extra);
}
export function episode(numbers, watchedAt, extra = {}) {
  const list = [numbers].flat();
  const id = `e${list.join("-")}`;
  for (const service of ["netflix", "primevideo"]) remember(service, id, SHOW.title, episodeMatch(...list));
  return play("episode", id, SHOW.title, watchedAt, { episodeTitle: list.map((number) => `Part ${number}`).join(" / "), season: 1, episode: list[0], ...extra });
}

export async function record(options = {}) {
  // Fixtures can add thousands of films before a job. Index once for all chunks.
  runtimes = indexRuntimes();
  for (let turn = 0; turn < 200; turn += 1) {
    const result = await runCompanionChunk({ ...jobOptions, ...options });
    if (!result.more) return result;
  }
  return assert.fail("the Companion job never finished");
}

const parsed = (row) => ({ ...row, provenance: JSON.parse(row.watch_provenance || "null") });
export const history = (where = "1") => db.prepare(`SELECT * FROM watch_history WHERE ${where} ORDER BY watched_at, id`).all().map(parsed);
export const items = () => db.prepare("SELECT * FROM companion_observations ORDER BY id").all().map((row) => ({ ...row, reasons: JSON.parse(row.reasons) }));
export const statuses = () => items().map((row) => [row.status, ...row.reasons].join(" "));
export const intents = () => db.prepare("SELECT * FROM tracker_write_intents ORDER BY provider, id").all();

export function connectTrackers(...providers) {
  for (const provider of providers.length ? providers : ["trakt", "simkl"]) {
    trackerRepo.saveTrackerConnection({ provider, status: "connected", remoteUserId: `${provider}-user`, remoteUsername: "tester", clientId: "client", clientSecret: "secret", accessToken: "access", refreshToken: "refresh",
      accessTokenExpiresAt: Date.now() + 30 * DAY, initialSyncMode: "baseline", baselineComplete: true, lastValidatedAt: Date.now() });
  }
}

export async function reset() {
  for (const table of TABLES) db.prepare(`DELETE FROM ${table}`).run();
  outages.runtimes = false;
  await invalidateHistoryDerivedCaches("test");
}
