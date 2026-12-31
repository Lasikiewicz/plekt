import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-webhook-concurrent-completion-");

const { handleWebhook } = await import("../server/src/routes/sync.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { saveProviderLibraryMonitoring } = await import("../server/src/utils/configStore.js");

function responseCapture() {
  const response = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(headers) {
      Object.assign(this.headers, headers);
      return this;
    },
    send(body) {
      this.body = JSON.parse(body);
      return this;
    },
  };
  return response;
}

function webhookRequest(body) {
  const headers = {
    "content-type": "application/json",
    "x-plekt-webhook-secret": AUTH.webhookSecret,
  };
  return {
    method: "POST",
    query: {},
    body,
    headers,
    get: (name) => headers[String(name).toLowerCase()] || "",
  };
}

// Two completion events for the same movie arriving at the same moment (for
// example a Jellyfin stop event and a duplicate delivery) must record one watch.
// Each handler checks for an existing record and then inserts one. Without a
// per-item lock both checks can see "no record" before either insert lands.
test("two concurrent completions for one item record a single watch", async () => {
  saveProviderLibraryMonitoring("jellyfin", { serverId: "concurrent-completion-server", selectedIds: ["jf-lib-1"] });
  const tmdb = "concurrent-completion-movie";
  const completion = () => webhookRequest({
    ServerId: "concurrent-completion-server",
    LibraryContext: { Version: 1, ServerId: "concurrent-completion-server", ItemId: "jf-concurrent-1", LibraryId: "jf-lib-1", ResolutionStatus: "resolved" },
    NotificationType: "PlaybackStop",
    PlayedToCompletion: true,
    Item: {
      Id: "jf-concurrent-1",
      Type: "Movie",
      Name: "Concurrent Completion Movie",
      ProviderIds: { Tmdb: tmdb },
    },
  });
  const first = responseCapture();
  const second = responseCapture();
  await Promise.all([
    handleWebhook(completion(), first),
    handleWebhook(completion(), second),
  ]);

  const inserted = [first, second].filter((response) => response.body?.inserted === true);
  assert.equal(inserted.length, 1, `expected one insert, got ${JSON.stringify([first.body, second.body])}`);
});

test("the answer to a newly added show does not wait for its episodes", async (t) => {
  const { saveMediaConfig } = await import("../server/src/utils/configStore.js");
  await saveMediaConfig({ jellyfin: { baseUrl: "http://jellyfin.test", apiKey: "k", userId: "u", authMode: "manual" } });
  saveProviderLibraryMonitoring("jellyfin", { serverId: "added-show-server", selectedIds: ["jf-lib-1"] });
  const original = globalThis.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let asked = 0;
  t.after(() => { release(); globalThis.fetch = original; });
  globalThis.fetch = async (input) => {
    if (!/IncludeItemTypes=Episode|\/Episodes/.test(String(input?.url || input))) return Response.json({ Items: [] });
    asked += 1;
    await gate;
    return Response.json({ Items: [] });
  };
  const response = responseCapture();
  const answered = await Promise.race([
    handleWebhook(webhookRequest({
      ServerId: "added-show-server",
      LibraryContext: { Version: 1, ServerId: "added-show-server", ItemId: "jf-show-1", LibraryId: "jf-lib-1", ResolutionStatus: "resolved" },
      NotificationType: "ItemAdded",
      Item: { Id: "jf-show-1", Type: "Series", Name: "Added Show", ProviderIds: { Tvdb: "4242" } },
    }), response).then(() => true),
    new Promise((resolve) => { setTimeout(resolve, 5000, false).unref(); }),
  ]);
  assert.equal(answered, true);
  assert.equal(response.body.added, true, JSON.stringify(response.body));
  assert.match(response.body.reason, /in the background/);
  for (let turn = 0; turn < 50 && !asked; turn += 1) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(asked > 0, true, "the episodes are being read");
});
