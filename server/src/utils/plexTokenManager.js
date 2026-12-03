import crypto from "node:crypto";
import { db } from "../db.js";
import { decryptCredential, encryptCredential } from "./credentialVault.js";
import { getPlexPrivateKey } from "./mediaConnectionRepo.js";
import { plexClientHeaders, refreshPlexJwt } from "./plexAuth.js";
import { fetchWithTimeout } from "./outbound.js";
import { brandEnv } from "./brandEnv.js";
import { createPerUserState } from "./perUserState.js";
import { registerPlexAccountTokenProvider, rememberPlexResourceConnections } from "./plexConnectionFailover.js";

const REFRESH_AHEAD_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 30 * 1000;
const WAIT_LIMIT_MS = 5 * 1000;
const ACTIVE_PLEX_ORDER_SQL = "ORDER BY COALESCE(server_owned, 1) DESC, updated_at DESC, created_at ASC, id ASC";
// Per user: a shared in-flight refresh would hand one user's Plex token to
// another user who asked at the same moment. Inside a user, single-flight
// account refreshes by remote_user_id and server-token lookups by connectionId.
const accountTokenRefresh = createPerUserState(() => new Map());
const serverTokenRefresh = createPerUserState(() => new Map());

function isManagedJwtAuthKind(authKind) {
  return String(authKind || "").includes("plex_jwt") || authKind === "plex_managed_jwt";
}

function activePlexRow(connectionId = "") {
  const id = String(connectionId || "").trim();
  if (id) {
    return db.prepare("SELECT * FROM media_connections WHERE id=? AND provider='plex' AND status IN ('connected','reauth_required') LIMIT 1").get(id);
  }
  return db.prepare(`SELECT * FROM media_connections WHERE provider='plex' AND status IN ('connected','reauth_required') ${ACTIVE_PLEX_ORDER_SQL} LIMIT 1`).get();
}

function listActivePlexRows() {
  return db.prepare("SELECT * FROM media_connections WHERE provider='plex' AND status IN ('connected','reauth_required') ORDER BY COALESCE(server_owned, 1) DESC, created_at ASC, updated_at DESC, id ASC").all();
}

export function listActivePlexConnectionIds() {
  return listActivePlexRows().map((row) => row.id);
}

function canonicalAccountLeaseRowId(row) {
  if (!row?.remote_user_id) return row?.id || "";
  const canonical = db.prepare(`SELECT id FROM media_connections
    WHERE provider='plex' AND remote_user_id=? AND status IN ('connected','reauth_required')
      AND auth_kind IN ('plex_jwt','plex_managed_jwt')
    ORDER BY created_at ASC, id ASC LIMIT 1`).get(row.remote_user_id);
  return canonical?.id || row.id;
}

function findFresherSiblingJwtRow(row, checkNow) {
  if (!row?.remote_user_id) return null;
  return db.prepare(`SELECT * FROM media_connections
    WHERE provider='plex' AND remote_user_id=? AND id<>? AND status IN ('connected','reauth_required')
      AND auth_kind IN ('plex_jwt','plex_managed_jwt') AND access_token_expires_at > ?
    ORDER BY access_token_expires_at DESC, updated_at DESC LIMIT 1`).get(row.remote_user_id, row.id, checkNow + REFRESH_AHEAD_MS);
}

function syncSiblingJwtCredentials(targetId, sourceRow, updatedAt) {
  db.prepare(`UPDATE media_connections SET credential_ciphertext=?,credential_iv=?,credential_tag=?,token_version=?,
    access_token_expires_at=?,last_refreshed_at=?,refresh_failure_count=0,status='connected',updated_at=?
    WHERE id=?`).run(
    sourceRow.credential_ciphertext,
    sourceRow.credential_iv,
    sourceRow.credential_tag,
    sourceRow.token_version,
    sourceRow.access_token_expires_at,
    sourceRow.last_refreshed_at,
    updatedAt,
    targetId,
  );
}

function plexDevice(row) {
  const device = db.prepare("SELECT * FROM media_auth_devices WHERE id=? AND provider='plex' AND retired_at IS NULL").get(row.auth_device_id);
  if (!device) throw new Error("Active Plex device identity is unavailable");
  return { id: device.id, deviceIdentifier: device.device_identifier, deviceName: device.device_name, publicJwk: JSON.parse(device.public_jwk) };
}

function decryptedToken(row, vaultOptions) {
  return decryptCredential({ ciphertext: row.credential_ciphertext, iv: row.credential_iv, tag: row.credential_tag, version: row.token_version }, vaultOptions);
}

