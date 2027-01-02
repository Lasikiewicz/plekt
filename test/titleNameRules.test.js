// Every place that compares two titles, against the same pairs of names.
//
// RECOGNISE: the same non-empty title identity. CHANGE: the same, and a title
// stored under a `u.` key needs an equal stored key. A shared provider id makes
// one title, conflicting ids two, and an id on one side only changes nothing. Recognising is the
// exception where English has looser id rules: conflicting ids of an episode, and
// a film's TVDB ids alone, count as they do for an English title.
// Each site is first measured with ASCII names: two different ones, two that
// differ in punctuation and one name twice. Every other pair must give the same
// answer as its ASCII counterpart, except where its rule says the names are
// different titles.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-title-rules-");
const { db, bumpDataVersion } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const identity = await import("../server/src/utils/mediaRecordIdentity.js");
const { leaveOutTitles, leftOutTitleReason, isSameTitle } = await import("../server/src/utils/leftOutTitles.js");
const { targetCacheKeys } = await import("../server/src/utils/syncConnectionRouting.js");
const { dispatchProgressKey } = await import("../server/src/utils/syncOrchestrator.js");
const rewatchState = await import("../server/src/utils/rewatchState.js");
const shield = await import("../server/src/utils/rewatchShield.js");
const reviews = await import("../server/src/utils/manualWatchReview.js");
const { supersededByNewerState } = await import("../server/src/utils/supersededDispatch.js");
const { watchedEpisodes, importedMatchIsWatched } = await import("../server/src/utils/companion/titleRows.js");
const { tautulliRecordHistoryContext } = await import("../server/src/utils/tautulliImport.js");
const { AUTH } = await import("../server/src/appConfig.js");
const { handleDuplicateWatchCleanup } = await import("../server/src/routes/repeatWatches.js");

const CONTROLS = { different: ["Alien", "Heat"], punctuation: ["K-On!", "K-On!!"], same: ["K-On!", "K-On!"] };
const PAIRS = [
  { names: ["東京物語", "七人の侍"], recognise: false, change: false },
  { names: ["Bão", "Bảo"], recognise: false, change: false },
  { names: ["!!!", "???"], recognise: false, change: false },
  { names: ["けいおん!", "けいおん!!"], recognise: true, change: false },
  { names: ["君の名は。", "君の名は"], recognise: true, change: false },
  { names: ["東京物語", "東京物語"], recognise: true, change: true },
];
const VARIANTS = ["none", "left", "right", "same", "conflict"];

const media = (kind, title, ids) => ({
  type: kind, media_type: kind, mediaType: kind, source: "emby", isValid: true,
  ...(kind === "movie" ? { title } : { title: title + " - S01E01", showTitle: title, show_title: title, season: 1, episode: 1 }),
  ids: { ...ids },
});
const ONE = { tmdb: "11" }, TWO = { tmdb: "22" };
const LEFT_IDS = { left: ONE, same: ONE, conflict: ONE, bothConflict: { tmdb: "111", tvdb: "111" }, tvdbConflict: { tvdb: "111" } };
const RIGHT_IDS = { right: ONE, same: ONE, conflict: TWO, bothConflict: { tmdb: "222", tvdb: "222" }, tvdbConflict: { tvdb: "222" } };
const pairOf = (kind, [left, right], variant) => [
  media(kind, left, LEFT_IDS[variant]),
  media(kind, right, RIGHT_IDS[variant]),
];

const TABLES = ["watch_history", "playstate", "playback_progress", "left_out_titles", "rewatch_runs", "rewatch_episodes", "rewatch_targets",
  "loop_keys", "manual_watch_reviews", "show_merge_history", "poster_cache"];
