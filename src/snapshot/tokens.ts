/**
 * Token estimate used throughout the project. We deliberately use a transparent,
 * model-agnostic heuristic (≈ 4 characters per token, the usual rule of thumb for
 * English text with BPE tokenizers) instead of shipping a specific tokenizer.
 * Treat the numbers as estimates; they are labelled `~` in all human-facing output.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
