import { getWebhookPath, getWebhookToken } from "./auth.js?v=2.8.0.0.12";
import { escapeHtml, escapeAttribute, serviceIconMarkup } from "./utils.js?v=2.8.0.0.12";
import { webhookTestButton } from "./webhook-test.js?v=2.8.0.0.12";
import { loopbackWebhookWarning } from "./webhook-address.js?v=2.8.0.0.12";

function webhookAckMethod(ack) {
  const method = String(ack?.method || "").trim();
  return method === "plugin" || method === "webhook" ? method : "";
}

function webhookMethodLabel(provider, method) {
  if (method === "plugin") return provider === "jellyfin" ? "Plekt Jellyfin plugin" : "Plekt Emby plugin";
  return provider === "jellyfin" ? "Jellyfin Webhooks plugin" : "built-in Emby webhook";
}

function webhookMethodConfirmation(provider, method, ack = null, {
  dataAttr = "data-settings-webhook-ack",
  namePrefix = "",
} = {}) {
  const checked = webhookAckMethod(ack) === method;
  return `
    <div class="setup-webhook-confirmation-row" style="display: flex; align-items: center; justify-content: flex-end; gap: var(--space-2); flex-wrap: wrap; margin-top: var(--space-3);">
      ${webhookTestButton(provider)}
      <label class="field-label setup-webhook-confirmation" style="margin: 0;" title="I have configured the ${escapeAttribute(webhookMethodLabel(provider, method))}">
        <input type="radio" name="${escapeAttribute(`${namePrefix}${provider}-webhook-method`)}" ${dataAttr}="${escapeAttribute(provider)}" data-webhook-method="${escapeAttribute(method)}" ${checked ? "checked" : ""} />
        ${method === "plugin" ? "Plugin configured" : "Webhook configured"}
      </label>
    </div>
  `;
}

function snippet(code, language = "text") {
  const trimmed = String(code).trim();
  return `
    <div class="copy-block">
      <button class="copy-button" type="button" data-copy="${escapeAttribute(trimmed)}" aria-label="Copy ${escapeHtml(language)} snippet">Copy</button>
      <pre><code>${escapeHtml(trimmed)}</code></pre>
    </div>
  `;
}

export function adminTokenGuide() {
  return `
    <div class="credential-guide" style="display: grid; gap: var(--space-3);">
      <p style="margin: 0; color: var(--muted); font-size: 0.85rem; line-height: 1.5;">
        The local username and password for this self-hosted instance.
      </p>
      <ol style="display: grid; gap: var(--space-2); margin: 0; padding-left: 1.2rem; line-height: 1.5; font-size: 0.82rem; color: var(--text);">
        <li><b>Default credentials:</b> Username is <code>admin</code> on first run. If <code>ADMIN_PASSWORD</code> isn't set, a random password is generated and printed once to the server console.</li>
        <li><b>Environment overrides:</b> Set <code>ADMIN_USERNAME</code> and <code>ADMIN_PASSWORD</code> as environment variables (for example, in <code>docker-compose.yml</code>) to override a fresh install.</li>
        <li><b>In-app management:</b> Once you change credentials in Settings, Plekt manages them itself and stops reading the environment variables.</li>
        <li><b>Webhook secrets:</b> A separate secret token, not this password, is what secures webhooks. Rotate it any time without affecting your admin login.</li>
      </ol>
    </div>
  `;
}

export function plexAccountGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>Connect with your Plex account</b>
      <ol>
        <li>Choose <b>Connect Plex account</b>. Plekt opens Plex sign-in in a new window.</li>
        <li>Sign in and approve Plekt. When the account is verified, this dialog lists every server on the account with its libraries.</li>
        <li>Tick the libraries Plekt should monitor, then save. Ticking a library on a server that is not connected yet adds that server.</li>
      </ol>
      <p style="margin-top: 8px;">For a server URL and token instead, open <b>Optional manual credential setup</b>.</p>
    </div>
  `;
}

export function plexLibraryPickerGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>Choose Plex libraries to monitor</b>
      <ol>
        <li>Tick every library Plekt should watch on each listed server.</li>
        <li>Ticking a library on a server that is not connected yet adds that server.</li>
        <li>Leave a library unticked to ignore it. Newly created libraries stay ignored until you tick them later.</li>
        <li>Save when at least one library is selected.</li>
      </ol>
    </div>
  `;
}

