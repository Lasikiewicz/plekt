// The Companion review page: what the browser extension sent and Plekt could not
// settle by itself. Each card asks its questions (companion-review-issues.js); this file does what the answers say.
// While an import runs, its service shows only the progress (companion-review-progress.js), and nothing can be answered.
import { setCompanionReviewCount } from "./companion-review-nav.js?v=2.8.0.0.13";
import { companionRequest, openCompanionMatchDialog, openCompanionSeasonDialog } from "./companion-review-match.js?v=2.8.0.0.13";
import { openCompanionConfirmDialog } from "./companion-review-confirm.js?v=2.8.0.0.13";
import { seasonsToOpen, watchedOn } from "./companion-review-episodes.js?v=2.8.0.0.13";
import { cardIssues, filterOf, FILTERS } from "./companion-review-issues.js?v=2.8.0.0.13";
import { importProgressHtml, importStepText, pendingText, serviceActivity } from "./companion-review-progress.js?v=2.8.0.0.13";
import { entryCount, groupHtml, groupReviewItems, outcomeText, reviewFilters, selectionSummary, serviceName, serviceTabs, tabIntro, titlesText } from "./companion-review-view.js?v=2.8.0.0.13";
import { tmdbImage } from "./images.js?v=2.8.0.0.13";
import { currentTenantCacheKey, state } from "./state.js?v=2.8.0.0.13";
import { episodeCode, escapeHtml, openConfirmDialog } from "./utils.js?v=2.8.0.0.13";
import { openWatchDatePrompt, watchedReferenceFor } from "./watch-action.js?v=2.8.0.0.13";

const PAGE_SIZE = 100;
const PROGRESS_MS = 5_000;
// The whole list is read on every fourth turn. In between only a running import's progress is.
const TURNS_PER_LIST = 4;
let items = [];
let progress = null;
let shownProgress = "";
let turns = 0;
let loaded = false;
let filter = "";
let service = "";
let shown = PAGE_SIZE;
let busy = false;
let latestLoad = 0;
let owner = "";
let timer = null;
let marked = 0; // when an episode was last marked by hand, so its card is read again soon
const view = { selected: new Set(), open: new Set(), watched: {}, shows: new Map(), image: tmdbImage };

const byId = (id) => document.getElementById(id);
/** The items of the open tab. Netflix and Prime Video are never mixed, in a list or in an answer. */
const mine = () => items.filter((item) => item.service === service);
/** While an import of this service runs there is no list. The server refuses its answers too (importState.js). */
const locked = () => serviceActivity(progress, service).locked;
const listed = () => (locked() ? [] : mine());
const visible = () => listed().filter((item) => filterOf(item) === filter);

function message(text, tone = "muted") {
  byId("companionReviewMessage").textContent = text;
  byId("companionReviewMessage").dataset.tone = tone;
}

function renderBar() {
  const entries = visible();
  const { chosen, approvable, text, note } = selectionSummary(entries, view.selected);
  byId("companionReviewSelected").textContent = text;
  byId("companionReviewAllLabel").textContent = `Select all ${entryCount(entries.length)}`;
  byId("companionReviewBulkBar")?.classList.toggle("has-selection", chosen.length > 0);
  byId("companionReviewBulkNote").textContent = note;
  const approveButton = byId("companionReviewApprove");
  const dismissButton = byId("companionReviewDismiss");
  approveButton.textContent = approvable.length ? `Add ${approvable.length} as watched` : "Add as watched";
  dismissButton.textContent = `Leave out ${chosen.length}`;
  approveButton.disabled = busy || !approvable.length;
  dismissButton.disabled = busy || !chosen.length;
  approveButton.parentElement.hidden = !chosen.length;
  const all = byId("companionReviewAll");
  all.checked = chosen.length > 0 && chosen.length === entries.length;
  all.indeterminate = chosen.length > 0 && !all.checked;
}

