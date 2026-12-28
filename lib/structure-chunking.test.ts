import assert from "node:assert/strict";
import test from "node:test";
import { countWords, chunkMarkdownBlocks, chunkStructureAware } from "./structure-chunking";

test("structure chunker preserves a table in one chunk", async () => {
  const chunks = await chunkStructureAware([
    {
      type: "table",
      page: 24,
      sectionPath: "Results",
      markdown: "| 400 | 41.8 |\n| 500 | 87.2 |",
      validated: true,
      validationWarnings: [],
    },
  ]);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].chunkType, "table");
  assert.equal(chunks[0].pageStart, 24);
  assert.equal(chunks[0].pageEnd, 24);
});

test("structure chunker creates one figure chunk", async () => {
  const chunks = await chunkStructureAware([
    {
      type: "figure",
      page: 23,
      sectionPath: "Results",
      figureNumber: 6,
      caption: "Phase fractions",
      markdown: "Axes: temperature and fraction",
      validated: true,
      validationWarnings: [],
    },
  ]);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].chunkType, "figure");
  assert.equal(chunks[0].figureNumber, 6);
});

test("word count helper and empty markdown handling", () => {
  assert.equal(countWords("  two   words \n"), 2);
  assert.equal(chunkMarkdownBlocks([]).length, 0);
});
