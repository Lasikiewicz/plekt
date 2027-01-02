// What an import from Netflix or Prime Video is doing, on the Companion review page. While one runs, this is all
// the page shows for that service. Pure: no requests and no page state. Every number here counts entries.
import { serviceName } from "./companion-review-view.js?v=2.8.0.0.13";
import { escapeHtml } from "./utils.js?v=2.8.0.0.13";

/** The steps of an import, in order: [stage, name, the name on the service button]. */
const STEPS = [["reading", "Reading from your browser", "Reading"], ["matching", "Matching titles", "Matching titles"], ["saving", "Adding watches to your history", "Adding watches"],
  ["rules", "Checking entries without progress", "Checking progress"], ["finished", "Ready to review", ""]];
const RESULTS = [
  ["added", "Added to your history", "New watches in Plekt."],
  ["already", "Already in your history", "Plekt had these, so nothing changed."],
  ["tooLittle", "Too little watched", "You stopped too early for it to count as watched."],
  ["leftOut", "Left out", "Trailers, clips, and what you removed or left out before."],
  ["later", "Not looked up yet", "The lookup failed a few times. The import does not wait for these. Plekt tries again later."],
  ["review", "For you to answer", "You decide on these when the import is finished. The number can still change."],
];
const SETTINGS = `<a class="settings-help-link" href="/settings/connections#companion">Settings &gt; Connections &gt; Plekt Companion</a>`;

const number = (value) => value.toLocaleString();
const entries = (count) => `${number(count)} ${count === 1 ? "entry" : "entries"}`;
const timeText = (value) => new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** A time today, or a date and time when it was another day. */
function whenText(value, now) {
  const sameDay = new Date(value).toDateString() === new Date(now).toDateString();
  return sameDay ? timeText(value) : `${new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${timeText(value)}`;
}

function agoText(value, now) {
  const seconds = Math.max(0, Math.round((now - value) / 1000));
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"} ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago, at ${whenText(value, now)}` : `at ${whenText(value, now)}`;
}

const running = (progress, service) => progress?.imports.filter((entry) => entry.service === service && entry.stage !== "finished") || [];

/** `locked` is true while an import of this service runs. Its entries cannot be answered then. */
export function serviceActivity(progress, service) {
  const active = running(progress, service);
  const working = active.find((entry) => !entry.waiting.length);
  return { label: working ? STEPS.find(([stage]) => stage === working.stage)[2] : active.length ? "Waiting" : "", moving: Boolean(working), locked: active.length > 0 };
}

/** One short sentence for a screen reader. It changes only with the step, never with a number. */
export const importStepText = (progress, service) => running(progress, service)
  .map((entry) => `${serviceName(service)} import: ${entry.waiting.length ? "waiting, " : ""}${STEPS.find(([stage]) => stage === entry.stage)[1]}.`).join(" ");

/** What Plekt still does for a service whose list is open, for example after an answer. */
export function pendingText(progress, service) {
  const { count = 0, later = 0, laterAt = 0 } = progress?.pending?.find((entry) => entry.service === service) || {};
  return [
    count ? `Plekt is working on ${entries(count)}. You can go on here.` : "",
    later ? `${entries(later)} could not be looked up yet. Plekt tries again${laterAt > progress.now ? ` at about ${whenText(laterAt, progress.now)}` : ""} and asks you here if it finds nothing.` : "",
  ].filter(Boolean).join(" ");
}

const BACKUP_PROBLEMS = { EACCES: "Plekt may not write to its backup folder.", EPERM: "Plekt may not write to its backup folder.", EROFS: "The backup folder is read-only.", ENOSPC: "The disk is full.", ENOENT: "The backup folder is missing." };

/** Why nothing moves, and what happens next. HTML. */
function waitHtml({ reason, since, until, count, problem }, service, now) {
  const again = until ? ` It tries again at about ${whenText(until, now)}.` : "";
  return {
    browser: `Waiting for your browser. Nothing has come in since ${whenText(since, now)}. Open the browser that has Plekt Companion and sign in to ${service}: reading goes on from where it stopped. The extension says if something is wrong. If you no longer use that browser, revoke it in ${SETTINGS}. Plekt then opens the list with what it has.`,
    restore: "Paused: a restore is running. The import goes on when it is finished.",
    move: "Paused: a Plex managed user is being moved. The import goes on when the move is finished or cancelled.",
    metadata: `Paused: the metadata service (TMDB) is not answering.${again}`,
    backup: `Paused: Plekt could not make the backup it needs before the first import, so nothing is added yet. ${BACKUP_PROBLEMS[problem] || "The server log says why."}${again}`,
    retry: `${entries(count || 0)} could not be looked up yet.${again} After three tries the import goes on without ${count === 1 ? "it" : "them"}.`,
    error: "Something went wrong in Plekt. It tries again within a minute. The server log says what happened.",
    claimed: `Plekt was stopped while it was checking these. It takes them up again at about ${whenText(until || now, now)}.`,
    turn: `Waiting since ${whenText(since, now)}: Plekt is doing its other background work first. The import goes on by itself.`,
  }[reason] || "";
}

