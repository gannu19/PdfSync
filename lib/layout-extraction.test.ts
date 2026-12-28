import assert from "node:assert/strict";
import test from "node:test";
import { validateExtractedBlocks } from "./layout-extraction";

test("validates layout blocks and flags PDF number mismatches", () => {
  const blocks = validateExtractedBlocks(
    [{
      type: "table",
      page: 24,
      sectionPath: "Results",
      markdown: "| Temperature | Fraction |\n|---|---|\n| 500 | 87.2 |",
    }],
    new Map([[24, "500 degrees 34.8 percent"]]),
  );

  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "table");
  assert.equal(blocks[0].page, 24);
  assert.equal(blocks[0].sectionPath, "Results");
  assert.equal(blocks[0].validated, false);
  assert.ok(blocks[0].validationWarnings.length > 0);
});

test("accepts valid figure metadata without guessing values", () => {
  const blocks = validateExtractedBlocks(
    [{
      type: "figure",
      page: 23,
      sectionPath: "Results",
      figureNumber: 6,
      caption: "Phase fractions",
      markdown: "Axes: temperature and phase fraction; printed values: 96.5, 11.4.",
    }],
    new Map([[23, "Figure 6 Phase fractions temperature phase fraction 96.5 11.4"]]),
  );

  assert.equal(blocks[0].figureNumber, 6);
  assert.equal(blocks[0].caption, "Phase fractions");
  assert.equal(blocks[0].type, "figure");
});

test("rejects invalid block types and missing markdown", () => {
  assert.throws(
    () => validateExtractedBlocks(
      [{ type: "image", page: 1, markdown: "text" }],
      new Map(),
    ),
    /invalid type/,
  );
  assert.throws(
    () => validateExtractedBlocks(
      [{ type: "paragraph", page: 1, markdown: "" }],
      new Map(),
    ),
    /missing markdown/,
  );
});
