import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";

// Callbacks injected by app.js at startup.
export let _setMessage = () => {};
export let _clearDerivedUiCaches = () => {};
export let _renderImmersiveShowModal = async () => {};
export let _openShowImmersiveModalByTmdbId = async () => {};
export let _openShowImmersiveModalByTvdbId = async () => {};
export let _navigateTo = () => {};
export let _openConfirmDialog = async () => false;
export let _loadHistory = async () => {};
export let _loadPersonalMedia = async () => {};
export let _renderExplorer = () => {};

export function initEditDialogs(callbacks) {
  if (callbacks.setMessage) _setMessage = callbacks.setMessage;
  if (callbacks.clearDerivedUiCaches) _clearDerivedUiCaches = callbacks.clearDerivedUiCaches;
  if (callbacks.renderImmersiveShowModal) _renderImmersiveShowModal = callbacks.renderImmersiveShowModal;
  if (callbacks.openShowImmersiveModalByTmdbId) _openShowImmersiveModalByTmdbId = callbacks.openShowImmersiveModalByTmdbId;
  if (callbacks.openShowImmersiveModalByTvdbId) _openShowImmersiveModalByTvdbId = callbacks.openShowImmersiveModalByTvdbId;
  if (callbacks.navigateTo) _navigateTo = callbacks.navigateTo;
  if (callbacks.openConfirmDialog) _openConfirmDialog = callbacks.openConfirmDialog;
  if (callbacks.loadHistory) _loadHistory = callbacks.loadHistory;
  if (callbacks.loadPersonalMedia) _loadPersonalMedia = callbacks.loadPersonalMedia;
  if (callbacks.renderExplorer) _renderExplorer = callbacks.renderExplorer;
}

export function authHeaders() {
  return buildAuthHeaders(state.token);
}

// ── Core API helper ────────────────────────────────────────────────────────

// `media_key` is optional and identifies the same media across a row being
// replaced. A record can be superseded between the moment a caller reads an id
// and the moment it saves (an unwatch event rewrites the row), and the key
// outlives the id, so the server can still find what the caller meant.
export async function apiUpdateWatch(id, fields, mediaKey = "") {
  const res = await fetch("/api/update-watch", {
    method: "PATCH",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ id, ...(mediaKey ? { media_key: mediaKey } : {}), ...fields }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}
