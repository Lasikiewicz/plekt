// Which waiting rows the next retry sweep sends.

/**
 * The first `size` rows in sending order. A bulk historical import can queue thousands of rows at once and a
 * sweep sends few, so rows of an import wait behind any other change: a fresh edit would otherwise land at the
 * back of that queue. Rows a library check put off before come last, longest due first, so looping library
 * holds can never starve the others. Within each of the three the given (newest first) order stays.
 *
 * `bulk[i]` says that `rows[i]` came in with a historical import, `deferrals` maps a row id to its hold.
 */
export function nextRetryBatch({ rows, bulk }, { size, due, deferrals }) {
  const fresh = [];
  const imported = [];
  const held = [];
  for (let i = 0; i < rows.length && fresh.length < size; i += 1) {
    const row = rows[i];
    if (!due(row)) continue;
    const hold = deferrals.get(String(row.id));
    if (hold) held.push({ row, at: Number(hold.retry_at || 0) });
    else if (!bulk[i]) fresh.push(row);
    else if (imported.length < size) imported.push(row);
  }
  held.sort((a, b) => a.at - b.at);
  return [...fresh, ...imported, ...held.map(({ row }) => row)].slice(0, size);
}
