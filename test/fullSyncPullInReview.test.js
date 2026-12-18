import test from "node:test";
import assert from "node:assert/strict";

// The render module pulls in browser-only helpers; give them inert globals.
globalThis.history ??= { state: null, pushState() {}, replaceState() {} };
globalThis.window ??= globalThis;
globalThis.document ??= { documentElement: { classList: { contains: () => false } }, addEventListener() {}, querySelector: () => null };
globalThis.location ??= { pathname: "/", search: "", hash: "", href: "http://localhost/" };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const render = await import("../public/modules/full-sync-wizard-render.js");

const review = {
  pending: 1,
  servers: [{
    connectionId: "emby", count: 1,
    shows: [{ showKey: "movie:tt1", type: "movie", count: 1, seasons: [{ season: null, reviews: [{ id: 7, title: "Moana", kind: "queue_review", reasons: ["ambiguous_same_title"] }] }] }],
  }],
};
const pullIn = {
  id: "run1", stage: "pull_in", stageStatus: "done", active: true,
  sentToReview: { sent: 1 }, actions: { review: { pending: 1 } },
  previews: [{ id: "p1", stage: "pull_in", summary: {} }],
};
const base = { serverLabel: () => "Emby", list: { counts: {}, items: [], servers: [], total: 0 }, filters: { status: "", connectionId: "", open: false }, selected: new Set(), titles: null, titleView: null, unresolved: null, unresolvedView: null };

test("Pull in keeps manual watch decisions separate on Review while Review shows approve and reject buttons", () => {
  const pullHtml = render.previewPanelHtml("pull_in", { ...base, run: pullIn, preview: pullIn.previews[0], review });
  assert.doesNotMatch(pullHtml, /full-sync-review-box/);
  assert.match(pullHtml, /1 in Manual Watch review/);
  assert.match(pullHtml, /Continue to Review/);

  const reviewRun = { ...pullIn, stage: "review", stageStatus: "awaiting_approval" };
  const html = render.reviewStagePanelHtml(reviewRun, { ...base, run: reviewRun, preview: pullIn.previews[0], review });
  assert.match(html, /full-sync-review-box/);
  assert.match(html, /Decide 1 item/);
  assert.match(html, /<b>Mark watched in Plekt<\/b>: copies the server's watched state into Plekt\. Only Plekt changes\./);
  assert.match(html, /Plekt and a server disagree on these items\./);
  assert.match(html, /Rows you leave stay pending in Manual Watch review\./);
  assert.doesNotMatch(html, /Recommended/);
  assert.match(html, />Mark all 1 watched in Plekt</);
  assert.match(html, />Mark all 1 unwatched on Emby</);
  assert.match(html, /data-decision="reject"/);
  assert.match(html, /Moana/);
});

test("the Recommended block shows when an episode-order problem is explained", () => {
  const withOrder = { ...review, episodeOrder: [{ tvdbId: "1", showTitle: "Futurama", plektLabel: "DVD order", switchTo: null, servers: [{ connectionId: "emby", provider: "emby", order: "dvd", label: "DVD order", same: true }] }] };
  const html = render.reviewPanelHtml(pullIn, withOrder, { serverLabel: () => "Emby", decisionsRunning: false, inline: true });
  assert.match(html, /<strong>Recommended<\/strong>/);
  assert.match(html, /Keep Plekt's order\. Do not switch\./);
  assert.match(html, /Futurama: numbering is the same everywhere/);
});

test("Pull in without pending reviews shows no inline decision list", () => {
  const html = render.previewPanelHtml("pull_in", { ...base, run: pullIn, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.doesNotMatch(html, /full-sync-review-box/);
});

test("inline decisions are disabled while a decision is running", () => {
  const html = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: true, inline: true });
  assert.match(html, /data-decision="approve"[^>]*disabled/);
});

test("the Pull in Continue names the items to decide on Review", () => {
  const nothing = { ...base, list: { counts: {}, items: [], servers: [], total: 0 } };
  const awaiting = { ...pullIn, stageStatus: "idle" };
  const html = render.previewPanelHtml("pull_in", { ...nothing, run: awaiting, preview: pullIn.previews[0], review });
  assert.match(html, /Continue to Review \(1 to decide\)/);
});

test("a decision list header shows icon, app, server name, address and a Pending count", () => {
  const identity = (id) => (id === "emby" ? { icon: "/icons/emby.svg?v=1", app: "Emby", server: "Test Server", address: "https://emby.example.test" } : null);
  const html = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: false, inline: true, serverIdentity: identity });
  assert.match(html, /<img class="full-sync-server-icon" src="\/icons\/emby\.svg\?v=1"/);
  assert.match(html, /<strong>Emby<\/strong><span class="muted-copy"> · Test Server · https:\/\/emby\.example\.test<\/span>/);
  assert.match(html, /<\/span> <span class="card-status-text is-warning">1 Pending<\/span>/);
});

