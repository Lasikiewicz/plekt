// The stages of "Move a managed profile" (Settings > Users) as HTML, and the wording of every reason a title stayed
// behind. No requests and no state here; managed-move-panel.js decides which stage shows.

import { escapeAttribute as attr, escapeHtml as esc } from "./utils.js?v=2.8.0.0.13";

export const DATE_WARNING = "Plex will treat these as watched today, because it has no way to accept older dates. Plekt keeps the real dates.";
const LEFT_ALONE = ["part_watched", "not_available", "not_chosen", "changed"];
const KEPT_PLACES = ["kept_newer", "watched"];

const REASONS = {
  deleted: "Deleted from Plex, so it can't be identified",
  changed: "This Plex item is now a different title",
  no_ids: "Plex has no ID for it, so it can't be identified",
  no_date: "Plex has no date for it",
  other_order: "This show uses another episode order in Plekt",
  date_review: "Doubtful date. Sent to Manual Watch review",
  date: "Doubtful date",
  part_watched: "Part watched on this account, so it was left as it is",
  not_available: "This account can't see it",
  not_chosen: "In a library you did not choose",
  unwatched: "Marked unwatched in Plekt",
  failed: "Plex did not show it as watched afterwards",
  held: "Could not be matched with certainty",
  sending: "Not confirmed",
};
const SERVER_REASONS = { part_watched: "part watched there, so it was left as it is", not_available: "not on this server", held: "could not be matched with certainty" };

const plural = (count, one, many = `${one}s`) => `${Number(count).toLocaleString()} ${count === 1 ? one : many}`;
const when = (iso) => { const date = new Date(iso); return Number(date) > 0 ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "no date"; };
const code = (play) => (play.season == null ? "" : `, S${String(play.season).padStart(2, "0")}E${String(play.episode).padStart(2, "0")}`);
export const playName = (play) => (play.showTitle || play.show_title ? `${play.showTitle || play.show_title}${code(play)}` : play.title);

const lead = (text) => `<p class="managed-move-lead" tabindex="-1" data-move-lead>${esc(text)}</p>`;
const message = (text, tone = "muted") => (text ? `<p class="message" data-tone="${tone}">${esc(text)}</p>` : "");
const button = (action, label, { main = false, disabled = false } = {}) => `<button class="${main ? "button-primary is-ready" : "button-ghost"} sync-action-btn sync-tool-button" type="button" data-move-action="${action}"${disabled ? " disabled" : ""}>${esc(label)}</button>`;
const footer = (...buttons) => `<div class="user-options-footer">${buttons.filter(Boolean).join("")}</div>`;
const failure = (text) => (text ? `<div class="setup-error" role="alert"><p>${esc(text)}</p></div>` : "");
const rows = (entries) => `<div class="setup-list managed-move-list">${entries.map(([name, note]) => `<div class="setup-row managed-move-row"><span class="setup-row-name"><b>${esc(name)}</b></span><small>${esc(note)}</small></div>`).join("")}</div>`;
const select = (field, label, options, value, empty) => `<label class="field-label">${esc(label)}<select class="field" data-move-field="${field}"><option value="">${esc(empty)}</option>${options.map((entry) => `<option value="${attr(entry.value)}"${String(entry.value) === String(value) ? " selected" : ""}>${esc(entry.label)}</option>`).join("")}</select></label>`;
const toggle = (attributes, label, checked) => `<label class="checkbox-label"><input type="checkbox" ${attributes}${checked ? " checked" : ""} /><span>${esc(label)}</span></label>`;

