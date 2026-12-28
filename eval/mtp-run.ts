import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import mongoose from "mongoose";
import { connectToDatabase } from "../database/mongoose";
import Book from "../database/models/book.model";
import BookSegment from "../database/models/book-segment.model";
import { retrieve } from "../lib/retrieval";

type QuoteEvidenceFact = { any_of: string[]; figure?: never; page?: never };
type FigureEvidenceFact = {
  figure: number;
  page: number;
  any_of: string[];
};
type EvidenceFact = QuoteEvidenceFact | FigureEvidenceFact;
type DatasetRow = {
  id: string;
  type: "text" | "table" | "graph";
  question: string;
  history: { role: string; content: string }[];
  evidence: EvidenceFact[];
  reviewed: boolean;
};

type Metrics = {
  recall: number;
  precision: number;
  hitRate: number;
  mrr: number;
  ndcg: number;
};

function collapse(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

type RankedChunk = {
  content: string;
  chunkType?: string;
  pageStart?: number;
  pageEnd?: number;
  figureNumber?: number;
};

function factFound(chunk: RankedChunk, fact: EvidenceFact): boolean {
  const content = collapse(chunk.content);
  const containsValue = fact.any_of.some((quote) =>
    content.includes(collapse(quote)),
  );
  if ("figure" in fact && typeof fact.figure === "number" && typeof fact.page === "number") {
    const start = chunk.pageStart;
    const end = chunk.pageEnd ?? start;
    const coversPage =
      start !== undefined &&
      end !== undefined &&
      start <= fact.page &&
      end >= fact.page;
    return (
      chunk.chunkType === "figure" &&
      chunk.figureNumber === fact.figure &&
      coversPage &&
      containsValue
    );
  }
  return containsValue;
}

function metricsAtK(
  chunks: RankedChunk[],
  evidence: EvidenceFact[],
  k: number,
): Metrics {
  const top = chunks.slice(0, k);
  const foundFacts = new Set<number>();
  let dcg = 0;
  let firstRelevantRank: number | null = null;
  let relevantChunks = 0;

  top.forEach((chunk, index) => {
    const rank = index + 1;
    const matchesEvidenceFact = evidence.some((fact) => factFound(chunk, fact));
    if (matchesEvidenceFact) {
      relevantChunks++;
    }

    const newlyFound = evidence
      .map((fact, factIndex) => ({ fact, factIndex }))
      .filter(({ fact, factIndex }) =>
        !foundFacts.has(factIndex) && factFound(chunk, fact),
      );

    if (newlyFound.length > 0) {
      dcg += 1 / Math.log2(rank + 1);
      if (firstRelevantRank === null) firstRelevantRank = rank;
      newlyFound.forEach(({ factIndex }) => foundFacts.add(factIndex));
    }
  });

  let idealDcg = 0;
  for (let rank = 1; rank <= Math.min(evidence.length, k); rank++) {
    idealDcg += 1 / Math.log2(rank + 1);
  }

  return {
    recall: evidence.length === 0 ? 0 : foundFacts.size / evidence.length,
    precision: k === 0 ? 0 : relevantChunks / k,
    hitRate: firstRelevantRank === null ? 0 : 1,
    mrr: firstRelevantRank === null ? 0 : 1 / firstRelevantRank,
    ndcg: idealDcg === 0 ? 0 : dcg / idealDcg,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function queryEmbedding(text: string): Promise<number[]> {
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
    throw new Error(`Query embedding failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  const values = data?.embedding?.values;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("Query embedding returned no vector");
  }
  return values;
}

function value(value: number): string {
  return value.toFixed(4);
}

async function main() {
  const args = process.argv.slice(2);
  const bookArgIndex = args.indexOf("--book");
  const slug = bookArgIndex >= 0 ? args[bookArgIndex + 1] : undefined;
  const versionArgIndex = args.indexOf("--version");
  const ingestionVersion = versionArgIndex >= 0
    ? Number(args[versionArgIndex + 1])
    : 1;
  if (!Number.isInteger(ingestionVersion) || ingestionVersion < 1) {
    throw new Error("--version must be a positive integer");
  }
  const keywordOnly = args.includes("--keyword-only");
  if (!slug) throw new Error("Usage: npx tsx --env-file=.env.local eval/mtp-run.ts --book <slug> [--keyword-only] [--version <number>]");

  const datasetPath = path.join(process.cwd(), "eval", "mtp_eval_dataset.jsonl");
  if (!fs.existsSync(datasetPath)) {
    throw new Error(`Dataset not found: ${datasetPath}`);
  }
  const rows = fs.readFileSync(datasetPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as DatasetRow);

  await connectToDatabase();
  const book = await Book.findOne({ slug }).lean();
  if (!book) throw new Error(`Book not found: ${slug}`);
  const segments = await BookSegment.find({
    bookId: book._id,
    $or: [
      { ingestionVersion },
      ...(ingestionVersion === 1
        ? [{ ingestionVersion: { $exists: false } }]
        : []),
    ],
  })
    .sort({ segmentIndex: 1 })
    .lean();
  if (segments.length === 0) throw new Error(`Book has no stored chunks: ${slug}`);

  const embeddedChunks = segments.filter(
    (segment) => Array.isArray(segment.embedding) && segment.embedding.length > 0,
  ).length;
  const embeddedChunkCount = embeddedChunks;

  const cacheDir = path.join(process.cwd(), "eval", ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, "mtp-query-embeddings.json");
  const cache: Record<string, number[]> = fs.existsSync(cachePath)
    ? JSON.parse(fs.readFileSync(cachePath, "utf8"))
    : {};

  const embeddingLatencies: number[] = [];
  const rankingLatencies: number[] = [];
  const allMetricRows: Record<string, Metrics[]> = {
    all: [], "text+table": [], text: [], table: [], graph: [],
  };
  const perQuestion: Record<string, unknown>[] = [];
  let summaryRouteCount = 0;

  for (const row of rows) {
    let queryLatency = 0;
    const embed = async (text: string): Promise<number[] | null> => {
      if (keywordOnly) return null;
      const key = crypto.createHash("sha256").update(text).digest("hex");
      if (cache[key]) return cache[key];
      const started = Date.now();
      const embedding = await queryEmbedding(text);
      queryLatency += Date.now() - started;
      cache[key] = embedding;
      fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2));
      return embedding;
    };

    const rankingStarted = Date.now();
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
    const rankingLatency = Date.now() - rankingStarted - queryLatency;
    embeddingLatencies.push(queryLatency);
    rankingLatencies.push(Math.max(0, rankingLatency));
    if (retrieval.route === "summary") summaryRouteCount++;

    const chunkContents: RankedChunk[] = retrieval.results.map((result) => ({
      content: result.content,
      chunkType: result.chunkType,
      pageStart: result.pageStart,
      pageEnd: result.pageEnd,
      figureNumber: result.figureNumber,
    }));
    const ranks: Record<string, number | null> = {};
    row.evidence.forEach((fact, factIndex) => {
      let rank: number | null = null;
      chunkContents.forEach((chunk, index) => {
        if (rank === null && factFound(chunk, fact)) rank = index + 1;
      });
      ranks[`fact_${factIndex + 1}`] = rank;
    });

    const metricsByK = {} as Record<number, Metrics>;
    for (const k of [1, 3, 5, 10]) {
      metricsByK[k] = metricsAtK(chunkContents, row.evidence, k);
    }

    perQuestion.push({
      id: row.id,
      type: row.type,
      question: row.question,
      reviewed: row.reviewed,
      route: retrieval.route,
      standaloneQuery: retrieval.standaloneQuery,
      factRanks: ranks,
      metricsByK,
    });

    allMetricRows.all.push(metricsByK[10]);
    allMetricRows[row.type].push(metricsByK[10]);
    if (row.type === "text" || row.type === "table") {
      allMetricRows["text+table"].push(metricsByK[10]);
    }
  }

  function aggregate(rows: Metrics[]) {
    const aggregateByK = {} as Record<number, Metrics>;
    for (const k of [1, 3, 5, 10]) {
      const byQuestion = rows.length === 0
        ? []
        : perQuestion
            .filter((row) => {
              if (rows === allMetricRows.all) return true;
              if (rows === allMetricRows["text+table"]) return row.type === "text" || row.type === "table";
              if (rows === allMetricRows.text) return row.type === "text";
              if (rows === allMetricRows.table) return row.type === "table";
              if (rows === allMetricRows.graph) return row.type === "graph";
              return false;
            })
            .map((row) => (row.metricsByK as Record<number, Metrics>)[k]);
      const count = byQuestion.length;
      aggregateByK[k] = count === 0
        ? { recall: 0, precision: 0, hitRate: 0, mrr: 0, ndcg: 0 }
        : {
            recall: byQuestion.reduce((sum, metric) => sum + metric.recall, 0) / count,
            precision: byQuestion.reduce((sum, metric) => sum + metric.precision, 0) / count,
            hitRate: byQuestion.reduce((sum, metric) => sum + metric.hitRate, 0) / count,
            mrr: byQuestion.reduce((sum, metric) => sum + metric.mrr, 0) / count,
            ndcg: byQuestion.reduce((sum, metric) => sum + metric.ndcg, 0) / count,
          };
    }
    return aggregateByK;
  }

  const overall = aggregate(allMetricRows.all);
  const textTable = aggregate(allMetricRows["text+table"]);
  const text = aggregate(allMetricRows.text);
  const table = aggregate(allMetricRows.table);
  const graph = aggregate(allMetricRows.graph);

  const commitHash = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const date = new Date().toISOString();
  const unreviewed = rows.some((row) => row.reviewed !== true);
  const resultsDir = path.join(process.cwd(), "eval", "results");
  fs.mkdirSync(resultsDir, { recursive: true });
  const timestamp = date.replace(/[:.]/g, "-");
  const mode = keywordOnly ? "keyword-only" : "embeddings";
  const jsonPath = path.join(resultsDir, `mtp-${mode}-${timestamp}.json`);

  const result = {
    commitHash,
    date,
    mode,
    label: unreviewed ? "unreviewed" : "reviewed",
    book: { slug, title: book.title },
    chunkCount: segments.length,
    embeddedChunkCount,
    embeddedChunkShare: segments.length === 0 ? 0 : embeddedChunkCount / segments.length,
    summaryRouteCount,
    latenciesMs: {
      embedding: { p50: percentile(embeddingLatencies, 50), p95: percentile(embeddingLatencies, 95) },
      ranking: { p50: percentile(rankingLatencies, 50), p95: percentile(rankingLatencies, 95) },
    },
    overall,
    textTable,
    text,
    table,
    graph,
    perQuestion,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));

  function tableFor(label: string, metrics: Record<number, Metrics>): string {
    const header = `### ${label}\n\n| k | Recall@k | Precision@k | HitRate@k | MRR@k | nDCG@k |\n|---|---:|---:|---:|---:|---:|\n`;
    const body = [1, 3, 5, 10].map((k) =>
      `| ${k} | ${value(metrics[k].recall)} | ${value(metrics[k].precision)} | ${value(metrics[k].hitRate)} | ${value(metrics[k].mrr)} | ${value(metrics[k].ndcg)} |`,
    ).join("\n");
    return `${header}${body}`;
  }

  const mdPath = jsonPath.replace(/\.json$/, ".md");
  const md = `# PDF Sync Retrieval Evaluation

- Commit: \`${commitHash}\`
- Date: ${date}
- Mode: ${mode}
- Label: **${unreviewed ? "UNREVIEWED" : "reviewed"}**
- Book: ${book.title} (\`${slug}\`)
- Chunks: ${segments.length}
- Chunks with embeddings: ${embeddedChunkCount} / ${segments.length}
- Summary-routed questions: ${summaryRouteCount}
- Embedding p50/p95 ms: ${percentile(embeddingLatencies, 50)} / ${percentile(embeddingLatencies, 95)}
- Ranking p50/p95 ms: ${percentile(rankingLatencies, 50)} / ${percentile(rankingLatencies, 95)}

${tableFor("Overall", overall)}

${tableFor("Text + table", textTable)}

${tableFor("Text", text)}

${tableFor("Table", table)}

${tableFor("Graph", graph)}
`;
  fs.writeFileSync(mdPath, md);
  console.log(`${mode} evaluation complete: ${jsonPath}`);
  console.log(`Recall@10: ${value(overall[10].recall)}; MRR@10: ${value(overall[10].mrr)}`);
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
