// Sync history rows, structured per-connection dispatch telemetry, and text serialization.
import { provenanceTelemetryLines } from "./watchProvenance.js";

const VALID_TARGET_PROVIDERS = new Set(["plex", "emby", "jellyfin", "trakt", "simkl", "silo"]);
const TARGET_LINE_RE = /^(Target\s+)?(plex|emby|jellyfin|trakt|simkl|silo)(?:\s+\[([^\]]+)\])?(?:\s+(progress))?\s+status:\s*(.+)$/i;
const SYNCED_TARGET_STATUSES = new Set(["success", "fulfilled", "loop", "skipped"]);
const FULFILLED_TARGET_STATUSES = new Set(["success", "fulfilled"]);
const FAILURE_TARGET_STATUSES = new Set(["error", "failed"]);
// TARGET_DECISIONS.SKIPPED_BY_POLICY. Not imported: watchSyncPolicy.js opens the database, and this parser does not need one.
const INTENTIONAL_SKIP_DECISION = "skipped_by_policy";
const PENDING_TARGET_STATUSES = new Set(["pending", "queued", "in_progress", "in progress"]);

function cleanText(value) {
  return String(value ?? "").trim();
}

/** A target left out by a setting or rule, so the watch was never meant for it. A title it does not hold is not one of these. */
export function isIntentionalSkip(entry = {}) {
  return cleanText(entry.status).toLowerCase() === "skipped" && cleanText(entry.decision).toLowerCase() === INTENTIONAL_SKIP_DECISION;
}

/** The status when nothing failed but something was skipped. An intentional skip does not make a success partial. */
export function statusWithSkips(targetStates = []) {
  if (!targetStates.some((entry) => entry.status === "success")) return "skipped";
  return targetStates.some((entry) => entry.status === "skipped" && !isIntentionalSkip(entry)) ? "partial" : "success";
}

function normalizeAction(value) {
  const text = cleanText(value);
  const lower = text.toLowerCase();
  if (!lower) return "";
  if (lower === "marked watched") return "watched";
  if (lower === "marked unwatched" || lower === "marked unplayed") return "unwatched";
  return lower;
}

function normalizeTargetEntry(entry = {}) {
  const target = cleanText(entry.target).toLowerCase();
  const connectionId = cleanText(entry.connectionId ?? entry.connection_id);
  const serverId = cleanText(entry.serverId ?? entry.server_id);
  const serverName = cleanText(entry.serverName ?? entry.server_name);
  const kind = entry.kind === "progress" ? "progress" : "watched";
  const status = cleanText(entry.status || "unknown").toLowerCase() || "unknown";
  const detail = cleanText(entry.detail);
  const normalized = { target, connectionId, serverId, serverName, kind, status, detail };
  if (entry.unprefixed) normalized.unprefixed = true;
  if (isIntentionalSkip(entry)) normalized.decision = INTENTIONAL_SKIP_DECISION;
  return normalized;
}

function normalizeRetry(retry) {
  if (!retry || typeof retry !== "object") return null;
  const note = cleanText(retry.note);
  const count = Number(retry.count || 0);
  const exhausted = Boolean(retry.exhausted);
  if (!note && !count && !exhausted) return null;
  return {
    count: Number.isFinite(count) && count >= 0 ? count : 0,
    exhausted,
    note,
  };
}

function formatTargetLabel(entry) {
  const label = cleanText(entry.serverName) || cleanText(entry.connectionId);
  return label ? ` [${label}]` : "";
}

function formatTargetLine(entry, { prefix = "Target " } = {}) {
  const name = prefix ? entry.target : entry.target.charAt(0).toUpperCase() + entry.target.slice(1);
  const label = formatTargetLabel(entry);
  const progressSuffix = entry.kind === "progress" ? " progress" : "";
  const detailSuffix = entry.detail ? ` - ${entry.detail}` : "";
  return `${prefix}${name}${label}${progressSuffix} status: ${entry.status}${detailSuffix}`;
}

