import assert from "node:assert/strict";
import test from "node:test";
import { ownedBookFilter, ownedSegmentFilter } from "./book-access";

const books = [
  { _id: "book-a", clerkId: "user-a", slug: "book-a", title: "A" },
  { _id: "book-b", clerkId: "user-b", slug: "book-b", title: "B" },
];

function fakeFindOne(
  rows: Array<Record<string, unknown>>,
  filter: Record<string, unknown>,
) {
  return rows.find((row) =>
    Object.entries(filter).every(([key, value]) => row[key] === value),
  ) || null;
}

test("user B cannot list user A's books", () => {
  const filter = ownedBookFilter("user-b");
  const visible = books.filter((book) => book.clerkId === filter.clerkId);
  assert.deepEqual(visible.map((book) => book._id), ["book-b"]);
});

test("user B cannot read user A's book by slug", () => {
  const result = fakeFindOne(
    books,
    ownedBookFilter("user-b", { slug: "book-a" }),
  );
  assert.equal(result, null);
});

test("user B cannot query user A's book segments", () => {
  const segments = [
    { bookId: "book-a", clerkId: "user-a", content: "private answer" },
  ];
  const result = fakeFindOne(
    segments,
    ownedSegmentFilter("user-b", { bookId: "book-a" }),
  );
  assert.equal(result, null);
});

test("user B cannot delete user A's book", () => {
  const filter = ownedBookFilter("user-b", { _id: "book-a" });
  const canDelete = fakeFindOne(books, filter);
  assert.equal(canDelete, null);
});
