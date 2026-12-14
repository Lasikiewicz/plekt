import { createMatchHandlers as createCoreHandlers, ID_NAMESPACES, idsOf, MATCH_VERDICTS } from "./syncWizardMatchCore.js";
import { fetchWithTimeout } from "./outbound.js";

// Shared by the Jellyfin and Emby "Match on server" adapters. Both servers expose the same identify API:
//   POST /Items/RemoteSearch/Movie            candidates, each with its own ProviderIds (no extra lookup needed)
//   POST /Items/RemoteSearch/Apply/:id        the only write: apply one candidate to the item
// Candidates come per metadata provider (TheMovieDb candidates carry Tmdb, OMDb ones Imdb), so one film appears
// several times; results are merged per film (name and year) before counting; exactly one agreeing merged candidate is written,
// zero or several go to Manual Review (the same rule as Plex).

const clean = (value) => String(value ?? "").trim();

/** `{ Imdb: "tt1", TMDB: "2", Tvdb: "3" }` (any key case) to `{ imdb, tmdb, tvdb }`, lower case. */
export function idsFromProviderIds(providerIds = {}) {
  const ids = {};
  for (const [key, value] of Object.entries(providerIds || {})) {
    const name = key.toLowerCase();
    if (["imdb", "tmdb", "tvdb"].includes(name) && clean(value) && !ids[name]) ids[name] = clean(value).toLowerCase();
  }
  return ids;
}

const nameKey = (candidate) => `${clean(candidate.name).toLowerCase().replace(/\s+/g, " ")}|${candidate.year || ""}`;

// One film is returned once per metadata provider (TheMovieDb carries Tmdb, OMDb carries Imdb). Results with the same
// name and year are merged into one candidate whose IDs are the union; two different values for one ID namespace
// inside a merged candidate mean it conflicts. `members` keeps the provider results (the apply body is one of them).
export function mergeCandidates(candidates = []) {
  const merged = new Map();
  for (const candidate of candidates) {
    const key = nameKey(candidate);
    const entry = merged.get(key) || merged.set(key, { name: candidate.name, year: candidate.year, ids: {}, clash: false, members: [] }).get(key);
    for (const [name, value] of Object.entries(idsFromProviderIds(candidate.ids))) {
      if (entry.ids[name] && entry.ids[name] !== value) entry.clash = true; else entry.ids[name] = value;
    }
    entry.members.push(candidate);
  }
  return [...merged.values()];
}

/**
 * Pure verdict, the same rule as Plex: write only when exactly one merged candidate agrees with Plekt (every IMDb/TMDB
 * ID it shares is equal, at least one shared). match (chosen) / differs (none or several agree) / no_candidate.
 */
export function decideEmbyLikeMatch({ plektIds = {}, candidates = [] }) {
  const own = idsOf(plektIds);
  const rated = mergeCandidates(candidates.map((candidate) => ({ ...candidate, ids: candidate.ids || {} }))).map((candidate) => {
    const theirs = idsOf(candidate.ids);
    const shared = ID_NAMESPACES.filter((name) => own[name] && theirs[name]);
    const status = candidate.clash ? "conflicts" : !shared.length ? "unknown" : shared.every((name) => own[name] === theirs[name]) ? "agrees" : "conflicts";
    return { ...candidate, status, sharedCount: shared.length, provider: candidate.members.map((member) => member.provider).filter(Boolean).join("+") };
  });
  if (!rated.length) return { verdict: MATCH_VERDICTS.none, candidates: rated, chosen: null };
  const agreeing = rated.filter((candidate) => candidate.status === "agrees");
  if (agreeing.length === 1 && Object.keys(own).length) {
    // The provider result that carries most of Plekt's IDs is the one applied (a tie prefers TheMovieDb, which also fills the other IDs).
    const best = [...agreeing[0].members].sort((a, b) => ID_NAMESPACES.filter((n) => idsOf(b.ids)[n]).length - ID_NAMESPACES.filter((n) => idsOf(a.ids)[n]).length || Number(/moviedb/i.test(b.provider)) - Number(/moviedb/i.test(a.provider)))[0];
    return { verdict: MATCH_VERDICTS.match, candidates: rated, chosen: { ...best, ids: agreeing[0].ids } };
  }
  return { verdict: MATCH_VERDICTS.differs, candidates: rated, chosen: null };
}

/** Real HTTP for one server kind. `headers(config)` are its auth headers; `readItem(config, id)` returns the item with ProviderIds. */
export function embyLikeHttp({ headers, readItem, fetchImpl = fetchWithTimeout }) {
  const base = (config) => clean(config.baseUrl).replace(/\/+$/, "");
  const post = async (config, path, body) => {
    const response = await fetchImpl(`${base(config)}${path}`, { method: "POST", headers: { ...headers(config), "Content-Type": "application/json" }, body: JSON.stringify(body), lane: "interactive" });
    if (!response.ok) throw new Error(`Identify request failed with status ${response.status}`);
    return response;
  };
  return {
    readItem: (config, itemId) => readItem(config, itemId, { lane: "interactive" }),
    async candidates(config, itemId, { title = "", year = null } = {}) {
      const response = await post(config, "/Items/RemoteSearch/Movie", { SearchInfo: { Name: title, ...(year ? { Year: Number(year) } : {}) }, ItemId: itemId, IncludeDisabledProviders: false });
      const list = await response.json();
      return (Array.isArray(list) ? list : []).filter((entry) => entry && entry.ProviderIds).map((entry) => ({
        name: clean(entry.Name), year: Number(entry.ProductionYear) || null, provider: clean(entry.SearchProviderName), ids: idsFromProviderIds(entry.ProviderIds), raw: entry,
      }));
    },
    async write(config, itemId, candidate) {
      await post(config, `/Items/RemoteSearch/Apply/${encodeURIComponent(itemId)}?ReplaceAllImages=false`, candidate.raw);
    },
  };
}

/** Builds the adapter (provider, ops, recheck, apply, readback) for the shared handlers. */
export function createEmbyLikeAdapter(provider, ops) {
  return Object.freeze({
    provider, ops,
    async recheck({ config, itemId, plektIds, title, year }, o = ops) {
      const item = await o.readItem(config, itemId);
      if (!item) return { verdict: "gone", candidates: [], chosen: null };
      const serverIds = idsFromProviderIds(item.ProviderIds);
      if (serverIds.imdb || serverIds.tmdb || serverIds.tvdb) return { verdict: "already_has_ids", candidates: [], chosen: null, serverIds };
      const found = await o.candidates(config, itemId, { title: title || item.Name, year: year || item.ProductionYear });
      return { ...decideEmbyLikeMatch({ plektIds, candidates: found }), serverIds };
    },
    async apply({ config, itemId, candidate }, o = ops) { await o.write(config, itemId, candidate); },
    async readback({ config, itemId, plektIds }, o = ops, { attempts = 6, delayMs = 2000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
      const own = idsOf(plektIds);
      let ids = {};
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (attempt) await sleep(delayMs);
        const item = await o.readItem(config, itemId);
        if (!item) return { applied: null, ids };
        ids = idsFromProviderIds(item.ProviderIds);
        if (Object.keys(own).length && ID_NAMESPACES.every((name) => !own[name] || ids[name] === own[name])) return { applied: true, ids };
      }
      return { applied: false, ids };
    },
  });
}

export const createEmbyLikeHandlers = (adapter, options) => createCoreHandlers({ adapter, ...options });
