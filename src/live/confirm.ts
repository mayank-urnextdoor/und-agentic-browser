/**
 * Trusted confirmation summaries. Everything shown to the human when an action needs
 * approval is built here, in Node, from the GateAction (which never contains typed values),
 * and is redacted again before it leaves the process. Page-controlled strings (element
 * names, URLs) are clipped and labelled as page content by the UI.
 */
import type { GateAction } from '../policy/gate.js';
import { redactUrl } from '../policy/audit.js';
import { redact } from '../policy/redact.js';

export interface ConfirmField {
  label: string;
  value: string;
  /** The value comes from the page (untrusted) rather than from und itself. */
  fromPage?: boolean;
}

export interface ConfirmSummary {
  /** Action kind, e.g. `click`, `fill`, `goto`. */
  action: string;
  /** One-line headline built from trusted parts only. */
  headline: string;
  /** Origin of the page the action happens on ('' before the first navigation). */
  origin: string;
  engine?: string;
  /** Why the gate asked (gate-provided; may quote page text, so it is redacted and clipped). */
  reason: string;
  fields: ConfirmField[];
}

const clip = (s: string, n = 160) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function originOf(raw: string): string {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : u.protocol;
  } catch {
    return '';
  }
}

const VERBS: Record<string, string> = {
  goto: 'Open a URL',
  click: 'Click an element',
  fill: 'Fill in a field',
  type: 'Type into a field',
  press: 'Press a key',
  select: 'Choose an option',
  scroll: 'Scroll',
  evaluate: 'Run JavaScript in the page',
  screenshot: 'Take a screenshot',
  pdf: 'Save the page as PDF',
  setCookies: 'Set cookies',
};

export function summarizeAction(action: GateAction, reason: string): ConfirmSummary {
  const origin = originOf(action.pageUrl);
  const fields: ConfirmField[] = [];
  if (action.pageUrl) fields.push({ label: 'Page', value: clip(redactUrl(action.pageUrl), 200), fromPage: true });
  if (action.kind === 'goto' && action.url) fields.push({ label: 'Destination', value: clip(redactUrl(action.url), 200) });
  if (action.target) {
    const t = action.target;
    fields.push({ label: 'Element', value: clip(`${t.role}${t.name ? ` "${redact(t.name)}"` : ''}`), fromPage: true });
    if (t.href) fields.push({ label: 'Link target', value: clip(redactUrl(t.href), 200), fromPage: true });
    if (t.secret) fields.push({ label: 'Field type', value: 'Secret field (password, one-time code or card data)' });
  } else if (action.ref) fields.push({ label: 'Element', value: action.ref });
  else if (action.selector) fields.push({ label: 'Selector', value: clip(action.selector) });
  if (action.valueLength !== undefined) {
    fields.push({ label: 'Data', value: `${action.valueLength} character${action.valueLength === 1 ? '' : 's'} (value hidden)` });
  }
  if (action.key) fields.push({ label: 'Key', value: clip(action.key, 40) });
  const verb = VERBS[action.kind] ?? action.kind;
  const summary: ConfirmSummary = {
    action: action.kind,
    headline: origin ? `${verb} on ${origin}` : verb,
    origin,
    reason: clip(redact(reason), 300),
    fields,
  };
  if (action.engine) summary.engine = action.engine;
  return summary;
}
