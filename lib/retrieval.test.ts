import assert from "node:assert/strict";
import test from "node:test";
import {
  correctTranscriptWithVocabulary,
  retrieve,
  rewriteQueryWithHistory,
} from "./retrieval";

test("characterizes transcript correction and follow-up rewriting", () => {
  assert.equal(
    correctTranscriptWithVocabulary(
      "How does the elegant diagram work?",
      "A Book",
      "An Author",
      [{ heading: "Ellingham Principles" }],
    ),
    "How does the Ellingham diagram work?",
  );

  assert.equal(
    rewriteQueryWithHistory("What are its disadvantages?", [
      { role: "assistant", content: "Earlier answer" },
      { role: "user", content: "Ellingham diagrams" },
    ]),
    "What are its disadvantages? (in context of: Ellingham diagrams)",
  );
});

test("characterizes summary evenly-spaced retrieval", async () => {
  const segments = Array.from({ length: 30 }, (_, index) => ({
    segmentIndex: index,
    pageNumber: index + 1,
    content: `segment ${index}`,
  }));

  const result = await retrieve({
    segments,
    question: "Give me a summary",
    history: [],
    bookTitle: "Book",
    bookAuthor: "Author",
    embed: async () => null,
  });

  assert.equal(result.route, "summary");
  assert.equal(result.results.length, 12);
  assert.deepEqual(
    result.results.map((item) => item.segmentIndex),
    [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22],
  );
});

test("characterizes keyword and vector ranking plus boilerplate filter", async () => {
  const result = await retrieve({
    segments: [
      { segmentIndex: 0, pageNumber: 1, content: "copyright all rights reserved" },
      {
        segmentIndex: 1,
        pageNumber: 2,
        content: "Graphite reduction is explained here",
        heading: "Graphite",
        embedding: [1, 0],
      },
      {
        segmentIndex: 2,
        pageNumber: 3,
        content: "General thermodynamics",
        embedding: [0, 1],
      },
    ],
    question: "graphite reduction",
    history: [],
    bookTitle: "Book",
    bookAuthor: "Author",
    embed: async () => [1, 0],
  });

  assert.equal(result.route, "search");
  assert.equal(result.results[0].segmentIndex, 1);
  assert.equal(result.results[0].keywordScore, 24);
  assert.equal(result.results[0].vectorScore, 20);
});

test("characterizes the first-six fallback", async () => {
  const segments = Array.from({ length: 8 }, (_, index) => ({
    segmentIndex: index,
    pageNumber: index + 1,
    content: `unmatched ${index}`,
  }));
  const result = await retrieve({
    segments,
    question: "quantum string",
    history: [],
    bookTitle: "Book",
    bookAuthor: "Author",
    embed: async () => null,
  });
  assert.deepEqual(
    result.results.map((item) => item.segmentIndex),
    [0, 1, 2, 3, 4, 5],
  );
});