function clear() {
  for (const table of TABLES) db.prepare("DELETE FROM " + table).run();
  bumpDataVersion();
}
let clock = 0;
function watched(id, item, { minutes = 0, action = "watched", key = null, created = 1, poster = null } = {}) {
  const show = item.show_title || null;
  db.prepare(
    `INSERT INTO watch_history (id,title,title_lower,media_type,media_key,watched_at,source,sync_action,show_title,show_title_lower,season,episode,tmdb_id,tvdb_id,poster_url,created_at,updated_at)
     VALUES (?,?,?,?,?,?,'plex',?,?,?,?,?,?,?,?,?,?)`
  ).run(id, item.title, item.title.toLowerCase(), item.media_type, key || identity.mediaKeyFor(item),
    new Date(Date.UTC(2026, 9, 1, 12, minutes)).toISOString(), action, show, show?.toLowerCase() ?? null,
    item.season ?? null, item.episode ?? null, item.ids.tmdb ?? null, item.ids.tvdb ?? null, poster, created, created);
  bumpDataVersion();
}
const historyRow = (id) => db.prepare("SELECT * FROM watch_history WHERE id = ?").get(id);
const provider = { provider: "emby", connectionId: "c" };

async function call(handler, body) {
  const headers = { "x-api-key": AUTH.apiKey, "content-type": "application/json" };
  const res = { status() { return res; }, set() { return res; }, setHeader() { return res; }, send() {}, json() {}, end() {} };
  await handler({ method: "POST", headers, get: (name) => headers[name.toLowerCase()] || "", query: {}, body: Buffer.from(JSON.stringify(body)) }, res);
}

function rewatchRun(item) {
  const show = { key: "title:x", title: item.showTitle, titleKey: shield.rewatchShowTitleKey(item.showTitle), ids: item.ids };
  const key = identity.mediaKeyFor(item);
  rewatchState.createRewatchRun({
    requestId: "r" + (clock += 1), scope: "show", show,
    episodes: [{ key, title: item.title, season: 1, episode: 1 }],
    targets: [{ episodeKey: key, provider: "emby", connectionId: "c" }],
  });
}

