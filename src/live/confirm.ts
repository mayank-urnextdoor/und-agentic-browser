/**
 * Trusted confirmation summaries. Everything shown to the human when an action needs
 * approval is built here, in Node, from the GateAction (which never contains typed values),
 * and is redacted again before it leaves the process. Page-controlled strings (element
 * names, URLs) are clipped and labelled as page content by the UI.
 */
import type { ConfirmationSummary, GateAction } from '../policy/gate.js';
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
  /** Policy rule ids that asked (`gate`, `write-scope`, `taint`, `rule-of-two`, ...). */
  rules: string[];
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
  request: 'Send a network request',
  download: 'Download a file',
  upload: 'Upload files',
  clipboard: 'Write to the clipboard',
};

/**
 * Build the live-view summary from the GateAction and, when the Policy provides it, its
 * ConfirmationSummary (exact destination, the data that would be sent with secrets masked,
 * and every rule that asked).
 */
export function summarizeAction(action: GateAction, reason: string, safety?: ConfirmationSummary): ConfirmSummary {
  const origin = originOf(action.pageUrl);
  const fields: ConfirmField[] = [];
  if (action.pageUrl) fields.push({ label: 'Page', value: clip(redactUrl(action.pageUrl), 200), fromPage: true });
  const dest = action.kind === 'goto' ? action.url : (safety?.destination ?? action.destination);
  if (dest) fields.push({ label: 'Destination', value: clip(redactUrl(dest), 200) + (action.method ? ` (${action.method})` : ''), fromPage: action.kind !== 'goto' });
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
  if (action.secretRef) fields.push({ label: 'Secret', value: `vault secret "${clip(action.secretRef, 60)}" (value hidden)` });
  // What a form submission / request would send. Secret fields are already masked by the
  // Policy; non-secret values pass the redactor again before they leave the process.
  const isEntry = action.kind === 'fill' || action.kind === 'type';
  for (const d of safety?.data ?? []) {
    if (isEntry) continue; // the Data line above already describes typed values (length only)
    fields.push({ label: `Sends ${clip(d.field, 40)}`, value: d.masked ? clip(d.value, 60) : clip(redact(d.value), 120), fromPage: !d.masked });
  }
  const rules = safety ? [...safety.rules] : [];
  if (rules.some((r) => r !== 'gate')) fields.push({ label: 'Safety rules', value: rules.join(', ') });
  const verb = VERBS[action.kind] ?? action.kind;
  const summary: ConfirmSummary = {
    action: action.kind,
    headline: origin ? `${verb} on ${origin}` : verb,
    origin,
    reason: clip(redact(safety ? safety.reasons.join('; ') : reason), 400),
    rules,
    fields,
  };
  if (action.engine) summary.engine = action.engine;
  return summary;
}
