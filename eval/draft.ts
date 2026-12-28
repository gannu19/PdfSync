import fs from "node:fs";
import path from "node:path";
import { connectToDatabase } from "../database/mongoose";
import Book from "../database/models/book.model";
import BookSegment from "../database/models/book-segment.model";
import type { DatasetRow } from "./dataset";

function collapseSpaces(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

async function generateDrafts(prompt: string): Promise<unknown> {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required");

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Gemini draft generation failed: ${response.status}`);
  }

  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("Gemini draft generation returned no text");

  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(cleaned);
}

async function main() {
  const slug = process.argv[2];
  if (!slug) throw new Error("Usage: npx tsx eval/draft.ts <book-slug>");

  await connectToDatabase();
  const book = await Book.findOne({ slug }).lean();
  if (!book) throw new Error(`Book not found: ${slug}`);

  const segments = await BookSegment.find({ bookId: book._id })
    .sort({ segmentIndex: 1 })
    .lean();
  if (segments.length === 0) throw new Error(`No stored chunks found for: ${slug}`);

  const chunkContext = segments
    .map(
      (segment, index) =>
        `[CHUNK ${index}] [PAGE ${segment.pageNumber || 1}] ${segment.content}`,
    )
    .join("\n\n");

  const prompt = `Create exactly 30 retrieval evaluation questions for the book "${book.title}" by ${book.author}.
Use only the supplied chunks. Return a JSON array of objects matching this schema:
{
 "id":"short-unique-id",
 "type":"direct|paraphrase|follow_up|noisy_voice|multi_passage|summary|unanswerable",
 "history":[{"role":"user|assistant","content":"..."}],
 "question":"...",
 "evidence":[{"quote":"exact contiguous text copied from the chunks","page":1}],
 "reference_answer":"..."
}
Use exact quotes from chunks. Every evidence quote must be contiguous text present verbatim in one chunk after whitespace is collapsed. Include varied question types.
Do not invent evidence. Unanswerable questions must have evidence: [].

CHUNKS:
${chunkContext.slice(0, 120000)}`;

  const parsed = await generateDrafts(prompt);
  if (!Array.isArray(parsed)) throw new Error("Gemini did not return a JSON array");

  const normalizedChunks = segments.map((segment) =>
    collapseSpaces(segment.content),
  );
  const drafts: DatasetRow[] = [];

  for (const candidate of (parsed as Record<string, unknown>[]).slice(0, 30)) {
    const evidence = Array.isArray(candidate.evidence)
      ? (candidate.evidence as Array<{ quote?: unknown; page?: unknown }>)
          .filter(
            (item) =>
              typeof item.quote === "string" &&
              typeof item.page === "number",
          )
          .map((item) => ({
            quote: item.quote as string,
            page: item.page as number,
          }))
      : [];

    const evidenceVerified =
      evidence.length === 0 ||
      evidence.every((item) =>
        normalizedChunks.some((chunk) =>
          chunk.includes(collapseSpaces(item.quote)),
        ),
      );
    if (!evidenceVerified) continue;
    if (
      typeof candidate.id !== "string" ||
      typeof candidate.question !== "string" ||
      typeof candidate.reference_answer !== "string" ||
      !Array.isArray(candidate.history) ||
      ![
        "direct",
        "paraphrase",
        "follow_up",
        "noisy_voice",
        "multi_passage",
        "summary",
        "unanswerable",
      ].includes(candidate.type as string)
    ) {
      continue;
    }

    drafts.push({
      id: candidate.id,
      book: slug,
      type: candidate.type as DatasetRow["type"],
      history: candidate.history as DatasetRow["history"],
      question: candidate.question,
      evidence,
      reference_answer: candidate.reference_answer,
      reviewed: false,
    });
  }

  const outputPath = path.join(process.cwd(), "eval", "dataset.jsonl");
  const existing = fs.existsSync(outputPath)
    ? fs
        .readFileSync(outputPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as DatasetRow)
    : [];
  const existingIds = new Set(existing.map((row) => row.id));
  const appended = drafts.filter((row) => !existingIds.has(row.id));
  fs.appendFileSync(
    outputPath,
    appended.map((row) => JSON.stringify(row)).join("\n") +
      (appended.length > 0 ? "\n" : ""),
  );

  console.log(
    `Drafted ${appended.length} unreviewed rows for ${slug}; dropped ${parsed.length - appended.length} rows (duplicates or unverifiable quotes).`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
