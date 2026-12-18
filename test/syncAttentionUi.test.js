import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const {
  attentionIssueMarkup,
  clientAttentionItemMarkup,
  recordClientAttention,
  renderSyncActivityStatus,
  renderSyncAttention,
  retryClientAttention,
  syncAttentionItemMarkup,
} = await import("../public/modules/sync-activity.js");
const { elements, state } = await import("../public/modules/state.js");
const {
  renderBackgroundStrip,
  renderManualTrackerCard,
  renderTrackerWriteReview,
} = await import("../public/modules/sync-activity-issues.js");

test("tracker review groups episodes across providers under one show", () => {
  const items = ["simkl", "trakt"].map((provider, index) => ({
    id: provider,
    provider,
    source: "tracker_write",
    title: "Example",
    groupTitle: "Example",
    groupKey: "example-show",
    episodeCode: `S01E0${index + 1}`,
    competing: true,
  }));
  const html = renderTrackerWriteReview(items, (item) => `<p>${item.id}</p>`);
  assert.equal((html.match(/data-tracker-review-group=/g) || []).length, 1);
  assert.match(html, /2 episodes · 2 updates · Simkl, Trakt/);
  assert.match(html, /<h4>S01E01<\/h4>/);
  assert.match(html, /<h4>S01E02<\/h4>/);
  assert.match(html, /Cancel selected/);
  assert.match(html, /Check all now/);
  assert.match(html, /without changing your watch history/);
  assert.match(html, /data-tracker-review-status role="status"/);
});

test("a held Simkl episode shows its number, reason, and Cancel update button", () => {
  const item = {
    id: "simkl",
    provider: "simkl",
    source: "tracker_write",
    title: "Simkl: Example - S02E03",
    groupTitle: "Example",
    groupKey: "example-show",
    episodeCode: "S02E03",
    watchedAt: "2026-10-22T12:34:56.000Z",
    reasonText: "Simkl didn’t confirm this watch yet. Plekt will check again.",
  };
  const html = renderTrackerWriteReview([item], syncAttentionItemMarkup);
  assert.match(html, /<strong>Example<\/strong><span>S02E03 · 1 update · Simkl<\/span>/);
  assert.match(html, /Simkl didn’t confirm this watch yet/);
  assert.match(html, />Cancel update<\/button>/);
});

test("sync status reflects current activity issues while showing plain status on page", () => {
  const previous = {
    progress: state.syncActivityProgress,
    issueCount: state.syncActivityCurrentIssueCount,
    attention: state.syncAttention,
    attentionCount: state.syncAttentionCount,
    attentionError: state.syncAttentionError,
    indicator: elements.syncProgressIndicator,
    indicatorText: elements.syncProgressText,
    pageStatus: elements.syncActivityStatus,
    pageStatusText: elements.syncActivityStatusText,
  };
  const indicator = { dataset: {}, title: "" };
  const indicatorText = { textContent: "" };
  const pageStatus = { dataset: {} };
  const pageStatusText = { textContent: "" };
  elements.syncProgressIndicator = indicator;
  elements.syncProgressText = indicatorText;
  elements.syncActivityStatus = pageStatus;
  elements.syncActivityStatusText = pageStatusText;
  state.syncActivityProgress = { total: 0, completed: 0, active: false, label: "" };
  state.syncActivityCurrentIssueCount = 21;
  state.syncAttention = [];
  state.syncAttentionCount = 0;
  state.syncAttentionError = null;

  try {
    renderSyncActivityStatus();
    assert.equal(indicatorText.textContent, "Sync - Attention Needed");
    assert.equal(pageStatusText.textContent, "Needs attention");
    assert.equal(indicator.dataset.syncState, "attention");
    assert.equal(indicator.dataset.attentionTone, "error");
  } finally {
    state.syncActivityProgress = previous.progress;
    state.syncActivityCurrentIssueCount = previous.issueCount;
    state.syncAttention = previous.attention;
    state.syncAttentionCount = previous.attentionCount;
    state.syncAttentionError = previous.attentionError;
    elements.syncProgressIndicator = previous.indicator;
    elements.syncProgressText = previous.indicatorText;
    elements.syncActivityStatus = previous.pageStatus;
    elements.syncActivityStatusText = previous.pageStatusText;
  }
});

