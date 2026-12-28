import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import mongoose from "mongoose";
import { connectToDatabase } from "../database/mongoose";
import Book from "../database/models/book.model";
import BookSegment from "../database/models/book-segment.model";
import { retrieve } from "../lib/retrieval";
import ExtractedBlock from "../database/models/extracted-block.model";
import {
  chunkPdfjsPages,
  chunkMarkdownBlocks,
  chunkStructureAware,
  type ChunkVariant,
} from "../lib/structure-chunking";
import { extractPdfPageText } from "../lib/layout-extraction";
import { embedText, embedTextBatch, formatEmbeddingDocument } from "../lib/embedding";
import { CURRENT_EMBEDDING, storedEmbeddingConfig } from "../lib/embedding-config";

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


function value(value: number): string {
  return value.toFixed(4);
}

async function main() {
  const args = process.argv.slice(2);
  const bookArgIndex = args.indexOf("--book");
  const slug = bookArgIndex >= 0 ? args[bookArgIndex + 1] : undefined;
  const versionArgIndex = args.indexOf("--version");
  const requestedVersion = versionArgIndex >= 0 ? Number(args[versionArgIndex + 1]) : undefined;
  if (requestedVersion !== undefined && (!Number.isInteger(requestedVersion) || requestedVersion < 1)) {
    throw new Error("--version must be a positive integer");
  }
  const keywordOnly = args.includes("--keyword-only");
  if (args.includes("--page-search")) {
    throw new Error("--page-search is disabled until page-image search (Phase 5) is finished");
  }
  const chunkVariantArgIndex = args.indexOf("--chunk-variant");
  const chunkVariant =
    chunkVariantArgIndex >= 0
      ? args[chunkVariantArgIndex + 1] as ChunkVariant
      : undefined;
  if (chunkVariant && !["pdfjs-350", "markdown-350", "structure-aware"].includes(chunkVariant)) {
    throw new Error("--chunk-variant must be pdfjs-350, markdown-350, or structure-aware");
  }
  const modelArgIndex = args.indexOf("--embedding-model");
  const requestedModel = modelArgIndex >= 0 ? args[modelArgIndex + 1] : undefined;
  const dimensionsArgIndex = args.indexOf("--dimensions");
  const requestedDimensions =
    dimensionsArgIndex >= 0 ? Number(args[dimensionsArgIndex + 1]) : undefined;
  if (requestedDimensions !== undefined && ![768, 3072].includes(requestedDimensions)) {
    throw new Error("--dimensions must be 768 or 3072");
  }
  if (!slug) throw new Error("Usage: npx tsx --env-file=.env.local eval/mtp-run.ts --book <slug> [--keyword-only] [--version <number>] [--chunk-variant <variant>] [--embedding-model <model>] [--dimensions <768|3072>]");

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
  const ingestionVersion = requestedVersion ?? book.activeIngestionVersion ?? 1;
  const storedSegments = await BookSegment.find({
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
  if (storedSegments.length === 0) throw new Error(`Book has no stored chunks: ${slug}`);

  let segments = storedSegments;
  if (chunkVariant) {
    if (chunkVariant === "pdfjs-350") {
      const response = await fetch(book.fileURL);
      if (!response.ok) {
        throw new Error(`Could not read stored PDF: HTTP ${response.status}`);
      }
      const pages = await extractPdfPageText(new Uint8Array(await response.arrayBuffer()));
      segments = chunkPdfjsPages(
        pages.map((page) => ({ pageNum: page.page, text: page.text })),
      ).map((chunk) => ({
        ...chunk,
        _id: undefined,
        bookId: book._id,
        clerkId: book.clerkId,
      })) as typeof storedSegments;
    } else {
      const extractedBlocks = await ExtractedBlock.find({
        bookId: book._id,
        ingestionVersion,
      }).sort({ page: 1, _id: 1 }).lean();
      if (extractedBlocks.length === 0) {
        throw new Error(
          `No extracted blocks for version ${ingestionVersion}; cannot build ${chunkVariant} chunks. Pass --version for a layout-ingested version.`,
        );
      }
      const blocks = extractedBlocks.map((block) => ({
        type: block.type,
        page: block.page,
        sectionPath: block.sectionPath || "",
        figureNumber: block.figureNumber,
        caption: block.caption,
        markdown: block.markdown,
        validated: block.validated,
        validationWarnings: block.validationWarnings || [],
      }));
      const chunks =
        chunkVariant === "structure-aware"
          ? await chunkStructureAware(blocks)
          : chunkMarkdownBlocks(blocks);
      segments = chunks.map((chunk) => ({
        ...chunk,
        _id: undefined,
        bookId: book._id,
        clerkId: book.clerkId,
        content: chunk.text,
      })) as unknown as typeof storedSegments;
    }
    if (chunkVariant === "pdfjs-350") {
      segments = segments.map((segment) => ({
        ...segment,
        content: segment.content ?? (segment as unknown as { text: string }).text,
      })) as typeof storedSegments;
    }
  }

  // Rebuilt chunks have no vectors yet: embed them here, without writing to the database.
  let embeddingModel = requestedModel ?? CURRENT_EMBEDDING.model;
  let embeddingDimensions = requestedDimensions ?? CURRENT_EMBEDDING.dimensions;
  if (!keywordOnly) {
    if (chunkVariant) {
      const vectors = await embedTextBatch(
        segments.map((segment) =>
          embeddingModel === "gemini-embedding-2"
            ? formatEmbeddingDocument(book.title, segment.sectionPath || "", segment.content)
            : segment.content,
        ),
        "document",
        { model: embeddingModel, dimensions: embeddingDimensions },
      );
      segments = segments.map((segment, index) =>
        Object.assign(segment, { embedding: vectors[index], embeddingModel }),
      );
    } else {
      const stored = storedEmbeddingConfig(segments);
      if (!stored) throw new Error("Stored chunks have no embeddings. Use --keyword-only or re-ingest.");
      if (
        (requestedModel && requestedModel !== stored.model) ||
        (requestedDimensions && requestedDimensions !== stored.dimensions)
      ) {
        throw new Error(
          `Stored chunks are ${stored.model}/${stored.dimensions}; queries cannot use a different model or size.`,
        );
      }
      embeddingModel = stored.model;
      embeddingDimensions = stored.dimensions;
    }
    const missing = segments.filter((segment) => !segment.embedding?.length).length;
    if (missing > 0) throw new Error(`${missing} chunks have no embedding`);
  }

  const embeddedChunkCount = segments.filter(
    (segment) => Array.isArray(segment.embedding) && segment.embedding.length > 0,
  ).length;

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
      const key = crypto
        .createHash("sha256")
        .update(`v2:${embeddingModel}:${embeddingDimensions}:${text}`)
        .digest("hex");
      if (cache[key]) return cache[key];
      const started = Date.now();
      const embedding = await embedText(text, "query", {
        model: embeddingModel,
        dimensions: embeddingDimensions,
      });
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
    chunkVariant: chunkVariant || "stored",
    ingestionVersion,
    embeddingModel: keywordOnly ? null : embeddingModel,
    embeddingDimensions: keywordOnly ? null : embeddingDimensions,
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
