// The `realistic` profile of generate-synthetic-library.js.
//
// The default profile is one clean watch per title from one source, which makes
// identity matching, grouping and deduplication cheaper than on a real library.
// This one adds what real histories contain, at the rates below, for the admin
// and any number of extra users. Everything comes from the seed and a fixed base
// date, so the same parameters always give the same rows.

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;

export const REALISTIC_BASE_DATE = "2026-06-01T20:00:00.000Z";

// Chance per title (ids) or per row (the rest). Published in the marker file.
export const REALISTIC_RATES = Object.freeze({
  movieWithoutImdb: 0.05,
  movieWithoutTmdb: 0.04,
  movieWithoutTvdb: 0.85,
  showWithoutImdb: 0.45,
  showWithoutTmdb: 0.2,
  showWithoutTvdb: 0.08,
  // A missing id is stored as an empty string this often, and as NULL otherwise.
  missingIdIsEmptyString: 0.5,
  // An older row of a title whose ids were only found later.
  rowWithoutAnyId: 0.02,
  // Of the rows left after the first watch of every title:
  echoOfSameWatch: 0.15,
  unwatch: 0.05,
  // Of all rows:
  sameDateAsPreviousRow: 0.04,
  nullDate: 0.001,
  malformedDate: 0.0005,
  rowWithoutArtwork: 0.3,
  createdByBulkImport: 0.35,
});

const MALFORMED_DATES = ["", "unknown", "0000-00-00T00:00:00Z", "2024-13-45T99:00:00Z"];
const SOURCES = ["plex", "plex", "plex", "emby", "emby", "jellyfin", "trakt"];
const LIVE_LOG_ROWS = 20_000; // LIVE_CHANGE_MAX_ROWS in db.js
const BURST_ROWS = 40;
const CURRENT_PROGRESS_SCHEMA = 999; // never older than showProgressCache.js expects

/** Row counts per kind for a history of this size, when they are not given. */
export function realisticShape(historyRows) {
  return {
    movies: Math.max(1, Math.round(historyRows * 0.06)),
    shows: Math.max(1, Math.round(historyRows * 0.012)),
    episodesPerShow: 50,
  };
}

function settledTelemetry(source, index) {
  const targets = ["plex", "emby", "jellyfin", "trakt"].filter((target) => target !== source);
  return [
    `Origin: ${source}`,
    "Loop-check: Passed",
    "Dispatch status: success",
    "Details: Watch event received from webhook; sync completed.",
    ...targets.map((target, position) => `Target ${target}${target === "trakt" ? "" : ` [Server ${position + 1}]`} status: success - Marked watched (item ${100000 + ((index * 7 + position) % 90000)})`),
  ].join("\n");
}

function provenance({ source, index, watchedAt, imported, createdAt }) {
  return JSON.stringify({
    version: 1,
    source,
    ingest_path: imported ? "historical_import" : `${source}_webhook`,
    event: imported ? "" : "media.scrobble",
    phase: imported ? "" : "completed",
    item_id: String(100000 + (index % 90000)),
    session_id: imported ? "" : `session-${index}`,
    user: "synthetic-viewer",
    device: imported ? "" : `Device ${index % 5}`,
    device_id: "",
    client: imported ? "" : "Synthetic Player",
    client_version: "",
    source_timestamp: watchedAt || "",
    // Never empty: a row without it is given the time it is read.
    captured_at: new Date(createdAt).toISOString(),
    confidence: "exact",
    note: "",
  });
}