test("sync status shows Hold and links to Initial sync while the first transfer is incomplete", async () => {
  const { initialSyncHoldsSync, renderInitialSync, stopInitialSyncUi, INITIAL_SYNC_RESULTS_PATH } = await import("../public/modules/initial-sync.js");
  const previous = {
    progress: state.syncActivityProgress,
    issueCount: state.syncActivityCurrentIssueCount,
    attention: state.syncAttention,
    attentionCount: state.syncAttentionCount,
    attentionError: state.syncAttentionError,
    token: state.token,
    indicator: elements.syncProgressIndicator,
    indicatorText: elements.syncProgressText,
    pageStatus: elements.syncActivityStatus,
    pageStatusText: elements.syncActivityStatusText,
  };
  const indicator = { dataset: {}, title: "" };
  const indicatorText = { textContent: "" };
  const pageStatus = { dataset: {} };
  const pageStatusText = { textContent: "" };
  const chip = { classList: { toggle() {} }, dataset: {}, setAttribute() {} };
  const chipText = { textContent: "" };
  const originalQuery = document.querySelector;
  document.querySelector = (selector) => {
    if (selector === "#initialSyncChip") return chip;
    if (selector === "#initialSyncChipText") return chipText;
    if (selector === "#sync-tools-initial-sync") return null;
    if (selector === "#initialSyncPageBody") return null;
    return originalQuery?.call(document, selector) ?? null;
  };
  elements.syncProgressIndicator = indicator;
  elements.syncProgressText = indicatorText;
  elements.syncActivityStatus = pageStatus;
  elements.syncActivityStatusText = pageStatusText;
  state.token = "test-token";
  state.syncActivityProgress = { total: 0, completed: 0, active: false, label: "" };
  state.syncActivityCurrentIssueCount = 0;
  state.syncAttention = [];
  state.syncAttentionCount = 0;
  state.syncAttentionError = null;

  try {
    renderInitialSync({ status: "partial", held: 2, interrupted: 0, remaining: 2, destinations: [], holds: [] }, "");
    assert.equal(initialSyncHoldsSync({ status: "partial" }), true);
    assert.equal(state.initialSyncHolding, true);
    renderSyncActivityStatus();
    assert.equal(indicatorText.textContent, "Sync - Hold");
    assert.equal(pageStatusText.textContent, "On hold until Initial sync finishes");
    assert.equal(indicator.dataset.syncState, "hold");
    assert.equal(indicator.dataset.settingsPath, INITIAL_SYNC_RESULTS_PATH);
  } finally {
    stopInitialSyncUi();
    state.initialSyncHolding = false;
    document.querySelector = originalQuery;
    state.syncActivityProgress = previous.progress;
    state.syncActivityCurrentIssueCount = previous.issueCount;
    state.syncAttention = previous.attention;
    state.syncAttentionCount = previous.attentionCount;
    state.syncAttentionError = previous.attentionError;
    state.token = previous.token;
    elements.syncProgressIndicator = previous.indicator;
    elements.syncProgressText = previous.indicatorText;
    elements.syncActivityStatus = previous.pageStatus;
    elements.syncActivityStatusText = previous.pageStatusText;
  }
});

