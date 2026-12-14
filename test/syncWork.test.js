import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { groupActivityWork, renderWorkGroupCard } from "../public/modules/sync-activity-issues.js";
import { normalizeTargetDispatchStates } from "../public/modules/server-disambiguation.js";

const targets = (entry) => normalizeTargetDispatchStates({}, entry);
const failure = (id, connectionId, detail = "HTTP 503") => ({
  id,
  title: `Movie ${id}`,
  status: "error",
  targetStates: [{ provider: "emby", connectionId, status: "error", detail }],
});
const options = {
  targetsFor: targets,
  mediaHrefFor: () => "",
  isRetrying: () => false,
  canRetry: () => true,
  feedbackFor: () => null,
};

test("one outage across 200 titles stays separate from other accounts and causes", () => {
  const rows = Array.from({ length: 200 }, (_, i) => failure(i, "a"));
  const groups = groupActivityWork([...rows, failure(201, "b"), failure(202, "a", "HTTP 401")], targets);
  assert.deepEqual(groups.map((g) => g.entries.length), [200, 1, 1]);
  const firstHtml = renderWorkGroupCard(groups[0], options);
  assert.match(firstHtml, /Show all 200 affected items/);
  assert.match(firstHtml, /Retry all \(200\)/);
  assert.doesNotMatch(renderWorkGroupCard(groups[0], { ...options, canRetry: () => false }), /Retry all \(200\)/);
  assert.match(renderWorkGroupCard(groups[2], options), /Reconnect Emby/);
});

test("scheduled and active retries are separated from actionable failures", () => {
  const groups = groupActivityWork(
    [{ ...failure(1, "a"), retryAt: 123 }, failure(2, "a"), failure(3, "a"), { id: 4, status: "queued" }],
    targets,
    (e) => e.id === 3,
  );
  assert.deepEqual(groups.map((g) => g.waiting), [true, false, true, true]);
  const scheduledCard = renderWorkGroupCard(groups[0], options);
  assert.match(scheduledCard, /Automatic retry scheduled/);
  assert.doesNotMatch(scheduledCard, /data-sync-activity-retry-inline/);
  assert.match(renderWorkGroupCard(groups[1], options), /Test connection/);
});

test("rate limits stay outside waiting retries and escape title markup", () => {
  const [group] = groupActivityWork([{ ...failure(5, "b", "HTTP 429"), title: "<script>" }], targets);
  assert.equal(group.waiting, false);
  const markup = renderWorkGroupCard(group, options);
  assert.match(markup, /rate limit/i);
  assert.match(markup, /&lt;script&gt;/);
  assert.doesNotMatch(markup, /<script\b/i);
});

test("a successful peer does not hide another destination waiting for dispatch", () => {
  const entry = {
    id: 5,
    status: "success",
    targetStates: [{ provider: "plex", status: "success" }, { provider: "trakt", status: "pending" }],
  };
  const [group] = groupActivityWork([entry], targets);
  assert.equal(group.waiting, true);
  assert.match(group.name, /Trakt/i);
});

test("unified page renders error on load failure and clears resolved issues on refresh", async (t) => {
  const { state, elements } = await import("../public/modules/state.js?v=2.5.0.1.0");
  const { loadSyncActivity, initSyncActivityEvents } = await import("../public/modules/sync-activity.js?v=2.5.0.1.0");
  const makeContainer = () => ({
    innerHTML: "",
    classes: new Set(["hidden"]),
    classList: {
      toggle(cls, on) { if (on) this._set.add(cls); else this._set.delete(cls); },
      _set: new Set(["hidden"]),
    },
    querySelectorAll: () => [],
    addEventListener() {},
  });
  elements.syncActivityAttention = makeContainer();
  elements.syncActivityBackground = makeContainer();
  elements.syncActivityAttention.classList._set = elements.syncActivityAttention.classes;
  elements.syncActivityBackground.classList._set = elements.syncActivityBackground.classes;
  state.token = "test";
  state.syncAttentionLoaded = true;
  initSyncActivityEvents();
  let work = [failure(55, "a"), { id: 56, title: "Pending title", status: "pending" }];
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url.searchParams.get("work"), "1");
    return { ok: work !== null, json: async () => ({ groups: [], work }) };
  });

  await loadSyncActivity();
  assert.match(elements.syncActivityAttention.innerHTML, /Movie 55/);
  assert.doesNotMatch(elements.syncActivityAttention.innerHTML, /Pending title/);
  assert.match(elements.syncActivityBackground.innerHTML, /Pending title/);

  work = [];
  await loadSyncActivity();
  assert.equal(elements.syncActivityAttention.innerHTML, "");
  assert.equal(elements.syncActivityBackground.innerHTML, "");

  work = null;
  await assert.rejects(loadSyncActivity());
  assert.match(elements.syncActivityAttention.innerHTML, /Couldn’t check all sync issues/);
});

test("DVD warnings group by episode-order dialog and Trakt mismatches offer show fix", () => {
  const warning = {
    action: "mapping",
    status: "error",
    rawPayloadDebug: { ids: { tvdb: "555" } },
    details: "DVD order mapping warning: jellyfin cannot safely match TVDB episode 888 (S2E20): no unique episode",
  };
  const groups = groupActivityWork([{ ...warning, id: 1 }, { ...warning, id: 2 }], targets);
  assert.equal(groups.length, 1);
  assert.match(renderWorkGroupCard(groups[0], options), /data-episode-order-tvdb="555"/);
  const [trakt] = groupActivityWork([{
    id: 3,
    mediaType: "episode",
    title: "Dark - S01E01",
    status: "error",
    targetStates: [{ target: "trakt", status: "error", detail: "not_found" }],
  }], targets);
  assert.match(renderWorkGroupCard(trakt, options), /Not found on Trakt/);

  const duplicateDvd = {
    action: "mapping",
    status: "error",
    rawPayloadDebug: { ids: { tvdb: "73871" } },
    details: "DVD order mapping warning: jellyfin cannot safely match TVDB episode 131202 (S2E20): multiple episodes in the verified series share the same TVDB episode id (duplicate or misidentified files)",
  };
  const [dupGroup] = groupActivityWork([{ ...duplicateDvd, id: 4 }], targets);
  const dupHtml = renderWorkGroupCard(dupGroup, options);
  assert.match(dupHtml, /data-episode-order-tvdb="73871"/);
  assert.match(dupHtml, /multiple episodes with the same TVDB ID/);
});
