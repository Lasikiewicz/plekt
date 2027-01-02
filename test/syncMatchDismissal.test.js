import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-match-dismissal-");
process.env.API_KEY = "sync-match-dismissal-test-key-1234567890";

const { db } = await import("../server/src/db.js");
const { getCachedHistory, insertWatchRecord, updateWatchRecord } = await import("../server/src/utils/dataRepo.js");
const { buildSyncMatchReport, buildUnresolvedSyncMatchReport, matchTitleIdentity } = await import("../server/src/utils/syncMatchReport.js");
const { handleDismissSyncMatch } = await import("../server/src/routes/syncActivity.js");
const { state } = await import("../public/modules/state.js");
const { matchAttentionItem } = await import("../public/modules/sync-activity-attention.js");
const { renderMatchAttentionCard } = await import("../public/modules/sync-activity-issues.js");

const notFound = (...targets) => [
  "Origin: plex", "Dispatch status: partial",
  ...targets.map((target) => `Target ${target} status: skipped - No matching item found`),
].join("\n");

let clock = Date.parse("2026-01-01T00:00:00.000Z");
async function watch(title, { targets = ["emby"], ...fields } = {}) {
  clock += 86_400_000;
  const saved = await insertWatchRecord({
    title, media_type: "movie", source: "plex", sync_action: "watched",
    watched_at: new Date(clock).toISOString(), sync_dispatch_telemetry: notFound(...targets), ...fields,
  });
  assert.ok(saved.id, `${title} was stored`);
  return String(saved.id);
}

const report = async () => buildUnresolvedSyncMatchReport(await getCachedHistory());
const listed = async () => (await report()).titles.map((item) => item.title);
const stored = (id) => db.prepare("SELECT * FROM watch_history WHERE id = ?").get(id);

async function dismiss(body) {
  const capture = {};
  const res = {
    status(status) { capture.status = status; return res; },
    set() { return res; },
    send(text) { capture.body = JSON.parse(text); return res; },
  };
  await handleDismissSyncMatch({
    method: "POST", body: typeof body === "string" ? { id: body } : body,
    get: (name) => (String(name).toLowerCase() === "x-api-key" ? process.env.API_KEY : ""),
  }, res);
  return capture;
}

// The card exactly as the page builds it from a report.
function card(matchReport) {
  state.syncActivityMatchReport = JSON.parse(JSON.stringify(matchReport));
  const item = matchAttentionItem();
  const html = item ? renderMatchAttentionCard(item) : "";
  return {
    rows: (html.match(/data-sync-attention-match-dismiss-id=/g) || []).length,
    // Stated once: in the description, not again as a badge beside it.
    count: html.includes("sync-issue-count") ? NaN : Number(html.match(/(\d+) titles? couldn/)?.[1] || 0),
    label: html.match(/<summary>([^<]*)<\/summary>/)?.[1] || "",
    html,
  };
}

test.beforeEach(() => { db.prepare("DELETE FROM watch_history").run(); });

test("the count is the true total and falls by one with every dismissed title", async () => {
  for (let i = 1; i <= 31; i += 1) await watch(`Unknown Film ${i}`);
  for (let left = 31; left > 0; left -= 1) {
    const current = await report();
    const shown = card(current);
    assert.equal(current.titleCount, left);
    assert.deepEqual([shown.rows, shown.count], [left, left]);
    assert.equal(shown.label, left > 5 ? `Show all ${left} titles` : "");
    assert.equal((await dismiss(current.titles[0].id)).status, 200);
  }
  assert.equal(card(await report()).html, "");
});

test("a very long list is capped and says so", async () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({
    id: `row-${i}`, title: `Film ${i}`, media_type: "movie", media_key: `movie:::title:film ${i}`, sync_dispatch_telemetry: notFound("emby"),
  }));
  const big = buildUnresolvedSyncMatchReport(rows);
  assert.equal(big.titleCount, 400);
  assert.equal(big.titles.length, 50);
  assert.equal(big.platforms.emby.uniqueMediaCount, 400);
  const shown = card(big);
  assert.deepEqual([shown.rows, shown.count], [50, 400]);
  assert.equal(shown.label, "Show the first 50 of 400 titles");
});

