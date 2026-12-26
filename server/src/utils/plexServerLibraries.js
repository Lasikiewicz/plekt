// Reaching one Plex server from its plex.tv resource entry: identity check with
// the server's own access token and its video library list. Shared by the Plex
// sign-in dialog (routes/mediaAuth.js), the shares list in Configure
// (routes/plexShares.js) and administrator User Setup.
import { assertSafeOutboundUrl, fetchWithTimeout } from "./outbound.js";
import { discoverProviderLibraries } from "./librarySelection.js";
import { plexClientHeaders } from "./plexAuth.js";

export async function plexAccount(device, token) {
  const response = await fetchWithTimeout("https://plex.tv/api/v2/user", { headers: plexClientHeaders(device, { token }) });
  if (!response.ok) throw Object.assign(new Error(`Plex account verification failed with HTTP ${response.status}`), { status: 502 });
  const body = await response.json();
  const id = String(body.id || body.uuid || "");
  if (!id) throw new Error("Plex account response did not contain a stable user ID");
  return { id, username: String(body.username || body.friendlyName || body.title || "") };
}

export async function plexResources(device, token) {
  const response = await fetchWithTimeout("https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1", { headers: plexClientHeaders(device, { token }) });
  if (!response.ok) throw Object.assign(new Error(`Plex server discovery failed with HTTP ${response.status}`), { status: 502 });
  const body = await response.json();
  const resources = Array.isArray(body) ? body : body?.MediaContainer?.Device || [];
  return resources.filter((item) => item.product === "Plex Media Server" || String(item.provides || "").split(",").includes("server"));
}

export function plexResourceId(server) {
  return String(server?.clientIdentifier || server?.machineIdentifier || "").trim();
}

export function plexServerCredential(server, accountToken) {
  return String(server?.accessToken || server?.access_token || accountToken);
}

function connectionUris(server) {
  const connections = server.connections || server.Connection || [];
  return connections.map((item) => String(item.uri || "")).filter(Boolean).sort((a, b) => {
    const rank = (uri) => (uri.startsWith("https:") ? 0 : 1);
    return rank(a) - rank(b);
  });
}

export async function verifyPlexServer(server, token) {
  const expected = plexResourceId(server);
  let lastError = new Error("Plex server has no usable connection URI");
  for (const uri of connectionUris(server)) {
    try {
      const baseUrl = assertSafeOutboundUrl(uri, { label: "Plex server URL" }).toString().replace(/\/$/, "");
      const response = await fetchWithTimeout(`${baseUrl}/identity`, { headers: { Accept: "application/json", "X-Plex-Token": token } });
      if (!response.ok) { lastError = new Error(`Plex identity check failed with HTTP ${response.status}`); continue; }
      const body = await response.json();
      const actual = String(body?.MediaContainer?.machineIdentifier || body?.machineIdentifier || "");
      if (actual !== expected) { lastError = new Error("Plex server identity did not match the selected machine"); continue; }
      return { baseUrl, serverId: actual, serverName: String(server.name || "Plex Media Server") };
    } catch (error) { lastError = error; }
  }
  throw lastError;
}

export function plexLibraryConfig(verified, token) {
  return { baseUrl: verified.baseUrl, token, serverId: verified.serverId, serverName: verified.serverName };
}

// Verifies the server and lists its video libraries. Never throws: an
// unreachable server returns an error message so the other servers still load.
export async function discoverPlexResourceLibraries(server, accountToken) {
  const token = plexServerCredential(server, accountToken);
  try {
    const verified = await verifyPlexServer(server, token);
    const discovered = await discoverProviderLibraries("plex", plexLibraryConfig(verified, token), { lane: "interactive" });
    return { verified, serverCredential: token, serverId: discovered.serverId, libraries: discovered.libraries, error: "" };
  } catch (error) {
    return { verified: null, serverCredential: token, serverId: "", libraries: [], error: `Could not reach this server: ${error?.message || "connection failed"}` };
  }
}
