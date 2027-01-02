// The Choose match dialog of the Companion review page: search for a film or a
// show, then pick episodes when their titles do not say which they are. And the season dialog, for "Episode 5".
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { tmdbImage } from "./images.js?v=2.8.0.0.13";
import { openCompanionConfirmDialog } from "./companion-review-confirm.js?v=2.8.0.0.13";
import { code } from "./companion-review-issues.js?v=2.8.0.0.13";
import { filterEpisodes, suggestEpisodesForItem } from "./companion-review-suggestions.js?v=2.8.0.0.13";
import { serviceName } from "./companion-review-view.js?v=2.8.0.0.13";
import { dayText, watchedOn } from "./companion-review-episodes.js?v=2.8.0.0.13";
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml, setQuietStatus, trapDialogKey } from "./utils.js?v=2.8.0.0.13";

export async function companionRequest(path, body) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    headers: buildAuthHeaders(state.token),
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

const optionOf = (found, mediaType) => ({ mediaType, tmdbId: String(found.id), title: found.name || found.title || "", year: String(found.first_air_date || found.release_date || "").slice(0, 4), posterPath: found.poster_path || "" });

function optionHtml(option, index) {
  const poster = tmdbImage(option.posterPath, "w92");
  return `<li><button class="companion-match-option" type="button" data-match-option="${index}">
    <span class="companion-match-poster">${poster ? `<img src="${escapeAttribute(poster)}" alt="" loading="lazy" />` : ""}</span>
    <span><b>${escapeHtml(option.title)}</b><small>${escapeHtml([option.mediaType === "movie" ? "Film" : "TV show", option.year].filter(Boolean).join(", "))}</small></span>
  </button></li>`;
}

const NUMBER = /(\d{1,4})\s*$/;

/** Asks only for the season of episodes the service calls "Episode 5". Seasons without those numbers are not offered. */
export function openCompanionSeasonDialog({ items }) {
  const { show, guess } = items[0].suggestions;
  const numbers = items.map((item) => Number(item.episodeTitle.match(NUMBER)?.[1]));
  const watched = Math.max(...items.map((item) => item.watchedAt || Date.now()));
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const overlay = document.createElement("div");
    overlay.className = "edit-dialog-overlay";
    overlay.innerHTML = `<div class="edit-dialog companion-match-dialog glass-panel" role="dialog" aria-modal="true" aria-labelledby="companionSeasonTitle">
      <h3 id="companionSeasonTitle">Which season of ${escapeHtml(show.title)}?</h3>
      <p class="muted-copy">${escapeHtml(`${serviceName(items[0].service)} sent ${items.length === 1 ? `"${items[0].episodeTitle}"` : `episodes ${numbers.toSorted((a, b) => a - b).join(", ")}`} and no season.`)}</p>
      <ul class="companion-match-options"></ul>
      <p class="edit-dialog-status" role="status" aria-live="polite"><span class="is-muted">Loading seasons...</span></p>
      <div class="edit-dialog-actions"><button class="button-ghost" type="button" data-match-cancel>Cancel</button></div>
    </div>`;
    const status = overlay.querySelector(".edit-dialog-status");
    const list = overlay.querySelector(".companion-match-options");
    const onKeydown = (event) => trapDialogKey(event, overlay, () => close(null));
    const close = (value) => {
      document.removeEventListener("keydown", onKeydown, true);
      overlay.remove();
      if (opener?.isConnected) opener.focus?.();
      resolve(value);
    };
    const fail = (error) => { status.textContent = error.message; for (const choice of list.querySelectorAll("button")) choice.disabled = false; };
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay || event.target.closest("[data-match-cancel]")) { close(null); return; }
      const choice = event.target.closest("[data-season]");
      if (!choice) return;
      setQuietStatus(status, "Saving the season...");
      for (const other of list.querySelectorAll("button")) other.disabled = true;
      companionRequest("/api/companion-review/match", { ids: items.map((item) => item.id), mediaType: "tv", tmdbId: show.tmdbId, season: Number(choice.dataset.season) }).then(close, fail);
    });
    document.addEventListener("keydown", onKeydown, true);
    document.body.appendChild(overlay);
    overlay.querySelector("[data-match-cancel]").focus();
    companionRequest(`/api/companion-review/show?tmdbId=${encodeURIComponent(show.tmdbId)}`).then(({ episodes }) => {
      const seasons = [...Map.groupBy(episodes.filter((episode) => episode.season > 0), (episode) => episode.season)]
        .filter(([, own]) => numbers.every((number) => own.some((episode) => episode.episode === number && !(Date.parse(episode.airDate) > watched + 86_400_000))));
      list.innerHTML = seasons.map(([season, own]) => `<li><button class="companion-match-option" type="button" data-season="${season}"><span></span><span><b>Season ${season}</b><small>${escapeHtml([own[0].airDate.slice(0, 4), `${own.length} episodes`, season === guess?.season ? "likely" : ""].filter(Boolean).join(", "))}</small></span></button></li>`).join("");
      status.textContent = seasons.length ? "" : "No season has these episode numbers.";
      list.querySelector("button")?.focus();
    }).catch(fail);
  });
}

