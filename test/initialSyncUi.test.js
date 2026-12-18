import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const {
  initialTransferRowsMarkup,
  initialSyncResultsMarkup,
  initialSyncPageMarkup,
  holdReasonCopy,
  initialSyncHoldsSync,
  loadInitialSyncSummary,
  renderInitialSync,
  INITIAL_SYNC_RESULTS_PATH,
  resendTransferDestination,
  findTransferDestination,
  transferLineMarkup,
  stopInitialSyncUi,
  loadInitialSyncMatches,
  clearInitialSyncMatches,
  initialSyncFixQueries,
  markInitialSyncFix,
  markInitialSyncFixEverywhere,
  startInitialSyncFixes,
  finishInitialSyncFixes,
  pendingFixDestinations,
  beginInitialSyncSave,
  failInitialSyncSave,
  markInitialSyncOpening,
} = await import("../public/modules/initial-sync.js");
const { state } = await import("../public/modules/state.js");

function classListStub(initial = []) {
  const values = new Set(initial);
  return {
    add: (...names) => names.forEach((name) => values.add(name)),
    remove: (...names) => names.forEach((name) => values.delete(name)),
    contains: (name) => values.has(name),
    toggle(name, force) {
      if (force === undefined ? !values.has(name) : force) values.add(name);
      else values.delete(name);
    },
  };
}

function fakeNodes() {
  const chip = { classList: classListStub(["hidden"]), dataset: {}, setAttribute(name, value) { this[name] = value; } };
  const chipText = { textContent: "" };
  const section = { classList: classListStub(["hidden"]) };
  const pageBody = { innerHTML: "", dataset: {} };
  return {
    chip, chipText, section, pageBody,
    map: {
      "#initialSyncChip": chip,
      "#initialSyncChipText": chipText,
      "#sync-tools-initial-sync": section,
      "#initialSyncPageBody": pageBody,
    },
  };
}

const emby = { provider: "emby", label: "Emby · Home", connectionId: "emby-1", total: 2637, planned: 14, already: 494, confirmed: 1 };

test("transfer rows reuse the setup import card and escape user text", () => {
  const markup = initialSyncResultsMarkup({
    status: "partial",
    destinations: [{ provider: "jellyfin", label: "<img src=x onerror=1>", status: "failed", remaining: 1, total: 3, error: "<b>offline</b>" }],
    holds: [{ destination: "<img src=x onerror=1>", provider: "jellyfin", reason: "review", detail: "<i>x</i>", count: 1 }],
  }, "");
  assert.match(markup, /class="setup-import-row setup-transfer-row"/);
  assert.match(markup, /&lt;img src=x onerror=1&gt;/);
  assert.match(markup, /&lt;b&gt;offline&lt;\/b&gt;/);
  assert.doesNotMatch(markup, /<img src=x|<b>offline|<i>x/);
  assert.doesNotMatch(markup, /initial-sync-(tile|banner|rollup|row)\b/);
});

test("bulk holds are one line per destination and reason, with on-page retry instead of jump links", () => {
  const markup = initialTransferRowsMarkup({
    status: "partial",
    held: 12,
    destinations: [{ ...emby, status: "partial", held: 12, remaining: 12 }],
    holds: [
      { destination: "Emby · Home", provider: "emby", reason: "ambiguous_identity", count: 10 },
      { destination: "Emby · Home", provider: "emby", reason: "no_verified_id", count: 2 },
    ],
    items: [{ title: "10 Cloverfield Lane", status: "review", destination: "Emby · Home" }],
  });
  assert.equal(markup.match(/setup-transfer-note/g).length, 1);
  assert.match(markup, /12 held · need an ID check\./);
  assert.match(markup, /data-initial-sync-resend="server:emby-1">Retry held</);
  assert.doesNotMatch(markup, /Open History|Open Full Sync|Check tracker|Open Sync Activity/);
  assert.doesNotMatch(markup, /10 Cloverfield Lane/);
});

