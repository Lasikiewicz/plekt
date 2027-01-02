import test from "node:test";
import assert from "node:assert/strict";
import {
  sameTitle, sameTitleIgnoringYear, titleIdentityKey, titleKeyWithAsciiPart, titleMatchKey, titleSharesStoredKey, unifyTitleText,
} from "../server/src/utils/titleMatch.js";

// The comparisons this module replaced, kept here word for word.
const joined = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const spaced = (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const withoutYears = (value) => String(value || "").toLowerCase().replace(/\(\d{4}\)/g, "").trim().replace(/[^a-z0-9]/g, "");

const LATIN = [
  "Arrival", "ARRIVAL", "Moana", "Moana 2", "Moana (2016)", "Moana (2026)", "Dune: Part Two", "Dune Part Two", "Dune - Part Two",
  "Ocean's Eleven", "Ocean’s Eleven", "WALL-E", "WALL·E", "Se7en", "9-1-1", "911", "9-1-1: Lone Star", "(500) Days of Summer", "500 Days of Summer",
  "1917", "1917 (2019)", "M*A*S*H", "MASH", "S.W.A.T.", "SWAT", "S.W.A.T. (2017)", "Mr. & Mrs. Smith", "Mr & Mrs Smith", "Mr and Mrs Smith",
  "The Assembly", "The Assembly (UK)", "The Assembly (AU)", "House, M.D.", "Scrubs", "Scrubs (2026)", "Scrubs - S01E01", "Scrubs - S01E01 - My First Day",
  "Spider-Man", "Spider‑Man", "Spider Man", "Star Wars: Episode IV – A New Hope", "Star Wars Episode IV - A New Hope", "Batman v Superman",
  "Foo™", "Foo", "50/50", "5050", "12 Monkeys", "24", "24: Legacy", "x-Men '97", "X-Men ’97", "  Alien  ", "Alien", "Alien 3", "A", "I", "U-571",
  "Rock n Roll ❤️", "Rock n Roll", "Foo\u200bBar", "Foo\u00adBar", "Foo Bar", "Foo　Bar", "C'mon C'mon", "Tom & Jerry",
  "Hawai'i", "Hawaiʻi", "Don't Look Up", "Donʼt Look Up",
];

test("titles with ASCII letters give the same keys and matches as the older comparison", () => {
  for (const title of LATIN) {
    assert.equal(titleMatchKey(title), joined(title), title);
    assert.equal(titleMatchKey(title, { separator: " " }), spaced(title), title);
    assert.equal(titleIdentityKey(title), joined(title), title);
    assert.equal(titleKeyWithAsciiPart(title), spaced(title), title);
    assert.equal(titleSharesStoredKey(title), false, title);
    for (const other of LATIN) {
      assert.equal(sameTitle(title, other), joined(title) === joined(other), `${title} / ${other}`);
      assert.equal(sameTitleIgnoringYear(title, other), withoutYears(title) === withoutYears(other), `${title} / ${other}`);
    }
  }
});

test("every printable ASCII character keeps its old result", () => {
  for (let code = 32; code < 127; code += 1) {
    const title = `a${String.fromCharCode(code)}B 1`;
    assert.equal(titleMatchKey(title), joined(title));
    assert.equal(titleMatchKey(title, { separator: " " }), spaced(title));
  }
});

test("different titles in any script never match", () => {
  const titles = ["東京物語", "東京物語 特別版", "七人の侍", "銀魂2", "ワンピース2", "Сталкер", "Солярис", "기생충", "올드보이", "दिल", "दिल्ली", "ไทย", "ไท",
    "الرسالة", "ガンダム", "カンタム", "Bão", "Bảo", "Bèo", "Amélie", "Amèlie", "銀魂", "2", "Bao", "b o"];
  for (const [index, title] of titles.entries()) {
    assert.ok(sameTitle(title, title), title);
    for (const other of titles.slice(index + 1)) assert.equal(sameTitle(title, other), false, `${title} / ${other}`);
  }
});

test("one title in another Unicode form, width or year still matches", () => {
  for (const [left, right] of [
    ["ガンダム", "ガンダム".normalize("NFD")],
    ["ガンダム", "ｶﾞﾝﾀﾞﾑ"],
    ["Ｐｏｋｅｍｏｎ", "Pokemon"],
    ["Amélie".normalize("NFC"), "Amélie".normalize("NFD")],
    ["기생충", "기생충".normalize("NFD")],
    ["けいおん!!", "けいおん！！"],
    ["君の名は。", "君の名は"],
    ["ロッキーⅡ", "ロッキーII"],
    ["İstanbul", "Istanbul"],
    ["ΟΔΟΣ ΑΒ", "Οδος Αβ"],
    ["СТАЛКЕР", "Сталкер"],
    ["می‌خواهم", "میخواهم"],
    ["Сімʼя", "Сім'я"],
    ["Сімʼя", "Сім’я"],
    ["الرســالة", "الرسالة"],
  ]) assert.ok(sameTitle(left, right), `${left} / ${right}`);
  assert.ok(sameTitleIgnoringYear("東京物語 (1953)", "東京物語"));
  assert.equal(sameTitleIgnoringYear("東京物語 (1953)", "七人の侍 (1953)"), false);
});

test("accents, superscripts and fractions do not create a match that was refused", () => {
  for (const [left, right] of [
    ["Pokémon", "Pokemon"], ["Amélie", "Amelie"], ["Alien³", "Alien 3"], ["Alien³", "Alien"], ["Room 1½", "Room 112"], ["Große", "Grosse"],
  ]) assert.equal(sameTitle(left, right), false, `${left} / ${right}`);
});

test("an apostrophe splits words the same way however it is typed, and letters stay letters", () => {
  assert.equal(titleMatchKey("Сімʼя", { separator: " " }), titleMatchKey("Сім'я", { separator: " " }));
  assert.equal(titleMatchKey("الرســالة", { separator: " " }), "الرسالة");
  assert.equal(sameTitle("Сімʼя", "Сім"), false);
  assert.ok(sameTitle("ʼ", "ʼ"));
  assert.equal(sameTitle("ـ", "ـ"), false);
  // Vowel marks can be the only difference between two films ("The Flag", "Knowledge"),
  // and a decomposed accent between "Bão" and "Bao", so both always count.
  assert.equal(sameTitle("عَلَم", "عِلم"), false);
  assert.equal(sameTitle("عَلَم", "علم"), false);
  assert.equal(sameTitle("Bão".normalize("NFD"), "Bao"), false);
});

test("punctuation-only titles match only themselves, and no title matches nothing", () => {
  const titles = ["!!!", "???", "$", "…", "❤️", "🔥"];
  for (const [index, title] of titles.entries()) {
    assert.ok(sameTitle(title, ` ${title} `), title);
    assert.ok(titleSharesStoredKey(title));
    for (const other of titles.slice(index + 1)) assert.equal(sameTitle(title, other), false, `${title} / ${other}`);
  }
  assert.ok(sameTitle("…", "..."));
  for (const blank of ["", " ", null, undefined, "\u200b"]) assert.equal(sameTitle(blank, blank), false);
  assert.equal(sameTitleIgnoringYear("(1999)", "(1999)"), false);
  assert.notEqual(titleIdentityKey("="), titleMatchKey("="));
});

test("keys are stable when they are normalised again", () => {
  for (const title of ["Élite 2", "銀魂 2", "Foo Bar", "ガンダム 00"]) {
    const key = titleKeyWithAsciiPart(title);
    assert.ok(titleSharesStoredKey(title) || key === spaced(title));
    assert.equal(titleKeyWithAsciiPart(key), key);
  }
  assert.equal(titleKeyWithAsciiPart("銀魂"), "");
  assert.equal(unifyTitleText(" けいおん！！ "), "けいおん!!");
  assert.equal(unifyTitleText(" Foo   BAR "), "foo bar");
});