// A site returns whether it treated the right item as the left one. `rule` is
// the helper it must follow and `variants` the id cases its inputs can express.
const SITES = [
  // ---- recognising ----
  { name: "namesDifferToRecognise", rule: "recognise", helper: true,
    run: (l, r, kind) => !identity.namesDifferToRecognise(l, r, kind === "episode") },
  { name: "findWatchedByAnyMediaKeySync", rule: "recognise",
    run: (l, r) => { watched("a", l); return repo.findWatchedByAnyMediaKeySync(r)?.id === "a"; } },
  { name: "findLatestWatchedByAnyMediaKeySync", rule: "recognise",
    run: (l, r) => { watched("a", l); return repo.findLatestWatchedByAnyMediaKeySync(r)?.id === "a"; } },
  { name: "getPlaystateForMediaSync", rule: "recognise",
    run: async (l, r) => { await repo.upsertPlaystateForMedia(l, "watched", "2026-10-01T12:00:00.000Z"); return repo.getPlaystateForMediaSync(r)?.state === "watched"; } },
  { name: "sameEventDuplicateIds", rule: "recognise", byShowName: true,
    run: (l, r) => { watched("a", l); watched("b", r, { minutes: 5 }); return repo.sameEventDuplicateIds().includes("b"); } },
  { name: "recent list", rule: "recognise", byShowName: true,
    run: async (l, r) => { watched("a", l); watched("b", r, { minutes: 5 }); return (await repo.listRecentTrackedWatchRows()).length === 1; } },
  { name: "dispatchGroupsForRows", rule: "recognise", byShowName: true,
    run: (l, r) => { watched("a", l); watched("b", r, { minutes: 5 }); return repo.dispatchGroupsForRows([historyRow("a"), historyRow("b")]).length === 1; } },
  { name: "library film and show lists", rule: "recognise", byShowName: true,
    run: async (l, r, kind) => { watched("a", l); watched("b", r, { minutes: 60 }); return (kind === "movie" ? await repo.queryMovies() : await repo.getCachedShows()).length === 1; } },
  // Echo keys add the title whatever the ids say, as for English titles.
  { name: "echo guard keys", rule: "recognise", idsAside: true,
    run: (l, r) => targetCacheKeys(l, provider).some((key) => targetCacheKeys(r, provider).includes(key)) },
  { name: "dispatch progress key", rule: "recognise", byShowName: true,
    run: (l, r) => dispatchProgressKey(l) === dispatchProgressKey(r) },
  { name: "Tautulli import skip", rule: "recognise",
    run: (l, r) => {
      const record = (item) => ({ ...item, imdb_id: null, tmdb_id: item.ids.tmdb || null, tvdb_id: item.ids.tvdb || null, watched_at: "2026-10-01T12:00:00.000Z", sync_action: "watched" });
      return Boolean(tautulliRecordHistoryContext(record(r), [{ ...record(l), id: "a" }]).nearest);
    } },
  { name: "left-out titles", rule: "recognise",
    run: (l, r) => { leaveOutTitles([{ ...provider, ...l }]); return Boolean(leftOutTitleReason(r, provider)); } },
  { name: "isSameTitle", rule: "recognise", run: (l, r) => isSameTitle(l, r) },
  { name: "rewatch shield match", rule: "recognise", kinds: ["episode"],
    run: (l, r) => { rewatchRun(l); return shield.rewatchEpisodesFor(r).length === 1; } },
  { name: "pending review already queued", rule: "recognise",
    run: (l, r) => { reviews.enqueueManualWatchReview(l, { observedWatchedAt: "2026-10-01T12:00:00.000Z" }); return reviews.hasPendingManualWatchReviewForMedia(r); } },
  { name: "Companion watched episodes", rule: "recognise", kinds: ["episode"], variants: ["right", "same", "conflict"],
    run: (l, r) => { watched("a", l); return Boolean(watchedEpisodes([{ tmdbId: r.ids.tmdb, title: r.showTitle }])[r.ids.tmdb]?.length); } },
  { name: "Companion import already watched", rule: "recognise", variants: ["right", "same", "conflict"],
    run: (l, r, kind) => {
      watched("a", l);
      return importedMatchIsWatched({ sync_class: "first_sync" },
        { mediaType: kind, title: r.showTitle || r.title, tmdbId: r.ids.tmdb, episodes: [{ season: 1, episode: 1 }] });
    } },
  { name: "show merge list", rule: "recognise", kinds: ["episode"], variants: ["none"],
    run: (l, r) => {
      db.prepare("INSERT INTO show_merge_history (id,source_title,target_title,rows_json,merged_at) VALUES ('m','Source',?,'[]',1)").run(l.showTitle);
      return repo.listShowMerges({ targetTitle: r.showTitle }).length === 1;
    } },
  { name: "history preview artwork", rule: "recognise", kinds: ["episode"], variants: ["left"],
    run: async (l, r) => {
      watched("a", l, { poster: "https://example.invalid/a.jpg" });
      watched("b", r, { minutes: 60 });
      const preview = await repo.queryWatchHistoryPreview();
      const rows = preview.tv || preview.episodes || preview.items || preview;
      return rows.find((row) => row.id === "b")?.show_tmdb_id === "11";
    } },

  { name: "Fix Match sees a rename", rule: "recognise", kinds: ["episode"], variants: ["none"],
    run: async (l, r) => { watched("a", l); return !(await repo.rematchShowWatchRecords({ id: "a", newShowTitle: r.showTitle, tvdbId: "5" })).renamed; } },

  // ---- changing ----
  { name: "namesDifferToChange", rule: "change", helper: true,
    run: (l, r, kind) => !identity.namesDifferToChange(l, r, kind === "episode") },
  { name: "siblingWatchRowsFor", rule: "change",
    run: (l, r) => { watched("a", l); watched("b", r, { minutes: 60 }); return repo.siblingWatchRowsFor(historyRow("a")).some((row) => row.id === "b"); } },
  { name: "delete film or show", rule: "change",
    run: async (l, r, kind) => {
      watched("a", l); watched("b", r, { minutes: 60 });
      await (kind === "movie" ? repo.deleteMovieByWatchId("a") : repo.deleteShowByWatchId("a"));
      return !historyRow("b");
    } },
  { name: "delete one watch date", rule: "change",
    run: async (l, r) => { watched("a", l); watched("b", r, { minutes: 5 }); await repo.deleteWatchDate("a"); return !historyRow("b"); } },
  { name: "playstate write", rule: "change",
    run: async (l, r) => {
      await repo.upsertPlaystateForMedia(l, "watched", "2026-10-01T12:00:00.000Z");
      const key = identity.mediaKeyFor(l);
      await repo.setPlaystateForMediaIdentity(r, "unwatched");
      return db.prepare("SELECT state FROM playstate WHERE media_key = ?").get(key).state === "unwatched";
    } },
  { name: "an unwatched state is read", rule: "change",
    run: async (l, r) => {
      await repo.upsertPlaystateForMedia(l, "unwatched", "2026-10-01T12:00:00.000Z");
      return repo.getPlaystateForMediaSync(r)?.state === "unwatched";
    } },
  { name: "a newer unwatch supersedes a send", rule: "change",
    run: async (l, r) => {
      watched("a", l, { created: 1 });
      if (l.type === "movie") await repo.upsertPlaystateForMedia(r, "unwatched", "2026-10-01T13:00:00.000Z");
      else watched("b", r, { minutes: 1, action: "unwatched", created: 2 });
      return supersededByNewerState(historyRow("a"), l);
    } },
  { name: "unwatch cancels a rewatch", rule: "change", kinds: ["episode"],
    run: (l, r) => { rewatchRun(l); return shield.cancelRewatchForExplicitUnwatch(r) === 1; } },
  { name: "unwatch dismisses a review", rule: "change",
    run: (l, r) => { reviews.enqueueManualWatchReview(l, { observedWatchedAt: "2026-10-01T12:00:00.000Z" }); return reviews.dismissPendingManualWatchReviewsForMedia(r) === 1; } },
  { name: "merge a show", rule: "change", kinds: ["episode"], variants: ["none", "left"],
    run: async (l, r) => {
      watched("a", l);
      db.prepare("UPDATE watch_history SET show_title = NULL, show_title_lower = NULL").run();
      return (await repo.mergeShows(r.showTitle, "Other Show").catch(() => ({ merged: 0 }))).merged === 1;
    } },
  { name: "map a season", rule: "change", kinds: ["episode"],
    run: async (l, r) => {
      watched("a", l); watched("b", r, { minutes: 60 });
      await repo.setTraktEpisodeMatch({ id: "a", traktTmdbId: "9", sourceSeason: 1, targetSeason: 2 });
      return Boolean((await repo.getWatchRecordById("b")).provider_overrides);
    } },
  { name: "Fix Match rewrites rows", rule: "change", kinds: ["episode"],
    run: async (l, r) => {
      watched("a", l); watched("b", r, { minutes: 60 });
      await repo.rematchShowWatchRecords({ id: "a", newShowTitle: l.showTitle, tvdbId: "5" });
      return historyRow("b").tvdb_id === "5";
    } },
  { name: "Fix Match moves a lone playstate", rule: "change", kinds: ["episode"], variants: ["none", "left"],
    run: async (l, r) => {
      watched("a", l);
      await repo.upsertPlaystateForMedia(r, "watched", "2026-10-01T13:00:00.000Z");
      const key = identity.mediaKeyFor(r);
      await repo.rematchShowWatchRecords({ id: "a", newShowTitle: l.showTitle, tvdbId: "5" });
      return !db.prepare("SELECT 1 FROM playstate WHERE media_key = ?").get(key);
    } },
  { name: "ids known for a show title", rule: "change", kinds: ["episode"], variants: ["left"],
    run: async (l, r) => { watched("a", l); return (await repo.getKnownShowIdentityForTitle(r.showTitle)).tmdb_id === "11"; } },
  { name: "split unwatch repair", rule: "change", kinds: ["episode"], variants: ["none", "left"],
    run: async (l, r) => {
      watched("a", l, { created: 1 }); watched("b", r, { minutes: 60, action: "unwatched", created: 2, key: identity.mediaKeyFor(r) + "#b" });
      return (await repo.repairSplitIdentityUnwatches()).repaired === 1;
    } },
  // Never watched is for same-named shows with different ids, so ids are no evidence here.
  { name: "never watched twin shows", rule: "change", kinds: ["episode"], variants: ["conflict"], idsAside: true,
    run: (l, r) => { watched("a", l); watched("b", r, { minutes: 60 }); return repo.neverWatchedScopeForAnchor("a").ok === true; } },
  { name: "repeat watch cleanup", rule: "change", kinds: ["movie"],
    run: async (l, r) => {
      const add = async (item, watchedAt, provenance) => (await repo.insertWatchRecord({ title: item.title, media_type: "movie", tmdb_id: item.ids.tmdb, tvdb_id: item.ids.tvdb, watched_at: watchedAt, source: "plex", watch_provenance: provenance })).id;
      await add(l, "2024-01-01T20:00:00.000Z", { source: "plex", ingest_path: "live_session", event: "playback.complete" });
      const other = await add(r, "2024-02-01T00:00:00.000Z", { source: "plex", ingest_path: "plex_notification", event: "notification.viewstate", played_flag: true });
      await call(handleDuplicateWatchCleanup, { mediaType: "movie" });
      return !historyRow(other);
    } },
  { name: "related artwork is cleared", rule: "change", byShowName: true, kinds: ["episode"],
    run: async (l, r) => {
      watched("a", l, { poster: "https://example.invalid/a.jpg" });
      watched("b", r, { minutes: 60, poster: "https://example.invalid/b.jpg" });
      db.prepare("UPDATE watch_history SET show_title_lower = NULL, title = ? WHERE id = 'a'").run(l.showTitle);
      await repo.clearRelatedWatchArtworkUrls("a");
      return !historyRow("b").poster_url;
    } },
  { name: "clear a resume point", rule: "change",
    run: async (l, r) => {
      await repo.upsertPlaybackProgress({ ...l, position_ms: 600000, duration_ms: 3600000, source: "emby", tmdb_id: l.ids.tmdb });
      await repo.deletePlaybackProgress({ ...r, tmdb_id: r.ids.tmdb });
      return db.prepare("SELECT COUNT(*) AS n FROM playback_progress").get().n === 0;
    } },
];

