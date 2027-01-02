// The confirm window of the Companion review page: what the title is, and which date the watch gets.
// It offers the choices of Plekt's own "Mark watched" window, with the service's date first.
import { calendarStateFromIso, mountCalendarPicker } from "./calendar-picker.js?v=2.8.0.0.12";
import { dayText } from "./companion-review-episodes.js?v=2.8.0.0.12";
import { code, plural, sentFacts, serviceName } from "./companion-review-issues.js?v=2.8.0.0.12";
import { tmdbImage } from "./images.js?v=2.8.0.0.12";
import { fetchTmdbDetails } from "./tmdb.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, toDateTimeInputValue, trapDialogKey } from "./utils.js?v=2.8.0.0.12";
import { watchedAtForChoice, watchedAtForEpisodeBatch, watchedReferenceFor } from "./watch-action.js?v=2.8.0.0.12";

const pick = (choice, title, sub, disabled = false) => `<button class="watch-date-pick" type="button" data-companion-date="${choice}"${disabled ? " disabled" : ""}><span class="watch-date-pick-title">${escapeHtml(title)}</span><span class="watch-date-pick-sub">${escapeHtml(sub)}</span></button>`;

function dateChoices(items, plays, reference) {
  const service = serviceName(items[0].service);
  const dated = items.every((item) => item.watchedAt !== null && item.watchedAt <= Date.now());
  const several = items.length > 1;
  const released = plays.every((play) => play.airDate);
  return [
    pick("service", `${service}'s date`, !dated ? "Not sent" : several ? "Each keeps its own date" : new Date(items[0].watchedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }), !dated),
    pick("release", "Day of release", !released ? "Not known" : several ? "Each on its own release day" : dayText(`${plays[0].airDate}T12:00:00`), !released),
    reference ? pick("match_watched", reference.direction === "after_last" ? "After last episode" : "Before next episode", `${reference.label} was watched ${dayText(reference.watchedAt)}`) : "",
    pick("now", "Now", `Today, ${dayText(Date.now())}`),
  ].join("");
}

function summaryHtml(title, details) {
  const minutes = Number(details?.runtime) || 0;
  const released = details?.release_date || details?.first_air_date;
  const facts = [title.mediaType === "movie" ? "Film" : "TV show", released ? `Released ${dayText(`${released}T12:00:00`)}` : title.year, minutes ? `${minutes} min` : "", (details?.genres || []).map((genre) => genre.name || genre).slice(0, 3).join(", ")].filter(Boolean);
  return `<p class="watch-date-sub">${escapeHtml(facts.join(" · "))}</p><p class="companion-confirm-text">${escapeHtml(details?.overview || "No summary available.")}</p>`;
}

/**
 * Asks before a watch is added. `title` is { mediaType, tmdbId, title, year, posterPath }, and `episodes` the
 * ones picked for a single item; matched items bring their own. With `dates: false` it only confirms the title.
 * Resolves with [{ id, watchedAt }], where null keeps the service's date, or null when it was closed.
 */
