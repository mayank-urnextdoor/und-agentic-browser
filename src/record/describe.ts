/**
 * Element descriptors for recording. `describeElement` runs inside the page (serialized
 * with `toString()`, like the snapshot agent), so it must stay self-contained: no imports,
 * no closures over module scope.
 *
 * A descriptor carries everything the recorder needs to build robust locators for an
 * element: stable CSS candidates (verified unique at record time), role + accessible name,
 * visible text and identifying attributes. It never carries the element's value.
 */
import { PAGE_AGENT_SOURCE } from '../snapshot/page-agent.js';
import type { RefInfo } from '../snapshot/types.js';

export interface ElementDescriptor {
  tag: string;
  id?: string;
  classes: string[];
  testId?: string;
  nameAttr?: string;
  type?: string;
  placeholder?: string;
  ariaLabel?: string;
  /** `autocomplete` attribute (e.g. `username`, `current-password`, `one-time-code`). */
  autocomplete?: string;
  /** Explicit or implicit ARIA role (best effort; the snapshot agent's role wins when known). */
  role?: string;
  /** Accessible name (best effort). */
  label?: string;
  /** Visible text (buttons, links), clipped. */
  text?: string;
  href?: string;
  /** CSS selectors that matched exactly this element in the document at record time, best first. */
  css: { kind: 'testid' | 'id' | 'class' | 'attr'; selector: string }[];
  inShadow: boolean;
  /** Field holds a secret (password/OTP/card); its value must never be recorded. */
  secret: boolean;
}

/** In-page: describe an element. Must be self-contained (serialized into the page). */
export function describeElement(el: Element): ElementDescriptor {
  const clip = (s: string | null | undefined, n = 80) => {
    const c = (s ?? '').replace(/\s+/g, ' ').trim();
    return c.length > n ? c.slice(0, n) : c;
  };
  const tag = el.tagName.toLowerCase();
  const a = (n: string) => el.getAttribute(n) ?? undefined;
  const root = el.getRootNode();
  const inShadow = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot;
  const cssEsc = (s: string) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s.replace(/[^\w-]/g, (c) => '\\' + c));
  const attrEsc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const unique = (sel: string) => {
    if (inShadow) return false;
    try {
      const m = document.querySelectorAll(sel);
      return m.length === 1 && m[0] === el;
    } catch {
      return false;
    }
  };
  const css: ElementDescriptor['css'] = [];
  const testId = a('data-testid') ?? a('data-test') ?? a('data-qa');
  if (testId) {
    const attrName = el.hasAttribute('data-testid') ? 'data-testid' : el.hasAttribute('data-test') ? 'data-test' : 'data-qa';
    const sel = `[${attrName}="${attrEsc(testId)}"]`;
    if (unique(sel)) css.push({ kind: 'testid', selector: sel });
  }
  const id = a('id');
  // Skip ids that look generated (long digit runs, framework prefixes).
  if (id && !/\d{3,}|^(ember|react|radix|headlessui|mui|:r)/i.test(id)) {
    const sel = '#' + cssEsc(id);
    if (unique(sel)) css.push({ kind: 'id', selector: sel });
  }
  const classes = Array.from(el.classList).filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !/\d{3,}/.test(c)).slice(0, 4);
  if (classes.length) {
    const sel = tag + classes.map((c) => '.' + cssEsc(c)).join('');
    if (unique(sel)) css.push({ kind: 'class', selector: sel });
  }
  const nameAttr = a('name');
  if (nameAttr) {
    const sel = `${tag}[name="${attrEsc(nameAttr)}"]`;
    if (unique(sel)) css.push({ kind: 'attr', selector: sel });
  }
  const type = tag === 'input' ? (a('type') ?? 'text').toLowerCase() : a('type');
  let role = a('role')?.split(' ')[0];
  if (!role) {
    if (tag === 'a' && el.hasAttribute('href')) role = 'link';
    else if (tag === 'button' || tag === 'summary') role = 'button';
    else if (tag === 'select') role = el.hasAttribute('multiple') ? 'listbox' : 'combobox';
    else if (tag === 'textarea') role = 'textbox';
    else if (tag === 'input') {
      role =
        type === 'checkbox' ? 'checkbox'
        : type === 'radio' ? 'radio'
        : type === 'number' ? 'spinbutton'
        : type === 'range' ? 'slider'
        : type === 'search' ? 'searchbox'
        : type === 'submit' || type === 'button' || type === 'reset' || type === 'image' ? 'button'
        : 'textbox';
    }
  }
  let label = a('aria-label');
  const lb = a('aria-labelledby');
  if (!label && lb) {
    label = lb
      .split(/\s+/)
      .map((i) => document.getElementById(i)?.textContent ?? '')
      .join(' ');
  }
  const labels = (el as HTMLInputElement).labels;
  if (!label && labels && labels.length) label = Array.from(labels, (l) => l.textContent ?? '').join(' ');
  const text = clip((el as HTMLElement).innerText ?? el.textContent);
  if (!label && (role === 'button' || role === 'link' || role === 'tab' || role === 'option' || role === 'menuitem')) label = text;
  if (!label) label = a('title') ?? a('placeholder') ?? a('alt');
  const hints = [nameAttr, id, label, a('placeholder')].filter(Boolean).join(' ');
  const ac = a('autocomplete') ?? '';
  // One-time-code boxes: a row of single-character inputs (maxlength=1), several of them in
  // the same container. Each holds one digit of a secret: never record their values.
  const single = (x: Element | null | undefined) => !!x && x.tagName === 'INPUT' && x.getAttribute('maxlength') === '1' && !/^(checkbox|radio|hidden|submit|button)$/i.test(x.getAttribute('type') ?? 'text');
  let otpGroup = false;
  if (tag === 'input' && single(el)) {
    for (let p: Element | null = el.parentElement, depth = 0; p && depth < 2 && !otpGroup; p = p.parentElement, depth++) {
      otpGroup = Array.from(p.querySelectorAll('input')).filter(single).length >= 4;
    }
  }
  const secret =
    (tag === 'input' || tag === 'textarea') &&
    (type === 'password' ||
      otpGroup ||
      /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)/i.test(ac) ||
      /pass(word|wd|code|phrase)?|(?<![a-z])otp|otp(?![a-z])|one.?time|2fa|mfa|totp|verification.?code|security.?code|\bcvv|\bcvc|card.?(number|no)|cc-?num|\bpin\b|secret|api.?key|token/i.test(hints));
  const d: ElementDescriptor = { tag, classes, css, inShadow, secret };
  if (id) d.id = id;
  if (testId) d.testId = testId;
  if (nameAttr) d.nameAttr = nameAttr;
  if (type) d.type = type;
  if (a('placeholder')) d.placeholder = a('placeholder');
  if (a('aria-label')) d.ariaLabel = a('aria-label');
  if (ac && !/^(on|off)$/i.test(ac.trim())) d.autocomplete = ac.trim().toLowerCase();
  if (role) d.role = role;
  if (label) d.label = clip(label, 120);
  if (text && tag !== 'input' && tag !== 'textarea' && tag !== 'select') d.text = text;
  if (tag === 'a' && a('href')) d.href = (el as HTMLAnchorElement).href;
  return d;
}

