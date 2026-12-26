// What an import from Netflix or Prime Video is doing, at the top of the Companion
// review page. Pure: no requests and no page state. Every number here counts entries.
import { serviceName } from "./companion-review-view.js?v=2.7.1.2.3";
import { escapeHtml } from "./utils.js?v=2.7.1.2.3";

const STAGES = { reading: "Syncing from your browser", matching: "Matching titles", saving: "Adding watches to your history", rules: "Applying the first-import rules", finished: "Finished" };
const RESULTS = [["added", "Added to your history"], ["already", "Already in your history"], ["tooLittle", "Too little watched"], ["leftOut", "Left out"]];

const number = (value) => value.toLocaleString();
const entries = (count) => `${number(count)} ${count === 1 ? "entry" : "entries"}`;
const timeText = (value) => new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** A time today, or a date and time when it was another day. */
function whenText(value, now) {
  const sameDay = new Date(value).toDateString() === new Date(now).toDateString();
  return sameDay ? timeText(value) : `${new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${timeText(value)}`;
}

export function serviceActivity(progress, service) {
  const active = progress?.imports.filter((entry) => entry.service === service && entry.stage !== "finished") || [];
  const working = active.find((entry) => !entry.waiting.length);
  return {
    label: working ? { reading: "Syncing", matching: "Matching titles", saving: "Saving watches", rules: "Checking watch progress" }[working.stage] : active.length ? "Waiting" : "",
    moving: Boolean(working),
  };
}

export const importActive = (progress) => Boolean(progress?.imports.some((entry) => entry.stage !== "finished"));

function waitText({ reason, since, until, count }, service, now) {
  const again = until ? ` It tries again at about ${whenText(until, now)}.` : "";
  return {
    browser: `Waiting for the browser: Plekt last heard from the extension at ${whenText(since, now)}. Reading goes on while that browser is open and signed in to ${service}. The extension's own window says if something is wrong.`,
    revoked: "Stopped: the browser that was sending this is no longer connected to Plekt. Connect it again in Settings, or start the import from another browser.",
    restore: "Paused: a restore is running. Checking goes on when it is finished.",
    move: "Paused: a Plex managed user is being moved. Checking goes on when the move is finished or cancelled.",
    metadata: `Paused: the metadata service (TMDB) is not answering.${again}`,
    backup: `Paused: Plekt could not make the backup it needs before the first import, so nothing is saved yet.${again} The server log says why.`,
    retry: `${entries(count || 0)} could not be looked up yet.${again}`,
    claimed: `Plekt was stopped while it was checking these. It takes them up again at about ${whenText(until || now, now)}.`,
    turn: `Waiting since ${whenText(since, now)}: Plekt is doing its other background work first. Checking goes on by itself.`,
  }[reason] || "";
}

function progressText({ stage, counts }, service) {
  const { total, left, unsaved, earlier } = counts;
  const before = earlier ? ` ${entries(earlier)} came with an earlier import.` : "";
  if (stage === "reading") return `${entries(total)} received so far: ${number(total - left)} checked, ${number(left)} left. ${service} does not say how long the history is, so the total is not known yet.${before}`;
  if (stage === "matching") return `${number(total - left)} of ${entries(total)} checked, ${number(left)} left. The browser has sent everything.${before}`;
  if (stage === "saving") return `Every title is matched. ${entries(unsaved)} left to save.${before}`;
  return `Every title is matched. Plekt is now settling what it can of the entries ${service} gave no progress for.${before}`;
}

const NEXT = {
  reading: "Next: when the browser is done, Plekt matches the rest and then settles entries without progress by its own rules. Until then the review list can grow and shrink.",
  matching: "Next: when every title is matched, Plekt settles entries without progress by its own rules, so the review list can still get shorter.",
  saving: "Next: Plekt settles entries without progress by its own rules, so the review list can still get shorter.",
  rules: "This is the last step. The review list can still get shorter.",
};

function importHtml(entry, { now, nameProfile }) {
  const { stage, counts } = entry;
  const service = serviceName(entry.service);
  const title = escapeHtml(nameProfile && entry.profile.name ? `${service}, ${entry.profile.name}` : service);
  const results = RESULTS.filter(([key]) => counts[key]);
  if (stage === "finished") {
    // What waits is counted in the tab, where a show is one.
    const summary = results.map(([key, label]) => `${number(counts[key])} ${label.toLowerCase()}`).join(", ");
    return `<p><b>${title}</b> import of ${escapeHtml(whenText(entry.startedAt, now))} is finished. ${entries(counts.total)}${summary ? `: ${escapeHtml(summary)}` : ""}.</p>`;
  }
  const bar = stage === "reading" || !counts.total ? "" : `<progress max="${counts.total}" value="${counts.total - counts.left}" aria-label="${title}: entries checked"></progress>`;
  const waits = entry.waiting.map((wait) => `<p class="companion-review-wait">${escapeHtml(waitText(wait, service, now))}</p>`).join("");
  const list = results.map(([key, label]) => `<div><dt>${label}</dt><dd>${number(counts[key])}</dd></div>`).join("");
  return `<h3 role="status"><span class="companion-review-indicator" aria-hidden="true"></span>${title} ? ${entry.waiting.length ? "Waiting" : STAGES[stage]}</h3>
    <p>${escapeHtml(progressText(entry, service))}</p>${bar}${waits}
    ${list ? `<dl aria-label="${title}: results so far, in entries">${list}</dl>` : ""}
    <p class="companion-review-note">${NEXT[stage]}</p>`;
}

export function importProgressHtml(progress, now = Date.now()) {
  const imports = progress?.imports || [];
  return imports.map((entry) => {
    const nameProfile = imports.filter((other) => other.service === entry.service).length > 1;
    return `<section class="companion-review-import" data-stage="${entry.stage}" data-waiting="${Boolean(entry.waiting.length)}">${importHtml(entry, { now, nameProfile })}</section>`;
  }).join("");
}