export function createDispatchTelemetry(input = {}) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const rawTargets = Array.isArray(raw.targets)
    ? raw.targets
    : Array.isArray(raw.targetStates)
      ? raw.targetStates
      : [];
  const targets = rawTargets
    .map(normalizeTargetEntry)
    .filter((entry) => VALID_TARGET_PROVIDERS.has(entry.target));

  return {
    v: 1,
    origin: cleanText(raw.origin ?? raw.source),
    originConnectionId: cleanText(raw.originConnectionId ?? raw.sourceConnectionId ?? raw.source_connection_id),
    originServerId: cleanText(raw.originServerId ?? raw.sourceServerId ?? raw.source_server_id),
    action: normalizeAction(raw.action),
    media: cleanText(raw.media ?? raw.title),
    loopCheck: cleanText(raw.loopCheck),
    status: cleanText(raw.status).toLowerCase(),
    details: cleanText(raw.details),
    ingestPath: cleanText(raw.ingestPath ?? raw.ingest_path),
    sourceEvent: cleanText(raw.sourceEvent ?? raw.source_event),
    settled: Boolean(raw.settled),
    forceSyncResolved: Boolean(raw.forceSyncResolved),
    ...(raw.restored === true ? { restored: true } : {}),
    retry: normalizeRetry(raw.retry),
    targets,
  };
}

export function formatDispatchTelemetryText(structuredInput = {}) {
  const s = createDispatchTelemetry(structuredInput);
  const lines = [];
  if (s.origin) lines.push(`Origin: ${s.origin}`);
  if (s.action) {
    const actionLabel = s.action === "watched"
      ? "Marked Watched"
      : (s.action === "unwatched" || s.action === "unplayed")
        ? "Marked Unwatched"
        : s.action === "rewatch_reset"
          ? "Rewatch reset"
          : s.action === "rewatch_restore"
            ? "Rewatch restore"
            : s.action;
    lines.push(`Action: ${actionLabel}`);
  }
  if (s.media) lines.push(`Media: ${s.media}`);
  if (s.loopCheck) lines.push(`Loop-check: ${s.loopCheck}`);
  if (s.status) lines.push(`Dispatch status: ${s.status}`);
  if (s.details) lines.push(`Details: ${s.details}`);
  if (s.ingestPath) lines.push(`Ingest path: ${s.ingestPath}`);
  if (s.sourceEvent) lines.push(`Source event: ${s.sourceEvent}`);
  if (s.forceSyncResolved) lines.push(`Force Sync resolved status to ${s.status || "success"}`);
  for (const target of s.targets) {
    lines.push(formatTargetLine(target, { prefix: target.unprefixed ? "" : "Target " }));
  }
  if (s.retry?.note) {
    lines.push(`Retry: ${s.retry.note}`);
  } else if (s.retry) {
    lines.push(`Retry: attempt ${s.retry.count}`);
  }
  return lines.join("\n");
}

export function serializeDispatchTelemetry(input = {}) {
  const structured = createDispatchTelemetry(input);
  return {
    text: formatDispatchTelemetryText(structured),
    json: JSON.stringify(structured),
  };
}

function tryParseStructuredJson(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw.v === 1 ? createDispatchTelemetry(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.v === 1
      ? createDispatchTelemetry(parsed)
      : null;
  } catch {
    return null;
  }
}

