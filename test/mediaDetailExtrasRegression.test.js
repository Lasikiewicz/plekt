import test from "node:test";
import assert from "node:assert/strict";
import "./domStubs.js";

const { renderReviewsSection, rankedRecommendations, renderRecommendationSection } = await import("../public/modules/media-detail-shared.js");

test("reviews render a heading, the count, at most three cards, and a Read More toggle for long text", () => {
  assert.equal(renderReviewsSection(null), "");
  assert.equal(renderReviewsSection({ reviews: { results: [] } }), "");
  const results = ["A", "B", "C", "D"].map((author) => ({ author, content: "short <b>text</b>", author_details: { rating: 8 } }));
  results[0].content = "x".repeat(301);
  const html = renderReviewsSection({ reviews: { results } });
  assert.match(html, /4 reviews/);
  assert.equal(html.match(/class="review-card"/g).length, 3);
  assert.equal(html.match(/review-toggle-btn/g).length, 1);
  assert.match(html, /8\/10/);
  assert.doesNotMatch(html, /<b>text<\/b>/, "review text is escaped");
});

test("recommendations merge similar and recommended, dedupe by id, and drop untitled items", () => {
  const data = {
    similar: { results: [{ id: 1, title: "Similar One" }, { id: 2, title: "Both" }, { id: 3 }] },
    recommendations: { results: [{ id: 2, title: "Both" }, { id: 4, title: "Rec Four" }, { title: "No id" }] },
  };
  assert.deepEqual(rankedRecommendations(data, "movie").map((item) => item.id), [1, 2, 4]);
  assert.deepEqual(rankedRecommendations({ recommendations: { results: [{ id: 9, name: "Show" }] } }, "tv").map((item) => item.id), [9]);
  assert.deepEqual(rankedRecommendations({}, "movie"), []);
});

test("recommendation rail renders nothing when empty and caps at 15 cards", () => {
  assert.equal(renderRecommendationSection({ title: "Recommended movies", items: [] }), "");
  const items = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, title: `Movie ${i + 1}`, release_date: "2020-01-01" }));
  const html = renderRecommendationSection({ title: "Recommended movies", items, mediaType: "movie" });
  assert.match(html, /Recommended movies/);
  assert.equal(html.match(/class="season-poster-card"/g).length, 15);
  assert.match(html, /\(2020\)/);
});
