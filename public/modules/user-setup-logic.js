// Pure helpers for "Add from server" in Settings > Users: grouping server people
// into one row per person, turning ticked server accounts into the
// add-from-server payload, the import status
// line on a user card, and plain messages for the setup routes' error codes.
// No DOM or network here, so it is unit-tested directly (test/userSetupLogic.test.js).

export const PROVIDER_LABELS = { emby: "Emby", jellyfin: "Jellyfin", plex: "Plex", silo: "Silo" };
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const NAME_HINT = "Use 2 to 32 letters, numbers, dashes, or underscores, starting with a letter or number.";

export function personKey(person = {}) {
  const account = person.provider === "silo" ? `:${person.remoteAccountId || ""}` : "";
  return `${person.provider}:${person.serverId}${account}:${person.remoteUserId || person.id || ""}`;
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
  if (!(person.remoteUserId || person.id) || !person.serverId) return "unknown";
  return "";
}

// The server columns of the Add from server list, in payload order. key is the
// section key in GET /api/users/server-people; Tautulli people carry provider "plex".
export const SERVER_COLUMNS = [
  { key: "emby", title: "Emby" },
  { key: "jellyfin", title: "Jellyfin" },
  { key: "silo", title: "Silo", provider: "silo" },
  { key: "tautulli", title: "Plex", note: "Brings in their past Plex history. Use Link Plex on their card for new plays." },
];

// Build dynamic columns for "Add from server": one column per admin server
// when 2+ servers exist for Emby or Jellyfin, or the standard 3 columns otherwise.
export function buildServerColumns(peoplePayload = {}) {
  const servers = Array.isArray(peoplePayload?.servers) ? peoplePayload.servers : [];
  if (!servers.length) return SERVER_COLUMNS;
  const cols = [];
  for (const provider of ["emby", "jellyfin", "silo"]) {
    const label = PROVIDER_LABELS[provider] || provider;
    const list = servers.filter((entry) => entry?.provider === provider);
    if (list.length > 1) {
      list.forEach((srv, idx) => {
        const suffix = srv.serverId || srv.connectionId || String(idx + 1);
        const name = String(srv.serverName || "").trim();
        cols.push({
          key: `${provider}:${suffix}`,
          provider,
          serverId: String(srv.serverId || ""),
          title: name ? `${label}: ${name}` : `${label} #${idx + 1}`,
          serverData: srv,
        });
      });
    } else {
      cols.push({ key: provider, title: label, provider });
    }
  }
  if (!cols.some((column) => column.provider === "silo")) cols.push({ key: "silo", title: "Silo", provider: "silo" });
  cols.push(SERVER_COLUMNS[3]);
  return cols;
}

// One row per person: server people whose suggested Plekt username matches
// (case-insensitive) share a row, one cell per column. A second person from the
// same server with the same name, or a name with no usable suggestion, gets its
// own row. Each cell keeps the person's place in the server lists (order) so the
// ticked selection is built in the same order as the per-server lists were.
// Returns [{ id, name, username, addable, cells: { [columnKey]: { person, reason, order } | null } }].
export function groupPeopleByName(sections = {}, columns = SERVER_COLUMNS) {
  const rows = [];
  const byName = new Map();
  let order = 0;
  for (const column of columns) {
    const rawPeople = sections?.[column.key]?.people ?? column.serverData?.people;
    const people = Array.isArray(rawPeople) ? rawPeople : [];
    for (const person of people) {
      const suggested = suggestUsername(person.remoteUsername);
      const cell = { person, reason: personBlockReason(person), order: order++ };
      let row = suggested ? (byName.get(suggested) || []).find((candidate) => !candidate.cells[column.key]) : null;
      if (!row) {
        row = { id: personKey(person), name: String(person.remoteUsername || person.remoteUserId || ""), suggested, cells: Object.fromEntries(columns.map((entry) => [entry.key, null])) };
        rows.push(row);
        if (suggested) byName.set(suggested, [...(byName.get(suggested) || []), row]);
      }
      row.cells[column.key] = cell;
    }
  }
  return rows.map(({ suggested, ...row }) => {
    const addable = Object.values(row.cells).some((cell) => cell && !cell.reason);
    return { ...row, addable, username: addable ? suggested : "" };
  });
}