test("a server with no known connection keeps the plain label", () => {
  const html = render.serverHeadHtml("trakt", () => null, () => "Trakt");
  assert.equal(html, "<strong>Trakt</strong>");
});

test("Pull in and Review are separate steps: six steps while tracker sync is off, the review stage highlights Review", () => {
  const html = render.stepIndicatorHtml("review", { active: true, stage: "review" });
  assert.equal((html.match(/class="full-sync-step"/g) || []).length, render.TRACKERS_ENABLED ? 7 : 6);
  assert.doesNotMatch(html, /Pull in and Review/);
  assert.match(html, />Pull in</);
  assert.match(html, />Review</);
  assert.match(html, /data-state="current" aria-current="step"><span class="full-sync-step-num">4<\/span><span class="full-sync-step-label">Review/);
});

test("the review stage shows its own Review heading and decisions with Continue to Push out", () => {
  const reviewRun = { ...pullIn, stage: "review", stageStatus: "done", actions: { review: { pending: 1 } } };
  const html = render.pullInReviewPanelHtml(reviewRun, { run: reviewRun, preview: pullIn.previews[0], list: { counts: {}, items: [], servers: [], total: 0 }, filters: { status: "", connectionId: "", open: false }, selected: new Set(), serverLabel: () => "Emby", review, decisionsRunning: false });
  assert.match(html, /<h3 class="full-sync-heading">Review<\/h3>/);
  assert.doesNotMatch(html, /Pull in and Review/);
  assert.match(html, /full-sync-review-box/);
  assert.match(html, /data-fs-action="stage" data-stage="push_out">Continue to Push out \(1 stay pending\)/);
  assert.match(html, /data-fs-action="resume-decisions">Resume decisions/);
});

test("with decisions pending, Pull in never says nothing is to do", () => {
  const awaiting = { ...pullIn, stageStatus: "idle" };
  const html = render.previewPanelHtml("pull_in", { ...base, run: awaiting, preview: pullIn.previews[0], review });
  assert.match(html, /1 to decide/);
  assert.match(html, /No server changes to write/);
  assert.doesNotMatch(html, /<b>Nothing to write\.<\/b>/);
  assert.doesNotMatch(html, /card-status-text is-ready">Nothing to write/);
});

test("selected review ids are read per server, as text (review ids are UUIDs), from the connection|id keys", () => {
  const picked = new Set(["emby|7", "emby|9", "plex|7", "plex|6f5b9ea1-0c07-4dd0-9770-b7114c8580d5"]);
  assert.deepEqual(render.selectedReviewIds(picked, "emby"), ["7", "9"]);
  assert.deepEqual(render.selectedReviewIds(picked, "plex"), ["7", "6f5b9ea1-0c07-4dd0-9770-b7114c8580d5"]);
  assert.deepEqual(render.selectedReviewIds(picked, "jellyfin"), []);
});

test("a review row's checkbox reflects the selection and is keyed by connection and id", () => {
  const html = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: false, inline: true, reviewSelected: new Set(["emby|7"]) });
  assert.match(html, /<input type="checkbox" class="full-sync-row-check" data-fs-review-select="emby\|7"[^>]*checked>/);
  const unpicked = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: false, inline: true });
  assert.doesNotMatch(unpicked, /data-fs-review-select="emby\|7"[^>]*checked/);
});

