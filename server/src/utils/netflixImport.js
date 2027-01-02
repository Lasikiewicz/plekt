import { randomUUID } from "node:crypto";
import { titleKey, parseNetflixEpisodePart, readNetflixCsv } from "./netflixCsv.js";
import { episodesInLists, episodeInterpretations, evidenceKey, rowEpisodes, learnedNetflixSeason, learnedNetflixSeasonLabel, impliedSeasonHint, episodeSuggestions } from "./netflixEpisodes.js";
import { candidateYear, clearReportedWinner, createTitleMatcher, pickByWatchYear, releasedByWatchYear, tmdbMovieRuntime, watchYear } from "./titleMatcher.js";
export { NETFLIX_MIN_WATCH_SECONDS, parseNetflixDate, parseNetflixEpisodePart, netflixCsvProfiles, readNetflixCsv, parseNetflixCsv } from "./netflixCsv.js";
export { learnedNetflixSeason } from "./netflixEpisodes.js";
export { clearReportedWinner, pickByWatchYear, releasedByWatchYear } from "./titleMatcher.js";
import { batchInsertWatchRecords, getCachedHistory, getPlaystateForMediaSync, mediaKeyFor } from "./dataRepo.js";
import { searchTmdb, getTmdbShowSeasonLists, getTmdbAlternativeTitles } from "./tmdbGateway.js";
import { getNetflixEpisodeAliases, resolveNetflixVerifiedRow } from "./netflixEpisodeAliases.js";
import { getNetflixCatalogue } from "./netflixCatalogue.js";
import { createPerUserState } from "./perUserState.js";
import { csvDayReader } from "./companion/csvDays.js";
import { unwatchTimeLookup } from "./tautulliImport.js";
import { createLoopPause } from "./eventLoop.js";

export const NETFLIX_SOURCE = "netflix_import";

const PREVIEW_TTL_MS = 30 * 60 * 1000;
const previewsByUser = createPerUserState(() => new Map());

// Two matched neighbours in the same season pin the episode between them.
function fillSeasonNeighbourGaps(reviews, matchedByRow, seasonsOf, rows, records, existing) {
  const leftover = [];
  for (const review of reviews) {
    const showId = String(review.showCandidate?.id || "");
    const season = Number(review.seasonHint);
    const prev = matchedByRow.get(review.row - 1);
    const next = matchedByRow.get(review.row + 1);
    const canFill = review.kind === "episode" && !String(review.episodeTitle || review.title).includes("/")
      && (review.reason === "no_episode_match" || review.reason === "ambiguous_episode")
      && showId && Number.isInteger(season) && season >= 0
      && prev && next
      && prev.showTmdbId === showId && next.showTmdbId === showId
      && prev.season === season && next.season === season
      && Math.abs(prev.episode - next.episode) === 2;
    if (!canFill) {
      leftover.push(review);
      continue;
    }
    const episodeNumber = (prev.episode + next.episode) / 2;
    const episode = episodesInLists(seasonsOf(showId))
      .find((entry) => Number(entry.season_number) === season && Number(entry.episode_number) === episodeNumber);
    if (!episode) {
      leftover.push(review);
      continue;
    }
    const row = rows[review.row];
    const record = makeRecord(row, {
      mediaType: "episode",
      tmdbId: showId,
      showTitle: prev.showTitle,
      episodeTitle: episode.name,
      season: episode.season_number,
      episode: episode.episode_number,
    });
    const key = `${mediaKeyFor(record)}|${row.watchedAt.slice(0, 10)}`;
    if (!existing.has(key)) {
      existing.add(key);
      records.push(record);
    }
    matchedByRow.set(review.row, {
      showTmdbId: showId,
      showTitle: prev.showTitle,
      season: Number(episode.season_number),
      episode: Number(episode.episode_number),
    });
  }
  return leftover;
}

function makeRecord(row, { mediaType, tmdbId, title, showTitle = "", episodeTitle = "", season = null, episode = null }) {
  return {
    title: mediaType === "episode"
      ? `${showTitle} - S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`
      : title,
    show_title: mediaType === "episode" ? showTitle : undefined,
    episode_title: mediaType === "episode" ? episodeTitle : undefined,
    media_type: mediaType,
    watched_at: row.watchedAt,
    source: NETFLIX_SOURCE,
    tmdb_id: String(tmdbId),
    season,
    episode,
    sync_action: "watched",
    sync_intent: "import",
    watch_provenance: {
      event: "history_import",
      phase: "netflix",
      source: NETFLIX_SOURCE,
      source_timestamp: row.watchedAt,
      source_title: row.title,
      time_precision: row.timePrecision || "exact",
    },
  };
}

