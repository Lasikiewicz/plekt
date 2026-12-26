// What the Companion review page shows, built from GET /api/companion-review.
// Pure: no requests and no page state. `view` holds what is ticked and open, and `image(path, size)`, the poster address.
import { cardIssues, code, filterOf, FILTERS, hasUsableReportedDate, issueAnswers, missing, plural, sentFacts, serviceName } from "./companion-review-issues.js?v=2.7.1.2.4";
import { dayText, showEpisodesHtml, watchedOn } from "./companion-review-episodes.js?v=2.7.1.2.4";
import { escapeAttribute, escapeHtml, movieTmdbHref, tvShowTmdbHref } from "./utils.js?v=2.7.1.2.4";

export { serviceName };

/** The services with something to show, each with its rows counted as the sidebar counts them. */
export function serviceTabs(items, progress) {
  const imports = progress?.imports || [];
  return ["netflix", "primevideo"].filter((service) => [...items, ...imports].some((entry) => entry.service === service)).map((service) => {
    const own = items.filter((item) => item.service === service);
    const unknown = new Set(unknownProgress(own));
    return { service, label: serviceName(service), count: groupReviewItems(own.filter((item) => !unknown.has(item))).length + (unknown.size ? 1 : 0) };
  });
}

/** Nothing under this name was found, so there is no show or film to suggest. */
export const isUnidentified = (item) => !item.match && !item.suggestions?.show && !item.suggestions?.options?.length;

export function unidentifiedHtml(items, view, { open = false, wait = "", busy = false } = {}) {
  if (!items.length) return "";
  const groups = groupReviewItems(items);
  return `<p class="manual-watch-review-intro-lead">Could not be identified (${groups.length})</p>
    <p class="manual-watch-review-copy">Plekt found no film or show under these names. They may be clips, or titles the service no longer names. You can still choose a match for each.${wait ? ` ${escapeHtml(wait)}` : ""}</p>
    <div class="manual-watch-review-actions"><button class="button-ghost" type="button" data-review-action="unidentified-toggle" aria-expanded="${open}">${open ? "Hide them" : "Show them"}</button><button class="button-ghost" type="button" data-review-action="unidentified-dismiss"${busy || wait ? " disabled" : ""}>Leave all out</button></div>
    ${open ? `<ul class="companion-review-list manual-watch-review-rows" aria-label="Items that could not be identified">${groups.map((group) => groupHtml(group, { ...view, ticks: false })).join("")}</ul>` : ""}`;
}

/** What the service did not say the progress of. It is set aside, and none of it counts as watched until the user says so. */
export const unknownProgress = (items) => items.filter((item) => item.reasons.includes("progress") && !isUnidentified(item));

/** "293 films and episodes of 96 shows": what a large group holds, in titles. */
export function titlesText(items) {
  const rows = groupReviewItems(items);
  const shows = rows.filter((row) => row.show).length;
  const films = rows.length - shows;
  return [films ? plural(films, "film") : "", shows ? `episodes of ${plural(shows, "show")}` : ""].filter(Boolean).join(" and ");
}

/** What stands above the list while that group is open. `wait` is why it cannot be answered yet. */
export const unknownProgressText = (items, wait = "") => `${serviceName(items[0].service)} did not say how far you got with ${titlesText(items)}. None of it counts as watched. ${wait || "Tick what you did finish and add it, then leave out the rest."}`;

/** The filter buttons. Each counts the rows it shows, so a show is one however many episodes wait. The group comes last. */
export function reviewFilters(items, unknown = []) {
  return [["all", "To check", groupReviewItems(items).length], ...FILTERS.map(([key, label]) => [key, label, groupReviewItems(items, key).length]),
    ["unknown", "Maybe not finished", groupReviewItems(unknown).length]].filter(([, , count]) => count);
}

/** Films one by one, and a show's episodes together. `issue` is a filter key. */
export function groupReviewItems(items, issue = "all") {
  const groups = new Map();
  for (const item of items) {
    if (issue !== "all" && filterOf(item) !== issue) continue;
    const key = item.kind === "episode" ? `show|${item.service}|${item.title}` : `item|${item.id}`;
    if (!groups.has(key)) groups.set(key, { key, show: item.kind === "episode", title: item.title, service: item.service, items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()].sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }));
}