test("Approve and Reject selected appear per server with the picked count, and only then", () => {
  const html = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: false, inline: true, reviewSelected: new Set(["emby|7"]) });
  assert.match(html, /data-fs-action="decide-selected" data-decision="approve"[^>]*data-connection="emby"[^>]*>Mark 1 selected watched in Plekt</);
  assert.match(html, /data-fs-action="decide-selected" data-decision="reject"[^>]*data-connection="emby"[^>]*>Mark 1 selected unwatched on Emby</);
  const none = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: false, inline: true, reviewSelected: new Set(["plex|7"]) });
  assert.doesNotMatch(none, /selected watched/);
});

test("selection controls are disabled while a decision is running", () => {
  const html = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: true, inline: true, reviewSelected: new Set(["emby|7"]) });
  assert.match(html, /data-fs-review-select="emby\|7"[^>]*disabled/);
  assert.match(html, /data-decision="approve"[^>]*data-connection="emby"[^>]*disabled>Mark 1 selected watched/);
});

test("every decision button names its scope, the server and the effect", () => {
  const html = render.reviewPanelHtml(pullIn, review, { serverLabel: () => "Emby", decisionsRunning: false, inline: true });
  assert.match(html, />Mark all 1 watched in Plekt</, "server scope");
  assert.doesNotMatch(html, />Approve /);
  assert.doesNotMatch(html, />Reject /);
  assert.match(html, /title="Copies Emby&#39;s watched state into Plekt\. Emby is not changed\."/);
});

