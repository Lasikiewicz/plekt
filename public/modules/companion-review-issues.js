// What the Companion review page asks about each item, in words and buttons. Pure.
import { escapeHtml } from "./utils.js?v=2.8.0.0.12";

const SERVICES = { netflix: "Netflix", primevideo: "Prime Video" };
export const serviceName = (service) => SERVICES[service] || service;
export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
export const code = (season, episode) => `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
/** Each question, in the order one item's questions are asked. */
const ISSUES = [["show", "Which show"], ["film", "Which film"], ["season", "Which season"], ["episode", "Which episode"], ["none", "Not found"],
  ["type", "Trailer or not"], ["date", "Date"], ["duplicate", "Possible duplicate"], ["repeat", "Possible rewatch"], ["save", "Not saved"], ["progress", "Finished or not"]];
/** The page's tabs: [key, label, its questions]. The first two hold what may not have been finished, whatever else is asked. */
export const FILTERS = [["films", "Finished? Films", []], ["tv", "Finished? TV", []], ["title", "Which title", ["show", "film"]], ["episode", "Which episode", ["season", "episode"]],
  ["date", "Check date", ["date"]], ["again", "Duplicate or rewatch", ["duplicate", "repeat"]], ["none", "Not identified", ["none"]], ["other", "Other", ["type", "save", "progress"]]];
/** Started, and the service did not say how far it got. Without a match, the match is asked for first. The server leaves the same items out of its counts. */
export const maybeUnfinished = (item) => Boolean(item.match) && item.reasons.includes("progress");
export const filterOf = (item) => maybeUnfinished(item) ? (item.kind === "episode" ? "tv" : "films") : FILTERS.find(([, , issues]) => issues.includes(issueOf(item)))[0];
const DATE_TEXT = {
  earlier_than_release: "The watch date is earlier than the release date listed in TMDB.",
  release_day: "The date is exactly the release, which is often a placeholder.",
  release_year_placeholder: "The date looks like a placeholder.",
  placeholder: "The date looks like a placeholder.",
};

export const hasUsableReportedDate = (item) => item.watchedAt != null && item.dateProblem !== "future";

const titled = ({ title, year }) => `${title}${year ? ` (${year})` : ""}`;
const guessOf = (item) => item.suggestions?.guess;

/** The one question an item waits with now. A match comes first, because every other answer needs it. */
export function issueOf(item) {
  if (item.match) return ISSUES.map(([key]) => key).find((key) => item.reasons.includes(key)) || "progress";
  if (item.suggestions?.show) return item.block ? "season" : "episode";
  if (!item.suggestions?.options?.length) return "none";
  return item.kind === "movie" ? "film" : "show";
}

function episodeNames(items) {
  const names = [...new Set(items.map((item) => item.episodeTitle || item.title))];
  if (names.length < 3) return names.map((name) => `"${name}"`).join(" and ");
  return `"${names[0]}" to "${names.at(-1)}"`;
}

const TEXTS = {
  show: (items, service, options) => ({
    heading: options.length === 1 ? `Is this ${titled(options[0])}?` : "Which show is this?",
    text: options.length === 1 ? `${service} uses a name that is a little different.` : `${options.length} shows had this name when you watched it, and ${service} does not say which one it was.`,
  }),
  film: (items, service, options) => ({
    heading: options.length === 1 ? `Is this ${titled(options[0])}?` : "Which film is this?",
    text: options.length === 1 ? `${service} uses a name or year that is a little different.` : `${options.length} films have this name, and ${service} ${items[0].year ? "says only the year" : "does not say the year"}.`,
  }),
  season: (items, service) => {
    const season = guessOf(items[0])?.season;
    return {
      heading: season ? `Is this season ${season}?` : "Which season is this?",
      text: `${service} sent ${episodeNames(items)} and no season.${season ? ` It comes right after season ${season - 1} in ${service}'s own numbering, so season ${season} is likely.` : ""}`,
    };
  },
  episode: (items, service) => {
    const guess = items.length === 1 ? guessOf(items[0]) : null;
    const some = items.some(guessOf);
    return {
      heading: guess ? `Is this ${code(guess.season, guess.episode)} ${guess.title}?` : items.length === 1 ? "Which episode is this?" : "Which episodes are these?",
      text: `${service}'s name for ${items.length === 1 ? "it is" : "them is"} not in the episode list of ${items[0].suggestions.show.title}.${some ? ` The likely ${items.length === 1 ? "one comes" : "ones come"} from ${service}'s own numbering.` : ""}`,
    };
  },
  none: () => ({ heading: "What is this?", text: "Plekt found no film or show under this name." }),
  type: () => ({ heading: "Is this a trailer or an extra?", text: "It looks like one, so it is not counted until you say so." }),
  date: ([item], service) => {
    if (item.dateProblem === "missing") return { heading: "Choose a watch date", text: `${service} sent no date for this watch.` };
    if (item.dateProblem === "future") return { heading: "Choose a watch date", text: `${service} reported a future date for this watch.` };
    return { heading: "Check the reported watch date", text: DATE_TEXT[item.dateProblem] || `Plekt is checking the date reported by ${service}.` };
  },
  duplicate: (items) => ({ heading: `Is this a watch you already have?`, text: `Plekt has ${items.length === 1 ? "a watch" : "watches"} of the same title close to this time.` }),
  repeat: (items, service) => ({ heading: "Did you watch this again?", text: `You had watched ${items.length === 1 ? "it" : "them"} before, so this may only be ${service} being opened.` }),
  save: () => ({ heading: "This could not be saved", text: "Plekt could not add it to your history. Try again." }),
  progress: (items, service) => ({ heading: `Did you finish ${items.length === 1 ? "this" : `these ${items.length}`}?`, text: `${service} says you started ${items.length === 1 ? "it" : "them"}, but not how far you got.` }),
};
const ANSWERS = {
  type: ["No, count it", "Yes, leave out"], date: ["Yes, use this date", "Leave out"], duplicate: ["No, add it", "Yes, leave out"],
  repeat: ["Yes, add it", "No, leave out"], save: ["Try again", "Leave out"], progress: ["Yes, finished", "No, leave out"],
};

