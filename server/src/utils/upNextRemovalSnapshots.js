import crypto from "node:crypto";
import { db } from "../db.js";

const PROVIDERS = new Set(["plex", "emby", "jellyfin", "silo"]);
const selectStmt = db.prepare("SELECT * FROM up_next_removal_snapshots WHERE provider = ? AND connection_id = ?");
const writeStmt = db.prepare(`
  INSERT INTO up_next_removal_snapshots
    (provider, connection_id, scope_key, generation, status, continuity_valid,
     ids_json, items_json, scan_started_at, last_success_at, updated_at)
  VALUES (@provider, @connection_id, @scope_key, @generation, @status, @continuity_valid,
     @ids_json, @items_json, @scan_started_at, @last_success_at, @updated_at)
  ON CONFLICT(provider, connection_id) DO UPDATE SET
    scope_key=excluded.scope_key, generation=excluded.generation, status=excluded.status,
    continuity_valid=excluded.continuity_valid, ids_json=excluded.ids_json,
    items_json=excluded.items_json, scan_started_at=excluded.scan_started_at,
    last_success_at=excluded.last_success_at, updated_at=excluded.updated_at
`);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function identity({ provider, connectionId, scope }) {
  const normalizedProvider = String(provider || "").trim().toLowerCase();
  const normalizedConnection = String(connectionId || "").trim();
  if (!PROVIDERS.has(normalizedProvider)) throw new Error(`Unsupported removal snapshot provider: ${normalizedProvider}`);
  if (!normalizedConnection) throw new Error("A connection id is required for removal snapshots");
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) throw new Error("A native read scope is required");
  for (const key of ["accountId", "librarySelection", "endpoint"]) {
    if (scope[key] == null || scope[key] === "") throw new Error(`Removal snapshot scope requires ${key}`);
  }
  const scopeJson = JSON.stringify(stable(scope));
  return {
    provider: normalizedProvider,
    connectionId: normalizedConnection,
    scopeKey: crypto.createHash("sha256").update(scopeJson).digest("hex"),
  };
}

function write(key, row, changes) {
  writeStmt.run({
    provider: key.provider,
    connection_id: key.connectionId,
    scope_key: changes.scopeKey ?? row?.scope_key ?? key.scopeKey,
    generation: changes.generation ?? Number(row?.generation || 0),
    status: changes.status ?? row?.status ?? "idle",
    continuity_valid: changes.continuityValid ?? Number(row?.continuity_valid || 0),
    ids_json: changes.idsJson ?? row?.ids_json ?? "[]",
    items_json: changes.itemsJson ?? row?.items_json ?? "{}",
    scan_started_at: changes.scanStartedAt ?? row?.scan_started_at ?? null,
    last_success_at: changes.lastSuccessAt ?? row?.last_success_at ?? null,
    updated_at: changes.updatedAt ?? Date.now(),
  });
}

/** Call before each native request. Starting an interrupted attempt breaks continuity. */
export const beginUpNextRemovalSnapshot = db.transaction((params, { now = Date.now() } = {}) => {
  const key = identity(params);
  const row = selectStmt.get(key.provider, key.connectionId);
  const scopeChanged = Boolean(row && row.scope_key !== key.scopeKey);
  const interrupted = row?.status === "running";
  const generation = Number(row?.generation || 0) + 1;
  write(key, row, {
    scopeKey: key.scopeKey,
    generation,
    status: "running",
    continuityValid: scopeChanged || interrupted ? 0 : Number(row?.continuity_valid || 0),
    idsJson: scopeChanged ? "[]" : row?.ids_json || "[]",
    itemsJson: scopeChanged ? "{}" : row?.items_json || "{}",
    scanStartedAt: now,
    updatedAt: now,
  });
  return { generation, scopeKey: key.scopeKey, scopeChanged, interrupted };
}).immediate;

function readNativeIds(items) {
  if (!Array.isArray(items)) return null;
  const ids = [];
  const seen = new Set();
  for (const item of items) {
    const raw = typeof item === "string" ? item
      : item && typeof item === "object" ? item.provider_item_id ?? item.providerItemId ?? item.id
        : null;
    if (typeof raw !== "string" && typeof raw !== "number") return null;
    const id = String(raw).trim();
    if (!id) return null;
    if (!seen.has(id)) { seen.add(id); ids.push(id); }
  }
  return ids;
}