function pickStage(view) {
  const { servers = [], profiles = null, users = [], picked = {}, move, busy, error } = view;
  if (view.loading) return message("Looking for managed profiles...");
  if (!servers.length) return `${failure(error)}${error ? "" : message("Connect the Plex server you own by signing in with Plex first, in Settings, Media servers.")}${footer(button("reload", "Try again", { main: true }))}`;
  const read = move?.status === "ready";
  return `<div class="managed-move-grid">
      ${servers.length > 1 ? select("connectionId", "Plex server", servers.map((entry) => ({ value: entry.connectionId, label: entry.serverName || "Plex" })), picked.connectionId, "Choose a server") : ""}
      ${select("accountId", "Managed profile", (profiles || []).map((entry) => ({ value: entry.id, label: entry.title })), picked.accountId, "Choose a profile")}
      ${select("user", "Plekt user who gets the plays", users.map((name) => ({ value: name, label: name })), picked.user, "Choose a user")}
    </div>
    ${profiles && !profiles.length ? message("This Plex server has no managed profiles.") : ""}
    ${busy ? message("Reading the plays from Plex. This can take a few minutes.") : ""}
    ${failure(error)}
    ${read ? `${lead("Is this the right person?")}${message(move.counts.total ? `${plural(move.counts.total, "play")} found. The latest:` : "This profile has no plays on this server.")}
      ${move.recent.length ? rows(move.recent.map((play) => [playName(play), when(play.viewed_at)])) : ""}` : ""}
    ${footer(button("cancel", "Cancel"), read && move.counts.total ? button("confirm-person", "Yes, continue", { main: true }) : "", error && picked.accountId && picked.user ? button("read", "Try again", { main: true }) : "")}`;
}

function signInStage({ move, signIn = {}, busy, error }) {
  const { authUrl, found, retry } = signIn;
  if (found) {
    return `${lead(`Signed in as ${found.username}. Is this the right account?`)}${message(`Libraries on ${found.serverName || "Plex"} to use:`)}
      <div class="managed-move-ticks">${found.libraries.map((entry) => toggle(`data-move-library="${attr(entry.id)}"`, entry.title, signIn.libraryIds.includes(entry.id))).join("")}</div>
      ${failure(error)}${footer(button("other-account", "Use a different account", { disabled: busy }), button("confirm-account", busy ? "Checking..." : "Yes, continue", { main: true, disabled: busy || !signIn.libraryIds.length }))}`;
  }
  return `${lead(`${move.profileTitle} signs in to their new Plex account`)}
    ${message("First, share your libraries with the new account and accept the invite. Stop using the old profile now, but keep it until you have checked the result.")}
    ${authUrl ? `<input class="field" type="text" readonly value="${attr(authUrl)}" aria-label="Plex sign-in link" data-move-url />` : ""}
    ${failure(error)}${signIn.waiting && !error ? message(signIn.copied || "Waiting for the sign-in...") : ""}
    ${footer(button("cancel", "Cancel"), authUrl ? button("copy", "Copy link") : "",
    retry ? button("check", busy ? "Checking..." : "Check again", { main: true, disabled: busy }) : "",
    authUrl ? button("open", "Open Plex sign-in", { main: !retry }) : retry ? "" : button("sign-in", busy ? "Starting..." : signIn.waiting ? "Get a new link" : "Start the sign-in", { main: true, disabled: busy }))}`;
}

// Certain questions come from the server; a deleted title Plekt may already know is offered, and left out unless accepted.
export function questionsOf(preview) {
  const asked = preview.questions.map((entry) => ({ keys: [entry.historyKey], recordId: entry.recordId, required: true, name: playName(entry.plex),
    text: `Plex has a play on ${when(entry.plex.watchedAt)}. Plekt has one on ${when(entry.plekt.watchedAt)}. Is that one play or two?`, choices: [["same", "One play"], ["separate", "Two plays"]] }));
  const offered = new Map();
  for (const entry of preview.unidentified.filter((play) => play.suggestion)) {
    const known = offered.get(entry.suggestion.recordId);
    if (known) known.keys.push(entry.historyKey);
    else offered.set(entry.suggestion.recordId, { keys: [entry.historyKey], recordId: entry.suggestion.recordId, required: false, name: playName(entry),
      text: "Plex no longer has this title. Is it the one with the same name already in this user's history?", choices: [["use", "Yes, the same"], ["", "No, leave it out"]] });
  }
  return [...asked, ...offered.values()];
}

export const unanswered = (questions, answers) => questions.filter((entry) => entry.required && !answers[entry.keys[0]]).length;

