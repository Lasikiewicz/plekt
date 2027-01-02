// Users page: the install administrator's full control of one user's
// watch-history backups (shared backup destinations). Every call goes through
// /u/<name>/api/watch-backups, so it runs in that user's own data and folder.
import { escapeAttribute, escapeHtml, formatDate, serviceIconMarkup } from "./utils.js?v=2.8.0.0.12";
import { queueSectionsSave, readUserBackupSections, syncUserBackupSectionsToggle, userBackupSectionsHtml } from "./backup-sections.js?v=2.8.0.0.12";

let _authHeaders = () => ({});

const isInstallAdminView = () => !/\bbackup-(?:status-only|tenant-view)\b/.test(document.documentElement.className);
const endpoint = (name) => `/u/${encodeURIComponent(name)}/api/watch-backups`;

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(value / 1024))} KB`;
}

async function request(name, { method = "GET", query = "", body, raw } = {}) {
  const headers = { ..._authHeaders() };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (raw !== undefined) headers["Content-Type"] = "application/gzip";
  const response = await fetch(`${endpoint(name)}${query}`, {
    method,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  if (method === "GET" && query && response.ok) return response;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed with ${response.status}`);
  return payload;
}

// The collapsed section on a user's card; contents load when it is opened.
export function renderUserBackupsSection(user) {
  if (!isInstallAdminView()) return "";
  const attr = escapeAttribute(user.name);
  const running = (user.instance?.state || "stopped") === "running" && !user.disabled;
  return `
    <details class="sync-tool-details user-options-details user-backups-details" data-user-backups="${attr}" data-running="${running ? "1" : "0"}">
      <summary class="accordion-header">
        <div class="sync-tool-summary-title">
          <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
          <b>Backups / Restore</b>
        </div>
      </summary>
      <div class="user-backups-body" data-user-backups-body>
        <p class="muted-copy">${running ? "Loading backups..." : "Start this user and enable sign-in to manage their backups."}</p>
      </div>
    </details>`;
}

function fileRow(file, destination = null) {
  const name = escapeAttribute(file.name);
  const dest = destination ? ` data-dest-id="${escapeAttribute(destination.id)}"` : "";
  return `
    <div class="user-backup-file" data-backup-file="${name}"${dest}>
      <div class="user-option-copy">
        <b>${escapeHtml(file.name)}</b>
        <span>${escapeHtml(formatDate(file.createdAt))} · ${escapeHtml(formatSize(file.sizeBytes))}${file.earlier ? " · earlier shared folder" : ""}</span>
      </div>
      <div class="user-option-actions">
        <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-backup-do="download">Download</button>
        <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-backup-do="restore">Restore</button>
        <button class="button-ghost sync-action-btn sync-tool-button" type="button" data-backup-do="delete">Delete</button>
      </div>
    </div>`;
}

function renderPanel(body, name, status, remoteGroups) {
  const destinations = (status.destinations || []).filter((destination) => destination.enabled && destination.settings?.backupWatchHistory !== false);
  const statusMap = status.runtime?.destinations || {};
  const excluded = status.schedule?.excluded === true;
  const localFiles = Array.isArray(status.files) ? status.files : [];
  const lastLocal = status.runtime?.lastSuccessAt ? formatDate(status.runtime.lastSuccessAt) : "Never";
  const groups = remoteGroups.map(({ destination, files, error }) => {
    const runtime = statusMap[destination.id]?.watchHistory || {};
    const result = runtime.status === "error"
      ? `Last upload failed: ${runtime.lastError || "unknown error"}`
      : runtime.lastSuccessAt ? `Last upload ${formatDate(runtime.lastSuccessAt)}` : "No uploads yet";
    const rows = error
      ? `<p class="message" data-tone="error">${escapeHtml(error)}</p>`
      : files.length ? files.map((file) => fileRow(file, destination)).join("") : `<p class="muted-copy">No backups in this user's folder yet.</p>`;
    return `<div class="user-backup-group"><b>${serviceIconMarkup(destination.type)}${escapeHtml(destination.label || destination.type)}</b><span class="muted-copy">${escapeHtml(result)}</span>${rows}</div>`;
  }).join("");
  body.innerHTML = `
    <div class="user-option user-option-card">
      <div class="user-option-copy">
        <b>Watch-history backups</b>
        <span>Folder on each destination: ${escapeHtml(status.folderKey || "created on the first remote backup")} · Last local backup: ${escapeHtml(lastLocal)}</span>
      </div>
      <div class="user-option-actions">
        <button class="button-primary sync-action-btn sync-tool-button" type="button" data-backup-do="backup-now">Back up now</button>
        <label class="button-ghost sync-action-btn sync-tool-button user-backup-upload">Upload and restore<input type="file" accept=".gz,application/gzip" hidden data-backup-upload /></label>
      </div>
    </div>
    <label class="checkbox-label"><input type="checkbox" data-backup-schedule ${excluded ? "" : "checked"} /><span>Include ${escapeHtml(name)} in the daily backup schedule</span></label>
    ${userBackupSectionsHtml(status.sections)}
    <div class="user-backup-confirm hidden" data-backup-confirm></div>
    <div class="user-backup-group"><b>On this server</b>${localFiles.length ? localFiles.map((file) => fileRow(file)).join("") : `<p class="muted-copy">No local backups yet.</p>`}</div>
    ${destinations.length ? groups : `<p class="muted-copy">No remote backup destination is enabled.</p>`}
    <p class="message user-backup-status" role="status" aria-live="polite"></p>`;
}

