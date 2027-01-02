// Remake-film identity scan (read-only half of identityRepair.js; no imports so db.js can load it) (plan/active/full-sync-convergence/step6-wizard-ui-verification.md).
//
// A movie stored under a title-only key (`movie:...:title:<slug>`) has no
// IMDb, TMDB or TVDB id. When an ID-keyed row for the same title exists, the
// two are probably one film. When the title belongs to more than one film
// (Moana 2016 and 2026) nothing may be assumed.
//
//   scanIdentityRepair()   read-only; classifies every title-only movie row.
//   runIdentityRepairScan() runs on upgrade (migration 78) and from Settings,
//                          and stores the result for the UI. It changes no
//                          watch or playstate row.
//   applyIdentityRepair()  user-triggered only. Backs up first, then merges
//                          "mergeable" rows into their ID-keyed sibling.
//                          "review" rows are never changed. It only touches
//                          Plekt's own database: no provider client is called.
//
// Classes (per title, never per row):
//   mergeable  exactly one ID-keyed identity exists for the title within the
//              same `movie:<a>:<b>` key prefix (never across prefixes).
//   review     no ID-keyed sibling, more than one distinct ID for the title,
//              or the title-only playstate row is newer and disagrees with its
//              sibling (the same rule repairPlaystateEpisodeIdAliases follows).

export const IDENTITY_REPAIR_STATE_ID = "identity_repair_scan";
const SAMPLE_LIMIT = 10;
const REVIEW_LIMIT = 100;

function titleKeyOf(key = "") {
  return /^movie:[^:]*:[^:]*:title:/.test(String(key || ""));
}

function idKeyOf(key = "") {
  return /^movie:[^:]*:[^:]*:(?:imdb|tmdb|tvdb):/.test(String(key || ""));
}

// The `movie:<a>:<b>` prefix of a media key. A title-only row may only pair with
// an ID row from the same prefix family, so a different namespace never merges.
function familyOf(key = "") {
  return String(key || "").split(":").slice(0, 3).join(":");
}

function siblingGroupKey(key, titleLower) {
  return `${familyOf(key)}|${titleLower}`;
}

export function parseSources(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch {
    return [];
  }
}

function hasTable(database, name) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function idsOfRow(row = {}) {
  return { imdb: row.imdb_id || null, tmdb: row.tmdb_id || null, tvdb: row.tvdb_id || null };
}

// Pure classifier. `titleRows` and `idRows` carry { table, key, titleLower, ... }.
// Returns one entry per (title, title-only key), with its class and reason.
export function classifyTitleOnlyMovies(titleRows = [], idRows = []) {
  const identitiesByTitle = new Map();
  for (const row of idRows) {
    if (!row.titleLower) continue;
    const group = siblingGroupKey(row.key, row.titleLower);
    if (!identitiesByTitle.has(group)) identitiesByTitle.set(group, new Map());
    const identities = identitiesByTitle.get(group);
    if (!identities.has(row.key)) identities.set(row.key, { key: row.key, ids: row.ids || {}, tables: new Set() });
    identities.get(row.key).tables.add(row.table);
  }
  const results = [];
  for (const row of titleRows) {
    const identities = identitiesByTitle.get(siblingGroupKey(row.key, row.titleLower));
    const base = { table: row.table, key: row.key, title: row.title || "", titleLower: row.titleLower || "" };
    if (!row.titleLower || !identities || !identities.size) {
      results.push({ ...base, class: "review", reason: "no_sibling", siblingKeys: [] });
      continue;
    }
    const siblingKeys = [...identities.keys()].sort();
    if (identities.size > 1) {
      results.push({ ...base, class: "review", reason: "multiple_ids", siblingKeys });
      continue;
    }
    const sibling = identities.values().next().value;
    if (row.table === "playstate" && row.newerDisagrees) {
      results.push({ ...base, class: "review", reason: "state_conflict", siblingKeys, siblingIds: sibling.ids });
      continue;
    }
    results.push({ ...base, class: "mergeable", reason: "one_id_sibling", siblingKeys, siblingKey: sibling.key, siblingIds: sibling.ids });
  }
  return results;
}

// A title-only film matched to a YouTube video has been identified: it has no
// film id to find, so it is not listed.
function youtubeKeys(database) {
  if (!hasTable(database, "watch_history")) return new Set();
  if (!database.prepare("PRAGMA table_info(watch_history)").all().some((column) => column.name === "youtube_url")) return new Set();
  return new Set(database.prepare("SELECT media_key FROM watch_history WHERE media_type = 'movie' AND youtube_url IS NOT NULL AND youtube_url != ''").all().map((row) => row.media_key));
}

