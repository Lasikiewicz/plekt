// Which rows may take their new key. A row that stays blocks its key, which can
// stop another, so repeat until nothing changes. Swaps and chains among the
// rows that all move are free: the writer vacates their keys first.
export function movableKeys(wanted, held) {
  const moves = new Map(wanted);
  for (let stopped = true; stopped; ) {
    stopped = false;
    const taken = new Set(held.filter((row) => !moves.has(row.rid)).map((row) => row.key));
    const claims = new Map();
    for (const key of moves.values()) claims.set(key, (claims.get(key) || 0) + 1);
    for (const [rid, key] of moves) {
      if (!taken.has(key) && claims.get(key) === 1) continue;
      moves.delete(rid);
      stopped = true;
    }
  }
  return moves;
}
