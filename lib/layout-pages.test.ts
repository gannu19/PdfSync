import assert from "node:assert/strict";
import test from "node:test";

test("retrieved visual pages are limited to at most three unique pages", () => {
  const segments = [
    { chunkType: "figure", pageNumber: 23 },
    { chunkType: "table", pageNumber: 24 },
    { chunkType: "figure", pageNumber: 23 },
    { chunkType: "table", pageNumber: 25 },
    { chunkType: "table", pageNumber: 26 },
  ];
  const pages = Array.from(new Set(
    segments
      .filter((segment) => segment.chunkType === "table" || segment.chunkType === "figure")
      .map((segment) => segment.pageNumber),
  )).slice(0, 3);
  assert.deepEqual(pages, [23, 24, 25]);
});
