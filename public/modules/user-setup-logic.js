// Pure helpers for "Add users from your server" in Settings > Users: turning
// ticked server people into the add-from-server payload, the import status
// line on a user card, and plain messages for the setup routes' error codes.
// No DOM or network here, so it is unit-tested directly (test/userSetupLogic.test.js).

export const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin", plex: "Plex" };
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const NAME_HINT = "Use 2 to 32 letters, numbers, dashes, or underscores, starting with a letter or number.";

export function personKey(person = {}) {
  return `${person.provider}:${person.serverId}:${person.remoteUserId}`;
}

// A Plekt username suggestion from a server user name.
export function suggestUsername(remoteName) {
  const cleaned = String(remoteName || "").trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32);
  return cleaned.length >= 2 ? cleaned : "";
}

// Why a row can't be ticked, or "" when it can.
export function personBlockReason(person = {}) {
  if (person.linkedUser) return "linked";
  if (person.ownConnection) return person.provider === "plex" ? "owner" : "own";
  if (!person.remoteUserId || !person.serverId) return "unknown";
  return "";
}

// selections: [{ person, username }] for ticked rows. Rows with the same
// username become one user. Returns { users (request body entries), groups
// (for the "Will create" summary), errors }.
export function buildAddPayload(selections = [], { existingNames = [] } = {}) {
  const taken = new Set(existingNames.map((name) => String(name || "").trim().toLowerCase()));
  const byName = new Map();
  const errors = [];
  for (const { person, username } of selections) {
    if (!person) continue;
    const name = String(username || "").trim().toLowerCase();
    if (!name) {
      errors.push({ username: "", key: personKey(person), message: `Enter a Plekt username for ${person.remoteUsername || "this person"}.` });
      continue;
    }
    if (!byName.has(name)) byName.set(name, { username: name, links: [], tautulliUserId: "", sources: [] });
    const group = byName.get(name);
    const label = PROVIDER_LABELS[person.provider] || person.provider;
    if (group.sources.some((source) => source.provider === person.provider)) {
      errors.push({ username: name, key: personKey(person), message: `${name} has two ${label} people ticked. Give one of them another username.` });
      continue;
    }
    group.sources.push({ provider: person.provider, remoteUsername: person.remoteUsername || person.remoteUserId });
    if (person.provider === "plex") group.tautulliUserId = String(person.remoteUserId);
    else group.links.push({ provider: person.provider, serverId: person.serverId, remoteUserId: person.remoteUserId, remoteUsername: person.remoteUsername || "" });
  }
  const users = [];
  const groups = [];
  for (const group of byName.values()) {
    if (!NAME_PATTERN.test(group.username)) errors.push({ username: group.username, message: `${group.username}: ${NAME_HINT}` });
    else if (taken.has(group.username)) errors.push({ username: group.username, message: `A Plekt user called ${group.username} already exists. Choose another username.` });
    users.push({ username: group.username, links: group.links, ...(group.tautulliUserId ? { tautulliUserId: group.tautulliUserId } : {}) });
    groups.push({ username: group.username, sources: group.sources.map((source) => sourceLine(source)) });
  }
  return { users, groups, errors };
}

