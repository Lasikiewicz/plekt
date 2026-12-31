// Local authentication client. Calls the self-hosted /api/login, /api/logout,
// and /api/auth/status endpoints. The browser holds an HttpOnly session cookie
// (sent automatically on same-origin requests); the API key is fetched from
// /api/auth/apikey after login and kept in memory only for display/copy flows.
// Normal browser API calls use the HttpOnly same-origin session cookie.

let cachedToken = "";
let cachedWebhookToken = "";
let cachedWebhookPath = "/api/webhook";
let cachedUser = null;

// Fired on document after the webhook secret is rotated.
export const WEBHOOK_SECRET_CHANGED_EVENT = "plekt:webhook-secret-changed";

function userFrom(username) {
  const name = username || "admin";
  return { email: name, uid: name, username: name };
}

function setSession(username) {
  cachedUser = userFrom(username);
}

function clearSession() {
  cachedUser = null;
  cachedToken = "";
  cachedWebhookToken = "";
  cachedWebhookPath = "/api/webhook";
}

function applyTenantStatusFlags(data = {}) {
  const isAdminSession = data.role === "admin";
  const isAdminOnNonAdminTenant = isAdminSession && data.supervisedView === true;
  const isNonAdminUser = data.role === "user" || isAdminOnNonAdminTenant;
  const isElevatedAdmin = isAdminSession && data.elevatedAdmin === true;
  document.documentElement.classList.toggle("admin-session", isAdminSession);
  document.documentElement.classList.toggle("supervised-child", isAdminOnNonAdminTenant);
  document.documentElement.classList.toggle("non-admin-user", isNonAdminUser);
  document.documentElement.classList.toggle("elevated-admin", isElevatedAdmin);
  // A signed-in non-admin user (not an administrator's Open view) gets the
  // minimal Settings, lands on the Dashboard and never sees the setup wizard.
  document.documentElement.classList.toggle("user-role-session", data.role === "user");
  document.documentElement.classList.toggle("own-webhook-user", data.role === "user" && data.needsOwnWebhook === true);
  // Shared backup destinations: status-only for anyone but the install admin,
  // and no full encrypted backups while a user's data is open.
  document.documentElement.classList.toggle("backup-status-only", data.authenticated === true && data.installAdmin !== true);
  document.documentElement.classList.toggle("backup-tenant-view", data.nonAdminTenant === true);
  const selfServicePasswordForm = document.querySelector("#userPasswordForm");
  if (selfServicePasswordForm) selfServicePasswordForm.hidden = !(isNonAdminUser || isElevatedAdmin);
  if (typeof data.webhookPath === "string" && data.webhookPath.startsWith("/")) {
    cachedWebhookPath = data.webhookPath;
  } else {
    cachedWebhookPath = "/api/webhook";
  }
}

// Fetches the admin API key from the server and caches it. Called after any
// successful authentication so buildAuthHeaders() always has a key to use.
async function fetchAndCacheApiKey() {
  try {
    const res = await fetch("/api/auth/apikey", { credentials: "same-origin" });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    if (data.apiKey) {
      cachedToken = data.apiKey;
    }
  } catch { /* network error - session cookie covers same-origin requests */ }
}

async function fetchAndCacheWebhookToken() {
  try {
    const res = await fetch("/api/auth/webhook-secret", { credentials: "same-origin" });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    if (data.webhookToken) cachedWebhookToken = data.webhookToken;
  } catch { /* best-effort */ }
}

export function readStoredAdminToken(_keys, fallback = "") {
  return cachedToken || fallback || "";
}

export function isUserRoleSession() {
  return typeof document !== "undefined" && document.documentElement?.classList.contains("user-role-session") === true;
}

export function currentUser() {
  return cachedUser;
}

export function getWebhookToken() {
  return cachedWebhookToken;
}

export function getWebhookPath() {
  return cachedWebhookPath || "/api/webhook";
}

