// Settings > Users "Move a managed profile" (install administrator only): moves a Plex managed user's watch history to
// their own Plex account through /api/managed-profile-moves/. The server keeps every stage, so the panel can be closed and
// opened again part way. The HTML of each stage is in managed-move-view.js.

import { questionsOf, renderStage, stageOf, unanswered } from "./managed-move-view.js?v=2.8.0.0.13";
import { isInstallAdminView } from "./user-setup-panel.js?v=2.8.0.0.13";
import { storageGet, storageSet } from "./utils.js?v=2.8.0.0.13";

const POLL_MS = 2500;
const CLOSED_KEY = "plekt:managed-move-closed";
// The sign-in is still held after these, so it is checked again instead of started again.
const RETRY_CHECK = ["INVITE_NOT_ACCEPTED", "CANNOT_CHECK_ACCOUNT", "PLEX_UNREACHABLE", "SERVER_MISSING"];

let _authHeaders = () => ({ "Content-Type": "application/json" });
let _onMoved = async () => {};
let _view = null;
let _timer = 0;
let _html = "";
// Raised whenever the panel moves on, so an answer to an older request is dropped.
let _turn = 0;

const rootEl = () => document.querySelector("#managedMovePanel");
const bodyEl = () => rootEl()?.querySelector("[data-move-body]");
const detailsEl = () => rootEl()?.querySelector("[data-move-details]");

async function api(path, body) {
  const response = await fetch(`/api/managed-profile-moves/${path}`, { credentials: "same-origin", cache: "no-store", headers: _authHeaders(), ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) })
    .catch(() => { throw new Error("Plekt did not answer. Check your connection and try again."); });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(answer.error || "Plekt could not do that. Try again."), { code: answer.code || "", status: response.status });
  return answer;
}

const ids = () => ({ user: _view.user, moveId: _view.move.id });
const statusOf = async (user, moveId) => (await api(`status?user=${encodeURIComponent(user)}`)).moves.find((move) => !moveId || move.id === moveId) || null;

// ---- Showing -----------------------------------------------------------------------------------------------------------

function showPill(move) {
  const pill = rootEl()?.querySelector("[data-move-pill]");
  if (!pill) return;
  const stage = move?.run?.paused ? stageOf(move) : "";
  pill.classList.toggle("hidden", !stage);
  pill.classList.toggle("status-warning", stage === "stopped");
  pill.classList.toggle("status-success", stage === "moving");
  pill.textContent = stage === "stopped" ? "Stopped" : "Moving";
}

function show(changes = {}, { focus = false } = {}) {
  _view = { ..._view, ...changes };
  const body = bodyEl();
  if (!body) return;
  const html = renderStage(_view);
  if (html !== _html) {
    const active = body.contains(document.activeElement) ? document.activeElement : null;
    const same = active && [...active.attributes].filter((entry) => entry.name.startsWith("data-move-")).map((entry) => `[${entry.name}="${CSS.escape(entry.value)}"]`).join("");
    const scroll = body.querySelector(".managed-move-questions")?.scrollTop || 0;
    _html = html;
    body.innerHTML = html;
    if (same && !focus) body.querySelector(same)?.focus();
    const questions = body.querySelector(".managed-move-questions");
    if (questions) questions.scrollTop = scroll;
  }
  const lead = body.querySelector("[data-move-lead]");
  if (focus) lead?.focus();
  const announcement = rootEl().querySelector("[data-move-announcement]");
  const said = lead?.textContent || "";
  if (announcement.textContent !== said) announcement.textContent = said;
  showPill(_view.move);
}

function later(work) {
  clearTimeout(_timer);
  const turn = _turn;
  _timer = setTimeout(async () => {
    if (turn !== _turn) return;
    // Nothing is asked while nobody can see the panel.
    if (!detailsEl()?.open || document.hidden || !rootEl().offsetParent) return later(work);
    await work();
  }, POLL_MS);
}