test("titles missing from a server's libraries are a muted info line, not a hold", () => {
  const markup = initialTransferRowsMarkup({
    status: "completed",
    held: 0,
    destinations: [{ ...emby, status: "completed", held: 0, notInLibrary: 2623, remaining: 2623 }],
    holds: [
      { destination: "Emby · Home", provider: "emby", reason: "missing_item", count: 2600 },
      { destination: "Emby · Home", provider: "emby", reason: "server_item_missing", count: 23 },
    ],
  });
  assert.match(markup, /1 added · 494 already there · 2,623 not in this server's libraries\.</);
  assert.doesNotMatch(markup, /setup-transfer-note/);
  assert.doesNotMatch(markup, /held ·|Check libraries|data-initial-sync-resend/);
  assert.match(markup, /badge badge-success">Complete</);
});

test("setup rows stay one line: holds are a single count with no links off the step", () => {
  const markup = initialTransferRowsMarkup({
    status: "partial",
    destinations: [{ ...emby, status: "partial", held: 5 }],
    holds: [{ destination: "Emby · Home", provider: "emby", reason: "no_watched_date", count: 5 }],
  }, { links: false });
  assert.match(markup, /1 added · 494 already there · 5 held\./);
  assert.doesNotMatch(markup, /need a watch-date check|setup-transfer-note|href=/);
  assert.match(markup, /data-initial-sync-resend="server:emby-1">Retry held</);
});

test("unsent watches offer Continue sending for each destination, inline", () => {
  const markup = initialTransferRowsMarkup({
    status: "partial",
    destinations: [
      { ...emby, key: "server:emby-1", status: "partial", interrupted: 2636, remaining: 2636 },
      { key: "tracker:trakt", provider: "trakt", label: "Trakt", status: "partial", interrupted: 4, remaining: 4, total: 4 },
    ],
  });
  assert.match(markup, /2,636 not sent yet\./);
  assert.match(markup, /data-initial-sync-resend="server:emby-1">Continue sending</);
  assert.match(markup, /data-initial-sync-resend="tracker:trakt">Continue sending</);
  assert.doesNotMatch(markup, /data-backfill-id|Recheck later/);
});

test("a failed server with nothing left offers Recheck", () => {
  const markup = initialTransferRowsMarkup({
    status: "partial",
    destinations: [{ provider: "jellyfin", label: "Jellyfin", connectionId: "jf-1", status: "failed", remaining: 0, total: 0, error: "offline" }],
  });
  assert.match(markup, /data-initial-sync-resend="server:jf-1">Recheck</);
  assert.match(markup, /badge-error/);
});

test("Continue sending posts one destination and shows progress without a dialog", async () => {
  const previousToken = state.token;
  const previousFetch = globalThis.fetch;
  const previousQuery = document.querySelector;
  const previousView = state.activeView;
  const nodes = fakeNodes();
  const calls = [];
  state.token = "resend-key";
  state.activeView = "initialSync";
  document.querySelector = (selector) => nodes.map[selector] || null;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.method !== "POST") return { ok: true, status: 200, json: async () => ({ status: "partial", destinations: [{ ...emby, key: "server:emby-1", status: "partial", interrupted: 3 }] }) };
    return { ok: true, status: 202, json: async () => ({ ok: true, status: "running", destinations: [{ ...emby, key: "server:emby-1", status: "planning" }] }) };
  };
  try {
    await loadInitialSyncSummary();
    calls.length = 0;
    const pending = resendTransferDestination("server:emby-1");
    assert.match(nodes.pageBody.innerHTML, /data-initial-sync-destination="server:emby-1" data-status="planning"/);
    const result = await pending;
    assert.equal(calls[0].url, "/api/setup/initial-sync/resend");
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].options.body), { destination: "server:emby-1" });
    assert.equal(result.status, "running");
    // The server runs one resend at a time, so other rows wait.
    const other = transferLineMarkup({ provider: "jellyfin", connectionId: "jf-1", status: "failed", remaining: 0, total: 0 });
    assert.match(other, /data-initial-sync-resend="server:jf-1" disabled title="Available when the current send finishes\."/);
    assert.equal(calls.some((call) => /server-initial-sync/.test(call.url)), false);
  } finally {
    stopInitialSyncUi();
    state.token = previousToken;
    state.activeView = previousView;
    globalThis.fetch = previousFetch;
    document.querySelector = previousQuery;
  }
});