export function itemLabel(item) {
  const { match } = item;
  if (match?.mediaType === "movie") return `${match.title}${match.year ? ` (${match.year})` : ""}`;
  if (match) {
    const episodes = match.episodes || [];
    const names = episodes.map((episode) => `${code(episode.season, episode.episode)}${episode.title ? ` ${episode.title}` : ""}`).join(" + ");
    return item.kind === "episode" ? names : `${match.title} ${names}`;
  }
  if (item.kind === "movie") return `${item.title}${item.year ? ` (${item.year})` : ""}`;
  const number = item.season != null && item.episode != null ? `${code(item.season, item.episode)} ` : "";
  return `${number}${item.episodeTitle}`.trim() || item.title;
}

const checkbox = (attributes, checked, label) => `<label class="manual-watch-review-select-box" title="${escapeAttribute(label)}"><input class="manual-watch-review-select-input" type="checkbox" ${attributes}${checked ? " checked" : ""} aria-label="${escapeAttribute(label)}" /></label>`;
const button = (action, id, text, name, primary = false) => `<button class="${primary ? "button-primary" : "button-ghost"}" type="button" data-review-action="${action}" data-review-id="${escapeAttribute(id)}" aria-label="${escapeAttribute(`${text}: ${name}`)}">${escapeHtml(text)}</button>`;
const ROWS_SHOWN = 4;

/** The columns with something in them, and the names of the ones the service left out everywhere. */
function sentColumns(items) {
  const facts = items.map(sentFacts);
  const empty = facts[0].map(([name], index) => (facts.every((row) => row[index][1] === missing) ? name : "")).filter(Boolean);
  const left = empty.map((name) => ({ "How far": "how far you got" })[name] || (["Started", "Last watched"].includes(name) ? "a date" : name.toLowerCase()));
  return { empty, notSent: left.length ? `Not sent: ${left.join(", ")}` : "" };
}

function rowTitle(item, label) {
  if (item.kind === "episode") {
    if (item.episodeTitle) return item.episodeTitle;
    if (item.match?.mediaType === "episode" && item.match.episodes?.length === 1) {
      const [episode] = item.match.episodes;
      return episode.title || `Episode ${episode.episode}`;
    }
    return item.match ? label : item.title;
  }
  return label;
}

function plektMatchNote(item) {
  if (item.match?.mediaType === "episode") {
    const episodes = item.match.episodes || [];
    if (episodes.length === 1) {
      const [episode] = episodes;
      const sameTitle = !item.episodeTitle || item.episodeTitle.trim().toLowerCase() === String(episode.title || "").trim().toLowerCase();
      const sameCode = (item.season == null && item.episode == null) || (item.season === episode.season && item.episode === episode.episode);
      if (sameTitle && sameCode) return "";
    }
    return `In Plekt: ${itemLabel(item)}`;
  }
  const { guess } = item.suggestions || {};
  return !item.match && guess ? `Likely ${code(guess.season, guess.episode)}${guess.title ? ` ${guess.title}` : ""}` : "";
}

function rowMetaParts(item, empty) {
  const parts = [];
  const matchNote = plektMatchNote(item);
  if (item.kind === "episode") {
    if (item.season != null && item.episode != null) {
      parts.push(`<span class="companion-row-code">${escapeHtml(code(item.season, item.episode))}</span>`);
    } else if (item.season != null) {
      parts.push(`<span>Season ${escapeHtml(item.season)}</span>`);
    } else if (item.episode != null) {
      parts.push(`<span>Episode ${escapeHtml(item.episode)}</span>`);
    } else if (!matchNote && item.match?.mediaType === "episode" && item.match.episodes?.length === 1) {
      const [episode] = item.match.episodes;
      parts.push(`<span class="companion-row-code">${escapeHtml(code(episode.season, episode.episode))}</span>`);
    }
  } else if (!item.match && item.year != null) {
    parts.push(`<span>${escapeHtml(item.year)}</span>`);
  }

  if (item.watchedAt !== null) {
    parts.push(`<span>${escapeHtml(new Date(item.watchedAt).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }))}</span>`);
  } else if (!empty.includes("Started") && !empty.includes("Last watched")) {
    parts.push(`<span><i>No date sent</i></span>`);
  }

  if (item.progress != null) {
    parts.push(`<span>${Math.floor(item.progress)}% watched</span>`);
  } else if (!empty.includes("How far")) {
    parts.push(`<span><i>Progress not sent</i></span>`);
  }

  if (matchNote) parts.push(`<span class="companion-row-match">${escapeHtml(matchNote)}</span>`);
  return parts;
}

