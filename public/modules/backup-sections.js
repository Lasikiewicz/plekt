// What goes into watch-history backups besides watch history: ratings, watchlist,
// playlists and Up Next choices. The install administrator picks them for
// everyone in Settings → Backup and can change them per user on the Users page;
// everyone else sees their sections read-only (Settings and /setup). Both admin
// cards save on every switch change; there is no Save button.
import { escapeAttribute, escapeHtml } from "./utils.js?v=2.4.0.0.11";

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

function switches(selected = [], name = "backup-section") {
  return SECTIONS.map((id) => `<label class="checkbox-label"><input type="checkbox" data-${name}="${escapeAttribute(id)}"${selected.includes(id) ? " checked" : ""} /><span>${escapeHtml(BACKUP_SECTION_LABELS[id])}</span></label>`).join("");
}

function checkedSections(root, name = "backup-section") {
  return [...root.querySelectorAll(`input[data-${name}]`)].filter((input) => input.checked).map((input) => input.getAttribute(`data-${name}`));
}

// Runs saves for one card in order, so the last switch change is the one that sticks.
const saveQueues = new WeakMap();
export function queueSectionsSave(root, work) {
  const next = (saveQueues.get(root) || Promise.resolve()).then(work, work);
  saveQueues.set(root, next.catch(() => {}));
  return next;
}

// Settings → Backup, install administrator: the shared choice for every user.
// post(payload) sends a /api/watch-backups action; onSaved reloads the status.
export function renderBackupSectionsSettings(container, status, { post, onSaved, setMessage = () => {} } = {}) {
  if (!container || !status) return;
  container.innerHTML = `
    <div class="backup-sections">
      <b>What to include</b>
      <p class="muted-copy">Applies to every user's backups unless you change it for a user on the Users page. Restoring a backup replaces each of these with the backup's copy; playlists come back unlinked from media-server playlists, and a restored watchlist waits for <b>Publish restored watchlist</b>.</p>
      <p class="muted-copy">Watch history is always included.</p>
      <div class="backup-sections-options">${switches(status.shared || [])}</div>
    </div>`;
  container.querySelector(".backup-sections-options")?.addEventListener("change", () => {
    const sections = checkedSections(container);
    queueSectionsSave(container, async () => {
      try {
        const result = await post({ action: "set-default-sections", sections });
        setMessage(`Backups now include: ${backupSectionsText(result.sections || [])}.`, "success");
      } catch (error) {
        setMessage(error.message || "Could not save backup contents.", "error");
      }
      await onSaved?.();
    });
  });
}

// Users page card: follow the shared choice or pick this user's own.
export function userBackupSectionsHtml(status) {
  if (!status) return "";
  const custom = Array.isArray(status.override);
  return `
    <div class="backup-sections user-backup-sections" data-user-backup-sections data-custom="${custom ? "1" : "0"}">
      <div class="backup-sections-head">
        <b>What to include</b>
        <label class="checkbox-label"><input type="checkbox" data-user-backup-sections-custom${custom ? " checked" : ""} /><span>Choose for this user</span></label>
      </div>
      <p class="muted-copy backup-sections-shared">Shared choice: ${escapeHtml(backupSectionsText(status.shared || []))}</p>
      <p class="muted-copy backup-sections-own">Watch history is always included.</p>
      <div class="backup-sections-options backup-sections-own">${switches(custom ? status.override : status.shared || [], "user-backup-section")}</div>
    </div>`;
}

// The "set-user-sections" payload; sections: null returns the user to the shared choice.
export function readUserBackupSections(root) {
  const custom = root.querySelector("[data-user-backup-sections-custom]")?.checked === true;
  return { action: "set-user-sections", sections: custom ? checkedSections(root, "user-backup-section") : null };
}

export function syncUserBackupSectionsToggle(root) {
  const custom = root.querySelector("[data-user-backup-sections-custom]")?.checked === true;
  const card = root.querySelector("[data-user-backup-sections]");
  if (card) card.dataset.custom = custom ? "1" : "0";
}