test("a setup row carries its destination's Sent line, matched by connection or provider", () => {
  const data = { destinations: [
    { key: "server:emby-2", provider: "emby", connectionId: "emby-2", label: "Emby · Other" },
    { key: "server:emby-1", provider: "emby", connectionId: "emby-1", label: "Emby · Home" },
    { key: "tracker:simkl", provider: "simkl", label: "Simkl" },
  ] };
  assert.equal(findTransferDestination(data, { provider: "emby", connectionId: "emby-1" }).key, "server:emby-1");
  assert.equal(findTransferDestination(data, { provider: "simkl" }).key, "tracker:simkl");
  assert.equal(findTransferDestination(data, { provider: "trakt" }), null);
  const line = transferLineMarkup({ ...data.destinations[1], status: "running", total: 10, pending: 5, confirmed: 5 });
  assert.match(line, /setup-transfer-line-label">Sent</);
  assert.doesNotMatch(line, /progressbar|setup-import-progress/);
});

test("running rows show the counts, no progress bar and no recheck action", () => {
  const markup = initialTransferRowsMarkup({
    status: "running",
    destinations: [{ ...emby, status: "running", total: 40, pending: 10, confirmed: 30 }],
  });
  assert.doesNotMatch(markup, /progressbar|setup-import-progress/);
  assert.match(markup, /30 added so far · 10 to send\./);
  assert.doesNotMatch(markup, /data-backfill-id/);
});

test("the chip opens Initial sync and the settings card hides before any transfer", () => {
  const previousToken = state.token;
  const previousQuery = document.querySelector;
  const previousView = state.activeView;
  const nodes = fakeNodes();
  state.token = "test-key";
  state.activeView = "dashboard";
  document.querySelector = (selector) => nodes.map[selector] || null;
  try {
    assert.equal(INITIAL_SYNC_RESULTS_PATH, "/initial-sync");
    renderInitialSync({ status: "running", remaining: 4, total: 9, destinations: [] });
    assert.equal(nodes.chip.classList.contains("hidden"), false);
    assert.match(nodes.chipText.textContent, /Initial sync · 4 left/);
    assert.match(nodes.chip["aria-label"], /Open Initial sync/);
    assert.equal(nodes.chip.dataset.settingsPath, "/initial-sync");
    assert.equal(nodes.section.classList.contains("hidden"), false);
    for (const [status, label] of [["interrupted", "Interrupted"], ["partial", "Partially completed"], ["failed", "Failed"]]) {
      renderInitialSync({ status, remaining: 2, total: 9 });
      assert.equal(nodes.chip.classList.contains("hidden"), false);
      assert.match(nodes.chipText.textContent, new RegExp(label));
    }
    for (const status of ["skipped", "completed"]) {
      renderInitialSync({ status, remaining: 0, total: 9 });
      assert.equal(nodes.chip.classList.contains("hidden"), true);
      assert.equal(nodes.section.classList.contains("hidden"), false);
      }
    renderInitialSync({ status: "not_started" });
    assert.equal(nodes.section.classList.contains("hidden"), true);
  } finally {
    state.token = previousToken;
    state.activeView = previousView;
    document.querySelector = previousQuery;
  }
});

test("sidebar chip stays short and lists no hold numbers", () => {
  const previousToken = state.token;
  const previousQuery = document.querySelector;
  const nodes = fakeNodes();
  state.token = "test-key";
  document.querySelector = (selector) => nodes.map[selector] || null;
  try {
    assert.match(holdReasonCopy("", "Simkl batch quota is held until the next quota reset"), /waiting on tracker quota/i);
    renderInitialSync({
      status: "partial",
      held: 2418,
      remaining: 2418,
      holds: [
        { reason: "", detail: "Not sent: Simkl batch quota is held until the next quota reset", count: 693 },
        { reason: "", detail: "Not sent: Simkl did not accept this play: recorded 0 plays", count: 800 },
        { reason: "tracker_ambiguous", count: 655 },
        { reason: "no_verified_id", count: 268 },
        { reason: "implausible_watch_date", count: 2 },
        { reason: "pending_write", count: 4 },
      ],
    });
    assert.match(nodes.chipText.textContent, /^Initial sync · Partially completed$/);
  } finally {
    state.token = previousToken;
    document.querySelector = previousQuery;
  }
});

test("Initial sync page cards expand title samples and keep retry on the page", () => {
  const markup = initialSyncPageMarkup({
    status: "partial",
    held: 3,
    destinations: [
      { ...emby, key: "server:emby-1", status: "partial", held: 2 },
      { key: "tracker:simkl", provider: "simkl", label: "Simkl", status: "failed", error: "Media-server watched-state read failed; no items sent." },
    ],
    holds: [
      { destination: "Emby · Home", provider: "emby", reason: "ambiguous_identity", count: 2 },
    ],
    items: [
      { title: "10 Cloverfield Lane", reason: "ambiguous_identity", destination: "Emby · Home" },
      { title: "Arrival", reason: "ambiguous_identity", destination: "Emby · Home", season: 1, episode: 2 },
    ],
  });
  assert.match(markup, /class="sync-tool-details initial-sync-destination"/);
  assert.match(markup, /accordion-chevron/);
  assert.match(markup, /status-pill status-warning">Partially completed</);
  assert.match(markup, /status-pill status-error">Failed</);
  assert.doesNotMatch(markup, /class="badge/);
  assert.match(markup, /2 held · need an ID check\./);
  assert.match(markup, /data-initial-sync-expand/);
  assert.match(markup, /10 Cloverfield Lane/);
  assert.match(markup, /Arrival · S1E2/);
  assert.match(markup, /data-initial-sync-fix="match"[^>]*data-title="10 Cloverfield Lane"[^>]*>Fix match</);
  assert.match(markup, /data-initial-sync-fix="match"[^>]*data-title="Arrival"[^>]*data-season="1"[^>]*data-episode="2"/);
  assert.doesNotMatch(markup, /href=|Open title/);
  assert.match(markup, /data-initial-sync-resend="server:emby-1">Retry held</);
  assert.match(markup, /data-initial-sync-resend="tracker:simkl">Recheck</);
  assert.match(markup, /media-force-sync-choice/);
  assert.doesNotMatch(markup, /Open History|Check tracker|Open Sync Activity|syncActivityInitialSync/);
});

test("a partial server with only not-in-library holds still explains itself and offers Recheck", () => {
  const markup = initialSyncPageMarkup({
    status: "partial",
    destinations: [{ key: "server:silo-1", connectionId: "silo-1", provider: "silo", label: "Silo · Fixture", status: "partial", confirmed: 3, already: 519, held: 0 }],
    holds: [{ destination: "Silo · Fixture", provider: "silo", reason: "missing_item", count: 8614 }],
    items: [],
  });
  assert.match(markup, /Some watches were not confirmed by Silo · Fixture\./);
  assert.match(markup, /data-initial-sync-resend="server:silo-1">Recheck</);
  assert.match(markup, /up to 8,614 per server/);
});

test("initial sync summary uses an authenticated read-only request", async () => {
  const previousToken = state.token;
  const previousFetch = globalThis.fetch;
  const previousQuery = document.querySelector;
  const calls = [];
  const nodes = fakeNodes();
  state.token = "initial-sync-test-key";
  document.querySelector = (selector) => nodes.map[selector] || null;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: "planning", remaining: 2, total: 5, destinations: [], items: [] }) };
  };
  try {
    const result = await loadInitialSyncSummary();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/setup/initial-sync");
    assert.equal(calls[0].options.method, undefined);
    assert.equal(calls[0].options.cache, "no-store");
    assert.equal(calls[0].options.headers["X-Api-Key"], "initial-sync-test-key");
    assert.equal(result.status, "planning");
    assert.equal(nodes.chip.classList.contains("hidden"), false);
  } finally {
    state.token = previousToken;
    globalThis.fetch = previousFetch;
    document.querySelector = previousQuery;
  }
});

