// Connection checks on the page: saving details that are checked first, "Save anyway" when
// the check fails, and the "Not working" state of details saved that way.
import { state } from "./state.js?v=2.8.0.0.13";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.13";

const authHeaders = () => buildAuthHeaders(state.token);

/** Saves settings. A failed check throws an error with canSaveAnyway, and nothing was saved. */
export async function saveCheckedConfig(payload, { saveAnyway = false } = {}) {
  const response = await fetch("/api/config", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, connectionCheck: saveAnyway ? "save_anyway" : "required" }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = Array.isArray(body.details) && body.details.length ? `: ${body.details.join("; ")}` : "";
    throw new Error(`${body.error || `Save failed with ${response.status}`}${detail}`);
  }
  if (body.saved === false) {
    throw Object.assign(new Error(`Not saved. ${body.check?.error || "The connection check failed."}`), { canSaveAnyway: true });
  }
  return body;
}

/** True when the saved details failed their last check. */
export const notWorking = (section) => section?.check?.ok === false;

/** The status word for a saved service: "Not working" replaces "Configured", never joins it. */
export function serviceStatus(section, fallback = "Not configured") {
  if (!section?.configured) return fallback;
  return notWorking(section) ? "Not working" : "Configured";
}

/** Shows a test of the saved details on the page without reloading the settings. */
export function rememberResult(provider, body) {
  const check = body.ok ? { ok: true } : { ok: false, code: body.code, error: body.error };
  const config = state.savedConfig || {};
  if (config[provider]) config[provider].check = check;
  // The server starts requests for matched users again after a good test.
  if (provider === "seerr" && body.ok && config.seerr) config.seerr.proxyProblem = null;
  if (config.connections?.[`legacy:${provider}`]) config.connections[`legacy:${provider}`].check = check;
}

async function postTest(path, payload) {
  const response = await fetch(path, { method: "POST", headers: authHeaders(), body: JSON.stringify(payload) });
  return { response, body: await response.json().catch(() => ({})) };
}

export async function testConnectionById(provider, connectionId, overrides = {}, { onProfiles, onVerified } = {}) {
  const account = connectionId && !connectionId.startsWith("legacy:");
  const { response, body } = await postTest("/api/test-connection", {
    type: provider,
    provider,
    ...(account ? { connectionId } : {}),
    ...overrides,
  });
  // A blank key means the saved details were tested, so the result is theirs.
  if (response.ok && !account && !overrides.token && provider !== "silo") rememberResult(provider, body);
  if (!response.ok || !body.ok) throw new Error(body.error || "Connection failed.");
  if (provider !== "silo") return `✔ ${body.detail || "Connection checked"}`;
  if (body.needsProfileSelection && Array.isArray(body.profiles)) {
    onProfiles?.(body.profiles);
    return `✔ ${body.detail || "Key accepted. Choose your Silo profile, then click Connect Silo."}`;
  }
  onVerified?.(body);
  const parts = [
    body.serverName || "Silo",
    body.profileName ? `profile ${body.profileName}` : "",
    body.serverVersion ? `v${body.serverVersion}` : "",
    body.hasMonitoringKey
      ? (body.monitoringOk === false ? "monitoring key check failed" : (body.monitoringViaPrimaryKey ? "monitoring included via API key" : "monitoring key OK"))
      : "no monitoring key",
  ].filter(Boolean);
  const wbNote = body.writebackAutoAvailable === true
    ? " · webhook will be set up for you"
    : body.writebackAutoAvailable === false && body.writebackCheckReason === "forbidden"
      ? " · this key can't create the webhook for you"
      : "";
  return `✔ ${body.detail || parts.join(" · ")}${wbNote}`;
}

export async function testPlexNotificationsById(connectionId) {
  const { response, body } = await postTest("/api/test-plex-notifications", connectionId && !connectionId.startsWith("legacy:") ? { connectionId } : {});
  if (response.ok && body.ok) {
    return `✔ ${body.detail || "Plex WebSocket notifications reachable"}${body.elapsedMs ? ` in ${body.elapsedMs}ms` : ""}`;
  }
  throw new Error(body.error || `Plex notification test failed (HTTP ${response.status})`);
}