// Plex Media Server itself does not accept JWT-format access tokens today -
// confirmed as a known, currently-unresolved gap on Plex's side (their own
// /devices.xml token-exchange endpoint that used to return a usable legacy
// token for these accounts has been removed, with no replacement). Sending
// one anyway just produces a 401 on every PMS request instead of one clear
// message, so this is rejected up front.
function looksLikeJwt(token) {
  return String(token || "").split(".").length === 3;
}

function storeServerToken(connectionId, token, vaultOptions) {
  const encrypted = encryptCredential(token, vaultOptions);
  db.prepare(`UPDATE media_connections SET server_credential_ciphertext=?,server_credential_iv=?,server_credential_tag=?,server_token_version=?,updated_at=? WHERE id=?`)
    .run(encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.version, Date.now(), connectionId);
}

function tokenIsFresh(row, now) {
  return Number(row?.access_token_expires_at || 0) > now + REFRESH_AHEAD_MS;
}

function claimRefreshLease(connectionId, owner, now) {
  return db.prepare(`UPDATE media_connections SET refresh_lease_owner=?,refresh_lease_expires_at=?,updated_at=?
    WHERE id=? AND (refresh_lease_expires_at IS NULL OR refresh_lease_expires_at<=? OR refresh_lease_owner=?)`).run(owner, now + LEASE_MS, now, connectionId, now, owner).changes === 1;
}

function releaseFailedLease(leaseRowId, remoteUserId, owner, reauthRequired, now) {
  db.prepare(`UPDATE media_connections SET refresh_lease_owner=NULL,refresh_lease_expires_at=NULL,
    refresh_failure_count=refresh_failure_count+1,status=CASE WHEN ? THEN 'reauth_required' ELSE status END,updated_at=?
    WHERE id=? AND refresh_lease_owner=?`).run(reauthRequired ? 1 : 0, now, leaseRowId, owner);
  if (reauthRequired && remoteUserId) {
    db.prepare(`UPDATE media_connections SET status='reauth_required',updated_at=?
      WHERE provider='plex' AND remote_user_id=? AND id<>? AND status='connected'
        AND auth_kind IN ('plex_jwt','plex_managed_jwt')`).run(now, remoteUserId, leaseRowId);
  }
}