// Called once at startup. Resolves the current auth state from the session
// cookie and invokes the callback with (user, token) or (null, "").
export function onAuthChange(callback) {
  (async () => {
    try {
      const res = await fetch("/api/auth/status", { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      applyTenantStatusFlags(data);
      if (data.authenticated) {
        setSession(data.username);
        // Which dashboard is open (an admin can view an added user's), so
        // per-user browser caches never show one user's data on another's.
        cachedUser.activeUser = String(data.activeUser || "");
        // The API key stays on the critical path because request headers use it.
        // The webhook token only feeds Settings and help panels, so it loads in
        // the background instead of delaying the first paint.
        fetchAndCacheWebhookToken();
        await fetchAndCacheApiKey();
        callback(cachedUser, "session", data.mustChangePassword === true, false);
      } else {
        clearSession();
        callback(null, "", false, data.claimRequired === true);
      }
    } catch {
      clearSession();
      callback(null, "", false, false);
    }
  })();
  return () => {};
}

// Which account is open, after signing in without a page load.
async function readOpenAccount() {
  try {
    const statusRes = await fetch("/api/auth/status", { credentials: "same-origin" });
    const statusData = await statusRes.json().catch(() => ({}));
    if (cachedUser) cachedUser.activeUser = String(statusData.activeUser || "").trim();
    applyTenantStatusFlags(statusData);
  } catch { /* best-effort */ }
}

export async function signInAdmin(username, password, remember = false) {
  const res = await fetch("/api/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: String(username || "").trim(), password: String(password || ""), remember }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Invalid username or password");
  }
  setSession(data.username);
  await readOpenAccount();
  await Promise.all([fetchAndCacheApiKey(), fetchAndCacheWebhookToken()]);
  return { user: cachedUser, token: "session" };
}

// One-time administrator account claim for a pristine install. Reuses the
// session established by /api/auth/claim exactly like signInAdmin does.
export async function claimAdminAccount(username, password, confirmPassword) {
  const res = await fetch("/api/auth/claim", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: String(username || "").trim(), password: String(password || ""), confirmPassword: String(confirmPassword || "") }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || "Could not claim this instance");
    error.code = data.code || "";
    throw error;
  }
  setSession(data.username);
  await Promise.all([readOpenAccount(), fetchAndCacheApiKey(), fetchAndCacheWebhookToken()]);
  return { user: cachedUser, token: "session" };
}

export async function signOutAdmin() {
  try {
    await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
  } catch {
    /* best-effort */
  }
  clearSession();
}

export async function updateAdminCredentials({ username, currentPassword, newPassword }) {
  const res = await fetch("/api/auth/credentials", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, currentPassword, newPassword }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Login update failed");
  const { activeUser = "" } = cachedUser || {};
  setSession(data.username);
  cachedUser.activeUser = activeUser;
  await fetchAndCacheApiKey();
  return { user: cachedUser, token: "session" };
}

export async function rotateWebhookSecret() {
  const res = await fetch("/api/auth/webhook-secret", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to rotate webhook secret");
  if (data.webhookToken) cachedWebhookToken = data.webhookToken;
  // One secret serves every server: each Media Servers card refreshes its URL and secret.
  if (typeof document !== "undefined") document.dispatchEvent(new CustomEvent(WEBHOOK_SECRET_CHANGED_EVENT));
  return data.webhookToken || "";
}

export function buildAuthHeaders(token) {
  const headers = { "Content-Type": "application/json" };
  const key = token && token !== "session" ? token : "";
  if (key) headers["X-Api-Key"] = key;
  return headers;
}

export function buildNowPlayingUrl(origin) {
  return new URL("/api/now-playing", origin);
}

export function scrubTokenFromLocation() {
  const search = String(window.location.search || "");
  const hash = String(window.location.hash || "");
  const hasAuthParams = /(?:[?&#](?:adminToken|username|token|api_key)=)|(?:^#(?:adminToken|username|token|api_key)=)/i.test(`${search}${hash}`);

  if (hasAuthParams) {
    window.history.replaceState({}, document.title, window.location.pathname);
  }
}
