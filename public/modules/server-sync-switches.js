// Two switches in a media server's settings: Fast Local-Network Sync (every server) and Mirror (each app's
// main server only). Mirror can hide titles, so switching it on shows a preview first. A Mirror saved as on
// that was never previewed does nothing and waits for that preview.

import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { escapeHtml, openConfirmDialog } from "./utils.js?v=2.8.0.0.12";
import { formatServerLabel, providerDisplayName } from "./server-disambiguation.js?v=2.8.0.0.12";

export function fastLocalOn(conn, config = {}) {
  if (typeof conn.pacing?.fastLocal === "boolean") return conn.pacing.fastLocal;
  return (conn.pacing?.profile || config.pacing?.profile) === "fast";
}

/** Sends the switch only when it was changed, so another save never overrides the app-wide pacing. */
export function fastLocalPatch(input) {
  if (!input || input.checked === input.defaultChecked) return {};
  return { pacing: { profile: input.checked ? "fast" : null, fastLocal: Boolean(input.checked) } };
}

/** Null when this server has no Mirror switch: Plekt sends Up Next only to the main server of each app. */
export function mirrorState(conn, config = state.savedConfig || {}) {
  if (!["plex", "emby", "jellyfin"].includes(conn?.provider) || conn.linkedViaAdmin) return null;
  const main = config.upNextMirrors?.[conn.provider];
  if (main ? main.connectionId !== conn.connectionId : !conn.isPrimary) return null;
  return { on: main ? main.on : (conn.upNextMirror ?? config.upNextSync?.mirror?.[conn.provider] === true), waiting: Boolean(main?.waiting) };
}

const mirrorTitle = (provider) => (provider === "jellyfin"
  ? "Mirror Jellyfin Next Up (order only)"
  : `Mirror ${providerDisplayName(provider)} Continue Watching`);

export function renderMirrorSwitch(conn, config) {
  const mirror = mirrorState(conn, config);
  if (!mirror) return "";
  const app = escapeHtml(providerDisplayName(conn.provider));
  return `
    <label class="settings-modal-field settings-modal-field--checkbox">
      <span class="settings-modal-field-label">
        <span class="settings-modal-field-title">${escapeHtml(mirrorTitle(conn.provider))}</span>
        <span class="settings-field-help">${conn.provider === "jellyfin" ? "Aligns Jellyfin Next Up display order with Plekt without hiding items or altering genuine resumes." : `Aligns ${app} Continue Watching display order with Plekt and can hide dismissed, dropped, or finished items without altering genuine resumes.`} You see a preview before it is turned on.</span>
      </span>
      <span class="settings-modal-field-control">
        <input type="checkbox" data-editor-field="upNextMirror" ${mirror.on ? "checked" : ""} />
      </span>
    </label>
    ${mirror.waiting ? `<p class="settings-field-help" data-mirror-waiting>Mirror is on, but it changes nothing on this server until you accept its preview. <button type="button" class="link-button" data-mirror-preview>Preview and accept</button></p>` : ""}`;
}

/**
 * Shows what Mirror would do now. Resolves to the token of an accepted preview, or "" when it was declined.
 * `host` is an element of the editor; once that was closed there is nothing left to answer, so no dialog opens.
 */
async function acceptMirrorPreview(conn, { waiting, sessionKey, host }) {
  const session = sessionKey();
  const server = formatServerLabel(state.savedConfig || {}, conn);
  const rail = conn.provider === "jellyfin" ? "Next Up" : "Continue Watching";
  const response = await fetch("/api/up-next/sync", {
    method: "POST",
    headers: buildAuthHeaders(state.token),
    body: JSON.stringify({ previewMirror: conn.provider }),
  });
  const preview = await response.json().catch(() => ({}));
  if (sessionKey() !== session) throw new Error("The account changed. Review these settings again.");
  if (!response.ok) throw new Error(preview.error || "The preview could not be loaded.");
  if (!preview.complete) throw new Error(`Plekt could not read ${rail} on ${server}, so there is nothing to preview. Check that the server is online, then try again.`);
  if (host?.isConnected === false) throw new Error("The settings were closed before the preview was ready.");
  const hides = preview.hides.map(({ title, reason }) => `${title} (${reason})`).join(", ");
  const accepted = await openConfirmDialog({
    title: mirrorTitle(conn.provider),
    body: preview.order.length
      ? `Order on ${server}: ${preview.order.join(", ")}.`
      : `No episode now in ${rail} on ${server} can be reordered.`,
    note: conn.provider === "jellyfin"
      ? "Nothing is hidden on Jellyfin. The order keeps following Plekt after you accept."
      : `Hidden now: ${hides || "nothing"}. After you accept, the order keeps following Plekt, and titles you dismiss, drop or finish are hidden too. A hidden title can return when it is played again.`,
    confirmLabel: "Turn on Mirror",
    cancelLabel: waiting ? "Not now" : "Keep Mirror off",
  });
  if (sessionKey() !== session) throw new Error("The account changed. Review these settings again.");
  return accepted === true ? preview.token : "";
}

/**
 * The Mirror part of a settings save: `connection` goes into this server's patch and `root` beside it.
 * `problem` says why the preview could not be shown; the other settings can still be saved.
 */
export async function mirrorSavePatch(input, conn, { sessionKey }) {
  const mirror = input && mirrorState(conn);
  if (!mirror) return {};
  if (!input.checked) return mirror.on ? { connection: { upNextMirror: false } } : {};
  if (mirror.on && !mirror.waiting) return {};
  const session = sessionKey();
  try {
    const token = await acceptMirrorPreview(conn, { waiting: mirror.waiting, sessionKey, host: input });
    return token ? { connection: { upNextMirror: true }, root: { upNextMirrorPreview: { [conn.provider]: token } } } : {};
  } catch (error) {
    if (sessionKey() !== session) throw error;
    const reason = error?.message || "The preview could not be loaded.";
    return { problem: mirror.waiting ? `Mirror still waits for its preview. ${reason}` : `Mirror was not turned on. ${reason}` };
  }
}

/** The "Preview and accept" button beside a waiting switch. It saves only Mirror. */
export function bindMirrorPreview(root, conn, { sessionKey, setStatus, setBusy }) {
  const button = root.querySelector("[data-mirror-preview]");
  const input = root.querySelector('[data-editor-field="upNextMirror"]');
  button?.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Loading the Mirror preview…");
    try {
      const token = await acceptMirrorPreview(conn, { waiting: true, sessionKey, host: root });
      if (!token) return setStatus("Mirror still waits for its preview.");
      const response = await fetch("/api/config", {
        method: "POST",
        headers: buildAuthHeaders(state.token),
        body: JSON.stringify({
          connections: { [conn.connectionId]: { provider: conn.provider, upNextMirror: true } },
          upNextMirrorPreview: { [conn.provider]: token },
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Mirror could not be saved.");
      if (body.config) state.savedConfig = body.config;
      if (input) input.checked = true;
      root.querySelector("[data-mirror-waiting]")?.remove();
      setStatus("Mirror is on.", "success");
    } catch (error) {
      setStatus(error?.message || "The preview could not be loaded.", "error");
    } finally {
      setBusy(false);
    }
  });
}
