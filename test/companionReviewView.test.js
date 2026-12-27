import test from "node:test";
import assert from "node:assert/strict";

const { groupHtml, groupReviewItems, itemLabel, outcomeText, reviewFilters, selectionSummary, serviceTabs, tabIntro } = await import("../public/modules/companion-review-view.js");
const { cardIssues, filterOf, issueAnswers, issueOf } = await import("../public/modules/companion-review-issues.js");
const { numberRuns } = await import("../public/modules/companion-review-episodes.js");
const { filterEpisodes, scoreSegmentMatch, splitEpisodeSegments, suggestEpisodesForItem } = await import("../public/modules/companion-review-suggestions.js");

const boys = { mediaType: "episode", tmdbId: "1", title: "The Boys", episodes: [{ season: 1, episode: 1, title: "The Name of the Game" }] };
const episode = (id, extra = {}) => ({ id, service: "primevideo", kind: "episode", title: "The Boys", episodeTitle: "x", season: 1, episode: id, watchedAt: Date.UTC(2024, 2, 12, 12), reasons: ["progress"], match: boys, ...extra });
const film = (id, extra = {}) => ({ id, service: "netflix", kind: "movie", title: "Reacher", episodeTitle: "", season: null, episode: null, watchedAt: Date.UTC(2024, 4, 3, 12), reasons: ["match"], match: null, ...extra });
const items = [episode(1), episode(2, { reasons: ["match", "progress"], match: null }), film(3), film(4, { reasons: ["date"], dateProblem: "earlier_than_release", match: { mediaType: "movie", title: "Reacher <b>", year: "2012" } })];
const view = (selected = [], open = []) => ({ selected: new Set(selected), open: new Set(open), watched: {}, image: (path, size) => (path ? `https://img/${size}${path}` : "") });

test("filters count the rows they show and hide empty ones, so a show is one", () => {
  assert.deepEqual(reviewFilters(items).map(([key, , count]) => [key, count]), [["tv", 1], ["date", 1], ["none", 2]]);
});

test("episodes sit under their show and a filter keeps only its own items", () => {
  assert.deepEqual(groupReviewItems(items).map((group) => group.items.map((item) => item.id)), [[3], [4], [1, 2]], "sorted by title");
  assert.deepEqual(groupReviewItems(items, "none").map((group) => group.items.map((item) => item.id)), [[3], [2]]);
});

test("a row names what the item was matched to, with every episode it covers", () => {
  assert.equal(itemLabel(items[0]), "S01E01 The Name of the Game");
  assert.equal(itemLabel(episode(5, { match: { ...boys, episodes: [...boys.episodes, { season: 1, episode: 2, title: "Cherry" }] } })), "S01E01 The Name of the Game + S01E02 Cherry");
  assert.equal(itemLabel(items[1]), "S01E02 x");
  assert.equal(itemLabel(items[2]), "Reacher");
});

