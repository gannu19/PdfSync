import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { connectToDatabase } from "../database/mongoose";
import Book from "../database/models/book.model";
import BookSegment from "../database/models/book-segment.model";
import { retrieve, type RetrievalHistory } from "../lib/retrieval";
import { metricsAtK, type MetricsAtK } from "./metrics";
import type { DatasetRow, DatasetQuestionType } from "./dataset";

const includeUnreviewed = process.argv.includes("--include-unreviewed");

function collapseSpaces(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function percentile(values: number[], percentileValue: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((percentileValue / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)];
}

async function generateQueryEmbedding(text: string): Promise<number[] | null> {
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
  if (!response.ok) {
    throw new Error(
      `Query embedding call failed with HTTP ${response.status}: ${text.slice(0, 80)}`,
    );
  }

  const data = await response.json();
  const values = data?.embedding?.values;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`Query embedding call returned no vector: ${text.slice(0, 80)}`);
  }
  return values;
}

function readDataset(): DatasetRow[] {
  const datasetPath = path.join(process.cwd(), "eval", "dataset.jsonl");
  if (!fs.existsSync(datasetPath)) return [];
  return fs
    .readFileSync(datasetPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as DatasetRow);
}

function round(value: number): number {
  return Number(value.toFixed(4));
}

function averageMetrics(
  rows: Array<Record<number, MetricsAtK>>,
): Record<number, MetricsAtK> {
  const output: Record<number, MetricsAtK> = {};
  for (const k of [1, 3, 5, 10]) {
    if (rows.length === 0) {
      output[k] = { recall: 0, precision: 0, hitRate: 0, rr: 0, ndcg: 0 };
      continue;
    }
    output[k] = {
      recall: rows.reduce((sum, row) => sum + row[k].recall, 0) / rows.length,
      precision: rows.reduce((sum, row) => sum + row[k].precision, 0) / rows.length,
      hitRate: rows.reduce((sum, row) => sum + row[k].hitRate, 0) / rows.length,
      rr: rows.reduce((sum, row) => sum + row[k].rr, 0) / rows.length,
      ndcg: rows.reduce((sum, row) => sum + row[k].ndcg, 0) / rows.length,
    };
  }
  return output;
}

function metricTable(label: string, metrics: Record<number, MetricsAtK>): string {
  const header = `### ${label}\n\n| k | Recall@k | MRR@k / RR@k | HitRate@k | nDCG@k | Precision@k |\n|---|---:|---:|---:|---:|---:|\n`;
  const rows = [1, 3, 5, 10].map((k) => {
    const metric = metrics[k];
    return `| ${k} | ${metric.recall.toFixed(4)} | ${metric.rr.toFixed(4)} | ${metric.hitRate.toFixed(4)} | ${metric.ndcg.toFixed(4)} | ${metric.precision.toFixed(4)} |`;
  });
  return header + rows.join("\n");
}

