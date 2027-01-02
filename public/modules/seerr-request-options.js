// What the request dialogs have in common: the frame, how many requests are left, and the choices under Advanced.
// Which account may choose is decided by the server. What is hidden here is refused there as well.
import { state } from "./state.js?v=2.8.0.0.12";
import { buildAuthHeaders } from "./auth.js?v=2.8.0.0.12";
import { escapeAttribute, escapeHtml, trapDialogKey } from "./utils.js?v=2.8.0.0.12";
import { applySeerrAccess, seerrPageFields } from "./seerr-capabilities.js?v=2.8.0.0.12";

const OUTDATED = "Another account or Seerr connection is open now. Close this and try again.";
const UNREACHED = "Plekt did not answer. Try again in a moment.";

/** Asks one of the /api/seerr/ pages about a title. An answer about an earlier account or connection never counts. */
async function ask(route, target) {
  const page = seerrPageFields();
  const query = new URLSearchParams({ ...page, mediaType: target.mediaType, mediaId: target.mediaId, is4k: Boolean(target.is4k), ...(target.serverId === undefined ? {} : { serverId: target.serverId }) });
  let body = null;
  try {
    const response = await fetch(`/api/seerr/${route}?${query}`, { headers: buildAuthHeaders(state.token) });
    body = await response.json();
  } catch { /* said below */ }
  if (page.connection !== state.seerrConnection) return { ok: false, outdated: true, error: OUTDATED };
  if (body?.seerr && body.seerr.connection !== page.connection) {
    applySeerrAccess(body.seerr);
    return { ok: false, outdated: true, error: body.error || OUTDATED };
  }
  return body?.ok ? body : { ok: false, outdated: body?.code === "stale_page", error: body?.error || UNREACHED };
}

/** `{ quota, specials, canChoose, servers }`, or a failure with its `error`. */
export const loadRequestOptions = (target) => ask("request-options", target);

/** Says how many requests the account has left, or nothing when it has no limit. A show counts by season. */
export function quotaText({ known, limit, remaining, days } = {}, mediaType) {
  if (!known) return "Plekt could not read how many requests are left.";
  if (!limit) return "";
  const who = state.seerrActsFor ? `${state.seerrActsFor} has` : "You have";
  return `${who} ${remaining} of ${limit} ${mediaType === "tv" ? "season" : "movie"} requests left${days ? ` (limit per ${days === 1 ? "day" : `${days} days`})` : ""}.`;
}

// ── The frame ──────────────────────────────────────────────────────────────

const isShown = (element) => element.checkVisibility?.() !== false;
// Not every dialog says that it is one, and some are always there but hidden.
const openDialogs = () => [...document.querySelectorAll('.edit-dialog-overlay, [aria-modal="true"], dialog[open]')].filter(isShown);

/** A selector for where a request button is. The place can be drawn anew, and a season has it once for wide and once for narrow pages. */
function placeSelector(button) {
  const name = (selector, attribute) => { const value = button?.closest?.(selector)?.getAttribute(attribute); return value ? `[${attribute}="${value}"]` : ""; };
  const title = name("#seerrRequestContainer", "data-tmdb-id");
  return name("[data-request-place]", "data-request-place") || name("[data-watchlist-request]", "data-watchlist-request") || (title && `#seerrRequestContainer${title}`);
}

/**
 * Remembers where a button was pressed. What it returns says whether the user has gone to another page or opened a
 * dialog since: no dialog of ours may open over that. The address alone does not tell, as a show page rewrites its own.
 */
export function rememberPlace(button) {
  const path = window.location.pathname;
  const place = placeSelector(button);
  const before = openDialogs();
  const isHere = () => window.location.pathname === path || Boolean(place && [...document.querySelectorAll(place)].some(isShown));
  return () => !isHere() || openDialogs().some((dialog) => !before.includes(dialog));
}