test("the decision copy says exactly which side changes", () => {
  const approve = render.reviewDecisionCopy("approve", { kind: "show", name: "Futurama", count: 7, server: "Jellyfin" });
  assert.equal(approve.label, "Mark 7 from Futurama watched in Plekt");
  assert.equal(approve.title, "Mark 7 items watched in Plekt?");
  assert.match(approve.body, /Plekt will copy Jellyfin's watched state for these items into Plekt\. Jellyfin is not changed\./);
  const reject = render.reviewDecisionCopy("reject", { kind: "season", name: "Season 2", count: 1, server: "Jellyfin" });
  assert.equal(reject.label, "Mark 1 from Season 2 unwatched on Jellyfin");
  assert.equal(reject.title, "Mark 1 item unwatched on Jellyfin?");
  assert.equal(reject.confirm, "Mark unwatched on Jellyfin");
  assert.match(reject.body, /Jellyfin will show this item as unwatched\. Plekt is not changed\./);
});

test("queued decisions are said out loud, with what happens to the rows", () => {
  const queued = { ...pullIn, actions: { review: { pending: 2, in_flight: 0 } } };
  const html = render.reviewPanelHtml(queued, review, { serverLabel: () => "Emby", decisionsRunning: true, inline: true });
  assert.match(html, /2 decisions are queued and being applied in the background\. Each row leaves this list when it has been applied\./);
});

test("a section header names the server with its icon, address and type; each title row has the server icon", () => {
  const items = [{ id: 1, kind: "match_server", title: "Obsession", connectionId: "plex", status: "pending", approved: false }];
  const identity = (id) => (id === "plex" ? { icon: "/icons/plex.svg", app: "Plex", server: "Test Server", address: "plexfin.lasikie.co.uk" } : null);
  const list = { counts: { pending: 1 }, total: 1, items, servers: [{ connectionId: "plex", counts: { pending: 1 } }] };
  const html = render.previewPanelHtml("pull_in", { ...base, serverLabel: () => "Test Server", serverIdentity: identity, list, run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.match(html, /<strong>Test Server<\/strong><span class="muted-copy"> · Plex · plexfin\.lasikie\.co\.uk<\/span>/);
  assert.match(html, /<div class="full-sync-approval-line"><img class="full-sync-server-icon" src="\/icons\/plex\.svg"/);
});

test("a wrong match is one row: 'Wrong match detected', Fix match opens a Plekt search, Send to Manual Review", () => {
  const items = [{ id: 7, kind: "match_server", title: "Obsession", connectionId: "plex", status: "pending", approved: false, fixable: true, searchTitle: "Obsession", year: 2019 }];
  const list = { counts: { pending: 1 }, total: 1, items, servers: [{ connectionId: "plex", counts: { pending: 1 } }] };
  const html = render.previewPanelHtml("pull_in", { ...base, serverLabel: () => "Plex", list, run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.match(html, /Wrong match detected/);
  assert.match(html, /data-fs-action="fix-match-open"/);
  assert.match(html, /data-item="\{&quot;id&quot;:7,&quot;title&quot;:&quot;Obsession&quot;,&quot;year&quot;:2019\}"/);
  assert.doesNotMatch(html, /pick-candidate|pick-identity/);
  assert.match(html, /data-fs-action="send-review" data-ids="7"/);
  assert.match(html, />Send to Manual Watch review</);
  assert.doesNotMatch(html, /Reject/);
  assert.doesNotMatch(html, /data-fs-select="7"/);
});

test("the Fix match popup is a Plekt search: a search box and result cards with posters, IDs and sources, no Plex candidates", () => {
  const empty = render.fixMatchDialogHtml({ id: 7, title: "Obsession" });
  assert.match(empty, /Fix Match · Obsession/);
  assert.match(empty, /class="edit-dialog edit-dialog--wide fix-match-dialog glass-panel"/);
  assert.match(empty, /data-fs-search-input value="Obsession"/);
  assert.match(empty, /data-fs-action="fix-match-search" data-action-id="7"/);
  assert.match(empty, /Plex is never changed here/);
  assert.doesNotMatch(empty, /Plex offered/);
  const results = [
    { title: "Obsession", year: "2025", tmdb_id: "1255", imdb_id: "", tvdb_id: "", poster_path: "/abc.jpg", source: "tmdb", source_labels: ["TMDB", "Local library"], overview: "A film." },
    { title: "Obsession", year: "1976", tmdb_id: "77", tvdb_id: "", imdb_id: "tt0075", poster_url: "/media/posters/x.jpg", source_labels: ["Local library"] },
    { title: "No Poster", year: "2001", tmdb_id: "9", source_labels: ["TMDB"] },
  ];
  const popup = render.fixMatchDialogHtml({ id: 7, title: "Obsession" }, { results });
  assert.match(popup, /<button class="fix-match-result shared-media-card shared-media-card--discover is-compact fix-match-result--discover" type="button" data-fs-action="pick-identity" data-action-id="7" data-tmdb="1255" data-tvdb="" data-imdb="" data-title="Obsession" data-year="2025"/);
  assert.match(popup, /<img class="shared-media-card-poster-image" src="\/api\/tmdb-poster\?path=%2Fabc\.jpg&amp;tmdbId=1255&amp;mediaType=movie" alt="" data-err="fav" \/>/);
  assert.match(popup, /src="\/media\/posters\/x\.jpg"/);
  assert.match(popup, /src="\/favicon\.svg"/, "a result with no artwork still shows a poster slot");
  assert.match(popup, /Obsession <small>\(1976\)<\/small>/);
  assert.match(popup, /TMDB · Local library · TMDB 1255/);
  assert.match(popup, /data-imdb="tt0075"/);
  const noDup = render.fixMatchResultsHtml(7, [{ title: "Eden", year: "2024", tmdb_id: "1042834", imdb_id: "tt23149780", source_labels: ["TMDB"] }]);
  assert.match(noDup, /TMDB 1042834, IMDb tt23149780/);
  assert.doesNotMatch(noDup, /TMDB · TMDB/);
  assert.equal((popup.match(/data-fs-action="pick-identity"/g) || []).length, 3);
  assert.doesNotMatch(popup, /data-guid|pick-candidate/);
});

test("one problem across several servers is one box, one row per title, no group approve buttons", () => {
  const items = [
    { id: 1, kind: "match_server", title: "Obsession", connectionId: "plex", status: "pending", approved: false },
    { id: 2, kind: "match_server", title: "Sketch", connectionId: "emby", status: "pending", approved: false },
  ];
  const names = { plex: "Plex", emby: "Emby" };
  const list = { counts: { pending: 2 }, total: 2, items, servers: [{ connectionId: "plex", counts: { pending: 1 } }, { connectionId: "emby", counts: { pending: 1 } }] };
  const html = render.previewPanelHtml("pull_in", { ...base, serverLabel: (id) => names[id], list, run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.equal((html.match(/>Fix match</g) || []).length, 0);
  assert.doesNotMatch(html, /Approve Plex and Emby match fixes/);
  assert.doesNotMatch(html, /Approve selected/);
  assert.doesNotMatch(html, /Approve: fix/);
  assert.match(html, /<strong>Plex<\/strong>/);
  assert.match(html, /<strong>Emby<\/strong>/);
  assert.doesNotMatch(html, /Servers: /);
  assert.doesNotMatch(html, /data-fs-action="approve-all"/);
  assert.doesNotMatch(html, /approve-server/);
  assert.equal((html.match(/full-sync-approval-box/g) || []).length, 1);
});

test("approve buttons name the items and the plain action; a Fix match or a merge has no approve step", () => {
  const items = [
    { id: 1, kind: "match_server", title: "Obsession", connectionId: "plex", status: "pending", approved: false, lockIn: true },
    { id: 2, kind: "match_server", title: "Gabriel's Rapture", connectionId: "plex", status: "pending", approved: false, lockIn: true },
    { id: 3, kind: "match_server", title: "Sketch", connectionId: "plex", status: "pending", approved: false, lockIn: true },
    { id: 4, kind: "merge_identity", title: "The Walking Dead: Dead City", season: 1, episode: 2, connectionId: "plekt", status: "pending", approved: false, lockIn: true },
  ];
  const names = { plex: "Plex", plekt: "Plekt" };
  const list = { counts: { decision: 4 }, total: 4, items, servers: [{ connectionId: "plex", counts: { decision: 3 } }, { connectionId: "plekt", counts: { decision: 1 } }] };
  const awaiting = { ...pullIn, stageStatus: "idle" };
  const html = render.previewPanelHtml("pull_in", { ...base, serverLabel: (id) => names[id], list, run: awaiting, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.equal((html.match(/>Fix match</g) || []).length, 0);
  assert.doesNotMatch(html, /data-fs-action="approve-all"/);
  assert.doesNotMatch(html, /data-fs-action="approve-group"/);
  assert.doesNotMatch(html, /data-fs-action="approve-selected"/);
  assert.doesNotMatch(html, /Apply approved/);
  assert.doesNotMatch(html, /approve-server/);
  assert.match(html, /data-fs-action="confirm-merge" data-ids="4"/);
  assert.match(html, />Confirm merge</);
  assert.equal(render.itemActionText({ kind: "merge_identity", title: "X" }, "Plekt"), "Merge Plekt IDs for X");
  assert.equal(render.itemActionText({ kind: "queue_review", title: "X" }, "Plex"), "Send to Manual Watch review (no match)");
  assert.equal(render.itemActionText({ kind: "retry_reject", title: "X" }, "Plex"), "Mark unwatched on Plex");
  assert.equal(render.itemActionText({ kind: "import", title: "X" }, "Plex"), "Mark watched in Plekt");
  // Other kinds still need approval: the batch controls stay for them.
  const withImport = [...items, { id: 5, kind: "import", title: "Tenet", connectionId: "plex", status: "pending", approved: false }];
  const other = render.previewPanelHtml("pull_in", { ...base, serverLabel: (id) => names[id], list: { ...list, counts: { decision: 4, pending: 1 }, items: withImport }, run: awaiting, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.match(other, /data-fs-action="approve-group" data-ids="5"/);
  assert.doesNotMatch(other, /data-ids="1,2,3"/);
});

test("Pull in and Review has one section per issue type, no per-server rows and no Items accordion", () => {
  const items = [
    { id: 1, kind: "match_server", title: "Obsession", connectionId: "plex", status: "pending", approved: false, lockIn: true, explain: ["Plex matched this file to IMDb tt39365308.", "Candidate check: 20 Plex candidates, 0 agree"] },
    { id: 4, kind: "merge_identity", title: "The Walking Dead: Dead City", season: 1, episode: 2, connectionId: "plekt", status: "pending", approved: false, lockIn: true },
  ];
  const names = { plex: "Plex", plekt: "Plekt" };
  const list = { counts: { decision: 2 }, total: 2, items, servers: [{ connectionId: "plex", counts: { pending: 1 } }, { connectionId: "plekt", counts: { pending: 1 } }] };
  const html = render.previewPanelHtml("pull_in", { ...base, serverLabel: (id) => names[id], list, run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.equal((html.match(/class="full-sync-tile full-sync-approval-box"/g) || []).length, 2);
  assert.match(html, /Wrong film on the server/);
  assert.match(html, /One title stored twice in Plekt/);
  assert.match(html, /Plekt holds this item under two IDs/);
  assert.match(html, /Plex matched this file to IMDb tt39365308\./);
  assert.doesNotMatch(html, /Candidate check: 20 Plex candidates, 0 agree/);
  assert.doesNotMatch(html, /full-sync-server-row/);
  assert.doesNotMatch(html, /data-fs-items/);
  assert.doesNotMatch(html, /data-fs-action="approve-group" data-ids="1"/);
  assert.match(html, />Confirm merge</);
  assert.doesNotMatch(html, /data-fs-select=/);
  assert.equal(render.itemApproveLabel({ kind: "match_server", title: "Sketch", connectionId: "plex" }, () => "Plex"), "Approve: lock in the chosen Plekt identity for Sketch");
  assert.doesNotMatch(html, /Approve all/);
  const one = render.previewPanelHtml("pull_in", { ...base, serverLabel: (id) => names[id], list: { ...list, items: [items[0]] }, run: { ...pullIn, stageStatus: "idle" }, preview: pullIn.previews[0], review: { pending: 0, servers: [] } });
  assert.doesNotMatch(one, /Approve all/);
});

// One title's match fix and its "Is this watched?" review share a link key, so the render shows one card.
const watchedReview = {
  pending: 1,
  servers: [{
    connectionId: "emby", count: 1,
    shows: [{ showKey: "movies", type: "movie", count: 1, seasons: [{ season: null, reviews: [{ id: 9, title: "Sketch", kind: "server_watched", reasons: [], evidence: { question: "Is this watched?", plekt: "none", link: "sketch|tt1", servers: [], problems: [] } }] }] }],
  }],
};

test("watchQuestionsByLink keys each question by its title link", () => {
  const map = render.watchQuestionsByLink(watchedReview, { serverLabel: () => "Emby" });
  assert.equal(map.get("sketch|tt1").id, "9");
  assert.match(map.get("sketch|tt1").html, /Is this watched\?/);
});

test("a match fix on Pull in stays separate from the watch question on Review", () => {
  const awaitingRun = { ...pullIn, stageStatus: "ready", active: true, stage: "pull_in", actions: { review: { pending: 1 } } };
  const matchItem = { id: 5, kind: "match_server", link: "sketch|tt1", title: "Sketch", connectionId: "plex", provider: "plex", status: "pending", approved: false, explain: [], candidates: [] };
  const pullHtml = render.previewPanelHtml("pull_in", {
    ...base, run: awaitingRun, preview: { id: "p1", stage: "pull_in", summary: {}, approvedAt: null }, review: watchedReview,
    list: { counts: { pending: 1 }, items: [matchItem], servers: [], total: 1, previewApproved: false },
    serverLabel: () => "Emby",
  });
  assert.match(pullHtml, /Sketch/);
  assert.doesNotMatch(pullHtml, /Is this watched\?/);

  const reviewRun = { ...awaitingRun, stage: "review", stageStatus: "awaiting_approval" };
  const reviewHtml = render.reviewStagePanelHtml(reviewRun, { ...base, run: reviewRun, review: watchedReview, decisionsRunning: false, serverLabel: () => "Emby" });
  assert.match(reviewHtml, /Is this watched\?/);
  assert.match(reviewHtml, /Decide 1 item/);
});

test("expanded Decide disclosures stay open on checkbox select, selection buttons sit in select bar, and Wrong ID sits in its own disclosure", () => {
  const reviewWithMovies = {
    pending: 1,
    servers: [{
      connectionId: "emby", count: 1,
      shows: [{ showKey: "movies", title: "Movies", type: "movie", count: 1, seasons: [{ season: null, reviews: [{ id: "r1", title: "Sketch", kind: "plekt_unwatch", reasons: ["plekt_unwatch"] }] }] }],
    }],
  };
  const openShows = new Set(["emby|movies"]);
  const reviewSelected = new Set(["emby|r1"]);
  const html = render.reviewPanelHtml(
    { id: "run1", stage: "review", stageStatus: "awaiting_approval", active: true, actions: {} },
    reviewWithMovies,
    { serverLabel: () => "Emby", decisionsRunning: false, openShows, reviewSelected },
  );
  assert.match(html, /data-fs-show="emby\|movies" open>/);
  assert.match(html, /<div class="full-sync-select-bar"><span class="muted-copy">1 selected<\/span>/);
  const head = html.split('<div class="full-sync-season-head">')[1].split("</div>")[0];
  assert.doesNotMatch(head, /decide-selected/);

  const reviewPlan = {
    unresolvedCount: 1, unresolvedTitleCount: 1, unresolvedByReason: { no_verified_id: 1 }, unresolvedTitlesStored: 1,
    wrongIdTitles: [{ title: "Sketch", servers: ["emby"] }],
  };
  const checked = render.pullInReviewPanelHtml(
    { id: "run1", stage: "review", stageStatus: "awaiting_approval", active: true, actions: {}, lockedIn: [{ id: 8, kind: "match_server", title: "Eden", lockedIn: true, matchedTo: "Eden (2024)" }], summary: { reviewPlan }, previews: [] },
    { preview: null, list: { counts: {}, items: [], servers: [], total: 0 }, filters: { status: "", connectionId: "", open: false }, selected: new Set(), serverLabel: (id) => ({ emby: "Emby" }[id] || id), review: reviewWithMovies, decisionsRunning: false, titleView: { stage: "review" }, titles: { request: { stage: "review" }, total: 1, offset: 0, items: [{ title: "Need ID", servers: ["emby"], reason: "No usable ID" }] } },
  );
  assert.match(checked, /Eden<\/b>: matched as Eden \(2024\) in Plekt/);
  assert.match(checked, /data-fs-wrong-ids="review"[\s\S]*Wrong ID on a server/);
  assert.match(checked, /Wrong ID on Emby\. Fix the match there\./);
});

test("Step 3 UX copy, scan pluralization, approved box, decided titles, and push_out banner dedupe", () => {
  const scanHtml = render.scanPanelHtml({
    active: true, stage: "scan", stageStatus: "running",
    scan: { units: [{ connectionId: "s1", libraryId: "l1", provider: "silo", status: "running", itemCount: 1, attempts: 1 }] },
    snapshot: { counts: { s1: { items: 1 } } },
  }, { serverLabel: () => "Silo", libraryLabel: () => "Movies" });
  assert.match(scanHtml, /1 item</);
  assert.doesNotMatch(scanHtml, /1 items/);
  assert.match(scanHtml, /1 of 1 library|0 of 1 library/);
  assert.match(scanHtml, /Reading item details from Silo/);

  const scanDone = render.scanPanelHtml({ active: true, stage: "scan", stageStatus: "done", scan: { units: [] } }, { serverLabel: String, libraryLabel: String });
  assert.match(scanDone, />Continue to Pull in</);

  const approvedImport = render.previewPanelHtml("pull_in", {
    ...base,
    run: { id: "r1", active: true, stage: "pull_in", stageStatus: "awaiting_approval", previews: [], actions: {} },
    preview: { id: "p1", stage: "pull_in", status: "current", approvedAt: 123, summary: { imports: 1 } },
    list: { previewApproved: true, counts: { pending: 1 }, total: 1, items: [{ id: 10, kind: "import", title: "Gold Rush: Alaska", season: 15, episode: 9, connectionId: "e1", status: "pending", approved: true }], servers: [] },
    serverLabel: () => "Emby",
  });
  assert.match(approvedImport, /Approved — ready to apply/);
  assert.match(approvedImport, /Approved \(pending apply\)/);
  assert.match(approvedImport, /Gold Rush: Alaska S15E09/);

  const decidedHtml = render.decidedSummaryHtml([], { decidedItems: [{ id: "r1", title: "Sketch", connectionId: "e1", decision: "reject" }] }, () => "Emby");
  assert.match(decidedHtml, /<b>Sketch<\/b>: marked unwatched on Emby in this run\./);

  const conflictLines = render.watchQuestionLines({
    plekt: "none",
    servers: [{ connectionId: "e1", state: "watched" }],
    problems: [{ kind: "wrong_id", connectionId: "e1", namespace: "tvdb", value: "1599", ownerTitle: "LOTR" }],
  }, () => "Emby");
  assert.match(conflictLines.join("\n"), /Fix the match directly on Emby\./);

  const partialShow = render.previewPanelHtml("pull_in", {
    ...base,
    run: { id: "r1", active: true, stage: "pull_in", stageStatus: "awaiting_approval", previews: [], actions: {} },
    preview: { id: "p1", stage: "pull_in", status: "current", summary: { imports: 2 } },
    selected: new Set([1]),
    list: { previewApproved: false, counts: { pending: 2 }, total: 2, items: [
      { id: 1, kind: "import", title: "Show - S01E01", connectionId: "e1", status: "pending", approved: false },
      { id: 2, kind: "import", title: "Show - S01E02", connectionId: "e1", status: "pending", approved: false },
    ], servers: [] },
    serverLabel: () => "Emby",
  });
  assert.match(partialShow, />Approve selected \(1\)</);

  const bannerNoCancel = render.resumeBannerHtml({ active: true, stage: "push_out", stageStatus: "running", createdAt: 1 }, { showCancel: false });
  assert.doesNotMatch(bannerNoCancel, /cancel-run/);
});



test("Pull in offers direct Continue to Review once all items are decided and omits Finish stage", () => {
  const decidedPullRun = {
    ...pullIn,
    stageStatus: "awaiting_approval",
    lockedIn: [{ id: 20, kind: "match_server", title: "Obsession", lockedIn: true, matchedTo: "Obsession (2026)" }],
  };
  const list = {
    counts: { succeeded: 1 }, total: 1, servers: [],
    items: [{ id: 20, kind: "match_server", title: "Obsession", connectionId: "plex", provider: "plex", status: "succeeded", lockIn: true, matchedTo: "Obsession (2026)" }],
  };
  const html = render.pullInReviewPanelHtml(decidedPullRun, { ...base, run: decidedPullRun, preview: { id: "p1", stage: "pull_in", summary: {} }, list, review: { pending: 2, servers: [] } });
  assert.match(html, /data-fs-action="finish-continue" data-next="review"[^>]*>Continue to Review \(2 to decide\)</);
  assert.doesNotMatch(html, /data-fs-action="finish"/);
  assert.doesNotMatch(html, /Decided in this run/);
});
