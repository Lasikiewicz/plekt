// The "Report an issue" dialog, for a movie, a show, a season or an episode. Which record of Seerr it belongs to, and
// whose name is on it, is worked out by the server.
import { escapeHtml } from "./utils.js?v=2.8.0.0.13";
import { openRequestDialog } from "./seerr-request-options.js?v=2.8.0.0.13";
import { forWhom, loadSeerrStatus, postToSeerr, sayMessage } from "./seerr-requests.js?v=2.8.0.0.13";

const TYPES = { video: "Video", audio: "Audio", subtitles: "Subtitles", other: "Other" };
// As in server/src/routes/seerrIssues.js.
const MAX_MESSAGE = 2000;

/** ", season 2, episode 3", or nothing for the whole title. */
function placeText(season, episode) {
  if (season === null) return "";
  return `, ${season === 0 ? "specials" : `season ${season}`}${episode === null ? "" : `, episode ${episode}`}`;
}

export function openIssueDialog({ mediaType, mediaId, season = null, episode = null, title = "", opener = null }) {
  const dialog = openRequestDialog({
    opener,
    heading: "Report an issue",
    introHtml: `Tell Seerr${escapeHtml(forWhom())} what is wrong with ${title ? `<strong>${escapeHtml(title)}</strong>` : `this ${mediaType === "movie" ? "movie" : "show"}`}${escapeHtml(placeText(season, episode))}.`,
    bodyHtml: `
      <label class="seerr-advanced-field"><span>What is the problem with?</span>
        <select class="field seerr-issue-type">${Object.entries(TYPES).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select>
      </label>
      <label class="seerr-advanced-field"><span>What is wrong?</span>
        <textarea class="field seerr-issue-message" rows="4" maxlength="${MAX_MESSAGE}"></textarea>
      </label>`,
    submitLabel: "Send report",
  });
  const { overlay, submit, message } = dialog;
  submit.disabled = false;
  submit.addEventListener("click", async () => {
    if (submit.disabled || !dialog.isCurrent()) return;
    const text = overlay.querySelector(".seerr-issue-message").value.trim();
    if (!text) {
      message.textContent = "Say what is wrong first.";
      overlay.querySelector(".seerr-issue-message").focus();
      return;
    }
    message.textContent = "";
    const body = { mediaType, mediaId, issueType: overlay.querySelector(".seerr-issue-type").value, message: text, ...(season === null ? {} : { season }), ...(episode === null ? {} : { episode }) };
    const result = await postToSeerr("/api/seerr/issue", body, { button: submit, busyLabel: "Sending…", doneLabel: "Sent" });
    if (!result) return;
    if (result.ok === true) {
      sayMessage("Reported on Seerr.", "success");
      dialog.close();
      return;
    }
    const said = result.error || "Plekt could not send the report.";
    message.textContent = said;
    // With the dialog closed meanwhile, there is no other place to read it.
    if (!overlay.isConnected) sayMessage(said, "error");
    // It may have arrived, and Seerr takes the same report twice.
    if (result.unsure || result.unreached) submit.disabled = true;
    // The page offered what Seerr does not take, so it is checked again.
    if (["no_record", "not_reporter"].includes(result.code)) void loadSeerrStatus(mediaType, mediaId, { force: true });
  });
}