/** Remembers which button in which place has the focus. What it returns puts it back there when the place was drawn anew, without scrolling: the user may have moved on. */
export function rememberFocus(button) {
  const place = placeSelector(button);
  const label = button?.textContent?.trim();
  return () => {
    if (button?.isConnected && !button.disabled && isShown(button)) { button.focus?.({ preventScroll: true }); return; }
    const found = place ? [...document.querySelectorAll(place)] : [];
    const shown = found.find(isShown);
    // Some places are the button itself.
    if (shown?.matches("button:not(:disabled)")) { shown.focus({ preventScroll: true }); return; }
    const home = shown?.closest(".shared-media-card") || shown;
    // Only the same button counts: Enter on another one, such as the one for 4K, would ask for something else.
    const target = [...home?.querySelectorAll(".seerr-request-btn:not(:disabled)") || []].find((other) => other.textContent.trim() === label)
      || home?.querySelector(".shared-media-card-title")
      // On a narrow page the buttons of a season are in a menu, which is closed when the page is drawn anew.
      || found.map((element) => element.closest("details")?.querySelector("summary")).find((summary) => !home && summary && isShown(summary));
    if (!target) home?.setAttribute("tabindex", "-1");
    (target || home)?.focus({ preventScroll: true });
  };
}

/** Opens a request dialog, in place of an earlier one. `isCurrent` is false once the page uses another account or connection than when it opened. */
export function openRequestDialog({ heading, introHtml, bodyHtml = "", actionsHtml = "", submitLabel, opener = null }) {
  document.querySelectorAll(".seerr-request-overlay").forEach((element) => element.remove());
  const connection = state.seerrConnection;
  const overlay = document.createElement("div");
  overlay.className = "edit-dialog-overlay seerr-request-overlay";
  overlay.innerHTML = `
    <div class="edit-dialog seerr-season-dialog glass-panel" role="dialog" aria-modal="true" aria-labelledby="seerrDialogTitle" tabindex="-1">
      <h3 id="seerrDialogTitle">${escapeHtml(heading)}</h3>
      <p class="muted-copy">${introHtml}</p>
      ${bodyHtml}
      <p class="muted-copy seerr-quota-line" hidden></p>
      <div class="seerr-advanced-holder"></div>
      <div class="edit-dialog-actions">
        ${actionsHtml}
        <button class="button-ghost edit-dialog-cancel" type="button">Cancel</button>
        <button class="button-primary seerr-season-submit" type="button" disabled>${escapeHtml(submitLabel)}</button>
      </div>
      <p class="edit-dialog-status" role="status"></p>
    </div>
  `;
  // The button can be drawn anew while the dialog is open, so its place is remembered as well.
  const giveFocusBack = rememberFocus(opener);
  const stopKeys = () => document.removeEventListener("keydown", onKeydown, true);
  const close = () => {
    stopKeys();
    if (!overlay.isConnected) return;
    overlay.remove();
    giveFocusBack();
  };
  function onKeydown(event) {
    // Another dialog can take this one's place without closing it.
    if (overlay.isConnected) trapDialogKey(event, overlay, close);
    else stopKeys();
  }
  overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
  overlay.querySelector(".edit-dialog-cancel").addEventListener("click", close);
  document.addEventListener("keydown", onKeydown, true);
  document.body.appendChild(overlay);
  overlay.querySelector(".edit-dialog").focus?.();

  const message = overlay.querySelector(".edit-dialog-status");
  const quotaLine = overlay.querySelector(".seerr-quota-line");
  return {
    overlay,
    close,
    message,
    submit: overlay.querySelector(".seerr-season-submit"),
    /** False, with the reason shown, when a request from here would go out as somebody else. */
    isCurrent() {
      if (connection === state.seerrConnection) return true;
      message.textContent = OUTDATED;
      return false;
    },
    showQuota(quota, mediaType) {
      quotaLine.textContent = quotaText(quota, mediaType);
      quotaLine.hidden = !quotaLine.textContent;
    },
  };
}

// ── Advanced ───────────────────────────────────────────────────────────────

const selectHtml = (name, label, optionsHtml) => `
  <label class="seerr-advanced-field"><span>${label}</span><select class="field seerr-advanced-${name}">${optionsHtml}</select></label>`;
const optionHtml = (value, label, isDefault) => `<option value="${escapeAttribute(String(value))}"${isDefault ? " selected" : ""}>${escapeHtml(label)}${isDefault ? " (default)" : ""}</option>`;
// A default that Seerr has but its server no longer offers. Seerr is left to deal with it.
const seerrDecides = (hasDefault) => (hasDefault ? "" : '<option value="" selected>Left to Seerr</option>');

