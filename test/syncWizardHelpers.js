// Fakes shared by the Full Sync wizard tests. No network, no provider writes.
export function fakeAdapter({ libraries, pageSize = 2, onFetch = () => {}, failLibraries = new Set() }) {
  // Mirrors the strict provider scans: pages may be replayed from a stored raw response,
  // every page (replayed or live) must report the same total, and ids may not repeat.
  const feed = (state) => async (connection, { libraryIds, onPage, isCancelled, resumePage }) => {
    const out = [];
    for (const libraryId of libraryIds) {
      onFetch({ connectionId: connection.connectionId, libraryId, state });
      if (failLibraries.has(libraryId)) throw new Error(`library ${libraryId} unavailable`);
      const items = (libraries[libraryId] || []).filter((item) => item.state === state);
      let expectedTotal = null;
      const seen = new Set();
      for (let start = 0; start < items.length || start === 0; start += pageSize) {
        if (await isCancelled?.()) throw new Error("cancelled");
        const replayed = resumePage ? await resumePage({ libraryId, cursorIn: start }) : null;
        const raw = replayed || { items: items.slice(start, start + pageSize), total: items.length };
        if (!replayed) onFetch({ connectionId: connection.connectionId, libraryId, state, start, live: true });
        if (expectedTotal !== null && raw.total !== expectedTotal) throw new Error("inventory total changed");
        expectedTotal = raw.total;
        for (const item of raw.items) { if (seen.has(item.id)) throw new Error("duplicate item"); seen.add(item.id); }
        out.push(...raw.items);
        if (onPage) await onPage({ libraryId, cursorIn: start, cursorOut: start + raw.items.length, count: raw.items.length, total: raw.total, raw, replayed: Boolean(replayed) });
        if (start + raw.items.length >= raw.total) break;
      }
      if (out.length !== expectedTotal) throw new Error("inventory incomplete");
    }
    return out;
  };
  return {
    verifiesCompleteness: true,
    fetchPlayed: feed("watched"),
    fetchUnplayed: feed("unwatched"),
    normalize: async (item) => ({ itemId: item.id, media: { type: "movie", title: item.id, ids: { tmdb: item.id } } }),
  };
}

export function movies(prefix, watched, unwatched) {
  return [
    ...Array.from({ length: watched }, (_, i) => ({ id: `${prefix}w${i}`, state: "watched" })),
    ...Array.from({ length: unwatched }, (_, i) => ({ id: `${prefix}u${i}`, state: "unwatched" })),
  ];
}

export function makeDeps({ adapters, handlers = {}, fingerprint, connections, isCancelled, batchSize = 2 } = {}) {
  const world = { revision: 1 };
  const deps = {
    readRevision: () => world.revision,
    readSnapshot: () => ({ tenantId: "t", playstate: [], history: [], progress: [] }),
    resolveConnections: (run) => run.scope.servers.map((server) => ({
      connectionId: server.connectionId, provider: connections?.[server.connectionId] || "plex", config: {}, libraryIds: server.libraryIds,
    })),
    adapters, fingerprint, handlers, isCancelled: isCancelled || (async () => false), log() {}, batchSize, inFlightGraceMs: 0, sleep: async () => {},
  };
  return { deps, world };
}

export const scopeOf = (servers) => ({ servers: servers.map(([connectionId, ...libraryIds]) => ({ connectionId, libraryIds })), trackers: { trakt: false, simkl: false } });
