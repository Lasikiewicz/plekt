// Fields and validation for the create and edit dialog. Loaded on first use.
import { state } from "./state.js?v=2.8.0.0.13";
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.13";
import { listConfiguredConnections, formatServerLabel } from "./server-disambiguation.js?v=2.8.0.0.13";
import { APP_LABELS, SOURCE_LABELS, TYPE_LABELS, ORDER_LABELS, LANGUAGES, LANGUAGE_NAMES, watchedLabels, languageName } from "./playlist-rules.js?v=2.8.0.0.13";

const NEW_RULE_LANGUAGES = ["en"];
const ADDED_DAYS = [7, 30, 90, 365];
const DECADES = [2020, 2010, 2000, 1990, 1980, 1970, 1960, 1950];
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 20;

function optionsHtml(entries, selected) {
  return entries.map(([value, label]) => `<option value="${escapeAttribute(value)}"${String(value) === String(selected) ? " selected" : ""}>${escapeHtml(label)}</option>`).join("");
}

function yearsChoice(rule) {
  const { yearFrom: from, yearTo: to } = rule;
  if (!from && !to) return "any";
  if (from && to && to - from === 9 && DECADES.includes(from)) return String(from);
  return "custom";
}

// A radio or checkbox drawn as a Settings choice card (title and description).
export function choiceCardHtml({ type = "radio", name, value, title, description = "", checked = false, disabled = false, required = false }) {
  return `
    <label class="settings-choice-option">
      <input type="${type}" name="${escapeAttribute(name)}" value="${escapeAttribute(value)}"${required ? " required" : ""}${checked ? " checked" : ""}${disabled ? " disabled" : ""} />
      <span class="settings-choice-option-body">
        <span class="settings-choice-option-title">${escapeHtml(title)}</span>
        ${description ? `<span class="settings-choice-option-description">${escapeHtml(description)}</span>` : ""}
      </span>
    </label>`;
}

const SOURCE_DESCRIPTIONS = {
  library: "Titles your apps hold. Recently added works here.",
  catalogue: "Any title TMDB lists; titles no app has are marked Missing.",
};

function ruleConnectionFieldHtml(current = {}) {
  const connections = listConfiguredConnections(state.savedConfig);
  const savedConnId = String(current.connectionId || "").trim();
  if (connections.length < 2 && !savedConnId) return "";
  const entries = [["", "All connected libraries"], ...connections.map((conn) => [
    conn.connectionId,
    formatServerLabel(state.savedConfig, conn, { peerTargets: connections }),
  ])];
  if (savedConnId && !entries.some(([id]) => id === savedConnId)) {
    entries.push([savedConnId, formatServerLabel(state.savedConfig, { connectionId: savedConnId, serverName: current.serverName || "" }) || savedConnId]);
  }
  return `<label class="field-label" data-playlist-rule-connection-field>Library server<select class="field" name="ruleConnectionId"${current.source === "catalogue" ? " disabled" : ""}>${optionsHtml(entries, savedConnId)}</select></label>`;
}