function go(changes, options) {
  _turn += 1;
  clearTimeout(_timer);
  show({ busy: false, error: "", ...changes }, options);
  return _turn;
}

// Runs one request; its result is used only if the panel has not moved on meanwhile.
async function attempt(turn, work, onError = (error) => show({ busy: false, error: error.message })) {
  try {
    const result = await work();
    return turn === _turn ? result : undefined;
  } catch (error) {
    if (turn === _turn) onError(error);
    return undefined;
  }
}

// ---- Stages ------------------------------------------------------------------------------------------------------------

const closedMoves = () => { try { return JSON.parse(storageGet(CLOSED_KEY) || "{}") || {}; } catch { return {}; } };
const markOf = (move) => `${move.run?.status || ""}:${move.run?.finishedAt || ""}`;
const isClosed = (move) => !move.run?.paused && closedMoves()[move.id] === markOf(move);
const setClosed = (move, closed) => { const all = closedMoves(); if (closed) all[move.id] = markOf(move); else delete all[move.id]; storageSet(CLOSED_KEY, JSON.stringify(all)); };

async function unfinishedMove() {
  const { moves } = await api("status");
  return moves.find((move) => move.run?.paused) || moves.find((move) => !isClosed(move)) || null;
}

async function open({ resume = true } = {}) {
  const turn = go({ stage: "pick", loading: true, move: null, user: "", picked: {}, signIn: {}, questions: [], answers: {}, summary: null, results: null, others: false });
  const found = await attempt(turn, async () => (resume ? unfinishedMove() : null), (error) => show({ loading: false, error: error.message, servers: [] }));
  if (turn !== _turn || found === undefined) return;
  if (found && stageOf(found) !== "pick") return enter(found, found.user);
  await loadPick(found);
}

async function loadPick(move = null) {
  const turn = go({ stage: "pick", loading: true, move, user: move?.user || "" });
  const loaded = await attempt(turn, async () => {
    const [{ servers }, usersResponse] = await Promise.all([api("profiles"), fetch("/api/users", { credentials: "same-origin", cache: "no-store", headers: _authHeaders() })]);
    const users = ((await usersResponse.json().catch(() => ({}))).users || []).filter((user) => !user.disabled).map((user) => user.name);
    return { servers, users };
  }, (error) => show({ loading: false, servers: [], error: error.message }));
  if (!loaded) return;
  const connectionId = (loaded.servers.find((entry) => entry.serverId === move?.serverId) || (loaded.servers.length === 1 ? loaded.servers[0] : null))?.connectionId || "";
  _view = { ..._view, ...loaded, picked: { connectionId, accountId: move ? String(move.accountId) : "", user: move?.user || "" } };
  if (connectionId) await loadProfiles();
  else show({ loading: false, profiles: null });
  if (move?.status === "reading") waitForRead(move.user, move.id);
}

async function loadProfiles() {
  const turn = go({ loading: true });
  const answer = await attempt(turn, () => api(`profiles?connectionId=${encodeURIComponent(_view.picked.connectionId)}`), (error) => show({ loading: false, profiles: [], error: error.message }));
  if (answer) show({ loading: false, profiles: answer.profiles });
}

async function read() {
  const { connectionId, accountId, user } = _view.picked;
  if (!connectionId || !accountId || !user) return go({ move: null });
  const turn = go({ move: null, user, busy: true });
  const started = await attempt(turn, () => api("read", { user, connectionId, accountId: Number(accountId) }));
  if (started) waitForRead(user, started.moveId);
}

async function waitForRead(user, moveId) {
  const turn = go({ user, busy: true, move: null });
  const move = await attempt(turn, () => statusOf(user, moveId));
  if (turn !== _turn || move === undefined) return;
  if (move?.status === "reading") return later(() => waitForRead(user, moveId));
  if (!move || move.status !== "ready") return show({ busy: false, error: move?.error || "The read stopped before it was complete." });
  show({ busy: false, move }, { focus: true });
}

