export type MetricRow = {
  chunkContents: string[];
  quotes: string[];
};

export type MetricsAtK = {
  recall: number;
  precision: number;
  hitRate: number;
  rr: number;
  ndcg: number;
};

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function isRelevant(chunk: string, quote: string): boolean {
  return normalizeText(chunk).includes(normalizeText(quote));
}

export function metricsAtK(row: MetricRow, k: number): MetricsAtK {
  const limit = Math.max(0, k);
  const topChunks = row.chunkContents.slice(0, limit);
  const distinctQuotes = Array.from(
    new Set(row.quotes.map(normalizeText).filter((quote) => quote.length > 0)),
  );

  const foundQuotes = new Set<string>();
  let dcg = 0;
  let firstRelevantRank = 0;
  let relevantChunks = 0;

  topChunks.forEach((chunk, index) => {
    const rank = index + 1;
    const matchesQuote = distinctQuotes.some((quote) => isRelevant(chunk, quote));
    if (matchesQuote) {
      relevantChunks++;
    }

    const newlyFound = distinctQuotes.filter(
      (quote) => !foundQuotes.has(quote) && isRelevant(chunk, quote),
    );
    if (newlyFound.length > 0) {
      dcg += 1 / Math.log2(rank + 1);
      if (firstRelevantRank === 0) firstRelevantRank = rank;
      newlyFound.forEach((quote) => foundQuotes.add(quote));
    }
  });

  const idealRelevantCount = Math.min(distinctQuotes.length, limit);
  let idealDcg = 0;
  for (let rank = 1; rank <= idealRelevantCount; rank++) {
    idealDcg += 1 / Math.log2(rank + 1);
  }

  return {
    recall: distinctQuotes.length === 0 ? 0 : foundQuotes.size / distinctQuotes.length,
    precision: limit === 0 ? 0 : relevantChunks / limit,
    hitRate: firstRelevantRank > 0 ? 1 : 0,
    rr: firstRelevantRank > 0 ? 1 / firstRelevantRank : 0,
    ndcg: idealDcg === 0 ? 0 : dcg / idealDcg,
  };
}
