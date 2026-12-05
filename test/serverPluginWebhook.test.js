// Media Servers: each Emby/Jellyfin card carries its own Plugin & webhook section
// (plugin status, update notice, Recheck, webhook URL, shared secret, setup guide),
// and the Plex card its Notifications note. The shared Webhooks cards are gone.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "./domStubs.js";

const { state } = await import("../public/modules/state.js?v=2.4.0.2.2");
const {
  renderServerPluginSection,
  serverPluginSectionVisible,
  serverWebhookUrl,
  webhookAckFor,
  webhookAckKey,
} = await import("../public/modules/server-plugin-webhook.js?v=2.4.0.2.2");
const { loadPluginUpdates, pluginUpdateForServer, serverPluginLabel } = await import("../public/modules/plugin-update-notice.js?v=2.4.0.2.2");

const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "..", file), "utf8");

function conn(connectionId, provider, extra = {}) {
  return { connectionId, provider, configured: true, status: "connected", baseUrl: "http://media.local:8096", ...extra };
}

const twoEmby = {
  connections: {
    a: conn("a", "emby", { serverName: "Living room" }),
    b: conn("b", "emby", { serverName: "Cabin" }),
    j: conn("j", "jellyfin"),
  },
};

test("each server's webhook URL carries the secret and names the server only when 2+ share the platform", () => {
  state.savedConfig = { ...twoEmby, webhookToken: "s3cret" };
  const origin = "http://plekt.local:5056";
  assert.equal(serverWebhookUrl(twoEmby.connections.a, state.savedConfig, { origin }), "http://plekt.local:5056/api/webhook?token=s3cret&server=a");
  assert.equal(serverWebhookUrl(twoEmby.connections.j, state.savedConfig, { origin }), "http://plekt.local:5056/api/webhook?token=s3cret");
  assert.equal(serverWebhookUrl(conn("legacy:emby", "emby"), { connections: { x: conn("x", "emby"), y: conn("y", "emby") }, webhookToken: "t" }, { origin }), "http://plekt.local:5056/api/webhook?token=t", "a legacy connection is never named");
  state.savedConfig = null;
});

test("setup confirmations are stored per server with 2+ servers of a platform, otherwise per platform", () => {
  assert.equal(webhookAckKey(twoEmby.connections.a, twoEmby), "a");
  assert.equal(webhookAckKey(twoEmby.connections.j, twoEmby), "jellyfin");
  const acks = { a: { method: "plugin" }, emby: { method: "webhook" }, jellyfin: { method: "webhook" } };
  assert.deepEqual(webhookAckFor(acks, twoEmby.connections.a, twoEmby), { method: "plugin" });
  assert.equal(webhookAckFor(acks, twoEmby.connections.b, twoEmby), null, "a platform-wide confirmation does not confirm a second server");
  assert.deepEqual(webhookAckFor(acks, twoEmby.connections.j, twoEmby), { method: "webhook" });
});

