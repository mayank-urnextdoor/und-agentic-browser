/**
 * Secret redaction for anything that leaves the engine: snapshots, text, markdown,
 * HTML content and audit entries. Field-level secrets (password / OTP / card inputs)
 * are already stripped in the page agent; this module catches secrets that appear as
 * plain text (e.g. a card number echoed on a confirmation page, an OTP in a message).
 */

export const REDACTED = '[REDACTED]';

function luhnValid(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

// 13-19 digits, optionally grouped by single spaces or dashes.
const CARD_RE = /\b\d(?:[ -]?\d){12,18}\b/g;
// "code: 123456", "OTP is 4821", "verification code 99812" ...
const OTP_RE = /\b(otp|one[- ]time (?:pass(?:word|code)|code)|passcode|verification code|security code|auth(?:entication)? code|2fa code|login code|pin)\b([^\d\n]{0,24})(\d{4,8})\b/gi;

export interface RedactionResult {
  text: string;
  count: number;
}

/** Redact card numbers (Luhn-valid) and OTP-like codes from free text. */
export function redactText(input: string): RedactionResult {
  let count = 0;
  let text = input.replace(CARD_RE, (m) => {
    const digits = m.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnValid(digits) || /^(\d)\1+$/.test(digits)) return m;
    count++;
    return `${REDACTED}:card`;
  });
  text = text.replace(OTP_RE, (_m, label: string, mid: string) => {
    count++;
    return `${label}${mid}${REDACTED}:code`;
  });
  return { text, count };
}

/** Convenience wrapper returning only the text. */
export function redact(input: string): string {
  return redactText(input).text;
}

const SECRET_INPUT_RE = /<input\b[^>]*>/gi;
const SECRET_TYPE_RE = /\btype\s*=\s*["']?password\b|\bautocomplete\s*=\s*["']?[^"'>]*\b(one-time-code|cc-number|cc-csc|cc-exp|current-password|new-password)\b/i;
const VALUE_ATTR_RE = /(\bvalue\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/i;

/**
 * Redact secrets in serialized HTML: `value` attributes of password / OTP / card inputs,
 * plus text-level card numbers and OTP codes.
 */
export function redactHtml(html: string): RedactionResult {
  let count = 0;
  let out = html.replace(SECRET_INPUT_RE, (tag) => {
    if (!SECRET_TYPE_RE.test(tag) || !VALUE_ATTR_RE.test(tag)) return tag;
    count++;
    return tag.replace(VALUE_ATTR_RE, `$1"${REDACTED}"`);
  });
  const r = redactText(out);
  out = r.text;
  count += r.count;
  return { text: out, count };
}

/** Apply `redact` to every string inside a JSON-like value (evaluate() results). */
export function redactDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return redact(value) as T;
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1)) as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, depth + 1);
  return out as T;
}