function reviewEntry(row, kind, candidates = []) {
  return {
    row: row.index,
    rowNumber: row.rowNumber || row.index + 2,
    title: row.title,
    watchedAt: row.watchedAt,
    kind,
    candidates: candidates.map((candidate) => ({
      id: String(candidate.id),
      mediaType: candidate.season_number !== undefined ? "episode" : candidate.media_type || (candidate.title ? "movie" : "tv"),
      title: candidate.title || candidate.name,
      year: candidateYear(candidate),
      ...(candidate.netflixEvidence ? { netflixEvidence: candidate.netflixEvidence } : {}),
      ...(candidate.season_number !== undefined ? {
        season: candidate.season_number,
        episode: candidate.episode_number,
        showTmdbId: String(candidate.showTmdbId || ""),
      } : {}),
    })),
  };
}

export function groupNetflixReviews(reviews = []) {
  const groups = new Map();
  const yearMatched = [];
  const standalone = [];
  for (const review of reviews) {
    if (review.reason === "matched_by_year" && review.kind !== "episode") {
      yearMatched.push({ type: review.kind, ...review });
      continue;
    }
    if (review.kind !== "episode") {
      standalone.push(review);
      continue;
    }
    const show = review.showTitle || review.title.split(":", 1)[0];
    // Rows with no show name group by consecutive run, not by their shared placeholder.
    const key = review.blankRun != null ? `blank-run-${review.blankRun}` : titleKey(show);
    if (!groups.has(key)) {
      groups.set(key, { type: "show", groupId: key, show, showTmdbId: "", showCandidates: [], episodes: [],
        ...(review.blankRun != null ? { blankRun: true } : {}) });
    }
    const group = groups.get(key);
    if (review.showCandidate?.id) group.showTmdbId = String(review.showCandidate.id);
    const showCandidates = [review.showCandidate, ...(review.candidates || []).filter((candidate) => candidate.mediaType === "tv")].filter(Boolean);
    for (const candidate of showCandidates) {
      if (!group.showCandidates.some((entry) => String(entry.id) === String(candidate.id))) {
        group.showCandidates.push({ ...candidate, id: String(candidate.id), mediaType: "tv" });
      }
    }
    group.episodes.push({
      row: review.row,
      kind: "episode",
      title: review.episodeTitle || review.title,
      watchedAt: review.watchedAt,
      reason: review.reason,
      candidates: review.candidates || [],
      showTmdbId: review.showCandidate?.id || "",
      selectedCandidateId: review.selectedCandidateId || "",
      seasonHint: review.seasonHint ?? null,
      episodeHint: review.episodeHint ?? null,
      numberHint: review.numberHint ?? null,
    });
  }
  const grouped = [...standalone.map((entry) => ({ type: entry.kind, ...entry })), ...groups.values()];
  if (!yearMatched.length) return grouped;
  return [
    {
      type: "year_matched",
      items: yearMatched,
    },
    ...grouped,
  ];
}

function netflixCsvRowKey(title = "", watchedAt = "") {
  const date = String(watchedAt || "").slice(0, 10);
  const key = titleKey(title);
  return key && date ? `${key}|${date}` : "";
}

function importedNetflixCsvKeys(history = []) {
  const keys = new Set();
  for (const record of history) {
    const provenance = record.watch_provenance || record.watchProvenance || {};
    const fromNetflix = record.source === NETFLIX_SOURCE
      || provenance.source === NETFLIX_SOURCE
      || provenance.phase === "netflix";
    if (!fromNetflix) continue;
    const title = provenance.source_title || "";
    const watchedAt = record.watched_at || provenance.source_timestamp || "";
    const key = netflixCsvRowKey(title, watchedAt);
    if (key) keys.add(key);
  }
  return keys;
}