test("Emby/Jellyfin cards get a Plugin & webhook section without element IDs; Plex gets its note; admin-linked cards get none", () => {
  const emby = renderServerPluginSection(twoEmby.connections.a, twoEmby);
  assert.match(emby, /<b>Plugin &amp; webhook<\/b>/);
  assert.match(emby, /data-server-plugin-section="a"/);
  assert.match(emby, /data-server-plugin-recheck/);
  assert.match(emby, /data-server-webhook-url/);
  assert.match(emby, /data-webhook-secret-value/);
  assert.match(emby, /data-webhook-secret-toggle/);
  assert.match(emby, /data-webhook-secret-copy/);
  assert.match(emby, /data-webhook-secret-rotate/);
  assert.match(emby, /This secret is shared by all your servers/);
  assert.match(emby, /<code>\?server=a<\/code>/);
  assert.match(emby, /data-server-webhook-guide/);
  assert.doesNotMatch(emby, /\sid="/, "cards repeat, so the section uses data attributes, not IDs");

  const plex = renderServerPluginSection(conn("p", "plex"), twoEmby);
  assert.match(plex, /<b>Notifications<\/b>/);
  assert.match(plex, /No webhook setup required/);
  assert.match(plex, /Turn off "Refresh library metadata periodically"/);
  assert.doesNotMatch(plex, /<details/, "the Plex notice is a single always-visible line");
  assert.doesNotMatch(plex, /data-webhook-secret|data-server-plugin-recheck/);

  assert.equal(renderServerPluginSection(conn("l", "jellyfin", { linkedViaAdmin: true }), twoEmby), "");
  assert.equal(renderServerPluginSection(conn("lp", "plex", { linkedViaAdmin: true }), twoEmby), "");
});

test("a signed-in user sees the Emby/Jellyfin section only when they need their own webhook", () => {
  const classList = (names) => ({ contains: (name) => names.includes(name) });
  const user = ["non-admin-user", "user-role-session"];
  const own = conn("own", "jellyfin");
  assert.equal(serverPluginSectionVisible(own, classList(user)), false);
  assert.equal(serverPluginSectionVisible(own, classList([...user, "own-webhook-user"])), true);
  assert.equal(serverPluginSectionVisible(own, classList(["admin-session"])), true);
  assert.equal(serverPluginSectionVisible(own, classList(["admin-session", "non-admin-user", "supervised-child"])), true);
  assert.equal(serverPluginSectionVisible(conn("p", "plex"), classList(user)), true, "the Plex note is not a webhook");
  assert.equal(serverPluginSectionVisible(conn("l", "emby", { linkedViaAdmin: true }), classList(["admin-session"])), false);
});

test("plugin status and update notices are matched to one server card", async () => {
  const previousFetch = globalThis.fetch;
  const previousToken = state.token;
  state.token = "session";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      updates: [
        { provider: "emby", serverId: "srv-b", connectionId: "b", title: "Emby Plugin Update Available", installedVersion: "0.1.1", latestVersion: "0.1.2", url: "u" },
        { provider: "jellyfin", title: "Jellyfin Plugin Update Available", installedVersion: null, latestVersion: "0.1.2", url: "u" },
      ],
      serverPlugins: { a: { version: "0.1.2", method: "", active: true }, b: { version: "0.1.1", method: "", active: true } },
    }),
  });
  try {
    await loadPluginUpdates();
    assert.equal(pluginUpdateForServer("emby", "a", { singleForProvider: false }), null, "the up-to-date server shows no notice");
    assert.equal(pluginUpdateForServer("emby", "b", { singleForProvider: false })?.connectionId, "b");
    assert.equal(pluginUpdateForServer("jellyfin", "j", { singleForProvider: true })?.provider, "jellyfin", "an unscoped update applies to the only server of its platform");
    assert.equal(pluginUpdateForServer("jellyfin", "j2", { singleForProvider: false }), null, "but not when 2+ servers share the platform");
    assert.equal(serverPluginLabel("a"), "Plugin v0.1.2");
    assert.equal(serverPluginLabel("b"), "Plugin v0.1.1");
  } finally {
    globalThis.fetch = previousFetch;
    state.token = previousToken;
  }
});

