// Per-server synchronization direction and authority (M4).
//
// Each media server participates as a source, destination, both, or neither
// for each state type (watched / unwatched / progress). Defaults preserve the
// historical fully-bidirectional behavior, so existing installs are unchanged
// until an administrator picks another role.

export const SYNC_STATE_TYPES = ["watched", "unwatched", "progress"];
export const STATE_MODES = ["send_receive", "send", "receive", "off"];
export const ROLE_PRESETS = ["bidirectional", "source_only", "destination_only", "monitor", "custom"];

const PRESET_MODES = {
  bidirectional: "send_receive",
  source_only: "send",
  destination_only: "receive",
  monitor: "off",
};

export function normalizeSyncRoles(section = {}) {
  const preset = ROLE_PRESETS.includes(String(section.preset || "").trim()) ? String(section.preset).trim() : "bidirectional";
  const presetMode = PRESET_MODES[preset];
  const roles = { preset };
  for (const stateType of SYNC_STATE_TYPES) {
    const value = String(section[stateType] || "").trim();
    if (preset !== "custom" && presetMode) {
      roles[stateType] = presetMode;
    } else {
      roles[stateType] = STATE_MODES.includes(value) ? value : "send_receive";
    }
  }
  return roles;
}

export function serverSyncRoles(config = {}, serverOrConnectionId = "") {
  const target = String(serverOrConnectionId || "").trim();
  if (!target) return normalizeSyncRoles({});
  if (config?.connections && typeof config.connections === "object" && config.connections[target]) {
    return normalizeSyncRoles(config.connections[target].sync || {});
  }
  if (target.startsWith("legacy:")) {
    const provider = target.slice("legacy:".length).toLowerCase();
    return normalizeSyncRoles(config?.[provider]?.sync || {});
  }
  const providerKey = target.toLowerCase();
  const section = config?.[providerKey] || config?.[target];
  // A linked account's direction is on its connection. The section can still hold the one of a server entered by hand.
  if (section?.connectionId && config?.connections?.[section.connectionId]?.sync) {
    return normalizeSyncRoles(config.connections[section.connectionId].sync || {});
  }
  return normalizeSyncRoles(section?.sync || {});
}

export function canSendState(config, serverOrConnectionId, stateType) {
  const mode = serverSyncRoles(config, serverOrConnectionId)[stateType] || "send_receive";
  return mode === "send_receive" || mode === "send";
}

export function canReceiveState(config, serverOrConnectionId, stateType) {
  const mode = serverSyncRoles(config, serverOrConnectionId)[stateType] || "send_receive";
  return mode === "send_receive" || mode === "receive";
}

export function normalizeAuthority(section = {}) {
  const conflictPolicy = String(section.conflictPolicy || "").trim() === "server" ? "server" : "newest_timestamp";
  const server = ["plex", "emby", "jellyfin", "silo"].includes(String(section.server || "").trim())
    ? String(section.server).trim()
    : "";
  const connectionId = String(section.connectionId || "").trim();
  return {
    conflictPolicy: conflictPolicy === "server" && !server && !connectionId ? "newest_timestamp" : conflictPolicy,
    server,
    connectionId,
  };
}

export function conflictAuthority(config = {}) {
  const normalized = normalizeAuthority(config?.authority || {});
  if (!normalized.connectionId) {
    return { conflictPolicy: normalized.conflictPolicy, server: normalized.server };
  }
  return normalized;
}

// Human-readable effective role for settings cards.
export function describeSyncRole(section = {}) {
  const roles = normalizeSyncRoles(section);
  if (roles.preset === "bidirectional") return "Two-way";
  if (roles.preset === "source_only") return "Plekt reads from this server only";
  if (roles.preset === "destination_only") return "Plekt writes to this server only";
  if (roles.preset === "monitor") return "Monitor only";
  const parts = SYNC_STATE_TYPES.map((stateType) => {
    const mode = roles[stateType];
    const label = { send_receive: "send + receive", send: "send", receive: "receive", off: "off" }[mode];
    return `${stateType}: ${label}`;
  });
  return `Custom (${parts.join(", ")})`;
}

// A stable revision string over everything that changes routing decisions:
// enabled servers, per-server roles, and the authority policy. Stored in plan
// fingerprints so a settings change automatically invalidates draft plans.
export function syncRolesRevision(config = {}) {
  const parts = [];
  for (const server of ["plex", "emby", "jellyfin", "silo"]) {
    const roles = serverSyncRoles(config, server);
    const enabled = !config?.[server]?.disabled;
    const lib = config?.libraryMonitoring?.[server];
    const libPart = lib
      ? `:lib=${String(lib.serverId || "")}@${Number(lib.revision || 0)}[${(Array.isArray(lib.selectedIds) ? lib.selectedIds : []).map(String).sort().join(",")}]`
      : "";
    parts.push(`${server}=${enabled ? 1 : 0}:${roles.preset}:${roles.watched}:${roles.unwatched}:${roles.progress}${libPart}`);
  }
  const connections = config?.connections && typeof config.connections === "object" ? config.connections : {};
  for (const connId of Object.keys(connections).sort()) {
    const entry = connections[connId];
    if (!entry || typeof entry !== "object") continue;
    const roles = serverSyncRoles(config, connId);
    const enabled = !entry.disabled;
    const lib = entry.libraryMonitoring;
    const libPart = lib
      ? `:lib=${String(lib.serverId || "")}@${Number(lib.revision || 0)}[${(Array.isArray(lib.selectedIds) ? lib.selectedIds : []).map(String).sort().join(",")}]`
      : "";
    const siloPart = entry.provider === "silo"
      ? `:writeback=${entry.writebackConfigured === true ? 1 : 0}:${entry.writebackProvisionedAt || ""}:${entry.serverId || ""}:${entry.profileId || ""}`
      : "";
    parts.push(`conn:${connId}=${enabled ? 1 : 0}:${roles.preset}:${roles.watched}:${roles.unwatched}:${roles.progress}${libPart}${siloPart}`);
  }
  const authority = conflictAuthority(config);
  parts.push(`authority=${authority.conflictPolicy}:${authority.server}${authority.connectionId ? `:${authority.connectionId}` : ""}`);
  return parts.join("|");
}

export function validateSyncRolesSection(section = {}, label = "sync") {
  const errors = [];
  if (section.preset !== undefined && !ROLE_PRESETS.includes(String(section.preset))) {
    errors.push(`${label}.preset must be one of ${ROLE_PRESETS.join(", ")}`);
  }
  for (const stateType of SYNC_STATE_TYPES) {
    if (section[stateType] !== undefined && String(section[stateType]).trim() && !STATE_MODES.includes(String(section[stateType]))) {
      errors.push(`${label}.${stateType} must be one of ${STATE_MODES.join(", ")}`);
    }
  }
  return errors;
}