// The rule fields. `kind` is movie or tv; `rule` prefills an edit.
export function ruleEditorHtml(rule = null, { hidden = false, kind = "" } = {}) {
  // A new automatic playlist starts as Top rated, ranked, up to 20 (decisions 71, 72).
  const current = { source: "library", type: "top", genres: [], genreMatch: "any", yearFrom: null, yearTo: null, watched: "any", addedWithinDays: null, limit: DEFAULT_LIMIT, order: "ranked", ...(rule || {}) };
  // A new automatic playlist starts with English (decision 61); a rule saved
  // before the Language choice, or with none ticked, takes any language.
  current.languages = rule ? (Array.isArray(rule.languages) ? rule.languages : []) : NEW_RULE_LANGUAGES;
  const years = yearsChoice(current);
  const added = [["", "Any time"], ...ADDED_DAYS.map((days) => [days, `In the last ${days} days`])];
  if (current.addedWithinDays && !ADDED_DAYS.includes(current.addedWithinDays)) added.push([current.addedWithinDays, `In the last ${current.addedWithinDays} days`]);
  return `
    <fieldset class="playlist-rule-editor${hidden ? " hidden" : ""}" data-playlist-rule-editor>
      <legend class="field-label">Where titles come from</legend>
      <div class="settings-choice-grid" role="radiogroup" aria-label="Where titles come from">
        ${Object.entries(SOURCE_LABELS).map(([value, label]) => choiceCardHtml({ name: "ruleSource", value, title: label, description: SOURCE_DESCRIPTIONS[value], checked: current.source === value })).join("")}
      </div>
      ${ruleConnectionFieldHtml(current)}
      <div class="playlist-rule-genres-head">
        <span class="field-label">Genres</span>
        <select class="field" name="ruleGenreMatch" aria-label="Genre match">${optionsHtml([["any", "Any of them"], ["all", "All of them"]], current.genreMatch)}</select>
      </div>
      <div class="playlist-rule-genres" data-playlist-rule-genres data-selected="${escapeAttribute(JSON.stringify(current.genres))}" data-kind="${escapeAttribute(kind)}">
        <p class="playlist-availability-notice">${kind ? "Loading genres..." : "Choose Movies or TV to see its genres."}</p>
      </div>
      <div class="playlist-rule-genres-head">
        <span class="field-label" id="playlist-rule-languages-label">Original language</span>
      </div>
      <div class="playlist-rule-genres" data-playlist-rule-languages>
        ${languageListHtml(current.languages)}
        <p class="playlist-availability-notice">None ticked means any language.</p>
      </div>
      <div class="playlist-rule-grid">
        <label class="field-label">Type<select class="field" name="ruleType">${optionsHtml(Object.entries(TYPE_LABELS), current.type)}</select></label>
        <label class="field-label">Years<select class="field" name="ruleYears">${optionsHtml([["any", "Any year"], ...DECADES.map((decade) => [decade, `${decade}s`]), ["custom", "Choose years"]], years)}</select></label>
        <div class="playlist-rule-years${years === "custom" ? "" : " hidden"}" data-playlist-rule-years>
          <label class="field-label">From<input class="field" type="number" name="ruleYearFrom" min="1870" max="2200" inputmode="numeric" value="${escapeAttribute(current.yearFrom ?? "")}" /></label>
          <label class="field-label">To<input class="field" type="number" name="ruleYearTo" min="1870" max="2200" inputmode="numeric" value="${escapeAttribute(current.yearTo ?? "")}" /></label>
        </div>
        <label class="field-label${kind === "tv" ? " hidden" : ""}" data-playlist-rule-watched-field>Watched<select class="field" name="ruleWatched" data-playlist-rule-watched>${optionsHtml(Object.entries(watchedLabels(kind)), current.watched)}</select></label>
        <label class="field-label">Added to your library<select class="field" name="ruleAdded"${current.source === "catalogue" ? " disabled" : ""}>${optionsHtml(added, current.addedWithinDays ?? "")}</select></label>
        <label class="field-label">Order<select class="field" name="ruleOrder">${optionsHtml(Object.entries(ORDER_LABELS), current.order)}</select></label>
        <label class="field-label"><span data-playlist-rule-limit-label>${kind === "tv" ? "Most shows" : "Most titles"}</span><input class="field" type="number" name="ruleLimit" min="1" max="${MAX_LIMIT}" inputmode="numeric" placeholder="${current.source === "catalogue" ? DEFAULT_LIMIT : "No maximum"}" value="${escapeAttribute(current.limit ?? "")}" /></label>
      </div>
    </fieldset>
  `;
}

function selectedGenres(container) {
  const checked = [...container.querySelectorAll("input[name=ruleGenre]:checked")].map((box) => box.value);
  if (container.dataset.loaded === "1") return checked;
  try {
    return JSON.parse(container.dataset.selected || "[]");
  } catch {
    return [];
  }
}