function parseLegacyTelemetryText(rawText = "") {
  const text = String(rawText || "");
  if (!text.trim()) return createDispatchTelemetry({});

  const parsed = {
    origin: "",
    action: "",
    media: "",
    loopCheck: "",
    status: "",
    details: "",
    ingestPath: "",
    sourceEvent: "",
    settled: false,
    forceSyncResolved: false,
    retry: null,
    targets: [],
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();

    if (lower.startsWith("origin:")) {
      parsed.origin = line.slice("origin:".length).trim();
      continue;
    }
    if (lower.startsWith("action:")) {
      parsed.action = normalizeAction(line.slice("action:".length));
      continue;
    }
    if (lower.startsWith("media:")) {
      parsed.media = line.slice("media:".length).trim();
      continue;
    }
    if (lower.startsWith("loop-check:")) {
      parsed.loopCheck = line.slice("loop-check:".length).trim();
      continue;
    }
    if (lower.startsWith("dispatch status:")) {
      parsed.status = line.slice("dispatch status:".length).trim().toLowerCase();
      continue;
    }
    if (lower.startsWith("details:")) {
      parsed.details = line.slice("details:".length).trim();
      continue;
    }
    if (lower.startsWith("ingest path:")) {
      parsed.ingestPath = line.slice("ingest path:".length).trim();
      continue;
    }
    if (lower.startsWith("source event:")) {
      parsed.sourceEvent = line.slice("source event:".length).trim();
      continue;
    }
    if (lower.startsWith("retry:")) {
      const note = line.slice("retry:".length).trim();
      const attemptMatch = note.match(/attempt\s+(\d+)/i) || note.match(/after\s+(\d+)\s+attempts?/i);
      parsed.retry = {
        count: attemptMatch ? Number(attemptMatch[1]) : 0,
        exhausted: /exhausted/i.test(note),
        note,
      };
      continue;
    }

    const forceMatch = line.match(/^Force Sync resolved status to\s+([a-z0-9_-]+)/i);
    if (forceMatch) {
      parsed.forceSyncResolved = true;
      if (!parsed.status) parsed.status = forceMatch[1].toLowerCase();
      continue;
    }

    const targetMatch = line.match(TARGET_LINE_RE);
    if (targetMatch) {
      const hasPrefix = Boolean(targetMatch[1]);
      const target = targetMatch[2].toLowerCase();
      const label = cleanText(targetMatch[3]);
      const kind = targetMatch[4] ? "progress" : "watched";
      const rest = targetMatch[5].trim();
      const sep = rest.indexOf(" - ");
      const status = (sep < 0 ? rest : rest.slice(0, sep)).trim().toLowerCase() || "unknown";
      const detail = sep < 0 ? "" : rest.slice(sep + 3).trim();
      const entry = {
        target,
        connectionId: "",
        serverId: "",
        serverName: label,
        kind,
        status,
        detail,
      };
      if (!hasPrefix) entry.unprefixed = true;
      parsed.targets.push(entry);
    }
  }

  if (!parsed.status && /\bpending\b/i.test(text)) {
    parsed.status = "pending";
    if (!parsed.details) parsed.details = text.trim();
  }

  parsed.settled = parsed.status === "settled" || (parsed.status === "skipped" && (
    /not re-propagated/i.test(text)
    || (parsed.loopCheck.toLowerCase().includes("skipped")
      && /(historical\s+(?:play|watch)?\s*import|additional watch date)/i.test(text))
  ));

  return createDispatchTelemetry(parsed);
}

export function parseDispatchTelemetry(rowOrRaw) {
  if (!rowOrRaw) return createDispatchTelemetry({});

  if (typeof rowOrRaw === "object" && !Array.isArray(rowOrRaw)) {
    const direct = tryParseStructuredJson(rowOrRaw);
    if (direct) return direct;

    const rowConnId = cleanText(rowOrRaw.source_connection_id ?? rowOrRaw.sourceConnectionId);
    const rowServerId = cleanText(rowOrRaw.source_server_id ?? rowOrRaw.sourceServerId);
    const fromJson = tryParseStructuredJson(rowOrRaw.sync_dispatch_json ?? rowOrRaw.syncDispatchJson);
    if (fromJson) {
      if (!fromJson.originConnectionId && rowConnId) fromJson.originConnectionId = rowConnId;
      if (!fromJson.originServerId && rowServerId) fromJson.originServerId = rowServerId;
      return fromJson;
    }

    const text = rowOrRaw.sync_dispatch_telemetry ?? rowOrRaw.syncDispatchTelemetry ?? "";
    const fromText = parseLegacyTelemetryText(text);
    if (!fromText.originConnectionId && rowConnId) fromText.originConnectionId = rowConnId;
    if (!fromText.originServerId && rowServerId) fromText.originServerId = rowServerId;
    if (!fromText.origin && rowOrRaw.source) fromText.origin = cleanText(rowOrRaw.source);
    return fromText;
  }

  const fromJsonString = tryParseStructuredJson(rowOrRaw);
  if (fromJsonString) return fromJsonString;
  return parseLegacyTelemetryText(String(rowOrRaw));
}