/** Consistent Manual Review-style item row used for both single and multi-item questions. */
function reviewRowHtml(item, view, { kind }, { empty, single, singleIssue }) {
  const label = itemLabel(item);
  const title = rowTitle(item, label);
  const tick = view.ticks === false || single ? "" : checkbox(`data-review-select="${item.id}"`, view.selected.has(item.id), `Select ${label}`);
  const own = item.match
    ? button("match", item.id, "Change match", label)
    : kind === "episode" && !singleIssue
      ? button("match", item.id, "Choose episode", label)
      : "";
  const before = (item.match?.episodes || []).map(({ season, episode }) => watchedOn(view, item.match.tmdbId, season, episode)).filter(Boolean);
  const watchedBadge = before.length ? `<span class="manual-watch-review-episode-event manual-watch-review-episode-event--watched">Already watched ${escapeHtml(dayText(Math.max(...before)))}</span>` : "";
  const metaParts = rowMetaParts(item, empty);
  return `<article class="manual-watch-review-episode-row companion-card-row" data-review-row="${item.id}">
    <div class="manual-watch-review-episode-copy">
      <div class="manual-watch-review-episode-heading">
        <div class="manual-watch-review-episode-heading-main">${tick}<h4>${escapeHtml(title)}</h4>${watchedBadge}</div>
        ${own ? `<div class="manual-watch-review-top-action manual-watch-review-actions">${own}</div>` : ""}
      </div>
      ${metaParts.length ? `<div class="manual-watch-review-meta companion-row-meta">${metaParts.join("")}</div>` : ""}
    </div>
  </article>`;
}

function optionsHtml(issue, id, view) {
  if (issue.options.length < 2) return "";
  return `<ul class="companion-card-options">${issue.options.map((option, index) => {
    const poster = view.image(option.posterPath, "w92");
    return `<li><button class="companion-match-option" type="button" data-review-action="pick" data-review-id="${escapeAttribute(id)}" data-review-option="${index}">
      <span class="companion-match-poster">${poster ? `<img src="${escapeAttribute(poster)}" alt="" loading="lazy" />` : ""}</span><span><b>${escapeHtml(option.title)}</b><small>${escapeHtml(option.year || "Year unknown")}</small></span></button></li>`;
  }).join("")}</ul>`;
}

function issueHtml(group, issue, view, single) {
  const id = `${group.key}#${issue.key}`;
  const open = view.open.has(id) || issue.items.length <= ROWS_SHOWN;
  const rows = open ? issue.items : issue.items.slice(0, ROWS_SHOWN - 1);
  const { empty, notSent } = sentColumns(issue.items);
  const columns = { empty, single, singleIssue: issue.items.length === 1 };
  return `<section class="manual-watch-review-season"><div class="companion-card-issue">
    <div class="companion-card-question"><h4>${escapeHtml(issue.heading)}</h4><p class="manual-watch-review-copy">${escapeHtml(issue.text)}</p></div>
    <div class="manual-watch-review-episode-list">${rows.map((item) => reviewRowHtml(item, view, issue, columns)).join("")}</div>
    ${notSent ? `<p class="manual-watch-review-copy companion-card-not-sent">${escapeHtml(notSent)}</p>` : ""}
    ${issue.items.length > ROWS_SHOWN ? `<button class="button-ghost companion-card-more" type="button" data-review-action="toggle" data-review-id="${escapeAttribute(id)}" aria-expanded="${open}">${open ? "Show fewer" : `Show all ${issue.items.length}`}</button>` : ""}
    ${optionsHtml(issue, id, view)}
    <div class="manual-watch-review-actions">${issueAnswers(issue).map(([action, text, primary]) => button(action, id, text, group.title, primary)).join("")}</div>
  </div></section>`;
}