async function loadPanel(details) {
  const name = details.dataset.userBackups;
  const body = details.querySelector("[data-user-backups-body]");
  try {
    const status = await request(name);
    const destinations = (status.destinations || []).filter((destination) => destination.enabled && destination.settings?.backupWatchHistory !== false);
    const remoteGroups = await Promise.all(destinations.map(async (destination) => {
      try {
        const result = await request(name, { method: "POST", body: { action: "list-remote-backups", destinationId: destination.id } });
        return { destination, files: result.files || [] };
      } catch (error) {
        return { destination, files: [], error: error.message };
      }
    }));
    renderPanel(body, name, status, remoteGroups);
  } catch (error) {
    body.innerHTML = `<p class="message" data-tone="error">${escapeHtml(error.message)}</p>`;
  }
}

function setStatus(details, text, tone = "muted") {
  const status = details.querySelector(".user-backup-status");
  if (!status) return;
  status.textContent = text;
  status.dataset.tone = tone;
}

async function saveDownload(response, filename) {
  const url = URL.createObjectURL(await response.blob());
  const link = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Restore and delete ask first, inside the panel.
function askFirst(details, text, confirmLabel, run) {
  const box = details.querySelector("[data-backup-confirm]");
  box.innerHTML = `<p>${text}</p><div class="user-option-actions"><button class="button-ghost sync-action-btn sync-tool-button" type="button" data-confirm-cancel>Cancel</button><button class="button-danger sync-action-btn sync-tool-button" type="button" data-confirm-ok>${escapeHtml(confirmLabel)}</button></div>`;
  box.classList.remove("hidden");
  box.scrollIntoView({ block: "nearest" });
  box.querySelector("[data-confirm-cancel]").onclick = () => box.classList.add("hidden");
  box.querySelector("[data-confirm-ok]").onclick = async () => {
    box.classList.add("hidden");
    await run();
  };
}

const RESTORE_WARNING = (name, file) => `Restore <b>${escapeHtml(file)}</b> into <b>${escapeHtml(name)}</b>? This replaces ${escapeHtml(name)}'s watch history, playstate and resume progress with the backup and pushes that state to their connected apps. Any ratings, watchlist, playlists or Up Next choices in the backup replace theirs too, without being pushed: playlists come back unlinked and the watchlist waits for Publish restored watchlist. It cannot be undone.`;

async function runAction(details, label, work, doneText) {
  setStatus(details, label);
  try {
    await work();
    setStatus(details, doneText, "success");
    await loadPanel(details);
    setStatus(details, doneText, "success");
  } catch (error) {
    setStatus(details, error.message, "error");
  }
}

// Every switch in "What to include" saves straight away, in order.
function saveSections(details) {
  const name = details.dataset.userBackups;
  syncUserBackupSectionsToggle(details);
  const payload = readUserBackupSections(details);
  const card = details.querySelector("[data-user-backup-sections]");
  setStatus(details, "Saving...");
  queueSectionsSave(card, async () => {
    try {
      await request(name, { method: "POST", body: payload });
      setStatus(details, payload.sections ? `Saved what ${name}'s backups include.` : `${name} follows the shared backup contents.`, "success");
    } catch (error) {
      await loadPanel(details);
      setStatus(details, error.message, "error");
    }
  });
}

async function handleFileAction(details, button) {
  const name = details.dataset.userBackups;
  const row = button.closest("[data-backup-file]");
  const file = row.dataset.backupFile;
  const destinationId = row.dataset.destId || "";
  const action = button.dataset.backupDo;
  if (action === "download") {
    try {
      const query = destinationId
        ? `?remoteDownload=${encodeURIComponent(file)}&destinationId=${encodeURIComponent(destinationId)}`
        : `?download=${encodeURIComponent(file)}`;
      await saveDownload(await request(name, { query }), file);
    } catch (error) {
      setStatus(details, error.message, "error");
    }
    return;
  }
  if (action === "delete") {
    askFirst(details, `Delete <b>${escapeHtml(file)}</b> from ${destinationId ? "the remote destination" : "this server"}?`, "Delete", () => runAction(
      details,
      `Deleting ${file}...`,
      () => request(name, { method: "POST", body: destinationId ? { action: "delete-remote-backup", destinationId, filename: file } : { action: "delete-backup", filename: file } }),
      `Deleted ${file}.`,
    ));
    return;
  }
  if (action === "restore") {
    askFirst(details, RESTORE_WARNING(name, file), "Restore", () => runAction(
      details,
      `Starting the restore for ${name}...`,
      () => request(name, { method: "POST", body: destinationId ? { action: "restore-remote-backup", destinationId, filename: file, clearMode: "wipe" } : { action: "restore", filename: file, clearMode: "wipe" } }),
      `Restore started for ${name}. It pushes the restored state to their apps in the background.`,
    ));
  }
}

async function uploadAndRestore(details, input) {
  const name = details.dataset.userBackups;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  setStatus(details, `Uploading ${file.name}...`);
  let uploaded;
  try {
    const result = await request(name, { method: "POST", query: `?upload=1&filename=${encodeURIComponent(file.name)}`, raw: file });
    uploaded = result.file?.name || result.file?.filename;
    await loadPanel(details);
  } catch (error) {
    setStatus(details, error.message, "error");
    return;
  }
  askFirst(details, RESTORE_WARNING(name, uploaded), "Restore", () => runAction(
    details,
    `Starting the restore for ${name}...`,
    () => request(name, { method: "POST", body: { action: "restore", filename: uploaded, clearMode: "wipe" } }),
    `Restore started for ${name}. It pushes the restored state to their apps in the background.`,
  ));
}

export function bindUserBackupsPanel(list, { authHeaders } = {}) {
  if (typeof authHeaders === "function") _authHeaders = authHeaders;
  list.addEventListener("toggle", (event) => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement) || !details.open || !details.matches("[data-user-backups]")) return;
    if (details.dataset.running !== "1" || details.dataset.loaded === "1") return;
    details.dataset.loaded = "1";
    loadPanel(details);
  }, true);
  list.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-backup-do]") : null;
    const details = button?.closest("[data-user-backups]");
    if (!details) return;
    const name = details.dataset.userBackups;
    if (button.dataset.backupDo === "backup-now") {
      runAction(details, `Backing up ${name}...`, () => request(name, { method: "POST", body: { action: "create", remote: true } }), `Backed up ${name}.`);
      return;
    }
    handleFileAction(details, button);
  });
  list.addEventListener("change", (event) => {
    const target = event.target;
    const details = target instanceof Element ? target.closest("[data-user-backups]") : null;
    if (!details) return;
    if (target.matches("[data-user-backup-sections-custom], [data-user-backup-section]")) {
      saveSections(details);
      return;
    }
    if (target.matches("[data-backup-upload]")) {
      uploadAndRestore(details, target);
      return;
    }
    if (target.matches("[data-backup-schedule]")) {
      const name = details.dataset.userBackups;
      runAction(
        details,
        "Saving...",
        () => request(name, { method: "POST", body: { action: "set-user-schedule", excluded: !target.checked } }),
        target.checked ? `${name} is in the daily backup schedule.` : `${name} is left out of the daily backup schedule.`,
      );
    }
  });
}