// The ticked server accounts as [{ person, username }] for buildAddPayload, each
// with its row's Plekt username, in the per-server list order (Emby, Jellyfin,
// then Tautulli) so the request body matches a per-server list's selection.
export function selectionFromRows(rows = [], isTicked = () => false, usernameOf = (row) => row.username) {
  return rows.flatMap((row) => Object.values(row.cells)
    .filter((cell) => cell && !cell.reason && isTicked(personKey(cell.person)))
    .map((cell) => ({ order: cell.order, person: cell.person, username: usernameOf(row) })))
    .sort((a, b) => a.order - b.order)
    .map(({ person, username }) => ({ person, username }));
}

// The people of one server-people section an existing user can be linked to
// from their card: the same rule as Add from server (not linked to any Plekt
// user, not the account Plekt signs in as, known server and user IDs).
export function linkablePeople(section = {}) {
  return (Array.isArray(section?.people) ? section.people : []).filter((person) => !personBlockReason(person));
}

// The server a Links row points to: the administrator's server address for a
// link on that server (or any "Not linked" row), else "Unknown server".
// addresses is setup-status serverAddresses ({ [provider]: { serverId, address } }).
// adminServers is setup-status adminServers ([{ provider, serverId, serverName, address }]).
export function linkServerLabel(provider, link, addresses = {}, adminServers = []) {
  const matchingAdmins = (Array.isArray(adminServers) ? adminServers : []).filter((entry) => entry?.provider === provider);
  if (matchingAdmins.length) {
    const targetId = String(link?.serverId || "");
    const matched = targetId
      ? matchingAdmins.find((entry) => !entry.serverId || entry.serverId === targetId)
      : matchingAdmins[0];
    if (matched) {
      const addr = String(matched.address || "").trim();
      const name = String(matched.serverName || "").trim();
      if (matchingAdmins.length > 1 && name && addr && name !== addr) return `${name} (${addr})`;
      return addr || name || "";
    }
    if (link) return "Unknown server";
  }
  const server = addresses?.[provider];
  if (!link) return server?.address || "";
  if (server?.address && (!server.serverId || server.serverId === link.serverId)) return server.address;
  return "Unknown server";
}

// The header icons of a user card: setup-status mediaServers in the fixed order
// Plex, Emby, Jellyfin, Silo, each with its tooltip, e.g. "Emby: anna on emby.example.com".
export const SERVER_ICON_ORDER = ["plex", "emby", "jellyfin", "silo"];

export function serverIcons(servers = []) {
  const list = Array.isArray(servers) ? servers : [];
  return SERVER_ICON_ORDER.map((provider) => {
    const matches = list.filter((server) => server?.provider === provider);
    if (!matches.length) return null;
    const label = PROVIDER_LABELS[provider];
    const parts = matches.map((server) => {
      const account = String(server.account || "").trim();
      const address = String(server.address || "").trim();
      return `${account ? `${account}` : ""}${address ? `${account ? " on " : "on "}${address}` : ""}`.trim();
    }).filter(Boolean);
    if (matches.length === 1) {
      const only = matches[0];
      const account = String(only.account || "").trim();
      const address = String(only.address || "").trim();
      return { provider, label: `${label}${account ? `: ${account}` : ""}${address ? ` on ${address}` : ""}` };
    }
    return { provider, label: `${label} (${matches.length}): ${parts.join(", ")}` };
  }).filter(Boolean);
}

