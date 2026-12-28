import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import mongoose from "mongoose";
import { connectToDatabase } from "../database/mongoose";
import Book from "../database/models/book.model";
import BookSegment from "../database/models/book-segment.model";
import { retrieve } from "../lib/retrieval";

type DatasetRow = {
  id: string;
  type: "text" | "table" | "graph";
  question: string;
  history: { role: string; content: string }[];
  evidence: Array<
    | { any_of: string[] }
    | { figure: number; page: number; any_of: string[] }
  >;
};

function collapse(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function answerContainsEvidence(answer: string, row: DatasetRow): boolean {
  const normalizedAnswer = collapse(answer);
  return row.evidence.every((fact) =>
    fact.any_of.some((quote) => normalizedAnswer.includes(collapse(quote))),
  );
}

async function askGemini(
  prompt: string,
  pageImages: { mimeType: "image/png"; data: string }[],
): Promise<{
  answer: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}> {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required");
  const started = Date.now();
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          parts: [
            ...pageImages.map((image) => ({
              inlineData: {
                mimeType: image.mimeType,
                data: image.data,
              },
            })),
            { text: prompt },
          ],
        }],
        generationConfig: { temperature: 0 },
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Answer request failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  const answer =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "";
  const usage = data?.usageMetadata;
  return {
    answer,
    latencyMs: Date.now() - started,
    inputTokens: usage?.promptTokenCount || 0,
    outputTokens: usage?.candidatesTokenCount || 0,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const bookIndex = args.indexOf("--book");
  const slug = bookIndex >= 0 ? args[bookIndex + 1] : undefined;
  if (!slug) {
    throw new Error("Usage: npx tsx --env-file=.env.local eval/answer-images.ts --book <slug>");
  }
  await connectToDatabase();
  const book = await Book.findOne({ slug }).lean();
  if (!book) throw new Error(`Book not found: ${slug}`);
  const segments = await BookSegment.find({ bookId: book._id })
    .sort({ segmentIndex: 1 })
    .lean();
  if (segments.length === 0) throw new Error(`Book has no chunks: ${slug}`);

  const datasetPath = path.join(process.cwd(), "eval", "mtp_eval_dataset.jsonl");
  const rows = fs.readFileSync(datasetPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as DatasetRow)
    .filter((row) => row.type === "table" || row.type === "graph");

  const embed = async (text: string): Promise<number[] | null> => {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required");
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "models/gemini-embedding-001",
          content: { parts: [{ text: text.slice(0, 2000) }] },
        }),
      },
    );
    if (!response.ok) return null;
    const data = await response.json();
    const values = data?.embedding?.values;
    return Array.isArray(values) && values.length > 0 ? values : null;
  };

  const { renderPdfPages } = await import("../lib/layout-extraction");
  const pdfResponse = await fetch(book.fileURL);
  if (!pdfResponse.ok) {
    throw new Error(`Could not read stored PDF: HTTP ${pdfResponse.status}`);
  }
  const pdfBytes = new Uint8Array(await pdfResponse.arrayBuffer());

  const comparisons: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const retrieval = await retrieve({
      segments: segments.map((segment) => ({
        segmentIndex: segment.segmentIndex,
        pageNumber: segment.pageNumber,
        content: segment.content,
        heading: segment.heading,
        embedding: segment.embedding,
        chunkType: segment.chunkType,
        sectionPath: segment.sectionPath,
        pageStart: segment.pageStart,
        pageEnd: segment.pageEnd,
        figureNumber: segment.figureNumber,
      })),
      question: row.question,
      history: row.history,
      bookTitle: book.title,
      bookAuthor: book.author,
      embed,
    });
    const selected = retrieval.results
      .map((result) => segments.find((segment) => segment.segmentIndex === result.segmentIndex))
      .filter((segment): segment is typeof segments[number] => Boolean(segment));
    const context = selected
      .map((segment) => `[Page ${segment.pageNumber || 1}] ${segment.content}`)
      .join("\n\n");
    const pageNumbers = Array.from(new Set(
      selected
        .filter((segment) =>
          segment.chunkType === "table" ||
          segment.chunkType === "figure" ||
          segment.figureNumber !== undefined,
        )
        .map((segment) => segment.pageNumber || segment.pageStart || 1),
    )).slice(0, 3);

    const modeResults: Record<string, unknown> = {};
    for (const withImages of [false, true]) {
      const rendered = withImages
        ? await renderPdfPages(pdfBytes, pageNumbers)
        : [];
      const prompt = `Answer only from the provided document context and cite exact page numbers.

Document context:
${context}

Question: ${row.question}`;
      const result = await askGemini(prompt, rendered);
      modeResults[withImages ? "with_images" : "without_images"] = {
        answer: result.answer,
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        containsEvidence: answerContainsEvidence(result.answer, row),
        citationPages: result.answer.match(/Page\s+\d+/gi) || [],
      };
    }
    comparisons.push({
      id: row.id,
      type: row.type,
      question: row.question,
      retrievedPages: pageNumbers,
      ...modeResults,
    });
  }

  const aggregate = (mode: "without_images" | "with_images") => {
    const values = comparisons.map((row) => row[mode] as {
      containsEvidence: boolean;
      latencyMs: number;
      inputTokens: number;
      outputTokens: number;
    });
    return {
      correctness: values.filter((value) => value.containsEvidence).length / values.length,
      averageLatencyMs:
        values.reduce((sum, value) => sum + value.latencyMs, 0) / values.length,
      averageInputTokens:
        values.reduce((sum, value) => sum + value.inputTokens, 0) / values.length,
      averageOutputTokens:
        values.reduce((sum, value) => sum + value.outputTokens, 0) / values.length,
    };
  };

  const result = {
    commitHash: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    date: new Date().toISOString(),
    book: { slug, title: book.title },
    tableAndGraphQuestions: comparisons.length,
    withoutImages: aggregate("without_images"),
    withImages: aggregate("with_images"),
    comparisons,
  };
  const resultsDir = path.join(process.cwd(), "eval", "results");
  fs.mkdirSync(resultsDir, { recursive: true });
  const timestamp = result.date.replace(/[:.]/g, "-");
  const jsonPath = path.join(resultsDir, `mtp-answer-images-${timestamp}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));
  const mdPath = jsonPath.replace(/\.json$/, ".md");
  fs.writeFileSync(mdPath, `# Phase 4 Answer Image Comparison

- Commit: \`${result.commitHash}\`
- Date: ${result.date}
- Book: ${book.title} (\`${slug}\`)
- Table/graph questions: ${result.tableAndGraphQuestions}

| Mode | Correctness | Average latency ms | Average input tokens | Average output tokens |
|---|---:|---:|---:|---:|
| Without images | ${aggregate("without_images").correctness.toFixed(4)} | ${aggregate("without_images").averageLatencyMs.toFixed(2)} | ${aggregate("without_images").averageInputTokens.toFixed(2)} | ${aggregate("without_images").averageOutputTokens.toFixed(2)} |
| With images | ${aggregate("with_images").correctness.toFixed(4)} | ${aggregate("with_images").averageLatencyMs.toFixed(2)} | ${aggregate("with_images").averageInputTokens.toFixed(2)} | ${aggregate("with_images").averageOutputTokens.toFixed(2)} |

Per-question answers and citation-page matches are saved in \`${path.basename(jsonPath)}\`.
`);
  console.log(`Phase 4 answer comparison complete: ${jsonPath}`);
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