test("cross-platform match issues render in the Sync Activity attention panel", () => {
  const previous = {
    attentionElement: elements.syncActivityAttention,
    matchReport: state.syncActivityMatchReport,
    matchIssueCount: state.syncActivityMatchIssueCount,
    syncAttention: state.syncAttention,
    clientAttention: state.clientAttention,
    attentionError: state.syncAttentionError,
    attentionLoading: state.syncAttentionLoading,
    attentionLoaded: state.syncAttentionLoaded,
    attentionSeverity: state.syncAttentionSeverity,
  };
  const classes = new Set(["hidden"]);
  const container = {
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
    },
    dataset: {},
    innerHTML: "",
    removeAttribute() {},
  };
  elements.syncActivityAttention = container;
  state.syncActivityMatchReport = {
    platforms: {
      plex: {
        samples: [{ id: "match-1", title: "The Missing Episode", media_type: "episode", show_title: "The Missing Show", season: 1, episode: 2 }],
      },
    },
  };
  state.syncActivityMatchIssueCount = 1;
  state.syncAttention = [];
  state.clientAttention = [];
  state.syncAttentionError = "";
  state.syncAttentionLoading = false;
  state.syncAttentionLoaded = true;
  state.syncAttentionSeverity = "clear";

  try {
    renderSyncAttention();
    assert.match(container.innerHTML, /Check title matches/);
    assert.match(container.innerHTML, /The Missing Episode/);
    assert.match(container.innerHTML, /Fix match/);
    assert.equal(classes.has("hidden"), false);
  } finally {
    elements.syncActivityAttention = previous.attentionElement;
    state.syncActivityMatchReport = previous.matchReport;
    state.syncActivityMatchIssueCount = previous.matchIssueCount;
    state.syncAttention = previous.syncAttention;
    state.clientAttention = previous.clientAttention;
    state.syncAttentionError = previous.attentionError;
    state.syncAttentionLoading = previous.attentionLoading;
    state.syncAttentionLoaded = previous.attentionLoaded;
    state.syncAttentionSeverity = previous.attentionSeverity;
  }
});

test("restore attention rows expose a target-specific retry action alongside skip", () => {
  const markup = attentionIssueMarkup("restore:run-123:projection-failed", {
    key: "restore-target:jellyfin:episode-key:1:1",
    provider: "jellyfin",
    title: "A Thousand Blows - S01E01",
    type: "episode",
    sourceMediaKey: "episode:1:1:imdb:tt21974956",
    watchedAt: "2026-08-22T01:21:00.000Z",
    reason: "timed out after 30000ms: jellyfin: A Thousand Blows - S01E01",
    localHref: "/tvshow/a-thousand-blows/season/1/episode/1?historyId=watch-1",
    canRepair: true,
    repairLabel: "Retry on Jellyfin",
  });

  assert.match(markup, /data-sync-attention-retry-item="restore:run-123:projection-failed"/);
  assert.match(markup, /data-sync-attention-item-key="restore-target:jellyfin:episode-key:1:1"/);
  assert.match(markup, />Retry on Jellyfin<\/button>/);
  assert.match(markup, /data-sync-attention-skip-item/);
});

test("client attention keeps the affected media and a safe retry payload", async () => {
  const previousAttention = state.clientAttention;
  const previousRetrying = state.clientAttentionRetrying;
  const previousFetch = globalThis.fetch;
  const calls = [];
  state.clientAttention = [];
  state.clientAttentionRetrying = "";
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ ok: true, inserted: 1, propagated: 1 }) };
  };

  try {
    const item = recordClientAttention("Manual watch update failed with 502", "error", {
      title: "Watch update failed",
      summary: "Could not mark The Walking Dead · S07E12 watched. Server response: Manual watch update failed with 502",
      context: {
        actionLabel: "Manual watch update",
        affectedMedia: "The Walking Dead · S07E12",
        provider: "Jellyfin",
        failureReason: "Jellyfin: Upstream request failed (connection refused)",
      },
      retry: { endpoint: "/api/manual-watch", method: "POST", body: { records: [{ title: "The Walking Dead - S07E12", resync_only: true }] }, label: "Retry watch update" },
    });

    assert.equal(item.context.affectedMedia, "The Walking Dead · S07E12");
    assert.equal(item.context.retry.label, "Retry watch update");
    const markup = clientAttentionItemMarkup(item);
    assert.match(markup, /The Walking Dead · S07E12/);
    assert.match(markup, /data-sync-client-retry=/);
    assert.match(markup, />Retry watch update<\/button>/);
    assert.match(markup, />Open affected page<\/a>/);
    assert.match(markup, /Failure reason/);
    assert.match(markup, /Jellyfin: Upstream request failed \(connection refused\)/);
    assert.match(markup, />Open logs<\/a>/);
    const result = await retryClientAttention(item.id);
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/manual-watch");
    assert.deepEqual(JSON.parse(calls[0].options.body), { records: [{ title: "The Walking Dead - S07E12", resync_only: true }] });
    assert.equal(state.clientAttention.length, 0);
  } finally {
    globalThis.fetch = previousFetch;
    state.clientAttention = previousAttention;
    state.clientAttentionRetrying = previousRetrying;
  }
});