function renderServices() {
  const tabs = serviceTabs(items, progress, service);
  if (!tabs.some((tab) => tab.service === service)) service = (tabs.find((tab) => tab.count) || tabs.find((tab) => tab.unfinished) || tabs[0])?.service || "";
  const box = byId("companionReviewServices");
  const services = tabs.map((tab) => tab.service).join(",");
  if (box.dataset.services !== services) {
    box.innerHTML = tabs.map((tab) => `<button type="button" class="companion-review-service" data-review-service="${tab.service}">
      <strong>${escapeHtml(tab.label)}</strong><span class="companion-review-service-state"></span>
    </button>`).join("");
    box.dataset.services = services;
  }
  for (const tab of tabs) {
    const button = box.querySelector(`[data-review-service="${tab.service}"]`);
    const { label, moving } = serviceActivity(progress, tab.service);
    button.setAttribute("aria-pressed", String(tab.service === service));
    button.dataset.moving = String(moving);
    const status = button.querySelector(".companion-review-service-state");
    const statusText = label || (tab.count ? `${tab.count} to review` : tab.unfinished ? "Maybe not finished" : "Up to date");
    if (status.textContent !== statusText) status.textContent = statusText;
  }
  byId("companionReviewToolbar").hidden = !tabs.length;
}

/** Changes only the text and the attributes that differ, so a refresh does not disturb a reader's place or a selection. */
function patch(old, fresh) {
  const [before, after] = [[...old.childNodes], [...fresh.childNodes]];
  if (before.length !== after.length || before.some((node, index) => node.nodeName !== after[index].nodeName)) {
    old.replaceChildren(...after);
    return;
  }
  before.forEach((node, index) => {
    const next = after[index];
    if (node.nodeType === 3 && node.data !== next.data) node.data = next.data;
    for (const { name, value } of next.attributes || []) if (node.getAttribute(name) !== value) node.setAttribute(name, value);
    for (const { name } of [...node.attributes || []]) if (!next.hasAttribute(name)) node.removeAttribute(name);
    patch(node, next);
  });
}

function renderProgress() {
  const box = byId("companionReviewProgress");
  const html = importProgressHtml(progress && { ...progress, imports: progress.imports.filter((entry) => entry.service === service) });
  if (shownProgress !== html) {
    const next = document.createElement("template");
    next.innerHTML = html;
    patch(box, next.content);
    shownProgress = html;
  }
  box.hidden = !html;
  // Read aloud, so it is written only when the step changes.
  const step = importStepText(progress, service);
  if (byId("companionReviewStep").textContent !== step) byId("companionReviewStep").textContent = step;
  byId("companionReviewMatching").textContent = locked() ? "" : pendingText(progress, service);
}

/** The open tab. When its last entry was answered, the next one that has entries. */
function openFilter(filters) {
  const place = (wanted) => FILTERS.findIndex(([key]) => key === wanted);
  return (filters.find(([key]) => key === filter) || filters.find(([key]) => place(key) > place(filter)) || filters[0])?.[0] || "";
}

export function renderCompanionReviewPage() {
  const list = byId("companionReviewList");
  if (!list) return;
  const focused = document.activeElement?.closest?.(["action", "select", "group", "filter"].map((key) => `#companion-review-view [data-review-${key}]`).join(", "));
  renderServices();
  const filters = reviewFilters(listed());
  filter = openFilter(filters);
  const focusKey = focused && Object.entries(focused.dataset).filter(([key]) => key !== "reviewPartial").map(([key, value]) => `[data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}="${CSS.escape(value)}"]`).join("");
  byId("companionReviewFilters").innerHTML = filters.map(([key, label, count]) =>
    `<button class="manual-watch-review-date-pill${key === filter ? " is-selected" : ""}" type="button" data-review-filter="${key}" aria-pressed="${key === filter}">${escapeHtml(label)} <span>${count}</span></button>`).join("");
  byId("companionReviewIntro").textContent = tabIntro(filter, service);
  const groups = groupReviewItems(visible());
  list.innerHTML = groups.slice(0, shown).map((group) => groupHtml(group, view)).join("");
  for (const box of list.querySelectorAll('[data-review-partial="true"]')) box.indeterminate = true;
  byId("companionReviewMore").hidden = groups.length <= shown;
  byId("companionReviewTools").hidden = !filters.length;
  byId("companionReviewEmpty").hidden = !loaded || locked() || mine().length > 0;
  renderProgress();
  renderBar();
  if (focusKey) byId("companion-review-view").querySelector(focusKey)?.focus({ preventScroll: true });
}