test("empty and skipped setup transfers have explicit status labels", () => {
  for (const status of ["not_started", "skipped", "waiting"]) {
    const markup = initialSyncResultsMarkup({ status, destinations: [{ provider: "plex", label: "Plex", status }] }, "");
    assert.doesNotMatch(markup, /Status unavailable/);
  }
});

test("incomplete initial sync statuses hold scheduled sync", () => {
  assert.equal(initialSyncHoldsSync({ status: "partial" }), true);
  assert.equal(initialSyncHoldsSync({ status: "running" }), true);
  assert.equal(initialSyncHoldsSync({ status: "interrupted" }), true);
  assert.equal(initialSyncHoldsSync({ status: "failed" }), true);
  assert.equal(initialSyncHoldsSync({ status: "completed" }), false);
  assert.equal(initialSyncHoldsSync({ status: "skipped" }), false);
  assert.equal(initialSyncHoldsSync({ status: "not_started" }), false);
  assert.equal(initialSyncHoldsSync(null), false);
});

test("the Initial sync page lists problems first, folds finished destinations and explains holds once", () => {
  const done = (n) => ({ key: `server:ok-${n}`, connectionId: `ok-${n}`, provider: "plex", label: `Plex ${n}`, status: "completed", confirmed: 0, already: 5 });
  const markup = initialSyncPageMarkup({
    status: "partial",
    destinations: [
      done(1), done(2),
      { key: "tracker:simkl", provider: "simkl", label: "Simkl", status: "partial", held: 5 },
    ],
    holds: [
      { destination: "Simkl", provider: "simkl", reason: "tracker_ambiguous", count: 5, detail: "batch item did not accept" },
      { destination: "Plex 1", provider: "plex", reason: "missing_item", count: 8614 },
    ],
    items: [],
  });
  assert.ok(markup.indexOf('data-initial-sync-destination="tracker:simkl"') < markup.indexOf("initial-sync-finished-group"));
  assert.match(markup, /2 destinations complete/);
  assert.match(markup, /initial-sync-hold-hint/);
  assert.match(markup, /initial-sync-footnote[^>]*>Titles a server's libraries do not have \(up to 8,614 per server\)/);
  assert.doesNotMatch(markup, /not in this server's libraries/);
});

test("a single finished destination is not folded", () => {
  const markup = initialSyncPageMarkup({
    status: "partial",
    destinations: [
      { key: "server:a", connectionId: "a", provider: "plex", label: "Plex", status: "completed" },
      { key: "tracker:simkl", provider: "simkl", label: "Simkl", status: "failed", error: "boom" },
    ],
    holds: [], items: [],
  });
  assert.doesNotMatch(markup, /initial-sync-finished-group/);
});

const traktDestination = { key: "tracker:trakt", provider: "trakt", label: "Trakt", status: "partial", held: 4 };

test("twin shows with their own ids get an explanation with the tracker's ids beside Plekt's, and no Fix match", async () => {
  const previousToken = state.token;
  const previousFetch = globalThis.fetch;
  const calls = [];
  state.token = "initial-sync-test-key";
  clearInitialSyncMatches();
  const candidates = [
    { rowId: "row-2001", ids: { tvdb: "76156", tmdb: "4556", imdb: "tt0285403" }, firstWatchedAt: "2001-10-02T11:00:00.000Z", watchedEpisodes: 1 },
    { rowId: "row-2026", ids: { tvdb: "465690", tmdb: "295778", imdb: "tt40197357" }, firstWatchedAt: "2026-04-06T15:04:02.000Z", watchedEpisodes: 1 },
  ];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    const items = JSON.parse(options.body).items;
    // Each episode has its own history rows, but the same two shows.
    return { ok: true, json: async () => ({ matches: items.map((item) => ({ candidates: candidates.map((entry) => ({ ...entry, rowId: `${entry.rowId}-e${item.episode}` })) })) }) };
  };
  const data = {
    status: "partial", held: 1,
    destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "ambiguous_identity", count: 3 }],
    items: [1, 2, 3].map((episode) => ({ title: "Scrubs", reason: "ambiguous_identity", destination: "Trakt", type: "episode", season: 1, episode,
      conflicts: [{ namespace: "tmdb", plekt: "295778", tracker: "4556" }] })),
  };
  try {
    const before = initialSyncPageMarkup(data);
    assert.match(before, /data-initial-sync-fix="match"[^>]*>Fix match</, "the button works before the lookup finishes");
    const queries = initialSyncFixQueries(data);
    assert.equal(queries.length, 3);
    await loadInitialSyncMatches(queries);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/setup/initial-sync/matches");
    assert.equal(calls[0].options.method, "POST");
    assert.equal(calls[0].options.headers["X-Api-Key"], "initial-sync-test-key");
    const markup = initialSyncPageMarkup(data);
    assert.match(markup, /Plekt keeps two separate shows called Scrubs: first watched 2 Oct 2001, 1 episode in Plekt; and first watched 6 Apr 2026, 1 episode in Plekt\./);
    assert.doesNotMatch(markup.match(/<p[^>]*initial-sync-sample-note[^>]*>[^<]*Plekt keeps two[^<]*<\/p>/)[0], /TVDB 76156|TVDB 465690/, "the note names no ids Plekt's user would not know");
    assert.match(markup, /Trakt already lists these episodes under TMDB 4556, which does not match Plekt(?:'|&#39;)s TMDB 295778, so nothing was sent/);
    assert.doesNotMatch(markup, /Nothing is wrong in Plekt/, "notes stay short enough for one line");
    assert.match(markup, /Scrubs · S1E1, S1E2, S1E3/, "episodes of the same pair are listed together");
    assert.equal((markup.match(/data-initial-sync-fix=/g) || []).length, 1, "one Fix match opens the dialog that lists both shows");
    assert.doesNotMatch(markup, /data-initial-sync-never|Never watched TVDB/, "no id-labelled buttons on the row");
    const fix = markup.match(/<button[^>]*data-initial-sync-fix="match"[^>]*>Fix match<\/button>/)[0];
    assert.match(fix, /data-candidate-tvdb="76156,465690"/);
    assert.match(fix, /data-candidate-rows="[^"]*76156[^"]*row-2001-e1/, "each show's anchor row travels with the button for Never watched");
    assert.match(fix, /data-candidate-rows="[^"]*465690[^"]*row-2026-e1/);
    assert.doesNotMatch(markup, /href=|Open title/);
    await loadInitialSyncMatches(queries);
    assert.equal(calls.length, 1, "a looked-up title is not requested again");
  } finally {
    state.token = previousToken;
    globalThis.fetch = previousFetch;
    clearInitialSyncMatches();
  }
});

test("twin shows held by Plekt itself do not claim the tracker lists them under other ids", async () => {
  const previousToken = state.token;
  const previousFetch = globalThis.fetch;
  state.token = "initial-sync-test-key";
  clearInitialSyncMatches();
  const candidates = [
    { rowId: "row-a", ids: { tvdb: "76215", tmdb: "3099" }, firstWatchedAt: "2019-08-20T10:00:00.000Z", watchedEpisodes: 4 },
    { rowId: "row-b", ids: { tvdb: "361735", tmdb: "82856" }, firstWatchedAt: "2019-08-20T11:00:00.000Z", watchedEpisodes: 10 },
  ];
  globalThis.fetch = async (url, options) => ({ ok: true, json: async () => ({ matches: JSON.parse(options.body).items.map(() => ({ candidates })) }) });
  const data = {
    status: "partial", held: 1,
    destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "ambiguous_identity", count: 1 }],
    items: [{ title: "Swamp Thing", reason: "ambiguous_identity", destination: "Trakt", type: "episode", season: 1, episode: 1 }],
  };
  try {
    await loadInitialSyncMatches(initialSyncFixQueries(data));
    const markup = initialSyncPageMarkup(data);
    assert.match(markup, /Plekt keeps two separate shows called Swamp Thing: first watched 20 Aug 2019, 4 episodes in Plekt; and first watched 20 Aug 2019, 10 episodes in Plekt\./);
    assert.doesNotMatch(markup, /already lists|different IDs|TVDB \d/);
  } finally {
    state.token = previousToken;
    globalThis.fetch = previousFetch;
    clearInitialSyncMatches();
  }
});

test("a placeholder watch date offers the watch-date dialog on the page", () => {
  clearInitialSyncMatches();
  const markup = initialSyncPageMarkup({
    status: "partial", held: 1,
    destinations: [{ ...traktDestination, held: 1 }],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "implausible_watch_date", count: 1 }],
    items: [{ title: "Shoresy", reason: "implausible_watch_date", destination: "Trakt", type: "episode", season: 5, episode: 3 }],
  });
  assert.match(markup, /need a watch-date check/);
  assert.match(markup, /data-initial-sync-fix="date"[^>]*data-title="Shoresy"[^>]*data-season="5"[^>]*data-episode="3"[^>]*>Fix watch date</);
  assert.doesNotMatch(markup, /href=|Open title|Fix it in History/);
});

