import { fetchWithTimeout, sameServerUrl } from "./outbound.js";
import { getValidPlexServerToken } from "./plexTokenManager.js";
import { failoverPlexBaseUrl } from "./plexConnectionFailover.js";

const NON_FAILOVER_CODES = new Set([
  "OUTBOUND_INVALID_URL",
  "OUTBOUND_UNSUPPORTED_SCHEME",
  "OUTBOUND_CREDENTIALS",
  "OUTBOUND_REDIRECT_BODY",
  "OUTBOUND_METADATA",
  "OUTBOUND_REDIRECT_LIMIT",
  "OUTBOUND_DEMO_DISABLED",
]);

export function plexRequestHeaders(config = {}, accept = "application/json") {
  const headers = { Accept: accept, "X-Plex-Token": String(config.token || "") };
  if (config.clientIdentifier) headers["X-Plex-Client-Identifier"] = String(config.clientIdentifier);
  return headers;
}

function managedConnection(config = {}) {
  return Boolean(config.connectionId && ["plex_jwt", "plex_managed_jwt"].includes(config.authKind));
}

function isTransportFailure(error) {
  if (!error) return false;
  const code = String(error.code || "").trim().toUpperCase();
  if (NON_FAILOVER_CODES.has(code)) return false;
  if (code === "UPSTREAM_TIMEOUT" || code === "UPSTREAM_REQUEST_FAILED") return true;
  if (error.name === "AbortError") return false;
  const status = Number(error.status || 0);
  if (status >= 400 && status < 500) return false;
  return true;
}

function rewriteRequestUrlOrigin(url, oldBaseUrl, newBaseUrl) {
  const oldBase = String(oldBaseUrl || "").trim().replace(/\/+$/, "");
  const nextBase = String(newBaseUrl || "").trim().replace(/\/+$/, "");
  const rawUrl = String(url);
  if (oldBase && rawUrl.startsWith(oldBase)) {
    const suffix = rawUrl.slice(oldBase.length);
    return url instanceof URL ? new URL(`${nextBase}${suffix}`) : `${nextBase}${suffix}`;
  }
  const parsed = new URL(rawUrl);
  const nextParsed = new URL(nextBase);
  parsed.protocol = nextParsed.protocol;
  parsed.hostname = nextParsed.hostname;
  parsed.port = nextParsed.port;
  return url instanceof URL ? parsed : parsed.toString();
}

export async function fetchPlexWithRefresh(
  config,
  url,
  options = {},
  timeoutMs = undefined,
  {
    fetchImpl = fetchWithTimeout,
    refreshToken = getValidPlexServerToken,
    failoverBaseUrl = failoverPlexBaseUrl,
    maxFailoverAttempts = 2,
  } = {},
) {
  // Claimed before the write: Plex can report the mark while it is in flight.
  // Loaded here so that reading from Plex does not open the database.
  const target = new URL(String(url), "http://plex.invalid");
  let releaseClaim = null;
  if (target.pathname.endsWith("/:/scrobble")) {
    const { claimPlexPersonalEcho } = await import("./plexPersonalEcho.js");
    releaseClaim = await claimPlexPersonalEcho(target.searchParams.get("key"), config?.connectionId);
  }
  // A refused mark leaves nothing to echo. Without an answer, or after a gateway timeout, Plex may still have made it.
  const answered = async (response) => {
    if (response.status >= 400 && ![408, 502, 504].includes(response.status)) await releaseClaim?.();
    return response;
  };
  let currentUrl = url;
  let currentBaseUrl = String(config?.baseUrl || "").trim().replace(/\/+$/, "");
  const request = (targetUrl, token) => fetchImpl(targetUrl, {
    ...options,
    headers: { ...plexRequestHeaders({ ...config, token }, options.headers?.Accept || options.headers?.accept || "application/json"), ...(options.headers || {}), "X-Plex-Token": token },
  }, timeoutMs);

  let response;
  try {
    response = await request(currentUrl, config.token);
  } catch (error) {
    if (!isTransportFailure(error) || !config?.connectionId || !currentBaseUrl || typeof failoverBaseUrl !== "function") {
      throw error;
    }
    const maxAttempts = Math.max(1, Math.min(2, Number(maxFailoverAttempts) || 2));
    let lastError = error;
    let recovered = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const nextBaseUrl = await failoverBaseUrl(config, currentBaseUrl, { fetchImpl }).catch(() => null);
      if (!nextBaseUrl || sameServerUrl(nextBaseUrl, currentBaseUrl)) break;
      currentUrl = rewriteRequestUrlOrigin(currentUrl, currentBaseUrl, nextBaseUrl);
      currentBaseUrl = String(nextBaseUrl).trim().replace(/\/+$/, "");
      config.baseUrl = currentBaseUrl;
      try {
        response = await request(currentUrl, config.token);
        recovered = true;
        break;
      } catch (retryError) {
        lastError = retryError;
        if (!isTransportFailure(retryError)) break;
      }
    }
    if (!recovered) throw lastError;
  }

  if (response.status !== 401 || !managedConnection(config)) return answered(response);
  const token = await refreshToken({ connectionId: config.connectionId, force: true });
  config.token = token;
  response = await request(currentUrl, token);
  return answered(response);
}
