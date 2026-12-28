export type EmbeddingConfig = { model: string; dimensions: number };

// Used for every newly ingested book.
export const CURRENT_EMBEDDING: EmbeddingConfig = {
  model: "gemini-embedding-2",
  dimensions: 768,
};

// Vectors saved before versioning carry no model name. They all came from this model.
export const LEGACY_EMBEDDING_MODEL = "gemini-embedding-001";

type StoredVector = {
  segmentIndex: number;
  embedding?: number[];
  embeddingModel?: string;
};

/**
 * Reads the embedding model and size from the stored chunks themselves, so queries
 * always use the same vector space. Returns null when no chunk has a vector.
 * Throws when the chunks disagree with each other.
 */
export function storedEmbeddingConfig(segments: StoredVector[]): EmbeddingConfig | null {
  let config: EmbeddingConfig | null = null;
  for (const segment of segments) {
    if (!segment.embedding || segment.embedding.length === 0) continue;
    const found = {
      model: segment.embeddingModel || LEGACY_EMBEDDING_MODEL,
      dimensions: segment.embedding.length,
    };
    if (!config) {
      config = found;
    } else if (found.model !== config.model || found.dimensions !== config.dimensions) {
      throw new Error(
        `Mixed embeddings: chunk ${segment.segmentIndex} is ${found.model}/${found.dimensions}, others are ${config.model}/${config.dimensions}`,
      );
    }
  }
  return config;
}