function detailsHtml({ profiles, folders, tags, defaults }) {
  return `
    ${selectHtml("profile", "Quality profile", seerrDecides(profiles.some(({ id }) => id === defaults.profileId)) + profiles.map(({ id, name }) => optionHtml(id, name, id === defaults.profileId)).join(""))}
    ${selectHtml("folder", "Root folder", seerrDecides(folders.includes(defaults.folder)) + folders.map((path) => optionHtml(path, path, path === defaults.folder)).join(""))}
    ${tags.length ? `
      <fieldset class="seerr-advanced-tags"><legend>Tags</legend>
        ${defaults.tags ? "" : '<p class="muted-copy">Plekt could not read which tags Seerr adds to this title. Tick any to use those instead.</p>'}
        ${tags.map(({ id, label }) => `<label class="seerr-advanced-tag"><input type="checkbox" class="seerr-advanced-tag-box" value="${id}"${defaults.tags?.includes(id) ? " checked" : ""} /><span>${escapeHtml(label)}</span></label>`).join("")}
      </fieldset>` : ""}`;
}

/**
 * Adds the folded choices to a dialog for an account that has them. They are read from Seerr when they are first
 * unfolded. `read()` gives only what differs from Seerr's defaults, so its own rules still decide the rest.
 */
export function attachAdvanced(dialog, options, target) {
  if (!options?.canChoose) return { read: () => undefined };
  const holder = dialog.overlay.querySelector(".seerr-advanced-holder");
  const { servers = [], serversUnknown } = options;
  const defaultServer = servers.find((server) => server.isDefault);
  holder.innerHTML = `
    <details class="seerr-advanced">
      <summary>Advanced</summary>
      ${serversUnknown ? '<p class="muted-copy">Plekt could not read the choices from Seerr, so its defaults are used.</p>' : `
      <div class="seerr-advanced-body">
        ${servers.length > 1 || !defaultServer ? selectHtml("server", target.mediaType === "tv" ? "Sonarr server" : "Radarr server", seerrDecides(Boolean(defaultServer)) + servers.map((server) => optionHtml(server.id, server.name, server === defaultServer)).join("")) : ""}
        <div class="seerr-advanced-choices" aria-live="polite"></div>
      </div>`}
    </details>`;
  if (serversUnknown) return { read: () => undefined };
  const part = (name) => holder.querySelector(`.seerr-advanced-${name}`);
  const choices = part("choices");
  const serverSelect = servers.length > 1 || !defaultServer ? part("server") : null;
  let serverId = defaultServer ? defaultServer.id : null;
  let loaded = null; // the answer the fields on screen were drawn from
  let latest = 0;

  async function load() {
    const round = latest += 1;
    loaded = null;
    if (serverId === null) { choices.innerHTML = ""; return; }
    choices.innerHTML = '<p class="muted-copy">Loading the choices…</p>';
    const answer = await ask("server-choices", { ...target, serverId });
    // Another server was picked meanwhile.
    if (round !== latest || !dialog.overlay.isConnected) return;
    if (answer.ok) {
      loaded = answer;
      choices.innerHTML = detailsHtml(answer);
      return;
    }
    choices.innerHTML = `<p class="muted-copy">${escapeHtml(answer.error)} Seerr's defaults are used.</p>`;
  }
  const details = holder.querySelector(".seerr-advanced");
  details.addEventListener("toggle", () => { if (details.open && !latest) void load(); });
  serverSelect?.addEventListener("change", () => {
    serverId = serverSelect.value === "" ? null : Number(serverSelect.value);
    void load();
  });

  return {
    read() {
      if (serverId === null) return undefined;
      const chosen = {};
      if (loaded) {
        const { profiles, folders, tags, defaults } = loaded;
        const profile = part("profile").value;
        const folder = part("folder").value;
        if (profile !== "" && Number(profile) !== defaults.profileId && profiles.some(({ id }) => id === Number(profile))) chosen.profileId = Number(profile);
        if (folder !== defaults.folder && folders.includes(folder)) chosen.rootFolder = folder;
        const usual = defaults.tags || [];
        const ticked = tags.length ? [...holder.querySelectorAll(".seerr-advanced-tag-box:checked")].map((box) => Number(box.value)) : usual;
        if (ticked.length !== usual.length || ticked.some((id) => !usual.includes(id))) chosen.tags = ticked;
      }
      return Object.keys(chosen).length || serverId !== defaultServer?.id ? { serverId, ...chosen } : undefined;
    },
  };
}