test("identified titles never hide an unresolved one behind them", async () => {
  await watch("Nobody Knows This");
  for (let i = 1; i <= 25; i += 1) await watch(`Known Film ${i}`, { tmdb_id: String(9000 + i) });
  assert.deepEqual(await listed(), ["Nobody Knows This"]);
  const full = buildSyncMatchReport(await getCachedHistory());
  assert.equal(full.platforms.emby.uniqueMediaCount, 26);
  assert.equal(full.platforms.emby.samples.length, 20);
});

test("one dismiss covers every watch of the title and nothing else", async () => {
  const ids = [await watch("Seen Three Times"), await watch("Seen Three Times"), await watch("Seen Three Times")];
  const other = await watch("Seen Three Times Again");
  const before = [...ids, other].map(stored);
  assert.equal((await dismiss(ids[2])).status, 200);
  assert.deepEqual(await listed(), ["Seen Three Times Again"]);
  const after = [...ids, other].map(stored);
  assert.ok(after.slice(0, 3).every((row) => row.sync_match_ignored_at > 0));
  // Nothing but the marker may move: updated_at tells the outbound queue a watch changed.
  assert.deepEqual(after.map((row) => ({ ...row, sync_match_ignored_at: null })), before);
  assert.equal(after[3].sync_match_ignored_at, null);
});

test("a title missing on two servers is one row, and one dismiss clears both", async () => {
  await watch("Two Servers", { targets: ["emby"] });
  const id = await watch("Two Servers", { targets: ["jellyfin", "emby"] });
  await watch("One Server", { targets: ["jellyfin"] });
  const current = await report();
  assert.equal(current.titleCount, 2);
  const shown = card(current);
  assert.deepEqual([shown.rows, shown.count], [2, 2]);
  assert.match(shown.html, /Two Servers[\s\S]*?(Emby, Jellyfin|Jellyfin, Emby)/);
  await dismiss(id);
  assert.deepEqual(await listed(), ["One Server"]);
});

test("episodes of one show are dismissed separately", async () => {
  const episode = (number) => watch(`Lost Show - S01E0${number}`, { media_type: "episode", show_title: "Lost Show", season: 1, episode: number });
  const first = await episode(1);
  await episode(2);
  await dismiss(first);
  assert.deepEqual((await report()).titles.map((item) => item.episode), [2]);
});

test("different non-Latin films have separate keys, listings and dismissals", async () => {
  const titles = ["東京物語", "七人の侍", "Сталкер", "Брат", "기생충", "हाथी", "हथी", "❤️", "⭐️"];
  const ids = {};
  for (const title of titles) ids[title] = await watch(title);
  assert.equal(new Set(titles.map((title) => stored(ids[title]).media_key)).size, titles.length);
  const again = [await watch("東京物語"), await watch("東京物語")];
  const before = await report();
  assert.equal(before.titleCount, titles.length);
  assert.equal(card(before).count, titles.length);
  await dismiss(ids["東京物語"]);
  for (const id of again) assert.ok(stored(id).sync_match_ignored_at > 0);
  assert.deepEqual((await listed()).sort(), titles.slice(1).sort());
  await dismiss(ids["Брат"]);
  assert.equal((await report()).titleCount, titles.length - 2);
  assert.equal(stored(ids["Сталкер"]).sync_match_ignored_at, null);
});

test("the same episode number of different non-Latin shows stays separate", async () => {
  const episode = (show, title = `${show} - S01E01`) => watch(title, { media_type: "episode", show_title: show, season: 1, episode: 1 });
  const titan = await episode("進撃の巨人");
  const squid = await episode("イカゲーム");
  assert.notEqual(stored(titan).media_key, stored(squid).media_key);
  assert.equal((await report()).titleCount, 2);
  await dismiss(titan);
  assert.deepEqual(await listed(), ["イカゲーム - S01E01"]);
});

