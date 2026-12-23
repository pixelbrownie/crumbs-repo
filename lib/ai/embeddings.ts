import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODELS = ['text-embedding-004', 'gemini-embedding-001'] as const;
export const CRUMB_EMBEDDING_DIM = 768;

export function buildCrumbEmbeddingText(fields: {
  title?: string | null;
  category?: string | null;
  item_type?: string | null;
  brand?: string | null;
  colors?: string[] | null;
  aesthetic?: string[] | null;
  tags?: string[] | null;
  source_domain?: string | null;
}): string {
  const parts = [
    fields.title,
    fields.item_type,
    fields.category,
    fields.brand,
    fields.source_domain,
    ...(fields.colors || []),
    ...(fields.aesthetic || []),
    ...(fields.tags || []),
  ]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean);

  return parts.join(' ').slice(0, 2000);
}

/**
 * Generates a 768-dimensional semantic embedding via Google Gemini API.
 * Returns null gracefully if GEMINI_API_KEY is missing or embedding fails.
 */
export async function generateEmbedding(
  text: string,
  taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY' = 'RETRIEVAL_DOCUMENT'
): Promise<number[] | null> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const clean = text.trim();
  if (!apiKey || !clean) return null;

  const genAI = new GoogleGenAI({ apiKey });

  for (const model of EMBEDDING_MODELS) {
    try {
      const response = await genAI.models.embedContent({
        model,
        contents: clean,
        config: {
          taskType,
          outputDimensionality: CRUMB_EMBEDDING_DIM,
        },
      });

      const values = response.embeddings?.[0]?.values;
      if (Array.isArray(values) && values.length === CRUMB_EMBEDDING_DIM) {
        return values;
      }
    } catch {
      // Try next embedding model
    }
  }

  return null;
}

export function formatVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`;
}