/**
 * Opens the dialog for items of one title. Resolves with the server's answer, or
 * null when it was closed. `items` are review items that share a title and kind.
 */
export function openCompanionMatchDialog({ items, search: searchFirst = false, watched = {} }) {
  const [item] = items;
  const single = items.length === 1;
  const known = single ? item.suggestions?.show || (item.match?.mediaType === "episode" ? { ...item.match, mediaType: "tv" } : null) : null;
  let options = items.map((entry) => entry.suggestions?.options || []).find((list) => list[0]?.tmdbId) || [];
  let show = null;
  let requestId = 0;
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const overlay = document.createElement("div");
    overlay.className = "edit-dialog-overlay";
    const listed = `${serviceName(item.service)} lists ${single && item.episodeTitle ? `"${item.title}: ${item.episodeTitle}"` : `"${item.title}"`}${single ? "" : `, ${items.length} episodes`}.`;
    overlay.innerHTML = `<div class="edit-dialog companion-match-dialog glass-panel" role="dialog" aria-modal="true" aria-labelledby="companionMatchTitle">
      <h3 id="companionMatchTitle">Choose match</h3>
      <p class="muted-copy">${escapeHtml(listed)}</p>
      <form class="companion-match-search">
        <label>Type<select class="field" name="type"><option value="movie">Film</option><option value="tv">TV show</option></select></label>
        <label>Title<input class="field" type="search" name="query" autocomplete="off" /></label>
        <button class="button-ghost" type="submit">Search</button>
      </form>
      <ul class="companion-match-options"></ul>
      <div class="companion-match-episodes" hidden>
        <p class="companion-match-show-title"><b></b></p>
        <div class="companion-match-controls">
          <label>Season<select class="field" data-match-season></select></label>
          <label>Filter episodes<input class="field" type="search" data-match-filter placeholder="Title or episode number..." autocomplete="off" /></label>
        </div>
        <div class="companion-match-suggestions" hidden></div>
        <div class="companion-match-all-head">
          <span class="companion-match-section-label" data-match-all-label>All episodes</span>
          <span class="companion-match-count" data-match-selected-count></span>
        </div>
        <div class="companion-match-episode-list" role="group" aria-label="Episodes"></div>
      </div>
      <p class="edit-dialog-status" role="status" aria-live="polite"></p>
      <div class="edit-dialog-actions">
        <button class="button-ghost" type="button" data-match-cancel>Cancel</button>
        <button class="button-ghost" type="button" data-match-back hidden>Another title</button>
        <button class="button-primary" type="button" data-match-save hidden>Continue</button>
      </div>
    </div>`;
    const find = (selector) => overlay.querySelector(selector);
    const form = find(".companion-match-search");
    const list = find(".companion-match-options");
    const picker = find(".companion-match-episodes");
    const seasonSelect = find("[data-match-season]");
    const filterInput = find("[data-match-filter]");
    const suggestionsBox = find(".companion-match-suggestions");
    const allLabel = find("[data-match-all-label]");
    const selectedCount = find("[data-match-selected-count]");
    const episodeList = find(".companion-match-episode-list");
    const status = find(".edit-dialog-status");
    const chosen = new Map();
    let episodes = [];
    let suggestionState = { segments: [], isSplit: false, suggestions: [] };

    const close = (value) => {
      document.removeEventListener("keydown", onKeydown, true);
      overlay.remove();
      if (opener?.isConnected) opener.focus?.();
      resolve(value);
    };
    // While the confirm window is open, the keys are its own.
    const onKeydown = (event) => { if (!overlay.style.display) trapDialogKey(event, overlay, () => close(null)); };
    const busy = (text) => {
      setQuietStatus(status, text);
      for (const control of overlay.querySelectorAll("[data-match-option], [data-match-save], [data-match-back], .companion-match-search button")) control.disabled = Boolean(text);
    };
    const showOptions = () => { list.innerHTML = options.map(optionHtml).join(""); };
    const seen = ({ season, episode }) => { const at = watchedOn({ watched }, show.tmdbId, season, episode); return at ? `<small>Watched ${escapeHtml(dayText(at))}</small>` : ""; };
    const showSearch = () => {
      show = null;
      form.hidden = list.hidden = false;
      picker.hidden = find("[data-match-back]").hidden = find("[data-match-save]").hidden = true;
      showOptions();
      form.elements.query.focus();
    };
    const save = async (extra, title) => {
      busy("Saving the match...");
      const result = await companionRequest("/api/companion-review/match", { ids: items.map((entry) => entry.id), mediaType: title.mediaType, tmdbId: title.tmdbId, ...extra });
      busy("");
      return result;
    };
    /** Nothing is saved until the title was seen and confirmed. A film or an episode also gets its date there. */
    const confirm = (title, picked = null) => {
      const dates = title.mediaType === "movie" ? single : Boolean(picked);
      overlay.style.display = "none";
      return openCompanionConfirmDialog({ items, title, episodes: picked, watched: watched[title.tmdbId], dates }).finally(() => { overlay.style.display = ""; }).then((answer) => answer && (dates ? { watched: true, watchedAt: answer[0].watchedAt } : {}));
    };
    const episodeOptionHtml = (episode, { showCode = false, badge = "" } = {}) => {
      const key = `${episode.season}:${episode.episode}`;
      const prefix = showCode ? code(episode.season, episode.episode) : `${episode.episode}.`;
      return `<label class="companion-match-episode-item"><input type="checkbox" data-episode="${key}"${chosen.has(key) ? " checked" : ""} /> <span class="companion-match-episode-label"><span class="companion-match-episode-num">${escapeHtml(prefix)}</span> ${escapeHtml(episode.title || "Untitled")}${badge ? ` <em class="companion-match-badge">${escapeHtml(badge)}</em>` : ""}</span>${seen(episode)}</label>`;
    };
    const syncSelectionCount = () => {
      selectedCount.textContent = chosen.size ? `${chosen.size} selected` : "";
    };
    const renderSuggestions = () => {
      const filtering = Boolean(filterInput.value.trim());
      const { isSplit, suggestions } = suggestionState;
      if (filtering || (!suggestions.length && !isSplit)) {
        suggestionsBox.hidden = true;
        suggestionsBox.innerHTML = "";
        return;
      }
      const note = isSplit
        ? `<p class="companion-match-hint">${suggestions.length ? "Split episode: tick every matching episode to log them together." : "Split episode: tick multiple episodes below to log them together."}</p>`
        : "";
      const listHtml = suggestions.length
        ? `<div class="companion-match-section-label">Suggested matches</div>${note}<div class="companion-match-suggested-list" role="group" aria-label="Suggested matches">${suggestions.map(({ episode, exact, fromGuess }) =>
          episodeOptionHtml(episode, { showCode: true, badge: fromGuess ? "Likely" : exact ? "" : "Close match" })).join("")}</div>`
        : note;
      suggestionsBox.innerHTML = listHtml;
      suggestionsBox.hidden = false;
    };
    const showSeason = () => {
      const season = Number(seasonSelect.value);
      const query = filterInput.value.trim();
      const { episodes: filtered, crossSeason } = filterEpisodes(episodes, { season, query });
      renderSuggestions();
      allLabel.textContent = !query
        ? `All episodes (${filtered.length})`
        : crossSeason
          ? `Matches in other seasons (${filtered.length})`
          : `Matching episodes (${filtered.length})`;
      episodeList.innerHTML = filtered.length
        ? filtered.map((episode) => episodeOptionHtml(episode, { showCode: crossSeason })).join("")
        : `<p class="companion-match-empty muted-copy">No episodes match "${escapeHtml(query)}".</p>`;
      syncSelectionCount();
    };
    const pickEpisodes = async (title, reason = "") => {
      busy("Loading episodes...");
      const answer = await companionRequest(`/api/companion-review/show?tmdbId=${encodeURIComponent(title.tmdbId)}&title=${encodeURIComponent(title.title)}`);
      busy("");
      show = title;
      episodes = answer.episodes;
      // The dialog can open a show the page knows nothing about yet.
      watched = { ...watched, [title.tmdbId]: answer.watched };
      chosen.clear();
      if (item.match?.tmdbId === title.tmdbId) for (const { season, episode } of item.match.episodes || []) chosen.set(`${season}:${episode}`, { season, episode });
      const seasons = [...new Set(episodes.map((episode) => episode.season))];
      const initialSeason = [...chosen.values()][0]?.season ?? item.season ?? item.suggestions?.guess?.season ?? item.suggestions?.options?.[0]?.season;
      const preferredSeason = seasons.includes(initialSeason) ? initialSeason : (seasons.find(Boolean) ?? seasons[0]);
      suggestionState = suggestEpisodesForItem({ item, episodes, preferredSeason, showTitle: title.title });
      if (!chosen.size) {
        for (const suggestion of suggestionState.suggestions) {
          if (!suggestion.preselect) continue;
          const { season, episode } = suggestion.episode;
          chosen.set(`${season}:${episode}`, { season, episode });
        }
      }
      const selectedSeason = [...chosen.values()][0]?.season ?? suggestionState.suggestions[0]?.episode.season ?? preferredSeason;
      picker.querySelector("b").textContent = `${title.title}${title.year ? ` (${title.year})` : ""}`;
      seasonSelect.innerHTML = seasons.map((season) => `<option value="${season}">${season ? `Season ${season}` : "Specials"}</option>`).join("");
      seasonSelect.value = String(seasons.includes(selectedSeason) ? selectedSeason : preferredSeason);
      filterInput.value = "";
      showSeason();
      form.hidden = list.hidden = true;
      picker.hidden = find("[data-match-back]").hidden = find("[data-match-save]").hidden = false;
      status.textContent = reason;
      filterInput.focus();
    };
    // A show is tried by episode title first. One item that names no episode goes on to the picker.
    const choose = async (title) => {
      const answer = await confirm(title);
      if (!answer) return undefined;
      const result = await save(answer, title);
      if (single && title.mediaType === "tv" && result.unresolved) return pickEpisodes(title, "Plekt could not tell which episode this is. Choose it below.");
      return close(result);
    };
    const search = async () => {
      const mediaType = form.elements.type.value;
      const query = form.elements.query.value.trim();
      if (query.length < 2) { status.textContent = "Type a title to search for."; return; }
      const current = ++requestId;
      busy("Searching...");
      const found = await companionRequest(`/api/tmdb-search?mediaType=${mediaType}&query=${encodeURIComponent(query)}`);
      if (current !== requestId) return;
      options = (found.results || []).slice(0, 10).map((entry) => optionOf(entry, mediaType));
      showOptions();
      busy("");
      if (!options.length) status.textContent = "Nothing was found under that name.";
    };
    const attempt = (work) => work.catch((error) => { busy(""); status.textContent = error.message; });

    form.elements.type.value = item.kind === "movie" ? "movie" : "tv";
    form.elements.query.value = item.title;
    form.addEventListener("submit", (event) => { event.preventDefault(); attempt(search()); });
    form.elements.type.addEventListener("change", () => attempt(search()));
    seasonSelect.addEventListener("change", showSeason);
    filterInput.addEventListener("input", showSeason);
    picker.addEventListener("change", (event) => {
      const key = event.target.dataset?.episode;
      if (!key) return;
      const [season, episode] = key.split(":").map(Number);
      if (event.target.checked) chosen.set(key, { season, episode });
      else chosen.delete(key);
      for (const box of picker.querySelectorAll(`input[data-episode="${key}"]`)) {
        if (box !== event.target) box.checked = event.target.checked;
      }
      syncSelectionCount();
    });
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay || event.target.closest("[data-match-cancel]")) { close(null); return; }
      const option = event.target.closest("[data-match-option]");
      if (option) attempt(choose(options[Number(option.dataset.matchOption)]));
      if (event.target.closest("[data-match-back]")) { status.textContent = ""; showSearch(); if (!options.length) attempt(search()); }
      if (event.target.closest("[data-match-save]")) {
        if (!chosen.size) status.textContent = "Tick at least one episode.";
        else {
          const picked = episodes.filter((episode) => chosen.has(`${episode.season}:${episode.episode}`));
          attempt(confirm(show, picked).then((answer) => answer && save({ ...answer, episodes: [...chosen.values()] }, show).then(close)));
        }
      }
    });
    document.addEventListener("keydown", onKeydown, true);
    document.body.appendChild(overlay);
    showSearch();
    if (known && !searchFirst) attempt(pickEpisodes(known));
    else if (!options.length) attempt(search());
  });
}
