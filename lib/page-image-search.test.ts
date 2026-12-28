import assert from "node:assert/strict";
import test from "node:test";
import {
  rankFigurePages,
  reciprocalRankFusion,
  cosineSimilarity,
} from "./page-image-search";

test("cosine similarity rejects mismatched dimensions", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
});

test("reciprocal rank fusion merges text and page rankings", () => {
  const fused = reciprocalRankFusion([1, 2, 3], [3, 1, 4], 10);
  assert.deepEqual(fused.slice(0, 3), [1, 3, 2]);
});

test("page ranking uses cosine similarity", () => {
  const ranked = rankFigurePages(
    [
      { segmentIndex: 1, pageNumber: 23, embedding: [1, 0] },
      { segmentIndex: 2, pageNumber: 24, embedding: [0, 1] },
    ],
    [1, 0],
  );
  assert.deepEqual(ranked, [1, 2]);
});
