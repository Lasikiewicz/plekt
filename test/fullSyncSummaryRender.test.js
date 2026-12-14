import test from "node:test";
import assert from "node:assert/strict";

// The render module pulls in browser-only helpers; give them inert globals.
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { classList: { contains: () => false } }, addEventListener() {}, querySelector: () => null };
globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const render = await import("../public/modules/full-sync-wizard-render.js");

test("summary renders old-run fallbacks, no per-row status in a section, a note and grouped episodes", () => {
  const items = Array.from({ length: 3 }, (_, i) => ({ id: i, title: `Futurama - S01E0${i + 1}`, kind: "push_watched", connectionId: "silo", status: "not_applied", error: "not_applied" }));
  const run = {
    id: "old", stage: "completed", finishedAt: 1, active: false,
    summary: { actions: {}, notApplied: { push_out: 3 }, notAppliedReview: { pull_in: 21 } },
    previews: [{ stage: "pull_in", summary: { unresolvedCount: 1 } }, { stage: "push_out", summary: { unresolvedCount: 242 } }],
  };
  const html = render.summaryPanelHtml(run, { lists: { "not_applied:push_out": { total: 3, items, offset: 0 } }, serverLabel: () => "Silo", pendingReviews: 0 });
  assert.match(html, /1 item couldn&#39;t match/);
  assert.match(html, /242 items couldn&#39;t match/);
  assert.match(html, /21 review items/);
  assert.doesNotMatch(html, /21 not approved/);
  assert.match(html, /Futurama, 3 episodes \(Silo\)/);
  assert.match(html, /you didn&#39;t approve them in this run/);
  assert.equal((html.match(/>Not approved</g) || []).length, 1, "the status is named once, not on every row");
  assert.doesNotMatch(html, /first 0 titles/);
});

test("expanding an older run's couldn't match says details were not kept", () => {
  const html = render.unresolvedBreakdownHtml("pull_in", { unresolvedCount: 1 }, { serverLabel: String, titleView: { stage: "pull_in" } });
  assert.match(html, /Details weren.t kept for this older run./);
  assert.doesNotMatch(html, /first 0|No titles/);
});

test("scope groups libraries into one box per media type with server icons and keeps the scan's switch attributes", () => {
  const servers = [
    { connectionId: "plex-1", label: "Home", provider: "plex", checked: true, libraries: [{ id: "1", name: "Movies", type: "movie", checked: true }, { id: "2", name: "TV Shows", type: "show", checked: true }] },
    { connectionId: "silo-1", label: "Silo", provider: "silo", checked: false, libraries: [{ id: "4", name: "Shared 4K Movies", type: "movie", checked: false, disabled: true }, { id: "5", name: "Shared TV", type: "tvshows", checked: false, disabled: true }] },
    { connectionId: "legacy:emby", label: "Emby", provider: "emby", disabled: true, disabledReason: "Re-save this server.", libraries: [{ id: "9", name: "Old", type: "movie" }] },
  ];
  const html = render.scopeFormHtml({ servers, trackers: { trakt: true, simkl: false } });
  const box = (kind) => html.split(`data-fs-box="${kind}"`)[1].split("</fieldset>")[0];
  assert.match(box("movies"), /data-fs-library="plex-1" value="1"[^>]* checked/);
  assert.match(box("movies"), /icons\/silo\.svg[\s\S]*Silo<\/span><span class="full-sync-scope-library">Shared 4K Movies[\s\S]*value="4"[^>]* disabled/);
  assert.match(box("shows"), /value="2"/);
  assert.match(box("shows"), /value="5"/);
  assert.doesNotMatch(box("movies"), /value="2"|value="9"/, "TV and disabled servers' libraries stay out of Movies");
  assert.match(box("servers"), /data-fs-server="plex-1"[^>]* checked/);
  assert.match(box("servers"), /data-fs-server="legacy:emby"[^>]* disabled/);
  // Tracker sync is switched off: the Trackers box is not rendered at all.
  assert.doesNotMatch(html, /data-fs-box="trackers"/);
  assert.doesNotMatch(html, /data-fs-tracker=/);
  assert.match(html, /Only enabled servers and libraries are scanned and written to\./);
  assert.doesNotMatch(html, /or tracker until/);
  assert.match(html, /data-fs-action="backup"[\s\S]*data-fs-action="start"/);
  assert.doesNotMatch(html, /data-fs-box="other"/, "no Other box without other library types");
  assert.equal(render.mediaTypeOf("tvshows"), "shows");
  assert.equal(render.mediaTypeOf("homevideos"), "other");
});

test("the conflicting own ids cause has a plain label, not a code name", () => {
  assert.equal(render.reasonLabel("conflicting_own_ids"), "IMDb and TMDB ids point to different films");
});

test("each count has a Show items row: plays to add per tracker, ID mismatches split by cause (not on server is ignored)", () => {
  const ctx = { serverLabel: (id) => ({ p1: "Plex Home", tc1: "Trakt" }[id] || id) };
  const pushOut = { unresolvedCount: 12, unresolvedByReason: { missing_item: 12 }, notOnServerStored: 12, servers: [{ connectionId: "p1", unresolved: { missing_item: 12 } }] };
  const html = render.unresolvedBreakdownHtml("push_out", pushOut, ctx);
  assert.doesNotMatch(html, /not on server|data-status="not_on_server"/i, "not on server is ignored, so no row");
  assert.equal(html, "", "a push out with only not-on-server items shows nothing here");

  const trackers = { unresolvedCount: 3, unresolvedByReason: { tracker_ambiguous: 3 }, idMismatch: { simkl: 3 }, idMismatchByCause: { simkl: { contradicts: 2, tracker_review: 1 } }, trackers: [{ provider: "trakt", label: "Trakt", connectionId: "tc1", missing: 250 }] };
  const tracked = render.unresolvedBreakdownHtml("trackers", trackers, ctx);
  assert.match(tracked, /Trakt plays to add <b class="full-sync-count">250<\/b>/);
  assert.match(tracked, /data-status="tracker_writes" data-reason="" data-cause=""/);
  assert.match(tracked, /Simkl ID mismatch: Contradicts <b class="full-sync-count">2<\/b>/);
  assert.match(tracked, /Simkl ID mismatch: Simkl review list <b class="full-sync-count">1<\/b>/);
  assert.match(tracked, /data-cause="tracker_review"/);
  assert.equal((tracked.match(/Show items/g) || []).length, 3);

  // An older preview without the cause split keeps its single row.
  const legacy = render.unresolvedBreakdownHtml("trackers", { ...trackers, idMismatchByCause: undefined, trackers: [] }, ctx);
  assert.equal((legacy.match(/Show items/g) || []).length, 1);
});

test("an open list shows the two id values and the cause in words, the ids of a play and a server's title with season and episode", () => {
  const view = { stage: "trackers", group: "simkl", status: "unresolved", reason: "tracker_ambiguous", cause: "contradicts" };
  const list = { total: 2, offset: 0, items: [
    { title: "Heat", status: "unresolved", reason: "tracker_ambiguous", provider: "simkl", cause: "contradicts", conflicts: [{ namespace: "imdb", plekt: "tt1", tracker: "tt2" }, { namespace: "tmdb", plekt: "5", tracker: "6" }] },
    { title: "Alien", status: "unresolved", reason: "tracker_ambiguous", provider: "simkl", cause: "tracker_review", conflicts: [{ namespace: "tmdb", plekt: "9", tracker: null }] },
  ] };
  const html = render.unresolvedBreakdownHtml("trackers", { idMismatch: { simkl: 2 }, idMismatchByCause: { simkl: { contradicts: 2 } } }, { serverLabel: String, view, list });
  assert.match(html, /IMDb: Plekt tt1, Simkl tt2; TMDB: Plekt 5, Simkl 6/);
  assert.match(html, /Contradicts/);
  assert.match(html, /Hide items/);
  const review = render.itemRowsHtml({ total: 1, items: [list.items[1]] }, { serverLabel: String });
  assert.match(review, /Simkl review list/);
  assert.match(review, /TMDB: Plekt 9, on Simkl review list/);
  const server = render.itemRowsHtml({ total: 1, items: [{ title: "Show", season: 2, episode: 3, connectionId: "p1", status: "not_on_server", reason: "missing_item" }] }, { serverLabel: () => "Plex Home", showStatus: false });
  assert.match(server, /Show S02E03/);
  assert.match(server, /Plex Home/);
  assert.doesNotMatch(server, /Not on server/, "the row does not repeat the list's own name");
  const play = render.itemRowsHtml({ total: 1, items: [{ title: "Movie 2", kind: "push_tracker_watched", connectionId: "tc1", status: "pending", ids: "TMDB 2, IMDb tt2" }] }, { serverLabel: () => "Trakt" });
  assert.match(play, /IDs: TMDB 2, IMDb tt2/);
});

test("not on server is ignored: no section, while couldn't match still shows (in Review, not Push out)", () => {
  const ctx = { serverLabel: (id) => ({ p1: "Plex Home" }[id] || id) };
  const summary = { unresolvedCount: 8550, unresolvedByReason: { missing_item: 8547, no_candidate: 3 }, unresolvedTitleCount: 3, notOnServerStored: 1000, servers: [{ connectionId: "p1", unresolved: { missing_item: 8547 } }] };
  const html = render.unresolvedBreakdownHtml("review", summary, ctx);
  assert.match(html, /Couldn&#39;t match/);
  assert.doesNotMatch(html, /data-fs-section="not-on-server"|Not on server|not on server/i);
  assert.equal(render.unresolvedBreakdownHtml("push_out", summary, ctx), "", "Push out shows no Couldn't match list");
});

test("Summary allows inspecting Push out Couldn't match and Wrong ID on a server titles", () => {
  const serverLabel = (id) => ({ e1: "Emby" }[id] || id);
  const run = {
    id: "r2", stage: "completed", finishedAt: 1, active: false,
    summary: { actions: { pull_in: { succeeded: 0 }, push_out: { succeeded: 1 } }, notApplied: {}, notAppliedReview: {} },
    previews: [
      { stage: "pull_in", summary: { unresolvedCount: 0 } },
      { stage: "push_out", summary: { unresolvedCount: 1, unresolvedTitleCount: 1, unresolvedTitlesStored: 1, wrongIdTitles: [{ title: "Sketch", servers: ["e1"] }] } },
    ],
  };
  const html = render.summaryPanelHtml(run, {
    lists: { titles: { request: { stage: "push_out" }, total: 1, offset: 0, items: [{ title: "Missing Film", servers: ["e1"], reason: "No usable ID" }] } },
    pendingReviews: 0,
    serverLabel,
    titleView: { stage: "push_out" },
  });
  assert.match(html, /1 title couldn&#39;t match/);
  assert.match(html, /data-fs-titles="push_out" open/);
  assert.match(html, /Missing Film/);
  assert.match(html, /data-fs-wrong-ids="push_out"[\s\S]*Wrong ID on a server/);
  assert.match(html, /applied in Plekt/);

  const withMissing = render.summaryPanelHtml({
    ...run,
    summary: { actions: { pull_in: { succeeded: 1 }, push_out: { succeeded: 1 }, review: { succeeded: 2 } }, notApplied: {}, notAppliedReview: {} },
    previews: [{ stage: "pull_in", summary: { unresolvedCount: 12, unresolvedByReason: { missing_item: 12 } } }],
  }, { lists: {}, pendingReviews: 0, serverLabel });
  assert.match(withMissing, /1 applied in Plekt/);
  assert.match(withMissing, /2 review decided/);
  assert.match(withMissing, /Not on server counts items Plekt tracks/);
});