test("tracker-numbering holds stay explained rows with no fix button and no dismiss", () => {
  const markup = initialSyncPageMarkup({
    status: "partial", held: 83,
    destinations: [{ ...traktDestination, held: 83 }],
    holds: [
      { destination: "Trakt", provider: "trakt", reason: "review", detail: "Not sent: Trakt could not match this title by its ids (not in the Trakt catalog)", count: 36 },
      { destination: "Trakt", provider: "trakt", reason: "review", detail: "The tracker did not show this play after the write.", count: 47 },
    ],
    items: [],
  });
  assert.match(markup, /36 held · not in the tracker catalog\./);
  assert.match(markup, /47 held · not confirmed by the tracker\./);
  assert.doesNotMatch(markup, /data-initial-sync-fix|dismiss|href=/i);
});

test("the page markup has no link that leaves it", () => {
  const markup = initialSyncPageMarkup({
    status: "partial", held: 5,
    destinations: [traktDestination, { ...emby, key: "server:emby-1", status: "partial", held: 1 }],
    holds: [
      { destination: "Trakt", provider: "trakt", reason: "no_verified_id", count: 2 },
      { destination: "Trakt", provider: "trakt", reason: "tracker_ambiguous", count: 1 },
      { destination: "Emby · Home", provider: "emby", reason: "no_watched_date", count: 1 },
    ],
    items: [
      { title: "Heat", reason: "no_verified_id", destination: "Trakt", type: "movie" },
      { title: "Shoresy S01E05", reason: "tracker_ambiguous", destination: "Trakt", type: "episode", season: 1, episode: 5 },
      { title: "Arrival", reason: "no_watched_date", destination: "Emby · Home", type: "movie" },
    ],
  });
  assert.doesNotMatch(markup, /<a\b|href=/);
  assert.match(markup, /data-title="Shoresy"[^>]*data-type="episode"/, "the show name is searched, not the episode label");
});