function feedResourcesToFailoverCache(currentRow, resources) {
  if (!Array.isArray(resources) || !resources.length) return;
  try {
    const targets = currentRow.remote_user_id
      ? db.prepare("SELECT id, server_id, server_owned FROM media_connections WHERE provider='plex' AND remote_user_id=? AND status IN ('connected','reauth_required')").all(currentRow.remote_user_id)
      : [currentRow];
    for (const target of targets) {
      const match = resources.find((item) => String(item.clientIdentifier || item.machineIdentifier || "") === String(target.server_id));
      if (!match) continue;
      rememberPlexResourceConnections(target.id, match);
      if (target.server_owned == null && typeof match.owned === "boolean") {
        db.prepare("UPDATE media_connections SET server_owned=? WHERE id=?").run(match.owned ? 1 : 0, target.id);
      }
    }
  } catch {
    // URI cache hydration is best-effort and must never fail token discovery.
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function getValidPlexToken({ connectionId = "", force = false, fetchImpl, now = () => Date.now(), vaultOptions = {} } = {}) {
  let row = activePlexRow(connectionId);
  if (!row) throw new Error("No connected Plex JWT account is configured");
  if (!isManagedJwtAuthKind(row.auth_kind)) return decryptedToken(row, vaultOptions);
  const checkedAt = now();
  if (!force && tokenIsFresh(row, checkedAt)) return decryptedToken(row, vaultOptions);
  if (!force) {
    const sibling = findFresherSiblingJwtRow(row, checkedAt);
    if (sibling) {
      syncSiblingJwtCredentials(row.id, sibling, checkedAt);
      return decryptedToken(sibling, vaultOptions);
    }
  }

  const accountKey = String(row.remote_user_id || row.id);
  const inflight = accountTokenRefresh();
  if (inflight.has(accountKey)) return inflight.get(accountKey);

  const targetRowId = row.id;
  const promise = (async () => {
    let current = activePlexRow(targetRowId);
    if (!current) throw new Error("Plex connection was removed during token refresh");
    const leaseRowId = canonicalAccountLeaseRowId(current);
    const owner = `${brandEnv("INSTANCE_ID") || process.pid}:${crypto.randomUUID()}`;
    if (!claimRefreshLease(leaseRowId, owner, now())) {
      const deadline = now() + WAIT_LIMIT_MS;
      while (now() < deadline) {
        await delay(50);
        current = activePlexRow(targetRowId);
        if (!current) throw new Error("Plex connection was removed during token refresh");
        if (tokenIsFresh(current, now())) return decryptedToken(current, vaultOptions);
        const freshSibling = findFresherSiblingJwtRow(current, now());
        if (freshSibling) {
          syncSiblingJwtCredentials(current.id, freshSibling, now());
          return decryptedToken(freshSibling, vaultOptions);
        }
        const leaseRow = activePlexRow(leaseRowId);
        if (!leaseRow?.refresh_lease_expires_at || leaseRow.refresh_lease_expires_at <= now()) break;
      }
      if (!claimRefreshLease(leaseRowId, owner, now())) {
        if (!force && Number(current.access_token_expires_at || 0) > now()) return decryptedToken(current, vaultOptions);
        throw new Error("Plex token refresh is already in progress");
      }
    }

    try {
      // Re-read after acquiring the lease: another process may have refreshed
      // between our first read and compare-and-set.
      current = activePlexRow(targetRowId);
      if (!current) throw new Error("Plex connection was removed during token refresh");
      if (!force && tokenIsFresh(current, now())) {
        db.prepare("UPDATE media_connections SET refresh_lease_owner=NULL,refresh_lease_expires_at=NULL WHERE id=? AND refresh_lease_owner=?").run(leaseRowId, owner);
        return decryptedToken(current, vaultOptions);
      }
      if (!force) {
        const freshSibling = findFresherSiblingJwtRow(current, now());
        if (freshSibling) {
          syncSiblingJwtCredentials(current.id, freshSibling, now());
          db.prepare("UPDATE media_connections SET refresh_lease_owner=NULL,refresh_lease_expires_at=NULL WHERE id=? AND refresh_lease_owner=?").run(leaseRowId, owner);
          return decryptedToken(freshSibling, vaultOptions);
        }
      }
      const refreshed = await refreshPlexJwt({ device: plexDevice(current), privateKey: getPlexPrivateKey({ vaultOptions }), fetchImpl, now: now() });
      const encrypted = encryptCredential(refreshed.token, vaultOptions);
      const updatedAt = now();
      let leaseUpdated = 0;
      db.transaction(() => {
        const updated = db.prepare(`UPDATE media_connections SET credential_ciphertext=?,credential_iv=?,credential_tag=?,token_version=?,
          access_token_expires_at=?,last_refreshed_at=?,refresh_failure_count=0,status='connected',refresh_lease_owner=NULL,refresh_lease_expires_at=NULL,updated_at=?
          WHERE id=? AND refresh_lease_owner=?`).run(encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.version, refreshed.expiresAt, updatedAt, updatedAt, leaseRowId, owner);
        leaseUpdated = updated.changes;
        if (leaseUpdated !== 1) return;
        if (current.remote_user_id) {
          db.prepare(`UPDATE media_connections SET credential_ciphertext=?,credential_iv=?,credential_tag=?,token_version=?,
            access_token_expires_at=?,last_refreshed_at=?,refresh_failure_count=0,status='connected',updated_at=?
            WHERE provider='plex' AND remote_user_id=? AND id<>? AND status IN ('connected','reauth_required')
              AND auth_kind IN ('plex_jwt','plex_managed_jwt')`).run(
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            encrypted.version,
            refreshed.expiresAt,
            updatedAt,
            updatedAt,
            current.remote_user_id,
            leaseRowId,
          );
        }
      }).immediate();
      if (leaseUpdated !== 1) throw new Error("Plex token refresh lease was lost before the credential could be saved");
      return refreshed.token;
    } catch (error) {
      const status = Number(error?.status);
      const reauthRequired = [401, 403, 422].includes(status);
      releaseFailedLease(leaseRowId, current?.remote_user_id || "", owner, reauthRequired, now());
      const latest = activePlexRow(targetRowId);
      if (!force && latest && Number(latest.access_token_expires_at || 0) > now() && !reauthRequired) {
        return decryptedToken(latest, vaultOptions);
      }
      const safeError = new Error("Plex token refresh failed");
      if (reauthRequired) safeError.status = status;
      throw safeError;
    }
  })();

  inflight.set(accountKey, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(accountKey);
  }
}

registerPlexAccountTokenProvider(getValidPlexToken);

export async function getValidPlexServerToken({ connectionId = "", force = false, fetchImpl = fetchWithTimeout, vaultOptions = {} } = {}) {
  const current = activePlexRow(connectionId);
  if (!current) throw new Error("No connected Plex JWT account is configured");
  if (!force && current.server_credential_ciphertext) {
    const stored = decryptCredential({ ciphertext: current.server_credential_ciphertext, iv: current.server_credential_iv, tag: current.server_credential_tag, version: current.server_token_version }, vaultOptions);
    if (!looksLikeJwt(stored)) return stored;
  }
  const inflight = serverTokenRefresh();
  if (inflight.has(current.id)) return inflight.get(current.id);
  const promise = (async () => {
    let accountToken = await getValidPlexToken({ connectionId: current.id, vaultOptions });
    const device = plexDevice(current);
    const request = () => fetchImpl("https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1", { headers: plexClientHeaders(device, { token: accountToken }) });
    let response = await request();
    if (response.status === 401) {
      accountToken = await getValidPlexToken({ connectionId: current.id, force: true, vaultOptions });
      response = await request();
    }
    if (!response.ok) throw Object.assign(new Error(`Plex server-token discovery failed with HTTP ${response.status}`), { status: response.status });
    const body = await response.json();
    const resources = Array.isArray(body) ? body : body?.MediaContainer?.Device || [];
    feedResourcesToFailoverCache(current, resources);
    const server = resources.find((item) => String(item.clientIdentifier || item.machineIdentifier || "") === String(current.server_id));
    const token = String(server?.accessToken || server?.access_token || "");
    // The per-server accessToken /resources returns can itself be a JWT that
    // Plex Media Server rejects - a known Plex-side gap. The plain account
    // token is confirmed to work directly against the PMS (the same token
    // already verifies successfully against /identity during server
    // selection - see verifyPlexServer in routes/mediaAuth.js), so fall back
    // to it instead of failing outright. It's short-lived like any account
    // JWT, so it's returned fresh each time rather than cached long-term the
    // way a genuine (non-JWT) per-server token is.
    if (!token || looksLikeJwt(token)) return accountToken;
    storeServerToken(current.id, token, vaultOptions);
    return token;
  })();
  inflight.set(current.id, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(current.id);
  }
}

// Whether the connected Plex account owns its server: true, false, or null
// when unknown. Connections saved before ownership was recorded learn it once
// from plex.tv's resource list, the same source sign-in reads it from.
export async function ensurePlexServerOwnership(connectionIdOrOpts = {}, maybeOpts = {}) {
  const opts = typeof connectionIdOrOpts === "string"
    ? { ...(maybeOpts || {}), connectionId: connectionIdOrOpts }
    : (connectionIdOrOpts || {});
  const { connectionId = "", fetchImpl = fetchWithTimeout, vaultOptions = {} } = opts;
  const current = activePlexRow(connectionId);
  if (!current) return null;
  if (current.server_owned != null) return Boolean(current.server_owned);
  try {
    const accountToken = await getValidPlexToken({ connectionId: current.id, vaultOptions });
    const response = await fetchImpl("https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1", { headers: plexClientHeaders(plexDevice(current), { token: accountToken }) });
    if (!response.ok) return null;
    const body = await response.json();
    const resources = Array.isArray(body) ? body : body?.MediaContainer?.Device || [];
    feedResourcesToFailoverCache(current, resources);
    const server = resources.find((item) => String(item.clientIdentifier || item.machineIdentifier || "") === String(current.server_id));
    if (!server || typeof server.owned !== "boolean") return null;
    db.prepare("UPDATE media_connections SET server_owned=? WHERE id=?").run(server.owned ? 1 : 0, current.id);
    return server.owned;
  } catch {
    return null;
  }
}

// Hydrate/refresh account JWT and per-server credentials across every active
// managed Plex connection. Errors are isolated per connection so one broken or
// reauth-required Plex server never breaks other Plex servers.
export async function refreshAllPlexTokens({ force = false, fetchImpl, vaultOptions = {} } = {}) {
  const rows = listActivePlexRows().filter((row) => isManagedJwtAuthKind(row.auth_kind));
  const refreshed = [];
  const errors = [];
  for (const row of rows) {
    try {
      await getValidPlexToken({ connectionId: row.id, force, ...(fetchImpl ? { fetchImpl } : {}), vaultOptions });
      await getValidPlexServerToken({ connectionId: row.id, force, ...(fetchImpl ? { fetchImpl } : {}), vaultOptions });
      refreshed.push(row.id);
    } catch (error) {
      errors.push({ connectionId: row.id, error });
    }
  }
  return { refreshed, errors };
}