const DESCRIBE_SOURCE = describeElement.toString();

/** Expression: descriptor + agent RefInfo for a snapshot ref in the main document (null if not found). */
export function describeRefExpression(ref: string): string {
  return `(() => {
    const agent = ${PAGE_AGENT_SOURCE};
    const el = agent(document, ${JSON.stringify({ cmd: 'resolve', ref })});
    if (!el) return null;
    return { descriptor: (${DESCRIBE_SOURCE})(el), info: null };
  })()`;
}

/**
 * Expression: the actionable element at viewport point (x, y), piercing open shadow roots,
 * with its descriptor and (if the snapshot agent knows it) the agent's RefInfo.
 */
export function describePointExpression(x: number, y: number): string {
  return `(() => {
    const agent = ${PAGE_AGENT_SOURCE};
    let el = document.elementFromPoint(${Number(x)}, ${Number(y)});
    for (let i = 0; el && el.shadowRoot && i < 10; i++) {
      const inner = el.shadowRoot.elementFromPoint(${Number(x)}, ${Number(y)});
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el) return null;
    if (el.tagName === 'IFRAME') return { descriptor: null, info: null, iframe: true };
    const ACT = 'a[href],button,input,select,textarea,summary,label,[role],[onclick],[tabindex],[contenteditable]';
    let cur = el;
    while (cur && !(cur.matches && cur.matches(ACT))) {
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    const target = cur || el;
    const ref = agent(document, { cmd: 'refOf' }, undefined, target);
    const info = ref ? agent(document, { cmd: 'describe', ref }) : null;
    return { descriptor: (${DESCRIBE_SOURCE})(target), info };
  })()`;
}

/** Expression: descriptor of the focused element (piercing open shadow roots). */
export function describeFocusedExpression(): string {
  return `(() => {
    const agent = ${PAGE_AGENT_SOURCE};
    let el = document.activeElement;
    for (let i = 0; el && el.shadowRoot && el.shadowRoot.activeElement && i < 10; i++) el = el.shadowRoot.activeElement;
    if (!el || el === document.body) return null;
    if (el.tagName === 'IFRAME') return { descriptor: null, info: null, iframe: true };
    const ref = agent(document, { cmd: 'refOf' }, undefined, el);
    const info = ref ? agent(document, { cmd: 'describe', ref }) : null;
    return { descriptor: (${DESCRIBE_SOURCE})(el), info };
  })()`;
}

export interface DescribedElement {
  descriptor: ElementDescriptor | null;
  info: RefInfo | null;
  /** The point/focus is inside an iframe (not described; see docs). */
  iframe?: boolean;
}
