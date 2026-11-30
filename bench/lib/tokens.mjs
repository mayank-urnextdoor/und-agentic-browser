// Token estimator. Uses js-tiktoken (o200k_base, the GPT-4o family encoding) when available,
// otherwise falls back to ceil(chars / 4). The method is always reported next to the numbers.
// Note: neither is Claude's tokenizer; treat counts as relative sizes, not billing figures.
import { loadOptional, versionOf } from './deps.mjs';

let enc = null;
let method = 'chars/4 estimate (js-tiktoken not found)';

export async function initTokenizer() {
  const found = await loadOptional('js-tiktoken');
  if (found) {
    const m = found.mod.getEncoding ? found.mod : found.mod.default;
    try {
      enc = m.getEncoding('o200k_base');
      method = `js-tiktoken ${versionOf('js-tiktoken') ?? ''} o200k_base`.replace(/\s+/g, ' ');
    } catch {
      enc = null;
    }
  }
  return method;
}

export function countTokens(text) {
  if (!text) return 0;
  if (enc) {
    try { return enc.encode(text, 'all').length; } catch { /* fall back */ }
  }
  return Math.ceil(text.length / 4);
}

export const tokenMethod = () => method;
