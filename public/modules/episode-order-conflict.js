import { buildAuthHeaders } from "./auth.js?v=2.6.0.4.5";
import { escapeHtml, escapeAttribute } from "./utils.js?v=2.6.0.4.5";
import { state } from "./state.js?v=2.6.0.4.5";

const code = e => `S${String(e.season).padStart(2,"0")}E${String(e.episode).padStart(2,"0")}`;
const label = e => `${code(e)} · ${e.name || "Untitled episode"}`;

export function renderEpisodeOrderConflict(review) {
  const incoming = review.media?.incoming || {};
  return `<article class="manual-watch-review-card source-mismatch-review-card"><div class="manual-watch-review-main"><h3>${escapeHtml(review.title)}</h3><p>Earlier watch history conflicts with ${escapeHtml(incoming.name || "an incoming episode")}. No watched state was changed.</p><button class="button-primary" type="button" data-order-conflict="${escapeAttribute(review.id)}">Review episode identity</button></div></article>`;
}

// One card per show: every conflicting episode is a row with its own repair button (same click handler as above).
export function renderEpisodeOrderConflictGroup(reviews = []) {
  const first = reviews[0] || {};
  const count = reviews.length;
  const summary = `${count} episode${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} checking. Plekt has an earlier watch for ${count === 1 ? "this episode" : "each of these episodes"} that may belong to a different episode of this show. Nothing has been changed. Pick the right episode for each one.`;
  const rows = reviews.map((review) => `<li class="episode-order-conflict-row"><span class="episode-order-conflict-title">${escapeHtml(review.title || "Episode")}</span><button class="button-primary" type="button" data-order-conflict="${escapeAttribute(review.id)}">Choose episode</button></li>`).join("");
  // Collapsed by default so a long show does not fill the page; the summary names the show and the count.
  return `<article class="manual-watch-review-card source-mismatch-review-card episode-order-conflict-group"><details class="manual-watch-review-main episode-order-conflict-details"><summary class="episode-order-conflict-summary"><span class="episode-order-conflict-heading"><h3>${escapeHtml(first.show_title || first.title || "Show")}</h3><span class="episode-order-conflict-count">${count} to check</span></span></summary><p>${summary}</p><ul class="episode-order-conflict-list">${rows}</ul></details></article>`;
}

async function request(id, action, body = {}) {
  const response = await fetch(`/api/manual-watch-review/${encodeURIComponent(id)}/${action}`, { method:"POST", headers:{...buildAuthHeaders(state.token),"Content-Type":"application/json"}, body:JSON.stringify(body), cache:"no-store" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Could not review this conflict.");
  return result;
}

if (typeof document !== "undefined") document.addEventListener("click", async event => {
  const button = event.target.closest?.("[data-order-conflict]");
  if (!button) return;
  button.disabled = true;
  const id = button.dataset.orderConflict;
  try {
    const preview = await request(id, "episode-order-preview");
    const dialog = document.createElement("dialog");
    dialog.className = "edit-dialog glass-panel";
    dialog.setAttribute("aria-labelledby", "episode-order-conflict-title");
    dialog.innerHTML = `<h3 id="episode-order-conflict-title">Review episode identity</h3><p>Earlier watch: ${escapeHtml(preview.row.title)} (${escapeHtml(preview.row.watchedAt || "date unknown")}, ${escapeHtml(preview.row.source)}).</p><p>Incoming episode: ${escapeHtml(label(preview.incoming))}. Choose which episode the earlier watch represents. Its watched or progress state may move with it. A backup is saved before repair.</p><div>${preview.options.map((option,index) => `<label><input type="radio" name="episode-order-choice" value="${index}"> ${escapeHtml(label(option.displayed))} in ${escapeHtml(preview.order)} → ${escapeHtml(label(option.aired))} aired</label><br>`).join("") || "No verified candidates are available."}</div><p role="status"></p><div class="edit-dialog-actions"><button type="button" data-cancel>Cancel</button><button class="button-primary" type="button" data-confirm>Confirm and repair</button></div>`;
    document.body.append(dialog);
    dialog.addEventListener("close", () => { dialog.remove(); if (button.isConnected) button.focus(); });
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    dialog.querySelector("[data-confirm]").onclick = async () => {
      const choice = dialog.querySelector('input[name="episode-order-choice"]:checked');
      if (!choice) { dialog.querySelector('[role="status"]').textContent = "Choose the episode first."; return; }
      const option = preview.options[Number(choice.value)];
      dialog.querySelector("[data-confirm]").disabled = true;
      try { await request(id, "episode-order-repair", { revision:preview.revision, airedId:option.airedId, dvdId:option.dvdId, confirm:true }); dialog.close(); window.location.reload(); }
      catch (error) { dialog.querySelector('[role="status"]').textContent = error.message; dialog.querySelector("[data-confirm]").disabled = false; }
    };
    button.disabled = false;
    dialog.showModal();
  } catch (error) { window.alert(error.message); }
  finally { button.disabled = false; }
});
