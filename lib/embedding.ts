export type EmbeddingTask = "document" | "query";

export type EmbeddingRequestOptions = {
  model?: string;
  dimensions?: number;
  apiKey?: string;
};

function getApiKey(explicit?: string): string {
  const apiKey = explicit || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required");
  return apiKey;
}

export function formatEmbeddingDocument(
  documentTitle: string,
  sectionPath: string,
  content: string,
): string {
  return `title: ${documentTitle} - ${sectionPath} | text: ${content}`;
}

export function formatEmbeddingQuery(question: string): string {
  return `task: search result | query: ${question}`;
}

function splitByApproximateCharacters(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const pieces: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    pieces.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) pieces.push(remaining);
  return pieces;
}

export async function embedText(
  text: string,
  task: EmbeddingTask,
  options: EmbeddingRequestOptions = {},
): Promise<number[]> {
  const model = options.model || process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-2";
  const dimensions = options.dimensions || Number(process.env.GEMINI_EMBEDDING_DIMENSIONS || 768);
  if (![768, 3072].includes(dimensions) && !(dimensions >= 128 && dimensions <= 3072)) {
    throw new Error(`Unsupported embedding dimensions: ${dimensions}`);
  }
  const parts = splitByApproximateCharacters(text, 28000);
  if (parts.length > 1) {
    const vectors = await Promise.all(
      parts.map((part) => embedText(part, task, { ...options, model, dimensions })),
    );
    const combined = Array.from({ length: dimensions }, (_, index) => {
      const sum = vectors.reduce((total, vector) => total + (vector[index] || 0), 0);
      return sum / vectors.length;
    });
    return combined;
  }

  const formatted =
    task === "query" && model === "gemini-embedding-2"
      ? formatEmbeddingQuery(text)
      : text;
  const apiKey = getApiKey(options.apiKey);
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: `models/${model}`,
        content: { parts: [{ text: formatted }] },
        outputDimensionality: dimensions,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Embedding request failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  const values =
    data?.embedding?.values ||
    data?.embeddings?.[0]?.values;
  if (!Array.isArray(values) || values.length !== dimensions) {
    throw new Error(
      `Embedding returned ${Array.isArray(values) ? values.length : 0} values; expected ${dimensions}`,
    );
  }
  return values;
}

export async function embedTextBatch(
  texts: string[],
  task: EmbeddingTask,
  options: EmbeddingRequestOptions = {},
  batchSize = 8,
): Promise<number[][]> {
  const results: number[][] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const batchResults = await Promise.all(
          batch.map((text) => embedText(text, task, options)),
        );
        results.push(...batchResults);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(30000, 500 * 2 ** attempt)),
        );
      }
    }
    if (lastError) {
      throw lastError instanceof Error
        ? lastError
        : new Error("Embedding batch failed");
    }
  }
  return results;
}