/**
 * The stored JSON of a row that a backup restore writes. Its lines name the servers of the install that was backed up, so the
 * pending sweep must know not to read a missing line as a server still waiting. A new mark replaces it with its own.
 */
export function restoredDispatchJson(row) {
  return JSON.stringify(createDispatchTelemetry({ ...parseDispatchTelemetry(row), restored: true }));
}

export function extractTargetStates(rowOrRaw) {
  return parseDispatchTelemetry(rowOrRaw).targets.map((entry) => ({
    target: entry.target,
    connectionId: entry.connectionId,
    serverId: entry.serverId,
    serverName: entry.serverName,
    kind: entry.kind,
    status: entry.status,
    detail: entry.detail,
  }));
}

export function findTargetTelemetry(rowOrRaw, target, { connectionId = "", progress = false } = {}) {
  const tgt = cleanText(target).toLowerCase();
  if (!tgt) return null;
  const kind = progress ? "progress" : "watched";
  const connId = cleanText(connectionId);
  const structured = parseDispatchTelemetry(rowOrRaw);
  const targets = structured.targets || [];

  if (connId) {
    const exact = targets.find((entry) => entry.target === tgt && entry.connectionId === connId && entry.kind === kind);
    if (exact) return exact;
    const byLabel = targets.find((entry) => entry.target === tgt && !entry.connectionId && entry.serverName === connId && entry.kind === kind);
    if (byLabel) return byLabel;
    const hasScopedEntries = targets.some((entry) => entry.target === tgt && entry.kind === kind && Boolean(entry.connectionId || entry.serverName));
    if (hasScopedEntries) return null;
    return targets.find((entry) => entry.target === tgt && !entry.connectionId && entry.kind === kind) || null;
  }

  return targets.find((entry) => entry.target === tgt && entry.kind === kind) || null;
}

function originSatisfiesTarget(structured, target, opts = {}) {
  const src = cleanText(opts.source || structured.origin).toLowerCase();
  const tgt = cleanText(target).toLowerCase();
  if (!src || !tgt) return false;
  if (tgt === "trakt" && src.includes("trakt")) return true;
  if (tgt === "simkl" && (src === "simkl" || src.startsWith("simkl_"))) return true;
  if (!(src === tgt || src.startsWith(`${tgt}_`))) return false;

  const connId = cleanText(opts.connectionId);
  const originConnId = cleanText(opts.originConnectionId || structured.originConnectionId);
  if (connId && originConnId) return connId === originConnId;
  return true;
}

export function isTargetSynced(rowOrRaw, target, optionsOrSource = {}) {
  const opts = typeof optionsOrSource === "string"
    ? { source: optionsOrSource }
    : (optionsOrSource && typeof optionsOrSource === "object" ? optionsOrSource : {});
  const structured = parseDispatchTelemetry(rowOrRaw);
  if (originSatisfiesTarget(structured, target, opts)) return true;
  if (structured.settled === true || structured.forceSyncResolved === true) return true;

  const entry = findTargetTelemetry(structured, target, opts)
    || (opts.progress === undefined ? findTargetTelemetry(structured, target, { ...opts, progress: true }) : null);
  if (!entry) return false;
  return SYNCED_TARGET_STATUSES.has(entry.status);
}

export function isTargetFulfilled(rowOrRaw, target, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const structured = parseDispatchTelemetry(rowOrRaw);
  if (!opts.progress && structured.forceSyncResolved === true) return true;
  const entry = findTargetTelemetry(structured, target, opts);
  if (!entry) return false;
  return FULFILLED_TARGET_STATUSES.has(entry.status);
}

