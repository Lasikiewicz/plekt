import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";
import { currentTenantCacheKey, elements, state } from "./state.js?v=2.8.0.0.13";

const SNAPSHOT_TTL_MS = 60_000;
const MAX_SNAPSHOTS = 8;
const snapshots = new Map();
let scope;
let nextCursor;
let legacyPagination;

export function invalidateHistoryPageSnapshots() {
  snapshots.clear();
}

function currentScope() {
  return state.token ? `${window.location.origin}|${currentTenantCacheKey()}|${state.token}` : "";
}

export function resetHistoryPage(key) {
  const activeScope = currentScope();
  if (scope !== activeScope) snapshots.clear();
  scope = activeScope;
  nextCursor = null;
  legacyPagination = false;
  state.historyViewRequestVersion += 1;
  state.historyViewRaw = [];
  state.historyViewOffset = 0;
  state.historyViewHasMore = true;
  state.historyViewLoading = false;
  state.historyViewQueryKey = key;
  state.historyViewScrollArmed = false;
}

export function syncHistoryPageScope() {
  if (scope !== currentScope()) resetHistoryPage(state.historyViewQueryKey);
}

function historyUrl({ limit, cursor, offset }) {
  const url = new URL("/api/history", window.location.origin);
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("stats", "0");
  url.searchParams.set("dedupe", "false");
  if (offset != null) url.searchParams.set("offset", String(offset));
  else url.searchParams.set("pagination", "cursor");
  if (cursor) url.searchParams.set("cursor", cursor);
  if (state.historyViewSearch) url.searchParams.set("search", state.historyViewSearch);
  if (state.historyViewFilter === "movies") url.searchParams.set("mediaType", "movie");
  if (state.historyViewFilter === "shows") url.searchParams.set("mediaType", "episode");
  return url;
}

async function readJson(url) {
  const response = await fetch(url, { headers: buildAuthHeaders(state.token), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `History load failed ${response.status}`);
  return body;
}

function renderAtScroll(render, scrollLeft = elements.historyPanel?.querySelector(".history-list")?.scrollLeft || 0) {
  render();
  if (scrollLeft) elements.historyPanel?.querySelector(".history-list")?.scrollTo({ left: scrollLeft, behavior: "auto" });
}

function remember(key, items, body, firstSize) {
  snapshots.delete(key);
  snapshots.set(key, {
    rows: items.slice(0, firstSize),
    hasMore: Boolean(body.hasMore || items.length > firstSize),
    historyVersion: state.historyVersion,
    savedAt: Date.now(),
  });
  if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
}

async function addArtwork(items, body, isCurrent, onUpdate) {
  const ids = items.filter((row) => row.media_type === "episode").map((row) => row.id);
  if (body.version == null || !ids.length) return;
  // Keep requests below URL-size limits even when an in-place refresh contains
  // several previously loaded pages. Keep one publication per refresh.
  const urls = [];
  for (let index = 0; index < ids.length; index += 80) {
    const url = new URL("/api/history", window.location.origin);
    url.searchParams.set("artworkIds", ids.slice(index, index + 80).join(","));
    urls.push(url);
  }
  const results = await Promise.all(urls.map(readJson));
  if (!isCurrent() || results.some((result) => result.version !== body.version)) return;
  const byId = new Map(results.flatMap((result) => result.historyArtwork || []).map((row) => [row.id, row]));
  const enrich = (row) => byId.has(row.id) ? { ...row, ...byId.get(row.id) } : row;
  state.historyViewRaw = state.historyViewRaw.map(enrich);
  onUpdate(enrich);
}

export async function loadHistoryPage({ render, firstSize, pageSize, refresh = false }) {
  syncHistoryPageScope();
  if (!scope || state.activeView !== "history" || (!refresh && (state.historyViewLoading || !state.historyViewHasMore))) return;
  // A live event or local edit invalidates the current traversal, including a
  // page that was awaiting its response when the write arrived.
  const requestVersion = refresh ? ++state.historyViewRequestVersion : state.historyViewRequestVersion;
  const requestScope = scope;
  const key = state.historyViewQueryKey;
  const isCurrent = () => requestVersion === state.historyViewRequestVersion && requestScope === currentScope()
    && state.activeView === "history" && state.historyViewQueryKey === key;
  const scrollLeft = elements.historyPanel?.querySelector(".history-list")?.scrollLeft || 0;
  let replace = refresh || state.historyViewOffset === 0;
  let limit = refresh ? Math.min(Math.max(state.historyViewOffset, firstSize), 500) : replace ? firstSize : pageSize;
  if (refresh) snapshots.delete(key);
  const snapshot = replace && snapshots.get(key);
  state.historyViewLoading = true;
  if (snapshot && snapshot.historyVersion === state.historyVersion && Date.now() - snapshot.savedAt < SNAPSHOT_TTL_MS) {
    state.historyViewRaw = snapshot.rows;
    state.historyViewHasMore = snapshot.hasMore;
    renderAtScroll(render, scrollLeft);
  }
  const sentinel = elements.historyPanel?.querySelector("[data-history-sentinel] span");
  if (sentinel) sentinel.textContent = "Loading...";

  let items, body;
  try {
    const cursor = replace ? null : nextCursor;
    const offset = legacyPagination ? (replace ? 0 : state.historyViewOffset) : null;
    body = await readJson(historyUrl({ limit, cursor, offset }));
    if (body.restart) {
      if (!isCurrent()) return;
      replace = true;
      limit = Math.min(Math.max(state.historyViewOffset, firstSize), 500);
      body = await readJson(historyUrl({ limit }));
      if (isCurrent() && body.restart) body = await readJson(historyUrl({ limit, offset: 0 }));
    }
    if (!isCurrent()) return;
    items = Array.isArray(body.history) ? body.history : [];
    const usedLegacy = !("nextCursor" in body);
    if (usedLegacy && !legacyPagination) replace = true;
    legacyPagination = usedLegacy;
    nextCursor = body.nextCursor || null;
    state.historyViewRaw = replace ? items : [...state.historyViewRaw, ...items];
    state.historyViewOffset = state.historyViewRaw.length;
    state.historyViewHasMore = typeof body.hasMore === "boolean" ? body.hasMore : items.length === limit;
    if (replace) remember(key, items, body, firstSize);
  } finally {
    if (isCurrent()) {
      state.historyViewLoading = false;
      if (items) renderAtScroll(render, scrollLeft);
    }
  }
  if (!items) return;
  addArtwork(items, body, isCurrent, (enrich) => {
    const cached = snapshots.get(key);
    if (cached) cached.rows = cached.rows.map(enrich);
    renderAtScroll(render);
  }).catch(() => {});
}
