import assert from "node:assert/strict";
import test from "node:test";
import { storedEmbeddingConfig } from "./embedding-config";

const vector = (n: number) => new Array(n).fill(0.1);

test("unlabelled legacy vectors resolve to embedding-001 at their own size", () => {
  assert.deepEqual(storedEmbeddingConfig([{ segmentIndex: 0, embedding: vector(3072) }]), {
    model: "gemini-embedding-001",
    dimensions: 3072,
  });
});

test("labelled vectors keep their model, and missing vectors are ignored", () => {
  assert.deepEqual(
    storedEmbeddingConfig([
      { segmentIndex: 0 },
      { segmentIndex: 1, embedding: vector(768), embeddingModel: "gemini-embedding-2" },
    ]),
    { model: "gemini-embedding-2", dimensions: 768 },
  );
  assert.equal(storedEmbeddingConfig([{ segmentIndex: 0 }]), null);
});

test("mixed models or sizes are rejected", () => {
  assert.throws(() =>
    storedEmbeddingConfig([
      { segmentIndex: 0, embedding: vector(768), embeddingModel: "gemini-embedding-2" },
      { segmentIndex: 1, embedding: vector(3072) },
    ]),
  );
});
