export type PageImageCandidate = {
  segmentIndex: number;
  pageNumber: number;
  embedding: number[];
};

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length || vecA.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < vecA.length; index++) {
    dot += vecA[index] * vecB[index];
    normA += vecA[index] * vecA[index];
    normB += vecB[index] * vecB[index];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function reciprocalRankFusion(
  textRanking: number[],
  pageRanking: number[],
  limit = 10,
  rrfK = 60,
): number[] {
  const scores = new Map<number, number>();
  textRanking.forEach((segmentIndex, rank) => {
    scores.set(
      segmentIndex,
      (scores.get(segmentIndex) || 0) + 1 / (rrfK + rank + 1),
    );
  });
  pageRanking.forEach((segmentIndex, rank) => {
    scores.set(
      segmentIndex,
      (scores.get(segmentIndex) || 0) + 1 / (rrfK + rank + 1),
    );
  });
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([segmentIndex]) => segmentIndex);
}

export function rankFigurePages(
  candidates: PageImageCandidate[],
  queryEmbedding: number[],
): number[] {
  return candidates
    .map((candidate) => ({
      segmentIndex: candidate.segmentIndex,
      score: cosineSimilarity(queryEmbedding, candidate.embedding),
    }))
    .sort((a, b) => b.score - a.score)
    .map((candidate) => candidate.segmentIndex);
}