export async function prepareNetflixImport(csv, {
  onProgress = () => {},
  search = searchTmdb,
  getHistory = getCachedHistory,
  getSeasonLists = getTmdbShowSeasonLists,
  getEpisodeAliases = getNetflixEpisodeAliases,
  getVerifiedRow = resolveNetflixVerifiedRow,
  catalogue = getNetflixCatalogue(),
  getMovieRuntime = tmdbMovieRuntime,
  getAlternativeTitles = getTmdbAlternativeTitles,
  profiles,
} = {}) {
  const { format, records: rows, excluded } = readNetflixCsv(csv, { profiles });
  const history = await getHistory();
  const dayOf = csvDayReader(rows[0]?.timePrecision === "day");
  const existing = new Set(history.map((record) => `${mediaKeyFor(record)}|${dayOf(record)}`));
  // Title+date fingerprints from earlier Netflix commits. Skip before TMDB so a
  // later full Viewing Activity re-export does not rematch already-imported rows.
  const importedCsvRows = importedNetflixCsvKeys(history);
  const records = [];
  const reviews = [];
  const skipped = [];
  const evidenceCache = new Map();
  const groups = new Map();
  const evidenceMatches = new Map();
  const matchedByRow = new Map();
  // Season and episode numbers each show's rows name, for ruling out same-named shows.
  const structure = new Map();
  for (const row of rows) {
    if (importedCsvRows.has(netflixCsvRowKey(row.title, row.watchedAt))) continue;
    for (const part of episodeInterpretations(row.title)) {
      const key = titleKey(part.showTitle);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(part);
      const number = row.episodeNumber ?? part.episodeHint;
      if (part.seasonHint != null && number != null) {
        if (!structure.has(key)) structure.set(key, new Set());
        structure.get(key).add(`${part.seasonHint}:${number}`);
      }
    }
  }
  const matcher = createTitleMatcher({ catalogue, referencesFor: (showTitle) => structure.get(titleKey(showTitle)),
    search, getSeasonLists, getEpisodeAliases, getMovieRuntime, getAlternativeTitles });
  const { titleCandidates: titleCandidatesOnce, seasons: seasonsOnce, longEnough } = matcher;
  const labelledSeasons = new Map([...groups].map(([key, parts]) => [key,
    new Set(parts.map((part) => part.seasonHint).filter((season) => season != null))]));
  const seasonMapCache = new Map();
  async function evidenceFor(part) {
    const key = titleKey(part.showTitle);
    if (!evidenceCache.has(key)) {
      // Distinct named segments of one complete bundle are independent title
      // evidence too. Generic Episode N fragments still cannot identify a show.
      const parts = (groups.get(key) || []).flatMap((entry) => entry.episodeHint == null && entry.episodeTitle.includes("/")
        ? entry.episodeTitle.split(/\s*\/\s*/).filter(Boolean).map((segment) => ({ ...entry,
          ...parseNetflixEpisodePart(segment, { showTitle: entry.showTitle }), seasonHint: entry.seasonHint })) : [entry]);
      if (new Set(parts.filter((entry) => entry.episodeHint == null).map(evidenceKey)).size < 2) {
        evidenceCache.set(key, null);
        return null;
      }
      evidenceCache.set(key, await matcher.showEvidence(part.showTitle, parts));
    }
    return evidenceCache.get(key);
  }

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    // Be defensive if a caller provides records without going through the CSV parser.
    if (!row.title || /^unknown title(?:\s*\(episode\s+\d+\))?$/i.test(row.title) || String(row.title).trimStart().startsWith(":")) {
      await onProgress(index + 1, rows.length);
      continue;
    }
    const csvKey = netflixCsvRowKey(row.title, row.watchedAt);
    if (csvKey && importedCsvRows.has(csvKey)) {
      skipped.push({ row: index, title: row.title, reason: "already_imported" });
      await onProgress(index + 1, rows.length);
      continue;
    }
    const verified = await getVerifiedRow(row.title, { getSeasonLists: ({ tmdbId }) => seasonsOnce(String(tmdbId)), watchedAt: row.watchedAt });
    if (verified?.length) {
      let added = 0;
      for (const target of verified) {
        const record = makeRecord(row, target);
        const key = `${mediaKeyFor(record)}|${row.watchedAt.slice(0, 10)}`;
        if (existing.has(key)) continue;
        existing.add(key);
        records.push(record);
        added += 1;
      }
      if (!added) skipped.push({ row: index, title: row.title, reason: "already_imported" });
      await onProgress(index + 1, rows.length);
      continue;
    }
    const separator = row.title.indexOf(":");
    let isEpisode = separator > 0;
    let showTitle = isEpisode ? row.title.slice(0, separator).trim() : "";
    let parsedEpisode = separator >= 0 ? parseNetflixEpisodePart(row.title.slice(separator + 1), { showTitle }) : null;
    const reportedShowTitle = isEpisode ? catalogue.showPrefix(row.title) : "";
    if (reportedShowTitle && reportedShowTitle !== showTitle) {
      const reportedCandidates = await titleCandidatesOnce(reportedShowTitle, "tv");
      if (reportedCandidates.matches.length) {
        showTitle = reportedShowTitle;
        parsedEpisode = parseNetflixEpisodePart(row.title.slice(reportedShowTitle.length + 1), { showTitle });
      }
    }
    let showEvidence = null;
    let boundaryConflict = false;
    // A full movie title in Netflix's film sheet can contain a colon. Keep a
    // competing real TV prefix on the existing episode path rather than treating
    // the report's omissions as proof that a show never existed.
    if (isEpisode && row.episodeNumber == null && catalogue.has(row.title, "movie") && !catalogue.has(row.title, "tv")) {
      const television = await titleCandidatesOnce(showTitle, "tv");
      const film = await titleCandidatesOnce(row.title, "movie");
      if (!television.matches.length && film.matches.length === 1) {
        isEpisode = false;
        showTitle = "";
        parsedEpisode = null;
      }
    }
    if (isEpisode) {
      const alternatives = [];
      for (const part of episodeInterpretations(row.title)) {
        const evidence = await evidenceFor(part);
        const evidencedYear = evidence ? candidateYear(evidence.candidate) : "";
        const futureEvidence = /^\d{4}$/.test(evidencedYear) && evidencedYear > watchYear(row.watchedAt);
        if (evidence && !futureEvidence) {
          const id = String(evidence.candidate.id);
          const lists = await seasonsOnce(id);
          let found = rowEpisodes(lists, part);
          if (!found.episodes && !found.matches.length) found = rowEpisodes(await matcher.aliasedSeasons(id, lists), part);
          if (found.episodes) alternatives.push({ part, evidence });
        }
      }
      // "Mako Mermaids" and "Mako Mermaids: An H2O Adventure" both name TMDB 42025: one
      // show, not a conflict. Keep its strongest reading, the longer prefix on a tie.
      const byShow = new Map();
      for (const entry of alternatives) {
        const id = String(entry.evidence.candidate.id);
        const kept = byShow.get(id);
        if (!kept || entry.evidence.hits > kept.evidence.hits
          || (entry.evidence.hits === kept.evidence.hits && entry.part.showTitle.length > kept.part.showTitle.length)) byShow.set(id, entry);
      }
      alternatives.splice(0, alternatives.length, ...byShow.values());
      alternatives.sort((a, b) => b.evidence.hits - a.evidence.hits);
      boundaryConflict = alternatives.length > 1 && alternatives[0].evidence.hits === alternatives[1].evidence.hits;
      // Conflicting interpretations remain on the original review path.
      if (alternatives.length && (alternatives.length === 1 || alternatives[0].evidence.hits > alternatives[1].evidence.hits)) {
        const selected = alternatives[0];
        showTitle = selected.part.showTitle;
        parsedEpisode = selected.part;
        showEvidence = selected.evidence;
        evidenceMatches.set(titleKey(showTitle), { showTitle, tmdbId: String(showEvidence.candidate.id), hits: showEvidence.hits, runnerUpHits: showEvidence.runnerUpHits, distinctEpisodes: showEvidence.distinctEpisodes });
      }
      // "See No Evil: The Story of the Moors Murders: Episode 2" names its show past
      // the first colon. Use a longer prefix only when the first one is not a unique
      // show and exactly one longer prefix is.
      if (!showEvidence && !boundaryConflict && showTitle && (await titleCandidatesOnce(showTitle, "tv")).matches.length !== 1) {
        const longer = [];
        for (const part of episodeInterpretations(row.title).filter((entry) => entry.showTitle.length > showTitle.length)) {
          if ((await titleCandidatesOnce(part.showTitle, "tv")).matches.length === 1) longer.push(part);
        }
        if (longer.length === 1) {
          showTitle = longer[0].showTitle;
          parsedEpisode = longer[0];
        }
      }
      // A colon title with no season label or Netflix episode number whose prefix is no
      // TV show is a film when exactly one film has the full title ("Death Wish 4: The Crackdown").
      if (!showEvidence && !boundaryConflict && row.episodeNumber == null && parsedEpisode?.seasonHint == null
        && parsedEpisode?.episodeHint == null) {
        const year = watchYear(row.watchedAt);
        const television = (await titleCandidatesOnce(showTitle, "tv")).matches;
        const released = (await titleCandidatesOnce(row.title, "movie")).matches
          .filter((candidate) => candidateYear(candidate) ? candidateYear(candidate) <= year : !television.length);
        const films = await longEnough(released, row.bookmarkSeconds);
        if (films.length === 1) {
          let competingEpisode = television.length > 12;
          for (const candidate of television.slice(0, 12)) {
            const found = rowEpisodes(await seasonsOnce(String(candidate.id)), { showTitle, ...parsedEpisode });
            if (found.episodes || found.matches.length) competingEpisode = true;
          }
          if (!competingEpisode) {
            isEpisode = false;
            showTitle = "";
            parsedEpisode = null;
          }
        }
      }
    }
    const episodeTitle = parsedEpisode?.episodeTitle || "";
    const episodeHints = parsedEpisode
      ? { seasonHint: impliedSeasonHint(parsedEpisode, labelledSeasons.get(titleKey(showTitle))), episodeHint: parsedEpisode.episodeHint,
        ...(row.episodeNumber != null ? { numberHint: row.episodeNumber } : {}) }
      : {};
    // Be defensive if an unassigned episode row bypassed the CSV parser's filter.
    if (separator === 0 || (isEpisode && !showTitle)) {
      await onProgress(index + 1, rows.length);
      continue;
    }
    const query = isEpisode ? showTitle : row.title;
    const type = isEpisode ? "tv" : "movie";
    const titleCandidates = await titleCandidatesOnce(query, type);
    const matches = releasedByWatchYear(titleCandidates.matches, row.watchedAt);
    let match = boundaryConflict ? null : isEpisode ? await matcher.pickShow(showTitle, matches, showEvidence)
      : matches.length === 1 ? matches[0] : null;
    // Netflix sometimes names the year itself ("Beauty and the Beast (2017)"); the one
    // same-named film from within a year of it is the one watched.
    const labelYear = isEpisode ? 0 : Number(row.title.match(/\((\d{4})\)\s*$/)?.[1] || 0);
    if (!match && labelYear && matches.length > 1) {
      const labelled = matches.filter((candidate) => Math.abs(Number(candidateYear(candidate)) - labelYear) <= 1);
      if (labelled.length === 1) match = labelled[0];
    }
    if (!match && matches.length > 1 && !isEpisode) {
      const playable = await longEnough(matches, row.bookmarkSeconds);
      match = playable.length === 1 ? playable[0] : clearReportedWinner(playable, "movie", catalogue);
    }
    if (!match && matches.length > 1 && !isEpisode) {
      match = pickByWatchYear(await longEnough(matches, row.bookmarkSeconds), row.watchedAt);
      if (match && !isEpisode) {
        reviews.push({
          ...reviewEntry(row, "movie", matches),
          reason: "matched_by_year",
          selectedCandidateId: String(match.id),
        });
        await onProgress(index + 1, rows.length);
        continue;
      }
    }
    if (!match) {
      // Reviewers still see every exact title, including later releases.
      const suggestions = matches.length ? titleCandidates.matches : titleCandidates.suggestions;
      reviews.push({
        ...reviewEntry(row, isEpisode ? "episode" : "movie", suggestions),
        showTitle,
        episodeTitle,
        ...episodeHints,
        reason: matches.length ? "ambiguous_title" : "no_exact_match",
      });
      await onProgress(index + 1, rows.length);
      continue;
    }
    if (!isEpisode) {
      const record = makeRecord(row, { mediaType: "movie", tmdbId: match.id, title: match.title });
      const key = `${mediaKeyFor(record)}|${row.watchedAt.slice(0, 10)}`;
      if (existing.has(key)) skipped.push({ row: index, title: row.title, reason: "already_imported" });
      else {
        existing.add(key);
        records.push(record);
      }
      await onProgress(index + 1, rows.length);
      continue;
    }

    const showKey = String(match.id);
    const learned = (key, learn) => {
      if (!seasonMapCache.has(key)) seasonMapCache.set(key, learn());
      return seasonMapCache.get(key);
    };
    const resolved = await matcher.resolveEpisodes(showKey, { episodeTitle, showTitle, ...episodeHints }, {
      learnLabel: (lists) => learned(`${showKey}|${showTitle}|label:${episodeTitle.slice(0, episodeTitle.indexOf(":"))}`,
        () => learnedNetflixSeasonLabel(rows, showTitle, episodeTitle, lists)),
      learnSeason: (season, lists) => learned(`${showKey}|${showTitle}|${season}`,
        () => learnedNetflixSeason(rows, showTitle, season, lists)),
    });
    // "Alvin and the Chipmunks: The Road Chip" sits under a real show but names no
    // episode: with no season or number, it is a film when exactly one released film,
    // long enough for the bookmark, has the full title.
    if (!resolved.episodes && !resolved.matches.length && row.episodeNumber == null
      && resolved.seasonHint == null && episodeHints.episodeHint == null) {
      const year = watchYear(row.watchedAt);
      const released = (await titleCandidatesOnce(row.title, "movie")).matches
        .filter((candidate) => /^\d{4}$/.test(candidateYear(candidate)) && (!/^\d{4}$/.test(year) || candidateYear(candidate) <= year));
      const films = await longEnough(released, row.bookmarkSeconds);
      if (films.length === 1) {
        const record = makeRecord(row, { mediaType: "movie", tmdbId: films[0].id, title: films[0].title });
        const key = `${mediaKeyFor(record)}|${row.watchedAt.slice(0, 10)}`;
        if (existing.has(key)) skipped.push({ row: index, title: row.title, reason: "already_imported" });
        else {
          existing.add(key);
          records.push(record);
        }
        await onProgress(index + 1, rows.length);
        continue;
      }
    }
    if (!resolved.episodes) {
      const episodes = resolved.matches;
      const suggestions = episodes.length
        ? episodes.map((entry) => ({ ...entry, showTmdbId: showKey }))
        : episodeSuggestions(resolved.lists, episodeTitle, showKey, episodeHints);
      reviews.push({
        ...reviewEntry(row, "episode", suggestions),
        showTitle,
        episodeTitle,
        ...episodeHints,
        reason: episodes.length ? "ambiguous_episode" : "no_episode_match",
        showCandidate: { id: showKey, title: match.name, ...(match.netflixEvidence ? { netflixEvidence: match.netflixEvidence } : {}) },
      });
      await onProgress(index + 1, rows.length);
      continue;
    }
    let added = 0;
    for (const episode of resolved.episodes) {
      const record = makeRecord(row, {
        mediaType: "episode",
        tmdbId: match.id,
        showTitle: match.name,
        episodeTitle: episode.name,
        season: episode.season_number,
        episode: episode.episode_number,
      });
      const key = `${mediaKeyFor(record)}|${row.watchedAt.slice(0, 10)}`;
      if (existing.has(key)) continue;
      existing.add(key);
      records.push(record);
      added += 1;
    }
    if (resolved.episodes.length === 1 && !resolved.crossSeason) {
      const episode = resolved.episodes[0];
      matchedByRow.set(index, {
        showTmdbId: showKey,
        showTitle: match.name,
        season: Number(episode.season_number),
        episode: Number(episode.episode_number),
      });
    }
    if (!added) skipped.push({ row: index, title: row.title, reason: "already_imported" });
    await onProgress(index + 1, rows.length);
  }
  const openReviews = fillSeasonNeighbourGaps(reviews, matchedByRow, matcher.loadedSeasons, rows, records, existing);
  const reviewGroups = groupNetflixReviews(openReviews);
  const matchedByYear = openReviews.filter((review) => review.reason === "matched_by_year").length;
  const needsReview = openReviews.length - matchedByYear;
  return {
    total: rows.length,
    format,
    excluded,
    evidenceMatches: [...evidenceMatches.values()],
    matched: records.length,
    matchedByYear,
    skipped: skipped.length,
    needsReview,
    records,
    reviews: reviewGroups,
    skippedRows: skipped,
    sourceRows: rows,
  };
}