// Where a move goes on from. A person confirmed again after an earlier run starts from the summary, not from its old result.
function enter(move, user, { again = false } = {}) {
  const stage = again && ["result", "summary"].includes(stageOf(move)) ? (["confirmed", "connected"].includes(move.account?.status) ? "summary" : "sign-in") : stageOf(move);
  setClosed(move, false);
  _view = { ..._view, move, user };
  if (stage === "summary") return checkSummary();
  if (stage === "sign-in" || stage === "pick") return showSignIn();
  if (stage === "moving") return watchRun();
  if (stage === "result") return showResult();
  return go({ stage: "stopped" }, { focus: true });
}

function showSignIn() {
  const waiting = Boolean(_view.move.account);
  go({ stage: "sign-in", signIn: { waiting, libraryIds: [] } }, { focus: true });
  if (waiting) checkSignIn();
  else startSignIn();
}

async function startSignIn() {
  const turn = go({ stage: "sign-in", signIn: { libraryIds: [] }, busy: true });
  const started = await attempt(turn, () => api("sign-in", ids()));
  if (!started) return;
  show({ busy: false, signIn: { waiting: true, authUrl: started.authUrl, libraryIds: [] } });
  later(checkSignIn);
}

async function checkSignIn() {
  const turn = _turn;
  const found = await attempt(turn, () => api("sign-in/check", ids()), (error) => {
    const retry = RETRY_CHECK.includes(error.code) || !error.code;
    show({ busy: false, error: error.message, signIn: { libraryIds: [], retry } });
  });
  if (!found) return;
  if (found.status === "waiting") return later(checkSignIn);
  if (found.status !== "signed_in") return checkSummary();
  show({ busy: false, signIn: { found, libraryIds: found.libraries.map((entry) => entry.id) } }, { focus: true });
}

async function confirmAccount() {
  const { found, libraryIds } = _view.signIn;
  const turn = go({ busy: true });
  if (await attempt(turn, () => api("sign-in/confirm", { ...ids(), accountId: found.accountId, libraryIds }))) checkSummary();
}

async function checkSummary({ keep = false } = {}) {
  const turn = go({ stage: "summary", busy: true, summary: null, ...(keep ? {} : { questions: [], answers: {} }) }, { focus: !keep });
  const answers = _view.answers;
  const preview = await attempt(turn, () => api("preview", { ...ids(), answers }));
  if (!preview) return;
  // Questions stay on the page once answered, so an answer can be changed.
  const known = new Set(_view.questions.map((entry) => entry.keys[0]));
  const questions = [..._view.questions, ...questionsOf(preview).filter((entry) => !known.has(entry.keys[0]))];
  show({ questions });
  if (unanswered(questions, answers)) return show({ busy: false }, { focus: !keep });
  const summary = await attempt(turn, () => api("send-preview", { ...ids(), answers }));
  if (summary) show({ busy: false, summary }, { focus: !keep });
}

function answer(index, value) {
  const question = _view.questions[index];
  const answers = { ..._view.answers };
  for (const key of question.keys) {
    if (value) answers[key] = { recordId: question.recordId, answer: value };
    else delete answers[key];
  }
  _view.answers = answers;
  if (unanswered(_view.questions, answers)) go({ summary: null });
  else checkSummary({ keep: true });
}

async function startMove() {
  const { summary, answers, others, move } = _view;
  const turn = go({ busy: true });
  const servers = others ? summary.servers.filter((entry) => !entry.error && entry.titles > 0).map((entry) => entry.connectionId) : [];
  const started = await attempt(turn, () => (move.run?.paused ? api("continue", { ...ids(), revision: summary.revision, answers }) : api("start", { ...ids(), revision: summary.revision, answers, servers })), (error) => {
    if (error.code === "PREVIEW_CHANGED") checkSummary();
    else show({ busy: false, error: error.message });
  });
  if (started) watchRun({ started: true });
}