function reset() {
  items = [];
  progress = null;
  loaded = false;
  service = new URLSearchParams(location.search).get("service") || "";
  openService();
}

/** A tab opens at its start, with nothing ticked. */
function openService() {
  filter = "";
  shown = PAGE_SIZE;
  view.selected.clear();
  view.open.clear();
}

export async function loadCompanionReview() {
  const current = ++latestLoad;
  const user = currentTenantCacheKey();
  if (owner !== user) reset();
  owner = user;
  let data;
  try {
    data = await companionRequest("/api/companion-review");
  } catch (error) {
    if (current === latestLoad) message(`Could not load the list: ${error.message}`, "error");
    return;
  }
  if (current !== latestLoad || currentTenantCacheKey() !== user) return;
  const waited = locked();
  items = data.items;
  view.watched = data.watched;
  progress = data.progress;
  turns = 0;
  loaded = true;
  const ids = new Set(items.map((item) => item.id));
  for (const id of view.selected) if (!ids.has(id)) view.selected.delete(id);
  setCompanionReviewCount(data.total, data.unfinished, data.importing);
  if (state.activeView === "companionReview") renderCompanionReviewPage();
  if (waited && !locked()) message(`The ${serviceName(service)} import is finished.${mine().length ? " You can answer now." : ""}`, "success");
}

/** Only what the imports are doing. A new stage changes the list as well, so that reads everything, as soon as no window is open. */
async function loadProgress() {
  const current = latestLoad;
  const user = currentTenantCacheKey();
  const data = await companionRequest("/api/companion-review?progress=1").catch(() => null);
  if (!data || current !== latestLoad || currentTenantCacheKey() !== user || owner !== user) return;
  const stages = (value) => JSON.stringify((value?.imports || []).map((entry) => [entry.service, entry.profile.id, entry.stage, entry.waiting.map(({ reason }) => reason)]));
  if (stages(data.progress) !== stages(progress)) {
    if (mayReload()) await loadCompanionReview();
    return;
  }
  progress = data.progress;
  if (state.activeView !== "companionReview") return;
  renderServices();
  renderProgress();
}

const mayReload = () => !busy && !document.querySelector(".watch-date-overlay");

function refresh() {
  if (document.visibilityState === "hidden") return;
  turns += 1;
  if ((turns >= TURNS_PER_LIST || Date.now() - marked < 60_000) && mayReload()) loadCompanionReview();
  else loadProgress();
}

/** `doing` is shown until the answer is in, so a long list does not look like a dead button. */
async function act(work, doing = "") {
  if (busy) return;
  busy = true;
  if (doing) message(doing);
  renderBar();
  try {
    const result = await work();
    if (result) message(outcomeText(result), "success");
  } catch (error) {
    message(error.message, "error");
  } finally {
    busy = false;
    await loadCompanionReview();
    renderBar();
  }
}

const ASK_FROM = 10;
async function approveSelected() {
  const chosen = selectionSummary(visible(), view.selected).approvable;
  if (!chosen.length || busy) return;
  const confirmed = chosen.length < ASK_FROM || await openConfirmDialog({
    title: `Add ${entryCount(chosen.length)} as watched?`,
    body: `Plekt will use the watch dates reported by ${serviceName(chosen[0].service)}.`,
    confirmLabel: `Add ${chosen.length} as watched`,
  });
  if (confirmed) approve(chosen);
}