async function observe(site, kind, names, variant) {
  clear();
  const [left, right] = pairOf(kind, names, variant);
  return Boolean(await site.run(left, right, kind));
}

const kindOfPair = (pair) => (pair.names[0] === pair.names[1] ? "same" : pair.recognise ? "punctuation" : "different");

for (const site of SITES) {
  for (const kind of site.kinds || ["movie", "episode"]) {
    test(site.name + " (" + kind + ")", async () => {
      const wrong = [];
      let seen = false;
      const variants = [...(site.variants || VARIANTS)];
      if (variants.includes("conflict")) variants.push(kind === "episode" ? "bothConflict" : "tvdbConflict");
      for (const variant of variants) {
        const control = {};
        for (const [name, names] of Object.entries(CONTROLS)) {
          // The helpers leave ASCII titles to each site's own rules.
          control[name] = site.helper ? name !== "different" || variant === "same" : await observe(site, kind, names, variant);
        }
        seen ||= control.punctuation || control.same;
        for (const pair of PAIRS) {
          const actual = await observe(site, kind, pair.names, variant);
          const like = kindOfPair(pair);
          let expected = control[like];
          if (like !== "same" && !pair[site.rule] && variant !== "same") expected = false;
          // Conflicting ids are two titles. Sites that group episodes by show
          // name pay no attention to an episode's ids, as for English. Neither
          // does recognising an episode, or a film by TVDB ids alone: the site's
          // English id rules decide.
          const asEnglish = site.rule === "recognise" && (kind === "episode" || variant === "tvdbConflict");
          if (variant.endsWith("onflict") && !asEnglish) expected = Boolean((site.idsAside || (site.byShowName && kind === "episode")) && control[like] && (like === "same" || pair[site.rule]));
          // Wordless names have the same empty key, so a shared id can join them.
          if (variant === "same" && like === "different" && pair.names[0] === "!!!") continue;
          if (actual !== expected) wrong.push(pair.names.join(" / ") + " ids:" + variant + " expected " + expected);
        }
      }
      assert.ok(seen, "the ASCII names are one title in some id case");
      assert.deepEqual(wrong, []);
    });
  }
}