async function main() {
  const allRows = readDataset();
  const selectedRows = allRows.filter((row) =>
    includeUnreviewed ? true : row.reviewed === true,
  );

  if (selectedRows.length > 0) {
    await connectToDatabase();
  }

  const cacheDir = path.join(process.cwd(), "eval", ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, "query-embeddings.json");
  const cache: Record<string, number[]> = fs.existsSync(cachePath)
    ? JSON.parse(fs.readFileSync(cachePath, "utf8"))
    : {};

  const embeddingLatencies: number[] = [];
  const rankingLatencies: number[] = [];
  const metricRows: Array<Record<number, MetricsAtK>> = [];
  const metricRowsByType = new Map<
    DatasetQuestionType,
    Array<Record<number, MetricsAtK>>
  >();
  const perQuestion: Array<Record<string, unknown>> = [];
  let summaryRouteCount = 0;
  let summaryCount = 0;
  let unanswerableCount = 0;
  let chunkCount = 0;
  let embeddedChunkCount = 0;

  for (const row of selectedRows) {
    if (row.type === "summary") summaryCount++;
    if (row.type === "unanswerable") unanswerableCount++;

    const book = await Book.findOne({ slug: row.book }).lean();
    if (!book) throw new Error(`Dataset book not found: ${row.book}`);
    const segments = await BookSegment.find({ bookId: book._id })
      .sort({ segmentIndex: 1 })
      .lean();
    if (segments.length === 0) {
      throw new Error(`No stored chunks found for book: ${row.book}`);
    }

    chunkCount += segments.length;
    embeddedChunkCount += segments.filter(
      (segment) => Array.isArray(segment.embedding) && segment.embedding.length > 0,
    ).length;

    let queryEmbeddingLatencies = 0;
    const embed = async (text: string): Promise<number[] | null> => {
      const key = crypto.createHash("sha256").update(text).digest("hex");
      if (cache[key]) return cache[key];

      const started = Date.now();
      const embedding = await generateQueryEmbedding(text);
      queryEmbeddingLatencies += Date.now() - started;
      if (!embedding) throw new Error(`Embedding failed for query: ${text.slice(0, 80)}`);
      cache[key] = embedding;
      fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2));
      return embedding;
    };

    const retrievalStart = Date.now();
    const retrieval = await retrieve({
      segments: segments.map((segment) => ({
        segmentIndex: segment.segmentIndex,
        pageNumber: segment.pageNumber,
        content: segment.content,
        heading: segment.heading,
        embedding: segment.embedding,
      })),
      question: row.question,
      history: row.history as RetrievalHistory,
      bookTitle: book.title,
      bookAuthor: book.author,
      embed,
    });
    const retrievalElapsed = Date.now() - retrievalStart;
    embeddingLatencies.push(queryEmbeddingLatencies);
    rankingLatencies.push(Math.max(0, retrievalElapsed - queryEmbeddingLatencies));
    if (retrieval.route === "summary") summaryRouteCount++;

    const perQuestionRecord: Record<string, unknown> = {
      id: row.id,
      book: row.book,
      type: row.type,
      question: row.question,
      reviewed: row.reviewed,
      route: retrieval.route,
      standaloneQuery: retrieval.standaloneQuery,
      evidenceRanks: {},
      relevantChunkRanks: [],
    };

    if (row.type !== "summary" && row.type !== "unanswerable") {
      const rankedContents = retrieval.results.map((result) => result.content);
      const evidenceRanks: Record<string, number | null> = {};
      for (const evidence of row.evidence) {
        const normalizedQuote = collapseSpaces(evidence.quote);
        let rank: number | null = null;
        for (let index = 0; index < rankedContents.length; index++) {
          if (collapseSpaces(rankedContents[index]).includes(normalizedQuote)) {
            rank = index + 1;
            break;
          }
        }
        evidenceRanks[evidence.quote] = rank;
      }

      const relevantChunkRanks: number[] = [];
      retrieval.results.forEach((result, index) => {
        if (
          row.evidence.some((evidence) =>
            collapseSpaces(result.content).includes(collapseSpaces(evidence.quote)),
          )
        ) {
          relevantChunkRanks.push(index + 1);
        }
      });
      perQuestionRecord.evidenceRanks = evidenceRanks;
      perQuestionRecord.relevantChunkRanks = relevantChunkRanks;

      const metrics = [1, 3, 5, 10].map((k) =>
        metricsAtK(
          {
            chunkContents: rankedContents,
            quotes: row.evidence.map((evidence) => evidence.quote),
          },
          k,
        ),
      );
      perQuestionRecord.metrics = Object.fromEntries(
        [1, 3, 5, 10].map((k, index) => [`k${k}`, metrics[index]]),
      );

      const metricsByK = Object.fromEntries(
        [1, 3, 5, 10].map((k, index) => [k, metrics[index]]),
      ) as Record<number, MetricsAtK>;
      metricRows.push(metricsByK);
      const byType = metricRowsByType.get(row.type) || [];
      byType.push(metricsByK);
      metricRowsByType.set(row.type, byType);
    }

    perQuestion.push(perQuestionRecord);
  }

  const overall = averageMetrics(
    metricRows.map((row) => row),
  );
  const byType: Record<string, Record<number, MetricsAtK>> = {};
  for (const [type, rows] of metricRowsByType.entries()) {
    byType[type] = averageMetrics(rows);
  }

  const commitHash = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const date = new Date().toISOString();
  const embeddingShare =
    chunkCount === 0 ? 0 : embeddedChunkCount / chunkCount;

  const result = {
    commitHash,
    date,
    verified: !includeUnreviewed,
    includeUnreviewed,
    selectedQuestionCount: selectedRows.length,
    metricQuestionCount: metricRows.length,
    summaryCount,
    unanswerableCount,
    summaryRouteCount,
    embeddedChunkShare: round(embeddingShare),
    latenciesMs: {
      embedding: {
        p50: round(percentile(embeddingLatencies, 50)),
        p95: round(percentile(embeddingLatencies, 95)),
      },
      ranking: {
        p50: round(percentile(rankingLatencies, 50)),
        p95: round(percentile(rankingLatencies, 95)),
      },
    },
    overall,
    byQuestionType: byType,
    perQuestion,
  };

  const resultsDir = path.join(process.cwd(), "eval", "results");
  fs.mkdirSync(resultsDir, { recursive: true });
  const timestamp = date.replace(/[:.]/g, "-");
  const jsonPath = path.join(resultsDir, `retrieval-${timestamp}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));

  const overallTable = metricTable("Overall", overall);
  const typeTables = Object.entries(byType)
    .map(([type, metrics]) => metricTable(`Type: ${type}`, metrics))
    .join("\n\n");
  const markdown = `# Retrieval Evaluation

- Commit: \`${commitHash}\`
- Date: ${date}
- Dataset: ${includeUnreviewed ? "**UNVERIFIED (includes unreviewed rows)**" : "reviewed rows only"}
- Selected questions: ${selectedRows.length}
- Retrieval metric questions: ${metricRows.length}
- Summary rows excluded from metrics: ${summaryCount}
- Unanswerable rows excluded from metrics: ${unanswerableCount}
- Questions routed to summary: ${summaryRouteCount}
- Stored chunks with embeddings: ${(embeddingShare * 100).toFixed(2)}%
- Embedding latency p50/p95 ms: ${percentile(embeddingLatencies, 50).toFixed(2)} / ${percentile(embeddingLatencies, 95).toFixed(2)}
- Ranking latency p50/p95 ms: ${percentile(rankingLatencies, 50).toFixed(2)} / ${percentile(rankingLatencies, 95).toFixed(2)}

${overallTable}

${typeTables || "_No question-type metrics available._"}

## Per-question details

JSON details: [${path.basename(jsonPath)}](./${path.basename(jsonPath)})
`;
  fs.writeFileSync(path.join(resultsDir, `retrieval-${timestamp}.md`), markdown);

  console.log(
    includeUnreviewed
      ? "UNVERIFIED: evaluation included unreviewed dataset rows."
      : "Evaluation used reviewed dataset rows only.",
  );
  console.log(`Saved ${jsonPath}`);
  console.log(
    `Recall@10: ${overall[10].recall.toFixed(4)}; MRR@10: ${overall[10].rr.toFixed(4)}`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
