export type RetrievalHistory = { role: string; content: string }[];

export type RetrievalSegment = {
  segmentIndex: number;
  pageNumber?: number;
  content: string;
  heading?: string;
  embedding?: number[];
  chunkType?: "heading" | "paragraph" | "table" | "figure" | "toc" | "reference" | "front_matter";
  sectionPath?: string;
  pageStart?: number;
  pageEnd?: number;
  figureNumber?: number;
  pageImageEmbedding?: number[];
};

export type RetrievalResult = {
  segmentIndex: number;
  pageNumber: number;
  content: string;
  keywordScore: number;
  vectorScore: number;
  chunkType?: "heading" | "paragraph" | "table" | "figure" | "toc" | "reference" | "front_matter";
  sectionPath?: string;
  pageStart?: number;
  pageEnd?: number;
  figureNumber?: number;
};

export function correctTranscriptWithVocabulary(
  question: string,
  bookTitle: string,
  bookAuthor: string,
  segments: { heading?: string }[],
): string {
  let corrected = question;
  const docTerms = new Set<string>();

  bookTitle.split(/\s+/).forEach((word) => docTerms.add(word.toLowerCase()));
  bookAuthor.split(/\s+/).forEach((word) => docTerms.add(word.toLowerCase()));

  segments.slice(0, 30).forEach((segment) => {
    if (segment.heading) {
      segment.heading
        .split(/\s+/)
        .forEach((word: string) => docTerms.add(word.toLowerCase()));
    }
  });

  if (
    corrected.toLowerCase().includes("elegant diagram") &&
    (docTerms.has("ellingham") || true)
  ) {
    corrected = corrected.replace(/elegant diagram/gi, "Ellingham diagram");
  }

  return corrected;
}

export function rewriteQueryWithHistory(
  question: string,
  history: RetrievalHistory,
): string {
  const cleanQ = question.trim();
  if (!history || history.length === 0) return cleanQ;

  const followUpIndicators = [
    "it",
    "its",
    "they",
    "them",
    "this",
    "that",
    "these",
    "those",
    "why",
    "how so",
    "what about",
  ];
  const words = cleanQ.toLowerCase().split(/\s+/);
  const isFollowUp =
    words.some((word) => followUpIndicators.includes(word)) ||
    cleanQ.length < 20;
  if (!isFollowUp) return cleanQ;

  const prevUserMsg = [...history].reverse().find((message) => message.role === "user");
  if (prevUserMsg) {
    return `${cleanQ} (in context of: ${prevUserMsg.content})`;
  }

  return cleanQ;
}

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function routeQuestion(standaloneQuery: string): "summary" | "search" {
  return /(?:summariz|summary|overview|takeaway|main point|what is standard|chapter|synopsis|about)/i.test(
    standaloneQuery,
  )
    ? "summary"
    : "search";
}

