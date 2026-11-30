/**
 * Honest User-Agent strings.
 *
 * Policy: we never impersonate a person's browser. HTTP-only engines send our product
 * token; real browser engines keep their native UA (which already says HeadlessChrome
 * when headless) and append the same token. Operators can add contact details
 * (`UND_AGENT_CONTACT`, e.g. `+https://mybot.example/about; ops@mybot.example`) but
 * cannot remove the token: a custom UA without it gets the token appended.
 */
import { DEFAULT_USER_AGENT, PRODUCT_TOKEN, PROJECT_URL, VERSION } from '../version.js';

const CONTACT_RE = /^[\x20-\x7e]{1,200}$/;

export function validateContact(contact: string): string {
  const c = contact.trim();
  if (!CONTACT_RE.test(c) || /[()]/.test(c)) throw new Error('agent contact must be 1-200 printable ASCII characters without parentheses');
  return c;
}

/** `und-agentic-browser/<version> (+<repo>[; <contact>])`. */
export function userAgentToken(opts: { contact?: string } = {}, env: NodeJS.ProcessEnv = process.env): string {
  const raw = opts.contact ?? env.UND_AGENT_CONTACT;
  const contact = raw ? validateContact(raw) : undefined;
  return `${PRODUCT_TOKEN}/${VERSION} (+${PROJECT_URL}${contact ? `; ${contact}` : ''})`;
}

/** True if the UA string already identifies this project. */
export function identifiesAsUs(ua: string): boolean {
  return ua.toLowerCase().includes(PRODUCT_TOKEN);
}

/**
 * The UA to send: our token for HTTP engines, `<native> <token>` for browsers, and any
 * caller-supplied UA with our token appended if it does not already carry it.
 */
export function honestUserAgent(custom?: string, native?: string, env: NodeJS.ProcessEnv = process.env): string {
  const token = userAgentToken({}, env);
  // Engines pass DEFAULT_USER_AGENT explicitly; treat it as "ours" so UND_AGENT_CONTACT applies.
  if (custom && custom !== DEFAULT_USER_AGENT) return identifiesAsUs(custom) ? custom : `${custom} ${token}`;
  return native ? `${native} ${token}` : token;
}