function questionBox(entry, index, answers) {
  const chosen = answers[entry.keys[0]]?.answer || (entry.required ? null : "");
  return `<div class="setup-summary"><span class="setup-summary-head">Question: ${esc(entry.name)}</span><p>${esc(entry.text)}</p>
    <div class="user-options-footer managed-move-answers">${entry.choices.map(([value, label]) => `<button class="button-ghost sync-action-btn sync-tool-button${chosen === value ? " is-chosen" : ""}" type="button" aria-pressed="${chosen === value}" data-move-question="${index}" data-move-answer="${value}">${esc(label)}</button>`).join("")}</div></div>`;
}

export const leftBehindCount = (summary) => summary.leftOut.length + LEFT_ALONE.reduce((sum, name) => sum + (summary.titles[name] || 0), 0);
// Only servers that lack something and could be read are offered.
export const offeredServers = (summary) => summary.servers.filter((entry) => !entry.error && entry.titles > 0);
export const summaryLine = (summary) => {
  const behind = leftBehindCount(summary);
  return `${plural(summary.titles.send, "title")} will be marked watched.${behind ? ` ${behind.toLocaleString()} can't be moved.` : ""}`;
};

function summaryStage({ move, user, questions = [], answers = {}, summary, others, busy, error }) {
  const open = unanswered(questions, answers);
  const resuming = Boolean(move.run?.paused);
  if (!summary && !questions.length) return `${busy ? message("Checking what will move. This can take a few minutes.") : ""}${failure(error)}${footer(button(resuming ? "cancel-move" : "cancel", resuming ? "Cancel the move" : "Cancel"), busy ? "" : button("summary", "Try again", { main: true }))}`;
  const servers = summary && !resuming ? offeredServers(summary) : [];
  const unread = summary && !resuming ? summary.servers.filter((entry) => entry.error).map((entry) => entry.serverName || entry.provider) : [];
  const done = summary ? summary.titles.already + summary.titles.done : 0;
  return `${lead(open ? `Answer ${plural(open, "question")} first` : summary ? summaryLine(summary) : "Checking what will move...")}
    ${summary && done ? message(`${done.toLocaleString()} more ${done === 1 ? "is" : "are"} already watched on the new account.`) : ""}
    ${questions.length ? `<div class="managed-move-questions">${questions.map((entry, index) => questionBox(entry, index, answers)).join("")}</div>` : ""}
    ${message(DATE_WARNING, "warning")}
    ${servers.length ? toggle("data-move-others", `Also mark them watched on ${user}'s other media servers (${servers.map((entry) => entry.serverName || entry.provider).join(", ")})`, others) : ""}
    ${unread.length ? message(`${unread.join(", ")} could not be read, so nothing will be sent there.`) : ""}
    ${summary && !summary.historicalSending ? failure("\"Sync historical watched items to Plex\" is off for this user, so nothing would reach the new account. Turn it on first.") : ""}
    ${failure(error)}
    ${footer(button(resuming ? "cancel-move" : "cancel", resuming ? "Cancel the move" : "Cancel"),
    button("move", busy ? "Checking..." : resuming ? "Continue" : "Move", { main: true, disabled: Boolean(busy || open || !summary || !summary.historicalSending) }))}`;
}

const STEPS = { marks: "Marking titles watched on Plex", positions: "Setting places in part-watched titles", servers: "Marking titles watched on" };
export function progressText(run = {}) {
  const { step = "", server = "", done = 0, total = 0 } = run.progress || {};
  if (!run.progress) return { title: run.status === "sent" ? "Finishing" : "Preparing the move", meta: "", percent: 0 };
  return { title: step === "servers" ? `${STEPS.servers} ${server}` : STEPS[step] || "Saving the plays in Plekt", meta: `${done.toLocaleString()} of ${total.toLocaleString()}`, percent: total ? Math.round((done / total) * 100) : 0 };
}

function movingStage({ move, user, busy, error }) {
  const { title, meta, percent } = progressText(move.run);
  return `<div class="sync-progress full-sync-progress-bar is-live" role="group" aria-label="Move progress"><div class="sync-progress-summary"><strong>${esc(title)}</strong><span>${esc(meta)}</span></div>
      <div class="sync-progress-track" role="progressbar" aria-label="${attr(title)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span class="sync-progress-fill" style="transform:scaleX(${percent / 100})"></span></div></div>
    ${message(busy === "cancelling" ? "Cancelling..." : `Syncing is paused for ${user} until this is done. You can close this page.`)}${failure(error)}`;
}

function stoppedStage({ move, user, busy, error }) {
  const why = move.run.status === "interrupted" ? "Plekt was restarted. What was already done is saved." : move.run.error;
  return `${failure(`The move stopped. ${why}`)}${message(`Syncing stays paused for ${user} until you choose.`)}${error ? failure(error) : ""}
    ${footer(button("cancel-move", "Cancel the move", { disabled: busy }), button("continue", "Continue", { main: true, disabled: busy }))}`;
}

// Each title that did not arrive, with its reason: first what Plekt left out, then what each server did not take.
export function behindRows(results) {
  const list = results.leftOut.map((entry) => [entry.title, REASONS[entry.reason] || REASONS.held]);
  for (const entry of results.notMoved) {
    if (["", "sent", "already"].includes(entry.mark)) {
      if (entry.position === "unconfirmed") list.push([entry.title, "Its place could not be confirmed"]);
      continue;
    }
    if (entry.connectionId === results.connectionId) list.push([entry.title, REASONS[entry.mark] || REASONS.held]);
    else list.push([entry.title, `${results.servers[entry.connectionId] || "Other server"}: ${SERVER_REASONS[entry.mark] || "not confirmed"}`]);
  }
  return list;
}

export function placesLine(positions = {}, state = "") {
  const kept = positions.sent || 0;
  const lost = Object.entries(positions).reduce((sum, [name, count]) => sum + (name === "sent" || KEPT_PLACES.includes(name) ? 0 : count), 0);
  // Only in results saved before places moved for Plex Home members.
  if (state === "home" && !Object.keys(positions).length) return "Places in part-watched titles did not move, because the new account is in your Plex Home.";
  if (["no_token", "not_checked"].includes(state)) return "Places in part-watched titles could not be read safely, so they did not move.";
  return [kept ? `${plural(kept, "part-watched title")} kept ${kept === 1 ? "its" : "their"} place.` : "", lost ? `${plural(lost, "place")} did not move.` : ""].filter(Boolean).join(" ");
}

function resultStage({ move, results, error }) {
  if (!results) return `${error ? failure(error) : message("Loading the result...")}${footer(button("close", "Close"), error ? button("results", "Try again", { main: true }) : "")}`;
  const counts = results.counts[results.connectionId] || { marks: {}, positions: {} };
  const moved = counts.marks.sent || 0;
  const already = counts.marks.already || 0;
  const cancelled = move.run.status === "cancelled";
  const behind = behindRows(results);
  return `${lead(cancelled ? `Cancelled. ${plural(moved, "title")} had already moved.` : `Done. ${plural(moved, "title")} moved.`)}
    ${message(["Syncing is on again.", already ? `${already.toLocaleString()} more ${already === 1 ? "was" : "were"} already watched.` : "", placesLine(counts.positions, move.account?.resumePositions)].filter(Boolean).join(" "), "success")}
    ${behind.length ? `<span class="setup-summary-head">${behind.length.toLocaleString()} did not move</span>${rows(behind)}` : ""}
    ${message("Check the new account in Plex before you remove the old profile. Plex deletes a removed profile for good.")}
    ${footer(button("close", "Close", { main: true }))}`;
}

const STAGES = { pick: pickStage, "sign-in": signInStage, summary: summaryStage, moving: movingStage, stopped: stoppedStage, result: resultStage };
export const renderStage = (view) => STAGES[view.stage](view);

// Where a saved move is. "sent" counts as moving: the server finishes it by itself.
export function stageOf(move) {
  const status = move.run?.status;
  if (["finished", "cancelled"].includes(status)) return "result";
  if (move.run?.paused || move.run?.running) return move.run.running || status === "sent" ? "moving" : "stopped";
  if (["confirmed", "connected"].includes(move.account?.status)) return "summary";
  return move.account ? "sign-in" : "pick";
}