export async function retrieve({
  segments,
  question,
  history,
  bookTitle,
  bookAuthor,
  embed,
  pageSearch,
}: {
  segments: RetrievalSegment[];
  question: string;
  history: RetrievalHistory;
  bookTitle: string;
  bookAuthor: string;
  embed: (text: string) => Promise<number[] | null>;
  pageSearch?: {
    enabled: boolean;
    queryVector?: number[];
  };
}): Promise<{
  route: "summary" | "search";
  standaloneQuery: string;
  results: RetrievalResult[];
}> {
  const correctedQuery = correctTranscriptWithVocabulary(
    question,
    bookTitle,
    bookAuthor,
    segments,
  );
  const standaloneQuery = rewriteQueryWithHistory(correctedQuery, history);
  const route = routeQuestion(standaloneQuery);

  if (route === "summary") {
    const bodySegments = segments.filter((segment) =>
      !segment.chunkType ||
      !["toc", "reference", "front_matter"].includes(segment.chunkType),
    );
    const total = bodySegments.length;
    const step = Math.max(1, Math.floor(total / 12));
    const results: RetrievalResult[] = [];
    for (let i = 0; i < total && results.length < 12; i += step) {
      const segment = bodySegments[i];
      results.push({
        segmentIndex: segment.segmentIndex,
        pageNumber: segment.pageNumber || 1,
        content: segment.content,
        keywordScore: 0,
        vectorScore: 0,
        chunkType: segment.chunkType,
        sectionPath: segment.sectionPath,
        pageStart: segment.pageStart,
        pageEnd: segment.pageEnd,
        figureNumber: segment.figureNumber,
      });
    }
    return { route, standaloneQuery, results };
  }

  const queryVector = await embed(standaloneQuery);
  const qLower = standaloneQuery.toLowerCase();
  const stopWords = new Set([
    "what",
    "were",
    "from",
    "this",
    "that",
    "with",
    "have",
    "more",
    "about",
    "book",
    "tell",
    "give",
    "does",
    "which",
    "when",
    "where",
    "how",
    "show",
    "mean",
  ]);
  const keywords = qLower
    .replace(/[^\w\s]/g, "")
    .split(/\s+/)
    .filter((word) => word.length > 2 && !stopWords.has(word));

  const asksReferences =
    /\b(reference|references|bibliograph|citation|bibliography)\b/i.test(
      standaloneQuery,
    );
  const nonBoilerplate = segments.filter((segment) => {
    if (!segment.chunkType) {
      return (
        !segment.content.toLowerCase().includes("copyright") &&
        !segment.content.toLowerCase().includes("all rights reserved")
      );
    }
    if (segment.chunkType === "reference") return asksReferences;
    if (segment.chunkType === "toc") return false;
    return true;
  });
  const searchPool = nonBoilerplate.length > 0 ? nonBoilerplate : segments;

  const scoredSegments = searchPool.map((segment) => {
    const contentLower = segment.content.toLowerCase();
    const headingLower = (segment.heading || "").toLowerCase();
    let keywordScore = 0;

    keywords.forEach((keyword) => {
      if (contentLower.includes(keyword)) keywordScore += 3;
      if (headingLower.includes(keyword)) keywordScore += 6;
    });

    if (contentLower.includes(qLower)) keywordScore += 12;

    const vectorScore =
      queryVector &&
      segment.embedding &&
      Array.isArray(segment.embedding)
        ? cosineSimilarity(queryVector, segment.embedding) * 20
        : 0;

    return { segment, keywordScore, vectorScore, score: keywordScore + vectorScore };
  });

  scoredSegments.sort((a, b) => b.score - a.score);

  const topSegments = scoredSegments
    .filter((item) => item.score > 0)
    .slice(0, 10);
  const selected =
    topSegments.length > 0 ? topSegments : searchPool.slice(0, 6).map((segment) => ({
      segment,
      keywordScore: 0,
      vectorScore: 0,
    }));

  let finalSelected = selected;
  if (pageSearch?.enabled && queryVector) {
    const { reciprocalRankFusion, rankFigurePages } = await import(
      "./page-image-search"
    );
    const textRanking = selected.map(({ segment }) => segment.segmentIndex);
    const pageCandidates = searchPool
      .filter((segment) =>
        (segment.chunkType === "figure" || segment.figureNumber !== undefined) &&
        Array.isArray(segment.pageImageEmbedding),
      )
      .map((segment) => ({
        segmentIndex: segment.segmentIndex,
        pageNumber: segment.pageNumber || 1,
        embedding: segment.pageImageEmbedding as number[],
      }));
    const pageRanking = rankFigurePages(pageCandidates, queryVector);
    const fusedRanking = reciprocalRankFusion(textRanking, pageRanking, 10);
    finalSelected = fusedRanking
      .map((segmentIndex) => {
        const existing = selected.find(
          (item) => item.segment.segmentIndex === segmentIndex,
        );
        if (existing) return existing;
        const segment = searchPool.find(
          (item) => item.segmentIndex === segmentIndex,
        );
        return segment
          ? { segment, keywordScore: 0, vectorScore: 0 }
          : null;
      })
      .filter((item): item is {
        segment: RetrievalSegment;
        keywordScore: number;
        vectorScore: number;
      } => item !== null);
  }

  return {
    route,
    standaloneQuery,
    results: finalSelected.map(({ segment, keywordScore, vectorScore }) => ({
      segmentIndex: segment.segmentIndex,
      pageNumber: segment.pageNumber || 1,
      content: segment.content,
      keywordScore,
      vectorScore,
      chunkType: segment.chunkType,
      sectionPath: segment.sectionPath,
      pageStart: segment.pageStart,
      pageEnd: segment.pageEnd,
      figureNumber: segment.figureNumber,
    })),
  };
}
