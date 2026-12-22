// Creates and deletes the Silo API keys Plekt makes when the install
// administrator links someone's Silo profile. Each linked profile gets its own
// key, so deleting one never affects another link. Silo allows this only with a
// Full access key on an admin account. Errors never contain a key.
import crypto from "node:crypto";
import { fetchSiloPaged, siloRequestJson } from "./siloClient.js";

const KEYS_PATH = "/api/v2/admin/api-keys";
const keyPath = (id) => `${KEYS_PATH}/${encodeURIComponent(id)}`;
const refused = (error) => error?.status === 401 || error?.status === 403;

// 4xx only: sendJson hides the text of every 5xx answer.
function keyFailure(message, status, code) {
  return Object.assign(new Error(message), { status, code, expose: true });
}

// The administrator's own keys for one Silo server, the main key first.
function adminCredentials(servers = []) {
  const seen = new Set();
  return servers.flatMap((server) => [server?.apiKey, server?.monitoringApiKey].map((key) => ({ baseUrl: server?.baseUrl, key: String(key || "").trim() })))
    .filter(({ baseUrl, key }) => baseUrl && key && !seen.has(key) && seen.add(key));
}

export function siloKeyLabel(username) {
  return `Plekt for ${username} (${crypto.randomBytes(3).toString("hex")})`;
}

async function deleteWith({ baseUrl, key }, { id, label, accountId }) {
  for (let attempt = 0; ; attempt += 1) {
    let etag = "";
    let current;
    try {
      current = await siloRequestJson(baseUrl, keyPath(id), key, { lane: "interactive", onResponse: (response) => { etag = response.headers?.get?.("etag") || ""; } });
    } catch (error) {
      if (error?.status === 404) return true;
      throw error;
    }
    // Never delete a key that is no longer the one Plekt made.
    if (String(current?.user_id ?? "") !== accountId || String(current?.label ?? "") !== label) return false;
    try {
      await siloRequestJson(baseUrl, keyPath(id), key, { method: "DELETE", lane: "interactive", headers: etag ? { "If-Match": etag } : {} });
      return true;
    } catch (error) {
      if (error?.status === 404) return true;
      if (error?.status !== 412 || attempt) throw error;
    }
  }
}

// Returns { deleted, label }. Never throws: a Silo problem must not block an unlink.
export async function deleteSiloMemberKey(servers, { id, label, accountId }) {
  for (const credential of adminCredentials(servers)) {
    try {
      return { deleted: await deleteWith(credential, { id: String(id), label: String(label), accountId: String(accountId) }), label };
    } catch (error) {
      if (!refused(error)) break;
    }
  }
  return { deleted: false, label };
}

// When Silo's answer to a creation was lost, the key may still exist. Its label is unique, so look for it.
async function removeUnconfirmedKey(servers, credential, { label, accountId }) {
  try {
    const { items } = await fetchSiloPaged(credential.baseUrl, credential.key, { path: KEYS_PATH, lane: "interactive" });
    const orphan = items.find((entry) => entry?.label === label && String(entry?.user_id ?? "") === accountId);
    return orphan ? (await deleteSiloMemberKey(servers, { id: orphan.id, label, accountId })).deleted : true;
  } catch {
    return false;
  }
}

// Creates a Full access key for one Silo account. Returns { id, label, accountId, key }.
export async function createSiloMemberKey(servers, { accountId, username }) {
  const label = siloKeyLabel(username);
  for (const credential of adminCredentials(servers)) {
    let created;
    try {
      created = await siloRequestJson(credential.baseUrl, KEYS_PATH, credential.key, { method: "POST", lane: "interactive", body: { label, user_id: accountId } });
    } catch (error) {
      if (refused(error)) continue;
      const rejected = error?.status >= 400 && error?.status < 500;
      const clean = rejected || await removeUnconfirmedKey(servers, credential, { label, accountId });
      throw keyFailure(`Silo could not create a key for this person${error?.status ? ` (HTTP ${error.status})` : ""}. Try again, or paste a key instead.${clean ? "" : keyLeftBehind(label)}`, 409, "SILO_KEY_CREATE_FAILED");
    }
    const id = String(created?.id ?? "");
    const key = String(created?.key || "").trim();
    if (id && key && String(created?.user_id ?? "") === accountId) return { id, label, accountId, key };
    const clean = await removeUnconfirmedKey(servers, credential, { label, accountId });
    throw keyFailure(`Silo did not return a usable key for this person. Paste a key instead.${clean ? "" : keyLeftBehind(label)}`, 409, "SILO_KEY_CREATE_FAILED");
  }
  throw keyFailure("Silo does not let your own key create keys for other people. Paste a key for this person instead. To skip this next time, reconnect your Silo server in Plekt with a Full access key from a Silo admin account.", 409, "SILO_KEY_CREATE_REFUSED");
}

export function keyLeftBehind(label) {
  return ` Plekt could not delete the key "${label}" from Silo. Delete it there under Admin → Sign-in & Security → API Keys.`;
}