// The old progress is dropped on a new start, so an earlier run's result is not taken for this one.
async function watchRun({ started = false } = {}) {
  const turn = go({ stage: "moving", ...(started ? { move: { ..._view.move, run: { status: "importing", running: true, paused: true } } } : {}) }, { focus: started });
  // A server that cannot be reached for a moment is asked again; the move does not depend on this page.
  const move = await attempt(turn, () => statusOf(_view.user, _view.move.id), (error) => { show({ error: error.message }); later(watchRun); });
  if (turn !== _turn || move === undefined) return;
  if (!move) return open();
  const stage = stageOf(move);
  if (stage === "moving") {
    show({ move, error: "" });
    // Plekt was restarted between the last send and the end.
    if (move.run.status === "sent" && !move.run.running) await api("finish", ids()).catch(() => null);
    return later(watchRun);
  }
  _view.move = move;
  if (stage === "result") { await showResult(); return _onMoved(); }
  // Refused before the pause began, for example because another job was running.
  if (stage !== "stopped") { await checkSummary(); return show({ error: move.run?.error || "" }); }
  go({ stage: "stopped", move }, { focus: true });
}

async function continueMove() {
  // Nothing was imported yet, so the summary is shown again: new plays may have changed it.
  if (!_view.move.run.backupName) return checkSummary();
  const turn = go({ busy: true });
  if (await attempt(turn, () => api("continue", ids()))) watchRun({ started: true });
}

async function cancelMove() {
  const turn = go({ busy: "cancelling" });
  const answer = await attempt(turn, () => api("cancel", ids()));
  if (!answer) return;
  _view.move = { ..._view.move, run: answer.run };
  await showResult();
  await _onMoved();
}

async function showResult() {
  const turn = go({ stage: "result", results: null });
  const results = await attempt(turn, async () => {
    const query = `results?user=${encodeURIComponent(_view.user)}&moveId=${encodeURIComponent(_view.move.id)}`;
    const all = await api(query);
    for (let page = all.notMoved; page.length === 500;) {
      page = (await api(`${query}&offset=${all.notMoved.length}`)).notMoved;
      all.notMoved.push(...page);
    }
    return all;
  });
  if (results) show({ results }, { focus: true });
}

function closePanel() {
  if (_view.move) setClosed(_view.move, true);
  _turn += 1;
  clearTimeout(_timer);
  _view = null;
  _html = "";
  bodyEl().replaceChildren();
  showPill(null);
  detailsEl().open = false;
  detailsEl().querySelector("summary").focus();
}

async function cancelSetup() {
  // Only a sign-in that is still held back is dropped; a connected account stays.
  if (_view.move?.account && _view.move.account.status !== "connected" || _view.stage === "sign-in") api("sign-in/forget", ids()).catch(() => null);
  closePanel();
}

async function copyLink() {
  const input = bodyEl().querySelector("[data-move-url]");
  try {
    await navigator.clipboard.writeText(input.value);
    show({ signIn: { ..._view.signIn, copied: "Sign-in link copied. Waiting for the sign-in..." } });
  } catch {
    input.select();
    show({ signIn: { ..._view.signIn, copied: "Select the link and copy it. Waiting for the sign-in..." } });
  }
}

const ACTIONS = {
  reload: () => open(), read, cancel: cancelSetup, close: closePanel,
  "confirm-person": () => enter(_view.move, _view.user, { again: true }),
  "sign-in": startSignIn, "other-account": startSignIn, copy: copyLink,
  open: () => window.open(_view.signIn.authUrl, "_blank", "noopener"),
  check: () => { go({ busy: true, signIn: { ..._view.signIn, waiting: true } }); checkSignIn(); },
  "confirm-account": confirmAccount, summary: () => checkSummary({ keep: true }), move: startMove, continue: continueMove, "cancel-move": cancelMove, results: showResult,
};

// ---- Panel -------------------------------------------------------------------------------------------------------------

