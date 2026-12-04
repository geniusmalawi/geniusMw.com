export type EmbeddingTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export async function embedTexts(
  texts: string[],
  taskType: EmbeddingTask,
  apiKey: string,
  model: string,
  dimensions = 768,
) {
  if (!apiKey) throw new Error("The Gemini API key is not configured for library embeddings.");
  const allEmbeddings: number[][] = [];
  for (let offset = 0; offset < texts.length; offset += 100) {
    const batch = texts.slice(offset, offset + 100);
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requests: batch.map((text) => ({
            model: `models/${model}`,
            content: { parts: [{ text }] },
            taskType,
            outputDimensionality: dimensions,
          })),
        }),
      },
    );
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(`Library embedding request failed: ${payload.error?.message || response.status}`);
    }
    const embeddings = payload.embeddings?.map((item: { values?: number[] }) => item.values || []);
    if (!Array.isArray(embeddings) || embeddings.length !== batch.length ||
      embeddings.some((vector: number[]) => vector.length !== dimensions)) {
      throw new Error("The embedding service returned vectors with an unexpected size.");
    }
    allEmbeddings.push(...embeddings);
  }
  return allEmbeddings;
}

export function toVectorLiteral(vector: number[], dimensions = 768) {
  if (vector.length !== dimensions || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("A document embedding is invalid.");
  }
  return `[${vector.join(",")}]`;
}
