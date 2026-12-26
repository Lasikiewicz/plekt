// The three routes the Companion extension calls. Both routing layers and the
// dispatcher ask here, so they always agree on which requests ignore cookies,
// skip the cross-site check and use the small body limit. Token management
// (companion-tokens) is an ordinary signed-in route and is not listed.
export const COMPANION_BODY_LIMIT_BYTES = 256 * 1024;

const COMPANION_ROUTES = new Set(["companion/watches", "companion/first-sync", "companion/status"]);

export function isCompanionRoute(routePath) {
  return COMPANION_ROUTES.has(String(routePath || ""));
}

// Takes "/api/..." paths only. A /u/<name> prefix is resolved by the caller.
export function isCompanionApiPath(apiPath) {
  const path = String(apiPath || "");
  return path.startsWith("/api/") && isCompanionRoute(path.slice(5));
}