function renderShell(root) {
  root.innerHTML = `
    <div class="settings-row-main">
      <article class="glass-panel p-section settings-card tool-section-card" data-managed-move-panel>
        <div class="section-heading sync-heading sync-static-heading">
          <div class="sync-heading-title"><p style="margin: 0;">Move a managed profile</p></div>
          <span>Give a Plex managed user their own Plex account</span>
        </div>
        <div>
          <details class="sync-tool-details" data-move-details>
            <summary class="accordion-header">
              <div class="sync-tool-summary-title">
                <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <b>Move a Plex managed user</b>
              </div>
              <span>To their own Plex account, with their watch history</span>
              <span class="status-pill hidden" data-move-pill></span>
            </summary>
            <div class="tool-item-row setup-body managed-move-body" data-move-body></div>
          </details>
          <p class="sr-only" role="status" data-move-announcement></p>
        </div>
      </article>
    </div>
    <div class="settings-row-help">
      <article class="glass-panel p-section settings-card">
        <div class="section-heading"><p>Move a managed profile - Help</p></div>
        <div class="settings-help-content"><div><ul>
          <li><b>What it does</b><span>Copies the plays Plex logged for a managed user into a Plekt user's history with their real dates, then marks those titles watched on the person's new Plex account. The old profile is never changed.</span></li>
          <li><b>Before you start</b><span>Create the new Plex account, share your libraries with it and accept the invite. The Plekt user must exist: use Add user below if needed. Stop using the old profile, but keep it until you have checked the result.</span></li>
          <li><b>Dates</b><span>Plex will show the titles as watched today, because it cannot accept older dates. Plekt keeps the real ones.</span></li>
          <li><b>While it runs</b><span>Syncing is paused for that person only and starts again by itself. A long history takes a while, and you can close the page.</span></li>
          <li><b>Not moved</b><span>Ratings, playlists and titles marked watched without a logged play. Nothing goes to Trakt or Simkl.</span></li>
        </ul></div></div>
      </article>
    </div>`;
}

function bindEvents(root) {
  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-move-action], [data-move-question]") : null;
    if (!target || !_view) return;
    if (target.hasAttribute("data-move-question")) return answer(Number(target.getAttribute("data-move-question")), target.getAttribute("data-move-answer"));
    ACTIONS[target.getAttribute("data-move-action")]?.();
  });
  root.addEventListener("change", (event) => {
    if (!(event.target instanceof Element) || !_view) return;
    const field = event.target.getAttribute("data-move-field");
    if (field) {
      _view.picked = { ..._view.picked, [field]: event.target.value };
      if (field !== "connectionId") return read();
      _view.picked.accountId = "";
      _view.move = null;
      if (event.target.value) loadProfiles();
      else go({ profiles: null });
    } else if (event.target.hasAttribute("data-move-library")) {
      const id = event.target.getAttribute("data-move-library");
      const libraryIds = _view.signIn.libraryIds.filter((entry) => entry !== id);
      show({ signIn: { ..._view.signIn, libraryIds: event.target.checked ? [...libraryIds, id] : libraryIds } });
    } else if (event.target.hasAttribute("data-move-others")) show({ others: event.target.checked });
  });
}

// Called each time the Users list renders; an open move is kept as it is.
export function renderManagedMovePanel() {
  const root = rootEl();
  if (!root) return;
  const allowed = isInstallAdminView();
  root.classList.toggle("hidden", !allowed);
  if (!allowed || root.querySelector("[data-managed-move-panel]")) return;
  renderShell(root);
  // Added to the new shell's own element, because toggle does not bubble.
  detailsEl().addEventListener("toggle", () => { if (detailsEl().open && !_view) open(); });
  if (!root.dataset.bound) { root.dataset.bound = "true"; bindEvents(root); }
  // Only the pill: an unfinished move leaves someone's syncing paused, so it shows without opening the row.
  api("status").then(({ moves }) => { if (!_view) showPill(moves.find((move) => move.run?.paused)); }).catch((error) => { if (error.status === 403) root.classList.add("hidden"); });
}

export function initManagedMovePanel({ authHeaders, onMoved } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  if (typeof onMoved === "function") _onMoved = onMoved;
}
