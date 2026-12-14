import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDataDir } from "./helpers.js";

makeTempDataDir("plekt-sync-wizard-match-embylike-");
const { db } = await import("../server/src/db.js");
const { decideEmbyLikeMatch, idsFromProviderIds, createEmbyLikeAdapter, embyLikeHttp } = await import("../server/src/utils/syncWizardMatchEmbyLike.js");
const { createJellyfinMatchHandlers } = await import("../server/src/utils/syncWizardMatchJellyfin.js");
const { createEmbyMatchHandlers } = await import("../server/src/utils/syncWizardMatchEmby.js");
test.after(() => db.close());

const plekt = { imdb: "tt6723592", tmdb: "577922" };
const cand = (provider, name, providerIds, extra = {}) => ({ name, year: 2020, provider, ids: idsFromProviderIds(providerIds), raw: { Name: name, ProviderIds: providerIds }, ...extra });

test("ProviderIds parse in any key case", () => {
  assert.deepEqual(idsFromProviderIds({ IMDB: "TT1", Tmdb: "2", Tvdb: "3", EIDR: "x" }), { imdb: "tt1", tmdb: "2", tvdb: "3" });
});

test("verdict: one film across two providers is one agreeing candidate (match); the TMDB result is applied", () => {
  const result = decideEmbyLikeMatch({ plektIds: plekt, candidates: [
    cand("OMDb", "Tenet", { Imdb: "tt6723592" }),
    cand("TheMovieDb", "Tenet", { Tmdb: "577922" }),
    cand("OMDb", "Tenet - a Spoof", { Imdb: "tt18359586" }),
  ] });
  assert.equal(result.verdict, "match");
  assert.equal(result.candidates.length, 2, "merged per film");
  assert.equal(result.chosen.provider, "TheMovieDb");
});

test("verdict: several agreeing candidates are differs (nothing written)", () => {
  const result = decideEmbyLikeMatch({ plektIds: plekt, candidates: [
    cand("TheMovieDb", "Tenet", { Tmdb: "577922" }),
    cand("TheMovieDb", "Tenet (Director's Cut)", { Tmdb: "577922" }),
  ] });
  assert.equal(result.verdict, "differs");
  assert.equal(result.chosen, null);
});

test("verdict: conflicting IDs inside one merged candidate conflict; unrelated or no candidates never match", () => {
  const clash = decideEmbyLikeMatch({ plektIds: plekt, candidates: [cand("TheMovieDb", "Tenet", { Tmdb: "577922" }), cand("TheMovieDb", "Tenet", { Tmdb: "999" })] });
  assert.equal(clash.verdict, "differs");
  assert.equal(clash.candidates[0].status, "conflicts");
  assert.equal(decideEmbyLikeMatch({ plektIds: plekt, candidates: [cand("TheMovieDb", "Tenet", { Tmdb: "1", Imdb: "tt6723592" })] }).verdict, "differs");
  assert.equal(decideEmbyLikeMatch({ plektIds: plekt, candidates: [cand("x", "Other", { Tvdb: "9" })] }).verdict, "differs");
  assert.equal(decideEmbyLikeMatch({ plektIds: plekt, candidates: [] }).verdict, "no_candidate");
  assert.equal(decideEmbyLikeMatch({ plektIds: {}, candidates: [cand("x", "Tenet", { Imdb: "tt6723592" })] }).verdict, "differs");
});

function fake({ providerIds, candidates, afterWrite }) {
  const calls = { writes: [] };
  const state = { providerIds };
  return { calls, ops: {
    readItem: async () => ({ Name: "Tenet", ProductionYear: 2020, ProviderIds: state.providerIds }),
    candidates: async () => candidates,
    write: async (_config, itemId, candidate) => { calls.writes.push([itemId, candidate.provider]); if (afterWrite) state.providerIds = afterWrite; },
  } };
}
const action = (provider) => ({ id: 3, kind: "match_server", payload: { connectionId: "c1", provider, itemId: "abc", plektIds: plekt, year: 2020, media: { type: "movie", title: "Tenet", ids: plekt }, wizard: {} } });
const make = (factory, f, reviews = []) => factory({ connectionOf: async () => ({ baseUrl: "http://x" }), queueReview: async (a, reason) => reviews.push(reason), ops: f.ops, readbackOptions: { attempts: 2, delayMs: 0, sleep: async () => {} } });

for (const [name, factory] of [["jellyfin", createJellyfinMatchHandlers], ["emby", createEmbyMatchHandlers]]) {
  test(`${name}: recheck, apply the verified candidate only, readback confirms IMDb and TMDB`, async () => {
    const f = fake({ providerIds: {}, candidates: [cand("OMDb", "Tenet - a Spoof", { Imdb: "tt18359586" }), cand("TheMovieDb", "Tenet", { Tmdb: "577922", Imdb: "tt6723592" })], afterWrite: { Imdb: "tt6723592", Tmdb: "577922" } });
    const h = make(factory, f);
    assert.deepEqual(await h.recheck(action(name), {}), { ok: true });
    assert.equal(f.calls.writes.length, 0, "recheck never writes");
    await h.apply(action(name), {});
    assert.deepEqual(f.calls.writes, [["abc", "TheMovieDb"]]);
    assert.equal((await h.readback(action(name), {})).applied, true);
  });

  test(`${name}: differing candidates write nothing and go to Manual Review; an item with IDs is skipped`, async () => {
    const f = fake({ providerIds: {}, candidates: [cand("TheMovieDb", "Tenet", { Tmdb: "1", Imdb: "tt6723592" })] });
    const reviews = [];
    const h = make(factory, f, reviews);
    assert.deepEqual(await h.recheck(action(name), {}), { skip: true, reason: "candidate_ids_differ_sent_to_review" });
    assert.equal(reviews.length, 1);
    await assert.rejects(() => h.apply(action(name), {}), /No verified match candidate/);
    assert.equal(f.calls.writes.length, 0);
    assert.deepEqual(await make(factory, fake({ providerIds: { Imdb: "tt6723592" }, candidates: [] })).recheck(action(name), {}), { skip: true, reason: "server_already_has_ids" });
  });
}

test("readback reports not applied when the IDs never appear", async () => {
  const f = fake({ providerIds: { Imdb: "tt6723592" }, candidates: [] });
  const adapter = createEmbyLikeAdapter("jellyfin", f.ops);
  assert.equal((await adapter.readback({ config: {}, itemId: "abc", plektIds: plekt }, f.ops, { attempts: 2, delayMs: 0, sleep: async () => {} })).applied, false);
});

test("the HTTP layer posts the identify search and the apply body, with the candidate's raw result", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push([String(url), init.method, JSON.parse(init.body)]); return { ok: true, json: async () => [{ Name: "Tenet", ProductionYear: 2020, SearchProviderName: "TheMovieDb", ProviderIds: { Tmdb: "577922" } }] }; };
  const http = embyLikeHttp({ headers: () => ({}), readItem: async () => null, fetchImpl });
  const [candidate] = await http.candidates({ baseUrl: "http://x/" }, "abc", { title: "Tenet", year: 2020 });
  await http.write({ baseUrl: "http://x/" }, "abc", candidate);
  assert.equal(sent[0][0], "http://x/Items/RemoteSearch/Movie");
  assert.deepEqual(sent[0][2].SearchInfo, { Name: "Tenet", Year: 2020 });
  assert.equal(sent[1][0], "http://x/Items/RemoteSearch/Apply/abc?ReplaceAllImages=false");
  assert.equal(sent[1][2].ProviderIds.Tmdb, "577922");
});