function genreListHtml(genres, selected, catalogue) {
  const known = new Set(genres.map((genre) => genre.name));
  // A genre the rule holds but no app lists any more stays choosable.
  const all = [...genres, ...selected.filter((name) => !known.has(name)).map((name) => ({ name, tmdb_id: null }))];
  if (!all.length) return `<p class="playlist-availability-notice">No genres found.</p>`;
  return `<div class="playlist-rule-genre-list">${all.map((genre) => {
    const tmdbOnly = catalogue && !genre.tmdb_id;
    const checked = selected.includes(genre.name) && !tmdbOnly;
    return `<label class="playlist-rule-genre"><input type="checkbox" name="ruleGenre" value="${escapeAttribute(genre.name)}" data-tmdb="${genre.tmdb_id ? "1" : "0"}"${checked ? " checked" : ""}${tmdbOnly ? " disabled" : ""} /> <span>${escapeHtml(genre.name)}</span></label>`;
  }).join("")}</div>`;
}

function languageListHtml(selected) {
  // A saved language this list does not name stays choosable.
  const all = [...LANGUAGES, ...selected.filter((code) => !LANGUAGE_NAMES.has(code)).map((code) => [code, languageName(code)])];
  return `<div class="playlist-rule-genre-list" role="group" aria-labelledby="playlist-rule-languages-label">${all.map(([code, name]) => (
    `<label class="playlist-rule-genre"><input type="checkbox" name="ruleLanguage" value="${escapeAttribute(code)}"${selected.includes(code) ? " checked" : ""} /> <span>${escapeHtml(name)}</span></label>`
  )).join("")}</div>`;
}

const genreCache = new Map();

async function loadGenres(kind, helpers, connectionId = "") {
  const cacheKey = `${kind}:${connectionId || ""}`;
  if (!genreCache.has(cacheKey)) {
    const req = { action: "list-rule-genres", kind, ...(connectionId ? { connectionId } : {}) };
    genreCache.set(cacheKey, helpers.personalRequest(req).catch((error) => {
      genreCache.delete(cacheKey);
      throw error;
    }));
  }
  return genreCache.get(cacheKey);
}

// Wires the editor inside `form`: the source switch, the years choice, and
// the genre list for the chosen kind (reloaded when the kind changes).
export function bindRuleEditor(form, { helpers, kindOf }) {
  const editor = form?.querySelector("[data-playlist-rule-editor]");
  if (!editor) return;
  const container = editor.querySelector("[data-playlist-rule-genres]");
  const source = () => editor.querySelector("input[name=ruleSource]:checked")?.value || "library";
  const selectedConnectionId = () => (source() === "catalogue" ? "" : (editor.querySelector("select[name=ruleConnectionId]")?.value || ""));
  const renderGenres = async () => {
    const kind = kindOf();
    if (!["movie", "tv"].includes(kind)) {
      container.innerHTML = `<p class="playlist-availability-notice">Choose Movies or TV to see its genres.</p>`;
      return;
    }
    const connectionId = selectedConnectionId();
    const selected = selectedGenres(container);
    container.dataset.kind = kind;
    container.dataset.connectionId = connectionId;
    container.dataset.loaded = "0";
    container.dataset.selected = JSON.stringify(selected);
    container.innerHTML = `<p class="playlist-availability-notice">Loading genres...</p>`;
    try {
      const body = await loadGenres(kind, helpers, connectionId);
      if (container.dataset.kind !== kind || (container.dataset.connectionId || "") !== connectionId) return;
      const unread = Array.isArray(body?.connections) && body.connections.length
        ? body.connections.filter((c) => c.status && c.status !== "ok" && c.status !== "not_configured").map((c) => formatServerLabel(state.savedConfig, c, { peerTargets: body.connections }) || APP_LABELS[c.provider] || c.provider)
        : Object.entries(body?.apps || {}).filter(([, app]) => app.status !== "ok" && app.status !== "not_configured").map(([provider]) => APP_LABELS[provider] || provider);
      container.innerHTML = genreListHtml(body?.genres || [], selected, source() === "catalogue")
        + (unread.length ? `<p class="playlist-availability-notice">Genres from ${escapeHtml(unread.join(", "))} could not be read just now.</p>` : "");
      container.dataset.loaded = "1";
    } catch (error) {
      container.innerHTML = `<p class="playlist-rule-error" role="alert">Could not load genres: ${escapeHtml(error?.message || "unknown error")}</p>`;
    }
  };
  const applySource = () => {
    const catalogue = source() === "catalogue";
    const added = editor.querySelector("select[name=ruleAdded]");
    if (added) {
      added.disabled = catalogue;
      if (catalogue) added.value = "";
    }
    const connSelect = editor.querySelector("select[name=ruleConnectionId]");
    if (connSelect) {
      connSelect.disabled = catalogue;
      if (catalogue) connSelect.value = "";
    }
    const limit = editor.querySelector("input[name=ruleLimit]");
    if (limit) limit.placeholder = catalogue ? String(DEFAULT_LIMIT) : "No maximum";
    // The catalogue source takes TMDB genres only.
    container.querySelectorAll("input[name=ruleGenre]").forEach((box) => {
      const tmdbOnly = catalogue && box.dataset.tmdb !== "1";
      box.disabled = tmdbOnly;
      if (tmdbOnly) box.checked = false;
    });
  };
  const applyKind = () => {
    const kind = kindOf();
    const watched = editor.querySelector("[data-playlist-rule-watched]");
    const labels = watchedLabels(kind);
    watched?.querySelectorAll("option").forEach((option) => { option.textContent = labels[option.value] || option.textContent; });
    // TV holds each show's next episode, so Watched does not apply (decision 54).
    editor.querySelector("[data-playlist-rule-watched-field]")?.classList.toggle("hidden", kind === "tv");
    const limitLabel = editor.querySelector("[data-playlist-rule-limit-label]");
    if (limitLabel) limitLabel.textContent = kind === "tv" ? "Most shows" : "Most titles";
    if (container.dataset.kind !== kind || (container.dataset.connectionId || "") !== selectedConnectionId() || container.dataset.loaded !== "1") renderGenres();
  };
  editor.addEventListener("change", (event) => {
    const name = event.target?.name;
    if (name === "ruleSource") { applySource(); if (container.dataset.loaded === "1" && (container.dataset.connectionId || "") !== selectedConnectionId()) renderGenres(); }
    if (name === "ruleConnectionId") renderGenres();
    if (name === "ruleYears") editor.querySelector("[data-playlist-rule-years]")?.classList.toggle("hidden", event.target.value !== "custom");
  });
  form.addEventListener("change", (event) => {
    if (event.target?.name === "kind" || event.target?.name === "mode") applyKind();
  });
  if (!editor.classList.contains("hidden")) applyKind();
  return { refresh: applyKind };
}