test("Media Servers keeps no shared Webhooks cards and Recheck targets one connection", () => {
  const html = read("public/index.html");
  for (const removed of ['id="webhooks"', 'id="webhook-secret-row"', 'id="webhookSetupGuides"', 'id="webhookSecret"', 'id="rotateWebhookButton"', 'id="embyPluginUpdateNotice"', 'id="jellyfinPluginUpdateNotice"']) {
    assert.ok(!html.includes(removed), `${removed} is gone from the page`);
  }
  const notice = read("public/modules/plugin-update-notice.js");
  assert.match(notice, /JSON\.stringify\(scoped \? \{ provider, connectionId: scoped \} : \{ provider \}\)/);
  assert.match(notice, /renderServerPluginLabels\(\);/, "the header label refreshes after Recheck");
  const servers = read("public/modules/settings-servers.js");
  assert.match(servers, /server-editor-sections">\s*\$\{!onboarding && conn\.provider === "plex" \? renderServerPluginSection\(conn, config\) : ""\}/, "the Plex notice is the first box (not in the setup wizard)");
  assert.match(servers, /\$\{onboarding \|\| conn\.provider === "plex" \? "" : renderServerPluginSection\(conn, config\)\}/);
  assert.match(servers, /if \(!onboarding\) mountServerPluginSection\(overlay\);/);
  const events = read("public/modules/settings-events.js");
  assert.match(events, /closest\?\.\("\[data-webhook-secret-rotate\]"\)/, "Rotate secret works from any card");
  const css = read("public/styles.css");
  assert.match(css, /@media \(max-width: 760px\) \{[\s\S]*?\.server-plugin-status-row \{\s*flex-direction: column;/, "the section stacks on phones");
});

test("feed state decides how a server's updates arrive: label, tone and hint for every state", async () => {
  const { feedDeliveryStatus } = await import("../public/modules/plugin-update-notice.js?v=2.4.0.2.2");
  assert.equal(feedDeliveryStatus(null), null, "no feed entry: existing label");
  assert.equal(feedDeliveryStatus({ state: "webhook" }), null, "webhooks reach Plekt: existing label");
  assert.deepEqual(feedDeliveryStatus({ state: "connected", pluginInstalled: true, pluginVersion: "0.1.3" }), { label: "Plugin - Connected", tone: "ready", hint: "" });
  assert.equal(feedDeliveryStatus({ state: "disabled", pluginInstalled: true }).label, "Plugin feed turned off by owner");
  assert.deepEqual(feedDeliveryStatus({ state: "checking", previousState: "unavailable", pluginInstalled: true }), { label: "Checking plugin...", tone: "muted", hint: "" }, "a saved state from before this start is not trusted yet");
  assert.deepEqual(feedDeliveryStatus({ state: "checking", previousState: "connected" }), { label: "Checking plugin...", tone: "muted", hint: "" });
  const outdated = feedDeliveryStatus({ state: "unavailable", pluginInstalled: true, serverAdmin: false });
  assert.deepEqual(outdated, { label: "Plugin installed by owner - update needed", tone: "warning", hint: "Ask the server owner to update the Plekt plugin for instant updates." });
  assert.doesNotMatch(outdated.label + outdated.hint, /v\d/, "no version is claimed");
  const none = feedDeliveryStatus({ state: "unavailable", pluginInstalled: false, serverAdmin: false });
  assert.deepEqual(none, { label: "Polling", tone: "muted", hint: "Ask the server owner to install or update the Plekt plugin for instant updates." });
  assert.equal(feedDeliveryStatus({ state: "unavailable", pluginInstalled: null }).label, "Polling", "unknown detection reads as no plugin");
  assert.deepEqual(feedDeliveryStatus({ state: "unavailable", pluginInstalled: false, serverAdmin: true }), { label: "Polling", tone: "muted", hint: "" }, "an owner keeps the setup guide");
  assert.equal(feedDeliveryStatus({ state: "unavailable", pluginInstalled: true, serverAdmin: true }).label, "Plugin installed - update needed");
  const error = feedDeliveryStatus({ state: "error", reason: "sign-in refused (401)" });
  assert.equal(error.label, "Polling");
  assert.equal(error.tone, "muted", "errors are not shown in red");
  assert.match(error.hint, /sign-in refused \(401\)/);
  for (const status of [outdated, none, error]) assert.ok(status.label.length <= 42, "labels stay short enough to wrap on mobile");
});

test("eventFeeds from GET /api/plugin-updates override the card label without counting as an update", async () => {
  const previousFetch = globalThis.fetch;
  const previousToken = state.token;
  state.token = "session-feeds";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      updates: [],
      serverPlugins: { hook: { version: "0.1.2", method: "plugin", active: true } },
      eventFeeds: {
        hook: { state: "webhook" },
        shared: { state: "unavailable", pluginInstalled: true, serverAdmin: false },
        feed: { state: "connected", pluginInstalled: true, pluginVersion: "0.1.3" },
        starting: { state: "checking", previousState: "unavailable", pluginInstalled: true },
      },
    }),
  });
  try {
    const updates = await loadPluginUpdates();
    assert.deepEqual(updates, [], "update needed on a shared server is not a sidebar update");
    assert.equal(serverPluginLabel("hook"), "Plugin v0.1.2", "webhook state keeps the existing label");
    assert.equal(serverPluginLabel("shared"), "Plugin installed by owner - update needed");
    assert.equal(serverPluginLabel("feed"), "Plugin - Connected");
    assert.equal(serverPluginLabel("starting"), "Checking plugin...");
    assert.equal(serverPluginLabel("other"), "Plugin not confirmed");
    assert.equal(pluginUpdateForServer("emby", "shared", { singleForProvider: true }), null);
  } finally {
    globalThis.fetch = previousFetch;
    state.token = previousToken;
  }
});

test("the Plugin & webhook section has a hint line for how updates arrive", () => {
  const emby = renderServerPluginSection(twoEmby.connections.a, twoEmby);
  assert.match(emby, /<p class="plugin-update-recheck-result hidden" data-server-plugin-path role="status"><\/p>/);
});