async function dismiss(ids) {
  if (!ids.length || busy) return;
  const confirmed = ids.length === 1 || await openConfirmDialog({
    title: `Leave out ${titlesText(items.filter((item) => ids.includes(item.id)))}?`,
    body: `${ids.length} entries in total. They leave this list and are not asked about again. Watched marks in Plekt and your connected apps stay as they are.`,
    confirmLabel: "Leave out",
    danger: true,
  });
  if (confirmed) await act(() => companionRequest("/api/companion-review/dismiss", { ids }), `Leaving out ${entryCount(ids.length)}...`);
}

async function chooseMatch(chosen, { open = openCompanionMatchDialog, ...options } = {}) {
  if (!chosen.length || busy) return;
  const result = await open({ items: chosen, watched: view.watched, ...options });
  if (result) await act(async () => result);
}

/** Adds matched items to the history at the dates the service gave. */
const approve = (chosen) => act(() => companionRequest("/api/companion-review/approve", { items: chosen.map(({ id }) => ({ id })) }), `Adding ${entryCount(chosen.length)} as watched...`);

async function chooseDate(chosen) {
  const [{ match }] = chosen;
  const answer = await openCompanionConfirmDialog({ items: chosen, title: { ...match, mediaType: match.mediaType === "movie" ? "movie" : "tv" }, watched: view.watched[match.tmdbId] });
  if (answer) await act(() => companionRequest("/api/companion-review/approve", { items: answer }));
}

/** One of the offered titles. It is shown first, and nothing is saved without a confirmation. */
async function pickOption(chosen, option) {
  const film = option.mediaType === "movie";
  const dates = film && chosen.length === 1;
  const answer = await openCompanionConfirmDialog({ items: chosen, title: option, dates });
  if (answer) await act(() => companionRequest("/api/companion-review/match", { ids: chosen.map((item) => item.id), mediaType: option.mediaType, tmdbId: option.tmdbId, ...(dates ? { watched: true, watchedAt: answer[0].watchedAt } : {}) }));
}

const showOf = (group) => group.items.map((item) => item.match || item.suggestions?.show).find(Boolean);

async function toggleEpisodes(key) {
  const group = groupFor(key);
  if (!group) return;
  const show = showOf(group);
  const id = `${key}@all`;
  if (view.open.delete(id)) { renderCompanionReviewPage(); return; }
  view.open.add(id);
  const known = view.shows.get(String(show.tmdbId));
  if (!known?.episodes) {
    view.shows.delete(String(show.tmdbId));
    renderCompanionReviewPage();
    const loadedShow = await companionRequest(`/api/companion-review/show?tmdbId=${encodeURIComponent(show.tmdbId)}`).catch((error) => ({ error: error.message }));
    view.shows.set(String(show.tmdbId), loadedShow);
    for (const season of seasonsToOpen(group, loadedShow.episodes || [])) view.open.add(`${key}@${season}`);
  }
  renderCompanionReviewPage();
}

/** Plekt's ordinary "Mark watched" window, for an episode of the show that is not waiting here. */
function markEpisode(id) {
  const [tmdbId, season, number] = id.split(":");
  const show = items.map((item) => item.match || item.suggestions?.show).find((entry) => String(entry?.tmdbId) === tmdbId);
  const listedEpisodes = view.shows.get(tmdbId)?.episodes || [];
  const scope = listedEpisodes.filter((episode) => episode.season === Number(season)).map((episode) => {
    const at = watchedOn(view, tmdbId, episode.season, episode.episode);
    return {
      key: `companion:${tmdbId}:${episode.season}:${episode.episode}`, seasonNumber: episode.season, episodeNumber: episode.episode, title: episode.title || "", airDate: episode.airDate,
      showTitle: show.title, showTmdbId: tmdbId, posterUrl: tmdbImage(show.posterPath, "w500") || null, watched: at ? { watched_at: new Date(at).toISOString() } : null,
    };
  });
  const episode = scope.find((entry) => entry.episodeNumber === Number(number));
  const reference = watchedReferenceFor(scope, episode);
  marked = Date.now();
  openWatchDatePrompt({
    scope: "episode", showTitle: show.title, showTmdbId: tmdbId, episodes: [episode], resyncEpisodes: [], episodeScope: scope,
    label: `Mark ${episodeCode(episode.seasonNumber, episode.episodeNumber)} watched`, countLabel: "1 episode",
    referenceWatchedAt: reference?.watchedAt || "", referenceEpisodeLabel: reference?.label || "", referenceRuntime: null, referenceDirection: reference?.direction || "",
  });
}