export function embyLikeLibraryPickerGuide(provider = "emby") {
  const name = provider === "jellyfin" ? "Jellyfin" : "Emby";
  return `
    <div class="guide-callout credential-guide">
      <b>Choose ${name} libraries to monitor</b>
      <ol>
        <li>Tick every movie and TV library Plekt should monitor on this server.</li>
        <li>Leave a library unticked to ignore it. Newly created libraries stay ignored until you tick them later under Media Servers.</li>
        <li>Save when at least one library is selected. You can change this later on the server card.</li>
      </ol>
    </div>
  `;
}

export function plexCredentialGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>PLEX_URL and PLEX_TOKEN Credential Extraction</b>
      <h3>Finding your PLEX_URL</h3>
      <ul>
        <li>Use the local network address of the computer running Plex with port <code>32400</code>, such as <code>http://192.168.1.50:32400</code>.</li>
        <li>In Docker, <code>localhost</code> means the Plekt container itself. Use <code>localhost</code> only when Plekt runs directly on the same computer as Plex, without Docker.</li>
        <li>If you use a secure remote domain like <code>https://plex.example.com</code>, confirm it by opening Plex Web and checking the browser URL bar while connected to your server.</li>
        <li>You can also confirm the advertised LAN and remote addresses in Plex server network settings.</li>
      </ul>
      <h3>Finding your PLEX_TOKEN</h3>
      <ol>
        <li>Open a web browser, go to your Plex Web App, and sign in.</li>
        <li>Navigate to any library item, either a movie or a specific TV episode.</li>
        <li>Click the vertical ellipsis <code>...</code> button to open the context menu.</li>
        <li>Click <b>Get Info</b> from the menu.</li>
        <li>In the bottom-right corner of the pop-up modal, click the <b>View XML</b> text link.</li>
        <li>A new browser tab will open displaying raw XML code. Look at the address bar at the very top of your browser.</li>
        <li>Scroll to the absolute end of the URL string and locate <code>X-Plex-Token=</code>. Copy the exact alphanumeric string that follows it.</li>
        <li><b>Warning:</b> keep this private and do not commit it to public git history.</li>
      </ol>
    </div>
  `;
}

export function embyAccountGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>Connect with your Emby account</b>
      <ol>
        <li>Enter the Emby server URL Plekt should reach.</li>
        <li>Enter the Emby username and password for the user whose playstate should sync.</li>
        <li>Choose <b>Connect Emby</b>. Plekt exchanges those credentials once for a user-scoped access token and does not store the password.</li>
      </ol>
      <p style="margin-top: 8px;">For a server URL, API key and user ID instead, open <b>Optional manual credential setup</b>.</p>
    </div>
  `;
}

export function embyCredentialGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>EMBY_URL, EMBY_API_KEY, and EMBY_USER_ID Credential Extraction</b>
      <h3>Finding your EMBY_URL</h3>
      <ul>
        <li>Use the local network address of the computer running Emby with port <code>8096</code>, such as <code>http://192.168.1.50:8096</code>.</li>
        <li>In Docker, <code>localhost</code> means the Plekt container itself. Use <code>localhost</code> only when Plekt runs directly on the same computer as Emby, without Docker.</li>
        <li>If you use a reverse proxy or public domain, use the secure URL you normally open in the browser, such as <code>https://emby.example.com</code>.</li>
      </ul>
      <h3>Generating your EMBY_API_KEY</h3>
      <ol>
        <li>Open your Emby Server web dashboard as an administrator.</li>
        <li>Click the gear icon in the top right to access <b>Server Settings</b>.</li>
        <li>In the left-hand sidebar, scroll down to the <b>Advanced</b> section and click <b>API Keys</b>.</li>
        <li>Click the <b>New API Key</b> button.</li>
        <li>Enter an app name identifier, for example <code>Plekt Tracker</code>, and click OK.</li>
        <li>Copy the newly generated long character string from the table.</li>
      </ol>
      <h3>Finding your EMBY_USER_ID</h3>
      <ol>
        <li>In the Emby Server Settings left sidebar, click <b>Users</b>.</li>
        <li>Click on your active user account profile.</li>
        <li>Look at your browser's address bar URL.</li>
        <li>Extract the string value following <code>?userId=</code>. This is your unique identifier string.</li>
      </ol>
    </div>
  `;
}

export function jellyfinQuickConnectGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>Connect with Jellyfin Quick Connect</b>
      <ol>
        <li>Enter the Jellyfin server URL Plekt should reach.</li>
        <li>Choose <b>Connect Jellyfin</b> to request a Quick Connect code.</li>
        <li>In a signed-in Jellyfin app or web client, open <b>Settings → Quick Connect</b> and enter that code.</li>
        <li>After you approve it, Plekt finishes the connection and keeps only the access token.</li>
      </ol>
      <p style="margin-top: 8px;">If Quick Connect is disabled on the server, open <b>Optional manual credential setup</b> for a one-time username and password, or enter an API key and user ID.</p>
    </div>
  `;
}