// selections: [{ person, username }] for ticked rows. Rows with the same
// username become one user. Returns { users (request body entries), groups
// (for the creation preview), errors }.
export function buildAddPayload(selections = [], { existingNames = [] } = {}) {
  const taken = new Set(existingNames.map((name) => String(name || "").trim().toLowerCase()));
  const byName = new Map();
  const errors = [];
  const serverIdsByProvider = new Map();
  for (const { person } of selections) {
    if (!person?.provider) continue;
    if (!serverIdsByProvider.has(person.provider)) serverIdsByProvider.set(person.provider, new Set());
    if (person.serverId) serverIdsByProvider.get(person.provider).add(String(person.serverId));
  }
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
    const sameServerConflict = group.sources.some((source) => (
      source.provider === person.provider
      && person.provider !== "silo"
      && (!source.serverId || !person.serverId || source.serverId === person.serverId)
    ));
    if (sameServerConflict) {
      errors.push({ username: name, key: personKey(person), message: `${name} has two ${label} people ticked. Give one of them another username.` });
      continue;
    }
    const multiForProvider = (serverIdsByProvider.get(person.provider)?.size || 0) > 1;
    group.sources.push({
      provider: person.provider,
      serverId: person.serverId || "",
      serverName: multiForProvider ? (person.serverName || "") : "",
      remoteUsername: person.remoteUsername || person.remoteUserId || person.id,
      accountName: person.provider === "silo" ? (person.accountName || "") : "",
    });
    if (person.provider === "plex") group.tautulliUserId = String(person.remoteUserId);
    else group.links.push({ provider: person.provider, serverId: person.serverId, remoteUserId: person.remoteUserId || person.id, remoteUsername: person.remoteUsername || "", ...(person.provider === "silo" ? { remoteAccountId: person.remoteAccountId || "", profileApiKey: person.profileApiKey || "" } : {}) });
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
  const label = PROVIDER_LABELS[source.provider] || source.provider;
  const serverLabel = source.serverName ? `${label} (${source.serverName})` : source.accountName ? `${label} (${source.accountName})` : label;
  return `${serverLabel}: ${source.remoteUsername}`;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function addButtonLabel(count) {
  return count ? `Add ${plural(count, "user")}` : "Add users";
}

// The import line on a user card: { tone, text, running, note? } or null. note
// ({ tone: "warning", text }) is shown apart, for links their own connection overrides.
// overridden: providers whose link the user's own connection overrides now; an
// older failed run for them (NOT_LINKED, before the clearer code) is explained
// the same way as PERSONAL_CONNECTION.
export function describeImport(summary, { running = false, overridden = [] } = {}) {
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
  // A personal connection overrode the link: not a real failure, so it is a
  // separate amber note (with how to fix it) and the rest keeps its own tone.
  const overriddenNow = new Set(overridden);
  const isBlocked = ([provider, entry]) => entry.status === "failed" && (entry.code === "PERSONAL_CONNECTION" || (entry.code === "NOT_LINKED" && overriddenNow.has(provider)));
  const label = ([provider]) => PROVIDER_LABELS[provider] || provider;
  const blocked = providers.filter(isBlocked).map(label);
  const failed = providers.filter((entry) => entry[1].status === "failed" && !isBlocked(entry)).map(label);
  const note = blocked.length ? { tone: "warning", text: `${blocked.join(" and ")} not imported: their own ${blocked.join(" and ")} connection overrides the link. Choose Use link to replace it.` } : null;
  const withNote = (line) => (note ? { ...line, note } : line);
  // Possible rewatches or duplicates are counted apart from skipped rows.
  const counts = `${totals.imported} imported, ${totals.skipped} skipped (partial plays or already recorded)${totals.ambiguous ? `, ${totals.ambiguous} possible rewatches not imported` : ""}`;
  const ran = providers.filter((entry) => !isBlocked(entry));
  if (!ran.length && note) return { tone: "warning", running: false, text: note.text };
  if (summary.status === "failed" && failed.length) return withNote({ tone: "error", running: false, text: `History import failed for ${failed.join(", ")}.` });
  if (summary.status === "failed" && !note) return { tone: "error", running: false, text: "History import failed." };
  if (failed.length) return withNote({ tone: "error", running: false, text: `History import finished: ${counts}. ${failed.join(", ")} could not be imported.` });
  return withNote({ tone: "success", running: false, text: `History import finished: ${counts}` });
}

// A plain message for a failed setup request ({ error, code, username, linkedUser }).
export function setupErrorMessage(body = {}, fallback = "Something went wrong.") {
  switch (body.code) {
    case "NAME_TAKEN": return body.username ? `A Plekt user called ${body.username} already exists. Choose another username.` : "That username is already taken.";
    case "SERVER_NOT_SHARED": return "This Plex account can't see your Plex server. Share your server with them in Plex, then try again.";
    case "PLEX_ACCOUNT_TAKEN": return "This Plex account is already connected to another Plekt user.";
    case "ADMIN_PLEX_NOT_CONNECTED": return "Connect your own Plex server in Plekt first.";
    case "PERSONAL_CONNECTION":
    case "PERSONAL_OTHER_SERVER":
    case "BACKUP_FAILED":
    case "IMPORT_RUNNING": return body.error || fallback;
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

// "Send history to their servers" (user-send-history.js): what one server's row says,
// from its check result or its place in a running transfer.
export function sendHistoryServerText(server = {}) {
  if (server.reason) return `Can't receive watches: ${server.reason}`;
  if (server.checkError) return server.checkError;
  const held = server.held ? `, ${server.held} left out because the match or watch date is uncertain` : "";
  const leftOut = server.leftOut ? `, ${server.leftOut} not sent because you left them out on the Initial sync page` : "";
  const kept = server.keptPositions ? `, ${server.keptPositions} not marked because ${server.keptPositions === 1 ? "it is" : "they are"} part watched there` : "";
  switch (server.status) {
    case "checking": return "Checking. Large libraries can take several minutes.";
    case "ready": return `${server.missing} missing, ${server.already} already watched${held}${leftOut}.`;
    case "waiting": return "Waiting.";
    case "running": return server.total ? `Sending: ${server.done} of ${server.total}.` : "Checking again before sending.";
    case "completed": return `${server.confirmed} sent, ${server.already} already watched${held}${leftOut}${kept}.`;
    case "cancelled": return server.confirmed ? `Stopped after sending ${server.confirmed}.` : "Stopped. Nothing was sent.";
    case "error": return `${server.error || "The transfer failed."}${server.confirmed ? ` ${server.confirmed} sent before it stopped.` : ""}`;
    default: return "Not checked yet.";
  }
}

export function sendHistorySummary({ phase = "", servers = [] } = {}) {
  if (phase === "loading") return "Loading their servers...";
  if (!servers.length) return "This user has no connected servers.";
  if (phase === "checking") return "Checking what is missing. Nothing is sent yet.";
  if (phase === "running") return "Sending watched titles. You can close this window; it keeps running.";
  if (phase === "ready") {
    const ready = servers.filter((server) => server.status === "ready" && server.missing > 0);
    if (ready.length) return `${plural(ready.reduce((sum, server) => sum + server.missing, 0), "missing title")} on ${plural(ready.length, "server")}.`;
    return servers.some((server) => server.reason || server.checkError) ? "Nothing can be sent. See the servers above." : "Nothing is missing.";
  }
  if (phase === "done") {
    if (servers.some((server) => server.status === "error")) return "Finished with problems. Check again to send what is still missing.";
    if (servers.some((server) => server.status === "cancelled")) return "Stopped. Watched titles already sent stay.";
    return "Finished.";
  }
  return "";
}

// Codes after which pasting a key is the way forward, so its box is opened.
export const SILO_PASTE_CODES = new Set(["SILO_KEY_CREATE_REFUSED", "SILO_KEY_CREATE_FAILED"]);

// A limited key can't mark titles watched in Silo, so the result says what is missing.
export function siloLinkResult(name, { writeback, keyCreated = false, librariesSelected = null, keyWarning = "" } = {}) {
  const where = `click Open under Options for ${name}, then go to Settings → Media servers`;
  const libraries = librariesSelected === null ? "Their library choice was kept."
    : librariesSelected ? `${librariesSelected === 1 ? "The 1 library" : `All ${librariesSelected} libraries`} they can see ${librariesSelected === 1 ? "is" : "are"} selected. To change that, ${where}.`
      : `They can't see any Silo libraries yet, so nothing syncs. Give them access in Silo, then ${where} and tick their libraries.`;
  const leftover = keyWarning ? ` ${keyWarning}` : "";
  if (!writeback || writeback.configured) return { tone: leftover || librariesSelected === 0 ? "warning" : "success", text: `Silo linked. ${libraries}${leftover}` };
  const problem = writeback.reason === "manual"
    ? keyCreated ? "Silo did not let Plekt set up marking titles watched there, often because the account's main profile has a PIN. Set it up by hand under Outbound writeback → Configure on their Silo server."
      : "This key can't let Plekt mark titles watched in Silo. To fix that, unlink and link again without pasting a key, or paste a Full access key."
    : writeback.reason === "unavailable"
      ? "Webhook Sync is off on this Silo server, so Plekt can't mark titles watched there."
      : "Plekt could not set up marking titles watched in Silo. Try again under Outbound writeback → Configure on their Silo server.";
  return { tone: "warning", text: `Silo linked. ${problem} ${libraries}${leftover}` };
}