/** What the running step does, and how far it is: [text, count, done, total]. Without a total there is no bar. */
function stepWork({ stage, counts, check, unread }, service) {
  const { total, left, unsaved, earlier } = counts;
  const before = earlier ? ` ${entries(earlier)} came with an earlier import.` : "";
  const sent = unread ? "That browser is no longer connected, so Plekt goes on with what it received." : "Your browser has sent everything, so you can close it.";
  const of = (all, rest, verb) => [`${number(all - rest)} of ${entries(all)} ${verb}, ${number(rest)} left.`, all - rest, all];
  if (stage === "reading") {
    return [`Your browser reads your ${service} history and sends it to Plekt. Plekt already checks what comes in.`,
      `${entries(total)} received so far: ${number(total - left)} checked, ${number(left)} left to check. ${service} does not say how long your history is, so there is no total yet.${before}`];
  }
  if (stage === "matching") {
    const [text, done, all] = of(total, left, "checked");
    return [`${sent} Plekt now looks up each title to find the right film or episode.`, `${text}${before}`, done, all];
  }
  if (stage === "saving") return ["Every title is matched. Plekt now adds the watches to your history.", ...of(total, unsaved, "done")];
  const text = `For some entries ${service} did not say how much you watched. Plekt compares them with your history and with what you watched next, to find the ones you finished.`;
  return check?.total ? [text, ...of(check.total, check.left, "checked")] : [text, "This is the last check. It takes a moment."];
}

function stepHtml(entry, [stage, name], state, { title, service, now }) {
  if (state !== "now") return `<li data-state="${state}"><b>${name}</b> <span>${state === "done" ? "Done" : "Still to come"}</span></li>`;
  const [text, count, done, total] = stepWork(entry, service);
  const bar = total ? `<progress max="${total}" value="${done}" aria-label="${title}: ${name}"></progress>` : "";
  const waits = entry.waiting.map((wait) => `<p class="companion-review-wait">${waitHtml(wait, service, now)}</p>`).join("");
  return `<li data-state="now" aria-current="step"><b>${name}</b> <span>${entry.waiting.length ? "Waiting" : "Now"}</span>
    <p>${text}</p>${bar}<p>${count}</p>${waits}<p class="companion-review-note">Last progress: ${agoText(entry.lastAt, now)}.</p></li>`;
}

function runningHtml(entry, context) {
  const { counts, stage } = entry;
  const at = STEPS.findIndex(([key]) => key === stage);
  const results = RESULTS.filter(([key]) => counts[key] || key === "review").map(([key, label, text]) => `<div><dt>${label}</dt><dd><b>${number(counts[key])}</b> <span>${text}</span></dd></div>`).join("");
  return `<h3><span class="companion-review-indicator" aria-hidden="true"></span>${context.title}: the import is ${entry.waiting.length ? "waiting" : "running"}</h3>
    <p>When it is finished, the list opens here by itself and you can answer. ${stage === "reading" ? "You can leave this page, but keep the browser with Plekt Companion open until it has sent everything." : "You can leave this page. Plekt goes on by itself."}</p>
    <ol class="companion-review-steps" aria-label="${context.title}: steps of the import">${STEPS.map((step, index) => stepHtml(entry, step, index < at ? "done" : index === at ? "now" : "next", context)).join("")}</ol>
    <h4>Results so far</h4>
    <dl aria-label="${context.title}: results so far, in entries">${results}</dl>
    <p class="companion-review-note">Each episode counts as one entry.</p>`;
}

function finishedHtml({ counts, startedAt, unread }, { title, service, now }) {
  // What waits is counted in the tabs, where a show is one.
  const summary = RESULTS.filter(([key]) => !["review", "later"].includes(key) && counts[key]).map(([key, label]) => `${number(counts[key])} ${label.toLowerCase()}`).join(", ");
  return `<p><b>${title}</b> import of ${escapeHtml(whenText(startedAt, now))} is finished. ${entries(counts.total)}${summary ? `: ${escapeHtml(summary)}` : ""}.</p>
    ${unread ? `<p class="companion-review-wait">The browser that sent this was disconnected before the end, so the rest of your ${service} history was not read. To import it, connect a browser in ${SETTINGS}, and choose <b>Take over the import</b> in the extension.</p>` : ""}`;
}

export function importProgressHtml(progress, now = progress?.now ?? Date.now()) {
  const imports = progress?.imports || [];
  return imports.map((entry) => {
    const nameProfile = imports.filter((other) => other.service === entry.service).length > 1 && entry.profile.name;
    const service = serviceName(entry.service);
    const context = { service, now, title: escapeHtml(nameProfile ? `${service}, ${entry.profile.name}` : service) };
    return `<section class="companion-review-import" data-stage="${entry.stage}" data-waiting="${Boolean(entry.waiting.length)}">${(entry.stage === "finished" ? finishedHtml : runningHtml)(entry, context)}</section>`;
  }).join("");
}