export function jellyfinCredentialGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>JELLYFIN_URL, JELLYFIN_API_KEY, and JELLYFIN_USER_ID Credential Extraction</b>
      <h3>Finding your JELLYFIN_URL</h3>
      <ul>
        <li>Use the local network address of the computer running Jellyfin with port <code>8096</code>, such as <code>http://192.168.1.50:8096</code>.</li>
        <li>In Docker, <code>localhost</code> means the Plekt container itself. Use <code>localhost</code> only when Plekt runs directly on the same computer as Jellyfin, without Docker.</li>
        <li>If you use a reverse proxy or public domain, use the secure URL you normally open in the browser, such as <code>https://jellyfin.example.com</code>.</li>
      </ul>
      <h3>Generating your JELLYFIN_API_KEY</h3>
      <ol>
        <li>Open your Jellyfin Dashboard using an administrator profile.</li>
        <li>Select the <b>Dashboard</b> menu option under the <b>Administration</b> section.</li>
        <li>Scroll down the left settings panel until you reach the <b>Advanced</b> header and select <b>API Keys</b>.</li>
        <li>Click the <code>+</code> icon button to generate a token. Name it <code>Plekt Bridge</code>.</li>
        <li>Instantly copy the resulting string.</li>
      </ol>
      <h3>Finding your JELLYFIN_USER_ID</h3>
      <ol>
        <li>Go to your Jellyfin Dashboard settings page.</li>
        <li>Under the <b>Administration</b> header, click <b>Users</b>.</li>
        <li>Select your primary user profile card.</li>
        <li>Inspect the browser address bar. The long alphanumeric string right after <code>/users?userId=</code> is your true Jellyfin User ID.</li>
      </ol>
    </div>
  `;
}

const SILO_ADMIN_KEYS_PATH = "<b>Admin &rarr; Sign-in &amp; Security &rarr; API Keys</b>";
const SILO_WEBHOOK_STEPS = `
            <li>In Silo, open <b>Settings &rarr; Webhook Sync</b>. Set <b>Provider</b> to <b>Jellyfin</b>, enter <b>Plekt</b> as the <b>Connection name</b>, choose your profile and click <b>Create connection</b>.</li>
            <li>Copy its <b>Webhook URL</b> into <b>Silo webhook URL</b> here. Leave <b>External User ID</b> as it is.</li>`;
const SILO_MAPPING_STEP = "Back in Silo, open the same webhook, choose your profile next to the <b>Plekt</b> user under <b>Profile mapping</b> and click <b>Save mappings</b>. Until then, Silo ignores what Plekt sends.";

/** Shown after connecting with a pasted webhook, when the guide is no longer on screen. */
export const SILO_MAPPING_NOTICE = "One step left: in Silo, open Settings → Webhook Sync and the webhook you made. Under Profile mapping, choose your profile next to the Plekt user and click Save mappings. Until then, Silo ignores what Plekt sends.";

/** How the Silo admin makes a key for someone else. `person` is plain text and is escaped here. */
export function siloAdminKeySteps(person = "") {
  return `
    <ol class="silo-key-steps">
      <li>In Silo, open ${SILO_ADMIN_KEYS_PATH} and click <b>Create Key</b>.</li>
      <li>Enter a label such as <b>Plekt</b>. Choose ${person ? `<b>${escapeHtml(person)}</b>` : "their account"} in <b>User</b>, leave <b>Access</b> on <b>Full access</b> and click <b>Create</b>.</li>
      <li>Copy the key straight away. Silo shows it only once.</li>
    </ol>`;
}

/** Field text for the Add and Reconnect Silo dialogs. */
export function siloFieldCopy(userRole = false) {
  return {
    apiKeyPlaceholder: "Paste your Silo API key",
    apiKeyHelp: userRole ? "From your Silo admin, or one you made yourself. See step 1." : "A Full access key for your own Silo account. See step 1.",
    webhookHelp: "This key can't create the webhook for you. In Silo Settings → Webhook Sync, create a Jellyfin connection and paste its URL.",
    externalIdHelp: "Leave this as it is. After connecting, choose your profile for it in Silo's Profile mapping.",
  };
}

export function siloCredentialGuide({ userRole = false } = {}) {
  if (userRole) return siloUserCredentialGuide();
  return `
    <div class="guide-callout credential-guide">
      <b>Connect your Silo admin account</b>
      <p>Connect your own Silo account here. Add other people later under <b>Settings &rarr; Users</b>.</p>
      <ol class="silo-guide-steps">
        <li>
          <b>Create your API key in Silo</b>
          <ul>
            <li>Open ${SILO_ADMIN_KEYS_PATH} and click <b>Create Key</b>.</li>
            <li>Enter a label such as <b>Plekt</b>. Choose your own account in <b>User</b>, leave <b>Access</b> on <b>Full access</b> and click <b>Create</b>.</li>
            <li>Copy the key straight away. Silo shows it only once.</li>
          </ul>
          <p class="silo-guide-note">This one key also covers play tracking and the webhook that marks titles watched in Silo.</p>
        </li>
        <li>
          <b>Test the key</b>
          <ul>
            <li>Enter <b>Server URL</b> and <b>API key</b>, then click <b>Test &amp; Load Libraries</b>.</li>
            <li>If Plekt asks, choose your profile.</li>
          </ul>
        </li>
        <li>
          <b>Choose libraries and connect</b>
          <ul>
            <li>Tick the libraries to sync. Plekt ignores the ones you leave unticked.</li>
            <li>Click <b>Connect Silo</b>.</li>
          </ul>
        </li>
      </ol>
      <details class="silo-guide-more">
        <summary>Use a key with fewer permissions</summary>
        <p>A Full access key can do anything your Silo account can. To limit it, choose <b>Selected scopes</b> and tick <code>catalog:read</code>, <code>watch:read</code>, <code>watch:write</code> and <code>admin:monitor:read</code>. That key can't create the webhook, so you add it yourself:</p>
        <ul>${SILO_WEBHOOK_STEPS}
            <li>Click <b>Connect Silo</b>. ${SILO_MAPPING_STEP}</li>
        </ul>
      </details>
      <div class="silo-guide-household">
        <b>Adding someone else?</b>
        <p>Don't use your own key for them. Connect your account first, then open <b>Settings &rarr; Users</b> and choose <b>Link Silo</b> on their card. The steps for their key are shown there.</p>
      </div>
    </div>
  `;
}

function siloUserCredentialGuide() {
  return `
    <div class="guide-callout credential-guide">
      <b>Connect your Silo account</b>
      <p>Does your Plekt admin run this Silo server? Ask them to link you under <b>Settings &rarr; Users</b> instead. Your plays are then tracked as they happen. If you connect it yourself, finished plays wait in <b>Manual Watch review</b> for you to confirm.</p>
      <ol class="silo-guide-steps">
        <li>
          <b>Get an API key</b>
          <p>Easiest: ask your Silo admin for a Full access key for your account.</p>
          <ul>
            <li>They open ${SILO_ADMIN_KEYS_PATH} and click <b>Create Key</b>.</li>
            <li>They choose you in <b>User</b>, leave <b>Access</b> on <b>Full access</b>, click <b>Create</b> and send you the key.</li>
          </ul>
          <p>Or make your own key. You'll also need to add a webhook in step 3.</p>
          <ul>
            <li>Your Silo admin must first turn on <b>Let users create API keys</b> under <b>Admin &rarr; Sign-in &amp; Security &rarr; Sign-in</b>. Without it, Silo won't let you create a key.</li>
            <li>In Silo, open <b>Settings &rarr; API Keys</b> and click <b>Create Key</b>.</li>
            <li>Enter a label such as <b>Plekt</b>. Tick <code>catalog:read</code>, <code>watch:read</code> and <code>watch:write</code>, then click <b>Create</b>. Copy the key straight away. Silo shows it only once.</li>
          </ul>
        </li>
        <li>
          <b>Test the key</b>
          <ul>
            <li>Enter <b>Server URL</b> and <b>API key</b>, then click <b>Test &amp; Load Libraries</b>.</li>
            <li>If Plekt asks, choose your profile.</li>
          </ul>
        </li>
        <li>
          <b>Add a webhook, if Plekt asks for one</b>
          <p>With a Full access key, Plekt does this for you.</p>
          <ul>${SILO_WEBHOOK_STEPS}
          </ul>
        </li>
        <li>
          <b>Choose libraries and connect</b>
          <ul>
            <li>Tick the libraries to sync. Plekt ignores the ones you leave unticked.</li>
            <li>Click <b>Connect Silo</b>.</li>
          </ul>
        </li>
        <li>
          <b>If you added a webhook, choose your profile in Silo</b>
          <ul><li>${SILO_MAPPING_STEP}</li></ul>
        </li>
      </ol>
    </div>
  `;
}

export function buildWebhookUrl() {
  const token = getWebhookToken();
  const base = `${window.location.origin}${getWebhookPath()}`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

function singleSenderWarning(choice) {
  return `
    <div class="guide-callout warning-callout" style="gap: var(--space-1); border-color: rgba(234, 179, 8, 0.45); background: rgba(234, 179, 8, 0.08); margin-top: 0;">
      <b class="guide-callout-warning">Set up one, not both</b>
      <p style="margin: 0; font-size: 0.82rem; line-height: 1.4; color: var(--muted);">
        Use ${escapeHtml(choice)} for this server, not both. Both send the same playback and watched events to Plekt, so running them together makes every event arrive twice.
      </p>
    </div>`;
}

export function embyWebhookSetup({ ack = null, confirmationAttr = "", namePrefix = "", url = buildWebhookUrl(), webhookUrl = url, webhookUrlLabel = "", pluginTitle = "", webhookTitle = "" } = {}) {
  const confirmOpts = confirmationAttr ? { dataAttr: confirmationAttr, namePrefix } : null;
  const pluginConfirm = confirmOpts ? webhookMethodConfirmation("emby", "plugin", ack, confirmOpts) : "";
  const webhookConfirm = confirmOpts ? webhookMethodConfirmation("emby", "webhook", ack, confirmOpts) : "";
  return `
    <div class="webhook-guide-content" style="display: grid; gap: var(--space-2); padding-top: var(--space-1);">
      ${singleSenderWarning("the Plekt plugin or the built-in Emby webhook")}
      ${loopbackWebhookWarning(url, webhookUrl)}
      <details class="sync-tool-details" open>
        <summary class="accordion-header">
          <div class="sync-tool-summary-title">
            <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            ${serviceIconMarkup("emby")}<b>${escapeHtml(pluginTitle || "Plekt Emby Plugin (Beta)")}</b>
          </div>
        </summary>
        <div class="tool-item-row">
        <div class="webhook-plugin-setup" style="display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: var(--space-2); padding-top: var(--space-1);">
        <ol class="webhook-instruction-list" style="display: grid; gap: var(--space-2);">
          <li>Download <code>Emby.Plugin.Plekt.dll</code> from the <a href="https://github.com/Lasikiewicz/emby-plugin-plekt/releases" target="_blank" rel="noopener noreferrer">public beta releases</a>. Each release includes a SHA-256 checksum. The plugin is not in Emby's plugin catalog.</li>
          <li>Copy the DLL into Emby's <code>plugins</code> folder (<code>/config/plugins</code> inside the linuxserver.io Docker container; otherwise the plugins folder in Emby's program data directory), then restart <b>Emby Server</b>.</li>
          <li>Open <b>Settings → Plugins → Plekt</b> in Emby, paste this complete address into <b>Plekt webhook address</b>, and save:
            <div class="copy-block" style="margin-top: var(--space-1);">
              <button class="copy-button" type="button" data-copy="${escapeAttribute(url)}" aria-label="Copy Webhook URL">Copy</button>
              <pre><code>${escapeHtml(url)}</code></pre>
            </div>
          </li>
          <li><b>Plekt webhook address</b> already filled with another Plekt's address? Do not replace it. In <b>Additional user 1</b> (or the next free one) choose the Emby user this Plekt is connected as, and paste this address into that user's <b>webhook address</b> box.</li>
          <li>Use a hostname or LAN address reachable from Emby. In Docker, <code>localhost</code> and <code>127.0.0.1</code> refer to Emby's own container.</li>
          <li>Disable any built-in Emby webhook posting to the same Plekt server, then play and pause an item and check Plekt's <b>Sync Activity</b> for incoming events.</li>
        </ol>
        <p style="font-size: 0.78rem; color: var(--muted); margin: 0;">No Emby Premiere subscription is required. Tested on Emby Server 4.10.1.0; other versions are unverified. Progress is sent at most every 30 seconds. Plekt's scheduled sync catches up missed activity.</p>
        <p style="font-size: 0.78rem; color: var(--muted); margin: 0;">Once the plugin is connected, Plekt shows <b>Emby Plugin Update Available</b> in the sidebar when a newer plugin release is out. After updating and restarting Emby, select <b>Recheck</b> in that server's <b>Plugin &amp; webhook</b> section on Media Servers to clear it.</p>
        ${pluginConfirm}
        </div>
        </div>
      </details>
      <details class="sync-tool-details">
        <summary class="accordion-header">
          <div class="sync-tool-summary-title">
            <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            ${serviceIconMarkup("emby")}<b>${escapeHtml(webhookTitle || "Emby Webhooks")}</b>
          </div>
        </summary>
        <div class="tool-item-row">
        <div class="webhook-plugin-setup" style="display: grid; gap: var(--space-2); padding-top: var(--space-1);">
      ${webhookUrlLabel ? `<b>${escapeHtml(webhookUrlLabel)}</b>` : ""}
      <div class="copy-block">
        <button class="copy-button" type="button" data-copy="${escapeAttribute(webhookUrl)}" aria-label="Copy Webhook URL">Copy</button>
        <pre><code>${escapeHtml(webhookUrl)}</code></pre>
      </div>
      <p style="font-size: 0.78rem; color: var(--muted); margin: 0;">Automation clients can also call <code>/api/webhook</code> with an <code>X-Plekt-Webhook-Secret</code> or <code>Authorization: Bearer</code> header.</p>
      <ul class="webhook-instruction-list">
        <li>Go to Emby Preferences ➔ <b>Notifications</b> ➔ <b>Webhooks</b> and add a new webhook pointing to the URL above. Do not use this together with the Plekt plugin.</li>
        <li>Under <b>Events → Playback</b>, check:
          <ul class="webhook-option-list">
            <li><code>Start</code> <span>Detects when playback begins.</span></li>
            <li><code>Pause</code> <span>Saves the current resume position when playback pauses.</span></li>
            <li><code>Unpause</code> <span>Continues resume tracking when playback restarts.</span></li>
            <li><code>Stop</code> <span>Records the final position and evaluates watched status.</span></li>
          </ul>
        </li>
        <li>Under <b>Events → Users</b>, check:
          <ul class="webhook-option-list">
            <li><code>Mark Played</code> <span>Detects items manually marked as watched.</span></li>
            <li><code>Mark Unplayed</code> <span>Detects items manually marked as unwatched.</span></li>
          </ul>
        </li>
        <li>Leave every other event category unticked. Plekt ignores library, system, and activity events, and they only add rejected entries to Sync History.</li>
        <li>Enable <b>Send All Properties</b> so payloads include <code>PlaybackPositionTicks</code> for resume sync.</li>
      </ul>
        ${webhookConfirm}
        </div>
        </div>
      </details>
    </div>
  `;
}

export function jellyfinWebhookSetup({ ack = null, confirmationAttr = "", namePrefix = "", url = buildWebhookUrl(), webhookUrl = url, webhookUrlLabel = "", pluginTitle = "", webhookTitle = "" } = {}) {
  const confirmOpts = confirmationAttr ? { dataAttr: confirmationAttr, namePrefix } : null;
  const pluginConfirm = confirmOpts ? webhookMethodConfirmation("jellyfin", "plugin", ack, confirmOpts) : "";
  const webhookConfirm = confirmOpts ? webhookMethodConfirmation("jellyfin", "webhook", ack, confirmOpts) : "";
  return `
    <div class="webhook-guide-content" style="display: grid; gap: var(--space-2); padding-top: var(--space-1);">
      ${singleSenderWarning("the Plekt plugin or the Jellyfin Webhooks plugin")}
      ${loopbackWebhookWarning(url, webhookUrl)}
      <details class="sync-tool-details" open>
        <summary class="accordion-header">
          <div class="sync-tool-summary-title">
            <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            ${serviceIconMarkup("jellyfin")}<b>${escapeHtml(pluginTitle || "Official Plekt Jellyfin Plugin (Recommended)")}</b>
          </div>
        </summary>
        <div class="tool-item-row">
        <div class="webhook-plugin-setup" style="display: grid; gap: var(--space-2); padding-top: var(--space-1);">
        <ol class="webhook-instruction-list" style="display: grid; gap: var(--space-2);">
          <li>
            In the Jellyfin Dashboard, open <b>Plugins → Repositories</b>.
            <div style="display: grid; gap: var(--space-1); margin-top: var(--space-1);">
              <span>Add a repository named</span>
              <div class="copy-block" style="overflow: visible; align-self: start;">
                <button class="copy-button" type="button" data-copy="Plekt" aria-label="Copy repository name" style="top: 50%; transform: translateY(-50%);">Copy</button>
                <pre style="overflow-x: auto; overflow-y: hidden;"><code>Plekt</code></pre>
              </div>
              <span>Add the URL</span>
              <div class="copy-block" style="overflow: visible; align-self: start;">
                <button class="copy-button" type="button" data-copy="https://raw.githubusercontent.com/Lasikiewicz/jellyfin-plugin-plekt/main/manifest.json" aria-label="Copy repository URL" style="top: 50%; transform: translateY(-50%);">Copy</button>
                <pre style="overflow-x: auto; overflow-y: hidden;"><code>https://raw.githubusercontent.com/Lasikiewicz/jellyfin-plugin-plekt/main/manifest.json</code></pre>
              </div>
            </div>
          </li>
          <li>Open <b>Plugins → Catalog</b>, install <b>Plekt</b>, then restart Jellyfin.</li>
          <li>
            Open <b>Dashboard → Plugins → Plekt</b>, paste the webhook address below into the <b>Plekt webhook address</b> field, and save. If that field already holds another Plekt's address, do not replace it: under <b>Additional users</b> select <b>Add user</b>, choose the Jellyfin user this Plekt is connected as, and paste this address there.
            <div class="copy-block" style="overflow: visible; align-self: start; margin-top: var(--space-1);">
              <button class="copy-button" type="button" data-copy="${escapeAttribute(url)}" aria-label="Copy Webhook URL" style="top: 50%; transform: translateY(-50%);">Copy</button>
              <pre style="overflow-x: auto; overflow-y: hidden;"><code>${escapeHtml(url)}</code></pre>
            </div>
          </li>
        </ol>
        <p style="font-size: 0.78rem; color: var(--muted); margin: 0;">Once the plugin is connected, Plekt shows <b>Jellyfin Plugin Update Available</b> in the sidebar when a newer plugin release is out. After updating and restarting Jellyfin, select <b>Recheck</b> in that server's <b>Plugin &amp; webhook</b> section on Media Servers to clear it.</p>
        ${pluginConfirm}
        </div>
        </div>
      </details>
      <details class="sync-tool-details">
        <summary class="accordion-header">
          <div class="sync-tool-summary-title">
            <svg class="accordion-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            ${serviceIconMarkup("jellyfin")}<b>${escapeHtml(webhookTitle || "Jellyfin Webhooks")}</b>
          </div>
        </summary>
        <div class="tool-item-row">
        <div class="webhook-plugin-setup" style="display: grid; gap: var(--space-2); padding-top: var(--space-1);">
        <ol class="webhook-instruction-list" style="display: grid; gap: var(--space-2);">
          <li>Install the <b>Webhooks</b> plugin in the Jellyfin Dashboard (Plugins → Catalog).</li>
          <li>
            Add a new <b>Generic Webhook</b> named <code>plekt</code> pointing to the address below. Check <b>Enable</b>.
            ${webhookUrlLabel ? `<div style="margin-top: var(--space-1); font-weight: 600;">${escapeHtml(webhookUrlLabel)}</div>` : ""}
            <div class="copy-block" style="overflow: visible; align-self: start; margin-top: var(--space-1);">
              <button class="copy-button" type="button" data-copy="${escapeAttribute(webhookUrl)}" aria-label="Copy Webhook URL" style="top: 50%; transform: translateY(-50%);">Copy</button>
              <pre style="overflow-x: auto; overflow-y: hidden;"><code>${escapeHtml(webhookUrl)}</code></pre>
            </div>
          </li>
        <li>Under <b>Notification Type</b>, check:
          <ul class="webhook-option-list">
            <li><code>Playback Start</code> <span>Required to detect when media starts playing.</span></li>
            <li><code>Playback Progress</code> <span>Required to keep resume progress up to date while media plays.</span></li>
            <li><code>Playback Stop</code> <span>Required to save the final position and evaluate watched status.</span></li>
            <li><code>User Data Saved</code> <span>Detects items manually marked as watched or unwatched.</span></li>
            <li><code>Item Added</code> <span>Optional. Applies Plekt's existing watched state when new media is added to Jellyfin.</span></li>
          </ul>
        </li>
        <li>Under <b>Item Type</b>, select:
          <ul class="webhook-option-list">
            <li><code>Movies</code> <span>Enables movie playback and watch-state updates.</span></li>
            <li><code>Episodes</code> <span>Enables episode playback and watch-state updates.</span></li>
          </ul>
        </li>
        <li>Leave every other notification type and item type unticked. Plekt ignores them.</li>
        <li>Check <b>Send All Properties (ignores template)</b> so resume position fields are included.</li>
        <li>The body has to be JSON, but the content type does not matter - Jellyfin labels its payloads <code>text/plain</code> and Plekt reads them anyway. A body that is not JSON is logged in Sync History as <code>Unsupported webhook content type</code>, along with the sender that posted it.</li>
        </ol>
        ${webhookConfirm}
        </div>
        </div>
      </details>
    </div>
  `;
}

// Saved tokens/API keys are never sent back to the browser, so credential inputs
// render blank with a "Configured" placeholder once a value is stored.
export function savedCredentialNote() {
  return `
    <div class="guide-callout credential-guide">
      <b>About saved credentials</b>
      <p>Saved tokens and API keys are never shown again in the browser.</p>
      <p style="margin-top: 4px;">A blank field with a "Configured" placeholder means one is already saved and in use. Leave it blank to keep it, or enter a new value to replace it.</p>
    </div>
  `;
}

export function watchlistSyncGuide() {
  return `
    <b>Plekt is the canonical watchlist</b>
    <p style="margin: 4px 0 0;">Turn sync on once to keep Plekt and your Plex account watchlist aligned in both directions. Additions and removals save in Plekt first, then go out through a durable delivery queue.</p>
    <ul style="margin: 4px 0 0; padding-left: 1.1rem; line-height: 1.45;">
      <li>Syncs with the account-level Plex Universal Watchlist, so it can hold anything in the Plex catalogue - not only titles on your server.</li>
      <li>Anything added in the Plex app is imported into Plekt, and anything added in Plekt is sent to Plex.</li>
      <li>Failed items stay queued for retry. A restored list performs a safe union first, so an empty snapshot can never erase it.</li>
      <li>Anything Plex refuses is explained above, with what it reported and what to do about it. <b>Sync now</b> runs a full reconcile immediately.</li>
    </ul>
  `;
}

export function renderSettingsInlineHelp() {
  const adminLoginHelp = document.getElementById("adminLoginHelp");
  if (adminLoginHelp) adminLoginHelp.innerHTML = adminTokenGuide();

  const watchlistHelp = document.getElementById("watchlistSyncHelp");
  if (watchlistHelp) watchlistHelp.innerHTML = watchlistSyncGuide();
}