/** The questions of one card: { key, kind, items, heading, text }. One season's "Episode 1, 2, 3" are one question. */
export function cardIssues(items) {
  const groups = Map.groupBy(items, (item) => {
    const kind = issueOf(item);
    if (kind === "season") return `season-${item.block}`;
    if (kind === "date") return `date-${item.dateProblem}`;
    return kind;
  });
  const rank = (kind) => ISSUES.findIndex(([key]) => key === kind);
  return [...groups].map(([key, list]) => {
    const kind = issueOf(list[0]);
    const options = (kind === "show" || kind === "film") ? list[0].suggestions.options : [];
    return { key, kind, items: list, options, ...TEXTS[kind](list, serviceName(list[0].service), options) };
  }).sort((a, b) => rank(a.kind) - rank(b.kind));
}

/** Buttons that answer a question: [action, text, primary]. The page's click handler knows the actions. */
export function issueAnswers({ kind, items, options = [] }) {
  const all = items.length > 1 ? ` (all ${items.length})` : "";
  if (kind === "season") {
    const season = guessOf(items[0])?.season;
    return [...(season ? [["use-suggested", `Yes, season ${season}`, true]] : []), ["season", season ? "Another season" : "Choose season", !season], ["other-show", "Not this show"], ["leave-out", `Leave out${all}`]];
  }
  if (kind === "episode") {
    const likely = items.filter(guessOf).length;
    return [...(likely ? [["use-suggested", items.length === 1 ? "Yes" : `Use ${plural(likely, "likely episode")}`, true]] : []),
      ...(items.length === 1 ? [["match", likely ? "Another episode" : "Choose episode", !likely]] : []), ["other-show", "Not this show"], ["leave-out", `Leave out${all}`]];
  }
  if (kind === "show" || kind === "film" || kind === "none") return [...(options.length === 1 ? [["pick", "Look and confirm", true]] : []), ["other-show", kind === "none" ? "Search" : "Search for another", kind === "none"], ["leave-out", `Leave out${all}`]];
  const [yes, no] = ANSWERS[kind];
  const undated = items.some((item) => !hasUsableReportedDate(item));
  return [...(undated ? [] : [["approve", `${yes}${all}`, true]]), ["choose-date", kind === "date" ? "Choose date" : "Yes, on another date", undated], ["leave-out", `${no}${all}`]];
}

export const missing = `<i>Not sent</i>`;
const dateText = (value) => (value === null ? missing : escapeHtml(new Date(value).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })));
/** What the service sent for one item, as [column, html]. */
export function sentFacts(item) {
  const episode = item.kind === "episode";
  return [
    [episode ? "Episode name" : "Name", escapeHtml(item.episodeTitle || item.title)],
    ...(episode ? [["Season", item.season ?? missing], ["Episode", item.episode ?? missing]] : [["Year", item.year ?? missing]]),
    // Netflix gives the moment a play started, Prime Video the moment it ended.
    [item.service === "primevideo" ? "Last watched" : "Started", dateText(item.watchedAt)],
    ["How far", item.progress == null ? missing : `${Math.floor(item.progress)}%`],
  ];
}
