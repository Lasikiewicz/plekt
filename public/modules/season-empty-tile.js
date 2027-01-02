// Poster tile (stacked layout only) for a season with no listed episodes. Desktop and wider
// layouts hide it (see .mobile-season-empty-tile in styles), and the <source>
// media query keeps them from downloading the poster.
import { escapeAttribute, escapeHtml, formatTmdbDate, toDateInputValue, DETAIL_STACKED_MAX } from "./utils.js?v=2.8.0.0.12";

const BLANK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export function emptySeasonLabel(airDate, seasonNumber, today = toDateInputValue(new Date())) {
  const value = String(airDate || "").trim();
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const real = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3])).toISOString().startsWith(value);
  if (real && value >= today) return formatTmdbDate(value);
  if (!value && Number(seasonNumber) !== 0) return "Coming soon";
  return "No episodes";
}

export function emptySeasonTileHtml(posterUrl, airDate, seasonNumber) {
  const art = posterUrl
    ? `<picture><source media="(max-width: ${DETAIL_STACKED_MAX}px)" srcset="${escapeAttribute(String(posterUrl).replace(/ /g, "%20"))}" /><img src="${BLANK_IMAGE}" alt="" decoding="async" data-err="hide" /></picture>`
    : "";
  return `<span class="mobile-season-poster-wrap mobile-season-empty-tile"><span class="mobile-season-empty-art">${art}</span><span class="mobile-season-avail-strip"><span>${escapeHtml(emptySeasonLabel(airDate, seasonNumber))}</span></span></span>`;
}
