import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import { mediaKeyFor, normalizeKeyPart, canonicalTitleKey } from "../server/src/utils/mediaRecordIdentity.js";
import { sameTitle } from "../server/src/utils/titleMatch.js";
import { activityGroupKeyFor, activityItemKeyFor } from "../server/src/utils/syncActivityIdentity.js";

makeTempDataDir("plekt-title-keys-");
const { db } = await import("../server/src/db.js");
const repo = await import("../server/src/utils/dataRepo.js");
const { upsertActiveSession } = await import("../server/src/utils/activeSessions.js");
const { recordWatchAuditEvent } = await import("../server/src/utils/watchAudit.js");
test.after(() => db.close());

const part = (title) => mediaKeyFor({ type: "movie", title }).slice("movie:none:none:title:".length);
const hash = /^u\.[a-f0-9]{32}$/;
test("ordinary ASCII, including U. prefixes, stays byte identical", () => {
  for (let i = 0; i < 10000; i++) {
    const raw = " Ab" + String.fromCharCode((i % 95) + 32) + "c:" + i;
    assert.equal(part(raw), normalizeKeyPart(raw));
  }
  for (const raw of ["", null, "  ", "U.N.C.L.E.", "Hawaiʻi", "Ocean’s Eleven", "Alien™", "Mid\u2014night"]) {
    assert.equal(part(raw), normalizeKeyPart(raw));
  }
});
test("frozen title form joins width and composition without losing distinctions", () => {
  for (const [a, b] of [
    ["Ｐｏｋｅｍｏｎ", "Pokemon"],
    ["ガンダム", "ｶﾞﾝﾀﾞﾑ"],
    ["けいおん!!", "けいおん！！"],
    ["İstanbul", "Istanbul"],
    ["…", "..."],
  ]) {
    assert.equal(part(a), part(b));
  }
  assert.equal(part("けいおん!"), "u.33aee462680807e57dba00522945b081");
  for (const [a, b] of [
    ["けいおん!", "けいおん!!"],
    ["東京™", "東京TM"],
    ["Alien³", "Alien3"],
    ["①", "1"],
    ["!!! - S01E01", "??? - S01E01"],
  ]) {
    assert.notEqual(part(a), part(b));
  }
  assert.equal(canonicalTitleKey("カ\u3099"), "ガ");
  assert.notEqual(canonicalTitleKey("कल"), canonicalTitleKey("काल"));
});
const pairs = [
  ["東京", "京都"],
  ["영화", "기생충"],
  ["Мир", "Дом"],
  ["कल", "काल"],
  ["!!!", "???"],
  ["Bão", "Bảo"],
  ["けいおん!", "けいおん!!"],
  ["East", "West"],
];
test("every shared new key agrees with the matcher and passes the ASCII filters", () => {
  const bases = [
    ...pairs.flat(),
    "Bèo",
    "東京™",
    "東京TM",
    "🔥",
    "İ",
    "ΟΣ",
    "ος",
    "Ⅳ",
    "A",
    "Ａ",
    "１",
    "①",
    "₃",
    "™",
    "½",
    "か",
    "ガ",
    "ｶﾞ",
    "…",
    "🅰",
    "हिंदी",
    "\u200b",
    "\u00ad",
  ];
  const titles = [
    ...new Set(
      bases.flatMap((a) =>
        ["", "!", "!!", "！！", "’s", "™", "TM", " - S01E01", " Ω", ...bases].flatMap((b) => [
          (a + b).normalize("NFD"),
          (a + b).normalize("NFC"),
        ])
      )
    ),
  ];
  const keys = titles.map(part);
  for (const [i, key] of keys.entries()) {
    assert.equal(normalizeKeyPart(key), key);
    if (hash.test(key)) {
      assert.ok(key.length + 22 < 500);
      assert.equal(activityItemKeyFor({ type: "movie", title: key }), "movie|title:" + key);
      assert.equal(activityGroupKeyFor({ type: "movie", title: key }), "movie|title:" + key);
    }
    for (let j = 0; j < i; j++) {
      if (keys[j] !== key || (key === normalizeKeyPart(titles[i]) && key === normalizeKeyPart(titles[j]))) continue;
      assert.ok(sameTitle(titles[i], titles[j]), JSON.stringify([titles[i], titles[j], key]));
    }
  }
  for (const title of ["!!!", "???", "…", "Bão", "Bảo", "Bèo", "東京", "!!! - S01E01"]) assert.match(part(title), hash);
});
test("sessions, audit and activity use distinct keys, even with old media keys", async () => {
  const rows = ["東京", "京都", "東京".repeat(300)].map((title) => ({ type: "movie", title, source: "emby", connectionId: "a" }));
  for (const row of rows) {
    await upsertActiveSession(row);
    recordWatchAuditEvent({ ...row, eventType: "history_deleted" });
    assert.equal(activityItemKeyFor(row), "movie|title:" + part(row.title));
    assert.ok(activityGroupKeyFor({ ...row, mediaKey: "movie:none:none:title:-" }).endsWith(part(row.title)));
  }
  assert.equal(db.prepare("SELECT count(*) FROM active_sessions").pluck().get(), 3);
  assert.deepEqual(
    db.prepare("SELECT media_key FROM watch_audit_events WHERE event_type='history_deleted' ORDER BY id").pluck().all(),
    rows.map(mediaKeyFor)
  );
});
const date = "2026-01-01T00:00:00.000Z";
function clear() {
  db.exec("DELETE FROM watch_history; DELETE FROM playstate; DELETE FROM playback_progress");
}
for (const type of ["movie", "episode"])
  for (const pair of pairs) {
    const media = pair.map((title) => ({
      type,
      source: "emby",
      ids: {},
      watched_at: date,
      isValid: true,
      ...(type === "movie" ? { title } : { title: title + " - S01E01", showTitle: title, season: 1, episode: 1 }),
    }));
    const [a, b] = media;
    const label = type + " " + pair.join("/");
    test(label + " live, import, unwatch and dates are independent", async () => {
      for (const serverImport of [false, true]) {
        clear();
        for (const item of media) {
          const record = repo.mediaToWatchRecord(item, "emby");
          assert.equal(Boolean(await repo.findExistingWatch(mediaKeyFor(record), date)), false);
          if (serverImport && item === b) {
            const result = await repo.batchInsertWatchRecords([record], { source: "emby_import", prefetch: false });
            assert.equal(result.inserted, 1);
          } else await repo.insertWatchRecord(record, { prefetch: false });
          await repo.upsertPlaystateForMedia(item, "watched", date);
        }
        const snapshot = () =>
          ["watch_history", "playstate"].map((table) => db.prepare("SELECT * FROM " + table + " WHERE title=?").get(b.title));
        const before = snapshot();
        assert.ok(before.every(Boolean));
        repo.clearWatchHistoryForMediaIdentitySync(a);
        repo.setPlaystateForMediaIdentitySync(a, "unwatched", date);
        assert.deepEqual(snapshot(), before);
        assert.equal(db.prepare("SELECT count(*) FROM watch_history").pluck().get(), 1);
      }
    });
    test(label + " resume update and clear affect only one title", async () => {
      clear();
      for (const item of [a, b, a])
        await repo.upsertPlaybackProgress(
          repo.mediaToPlaybackProgressRecord({ ...item, positionMs: item === b ? 20000 : 30000, durationMs: 100000 })
        );
      assert.equal(db.prepare("SELECT count(*) FROM playback_progress").pluck().get(), 2);
      await repo.deletePlaybackProgress(a);
      assert.deepEqual(db.prepare("SELECT title,position_ms FROM playback_progress").all(), [{ title: b.title, position_ms: 20000 }]);
    });
    test(label + " same-time file import and repeat", async () => {
      clear();
      const records = media.map((item) => repo.mediaToWatchRecord(item, "file_import"));
      for (const expected of [2, 0]) {
        const result = await repo.batchInsertWatchRecords(records, { prefetch: false });
        assert.equal(result.inserted, expected, JSON.stringify(result));
        assert.equal(db.prepare("SELECT count(DISTINCT media_key) FROM watch_history").pluck().get(), 2);
      }
    });
  }