test("dismissal still protects a namesake under a shared legacy key", async () => {
  const first = await watch("東京");
  const second = await watch("京都");
  db.prepare("UPDATE watch_history SET media_key='movie:none:none:title:-' WHERE id IN (?,?)").run(first,second);
  await dismiss(first);
  assert.equal(stored(second).sync_match_ignored_at,null);
  assert.deepEqual(await listed(),["京都"]);
});

test("accented titles stay apart, and spellings of one title stay together", async () => {
  const identity = (title, extra = {}) => matchTitleIdentity({ title, media_type: "movie", media_key: "movie:none:none:title:same", ...extra });
  assert.notEqual(identity("Ö"), identity("Ä"));
  assert.notEqual(identity("C++"), identity("C#"));
  assert.equal(identity("Am\u00e9lie"), identity("Ame\u0301lie"));
  assert.equal(identity("Tom &amp; Jerry"), identity("Tom & Jerry"));
  assert.equal(identity("&#26481;京物語"), identity("東京物語"));
  assert.equal(identity("It's Here"), identity("It’s  HERE"));
  const tv = { media_type: "episode" };
  assert.notEqual(identity("Pilot", { ...tv, show_title: "東京" }), identity("Pilot", { ...tv, show_title: "大阪" }));
  // A provider id settles the question, whatever language the title is in.
  const known = { media_key: "movie:none:none:imdb:tt1" };
  assert.equal(identity("Parasite", known), identity("기생충", known));

  await dismiss(await watch("Ö"));
  await watch("Ä");
  assert.deepEqual(await listed(), ["Ä"]);
});

test("a new watch after a dismiss raises the warning again", async () => {
  await dismiss(await watch("Back Again"));
  assert.deepEqual(await listed(), []);
  const fresh = await watch("Back Again");
  const current = await report();
  assert.equal(current.titleCount, 1);
  assert.equal(current.titles[0].id, fresh);
});

test("a row with no media key is dismissed on its own", async () => {
  const first = await watch("Keyless One");
  const second = await watch("Keyless Two");
  db.prepare("UPDATE watch_history SET media_key = NULL").run();
  await dismiss(first);
  assert.ok(stored(first).sync_match_ignored_at > 0);
  assert.equal(stored(second).sync_match_ignored_at, null);
});

test("Fix Match still clears the dismissal of the corrected watch", async () => {
  const id = await watch("Fix Me Later");
  await dismiss(id);
  await updateWatchRecord(id, { tmdb_id: "4242" });
  assert.equal(stored(id).sync_match_ignored_at, null);
});

test("a batch reports each id, and an unknown id does not stop the rest", async () => {
  const first = await watch("Batch One");
  const second = await watch("Batch Two");
  const { status, body } = await dismiss({ ids: [first, "missing", second] });
  assert.equal(status, 200);
  assert.deepEqual([body.dismissed, body.failed], [2, 1]);
  assert.deepEqual(body.results.map((item) => item.status), ["removed", "error", "removed"]);
  assert.deepEqual(await listed(), []);
  assert.equal((await dismiss("missing")).status, 404);
});

test("only long titles are marked to take the full width on a phone", () => {
  const html = (title) => renderMatchAttentionCard({ id: "m", context: { issueCount: 1, issueItems: [{ sourceRowId: "1", title, type: "movie" }] } });
  for (const title of ["Heat", "Zztest Unknown 13", "七人の侍", "Сталкер"]) assert.doesNotMatch(html(title), /match-row--long/, title);
  for (const title of ["Everything Everywhere All at Once Again", "とても長い日本語の映画のタイトルです本当に"]) assert.match(html(title), /match-row--long/, title);
});