function overallStatusFromTargets(targets = [], fallbackStatus = "") {
  if (!targets.length) return cleanText(fallbackStatus).toLowerCase();
  const failures = targets.filter((entry) => FAILURE_TARGET_STATUSES.has(entry.status));
  const pending = targets.filter((entry) => PENDING_TARGET_STATUSES.has(entry.status));
  const successes = targets.filter((entry) => FULFILLED_TARGET_STATUSES.has(entry.status));
  const skipped = targets.filter((entry) => ["skipped", "not_found", "loop"].includes(entry.status));
  if (failures.length) return successes.length ? "partial" : "error";
  if (pending.length) return "pending";
  if (skipped.length && !successes.length) return "skipped";
  if (skipped.some((entry) => !isIntentionalSkip(entry))) return "partial";
  if (successes.length) return "success";
  return cleanText(fallbackStatus).toLowerCase() || "skipped";
}

export function mergeTargetTelemetry(existingRowOrRaw, updates = {}) {
  const base = parseDispatchTelemetry(existingRowOrRaw);
  const incomingTargets = Array.isArray(updates.targets)
    ? updates.targets
    : Array.isArray(updates.targetStates)
      ? updates.targetStates
      : [];

  const mergedMap = new Map();
  for (const existing of base.targets) {
    const key = `${existing.target}|${existing.connectionId}|${existing.kind}`;
    mergedMap.set(key, existing);
  }
  for (const rawUpdate of incomingTargets) {
    const next = normalizeTargetEntry(rawUpdate);
    if (!VALID_TARGET_PROVIDERS.has(next.target)) continue;
    const key = `${next.target}|${next.connectionId}|${next.kind}`;
    const prev = mergedMap.get(key);
    const mergedEntry = prev ? {
      ...prev,
      ...next,
      serverId: next.serverId || prev.serverId,
      serverName: next.serverName || prev.serverName,
    } : next;
    if (prev?.unprefixed && !next.unprefixed) delete mergedEntry.unprefixed;
    if (prev?.decision && !next.decision) delete mergedEntry.decision;
    mergedMap.set(key, mergedEntry);
  }

  const mergedTargets = [...mergedMap.values()];
  const computedStatus = updates.status === "cancelled"
    ? "cancelled"
    : overallStatusFromTargets(mergedTargets, updates.status ?? base.status);

  const structured = createDispatchTelemetry({
    ...base,
    ...(updates.origin !== undefined ? { origin: updates.origin } : {}),
    ...(updates.originConnectionId !== undefined ? { originConnectionId: updates.originConnectionId } : {}),
    ...(updates.originServerId !== undefined ? { originServerId: updates.originServerId } : {}),
    ...(updates.action !== undefined ? { action: updates.action } : {}),
    ...(updates.media !== undefined ? { media: updates.media } : {}),
    ...(updates.loopCheck !== undefined ? { loopCheck: updates.loopCheck } : {}),
    ...(updates.details !== undefined ? { details: updates.details } : {}),
    ...(updates.ingestPath !== undefined ? { ingestPath: updates.ingestPath } : {}),
    ...(updates.sourceEvent !== undefined ? { sourceEvent: updates.sourceEvent } : {}),
    ...(updates.settled !== undefined ? { settled: updates.settled } : {}),
    ...(updates.forceSyncResolved !== undefined ? { forceSyncResolved: updates.forceSyncResolved } : {}),
    ...(updates.retry !== undefined ? { retry: updates.retry } : {}),
    status: computedStatus,
    targets: mergedTargets,
  });

  const { text, json } = serializeDispatchTelemetry(structured);
  return { structured, text, json };
}