export function writeRealisticLibrary({
  db, runAs, users, episodesPerShow, posters, seed, helpers, extraHistoryColumns, writeShowProgress,
}) {
  const { makeRandom, titleFor, mediaKeyFor } = helpers;
  const baseMs = Date.parse(REALISTIC_BASE_DATE);
  const rates = REALISTIC_RATES;

  users.forEach((user, userIndex) => runAs(user.name, () => {
    const random = makeRandom(seed + userIndex * 7919);
    const chance = (rate) => random() < rate;
    const missing = () => (chance(rates.missingIdIsEmptyString) ? "" : null);
    const id = (missingRate, value) => (chance(missingRate) ? missing() : value);

    const items = [];
    const showProgress = {};
    for (let index = 0; index < user.movies; index += 1) {
      items.push({
        type: "movie", title: titleFor(index + 1, random), season: null, episode: null, showTitle: null, episodeTitle: null,
        imdb: id(rates.movieWithoutImdb, `tt${7000000 + index}`),
        tmdb: id(rates.movieWithoutTmdb, String(900000 + index)),
        tvdb: id(rates.movieWithoutTvdb, String(300000 + index)),
        poster: posters.length ? posters[index % posters.length] : null,
      });
    }
    for (let show = 0; show < user.shows; show += 1) {
      const showTitle = titleFor(show + 1, random);
      const ids = {
        imdb: id(rates.showWithoutImdb, `tt${2000000 + show}`),
        tmdb: id(rates.showWithoutTmdb, String(80000 + show)),
        tvdb: id(rates.showWithoutTvdb, String(400000 + show)),
      };
      // A running install has every show in this file. Without it the first start
      // looks each show up online, which would run through the measurements.
      showProgress[helpers.canonicalTitleKey(showTitle)] = {
        title: showTitle, tmdb_id: ids.tmdb || "", episode_count: episodesPerShow, total_episodes: episodesPerShow, total_checked_at: baseMs, schema_version: CURRENT_PROGRESS_SCHEMA,
      };
      for (let position = 0; position < episodesPerShow; position += 1) {
        const season = Math.floor(position / 10) + 1;
        const episode = (position % 10) + 1;
        items.push({
          type: "episode", season, episode, showTitle, episodeTitle: `Episode ${episode}`, ...ids,
          title: `${showTitle} - S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`,
          poster: posters.length ? posters[show % posters.length] : null,
        });
      }
    }
    // Shuffled, so movies and episodes are mixed in time like a real history.
    for (let index = items.length - 1; index > 0; index -= 1) {
      const other = Math.min(index, Math.floor(random() * (index + 1)));
      [items[index], items[other]] = [items[other], items[index]];
    }

    const spacingMs = Math.max(MINUTE_MS, Math.floor((5 * 365 * DAY_MS) / user.historyRows));
    const importedAt = baseMs - 200 * DAY_MS;
    const rows = [];
    let previous = null;
    for (let index = 0; index < user.historyRows; index += 1) {
      const first = index < items.length;
      // Echoes repeat the watch just before them from another server, minutes apart.
      const echo = !first && previous?.watchedMs && chance(rates.echoOfSameWatch);
      const item = first ? items[index] : echo ? previous.item : items[Math.min(items.length - 1, Math.floor(random() * items.length))];
      let watchedMs = echo ? previous.watchedMs + 2 * MINUTE_MS : baseMs - index * spacingMs;
      if (!echo && previous?.watchedMs && chance(rates.sameDateAsPreviousRow)) watchedMs = previous.watchedMs;
      let watchedAt = new Date(watchedMs).toISOString();
      if (chance(rates.nullDate)) watchedAt = null;
      else if (chance(rates.malformedDate)) watchedAt = MALFORMED_DATES[index % MALFORMED_DATES.length];
      const source = echo ? (previous.source === "emby" ? "jellyfin" : "emby") : SOURCES[Math.floor(random() * SOURCES.length) % SOURCES.length];
      const imported = watchedMs < importedAt - DAY_MS && chance(rates.createdByBulkImport);
      const createdAt = imported ? importedAt + index : watchedMs + 5_000;
      rows.push({
        item, index, watchedAt, source, imported, createdAt,
        action: !first && !echo && chance(rates.unwatch) ? "unwatched" : "watched",
        withoutIds: chance(rates.rowWithoutAnyId),
        withoutArtwork: chance(rates.rowWithoutArtwork),
      });
      previous = watchedAt === null ? null : { item, watchedMs, source };
    }
    // One import that had no real dates: every row dated the day it was written.
    for (let position = 0; position < Math.min(BURST_ROWS, rows.length); position += 1) {
      Object.assign(rows[rows.length - 1 - position], {
        source: "silo_import", imported: true, action: "watched", createdAt: importedAt + position, watchedAt: new Date(importedAt).toISOString(),
      });
    }

    const extra = extraHistoryColumns.map((name) => `, ${name}`).join("");
    const extraValues = extraHistoryColumns.map(() => ", @episodeTitleStatus").join("");
    const insertHistory = db.prepare(`
      INSERT INTO watch_history (
        id, title, title_lower, media_type, watched_at, source, imdb_id, tmdb_id, tvdb_id, season, episode,
        poster_url, sync_action, sync_dispatch_telemetry, sync_retry_count, sync_next_retry_at,
        media_key, show_title, show_title_lower, episode_title, watch_provenance, created_at, updated_at${extra}
      ) VALUES (
        @id, @title, @titleLower, @type, @watchedAt, @source, @imdb, @tmdb, @tvdb, @season, @episode,
        @posterUrl, @action, @telemetry, 0, 0,
        @mediaKey, @showTitle, @showTitleLower, @episodeTitle, @provenance, @createdAt, @createdAt${extraValues}
      )`);
    const insertPlaystate = db.prepare(`
      INSERT OR IGNORE INTO playstate (
        media_key, title, title_lower, media_type, state, watched_at, last_source, sources,
        imdb_id, tmdb_id, tvdb_id, season, episode, poster_url, updated_at
      ) VALUES (
        @mediaKey, @title, @titleLower, @type, @action, @watchedAt, @source, @sources,
        @imdb, @tmdb, @tvdb, @season, @episode, @posterUrl, @createdAt
      )`);
    const insertPoster = db.prepare(`
      INSERT OR IGNORE INTO poster_cache (id, media_key, variant, status, source, detail, storage_path, content_type, size_bytes, url, updated_at_ms)
      VALUES (@id, @mediaKey, 'poster', 'cached', 'synthetic', 'Synthetic benchmark artwork', @storagePath, 'image/webp', @sizeBytes, @url, @updatedAt)`);

    db.transaction(() => {
      const withPlaystate = new Set();
      const stored = rows.map((row) => {
        const { item } = row;
        const ids = row.withoutIds ? { imdb: null, tmdb: null, tvdb: null } : { imdb: item.imdb, tmdb: item.tmdb, tvdb: item.tvdb };
        const values = {
          ...ids,
          id: `synthetic-${userIndex}-${String(row.index).padStart(9, "0")}`,
          title: item.title,
          titleLower: item.title.toLowerCase(),
          type: item.type,
          season: item.season,
          episode: item.episode,
          watchedAt: row.watchedAt,
          source: row.source,
          sources: JSON.stringify([row.source]),
          action: row.action,
          createdAt: row.createdAt,
          posterUrl: row.withoutArtwork ? null : item.poster?.url || null,
          telemetry: row.imported ? helpers.importedTelemetry : settledTelemetry(row.source, row.index),
          mediaKey: mediaKeyFor({ media_type: item.type, season: item.season, episode: item.episode, title: item.title, imdb_id: ids.imdb, tmdb_id: ids.tmdb, tvdb_id: ids.tvdb }),
          showTitle: item.showTitle,
          showTitleLower: item.showTitle ? item.showTitle.toLowerCase() : null,
          episodeTitle: item.episodeTitle,
          episodeTitleStatus: item.episodeTitle ? "resolved" : "missing",
          provenance: provenance(row),
        };
        // Rows are newest first here, so the first one of a title is its state.
        if (!withPlaystate.has(values.mediaKey)) {
          withPlaystate.add(values.mediaKey);
          insertPlaystate.run(values);
          if (item.poster) {
            insertPoster.run({ id: `synthetic:${values.mediaKey}`, mediaKey: values.mediaKey, storagePath: item.poster.storagePath, sizeBytes: item.poster.sizeBytes, url: item.poster.url, updatedAt: baseMs });
          }
        }
        return values;
      });
      // Written oldest first, as a server writes them.
      for (const values of stored.reverse()) insertHistory.run(values);
      db.prepare("DELETE FROM live_change_events WHERE id < (SELECT MAX(id) - ? FROM live_change_events)").run(LIVE_LOG_ROWS);
    })();
    writeShowProgress(showProgress);
  }));

  return { baseDate: REALISTIC_BASE_DATE, rates, liveLogRows: LIVE_LOG_ROWS, importBurstRows: BURST_ROWS };
}