function sourceLine(source) {
  if (source.provider === "plex") return `Plex history from Tautulli: ${source.remoteUsername}`;
  return `${PROVIDER_LABELS[source.provider] || source.provider}: ${source.remoteUsername}`;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function addButtonLabel(count) {
  return count ? `Add ${plural(count, "user")}` : "Add users";
}

// The import line on a user card: { tone, text, running } or null.
export function describeImport(summary, { running = false } = {}) {
  if (!summary && !running) return null;
  const providers = Object.entries(summary?.providers || {});
  if (running || summary?.status === "running") {
    const done = providers.filter(([, entry]) => !["pending", ""].includes(entry.status));
    const names = providers.map(([provider]) => PROVIDER_LABELS[provider] || provider).join(", ");
    const progress = providers.length ? `: ${done.length} of ${providers.length} done` : "";
    return { tone: "muted", running: true, text: `Importing past history${names ? ` from ${names}` : ""}${progress}` };
  }
  if (summary.backupFailed) return { tone: "error", running: false, text: "History import stopped: the backup before it failed, so nothing was imported." };
  const totals = providers.reduce((sum, [, entry]) => ({
    imported: sum.imported + (Number(entry.imported) || 0),
    skipped: sum.skipped + (Number(entry.skipped) || 0),
    ambiguous: sum.ambiguous + (Number(entry.ambiguous) || 0),
  }), { imported: 0, skipped: 0, ambiguous: 0 });
  const failed = providers.filter(([, entry]) => entry.status === "failed").map(([provider]) => PROVIDER_LABELS[provider] || provider);
  // Possible rewatches or duplicates are counted apart from skipped rows.
  const counts = `${totals.imported} imported, ${totals.skipped} skipped (partial plays or already recorded)${totals.ambiguous ? `, ${totals.ambiguous} possible rewatches not imported` : ""}`;
  if (summary.status === "failed") return { tone: "error", running: false, text: `History import failed${failed.length ? ` for ${failed.join(", ")}` : ""}.` };
  if (failed.length) return { tone: "error", running: false, text: `History import finished: ${counts}. ${failed.join(", ")} could not be imported.` };
  return { tone: "success", running: false, text: `History import finished: ${counts}` };
}

// A plain message for a failed setup request ({ error, code, username, linkedUser }).
export function setupErrorMessage(body = {}, fallback = "Something went wrong.") {
  switch (body.code) {
    case "NAME_TAKEN": return body.username ? `A Plekt user called ${body.username} already exists. Choose another username.` : "That username is already taken.";
    case "SERVER_NOT_SHARED": return "This Plex account can't see your Plex server. Share your server with them in Plex, then try again.";
    case "PLEX_ACCOUNT_TAKEN": return "This Plex account is already connected to another Plekt user.";
    case "ADMIN_PLEX_NOT_CONNECTED": return "Connect your own Plex server in Plekt first.";
    case "INSTALL_ADMIN_ONLY": return "Only the original administrator can add or link users from the server.";
    default: return body.error || fallback;
  }
}

// What the Plex row of a user card shows while a Link Plex sign-in runs.
// flow: { status: "starting"|"waiting"|"saving"|"error", message? }
// plexSetup is the server's check ({ state }); a link only shows as linked when
// the server says the link and the person's own Plex connection agree. A missing
// plexSetup (older server) is never trusted as linked.
export function plexRowState(link, flow, plexSetup) {
  if (flow?.status === "error") return { kind: "error", text: flow.message || "Plex sign-in failed." };
  if (flow && ["starting", "waiting", "saving"].includes(flow.status)) return { kind: flow.status };
  if (link && plexSetup?.state === "linked") return { kind: "linked", text: link.remoteUsername || link.remoteUserId };
  if (link) return { kind: "needs_relink", text: link.remoteUsername || link.remoteUserId };
  return { kind: "none" };
}

// Plex Home managed profile warning for ticked Plex (Tautulli) people.
// Only a person Tautulli reported as managed warns; "unknown" never does.
export const MANAGED_PROFILE_WARNING = "Managed Plex Home profiles are discouraged here. Their past history can still be imported from Tautulli, but new plays can only be tracked with a separate Plex account that can complete Link Plex.";

export function isManagedProfile(person = {}) {
  return person.provider === "plex" && person.accountType === "managed";
}

export function managedProfileWarnings(selections = []) {
  return selections.filter(({ person }) => isManagedProfile(person)).map(({ person }) => ({
    key: personKey(person),
    name: person.remoteUsername || person.remoteUserId,
    message: MANAGED_PROFILE_WARNING,
  }));
}

// Keeps typed input (and focus/caret) across a re-render of a card slot, so the
// import progress poll does not wipe a half-typed password. Works on any object
// with querySelectorAll/ownerDocument, so it is tested with a small fake.
export function captureSlotInputs(slot) {
  const doc = slot.ownerDocument || globalThis.document;
  const active = doc?.activeElement || null;
  const values = {};
  let focus = null;
  for (const input of slot.querySelectorAll("input[name]")) {
    values[input.name] = input.value;
    if (input === active) {
      focus = { name: input.name, start: null, end: null };
      try {
        focus.start = input.selectionStart;
        focus.end = input.selectionEnd;
      } catch { /* input type without selection */ }
    }
  }
  return { values, focus };
}

export function restoreSlotInputs(slot, captured) {
  if (!captured) return;
  for (const input of slot.querySelectorAll("input[name]")) {
    if (Object.hasOwn(captured.values, input.name) && captured.values[input.name]) input.value = captured.values[input.name];
    if (captured.focus && captured.focus.name === input.name) {
      input.focus?.();
      try {
        if (captured.focus.start != null) input.setSelectionRange(captured.focus.start, captured.focus.end);
      } catch { /* selection unsupported */ }
    }
  }
}