function rewriteLegacyTextLines(rawText, matcherFn, updaterFn, nextStatus, nextDetails) {
  let replaced = false;
  const nextLines = String(rawText || "").split(/\r?\n/).map((line) => {
    const match = line.trim().match(TARGET_LINE_RE);
    if (!match) return line;
    const rest = cleanText(match[5]);
    const sep = rest.indexOf(" - ");
    const entry = normalizeTargetEntry({
      target: match[2],
      serverName: cleanText(match[3]),
      kind: match[4] ? "progress" : "watched",
      status: sep < 0 ? rest : rest.slice(0, sep),
      detail: sep < 0 ? "" : rest.slice(sep + 3),
    });
    if (!matcherFn(entry)) return line;
    replaced = true;
    const updated = normalizeTargetEntry({ ...entry, ...updaterFn(entry) });
    const hasTargetPrefix = /^target\s+/i.test(line.trim());
    return formatTargetLine(updated, { prefix: hasTargetPrefix ? "Target " : "" });
  });
  if (!replaced) return "";

  const dispatchIndex = nextLines.findIndex((line) => /^Dispatch status:/i.test(line.trim()));
  if (dispatchIndex >= 0) nextLines[dispatchIndex] = `Dispatch status: ${nextStatus}`;
  if (nextDetails) {
    const detailLine = `Details: ${nextDetails}`;
    const detailsIndex = nextLines.findIndex((line) => /^Details:/i.test(line.trim()));
    if (detailsIndex >= 0) nextLines[detailsIndex] = detailLine;
    else nextLines.push(detailLine);
  }
  return nextLines.join("\n");
}

export function rewriteTargetTelemetry(rowOrRaw, matcherFn, updaterFn, options = {}) {
  if (!rowOrRaw || typeof matcherFn !== "function" || typeof updaterFn !== "function") return null;
  const base = parseDispatchTelemetry(rowOrRaw);
  let changed = false;
  const nextTargets = base.targets.map((entry) => {
    if (!matcherFn(entry)) return entry;
    changed = true;
    return normalizeTargetEntry({ ...entry, ...updaterFn(entry) });
  });
  if (!changed) return null;

  const failures = nextTargets.filter((t) => FAILURE_TARGET_STATUSES.has(t.status));
  const pending = nextTargets.filter((t) => PENDING_TARGET_STATUSES.has(t.status));
  const successes = nextTargets.filter((t) => FULFILLED_TARGET_STATUSES.has(t.status));
  const nextStatus = options.status || (
    failures.length
      ? (successes.length ? "partial" : "error")
      : pending.length ? "pending" : successes.length ? "success" : "skipped"
  );
  const nextDetails = options.details ?? base.details;

  const structured = createDispatchTelemetry({
    ...base,
    status: nextStatus,
    details: nextDetails,
    targets: nextTargets,
  });

  const rawText = typeof rowOrRaw === "string"
    ? (rowOrRaw.trim().startsWith("{") ? "" : rowOrRaw)
    : (typeof rowOrRaw === "object" ? cleanText(rowOrRaw.sync_dispatch_telemetry ?? rowOrRaw.syncDispatchTelemetry) : "");
  const preservedText = rawText
    ? rewriteLegacyTextLines(rawText, matcherFn, updaterFn, nextStatus, options.details)
    : "";

  return {
    structured,
    text: preservedText || formatDispatchTelemetryText(structured),
    json: JSON.stringify(structured),
  };
}

export function addTimingHistoryRow(historyRows, media, watchedAt) {
  if (!Array.isArray(historyRows) || !media || !watchedAt) return;
  historyRows.push({
    ...media,
    media_type: media.type,
    sync_action: "watched",
    watched_at: watchedAt,
    show_title: media.showTitle,
    runtime_minutes: media.runtimeMinutes,
  });
}

export function buildTelemetry(media, summary) {
  const targetStates = summary?.targetStates || [];
  return [
    `Origin: ${media.source}`,
    `Loop-check: ${summary?.skipped ? "Skipped propagation" : "Passed"}`,
    `Dispatch status: ${summary?.status || "unknown"}`,
    `Details: ${summary?.details || "No dispatch details returned"}`,
    ...targetStates.map((targetState) => formatTargetLine(normalizeTargetEntry({ ...targetState, kind: "watched" }), { prefix: "Target " })),
  ].join("\n");
}

/**
 * A row's result text with each line's connection id kept. The text names a server by its display name only, and the pending
 * sweep looks servers up by connection id, so a row saved from the text alone is sent to every named server again.
 */
export function telemetryByConnection(text, targetStates) {
  return { text, structured: { ...parseDispatchTelemetry(text), targets: targetStates || [] } };
}

