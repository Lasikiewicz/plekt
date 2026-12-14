import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";
import {
  episodeOrderExplanation, episodeOrderPanelHtml, switchConfirmCopy, switchEpisodeOrder,
} from "../public/modules/full-sync-episode-order.js";

makeTempDataDir("plekt-wizard-episode-order-");
const { db } = await import("../server/src/db.js");
const { classifyServerOrder, clearEpisodeOrderCache, detectEpisodeOrderPrompts, exampleFor } = await import("../server/src/utils/syncWizardEpisodeOrder.js");
test.after(() => db.close());

// Aired: 1 "Space Pilot" S01E01, 2 "Pilot Two" S01E02. DVD swaps them. Episode ids are TVDB's.
const ep = (id, season, episode, name) => ({ id, seriesId: 1, season, episode, name });
const catalogue = {
  tvdbId: "1", labels: {},
  orders: {
    official: [ep(11, 2, 1, "Aired One"), ep(12, 2, 2, "Aired Two"), ep(13, 2, 3, "Aired Three"), ep(14, 2, 4, "Aired Four"), ep(15, 2, 5, "Aired Five")],
    dvd: [ep(15, 2, 1, "Aired Five"), ep(11, 2, 2, "Aired One"), ep(12, 2, 3, "Aired Two"), ep(13, 2, 4, "Aired Three"), ep(14, 2, 5, "Aired Four")],
    absolute: [], alternate: [], regional: [], altdvd: [], alttwo: [],
  },
};
const review = (id, season, episode, connectionId = "plex1", provider = "plex") => ({
  id, season, episode, media_type: "episode", source: provider, show_title: "Futurama",
  media: { type: "episode", showTitle: "Futurama", season, episode, ids: { tvdb: "1" }, showIds: {}, wizardReview: { kind: "uncertain_identity", reasons: ["episode_order_unplaceable"], connectionId, provider, itemIds: [`item${id}`] } },
});
// The server item a review points to: its episode as that server numbers it.
const serverOrder = (order) => async (r) => {
  const slot = catalogue.orders[order].find((e) => e.season === r.season && e.episode === r.episode);
  return { tvdbEpisodeId: String(slot.id), name: slot.name };
};
const detect = (reviews, { plekt, server }) => {
  clearEpisodeOrderCache();
  return detectEpisodeOrderPrompts(reviews, { getCatalogue: async () => catalogue, readOrder: () => ({ order: plekt, mappings: [] }), readItem: serverOrder(server), simkl: () => false, cacheMs: 0 });
};

test("server uses DVD and Plekt uses aired: prompt offers the switch with a real example", async () => {
  const [prompt, ...rest] = await detect([review(1, 2, 1)], { plekt: "official", server: "dvd" });
  assert.equal(rest.length, 0);
  assert.equal(prompt.plektOrder, "official");
  assert.equal(prompt.switchTo, "dvd");
  assert.equal(prompt.servers[0].order, "dvd");
  assert.deepEqual(prompt.servers[0].example, { serverCode: "S02E01", airedCode: "S02E05", title: "Aired Five" });
});

test("Plekt uses DVD and the server uses aired: explained, but no switch is offered", async () => {
  const [prompt] = await detect([review(1, 2, 2)], { plekt: "dvd", server: "official" });
  assert.equal(prompt.plektOrder, "dvd");
  assert.equal(prompt.servers[0].order, "official");
  assert.equal(prompt.switchTo, null);
});

