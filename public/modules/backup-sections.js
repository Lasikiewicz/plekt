// What goes into watch-history backups besides watch history: ratings, watchlist,
// playlists and Up Next choices. The install administrator picks them for
// everyone in Settings → Backup and can change them per user on the Users page;
// everyone else sees their sections read-only (Settings and /setup).
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.4.0.0.6";

export const BACKUP_SECTION_LABELS = {
  ratings: "Ratings",
  watchlist: "Watchlist",
  lists: "Playlists",
  upNext: "Up Next choices",
};

const SECTIONS = Object.keys(BACKUP_SECTION_LABELS);

export function backupSectionsText(sections = []) {
  return ["Watch history", ...SECTIONS.filter((id) => sections.includes(id)).map((id) => BACKUP_SECTION_LABELS[id])].join(", ");
}

// Read-only line for users and promoted admins.
export function backupSectionsLine(status) {
  if (!status || !Array.isArray(status.effective)) return "";
  return `<p class="muted-copy backup-sections-line">Your backups include: ${escapeHtml(backupSectionsText(status.effective))}.</p>`;
}

function checkboxes(selected = [], { name = "backup-section", disabled = false } = {}) {
  return `
    <label class="checkbox-label"><input type="checkbox" checked disabled /><span>Watch history (always included)</span></label>
    ${SECTIONS.map((id) => `<label class="checkbox-label"><input type="checkbox" data-${name}="${escapeAttribute(id)}"${selected.includes(id) ? " checked" : ""}${disabled ? " disabled" : ""} /><span>${escapeHtml(BACKUP_SECTION_LABELS[id])}</span></label>`).join("")}`;
}

function checkedSections(root, name = "backup-section") {
  return [...root.querySelectorAll(`input[data-${name}]`)].filter((input) => input.checked).map((input) => input.getAttribute(`data-${name}`));
}

// Settings → Backup, install administrator: the shared choice for every user.
// post(payload) sends a /api/watch-backups action; onSaved reloads the status.
export function renderBackupSectionsSettings(container, status, { post, onSaved, setMessage = () => {} } = {}) {
  if (!container || !status) return;
  container.innerHTML = `
    <div class="backup-sections">
      <b>What to include</b>
      <p class="muted-copy">Applies to every user's backups unless you change it for a user on the Users page. Restoring a backup replaces each of these with the backup's copy; playlists come back unlinked from media-server playlists, and a restored watchlist waits for <b>Publish restored watchlist</b>.</p>
      <div class="backup-sections-options">${checkboxes(status.shared || [])}</div>
      <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-backup-sections-save>Save</button>
    </div>`;
  container.querySelector("[data-backup-sections-save]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await post({ action: "set-default-sections", sections: checkedSections(container) });
      setMessage(`Backups now include: ${backupSectionsText(result.sections || [])}.`, "success");
      await onSaved?.();
    } catch (error) {
      setMessage(error.message || "Could not save backup contents.", "error");
    } finally {
      button.disabled = false;
    }
  });
}

// Users page card: follow the shared choice or pick this user's own.
export function userBackupSectionsHtml(status) {
  if (!status) return "";
  const custom = Array.isArray(status.override);
  return `
    <div class="backup-sections user-backup-sections" data-user-backup-sections>
      <b>What to include</b>
      <label class="checkbox-label"><input type="checkbox" data-user-backup-sections-custom${custom ? " checked" : ""} /><span>Choose for this user (otherwise: ${escapeHtml(backupSectionsText(status.shared || []))})</span></label>
      <div class="backup-sections-options">${checkboxes(custom ? status.override : status.shared || [], { name: "user-backup-section", disabled: !custom })}</div>
      <button type="button" class="button-ghost sync-action-btn sync-tool-button" data-backup-do="save-sections">Save</button>
    </div>`;
}

// The "set-user-sections" payload; sections: null returns the user to the shared choice.
export function readUserBackupSections(root) {
  const custom = root.querySelector("[data-user-backup-sections-custom]")?.checked === true;
  return { action: "set-user-sections", sections: custom ? checkedSections(root, "user-backup-section") : null };
}

export function syncUserBackupSectionsToggle(root) {
  const custom = root.querySelector("[data-user-backup-sections-custom]")?.checked === true;
  root.querySelectorAll("input[data-user-backup-section]").forEach((input) => { input.disabled = !custom; });
}