export function buildProgressTelemetry(media, summary) {
  const targetStates = summary?.targetStates || [];
  const positionMs = Number(media.positionMs ?? media.offsetMs ?? 0);
  return [
    `Origin: ${media.source}`,
    `Resume position: ${Math.round(positionMs / 1000)}s`,
    `Progress: ${Number(media.progress || 0).toFixed(1)}%`,
    `Loop-check: ${summary?.skipped ? "Skipped propagation" : "Passed"}`,
    `Dispatch status: ${summary?.status || "unknown"}`,
    `Details: ${summary?.details || "No dispatch details returned"}`,
    ...provenanceTelemetryLines(media.watchProvenance || media.watch_provenance),
    ...targetStates.map((targetState) => formatTargetLine(normalizeTargetEntry({ ...targetState, kind: "progress" }), { prefix: "Target " })),
  ].join("\n");
}

export async function recordSyncHistory(media = {}, summary = {}, action = "watched") {
  const [{ appendSyncHistory }, { recordWatchAuditEvents }, { mediaKeyFor }] = await Promise.all([
    import("./configStore.js"),
    import("./watchAudit.js"),
    import("./dataRepo.js"),
  ]);
  const timestamp = Date.now();
  const targetStates = Array.isArray(summary.targetStates) ? summary.targetStates : [];
  const auditBase = {
    timestamp,
    eventType: "sync_dispatch",
    action,
    mediaKey: mediaKeyFor(media),
    mediaType: media.type || media.mediaType || "unknown",
    title: media.title || "Unknown media",
    showTitle: media.showTitle || media.show_title,
    source: media.source || "unknown",
    sourceEvent: media.event,
    phase: media.phase,
    watchProvenance: media.watchProvenance || media.watch_provenance,
    ids: media.ids || {},
    season: media.season,
    episode: media.episode,
    itemId: media.itemId,
    sessionId: media.sessionId || media.session_id,
    user: media.user,
    device: media.device || media.deviceName || media.client?.deviceName,
    deviceId: media.deviceId || media.device_id || media.client?.deviceId,
    client: media.clientName || media.client?.client || media.client?.product || media.client?.platform,
    clientVersion: media.clientVersion || media.client?.version,
    status: summary.status || "unknown",
    details: summary.details || "",
  };
  recordWatchAuditEvents([
    {
      ...auditBase,
      details: `Outbound ${action} dispatch ${summary.status || "unknown"}: ${summary.details || "No details"}`,
      payload: { targetStates, scheduled: true },
    },
    ...targetStates.map((targetState) => ({
      ...auditBase,
      eventType: "sync_target",
      target: targetState.target,
      status: targetState.status,
      details: targetState.detail || `Target ${targetState.target || "unknown"} reported ${targetState.status}.`,
      itemId: targetState.itemId || targetState.item_id || auditBase.itemId,
      payload: targetState,
    })),
  ]);
  await appendSyncHistory({
    mediaType: media.type || media.mediaType || "unknown",
    title: media.title || "Unknown media",
    source: media.source || "unknown",
    status: summary.status || "unknown",
    details: summary.details || "",
    action,
    targetStates,
    rawPayloadDebug: {
      sessionId: media.sessionId || media.id || "",
      ids: media.ids || {},
      mediaKey: mediaKeyFor(media),
      showTitle: media.showTitle || media.show_title || "",
      itemId: media.itemId || "",
      watchRecordId: media.watchRecordId || media.watch_record_id || media.recordId || media.record_id || "",
      season: media.season ?? null,
      episode: media.episode ?? null,
      progress: media.progress ?? null,
      offsetMs: media.offsetMs ?? media.positionMs ?? null,
      provenance: media.watchProvenance || media.watch_provenance || null,
    },
  }).catch((error) => console.error("Failed to append scheduled sync history", error));
}

const targetLinePatterns = new Map();

// Manual watch rows write "Plex status:" / "Trakt status:" without the
// "Target " prefix, so both spellings name a target's line.