export function openCompanionConfirmDialog({ items, title, episodes = null, watched = [], dates = true }) {
  const film = title.mediaType === "movie";
  const plays = items.map((item) => {
    const own = film ? null : (episodes || item.match?.episodes || []).at(-1);
    return { id: item.id, seasonNumber: own?.season, episodeNumber: own?.episode, title: own?.title, airDate: (film ? item.match?.releaseDate : own?.airDate) || "" };
  });
  const scope = watched.map(([seasonNumber, episodeNumber, at]) => ({ seasonNumber, episodeNumber, watched: { watched_at: new Date(at).toISOString() } }));
  const nearby = !film && dates && items.length === 1 ? watchedReferenceFor(scope.filter((episode) => episode.seasonNumber === plays[0].seasonNumber && episode.episodeNumber !== plays[0].episodeNumber), plays[0]) : null;
  const reference = nearby?.direction ? nearby : null;
  const names = film || !dates ? "" : items.length > 1 ? plural(items.length, "episode") : (episodes || items[0].match.episodes).map((episode) => `${code(episode.season, episode.episode)} ${episode.title || ""}`.trim()).join(" + ");
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const overlay = document.createElement("div");
    overlay.className = "watch-date-overlay";
    const poster = tmdbImage(title.posterPath, "w185");
    const facts = items.length === 1 ? sentFacts(items[0]).map(([name, html]) => `<div><dt>${name}</dt><dd>${html}</dd></div>`).join("") : "";
    overlay.innerHTML = `<div class="watch-date-dialog companion-confirm" role="dialog" aria-modal="true" aria-labelledby="companionConfirmTitle">
      <div class="watch-date-head"><div class="companion-confirm-title">${poster ? `<img src="${escapeAttribute(poster)}" alt="" />` : ""}
        <div class="watch-date-head-text"><h3 id="companionConfirmTitle">${escapeHtml(title.title)}${title.year ? ` (${escapeHtml(title.year)})` : ""}</h3>${names ? `<p class="companion-confirm-episode">${escapeHtml(names)}</p>` : ""}<div data-confirm-summary><p>Loading the summary...</p></div></div></div>
        <button class="watch-date-close" type="button" data-confirm-cancel aria-label="Cancel">&times;</button></div>
      ${facts ? `<div class="watch-date-section-label">Sent by ${escapeHtml(serviceName(items[0].service))}</div><dl class="companion-confirm-sent">${facts}</dl>` : ""}
      ${dates ? `<div class="watch-date-section-label">Add as watched on</div><div class="watch-date-options"></div>
        <div class="watch-date-custom"><div class="watch-date-section-label">Or pick a specific date &amp; time</div><div class="watch-date-picker"></div></div>` : ""}
      <div class="edit-dialog-actions"><button class="button-ghost" type="button" data-confirm-cancel>${film && dates ? "Not this film" : "Cancel"}</button>${dates ? "" : `<button class="button-primary" type="button" data-confirm-title>Yes, this is the show</button>`}</div>
    </div>`;
    const close = (value) => {
      document.removeEventListener("keydown", onKeydown, true);
      overlay.remove();
      if (opener?.isConnected) opener.focus?.();
      resolve(value);
    };
    const onKeydown = (event) => trapDialogKey(event, overlay, () => close(null));
    const showChoices = () => { if (dates) overlay.querySelector(".watch-date-options").innerHTML = dateChoices(items, plays, reference); };
    const choose = (choice, custom = "") => {
      if (choice === "service") return close(items.map(({ id }) => ({ id, watchedAt: null })));
      const entries = plays.length > 1 ? watchedAtForEpisodeBatch(choice, plays, custom)
        : [{ episode: plays[0], watchedAt: watchedAtForChoice(choice, plays[0], custom, 0, reference?.watchedAt, reference?.direction, reference?.runtime) }];
      // A minute back, because the server's clock can be a little behind this one.
      const latest = Date.now() - 60_000;
      return close(entries.map(({ episode, watchedAt }) => ({ id: episode.id, watchedAt: Math.min(Date.parse(watchedAt), latest) })));
    };
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay || event.target.closest("[data-confirm-cancel]")) { close(null); return; }
      if (event.target.closest("[data-confirm-title]")) { close(items.map(({ id }) => ({ id, watchedAt: null }))); return; }
      const choice = event.target.closest("[data-companion-date]");
      if (choice) choose(choice.dataset.companionDate);
    });
    document.addEventListener("keydown", onKeydown, true);
    document.body.appendChild(overlay);
    showChoices();
    if (dates) {
      const calendar = calendarStateFromIso(new Date(items[0].watchedAt ?? Date.now()).toISOString());
      mountCalendarPicker(overlay.querySelector(".watch-date-picker"), calendar, { showCancel: false, onConfirm: () => choose("custom", toDateTimeInputValue(calendar.selected)) });
    }
    overlay.querySelector("[data-confirm-cancel]").focus();
    fetchTmdbDetails(film ? "movie" : "tv", title.tmdbId, title.title, {}, { immediate: true }).catch(() => null).then((details) => {
      if (!overlay.isConnected) return;
      overlay.querySelector("[data-confirm-summary]").innerHTML = summaryHtml(title, details);
      if (!film || plays[0].airDate || !details?.release_date) return;
      plays[0].airDate = details.release_date;
      showChoices();
    });
  });
}