export function loadIdentityRows(database) {
  const titleRows = [];
  const idRows = [];
  const playstateByKey = new Map();
  if (hasTable(database, "playstate")) {
    for (const row of database.prepare("SELECT media_key, title, title_lower, state, updated_at, imdb_id, tmdb_id, tvdb_id FROM playstate WHERE media_type = 'movie'").all()) {
      playstateByKey.set(row.media_key, row);
    }
  }
  const siblingStateFor = new Map();
  for (const row of playstateByKey.values()) {
    if (idKeyOf(row.media_key) && row.title_lower) {
      const group = siblingGroupKey(row.media_key, row.title_lower);
      siblingStateFor.set(group, [...(siblingStateFor.get(group) || []), row]);
    }
  }
  for (const row of playstateByKey.values()) {
    if (titleKeyOf(row.media_key)) {
      const siblings = siblingStateFor.get(siblingGroupKey(row.media_key, row.title_lower)) || [];
      // Only meaningful when there is exactly one sibling; classify() ignores it otherwise.
      const only = siblings.length === 1 ? siblings[0] : null;
      const newerDisagrees = Boolean(only && only.state !== row.state && Number(row.updated_at || 0) > Number(only.updated_at || 0));
      titleRows.push({ table: "playstate", key: row.media_key, title: row.title, titleLower: row.title_lower, newerDisagrees });
    } else if (idKeyOf(row.media_key)) {
      idRows.push({ table: "playstate", key: row.media_key, titleLower: row.title_lower, ids: idsOfRow(row) });
    }
  }
  if (hasTable(database, "watch_history")) {
    const seen = new Set();
    for (const row of database.prepare("SELECT media_key, title, title_lower, imdb_id, tmdb_id, tvdb_id FROM watch_history WHERE media_type = 'movie'").all()) {
      const dedupe = `${row.media_key}|${row.title_lower}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      if (titleKeyOf(row.media_key)) titleRows.push({ table: "watch_history", key: row.media_key, title: row.title, titleLower: row.title_lower });
      else if (idKeyOf(row.media_key)) idRows.push({ table: "watch_history", key: row.media_key, titleLower: row.title_lower, ids: idsOfRow(row) });
    }
  }
  const videos = youtubeKeys(database);
  return { titleRows: titleRows.filter((row) => !videos.has(row.key)), idRows };
}

// One entry per film (media key), however many tables and rows hold it. A film
// with any row to review is listed for review. `historyId` is a history record
// of it when there is one.
function listFilms(database, entries) {
  const select = hasTable(database, "watch_history")
    ? database.prepare(`SELECT id FROM watch_history WHERE media_key = ? AND media_type = 'movie'
        ORDER BY LOWER(COALESCE(sync_action, 'watched')) IN ('unwatched', 'unplayed'), watched_at DESC LIMIT 1`)
    : null;
  const films = new Map();
  for (const entry of entries) {
    const film = films.get(entry.key) || { key: entry.key, title: "", class: "mergeable", reason: "", mergeable: false };
    films.set(entry.key, film);
    film.title ||= entry.title;
    if (entry.class === "mergeable") film.mergeable = true;
    else Object.assign(film, { class: "review", reason: entry.reason });
  }
  return [...films.values()]
    .map((film) => ({ ...film, historyId: select?.get(film.key)?.id || null }))
    .sort((left, right) => left.title.localeCompare(right.title));
}

// Read-only. Returns counts per class and table, plus sample keys.
export function scanIdentityRepair({ database, now = Date.now() } = {}) {
  const { titleRows, idRows } = loadIdentityRows(database);
  const entries = classifyTitleOnlyMovies(titleRows, idRows);
  const counts = { mergeable: { playstate: 0, watch_history: 0 }, review: { playstate: 0, watch_history: 0 } };
  for (const entry of entries) counts[entry.class][entry.table] += 1;
  const pick = (cls, limit) => entries.filter((entry) => entry.class === cls).slice(0, limit).map((entry) => ({
    table: entry.table, key: entry.key, title: entry.title, reason: entry.reason, siblingKeys: entry.siblingKeys,
  }));
  return {
    scannedAt: now,
    counts,
    totals: {
      mergeable: counts.mergeable.playstate + counts.mergeable.watch_history,
      review: counts.review.playstate + counts.review.watch_history,
    },
    films: listFilms(database, entries),
    mergeableSamples: pick("mergeable", SAMPLE_LIMIT),
    review: pick("review", REVIEW_LIMIT),
  };
}

function loadStoredState(database) {
  try {
    const row = database.prepare("SELECT data FROM runtime_state WHERE id = ?").get(IDENTITY_REPAIR_STATE_ID);
    return row?.data ? JSON.parse(row.data) : null;
  } catch {
    return null;
  }
}

export function storeIdentityState(state, database, now = Date.now()) {
  database.prepare(`INSERT INTO runtime_state (id, data, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`).run(IDENTITY_REPAIR_STATE_ID, JSON.stringify(state), now);
}

// Scans and stores the result; the only write is the stored scan itself.
export function runIdentityRepairScan({ database, now = Date.now() } = {}) {
  const previous = loadStoredState(database) || {};
  const scan = scanIdentityRepair({ database, now });
  storeIdentityState({ ...previous, scan }, database, now);
  return scan;
}

// Used by the upgrade migration: never throws, so a scan problem cannot block startup.
export function runIdentityRepairScanOnUpgrade(database) {
  try {
    runIdentityRepairScan({ database });
  } catch (error) {
    console.warn(`[identityRepair] upgrade scan skipped: ${error.message}`);
  }
}

export function getIdentityRepairState({ database } = {}) {
  const stored = loadStoredState(database);
  return { scan: stored?.scan || null, lastApplied: stored?.lastApplied || null };
}