test("episodes of one show with a single candidate are listed as one row", async () => {
  const previousToken = state.token;
  const previousFetch = globalThis.fetch;
  state.token = "initial-sync-test-key";
  clearInitialSyncMatches();
  globalThis.fetch = async (url, options) => ({ ok: true, json: async () => ({
    matches: JSON.parse(options.body).items.map((item) => ({ candidates: [{ rowId: `row-${item.episode}`, ids: { tvdb: "456845" }, firstWatchedAt: "2026-09-18T12:00:00.000Z", watchedEpisodes: 7 }] })),
  }) });
  const data = {
    status: "partial", held: 3, destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "ambiguous_identity", count: 3 }],
    items: [3, 1, 2].map((episode) => ({ title: `The Young Midwives of Essex - S01E0${episode}`, reason: "ambiguous_identity", destination: "Trakt", type: "episode", season: 1, episode })),
  };
  try {
    await loadInitialSyncMatches(initialSyncFixQueries(data));
    const markup = initialSyncPageMarkup(data);
    assert.match(markup, /The Young Midwives of Essex · S1E1, S1E2, S1E3/);
    assert.match(markup, /Plekt has these under TVDB 456845\./);
    assert.equal((markup.match(/data-initial-sync-fix="match"/g) || []).length, 1);
  } finally {
    state.token = previousToken;
    globalThis.fetch = previousFetch;
    clearInitialSyncMatches();
  }
});

test("a fixed row stays in the list showing its progress, then shows Saved in green with Rematch", () => {
  clearInitialSyncMatches();
  const data = {
    status: "partial", held: 2, destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "no_verified_id", count: 2 }],
    items: [
      { title: "Heat", reason: "no_verified_id", destination: "Trakt", type: "movie" },
      { title: "Ronin", reason: "no_verified_id", destination: "Trakt", type: "movie" },
    ],
  };
  const key = "tracker:trakt|movie|heat||";
  assert.match(initialSyncPageMarkup(data), new RegExp(`data-row-key="${key}"`));
  markInitialSyncFix(key, "tracker:trakt");
  let markup = initialSyncPageMarkup(data);
  assert.match(markup, /data-state="saved"[^>]*>Saved\. Waiting for the recheck\./);
  assert.equal((markup.match(/data-initial-sync-fix="match"/g) || []).length, 1, "the other row can still be fixed");
  startInitialSyncFixes("tracker:trakt");
  assert.match(initialSyncPageMarkup(data), /data-state="syncing"[^>]*>Saved\. Rechecking and sending/);
  finishInitialSyncFixes("tracker:trakt");
  markup = initialSyncPageMarkup(data);
  assert.match(markup, /data-state="done"[^>]*>Saved, still held</, "a finished fix keeps saying Saved");
  assert.match(markup, /data-initial-sync-fix="match"[^>]*>Rematch</, "and offers a rematch in case of a mistake");
  assert.equal((markup.match(/data-initial-sync-fix="match"/g) || []).length, 2);
  assert.deepEqual(pendingFixDestinations(), [], "a finished fix owes no more rechecks");
  markInitialSyncFix(key, "tracker:trakt");
  assert.match(initialSyncPageMarkup(data), /data-state="saved"/, "a rematch starts the cycle again");
  startInitialSyncFixes("tracker:trakt");
  finishInitialSyncFixes("tracker:trakt");
});

test("every held row reserves one single-line note before the lookup arrives", () => {
  clearInitialSyncMatches();
  const data = {
    status: "partial", held: 1, destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "no_verified_id", count: 1 }],
    items: [{ title: "Heat", reason: "no_verified_id", destination: "Trakt", type: "movie" }],
  };
  const markup = initialSyncPageMarkup(data);
  assert.match(markup, /initial-sync-sample-note" title="Checking Plekt history\.\.\.">Checking Plekt history\.\.\.</);
});

test("a fix saved for a show on one tracker marks and rechecks the same show on the others", () => {
  clearInitialSyncMatches();
  const simkl = { key: "tracker:simkl", provider: "simkl", label: "Simkl", status: "partial", held: 2 };
  const data = {
    status: "partial", held: 5, destinations: [traktDestination, simkl],
    holds: [
      { destination: "Trakt", provider: "trakt", reason: "tracker_ambiguous", count: 3 },
      { destination: "Simkl", provider: "simkl", reason: "tracker_ambiguous", count: 2 },
    ],
    items: [
      { title: "Kin", showTitle: "Kin", season: 1, episode: 5, reason: "tracker_ambiguous", destination: "Trakt", type: "episode" },
      { title: "Kin", showTitle: "Kin", season: 1, episode: 6, reason: "tracker_ambiguous", destination: "Simkl", type: "episode" },
      { title: "Scrubs", showTitle: "Scrubs", season: 1, episode: 1, reason: "tracker_ambiguous", destination: "Simkl", type: "episode" },
    ],
  };
  const targets = markInitialSyncFixEverywhere({ title: "Kin", type: "episode", season: 1, episode: 5 }, "match", "tracker:trakt", data);
  assert.deepEqual(targets.sort(), ["tracker:simkl", "tracker:trakt"]);
  const markup = initialSyncPageMarkup(data);
  assert.equal((markup.match(/initial-sync-fix-state/g) || []).length, 2, "Kin on both trackers shows as saved");
  assert.equal((markup.match(/data-initial-sync-fix="match"/g) || []).length, 1, "Scrubs is untouched");
  finishInitialSyncFixes("tracker:trakt");
  startInitialSyncFixes("tracker:simkl");
  finishInitialSyncFixes("tracker:simkl");
  finishInitialSyncFixes("tracker:trakt");
  clearInitialSyncMatches();
});

