import { escapeHtml, escapeAttribute } from "./utils.js?v=2.8.0.0.13";
import { saveTrackerDirection, TRACKER_DIRECTION_REQUIRED, trackerDirectionMarkup } from "./tracker-direction.js?v=2.8.0.0.13";

// Status comes from the server registry. No separate frontend provider list
// can expose a tracker whose synchronization is still gated off.
export function createOnboardingTrackers({ suggestedChoice = () => true, getStatus, api, renderSetupPage, loadSetupStatus, setMessage, persistImportChoice = null, sessionKey = () => "" }) {
  const flows = new Map();
  const timers = new Map();
  const preferences = new Map();
  const directions = new Map();
  let refusedFor = null; // The tracker the "choose first" message on screen is about.
  const choices = new Map();
  const connecting = new Set();
  // Whose codes are on screen. Another sign-in on the same page starts empty.
  let restoredFor = null;
  const providers = () => getStatus()?.trackers || [];
  const importState = (provider) => getStatus()?.onboarding?.backgroundImports?.trackers?.[provider];
  // Prefer the in-step choice, then the saved setup intent / goal default.
  // Do not read backgroundImports.enabled here: cancel and restart-recovery
  // set enabled=false for progress UI and would uncheck the boxes on Back.
  const selected = (provider) => (choices.has(provider) ? choices.get(provider) : suggestedChoice(provider, provider));

  function render(goalHtml = "") {
    // Goal card and tracker cards share one grid so the gap under the goal
    // matches the gap between Trakt and Simkl.
    const cards = providers().map((tracker) => {
      const { provider, label, connected } = tracker;
      const flow = flows.get(provider);
      const info = importState(provider);
      return `<section class="settings-card setup-trakt-card" data-setup-server="${escapeAttribute(provider)}">
          <div class="setup-trakt-heading"><span class="setup-tracker-title"><img class="user-card-server-icon" src="/icons/${escapeAttribute(provider)}.svg?v=2.8.0.0.13" alt="" /><b>${escapeHtml(label)}</b></span><span class="badge${connected ? " badge-success" : ""}">${connected ? "Connected" : "Not connected"}</span></div>
          ${connected ? `
            <div class="setup-tracker-options">
              <div class="setup-tracker-choice-box"><label class="checkbox-label setup-import-toggle-label"><input type="checkbox" data-setup-import-toggle="${escapeAttribute(provider)}" ${selected(provider) ? "checked" : ""} />Import watch history from ${escapeHtml(label)}</label></div>
              <div class="setup-tracker-choice-box"><label class="checkbox-label tracker-date-preference"><input type="checkbox" data-setup-tracker-date-pref="${escapeAttribute(provider)}" ${tracker.preferEarlierWatchedDate !== false ? "checked" : ""} /><span>Prefer ${escapeHtml(label)}'s earlier watch date when Plex, Emby or Jellyfin later report the same title</span></label></div>
              <div class="setup-tracker-choice-box">${trackerDirectionMarkup(provider, label, tracker.syncDirection || "unknown", { scope: "setup" })}</div>
            </div>
            ${info?.status === "importing" ? `<p class="muted-copy">Importing… ${info.itemCount ?? 0} items so far.</p>` : ""}
            ${info?.status === "failed" ? `<p class="muted-copy is-error">${escapeHtml(info.error || "Import failed")} <button type="button" class="button-ghost button-small" data-setup-import-retry="1">Retry</button></p>` : ""}`
          : flow ? `<p>Go to <a href="${escapeAttribute(flow.verificationUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(flow.verificationUrl)}</a> and enter this code:</p><p class="setup-trakt-code">${escapeHtml(flow.userCode)}</p><p class="muted-copy">Waiting for confirmation… The code expires at ${escapeHtml(new Date(flow.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}.</p>
            <button type="button" class="button-ghost" data-setup-tracker-cancel="${escapeAttribute(provider)}" ${flow.cancelling ? "disabled" : ""}>Cancel</button>`
          : `<p class="muted-copy">If you choose Two-way, turn off other plugins that write to ${escapeHtml(label)}, so plays are not sent twice.</p>
            ${trackerDirectionMarkup(provider, label, directions.get(provider) || "", { scope: "setup" })}
            <label class="checkbox-label setup-trakt-date-pref"><input type="checkbox" data-setup-tracker-date-pref="${escapeAttribute(provider)}" ${preferences.get(provider) !== false ? "checked" : ""} /><span>Prefer ${escapeHtml(label)}’s watched date when it is earlier than a media server’s</span></label>
            <button type="button" class="button-primary" data-setup-tracker-connect="${escapeAttribute(provider)}" ${connecting.has(provider) ? "disabled" : ""}>Connect ${escapeHtml(label)}</button>`}
        </section>`;
    }).join("") || '<p class="muted-copy">No watch trackers are currently available. Continue to connect your media servers.</p>';
    return `<p class="muted-copy setup-step-intro setup-step-intro--nowrap">Connect any watch trackers you use, or skip this step. Selected imports start when you press Continue.</p>
      <div class="setup-tracker-grid">${goalHtml}${cards}</div>`;
  }

  function schedule(provider) {
    clearTimeout(timers.get(provider));
    const flow = flows.get(provider);
    if (!flow) return;
    timers.set(provider, setTimeout(() => check(provider), Math.max(2, Number(flow.intervalSeconds) || 5) * 1000));
  }

  async function connect(provider) {
    const tracker = providers().find((entry) => entry.provider === provider);
    if (!tracker || connecting.has(provider)) return;
    if (!directions.get(provider)) { refusedFor = provider; setMessage(TRACKER_DIRECTION_REQUIRED(tracker.label), "error"); return; }
    connecting.add(provider);
    try {
      const flow = await api(`/api/tracker-auth/${encodeURIComponent(provider)}/start`, {
        method: "POST", body: JSON.stringify({ preferEarlierWatchedDate: preferences.get(provider) !== false, syncDirection: directions.get(provider) }),
      });
      const activation = new URL(flow.verificationUrl);
      if (activation.protocol !== "https:") throw new Error("The tracker returned an invalid activation URL.");
      flows.set(provider, flow);
      schedule(provider);
    } catch (error) { setMessage(error.message, "error"); }
    finally { connecting.delete(provider); renderSetupPage(); }
  }

  // After a refresh or a restart: a code this browser session is still waiting on comes back.
  async function restoreFlows() {
    const session = sessionKey();
    if (restoredFor === session) return;
    restoredFor = session;
    for (const timer of timers.values()) clearTimeout(timer);
    flows.clear();
    const found = await Promise.all(providers().filter((tracker) => !tracker.connected).map(async ({ provider }) => {
      const { flow } = await api(`/api/tracker-auth/${encodeURIComponent(provider)}/pending`);
      if (!flow || flows.has(provider) || session !== sessionKey() || new URL(flow.verificationUrl).protocol !== "https:") return false;
      flows.set(provider, flow);
      schedule(provider);
      return true;
    })).catch(() => { restoredFor = null; return []; });
    if (found.some(Boolean)) renderSetupPage();
  }

  async function cancel(provider) {
    const flow = flows.get(provider);
    if (!flow || flow.cancelling) return;
    flow.cancelling = true;
    renderSetupPage();
    try {
      const { status } = await api(`/api/tracker-auth/${encodeURIComponent(provider)}/${encodeURIComponent(flow.flowId)}/cancel`, { method: "POST" });
      clearTimeout(timers.get(provider));
      if (flows.get(provider) === flow) flows.delete(provider);
      // Approved a moment before the cancel arrived.
      if (status === "completed") await loadSetupStatus();
    } catch (error) {
      flow.cancelling = false;
      setMessage(error.message, "error");
    }
    renderSetupPage();
  }

  async function check(provider) {
    clearTimeout(timers.get(provider));
    const flow = flows.get(provider);
    if (!flow || flow.checking) return;
    flow.checking = true;
    try {
      const result = await api(`/api/tracker-auth/${encodeURIComponent(provider)}/${encodeURIComponent(flow.flowId)}/status`);
      if (flows.get(provider) !== flow) return;
      if (result.status === "completed") {
        flows.delete(provider);
        await loadSetupStatus();
      } else if (["expired", "denied", "failed"].includes(result.status)) {
        const error = new Error(`${providers().find((entry) => entry.provider === provider)?.label || provider} authorization expired or was denied. Try again.`);
        error.terminal = true;
        throw error;
      } else {
        flow.intervalSeconds = Math.max(Number(flow.intervalSeconds) || 5, Number(result.retryAfter) || 0);
        schedule(provider);
      }
    } catch (error) {
      if (flows.get(provider) !== flow || flow.cancelling) return;
      if (error.terminal || [400, 401, 403, 404, 409, 410].includes(error.status) || Date.now() >= flow.expiresAt) {
        flows.delete(provider);
        setMessage(error.message, "error");
        renderSetupPage();
      } else schedule(provider);
    } finally { flow.checking = false; }
  }

  function patchLocalImport(provider, patch) {
    const onboarding = getStatus()?.onboarding;
    if (!onboarding) return;
    const trackers = { ...(onboarding.backgroundImports?.trackers || {}) };
    trackers[provider] = { ...(trackers[provider] || {}), ...patch };
    onboarding.backgroundImports = { ...(onboarding.backgroundImports || {}), trackers };
  }

  async function startImports() {
    try {
      const connected = providers().filter((tracker) => tracker.connected);
      // Snapshot intent before POSTs so a cancelled run or stale enabled=false
      // cannot uncheck the boxes when the user returns to this step.
      for (const { provider } of connected) {
        const enabled = selected(provider);
        choices.set(provider, enabled);
        if (typeof persistImportChoice === "function") persistImportChoice(provider, enabled);
      }
      await Promise.all(connected.map(async ({ provider }) => {
        const existing = importState(provider);
        const enabled = selected(provider);
        // Restart cancelled/interrupted imports when still selected.
        if (existing && existing.enabled === enabled && existing.status !== "not_started" && existing.status !== "cancelled") return;
        await api("/api/setup/import", { method: "POST", body: JSON.stringify({ target: provider, action: enabled ? "start" : "cancel" }) });
        patchLocalImport(provider, enabled
          ? { enabled: true, status: existing?.status === "complete" ? "complete" : "importing", error: null }
          : { enabled: false, status: "cancelled" });
      }));
      choices.clear();
      // Do not refresh setup status here. A late /api/setup/status response still
      // has currentStep=trackers and would overwrite Continue's advance.
      return true;
    } catch (error) {
      setMessage(error.message, "error");
      await loadSetupStatus();
      // Throw so wizard Continue can show the reason above the buttons; the
      // shared message line lives on the sign-in panel the wizard hides.
      throw error;
    }
  }

  return {
    render, connect, cancel, restoreFlows, startImports,
    hasSelectedImports: () => providers().some((tracker) => tracker.connected && selected(tracker.provider)),
    isImportSelected: selected,
    checkFlows: () => Promise.all([...flows.keys()].map(check)),
    resetChoices: () => choices.clear(),
    setImportChoice: (provider, enabled) => choices.set(provider, enabled),
    handleChange(target) {
      const directionOf = target.closest?.("[data-tracker-direction]")?.dataset.trackerDirection;
      if (directionOf) {
        const tracker = providers().find((entry) => entry.provider === directionOf);
        directions.set(directionOf, target.value);
        if (refusedFor === directionOf) { refusedFor = null; setMessage(""); }
        if (tracker?.connected) {
          saveTrackerDirection(api, directionOf, target.value)
            .then(() => { tracker.syncDirection = target.value; })
            .catch((error) => { setMessage(error.message, "error"); renderSetupPage(); });
        }
        return true;
      }
      if (!target.matches("[data-setup-tracker-date-pref]")) return false;
      const provider = target.dataset.setupTrackerDatePref;
      preferences.set(provider, target.checked);
      if (providers().some((tracker) => tracker.provider === provider && tracker.connected)) {
        api(`/api/tracker-connections/${encodeURIComponent(provider)}`, { method: "PATCH", body: JSON.stringify({ preferEarlierWatchedDate: target.checked }) })
          .catch((error) => setMessage(error.message, "error"));
      }
      return true;
    },
  };
}
