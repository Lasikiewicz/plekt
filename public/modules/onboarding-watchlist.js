// Plex watchlist sync during guided setup. A new install starts with the box ticked. Once the person has chosen,
// or setup was finished before, the saved value stands: "never chosen" and "off" are not the same.

export function setupWatchlistChecked(config = {}) {
  const saved = config?.watchlistSync;
  return saved?.chosen ? Boolean(saved.enabled) : true;
}

/** Saves the ticked default on Continue. Returns the new config, or null when there is nothing to save. */
export async function saveSetupWatchlistChoice({ config, plexConnected, api }) {
  const enabled = setupWatchlistChecked(config);
  if (!plexConnected || config?.watchlistSync?.enabled === enabled) return null;
  try {
    const body = await api("/api/config", { method: "POST", body: JSON.stringify({ watchlistSync: { enabled } }) });
    return body?.config || null;
  } catch (error) {
    throw new Error(`Plex watchlist sync could not be saved: ${error?.message || "the request failed"}. Press Continue to try again.`);
  }
}