test("media-server rows with retained source data stay retryable when the capability flag is stale", () => {
  const markup = attentionIssueMarkup("restore:run-789:projection-failed", {
    key: "restore-target:jellyfin:episode-key:1:1",
    provider: "jellyfin",
    title: "A Thousand Blows - S01E01",
    type: "episode",
    sourceMediaKey: "episode:1:1:imdb:tt21974956",
    canRepair: false,
    repairLabel: "Retry on Jellyfin",
  });

  assert.match(markup, /data-sync-attention-retry-item/);
  assert.match(markup, />Retry on Jellyfin<\/button>/);
  assert.match(markup, /data-sync-attention-skip-item/);
});

test("a Silo restore issue with retained source data shows Retry on Silo", () => {
  const markup = attentionIssueMarkup("restore:run-silo:projection-failed", {
    key: "restore-target:silo:movie-key:x:x",
    provider: "silo",
    title: "Silo Restore Movie",
    type: "movie",
    sourceMediaKey: "movie:tmdb:42",
    repairLabel: "Retry on Silo",
  });

  assert.match(markup, />Retry on Silo<\/button>/);
  assert.match(markup, /data-sync-attention-skip-item/);
});

test("a movie restore issue with null season and episode shows no episode code", () => {
  const markup = attentionIssueMarkup("restore:run-silo:projection-failed", {
    key: "restore-target:silo:movie-key:x:x",
    provider: "silo",
    title: "Silo Restore Movie",
    type: "movie",
    season: null,
    episode: null,
    sourceSeason: null,
    sourceEpisode: null,
    watchedAt: "2026-12-18T10:00:00.000Z",
  });

  assert.doesNotMatch(markup, /S\d+E\d+/);
  assert.match(markup, /App: Silo/);
});

test("restore attention rows without repair data do not advertise a retry", () => {
  const markup = attentionIssueMarkup("restore:run-456:projection-failed", {
    key: "restore-example:missing-row",
    provider: "jellyfin",
    title: "Unknown media",
    candidate: true,
    canRepair: false,
  });

  assert.doesNotMatch(markup, /data-sync-attention-retry-item/);
  assert.doesNotMatch(markup, /data-sync-attention-skip-item/);
});

test("groupAttentionIssues groups episodes by show and separates movies", async () => {
  const { groupAttentionIssues } = await import("../public/modules/sync-activity.js");
  const issues = [
    { key: "item-1", title: "Risky Rewards - S01E01", showTitle: "Risky Rewards", type: "episode", season: 1, episode: 1 },
    { key: "item-2", title: "Risky Rewards - S01E02", showTitle: "Risky Rewards", type: "episode", season: 1, episode: 2 },
    { key: "item-3", title: "Inception", type: "movie" },
  ];

  const groups = groupAttentionIssues(issues);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].kind, "show");
  assert.equal(groups[0].title, "Risky Rewards");
  assert.equal(groups[0].issues.length, 2);
  assert.equal(groups[1].kind, "movie");
  assert.equal(groups[1].title, "Inception");
  assert.equal(groups[1].issues.length, 1);
});

test("attentionIssueList groups multiple show episodes under an expandable show group", async () => {
  const syncActivity = await import("../public/modules/sync-activity.js");

  const item = {
    id: "restore:run-123:trakt-rejected",
    context: {
      issueItems: [
        { key: "row-1", sourceRowId: "watch-1", title: "Risky Rewards - S01E01", showTitle: "Risky Rewards", type: "episode", season: 1, episode: 1, provider: "trakt", canRepair: true },
        { key: "row-2", sourceRowId: "watch-2", title: "Risky Rewards - S01E02", showTitle: "Risky Rewards", type: "episode", season: 1, episode: 2, provider: "trakt", canRepair: true },
      ],
      issueCount: 2,
      issueItemsComplete: true,
    },
  };

  state.syncAttentionExpandedShows.clear();
  const collapsedMarkup = syncActivity.syncAttentionItemMarkup(item);
  assert.match(collapsedMarkup, /data-sync-attention-toggle-show/);
  assert.match(collapsedMarkup, /data-sync-attention-retry-show/);
  assert.match(collapsedMarkup, /data-sync-attention-skip-show/);
  assert.match(collapsedMarkup, />Risky Rewards<\/h4>/);
  assert.match(collapsedMarkup, /2 affected watches/);
  assert.doesNotMatch(collapsedMarkup, /data-sync-attention-retry-item/);

  const actionKey = `${item.id}:riskyrewards`;
  state.syncAttentionExpandedShows.add(actionKey);
  const expandedMarkup = syncActivity.syncAttentionItemMarkup(item);
  assert.match(expandedMarkup, /sync-attention-show-episodes/);
  assert.match(expandedMarkup, /Risky Rewards - S01E01/);
  assert.match(expandedMarkup, /Risky Rewards - S01E02/);
  assert.match(expandedMarkup, /data-sync-attention-retry-item="restore:run-123:trakt-rejected"/);
  assert.match(expandedMarkup, /data-sync-attention-skip-item/);
});