test("both on DVD: no switch is asked, the rows are only explained", async () => {
  const [prompt, ...rest] = await detect([review(1, 2, 2)], { plekt: "dvd", server: "dvd" });
  assert.equal(rest.length, 0);
  assert.equal(prompt.switchTo, null);
  assert.equal(prompt.servers[0].same, true);
  const text = episodeOrderExplanation(prompt, () => "Plex");
  assert.equal(text.servers, "Plex also uses DVD order.");
  assert.equal(text.heading, "Futurama: numbering is the same everywhere");
  assert.equal(text.reason, "So there is nothing to switch.");
  assert.match(text.unplaced, /^Some episodes still can't be placed/);
  assert.doesNotMatch(episodeOrderPanelHtml([prompt], { serverLabel: () => "Plex" }), /radio|order-switch/);
});

test("no prompt when both are aired", async () => {
  assert.deepEqual(await detect([review(1, 2, 2)], { plekt: "official", server: "official" }), []);
});

test("rows with other reasons, or no TVDB show id, never prompt", async () => {
  const other = review(1, 2, 1);
  other.media.wizardReview.reasons = ["ambiguous_same_title"];
  const noId = review(2, 2, 1);
  noId.media.ids = {};
  assert.deepEqual(await detect([other, noId], { plekt: "official", server: "dvd" }), []);
});

test("an item the server cannot identify is left unexplained", async () => {
  clearEpisodeOrderCache();
  const none = await detectEpisodeOrderPrompts([review(1, 2, 1)], { getCatalogue: async () => catalogue, readOrder: () => ({ order: "official", mappings: [] }), readItem: async () => null, simkl: () => false, cacheMs: 0 });
  assert.deepEqual(none, []);
});

test("an episode two alternate orders both claim is not guessed", async () => {
  clearEpisodeOrderCache();
  const cat = { ...catalogue, orders: { ...catalogue.orders, absolute: [...catalogue.orders.dvd] } };
  const prompts = await detectEpisodeOrderPrompts([review(1, 2, 1)], {
    getCatalogue: async () => cat, readOrder: () => ({ order: "official", mappings: [] }), simkl: () => false, cacheMs: 0,
    readItem: async () => ({ tvdbEpisodeId: "15", name: "" }),
  });
  assert.deepEqual(prompts, []);
});

test("classifyServerOrder: id match wins, title is the fallback, ambiguity is null", () => {
  assert.equal(classifyServerOrder(catalogue, { season: 2, episode: 1, tvdbEpisodeId: "15" }).order, "dvd");
  assert.equal(classifyServerOrder(catalogue, { season: 2, episode: 1, tvdbEpisodeId: "11" }).order, "official");
  assert.deepEqual(classifyServerOrder(catalogue, { season: 2, episode: 1, name: "Aired Five" }), { order: "dvd", via: "title" });
  assert.equal(classifyServerOrder(catalogue, { season: 2, episode: 1, tvdbEpisodeId: "999" }), null);
  assert.equal(classifyServerOrder(catalogue, { season: 2, episode: 1 }), null);
});

test("classifyServerOrder: a tie that includes Plekt's own order resolves to it", () => {
  const cat = { ...catalogue, orders: { ...catalogue.orders, regional: [...catalogue.orders.dvd] } };
  assert.equal(classifyServerOrder(cat, { season: 2, episode: 1, tvdbEpisodeId: "15" }), null);
  assert.equal(classifyServerOrder(cat, { season: 2, episode: 1, tvdbEpisodeId: "15" }, "dvd").order, "dvd");
});

test("exampleFor is null when the slot keeps its number", () => {
  const same = { ...catalogue, orders: { ...catalogue.orders, dvd: catalogue.orders.official } };
  assert.equal(exampleFor(same, { mappings: [] }, "dvd", 2, 1), null);
});

const prompt = { tvdbId: "1", showTitle: "Futurama", plektOrder: "official", plektLabel: "Aired order", switchTo: "dvd", switchLabel: "DVD order", simklConnected: false,
  servers: [{ connectionId: "plex1", provider: "plex", order: "dvd", label: "DVD order", example: { serverCode: "S02E01", airedCode: "S02E05", title: "Aired Five" } }] };
const names = (id) => ({ plex1: "Plex" }[id] || "");

test("explanation says what each side uses with one example, in plain words", () => {
  const text = episodeOrderExplanation(prompt, names);
  assert.equal(text.plekt, "Plekt uses Aired order for this show.");
  assert.equal(text.servers, "Plex uses DVD order.");
  assert.equal(text.example, "For example, Plex's S02E01 (Aired Five) is S02E05 in aired order.");
  const html = episodeOrderPanelHtml([prompt], { serverLabel: names });
  assert.doesNotMatch(html, /episode_order|unplaceable|alternate_episode/);
  assert.match(html, /Switch Plekt to DVD order for Futurama/);
  assert.match(html, /Keep Plekt&#39;s order/);
});

test("Keep is the default; the switch button is disabled until Switch is picked", () => {
  const keep = episodeOrderPanelHtml([prompt], { serverLabel: names });
  assert.match(keep, /value="keep"[^>]*checked/);
  assert.match(keep, /data-fs-action="order-switch"[^>]*disabled/);
  const picked = episodeOrderPanelHtml([prompt], { serverLabel: names, choices: new Map([["1", "switch"]]) });
  assert.match(picked, /value="switch"[^>]*checked/);
  assert.doesNotMatch(picked, /data-fs-action="order-switch"[^>]*disabled/);
});

test("an explanation-only show has no question", () => {
  const html = episodeOrderPanelHtml([{ ...prompt, switchTo: null, plektLabel: "DVD order", servers: [{ ...prompt.servers[0], order: "official", label: "Aired order", example: null }] }], { serverLabel: names });
  assert.match(html, /Plekt uses DVD order/);
  assert.doesNotMatch(html, /radio|order-switch/);
});

test("confirmation says it is a Plekt change, writes no server, and keeps history", () => {
  const copy = switchConfirmCopy(prompt);
  assert.equal(copy.title, "Switch Plekt to DVD order for Futurama?");
  assert.match(copy.body, /This is a change in Plekt\. No media server is written by the switch\./);
  assert.match(copy.body, /not rewritten or deleted/);
  assert.doesNotMatch(copy.body, /Simkl/);
  assert.match(switchConfirmCopy({ ...prompt, simklConnected: true }).body, /will not be sent to Simkl/);
});

test("the switch is sent only after an explicit confirm", async () => {
  const calls = [];
  const api = async (path, options = {}) => { calls.push([options.method || "GET", path, options.body]); return { revision: "rev1" }; };
  assert.equal(await switchEpisodeOrder(prompt, { confirm: async () => false, api }), false);
  assert.deepEqual(calls, []);
  assert.equal(await switchEpisodeOrder({ ...prompt, switchTo: null }, { confirm: async () => true, api }), false);
  assert.deepEqual(calls, []);
  assert.equal(await switchEpisodeOrder(prompt, { confirm: async () => true, api }), true);
  assert.deepEqual(calls, [["GET", "/api/episode-order?tvdbId=1", undefined], ["POST", "/api/episode-order", { tvdbId: "1", order: "dvd", revision: "rev1", confirm: true }]]);
});