export function saveNetflixPreview(preview) {
  const previews = previewsByUser();
  const id = randomUUID();
  previews.set(id, { preview, expiresAt: Date.now() + PREVIEW_TTL_MS });
  for (const [key, value] of previews) if (value.expiresAt < Date.now()) previews.delete(key);
  return id;
}

export function netflixPreviewSummary(preview) {
  const { total, format, excluded, matched, matchedByYear, evidenceMatches, skipped, needsReview, reviews } = preview;
  return { total, format, excluded, matched, matchedByYear, evidenceMatches, skipped, needsReview, reviews };
}

// Rematching changes only the short-lived preview. It never writes watch history.
export async function reviewNetflixPreview(previewId, { groupId, tmdbId, query } = {}, {
  search = searchTmdb,
  getSeasonLists = getTmdbShowSeasonLists,
  getEpisodeAliases = getNetflixEpisodeAliases,
  getHistory = getCachedHistory,
} = {}) {
  const previews = previewsByUser();
  const saved = previews.get(String(previewId));
  if (!saved || saved.expiresAt < Date.now()) throw Object.assign(new Error("The Netflix preview expired. Upload the CSV again."), { status: 410 });
  if (saved.busy) throw Object.assign(new Error("This Netflix preview is already being updated."), { status: 409 });
  const group = saved.preview.reviews.find((entry) => entry.type === "show" && entry.groupId === groupId);
  const unassignedRun = (entry) => entry.blankRun && entry.episodes.every((item) => item.reason === "missing_show_title");
  if (!group || (!group.blankRun && group.episodes.some((entry) => entry.reason === "missing_show_title"))) {
    throw Object.assign(new Error("Choose a show from this preview's review list."), { status: 400 });
  }
  if (query !== undefined) return searchNetflixRunShows(saved, previewId, group, query, search, unassignedRun);
  const candidate = group.showCandidates.find((entry) => String(entry.id) === String(tmdbId));
  if (!candidate) throw Object.assign(new Error("Choose a listed show before matching its episodes."), { status: 400 });
  saved.busy = true;
  try {
    const preview = saved.preview;
    const id = String(candidate.id);
    let lists = await getSeasonLists({ tmdbId: id, lane: "sync" });
    const partFor = (item) => ({ ...parseNetflixEpisodePart(item.title), showTitle: group.show,
      seasonHint: item.seasonHint ?? parseNetflixEpisodePart(item.title).seasonHint,
      episodeHint: item.episodeHint ?? parseNetflixEpisodePart(item.title).episodeHint,
      numberHint: item.numberHint ?? null });
    if (group.episodes.some((item) => { const found = rowEpisodes(lists, partFor(item)); return !found.episodes && !found.matches.length; })) {
      lists = await getEpisodeAliases({ tmdbId: id, tmdbLists: lists });
    }
    const history = await getHistory();
    const dayOf = csvDayReader(preview.sourceRows[0]?.timePrecision === "day");
    const keyFor = (record) => `${mediaKeyFor(record)}|${dayOf(record)}`;
    const existing = new Set([...history, ...preview.records].map(keyFor));
    const additions = [];
    const skippedRows = [];
    const remaining = [];
    const matchedByRow = new Map();
    const remember = (rowIndex, episode) => {
      if (!episode) return;
      matchedByRow.set(rowIndex, {
        showTmdbId: id,
        showTitle: candidate.title,
        season: Number(episode.season_number ?? episode.season),
        episode: Number(episode.episode_number ?? episode.episode),
      });
    };
    for (const record of preview.records) {
      if (record.media_type !== "episode" || String(record.tmdb_id) !== id) continue;
      const rowIndex = preview.sourceRows.findIndex((entry) => entry.title === record.watch_provenance?.source_title
        && String(entry.watchedAt || "").slice(0, 10) === String(record.watched_at || "").slice(0, 10));
      if (rowIndex >= 0) remember(rowIndex, record);
    }
    for (const item of group.episodes) {
      const row = preview.sourceRows[item.row];
      const part = partFor(item);
      const { episodes, matches } = rowEpisodes(lists, part);
      if (!episodes) {
        const suggestions = matches.length ? matches.map((entry) => ({ ...entry, showTmdbId: id }))
          : episodeSuggestions(lists, part.episodeTitle, id, part);
        remaining.push({ ...item, showTmdbId: id, reason: matches.length ? "ambiguous_episode" : "no_episode_match",
          candidates: reviewEntry(row, "episode", suggestions).candidates, showCandidate: { id, title: candidate.title },
          seasonHint: part.seasonHint, episodeHint: part.episodeHint, numberHint: part.numberHint });
        continue;
      }
      let added = 0;
      for (const episode of episodes) {
        const record = makeRecord(row, { mediaType: "episode", tmdbId: id,
          showTitle: candidate.title, episodeTitle: episode.name,
          season: episode.season_number, episode: episode.episode_number });
        const key = keyFor(record);
        if (existing.has(key)) continue;
        existing.add(key);
        additions.push(record);
        added += 1;
      }
      if (episodes.length === 1) remember(item.row, episodes[0]);
      if (!added) skippedRows.push({ row: item.row, title: row.title, reason: "already_imported" });
    }
    const stillOpen = fillSeasonNeighbourGaps(remaining, matchedByRow, (showId) => (showId === id ? lists : []), preview.sourceRows, additions, existing);
    if (saved.expiresAt < Date.now()) throw Object.assign(new Error("The Netflix preview expired. Upload the CSV again."), { status: 410 });
    // Publish the complete result atomically; a metadata error leaves the old preview intact.
    preview.records.push(...additions);
    preview.skippedRows.push(...skippedRows);
    preview.skipped += skippedRows.length;
    preview.matched = preview.records.length;
    preview.needsReview -= group.episodes.length - stillOpen.length;
    const assigned = { ...candidate, mediaType: "tv" };
    preview.reviews = preview.reviews.flatMap((entry) => entry !== group ? [entry]
      : stillOpen.length ? [{ ...group, ...(group.blankRun ? { show: candidate.title } : {}), showTmdbId: id, showCandidates: [assigned], episodes: stillOpen }] : []);
    // Blank runs are often the same show watched across several days; offer this
    // choice to the runs still waiting, without assigning them.
    if (group.blankRun) {
      for (const entry of preview.reviews) {
        if (unassignedRun(entry) && !entry.showCandidates.some((item) => String(item.id) === id)) entry.showCandidates.unshift(assigned);
      }
    }
    return { previewId: String(previewId), ...netflixPreviewSummary(preview) };
  } finally {
    saved.busy = false;
  }
}