test("background strip groups automatic tracker checks separately from manual review", () => {
  const autoTrackers = [
    { id: "t1", provider: "simkl", automaticRecheck: true, nextCheckAt: Date.now() + 600000 },
    { id: "t2", provider: "simkl", automaticRecheck: true, nextCheckAt: Date.now() + 1200000 },
  ];
  const bg = renderBackgroundStrip({ autoCheckTrackers: autoTrackers });
  assert.match(bg, /Checking 2 Simkl watches in the background/);
  assert.match(bg, /data-tracker-recheck-all/);
  const manual = renderManualTrackerCard([
    { id: "m1", provider: "simkl", source: "tracker_write", title: "Dune", groupTitle: "Dune", competing: true },
    { id: "d1", provider: "simkl", source: "tracker_write", title: "Arrival", groupTitle: "Arrival", duplicate: true },
  ]);
  assert.match(manual, /Clear 1 extra copy/);
  assert.match(manual, /Watch updates needing review/);
});

test("renderManualTrackerCard clearly marks tracker-confirmed copies and renders busy animation attributes", () => {
  const pairHtml = renderManualTrackerCard([
    {
      id: "tracker-intent-1",
      provider: "trakt",
      source: "tracker_write",
      title: "Trakt: Outlander - S02E10",
      groupTitle: "Outlander",
      groupKey: '["show","outlander"]',
      episodeCode: "S02E10",
      watchedAt: "2026-11-27T12:00:00.000Z",
      competing: true,
      confirmedOnTracker: true,
    },
    {
      id: "tracker-intent-2",
      provider: "trakt",
      source: "tracker_write",
      title: "Trakt: Outlander - S02E10",
      groupTitle: "Outlander",
      groupKey: '["show","outlander"]',
      episodeCode: "S02E10",
      watchedAt: "2026-11-27T12:00:00.000Z",
      competing: true,
      confirmedOnTracker: true,
    },
  ], { syncAttentionSkipping: "tracker-intent-1" });

  assert.match(pairHtml, /sync-issue-item-badge--success">Already on Trakt<\/span>/);
  assert.match(pairHtml, /Already on Trakt — Plekt paused 2 extra queued copies to avoid duplicates\. Safe to cancel all copies; nothing in Plekt or Trakt will be lost\./);
  assert.match(pairHtml, /class="sync-tracker-copy-row is-busy"/);
  assert.match(pairHtml, /data-sync-attention-skip="tracker-intent-1" disabled aria-busy="true">Cancelling…<\/button>/);

  const singleHtml = renderManualTrackerCard([
    {
      id: "tracker-intent-3",
      provider: "trakt",
      source: "tracker_write",
      title: "Trakt: Marcella - S03E07",
      groupTitle: "Marcella",
      groupKey: '["show","marcella"]',
      episodeCode: "S03E07",
      watchedAt: "2021-03-11T17:23:00.000Z",
      competing: true,
      confirmedOnTracker: true,
    },
  ]);
  assert.match(singleHtml, /Already on Trakt — Plekt paused this extra queued copy to avoid a duplicate\. Safe to cancel; nothing in Plekt or Trakt will be lost\./);
  assert.doesNotMatch(singleHtml, /Two copies of this watch/);
});
