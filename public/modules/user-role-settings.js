// Minimal Settings for a signed-in non-admin user ("Add users from your
// server", step 4). Pure rules with no imports so settings-shell.js and the
// Node tests can use them without a DOM.
//
// Three viewers:
// - "admin": the install administrator or a promoted administrator on their
//   own data. Every section.
// - "supervised": an administrator's Open view of a user. Unchanged: the
//   existing user section list in settings-shell.js.
// - "user": a user signed in with their own login. Only the sections below.

// Account, Media Servers, Trakt/Simkl, Plekt Companion, Netflix import, Changelog.
export const USER_ROLE_SECTIONS = Object.freeze([
  "account", "media-servers", "trakt", "companion", "netflix-import", "changelog",
]);

// Sections that exist only for the "user" viewer. Administrators keep Netflix
// inside One-time imports, so it is never listed twice for them.
export const USER_ROLE_ONLY_SECTIONS = Object.freeze(["netflix-import"]);

export function settingsViewer(classList) {
  if (!classList?.contains) return "admin";
  if (classList.contains("user-role-session")) return "user";
  if (classList.contains("non-admin-user") || classList.contains("supervised-child")) return "supervised";
  return "admin";
}

export function userRoleSectionAllowed(sectionId) {
  return USER_ROLE_SECTIONS.includes(sectionId);
}

// Whether an Emby/Jellyfin card on Media Servers shows its "Plugin & webhook"
// section (plugin status, webhook URL, shared secret, setup guide). Every viewer
// except a signed-in user sees it; a signed-in user sees it only when their own
// Emby/Jellyfin server isn't the administrator's, so their plays arrive on
// their own webhook ("own-webhook-user", from /api/auth/status needsOwnWebhook).
export function ownWebhookSetupAllowed(classList) {
  return settingsViewer(classList) !== "user" || classList.contains("own-webhook-user");
}

function escapeText(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

// The Emby/Jellyfin panel of a signed-in user linked by the administrator.
// The administrator's URL and key are never shown or editable; the only thing
// the user can do is sign in with their own account, which then takes over.
// Returns `options` unchanged for anyone else.
// `supervised` is the administrator's Open view of that user: the same
// read-only linked state ("Linked by you"), with no sign-in fields at all.
export function linkedServicePanelOptions(serviceId, options, { userRole = false, supervised = false } = {}) {
  const config = options?.config || {};
  if (!(userRole || supervised) || !["emby", "jellyfin"].includes(serviceId) || config.linkedViaAdmin !== true) return options;
  const name = serviceId === "emby" ? "Emby" : "Jellyfin";
  const ownLoginKeys = new Set(["baseUrl", "accountUsername", "accountPassword"]);
  const ownLogin = userRole && options.accountFlow;
  const fields = ownLogin
    ? options.fields
      .filter((field) => ownLoginKeys.has(field.key))
      .map((field) => ({ ...field, value: "", optionalGroup: true, help: field.key === "baseUrl" ? `Address of the ${name} server you sign in to.` : field.help }))
    : [];
  return {
    ...options,
    linked: true,
    fields,
    enabledKey: "",
    onSave: undefined,
    onTest: undefined,
    onDelete: undefined,
    extraToggles: [],
    leadingAction: ownLogin ? { ...options.leadingAction, label: `Sign in with your own ${name} account` } : undefined,
    optionalFieldsLabel: fields.length ? `Optional: use your own ${name} sign-in` : "",
    statusText: linkedServiceStatusText({ supervised: !userRole }),
    helpHtml: `<p class="tool-accordion-desc">${linkedServiceNoteText(serviceId, config, { supervised: !userRole })}</p>${options.helpHtml || ""}`,
  };
}

export function linkedServiceStatusText({ supervised = false } = {}) {
  return supervised ? "Linked by you" : "Linked by your administrator";
}

export function linkedServiceNoteText(serviceId, config = {}, { supervised = false } = {}) {
  const name = serviceId === "emby" ? "Emby" : "Jellyfin";
  const who = config.linkedRemoteUsername ? ` as <b>${escapeText(config.linkedRemoteUsername)}</b>` : "";
  if (supervised) return `Linked by you${who} (Settings → Users). Their plays on your ${name} server are tracked here automatically.`;
  return `Linked by your administrator${who}. What you watch on their ${name} server is tracked here automatically. Signing in with your own account is optional and replaces the link.`;
}

export function linkedConnectionCardNote(conn = {}, { supervised = false } = {}) {
  const name = conn.provider === "plex" ? "Plex" : conn.provider === "emby" ? "Emby" : conn.provider === "silo" ? "Silo" : "Jellyfin";
  const who = conn.remoteUsername ? ` as <b>${escapeText(conn.remoteUsername)}</b>` : "";
  if (supervised) {
    return `Linked by you${who} (Settings → Users). Their plays on this ${name} server are tracked automatically.`;
  }
  return `Linked by your administrator${who}. Plays on this ${name} server are tracked automatically. You can also add your own personal or friend ${name} servers side-by-side using + Add Media Server.`;
}