test("a card asks its questions one by one, escapes titles, and renders compact row metadata", () => {
  const [unmatched, dated, show] = groupReviewItems(items);
  const html = groupHtml(show, view([1]));
  assert.match(html, /data-review-partial="true"/);
  assert.match(html, /Did you finish this\?/);
  assert.match(html, /What is this\?/);
  assert.doesNotMatch(html, /Prime Video sent/);
  assert.match(html, /Not sent: [^<]*how far you got/);
  assert.match(html, /companion-row-match">In Plekt: S01E01 The Name of the Game<\/span>/);
  assert.match(html, /href="\/tvshow\/tmdb\/1/);
  assert.match(groupHtml(unmatched, view()), /Plekt found no film or show under this name/);
  const card = groupHtml(dated, view());
  assert.match(card, /data-review-action="choose-date"/);
  assert.match(card, /earlier than the release date listed in TMDB/);
  assert.match(card, /Reacher &lt;b&gt; \(2012\)/);
});

test("many entries of one question are shown on demand", () => {
  const many = Array.from({ length: 6 }, (_, index) => episode(index + 1));
  const [group] = groupReviewItems(many);
  const [issue] = cardIssues(many);
  assert.equal(groupHtml(group, view()).match(/data-review-row/g).length, 3);
  assert.match(groupHtml(group, view()), /Show all 6/);
  assert.equal(groupHtml(group, view([], [`${group.key}#${issue.key}`])).match(/data-review-row/g).length, 6);
});

test("the bulk bar counts selected entries and explains what each action does", () => {
  const future = film(6, { match: items[3].match, reasons: ["date"], dateProblem: "future" });
  const missing = film(7, { match: items[3].match, reasons: ["date"], dateProblem: "missing", watchedAt: null });
  const summary = selectionSummary([...items, future, missing], new Set([1, 2, 3, 6, 7]));
  assert.deepEqual(summary.approvable.map((item) => item.id), [1]);
  assert.equal(summary.text, "5 entries selected");
  assert.match(summary.note, /Add as watched saves eligible entries to your history using the dates from Prime Video\. 2 entries need a match first\. 2 entries need a watch date first\./);
  assert.match(summary.note, /Leave out removes the selected entries from review and keeps your existing watch history\./);
  assert.equal(outcomeText({ approved: 1, skipped: [{ id: 2 }] }), "1 item approved for saving. 1 item left in the list.");
  assert.equal(outcomeText({ dismissed: 2 }), "2 items left out.");
  assert.equal(outcomeText({ matched: 2, unresolved: 1, changed: 0 }), "2 items matched. 1 item still needs an episode.");
});

test("a possible duplicate, a possible rewatch and an unsaved watch each say what they are", () => {
  const match = { mediaType: "movie", title: "Reacher", year: "2012" };
  const waiting = [film(6, { reasons: ["duplicate"], match }), film(7, { reasons: ["repeat"], match }), film(8, { reasons: ["save"], match })];
  assert.deepEqual(reviewFilters(waiting).map(([, label]) => label), ["Duplicate or rewatch", "Other"]);
  const html = groupReviewItems(waiting).map((group) => groupHtml(group, view())).join("");
  for (const text of [/Is this a watch you already have\?/, /may only be Netflix being opened/, /Plekt could not add it to your history/]) assert.match(html, text);
  assert.equal(selectionSummary(waiting, new Set([6, 7, 8])).approvable.length, 3);
});

test("a Companion watch shows its streaming service icon when known, and falls back to Companion", async () => {
  const { entrySourceValue, platformIconUrl, platformName, sourceClass } = await import("../public/modules/utils.js");
  for (const source of ["companion", "companion_history"]) {
    assert.deepEqual([platformName(source), sourceClass(source)], ["Companion", "source-companion"]);
    assert.match(platformIconUrl(source), /plekt\.png/);
  }
  const netflixSource = entrySourceValue({ source: "companion_history", watch_provenance: { client: "Netflix" } });
  assert.deepEqual([platformName(netflixSource), sourceClass(netflixSource)], ["Netflix", "source-netflix"]);
  assert.match(platformIconUrl(netflixSource), /netflix\.svg/);
  const primeSource = entrySourceValue({ source: "companion", watch_provenance: { client: "Prime Video" } });
  assert.deepEqual([platformName(primeSource), sourceClass(primeSource)], ["Prime Video", "source-primevideo"]);
  assert.match(platformIconUrl(primeSource), /primevideo\.svg/);
});

test("films and shows that may not have been finished have a tab each, and one without a match is asked for that first", () => {
  const options = [{ mediaType: "movie", tmdbId: "7", title: "Reacher" }];
  const movie = { mediaType: "movie", title: "Reacher" };
  const mixed = [episode(1), film(2, { reasons: ["progress"], match: movie }), film(3, { reasons: ["match", "progress"], suggestions: { options } }), episode(4, { reasons: ["date", "progress"] }),
    episode(5, { reasons: ["match", "progress"], match: null, suggestions: { show: { tmdbId: "1", title: "The Boys" } } }), film(6, { reasons: ["match", "progress"] }), film(7, { reasons: ["date"], match: movie })];
  assert.deepEqual(mixed.map(filterOf), ["tv", "films", "title", "tv", "episode", "none", "date"]);
  assert.deepEqual(reviewFilters(mixed), [["films", "Finished? Films", 1], ["tv", "Finished? TV", 1], ["title", "Which title", 1], ["episode", "Which episode", 1], ["date", "Check date", 1], ["none", "Not identified", 1]]);
  assert.deepEqual(serviceTabs(mixed).map(({ service, count, unfinished }) => [service, count, unfinished]), [["netflix", 3, true], ["primevideo", 1, true]], "what may not have been finished is not counted");
});

test("a tab says what its entries have in common", () => {
  const text = "You started these on Netflix, but may not have finished them. Netflix did not say how far you got, so Plekt has not marked them as watched. Add the ones you finished and leave out the rest.";
  assert.deepEqual([tabIntro("films", "netflix"), tabIntro("tv", "netflix")], [text, text]);
  assert.match(tabIntro("tv", "primevideo"), /started these on Prime Video/);
  assert.match(tabIntro("none", "netflix"), /found no film or show under these names/);
  assert.equal(tabIntro("title", "netflix"), "");
});

test("each service has its own tab, with its rows counted, and one with only an import is there too", () => {
  assert.deepEqual(serviceTabs(items).map(({ service, count }) => [service, count]), [["netflix", 2], ["primevideo", 1]]);
  assert.deepEqual(serviceTabs([film(3)], { imports: [{ service: "primevideo" }] }).map(({ label, count }) => [label, count]), [["Netflix", 1], ["Prime Video", 0]]);
  assert.deepEqual(serviceTabs([]), []);
  assert.deepEqual(serviceTabs([film(3)], null, "primevideo").map(({ service, count }) => [service, count]), [["netflix", 1], ["primevideo", 0]], "the open one stays when its last entry is answered");
});

test("items nothing was found for can be searched and ticked in their own tab", () => {
  assert.equal(filterOf(film(1, { suggestions: { options: [] } })), "none");
  assert.equal(filterOf(film(1, { suggestions: { options: [{ tmdbId: "7" }] } })), "title");
  const html = groupHtml(groupReviewItems([film(1)], "none")[0], view());
  assert.match(html, /Search: Reacher/);
  assert.match(html, /type="checkbox"/);
});

test("a row says how far the service says you got, or that it did not say", () => {
  const html = (extra) => groupHtml(groupReviewItems([film(1, extra)])[0], view());
  assert.match(html({ progress: 96.7 }), /96% watched/);
  assert.match(html({ reasons: ["match", "progress"], progress: null }), /Not sent: [^<]*how far you got/);
});

test("the question is what is really missing: the show, the film, the season or the episode", () => {
  const boysShow = { tmdbId: "1", title: "The Boys", year: "2019" };
  const open = (id, extra) => episode(id, { service: "netflix", reasons: ["match"], match: null, season: null, episode: null, ...extra });
  const numbered = (id, block, guess) => open(id, { episodeTitle: `Episode ${id}`, block, suggestions: { show: boysShow, options: [], ...(guess ? { guess } : {}) } });
  const twins = { options: [{ mediaType: "tv", tmdbId: "1", title: "The Boys", year: "2019" }, { mediaType: "tv", tmdbId: "2", title: "The Boys", year: "1999" }] };
  assert.deepEqual([numbered(1, "500"), open(2, { suggestions: { show: boysShow, options: [] } }), open(3, { suggestions: twins }), film(4, { suggestions: twins }), film(5), film(6, { match: boys, reasons: ["progress"] })].map(issueOf),
    ["season", "episode", "show", "film", "none", "progress"]);
  const issues = cardIssues([numbered(1, "500"), numbered(2, "500"), numbered(1, "600", { season: 2, episode: 1, title: "x" })]);
  assert.deepEqual(issues.map((issue) => [issue.heading, issue.items.length]), [["Which season is this?", 2], ["Is this season 2?", 1]]);
  assert.match(issues[0].text, /Netflix sent "Episode 1" and "Episode 2" and no season/);
  assert.deepEqual(issues.map((issue) => issueAnswers(issue)[0].slice(0, 2)), [["season", "Choose season"], ["use-suggested", "Yes, season 2"]]);
  const html = groupHtml(groupReviewItems([open(3, { suggestions: twins })])[0], view());
  assert.match(html, /2 shows had this name when you watched it/);
  assert.equal(html.match(/data-review-action="pick"/g).length, 2);
});

test("a missing date is asked for, and there is nothing to approve without one", () => {
  const undated = groupHtml(groupReviewItems([film(1, { reasons: ["date"], dateProblem: "missing", watchedAt: null, match: { mediaType: "movie", title: "Reacher" } })])[0], view());
  assert.match(undated, /Netflix sent no date/);
  assert.match(undated, /data-review-action="choose-date"/);
  assert.doesNotMatch(undated, /data-review-action="approve"/);
});

test("a card summarizes watched episodes compactly and lists them all on demand", () => {
  const [group] = groupReviewItems([episode(3, { match: { ...boys, episodes: [{ season: 1, episode: 3, title: "Get Some" }] } })]);
  const at = Date.UTC(2020, 1, 2, 12);
  const watched = { 1: [[1, 1, at], [1, 2, at], [2, 5, at]] };
  assert.match(groupHtml(group, view()), /No episodes yet/);
  const collapsed = groupHtml(group, { ...view(), watched });
  assert.match(collapsed, /3 episodes across 2 seasons/);
  assert.doesNotMatch(collapsed, /<b>Season 1<\/b> 1, 2/, "watched runs stay inside the expandable panel");
  const episodes = [1, 2, 3, 4].map((number) => ({ season: 1, episode: number, title: `E${number}`, airDate: "2019-07-25" }));
  const open = groupHtml(group, { ...view([], [`${group.key}@all`, `${group.key}@1`]), watched, shows: new Map([["1", { episodes }]]) });
  assert.match(open, /<b>Season 1<\/b> 1, 2<.*<b>Season 2<\/b> 5</);
  assert.match(open, /2 of 4 watched/);
  assert.match(open, /Waiting for your answer/);
  assert.deepEqual([...open.matchAll(/data-review-action="mark-episode" data-review-id="([^"]+)"/g)].map(([, id]) => id), ["1:1:4"], "only an episode that is neither watched nor waiting");
  assert.equal(numberRuns([1, 2, 3, 5, 7, 8]), "1 to 3, 5, 7, 8");
});

test("several items use compact rows without repeated titles or omitted facts", () => {
  const html = groupHtml(groupReviewItems([1, 2].map((id) => ({ ...items[1], id, season: null, episode: null, progress: id === 1 ? 50 : null })))[0], view());
  assert.doesNotMatch(html, /<table/);
  assert.equal(html.match(/manual-watch-review-episode-row/g).length, 2);
  assert.doesNotMatch(html, /manual-watch-review-fact-label/);
  assert.match(html, /Not sent: season, episode/);
  assert.match(html, /50% watched/);
  assert.match(html, /<i>Progress not sent<\/i>/);
});

test("review rows print the episode title once with a single compact metadata line", () => {
  const henryShow = { tmdbId: "42", title: "Horrid Henry", year: "2006" };
  const henry = episode(10, {
    service: "netflix",
    title: "Horrid Henry",
    episodeTitle: "Horrid Henry's Hidden Video / Horrid Henry's Haunted House",
    season: 1,
    episode: 6,
    watchedAt: Date.UTC(2015, 0, 29, 18, 31),
    progress: 99.4,
    reasons: ["match"],
    match: null,
    suggestions: { show: henryShow, options: [] },
  });
  const visibleText = (markup) => markup.replace(/<[^>]+>/g, " ");
  const html = groupHtml(groupReviewItems([henry])[0], view());
  assert.equal(visibleText(html).match(/Horrid Henry&#39;s Hidden Video \/ Horrid Henry&#39;s Haunted House/g)?.length, 1);
  assert.doesNotMatch(html, /Netflix sent/i);
  assert.doesNotMatch(html, /No match yet/);
  assert.match(html, /<span class="companion-row-code">S01E06<\/span>/);
  assert.match(html, /<span>99% watched<\/span>/);

  // When Plekt matched the exact same episode title and code, omit the redundant In Plekt note.
  const sameMatch = episode(11, {
    episodeTitle: "The Name of the Game",
    season: 1,
    episode: 1,
    match: boys,
  });
  const sameHtml = groupHtml(groupReviewItems([sameMatch])[0], view());
  assert.equal(visibleText(sameHtml).match(/The Name of the Game/g)?.length, 1);
  assert.doesNotMatch(sameHtml, /In Plekt:/);
});

test("single-episode Which episode cards show Choose episode once; multi-episode cards keep per-row buttons", () => {
  const pawShow = { tmdbId: "99", title: "PAW Patrol", year: "2013" };
  const singlePaw = episode(20, {
    service: "netflix",
    title: "PAW Patrol",
    episodeTitle: "Pups Save the Puppies / Pups Save a Mer-Pup",
    season: 1,
    episode: 4,
    reasons: ["match"],
    match: null,
    suggestions: { show: pawShow, options: [] },
  });
  const singleHtml = groupHtml(groupReviewItems([singlePaw])[0], view());
  assert.equal(singleHtml.match(/>Choose episode<\/button>/g)?.length, 1);

  const multiPaw = [
    singlePaw,
    { ...singlePaw, id: 21, episode: 5, episodeTitle: "Pups Save a Pool Day / Pups Save the Circus" },
  ];
  const multiHtml = groupHtml(groupReviewItems(multiPaw)[0], view());
  assert.equal(multiHtml.match(/>Choose episode<\/button>/g)?.length, 2);
});

test("splitEpisodeSegments splits double-episodes on slash without breaking numeric titles", () => {
  assert.deepEqual(
    splitEpisodeSegments("Horrid Henry's Hidden Video / Horrid Henry's Haunted House"),
    ["Horrid Henry's Hidden Video", "Horrid Henry's Haunted House"],
  );
  assert.deepEqual(splitEpisodeSegments("24/7"), ["24/7"]);
  assert.deepEqual(splitEpisodeSegments("Single Episode"), ["Single Episode"]);
});

test("suggestEpisodesForItem finds exact and fuzzy matches for Horrid Henry double-episodes", () => {
  const season1 = Array.from({ length: 40 }, (_, index) => ({
    season: 1,
    episode: index + 1,
    title: `Horrid Henry's Episode Title ${index + 1}`,
  }));
  season1[27] = { season: 1, episode: 28, title: "Horrid Henry's Haunted House" };
  season1[29] = { season: 1, episode: 30, title: "Horrid Henry's Hideo Video" };
  season1[30] = { season: 1, episode: 31, title: "Horrid Henry's Holiday" };

  const item = {
    title: "Horrid Henry",
    episodeTitle: "Horrid Henry's Hidden Video / Horrid Henry's Haunted House",
    season: 1,
    episode: 6,
  };
  const result = suggestEpisodesForItem({ item, episodes: season1, preferredSeason: 1, showTitle: "Horrid Henry" });
  assert.equal(result.isSplit, true);
  assert.deepEqual(result.segments, ["Horrid Henry's Hidden Video", "Horrid Henry's Haunted House"]);
  assert.deepEqual(
    result.suggestions.map(({ episode: ep, exact, preselect }) => ({ season: ep.season, episode: ep.episode, title: ep.title, exact, preselect })),
    [
      { season: 1, episode: 30, title: "Horrid Henry's Hideo Video", exact: false, preselect: true },
      { season: 1, episode: 28, title: "Horrid Henry's Haunted House", exact: true, preselect: true },
    ],
  );
  assert.ok(scoreSegmentMatch("Horrid Henry's Hidden Video", "Horrid Henry's Hideo Video", { showTitle: "Horrid Henry" }) >= 0.8);
});

test("suggestEpisodesForItem falls back to other seasons, resists shared-prefix noise, and rejects mismatched part numbers", () => {
  const pawEpisodes = [
    { season: 1, episode: 1, title: "Pups Save a Pool Day" },
    { season: 1, episode: 2, title: "Pups Save a Pig" },
    { season: 1, episode: 3, title: "Pups Save a Monkey" },
    { season: 1, episode: 4, title: "Pups Save a Train" },
    { season: 2, episode: 12, title: "Pups Save a Mer-Pup" },
    { season: 2, episode: 13, title: "Pups Save the Puppies" },
  ];
  const crossSeason = suggestEpisodesForItem({
    item: { title: "PAW Patrol", episodeTitle: "Pups Save the Puppies / Pups Save a Mer-Pup", season: 1, episode: 2 },
    episodes: pawEpisodes,
    preferredSeason: 1,
    showTitle: "PAW Patrol",
  });
  assert.deepEqual(crossSeason.suggestions.map(({ episode: ep }) => [ep.season, ep.episode]), [[2, 13], [2, 12]]);

  const absent = suggestEpisodesForItem({
    item: { title: "PAW Patrol", episodeTitle: "Pups Save an Elephant", season: 1, episode: 9 },
    episodes: pawEpisodes,
    preferredSeason: 1,
    showTitle: "PAW Patrol",
  });
  assert.deepEqual(absent.suggestions, []);

  assert.equal(scoreSegmentMatch("The Heist Part 1", "The Heist Part 2", { showTitle: "Show" }), 0);

  const guessFallback = suggestEpisodesForItem({
    item: { title: "The Boys", episodeTitle: "Episode 3", suggestions: { guess: { season: 2, episode: 3 } } },
    episodes: [{ season: 2, episode: 3, title: "Over the Hill with the Swords of a Thousand Men" }],
    preferredSeason: 2,
    showTitle: "The Boys",
  });
  assert.equal(guessFallback.suggestions.length, 1);
  assert.equal(guessFallback.suggestions[0].fromGuess, true);
  assert.equal(guessFallback.suggestions[0].episode.episode, 3);
});

test("filterEpisodes filters by title, number, or episode code and falls back across seasons", () => {
  const episodes = [
    { season: 1, episode: 6, title: "Horrid Henry's School Trip" },
    { season: 1, episode: 28, title: "Horrid Henry's Haunted House" },
    { season: 1, episode: 30, title: "Horrid Henry's Hideo Video" },
    { season: 2, episode: 4, title: "Horrid Henry's Magic Wand" },
  ];
  assert.deepEqual(filterEpisodes(episodes, { season: 1, query: "" }), { episodes: episodes.slice(0, 3), crossSeason: false });
  assert.deepEqual(filterEpisodes(episodes, { season: 1, query: "hideo" }).episodes.map((ep) => ep.episode), [30]);
  assert.deepEqual(filterEpisodes(episodes, { season: 1, query: "28" }).episodes.map((ep) => ep.episode), [28]);
  assert.deepEqual(filterEpisodes(episodes, { season: 1, query: "s01e30" }).episodes.map((ep) => ep.episode), [30]);
  assert.deepEqual(filterEpisodes(episodes, { season: 1, query: "magic wand" }), { episodes: [episodes[3]], crossSeason: true });
  assert.deepEqual(filterEpisodes(episodes, { season: 1, query: "nonexistent" }), { episodes: [], crossSeason: false });
});