test("a date fix only reaches the same episode on the other trackers", () => {
  const simkl = { key: "tracker:simkl", provider: "simkl", label: "Simkl", status: "partial", held: 2 };
  const data = {
    status: "partial", destinations: [traktDestination, simkl],
    items: [
      { title: "Shoresy", showTitle: "Shoresy", season: 5, episode: 3, reason: "no_watched_date", destination: "Trakt", type: "episode" },
      { title: "Shoresy", showTitle: "Shoresy", season: 5, episode: 3, reason: "no_watched_date", destination: "Simkl", type: "episode" },
      { title: "Shoresy", showTitle: "Shoresy", season: 5, episode: 4, reason: "no_watched_date", destination: "Simkl", type: "episode" },
    ],
  };
  const targets = markInitialSyncFixEverywhere({ title: "Shoresy", type: "episode", season: 5, episode: 3 }, "date", "tracker:trakt", data);
  assert.deepEqual(targets.sort(), ["tracker:simkl", "tracker:trakt"]);
  finishInitialSyncFixes("tracker:simkl");
  finishInitialSyncFixes("tracker:trakt");
});

test("the Initial sync page starts collapsed", () => {
  const markup = initialSyncPageMarkup({
    status: "partial",
    destinations: [
      { key: "tracker:simkl", provider: "simkl", label: "Simkl", status: "partial", held: 5 },
      { key: "server:a", connectionId: "a", provider: "plex", label: "Plex", status: "completed" },
      { key: "server:b", connectionId: "b", provider: "plex", label: "Plex B", status: "completed" },
    ],
    holds: [{ destination: "Simkl", provider: "simkl", reason: "tracker_ambiguous", count: 5 }],
    items: [],
  });
  assert.doesNotMatch(markup, /<details[^>]*\sopen/);
});

test("a refresh keeps the match notes and the fixes still waiting for a recheck", async () => {
  for (const destination of ["tracker:trakt", "tracker:simkl"]) { startInitialSyncFixes(destination); finishInitialSyncFixes(destination); }
  const values = new Map();
  const previous = globalThis.sessionStorage;
  globalThis.sessionStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key) };
  try {
    const key = "tracker:trakt|episode|kin|1|5";
    markInitialSyncFix(key, "tracker:trakt");
    assert.ok(values.has("plekt:initial-sync-fixes"), "a saved fix is written to the tab");
    startInitialSyncFixes("tracker:trakt");
    // A new page load: a fresh copy of the module, reading what the tab kept.
    const reloaded = await import(`../public/modules/initial-sync.js?refresh=${Date.now()}`);
    assert.deepEqual(reloaded.pendingFixDestinations(), ["tracker:trakt"]);
    const data = {
      status: "partial", held: 1, destinations: [traktDestination],
      holds: [{ destination: "Trakt", provider: "trakt", reason: "tracker_ambiguous", count: 1 }],
      items: [{ title: "Kin", showTitle: "Kin", season: 1, episode: 5, reason: "tracker_ambiguous", destination: "Trakt", type: "episode" }],
    };
    assert.match(reloaded.initialSyncPageMarkup(data), /data-state="saved"[^>]*>Saved\. Waiting for the recheck\./, "a running recheck comes back as waiting");
    reloaded.startInitialSyncFixes("tracker:trakt");
    reloaded.finishInitialSyncFixes("tracker:trakt");
    assert.deepEqual(reloaded.pendingFixDestinations(), [], "a finished recheck owes nothing more");
    assert.match(values.get("plekt:initial-sync-fixes"), /"state":"done"/, "the saved row is remembered as done for the tab");
    const finished = await import(`../public/modules/initial-sync.js?refresh=${Date.now()}c`);
    assert.deepEqual(finished.pendingFixDestinations(), [], "a refresh does not recheck a finished fix again");
    assert.match(finished.initialSyncPageMarkup(data), /data-state="done"[^>]*>Saved, still held</, "and the row still says Saved");
    // Match lookups are kept too, and a saved fix clears them.
    values.set("plekt:initial-sync-matches", JSON.stringify({ at: Date.now(), data: [["episode|kin|1|5", [{ rowId: "a", ids: { tvdb: "1" } }, { rowId: "b", ids: { tvdb: "2" } }]]] }));
    const again = await import(`../public/modules/initial-sync.js?refresh=${Date.now()}b`);
    assert.match(again.initialSyncPageMarkup(data), /separate shows called Kin/);
    again.clearInitialSyncMatches();
    assert.equal(values.has("plekt:initial-sync-matches"), false);
  } finally {
    if (previous === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = previous;
    clearInitialSyncMatches();
    finishInitialSyncFixes("tracker:trakt");
  }
});

