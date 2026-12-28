import assert from "node:assert/strict";
import test from "node:test";
import { metricsAtK } from "./metrics";

test("metrics for quotes found at ranks 2 and 5", () => {
  const metrics = metricsAtK(
    {
      chunkContents: [
        "irrelevant",
        "the first evidence appears here",
        "irrelevant",
        "irrelevant",
        "the second evidence appears here",
      ],
      quotes: ["the first evidence", "the second evidence"],
    },
    5,
  );

  assert.equal(metrics.precision, 0.4);
  assert.equal(metrics.recall, 1);
  assert.equal(metrics.hitRate, 1);
  assert.equal(metrics.rr, 0.5);
  assert.equal(Number(metrics.ndcg.toFixed(2)), 0.62);
});

test("precision counts every chunk containing the same fact", () => {
  const metrics = metricsAtK(
    {
      chunkContents: [
        "irrelevant",
        "the same evidence appears here",
        "irrelevant",
        "irrelevant",
        "the same evidence appears again",
      ],
      quotes: ["the same evidence"],
    },
    5,
  );

  assert.equal(metrics.precision, 0.4);
  assert.equal(metrics.recall, 1);
  assert.equal(metrics.hitRate, 1);
  assert.equal(metrics.rr, 0.5);
  assert.equal(Number(metrics.ndcg.toFixed(4)), 0.6309);
});