function parseStoredItems(raw) {
  const out = Object.create(null);
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const key of Object.keys(parsed)) {
      Object.defineProperty(out, key, { value: parsed[key], enumerable: true, configurable: true, writable: true });
    }
  } catch { /* corrupt items_json should not discard continuity */ }
  return out;
}

/** Store only complete reads; return candidates without applying any action. */
export const completeUpNextRemovalSnapshot = db.transaction((params, generation, items, {
  complete = false, scanStartedAt = null, scanEndedAt = Date.now(), itemMetaById = null,
} = {}) => {
  const key = identity(params);
  const row = selectStmt.get(key.provider, key.connectionId);
  if (!row || Number(row.generation) !== Number(generation) || row.status !== "running" || row.scope_key !== key.scopeKey) {
    return { ignored: true, candidates: [] };
  }
  const ids = complete ? readNativeIds(items) : null;
  if (!ids) {
    write(key, row, { status: complete ? "failed" : "partial", continuityValid: 0, updatedAt: scanEndedAt });
    return { ignored: false, complete: false, candidates: [] };
  }
  let previous = [];
  try {
    const parsed = JSON.parse(row.ids_json || "[]");
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "string" || !id)) throw new Error("Malformed stored snapshot IDs");
    previous = parsed;
  } catch {
    write(key, row, { status: "failed", continuityValid: 0, updatedAt: scanEndedAt });
    return { ignored: false, complete: false, candidates: [] };
  }
  const prevItems = parseStoredItems(row.items_json);
  const current = new Set(ids);
  const candidates = Number(row.continuity_valid)
    ? previous.filter((id) => !current.has(id)).map((id) => ({
      provider: key.provider,
      connectionId: key.connectionId,
      providerItemId: id,
      previousLastSeenAt: Number(row.last_success_at || 0),
      scanStartedAt: Number(scanStartedAt || row.scan_started_at || scanEndedAt),
      scanEndedAt: Number(scanEndedAt),
      ...(Object.hasOwn(prevItems, id) && prevItems[id] != null ? { priorItem: prevItems[id] } : {}),
    }))
    : [];
  const serializedItems = JSON.stringify(
    itemMetaById && typeof itemMetaById === "object" && !Array.isArray(itemMetaById) ? itemMetaById : {},
  );
  write(key, row, {
    status: "succeeded", continuityValid: 1, idsJson: JSON.stringify(ids),
    itemsJson: serializedItems,
    scanStartedAt: Number(scanStartedAt || row.scan_started_at || scanEndedAt),
    lastSuccessAt: Number(scanEndedAt), updatedAt: Number(scanEndedAt),
  });
  return { ignored: false, complete: true, baseline: !Number(row.continuity_valid), candidates };
}).immediate;

export const failUpNextRemovalSnapshot = db.transaction((params, generation, { partial = false, now = Date.now() } = {}) => {
  const key = identity(params);
  const row = selectStmt.get(key.provider, key.connectionId);
  if (!row || Number(row.generation) !== Number(generation) || row.scope_key !== key.scopeKey) return { ignored: true };
  write(key, row, { status: partial ? "partial" : "failed", continuityValid: 0, updatedAt: now });
  return { ignored: false, status: partial ? "partial" : "failed" };
}).immediate;

/** Fence in-flight work and require a new baseline after detection is disabled. */
export function resetUpNextRemovalSnapshotContinuity({ provider = null, connectionId = null, now = Date.now() } = {}) {
  const clauses = [];
  const values = [];
  if (provider) { clauses.push("provider = ?"); values.push(String(provider).trim().toLowerCase()); }
  if (connectionId) { clauses.push("connection_id = ?"); values.push(String(connectionId).trim()); }
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  return db.prepare(`UPDATE up_next_removal_snapshots
    SET continuity_valid = 0, status = 'idle', generation = generation + 1, updated_at = ?${where}`)
    .run(now, ...values).changes;
}

/** Clear continuity on every connection snapshot when Up Next sync is disabled. */
export function resetAllUpNextRemovalSnapshotContinuity({ now = Date.now() } = {}) {
  return resetUpNextRemovalSnapshotContinuity({ now });
}