// A blank run has no Netflix show name, so its show choices come from a reviewer's search.
async function searchNetflixRunShows(saved, previewId, group, query, search, unassignedRun) {
  const text = String(query || "").trim();
  if (!unassignedRun(group)) throw Object.assign(new Error("Search for a show only on rows Netflix left without a show name."), { status: 400 });
  if (!text) throw Object.assign(new Error("Type a show name to search for."), { status: 400 });
  saved.busy = true;
  try {
    const result = await search({ query: text, mediaType: "tv" });
    const found = (result.results || []).filter((candidate) => (candidate.media_type || "tv") === "tv" && candidate.id).slice(0, 8)
      .map((candidate) => ({ id: String(candidate.id), mediaType: "tv", title: candidate.name || candidate.title, year: candidateYear(candidate) }));
    if (saved.expiresAt < Date.now()) throw Object.assign(new Error("The Netflix preview expired. Upload the CSV again."), { status: 410 });
    // Shows already chosen for other runs stay listed first.
    const kept = group.showCandidates.filter((candidate) => !found.some((entry) => entry.id === String(candidate.id)));
    group.showCandidates = [...kept, ...found];
    return { previewId: String(previewId), searchedGroupId: group.groupId, searchResults: found.length, ...netflixPreviewSummary(saved.preview) };
  } finally {
    saved.busy = false;
  }
}