test("a title Plekt holds once offers Mark unwatched next to Fix match, listing exactly the held episodes", async () => {
  const previousToken = state.token;
  const previousFetch = globalThis.fetch;
  state.token = "initial-sync-test-key";
  clearInitialSyncMatches();
  const candidates = [{ rowId: "row-one", ids: { tvdb: "345246" }, firstWatchedAt: "2020-01-01T00:00:00.000Z", watchedEpisodes: 2 }];
  globalThis.fetch = async (url, options) => ({ ok: true, json: async () => ({ matches: JSON.parse(options.body).items.map(() => ({ candidates })) }) });
  const data = {
    status: "partial", held: 1,
    destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "tracker_ambiguous", count: 2 }],
    items: [1, 2].map((episode) => ({ title: "The Haunting", reason: "tracker_ambiguous", destination: "Trakt", type: "episode", season: 1, episode })),
  };
  try {
    await loadInitialSyncMatches(initialSyncFixQueries(data));
    const markup = initialSyncPageMarkup(data);
    assert.match(markup, />Fix match<\/button>/);
    const unwatch = markup.match(/<button[^>]*data-initial-sync-unwatch[^>]*>Mark unwatched<\/button>/)[0];
    assert.match(unwatch, /data-destination="tracker:trakt"/);
    assert.match(unwatch, /data-title="The Haunting"/);
    const items = JSON.parse(unwatch.match(/data-items="([^"]*)"/)[1].replace(/&quot;/g, '"'));
    assert.deepEqual(items.map((item) => [item.season, item.episode]), [[1, 1], [1, 2]]);
  } finally {
    state.token = previousToken;
    globalThis.fetch = previousFetch;
    clearInitialSyncMatches();
  }
});

test("a save running in the background shows on its row, can fail back to normal, and an unwatch ends as Marked unwatched", () => {
  clearInitialSyncMatches();
  const data = {
    status: "partial", held: 1, destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "no_verified_id", count: 1 }],
    items: [{ title: "Heat", reason: "no_verified_id", destination: "Trakt", type: "movie" }],
  };
  const key = "tracker:trakt|movie|heat||";
  beginInitialSyncSave(key, "tracker:trakt", "match");
  assert.match(initialSyncPageMarkup(data), /data-state="syncing"[^>]*>Saving match\.\.\./);
  assert.deepEqual(pendingFixDestinations(), [], "a save still in flight is not a pending recheck");
  failInitialSyncSave(key);
  assert.doesNotMatch(initialSyncPageMarkup(data), /initial-sync-fix-state/, "a failed save goes back to the normal buttons");
  beginInitialSyncSave(key, "tracker:trakt", "unwatch");
  assert.match(initialSyncPageMarkup(data), /Marking unwatched\.\.\./);
  markInitialSyncFix(key, "tracker:trakt", "unwatch");
  startInitialSyncFixes("tracker:trakt");
  finishInitialSyncFixes("tracker:trakt");
  const markup = initialSyncPageMarkup(data);
  assert.match(markup, /data-state="done"[^>]*>Marked unwatched</);
  assert.doesNotMatch(markup, /data-initial-sync-fix=|data-initial-sync-unwatch/, "nothing left to press on an unwatched row");
});

test("a pressed button says Opening on its row until the dialog is up, even across redraws", () => {
  clearInitialSyncMatches();
  const data = {
    status: "partial", held: 1, destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "no_verified_id", count: 1 }],
    items: [{ title: "Alien", reason: "no_verified_id", destination: "Trakt", type: "movie" }],
  };
  const key = "tracker:trakt|movie|alien||";
  markInitialSyncOpening(key, true);
  assert.match(initialSyncPageMarkup(data), /data-state="syncing"[^>]*>Opening\.\.\./);
  assert.match(initialSyncPageMarkup(data), /Opening\.\.\./, "a second redraw still shows it");
  markInitialSyncOpening(key, false);
  assert.doesNotMatch(initialSyncPageMarkup(data), /Opening\.\.\./);
  assert.match(initialSyncPageMarkup(data), /data-initial-sync-fix="match"/);
});

test("Come back later is offered once only trackers hold titles, and deferring stops the Sync - Hold", () => {
  clearInitialSyncMatches();
  const data = {
    status: "partial", held: 1, deferrable: true, deferred: false, destinations: [traktDestination],
    holds: [{ destination: "Trakt", provider: "trakt", reason: "no_verified_id", count: 1 }],
    items: [{ title: "Heat", reason: "no_verified_id", destination: "Trakt", type: "movie" }],
  };
  let markup = initialSyncPageMarkup(data);
  assert.match(markup, /data-initial-sync-defer="on"[^>]*>Come back later</);
  assert.match(markup, /Your media apps are done/);
  assert.equal(initialSyncHoldsSync(data), true, "still on hold until the person chooses");
  const deferred = { ...data, deferrable: false, deferred: true };
  markup = initialSyncPageMarkup(deferred);
  assert.match(markup, /data-initial-sync-defer="off"[^>]*>Hold sync again</);
  assert.match(markup, /Syncing has resumed/);
  assert.equal(initialSyncHoldsSync(deferred), false, "the sidebar no longer reads Sync - Hold");
  assert.doesNotMatch(initialSyncPageMarkup({ ...data, deferrable: false }), /data-initial-sync-defer/, "not offered while a media app is unfinished");
});