function wholeNumber(value) {
  const text = String(value ?? "").trim();
  return text ? Number(text) : null;
}

// The rule as list-create and list-update take it; the server validates it.
export function readRuleFromForm(form) {
  const editor = form?.querySelector("[data-playlist-rule-editor]");
  if (!editor) return null;
  const value = (selector) => editor.querySelector(selector)?.value ?? "";
  const container = editor.querySelector("[data-playlist-rule-genres]");
  const source = editor.querySelector("input[name=ruleSource]:checked")?.value || "library";
  const years = value("select[name=ruleYears]");
  let yearFrom = null;
  let yearTo = null;
  if (years === "custom") {
    yearFrom = wholeNumber(value("input[name=ruleYearFrom]"));
    yearTo = wholeNumber(value("input[name=ruleYearTo]"));
  } else if (years !== "any") {
    yearFrom = Number(years);
    yearTo = yearFrom + 9;
  }
  const connectionId = source === "catalogue" ? "" : String(value("select[name=ruleConnectionId]") || "").trim();
  return {
    source,
    ...(connectionId ? { connectionId } : {}),
    type: value("select[name=ruleType]") || "top",
    genres: container ? selectedGenres(container) : [],
    genreMatch: value("select[name=ruleGenreMatch]") || "any",
    languages: [...editor.querySelectorAll("input[name=ruleLanguage]:checked")].map((box) => box.value),
    yearFrom,
    yearTo,
    watched: editor.querySelector("[data-playlist-rule-watched-field]")?.classList.contains("hidden") ? "any" : value("select[name=ruleWatched]") || "any",
    addedWithinDays: source === "catalogue" ? null : wholeNumber(value("select[name=ruleAdded]")),
    limit: wholeNumber(value("input[name=ruleLimit]")),
    order: value("select[name=ruleOrder]") || "ranked",
  };
}