/** The question a button belongs to: its id is the card's key and the question's key. */
function issueFor(id) {
  const [key, issue] = [id.slice(0, id.lastIndexOf("#")), id.slice(id.lastIndexOf("#") + 1)];
  return cardIssues(groupFor(key)?.items || []).find((entry) => entry.key === issue);
}

function answerIssue(action, id, optionIndex) {
  const issue = issueFor(id);
  if (!issue) return;
  const ids = issue.items.map((item) => item.id);
  if (action === "approve") approve(issue.items);
  else if (action === "leave-out") dismiss(ids);
  else if (action === "use-suggested") act(() => companionRequest("/api/companion-review/match", { ids: issue.items.filter((item) => item.suggestions?.guess).map((item) => item.id), suggested: true }));
  else if (action === "pick") {
    pickOption(issue.items, issue.options[optionIndex || 0]);
  } else if (action === "choose-date") chooseDate(issue.items);
  else if (action === "season") chooseMatch(issue.items, { open: openCompanionSeasonDialog });
  else if (action === "other-show") chooseMatch(issue.items, { search: true });
  else if (action === "match") chooseMatch(issue.items);
}

const groupFor = (key) => groupReviewItems(visible()).find((group) => group.key === key);

function onClick(event) {
  const serviceButton = event.target.closest("[data-review-service]");
  if (serviceButton) {
    const next = serviceButton.dataset.reviewService;
    if (next !== service) {
      openService();
      service = next;
      message("");
      renderCompanionReviewPage();
    }
    return;
  }
  const filterButton = event.target.closest("[data-review-filter]");
  if (filterButton) {
    filter = filterButton.dataset.reviewFilter;
    shown = PAGE_SIZE;
    renderCompanionReviewPage();
    return;
  }
  const { reviewAction: action, reviewId: id, reviewOption } = event.target.closest("[data-review-action]")?.dataset || {};
  if (id?.includes("#") && action !== "toggle") { answerIssue(action, id, Number(reviewOption)); return; }
  if (action === "toggle") {
    if (!view.open.delete(id)) view.open.add(id);
    renderCompanionReviewPage();
  } else if (action === "show-episodes") toggleEpisodes(id);
  else if (action === "mark-episode") markEpisode(id);
  else if (action === "match") chooseMatch(items.filter((item) => item.id === Number(id)));
}

function onChange(event) {
  const { target } = event;
  const select = (ids) => { for (const id of ids) { if (target.checked) view.selected.add(id); else view.selected.delete(id); } };
  if (target.id === "companionReviewAll") select(visible().map((item) => item.id));
  else if (target.dataset.reviewGroup) select((groupFor(target.dataset.reviewGroup)?.items || []).map((item) => item.id));
  else if (target.dataset.reviewSelect) select([Number(target.dataset.reviewSelect)]);
  else return;
  renderCompanionReviewPage();
}

export function startCompanionReviewPage() {
  message("");
  renderCompanionReviewPage();
  loadCompanionReview();
  timer ??= window.setInterval(refresh, PROGRESS_MS);
}

export function stopCompanionReviewPage() {
  window.clearInterval(timer);
  timer = null;
}

export function initCompanionReview() {
  const page = byId("companion-review-view");
  page.addEventListener("click", onClick);
  page.addEventListener("change", onChange);
  byId("companionReviewApprove").addEventListener("click", approveSelected);
  byId("companionReviewDismiss").addEventListener("click", () => dismiss(selectionSummary(visible(), view.selected).chosen.map((item) => item.id)));
  byId("companionReviewMore").addEventListener("click", () => { shown += PAGE_SIZE; renderCompanionReviewPage(); });
}