// A play from before the title was marked unwatched must not mark it watched again, in Plekt or on any server. The
// Tautulli and Silo history imports leave such plays out in the same way.
async function withoutPlaysBeforeUnwatch(records) {
  const lastUnwatch = unwatchTimeLookup(await getCachedHistory());
  const pause = createLoopPause();
  const kept = [];
  for (const record of records) {
    await pause();
    const state = getPlaystateForMediaSync({ type: record.media_type, title: record.title, showTitle: record.show_title,
      ids: { tmdb: record.tmdb_id }, season: record.season, episode: record.episode });
    const unwatchedAt = Math.max(lastUnwatch(record), state?.state === "unwatched" ? Number(state.updated_at) || 0 : 0);
    if (!(unwatchedAt && (Date.parse(record.watched_at) || 0) <= unwatchedAt)) kept.push(record);
  }
  return kept;
}

export async function commitNetflixImport(previewId, {
  reviewedRows = [],
  getSeasonLists = getTmdbShowSeasonLists,
  settledTelemetry = null,
} = {}) {
  const previews = previewsByUser();
  const saved = previews.get(String(previewId));
  if (!saved || saved.expiresAt < Date.now()) {
    throw Object.assign(new Error("The Netflix preview expired. Upload the CSV again."), { status: 410 });
  }
  if (saved.busy) throw Object.assign(new Error("Wait for episode matching to finish before importing."), { status: 409 });
  saved.busy = true;
  try {
  const reviewItems = saved.preview.reviews.flatMap((group) => {
    if (group.type === "show") {
      return group.episodes.map((episode) => ({ ...episode, kind: "episode", show: group.show }));
    }
    if (group.type === "year_matched") return group.items || [];
    return [group];
  });
  const decisions = new Map(reviewedRows.map((item) => [Number(item.row), item]));
  const unresolved = reviewItems.filter((item) => {
    const decision = decisions.get(Number(item.row));
    if (["skip", "import"].includes(decision?.action)) return false;
    // Year-matched rows keep their preselected candidate when the UI left the default.
    return !(item.reason === "matched_by_year" && item.selectedCandidateId);
  });
  if (unresolved.length) {
    throw Object.assign(new Error("Review or skip every unmatched title before importing."), { status: 400 });
  }
  const reviewedRecords = [];
  for (const item of reviewItems) {
    const decision = decisions.get(Number(item.row)) || (
      item.reason === "matched_by_year" && item.selectedCandidateId
        ? { action: "import", candidateId: item.selectedCandidateId }
        : null
    );
    if (!decision || decision.action === "skip") continue;
    const row = saved.preview.sourceRows[Number(item.row)];
    const candidate = item.candidates.find((entry) => String(entry.id) === String(decision.candidateId)
      && (decision.season === undefined || Number(entry.season) === Number(decision.season))
      && (decision.episode === undefined || Number(entry.episode) === Number(decision.episode)));
    if (!candidate) {
      throw Object.assign(new Error(`Choose a listed match or skip “${item.title}”.`), { status: 400 });
    }
    if (item.kind === "episode") {
      if (candidate.mediaType === "episode") {
        reviewedRecords.push(makeRecord(row, {
          mediaType: "episode",
          tmdbId: candidate.showTmdbId || item.showTmdbId,
          showTitle: item.show || item.showTitle,
          episodeTitle: candidate.title,
          season: candidate.season,
          episode: candidate.episode,
        }));
      } else if (candidate.mediaType === "tv") {
        const seasons = await getSeasonLists({ tmdbId: candidate.id, lane: "sync" });
        const parsed = parseNetflixEpisodePart(item.title);
        const { episodes } = rowEpisodes(seasons, {
          showTitle: item.show || item.showTitle || candidate.title,
          episodeTitle: parsed.episodeTitle,
          seasonHint: item.seasonHint ?? parsed.seasonHint,
          episodeHint: item.episodeHint ?? parsed.episodeHint,
          numberHint: item.numberHint ?? null,
        });
        if (!episodes) {
          throw Object.assign(new Error(`The episode “${item.title}” still does not have one exact match under “${candidate.title}”.`), { status: 400 });
        }
        for (const match of episodes) {
          reviewedRecords.push(makeRecord(row, {
            mediaType: "episode",
            tmdbId: candidate.id,
            showTitle: candidate.title,
            episodeTitle: match.name,
            season: match.season_number,
            episode: match.episode_number,
          }));
        }
      } else {
        throw Object.assign(new Error(`Choose an episode match for “${item.title}”.`), { status: 400 });
      }
    } else {
      reviewedRecords.push(makeRecord(row, { mediaType: "movie", tmdbId: candidate.id, title: candidate.title }));
    }
  }
  const matched = [...saved.preview.records, ...reviewedRecords];
  const records = await withoutPlaysBeforeUnwatch(matched);
  const inserted = await batchInsertWatchRecords(records, {
    source: NETFLIX_SOURCE,
    fileBatchSize: 100,
    prefetch: false,
    ...(settledTelemetry ? { telemetryForRecord: () => settledTelemetry } : {}),
  });
  previews.delete(String(previewId));
  return {
    matched: matched.length,
    inserted: inserted.inserted,
    skippedNewerUnwatch: matched.length - records.length,
    skipped: saved.preview.skipped + inserted.skipped,
    needsReview: saved.preview.needsReview,
    reviewedSkipped: decisions.size - reviewedRecords.length,
    rejected: inserted.rejected,
  };
  } finally {
    saved.busy = false;
  }
}
