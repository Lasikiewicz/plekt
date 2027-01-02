// The show's own episodes on a Companion review card: which ones Plekt already has as watched. Pure.
import { code, plural } from "./companion-review-issues.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.12";

export const dayText = (value) => new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const seasonName = (season) => (season ? `Season ${season}` : "Specials");

/** When Plekt last saw this episode watched, or undefined. */
export const watchedOn = (view, tmdbId, season, episode) => view.watched?.[tmdbId]?.find(([ownSeason, ownEpisode]) => ownSeason === season && ownEpisode === episode)?.[2];

/** "1 to 4, 7": the numbers with their runs joined. */
export function numberRuns(numbers) {
  const runs = [];
  for (const number of numbers) {
    if (runs.at(-1)?.[1] === number - 1) runs.at(-1)[1] = number;
    else runs.push([number, number]);
  }
  return runs.map(([from, to]) => (from === to ? `${from}` : to === from + 1 ? `${from}, ${to}` : `${from} to ${to}`)).join(", ");
}

/** The season an item most likely belongs to, so that one is open first. */
const seasonOf = (item) => item.match?.episodes?.[0]?.season ?? item.suggestions?.guess?.season ?? item.season;
export function seasonsToOpen(group, episodes) {
  const seasons = new Set(episodes.map((episode) => episode.season));
  const own = [...new Set(group.items.map(seasonOf))].filter((season) => seasons.has(season));
  return own.length ? own : [...seasons].filter(Boolean).slice(0, 1);
}

function watchedSummaryText(seasons) {
  if (!seasons.length) return "No episodes yet";
  const total = seasons.reduce((sum, [, own]) => sum + own.length, 0);
  if (seasons.length === 1) return `${plural(total, "episode")} in ${seasonName(seasons[0][0])}`;
  return `${plural(total, "episode")} across ${plural(seasons.length, "season")}`;
}

function episodeRow(episode, { tmdbId, view, waiting, today }) {
  const at = watchedOn(view, tmdbId, episode.season, episode.episode);
  const epCode = code(episode.season, episode.episode);
  const name = `${epCode} ${episode.title}`;
  const isWaiting = waiting.has(`${episode.season}:${episode.episode}`);
  const state = at ? `Watched ${escapeHtml(dayText(at))}` : isWaiting ? "Waiting for your answer" : episode.airDate > today ? "Not released yet" : "Not watched";
  const eventClass = at
    ? "manual-watch-review-episode-event--watched"
    : isWaiting
      ? "manual-watch-review-episode-event--pending"
      : "manual-watch-review-episode-event--unknown";
  const mark = at || isWaiting || episode.airDate > today ? "" : `<button class="button-ghost" type="button" data-review-action="mark-episode" data-review-id="${escapeAttribute(`${tmdbId}:${episode.season}:${episode.episode}`)}" aria-label="${escapeAttribute(`Mark watched: ${name}`)}">Mark watched</button>`;
  return `<article class="manual-watch-review-episode-row companion-episode-row" data-watched="${Boolean(at)}">
    <div class="manual-watch-review-episode-copy">
      <div class="manual-watch-review-episode-heading">
        <div class="manual-watch-review-episode-heading-main">
          <span class="manual-watch-review-episode-code">${escapeHtml(epCode)}</span>
          <h4>${escapeHtml(episode.title || "Untitled")}</h4>
          ${episode.airDate ? `<span class="manual-watch-review-episode-release">Released ${escapeHtml(dayText(`${episode.airDate}T12:00:00`))}</span>` : ""}
        </div>
        ${mark ? `<div class="manual-watch-review-top-action manual-watch-review-actions">${mark}</div>` : ""}
      </div>
      <div class="manual-watch-review-episode-meta">
        <span class="manual-watch-review-episode-event ${eventClass}">${state}</span>
      </div>
    </div>
  </article>`;
}

/** `loaded` is { episodes } or { error }, and undefined while it is being read. */
function episodeList(group, tmdbId, view, loaded) {
  if (!loaded) return `<p class="manual-watch-review-copy">Loading episodes...</p>`;
  if (loaded.error) return `<p class="manual-watch-review-copy">${escapeHtml(loaded.error)}</p>`;
  const waiting = new Set(group.items.flatMap((item) => item.match?.episodes || []).map(({ season, episode }) => `${season}:${episode}`));
  const today = new Date().toISOString().slice(0, 10);
  return `<div class="manual-watch-review-season-list">${[...Map.groupBy(loaded.episodes, (episode) => episode.season)].map(([season, episodes]) => {
    const id = `${group.key}@${season}`;
    const open = view.open.has(id);
    const count = episodes.filter((episode) => watchedOn(view, tmdbId, season, episode.episode)).length;
    return `<section class="manual-watch-review-season"><div class="manual-watch-review-season-details">
      <button class="manual-watch-review-season-header companion-episode-season" type="button" data-review-action="toggle" data-review-id="${escapeAttribute(id)}" aria-expanded="${open}">
        <span class="manual-watch-review-season-heading"><strong>${escapeHtml(seasonName(season))}</strong><span>${count} of ${episodes.length} watched</span></span>
      </button>
      ${open ? `<div class="manual-watch-review-season-content"><div class="manual-watch-review-episode-list">${episodes.map((episode) => episodeRow(episode, { tmdbId, view, waiting, today })).join("")}</div></div>` : ""}
    </div></section>`;
  }).join("")}</div>`;
}

export function showEpisodesHtml(group, tmdbId, view) {
  const seasons = [...Map.groupBy(view.watched?.[tmdbId] || [], ([season]) => season)];
  const open = view.open.has(`${group.key}@all`);
  const runs = seasons.length
    ? `<div class="manual-watch-review-meta companion-watched-runs">${seasons.map(([season, own]) => `<span><b>${escapeHtml(seasonName(season))}</b> ${escapeHtml(numberRuns(own.map(([, episode]) => episode)))}</span>`).join("")}</div>`
    : "";
  return `<div class="manual-watch-review-season-details companion-card-watched">
    <div class="manual-watch-review-season-header companion-watched-header">
      <div class="manual-watch-review-season-heading">
        <strong>Already watched in Plekt</strong>
        <span>${escapeHtml(watchedSummaryText(seasons))}</span>
      </div>
      <div class="manual-watch-review-season-actions manual-watch-review-actions">
        <button class="button-ghost" type="button" data-review-action="show-episodes" data-review-id="${escapeAttribute(group.key)}" aria-expanded="${open}">${open ? "Hide episodes" : "Show all episodes"}</button>
      </div>
    </div>
    ${open ? `<div class="manual-watch-review-season-content companion-card-episodes">${runs}${episodeList(group, tmdbId, view, view.shows?.get(tmdbId))}</div>` : ""}
  </div>`;
}
