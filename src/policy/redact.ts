/**
 * Secret redaction for anything that leaves the engine: snapshots, text, markdown,
 * HTML content and audit entries. Field-level secrets (password / OTP / card inputs)
 * are already stripped in the page agent; this module catches secrets that appear as
 * plain text (e.g. a card number echoed on a confirmation page, an OTP in a message, an API
 * token shown on a settings page).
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

/**
 * Provider credentials with a fixed, documented shape (prefix + long random body). Matched as
 * whole tokens only, so prose ("sk_live is the Stripe prefix") and ordinary URLs never match;
 * a real token is redacted wherever it appears, also inside a URL.
 */
const TOKEN_PATTERNS: RegExp[] = [
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,247}/, // Stripe secret / restricted key
  /whsec_[A-Za-z0-9+/=]{24,}/, // Stripe webhook signing secret
  /gh[pousr]_[A-Za-z0-9]{36,251}/, // GitHub token (classic PAT, OAuth, user-to-server, server-to-server, refresh)
  /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/, // GitHub fine-grained PAT
  /xox[abeoprs]-(?:\d+-){1,3}[A-Za-z0-9-]{8,}/, // Slack bot / user / app tokens
  /xapp-\d-[A-Z0-9]+-\d+-[a-f0-9]{32,}/, // Slack app-level token
  /(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}/, // AWS access key id
  /AIza[0-9A-Za-z_-]{35}/, // Google API key
  /glpat-[A-Za-z0-9_-]{20,}/, // GitLab PAT
  /npm_[A-Za-z0-9]{36}/, // npm token
  /sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{40,}/, // Anthropic API key
  /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}/, // OpenAI API key
];
const TOKEN_RE = new RegExp(`(?<![A-Za-z0-9_-])(?:${TOKEN_PATTERNS.map((r) => r.source).join('|')})(?![A-Za-z0-9_-])`, 'g');
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g;

/** Issuer prefixes (IIN ranges) of the card networks, with their lengths. */
function plausibleIssuer(d: string): boolean {
  const n = d.length;
  const p2 = parseInt(d.slice(0, 2), 10);
  const p3 = parseInt(d.slice(0, 3), 10);
  const p4 = parseInt(d.slice(0, 4), 10);
  const p6 = parseInt(d.slice(0, 6), 10);
  if (d[0] === '4') return n === 13 || n === 16 || n === 19; // Visa
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return n === 16; // Mastercard
  if (p2 === 34 || p2 === 37) return n === 15; // Amex
  if (p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649) || (p6 >= 622126 && p6 <= 622925)) return n >= 16 && n <= 19; // Discover
  if (p2 === 62) return n >= 16 && n <= 19; // UnionPay
  if (p4 >= 3528 && p4 <= 3589) return n >= 16 && n <= 19; // JCB
  if ((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38 || p2 === 39) return n >= 14 && n <= 19; // Diners
  if (/^(5018|5020|5038|5893|6304|6759|676[1-3])/.test(d)) return n >= 12 && n <= 19; // Maestro
  if (/^(60|65|81|82|508|353|356)/.test(d)) return n === 16; // RuPay
  return false;
}

/** Card digits written the way people write card numbers: one run, or groups of 4 (Amex 4-6-5). */
function plausibleGrouping(m: string): boolean {
  if (!/[ -]/.test(m)) return true;
  const sep = m.includes(' ') ? ' ' : '-';
  if (m.includes(' ') && m.includes('-')) return false;
  const groups = m.split(sep).map((g) => g.length);
  if (groups.length === 3 && groups[0] === 4 && groups[1] === 6 && (groups[2] === 5 || groups[2] === 4)) return true;
  return groups.slice(0, -1).every((g) => g === 4) && groups[groups.length - 1]! >= 1 && groups[groups.length - 1]! <= 4;
}

/**
 * The match sits inside a URL, path, identifier or longer token (`/web/20210507013607/`,
 * `?id=4242...`, `order_4111...`): not a number written for a person to read.
 */
function insideToken(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1]! : ' ';
  const after = end < text.length ? text[end]! : ' ';
  if (/[\w/=?&#%:.@+~-]/.test(before) && !/[ (\n\t]/.test(before)) return true;
  if (/[\w/=?&#%@~]/.test(after) || (after === '.' && /\w/.test(text[end + 1] ?? ''))) return true;
  // The whitespace-delimited token holding the match looks like a URL or a path.
  let a = start;
  while (a > 0 && !/\s/.test(text[a - 1]!)) a--;
  const token = text.slice(a, end);
  return /:\/\/|^www\.|^\/|^[\w.-]+\.[a-z]{2,}\//i.test(token);
}

/** The label of an OTP match sits in a URL or path (`/pin/12345678`, `?otp=123456`): part of a link, not a code shown to a person. */
function inUrl(text: string, start: number): boolean {
  if (start > 0 && /[/?&=#]/.test(text[start - 1]!)) return true;
  let a = start;
  while (a > 0 && !/\s/.test(text[a - 1]!)) a--;
  let b = start;
  while (b < text.length && !/\s/.test(text[b]!)) b++;
  return /:\/\/|^www\./i.test(text.slice(a, b));
}

export interface RedactionResult {
  text: string;
  count: number;
}

/**
 * Redact private keys, provider API tokens (see TOKEN_PATTERNS), card numbers and OTP-like
 * codes from free text. A card number must pass Luhn, carry a
 * real issuer prefix and length, be written as one run or in the usual groups, and stand on
 * its own (never inside a URL, path, timestamp or identifier). An OTP needs its label.
 */
export function redactText(input: string): RedactionResult {
  let count = 0;
  let text = input.replace(PRIVATE_KEY_RE, () => {
    count++;
    return `${REDACTED}:private-key`;
  });
  text = text.replace(TOKEN_RE, () => {
    count++;
    return `${REDACTED}:token`;
  });
  text = text.replace(CARD_RE, (m: string, offset: number, whole: string) => {
    const digits = m.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnValid(digits) || /^(\d)\1+$/.test(digits)) return m;
    if (!plausibleIssuer(digits) || !plausibleGrouping(m) || insideToken(whole, offset, offset + m.length)) return m;
    count++;
    return `${REDACTED}:card`;
  });
  text = text.replace(OTP_RE, (m: string, label: string, mid: string, code: string, offset: number, whole: string) => {
    // "/pin/12345678", "?otp=…" in a link: part of a URL, not a code shown to the user.
    if (inUrl(whole, offset)) return m;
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