/** One film or show: its poster, what Plekt wants to know, and what the service sent. */
export function groupHtml(group, view) {
  const chosen = group.items.filter((item) => view.selected.has(item.id)).length;
  const known = group.items.map((item) => item.match || item.suggestions?.show).find(Boolean);
  const several = new Set(group.items.map((item) => (item.match || item.suggestions?.show)?.tmdbId).filter(Boolean)).size > 1;
  const only = group.items.every((item) => !item.match && item.suggestions?.options?.length === 1) ? group.items[0].suggestions.options[0] : null;
  const poster = view.image((several ? null : known || only)?.posterPath, "w185");
  const title = known && !several ? known.title : group.title;
  const href = known && !several ? (group.show ? tvShowTmdbHref : movieTmdbHref)(known.tmdbId, known.title) : "";
  const listed = title.toLowerCase() === group.title.toLowerCase() ? "" : `${serviceName(group.service)} calls it ${group.title}`;
  const notes = [group.show ? "TV show" : "Film", known?.year, group.show ? `${plural(group.items.length, "episode")} waiting` : "", listed].filter(Boolean);
  const tick = view.ticks === false ? "" : checkbox(`data-review-group="${escapeAttribute(group.key)}" data-review-partial="${chosen > 0 && chosen < group.items.length}"`, chosen === group.items.length, `Select ${group.title}`);
  const posterMedia = poster
    ? `<img class="manual-watch-review-poster" src="${escapeAttribute(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
    : `<span class="manual-watch-review-poster manual-watch-review-poster--empty" aria-hidden="true">?</span>`;
  return `<li class="manual-watch-review-show companion-card">
    <div class="manual-watch-review-poster-wrap manual-watch-review-show-poster-wrap">${href ? `<a class="manual-watch-review-poster-link" href="${escapeAttribute(href)}" aria-label="View ${escapeAttribute(title)}">${posterMedia}</a>` : posterMedia}</div>
    <div class="manual-watch-review-show-content">
      <div class="manual-watch-review-show-header">
        <div class="manual-watch-review-show-copy">
          <div class="manual-watch-review-heading-title">${tick}<h3>${href ? `<a class="manual-watch-review-title-link" href="${escapeAttribute(href)}">${escapeHtml(title)}</a>` : escapeHtml(title)}</h3></div>
          <div class="manual-watch-review-meta">${notes.map((note) => `<span>${escapeHtml(note)}</span>`).join("")}</div>
        </div>
      </div>
    </div>
    <div class="manual-watch-review-episodes companion-card-body">
      ${group.show && known && !several ? showEpisodesHtml(group, String(known.tmdbId), view) : ""}
      <div class="manual-watch-review-season-list">${cardIssues(group.items).map((issue) => issueHtml(group, issue, view, group.items.length === 1)).join("")}</div>
    </div>
  </li>`;
}

/** The bulk actions operate on entries, including those beyond the current page. */
export function selectionSummary(items, selected) {
  const chosen = items.filter((item) => selected.has(item.id));
  const matched = chosen.filter((item) => item.match);
  const approvable = matched.filter(hasUsableReportedDate);
  const needsMatch = chosen.length - matched.length;
  const needsDate = matched.length - approvable.length;
  const text = chosen.length ? `${entryCount(chosen.length)} selected` : "";
  const note = !chosen.length ? "" : [
    approvable.length ? `Add as watched saves eligible entries to your history using the dates from ${serviceName(chosen[0].service)}.` : "",
    needsMatch ? `${entryCount(needsMatch)} ${needsMatch === 1 ? "needs" : "need"} a match first.` : "",
    needsDate ? `${entryCount(needsDate)} ${needsDate === 1 ? "needs" : "need"} a watch date first.` : "",
    "Leave out removes the selected entries from review and keeps your existing watch history.",
  ].filter(Boolean).join(" ");
  return { chosen, approvable, text, note };
}

export const entryCount = (count) => `${count} ${count === 1 ? "entry" : "entries"}`;

export function outcomeText(result) {
  if (result.dismissed !== undefined) return `${plural(result.dismissed, "item")} left out.`;
  if (result.approved !== undefined) {
    const skipped = (result.skipped || []).length;
    return `${plural(result.approved, "item")} approved for saving.${skipped ? ` ${plural(skipped, "item")} left in the list.` : ""}`;
  }
  return [result.matched ? `${plural(result.matched, "item")} matched.` : "", result.unresolved ? `${plural(result.unresolved, "item")} still need${result.unresolved === 1 ? "s" : ""} an episode.` : ""].filter(Boolean).join(" ") || "Nothing was changed.";
}
