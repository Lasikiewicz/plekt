// Full Sync wizard, Pull in step: the "episode order" explanation and the optional switch.
// Pure string builders and copy, no fetches. The controller (full-sync-wizard.js) sends the
// switch to the existing /api/episode-order route, and only after the user confirms.
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const PROVIDER_NAMES = { plex: "Plex", emby: "Emby", jellyfin: "Jellyfin", silo: "Silo" };

// The app's own name (Plex, Emby) when it names one server in the block; the server's label when two share an app.
const nameOf = (prompt, server, serverLabel) => (prompt.servers.filter((other) => other.provider === server.provider).length === 1 && PROVIDER_NAMES[server.provider]) || serverLabel(server.connectionId) || PROVIDER_NAMES[server.provider] || "A server";
const joinNames = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
// Server names grouped by the order they use, so one sentence can cover several servers.
function serversByOrder(prompt, serverLabel) {
  const groups = new Map();
  for (const server of prompt.servers) {
    const name = nameOf(prompt, server, serverLabel);
    const group = groups.get(server.order) || groups.set(server.order, { label: server.label, names: [] }).get(server.order);
    group.names.push(name);
  }
  return [...groups.values()];
}

// The plain-words explanation of one show: what Plekt uses, what the server uses, one real example.
export function episodeOrderExplanation(prompt, serverLabel = () => "") {
  const groups = serversByOrder(prompt, serverLabel);
  const allSame = prompt.servers.every((server) => server.same);
  const serverSentence = groups.map((group) => `${joinNames(group.names)} ${allSame ? "also " : ""}${group.names.length === 1 ? "uses" : "use"} ${group.label}`).join(". ");
  const withExample = prompt.servers.find((server) => server.example);
  const exampleServer = withExample && nameOf(prompt, withExample, serverLabel);
  const example = withExample && !allSame
    ? `For example, ${exampleServer}'s ${withExample.example.serverCode}${withExample.example.title ? ` (${withExample.example.title})` : ""} is ${withExample.example.airedCode} in aired order.`
    : "";
  const reason = allSame
    ? "So there is nothing to switch."
    : prompt.switchTo
      ? "That is why these episodes can't be matched to the right episode in Plekt automatically."
      : "That is why Plekt can't place these episodes automatically.";
  const heading = allSame ? `${prompt.showTitle}: numbering is the same everywhere` : `${prompt.showTitle}: the episode numbering differs`;
  const unplaced = allSame ? "Some episodes still can't be placed, because Plekt can't match them to an aired episode yet." : "";
  return { heading, plekt: `Plekt uses ${prompt.plektLabel} for this show.`, servers: `${serverSentence}.`, example, reason, unplaced };
}

export const keepChoiceLabel = () => "Keep Plekt's order";
export const switchChoiceLabel = (prompt) => `Switch Plekt to ${prompt.switchLabel} for ${prompt.showTitle}`;

// What the switch does, read from changeEpisodeOrder (server/src/utils/episodeOrder.js): it saves the
// show's order setting in Plekt and nothing else. It rewrites no watch row and writes to no server.
export function switchConfirmCopy(prompt) {
  const order = prompt.switchLabel;
  const parts = [
    "This is a change in Plekt. No media server is written by the switch.",
    `Plekt will number ${prompt.showTitle}'s episodes in ${order} and read each server's episode numbers for this show as ${order} numbers, translating them to the aired episode before it saves a watch or sends one to a tracker.`,
    "Watched history already in Plekt is not rewritten or deleted. Each watch stays on its aired episode and is shown under its new number. An episode Plekt can't match between the two orders is flagged for numbering review.",
  ];
  if (prompt.simklConnected) parts.push(`Simkl can't use this order, so ${prompt.showTitle}'s watches will not be sent to Simkl.`);
  parts.push("The items in the list below are not decided by this switch. You can change the order back from the show's Episode order menu.");
  return { title: `Switch Plekt to ${order} for ${prompt.showTitle}?`, body: parts.join(" "), confirm: `Switch to ${order}` };
}

// Asks first and sends the switch only when the answer is yes; the order change is the only call it makes.
// `confirm(title, body, { confirmLabel })` resolves true on confirm; `api(path, { method, body })` is the wizard's fetch.
export async function switchEpisodeOrder(prompt, { confirm, api }) {
  if (!prompt?.switchTo) return false;
  const copy = switchConfirmCopy(prompt);
  if (!(await confirm(copy.title, copy.body, { confirmLabel: copy.confirm }))) return false;
  const current = await api(`/api/episode-order?tvdbId=${encodeURIComponent(prompt.tvdbId)}`);
  await api("/api/episode-order", { method: "POST", body: { tvdbId: prompt.tvdbId, order: prompt.switchTo, revision: current.revision, confirm: true, ...(prompt.simklConnected ? { acknowledgeSimkl: true } : {}) } });
  return true;
}

// One block per show, above the decision list. `choices` maps a show's TVDB id to "switch" or "keep" (default keep).
export function episodeOrderPanelHtml(prompts = [], { serverLabel = () => "", choices = new Map(), disabled = false } = {}) {
  if (!prompts.length) return "";
  return prompts.map((prompt) => {
    const text = episodeOrderExplanation(prompt, serverLabel);
    const id = esc(prompt.tvdbId);
    const picked = prompt.switchTo && choices.get(prompt.tvdbId) === "switch" ? "switch" : "keep";
    const question = prompt.switchTo ? `<fieldset class="full-sync-order-choice"${disabled ? " disabled" : ""}>
        <legend>Should Plekt use ${esc(prompt.switchLabel)} for ${esc(prompt.showTitle)} too?</legend>
        <label><input type="radio" name="fs-order-${id}" value="keep" data-fs-order-choice="${id}"${picked === "keep" ? " checked" : ""}> ${esc(keepChoiceLabel())}</label>
        <label><input type="radio" name="fs-order-${id}" value="switch" data-fs-order-choice="${id}"${picked === "switch" ? " checked" : ""}> ${esc(switchChoiceLabel(prompt))}</label>
        <button type="button" class="button-ghost button-small" data-fs-action="order-switch" data-tvdb="${id}"${picked === "switch" && !disabled ? "" : " disabled"}>Review the switch</button>
        <small class="muted-copy">Nothing changes until you confirm.</small>
      </fieldset>` : "";
    return `<section class="full-sync-tile full-sync-order" aria-label="Episode order for ${esc(prompt.showTitle)}">
      <div class="full-sync-tile-head"><strong>${esc(text.heading)}</strong></div>
      <ul class="full-sync-lines">${[text.plekt, text.servers, text.example, text.reason, text.unplaced].filter(Boolean).map((line) => `<li>${esc(line)}</li>`).join("")}</ul>
      ${question}
    </section>`;
  }).join("");
}
