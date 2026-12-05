// Reaching one Plex server from its plex.tv resource entry: identity check with
// the server's own access token and its video library list. Shared by the Plex
// sign-in dialog (routes/mediaAuth.js), the shares list in Configure
// (routes/plexShares.js) and administrator User Setup.
import { assertSafeOutboundUrl, fetchWithTimeout } from "./outbound.js";
import { discoverProviderLibraries } from "./librarySelection.js";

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
