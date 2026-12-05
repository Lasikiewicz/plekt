import test from "node:test";
import assert from "node:assert/strict";
import { animateReviewCardOut, cancelReviewCardExit } from "../public/modules/review-card-exit.js";

function fakeCard() {
  const classes = new Set();
  const listeners = {};
  return {
    classes,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: () => {},
    fire: (name) => listeners[name]?.(),
  };
}

test("exit animation adds the class and resolves on animationend", async () => {
  const card = fakeCard();
  const win = { matchMedia: () => ({ matches: false }), setTimeout: () => 0 };
  const pending = animateReviewCardOut(card, { win });
  assert.ok(card.classes.has("dashboard-card-exit"));
  card.fire("animationend");
  await pending;
});

test("exit animation falls back to a timeout when animationend never fires", async () => {
  const card = fakeCard();
  const win = { matchMedia: () => ({ matches: false }), setTimeout: (fn) => { fn(); return 0; } };
  await animateReviewCardOut(card, { win });
});

test("reduced motion skips the animation", async () => {
  const card = fakeCard();
  const win = { matchMedia: () => ({ matches: true }), setTimeout: () => 0 };
  await animateReviewCardOut(card, { win });
  assert.equal(card.classes.size, 0);
});

test("missing card resolves and cancel removes the class", async () => {
  await animateReviewCardOut(null, { win: {} });
  const card = fakeCard();
  card.classes.add("dashboard-card-exit");
  cancelReviewCardExit(card);
  assert.equal(card.classes.size, 0);
});
