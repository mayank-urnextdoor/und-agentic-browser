/**
 * Small in-page programs the MCP layer runs through `UndPage.evaluateOn` (JS engines only).
 * Each one is a function `(el, arg) => ...` that receives the element for a snapshot ref,
 * resolved by the engine itself (for Chromium: the isolated-world page agent marks exactly
 * that element and Playwright hands it over), so it addresses exactly the element the model
 * saw and the page cannot see or spoof the ref table.
 *
 * Results are page-influenced data: a hostile page can lie to these probes about its own
 * DOM. They inform confirmations; they never widen what the policy allows.
 */
/** An in-page program: run `fn` (source of `(el, arg) => ...`) on the element for `ref` (or with `el = null`). */
export interface InPage {
  ref?: string;
  fn: string;
  arg: unknown;
}

/** Build an in-page program that runs `body` with `el` (the resolved ref, or null) and `arg`. */
export function withRef(ref: string | undefined, arg: unknown, body: string): InPage {
  return { ref, arg: arg ?? null, fn: `(el, arg) => { ${body} }` };
}

export interface FormField {
  name: string;
  secret: boolean;
  /** Non-secret values only (clipped). */
  value?: string;
  length: number;
}

export interface ProbeResult {
  tag: string;
  inputType?: string;
  /** This action would submit a form. */
  submits: boolean;
  form?: {
    action: string;
    method: string;
    hasFilledSecret: boolean;
    fields: FormField[];
  };
}

const SECRET_BODY = `
  const secretAc = /(one-time-code|cc-number|cc-csc|cc-exp|current-password|new-password)/i;
  const secretHint = /(passw|passcode|\\botp\\b|one.?time|\\bcvv\\b|\\bcvc\\b|card.?num|security.?code|\\bpin\\b)/i;
  const isSecret = (f) => {
    const t = (f.getAttribute('type') || '').toLowerCase();
    if (t === 'password') return true;
    if (secretAc.test(f.getAttribute('autocomplete') || '')) return true;
    return secretHint.test([f.getAttribute('name'), f.id, f.getAttribute('aria-label'), f.getAttribute('placeholder')].filter(Boolean).join(' '));
  };`;

/**
 * Would clicking `ref` (or pressing `key` on it / the focused element) submit a form,
 * and if so where to and with what? Secret values never leave the page: only lengths.
 */
export function probeExpression(ref: string | undefined, kind: 'click' | 'press', key?: string): InPage {
  return withRef(
    ref,
    { kind, key: key ?? null },
    `${SECRET_BODY}
  const target = el || (arg.kind === 'press' ? document.activeElement : null);
  if (!target || !target.tagName) return null;
  const tag = target.tagName.toLowerCase();
  const type = (target.getAttribute('type') || '').toLowerCase();
  const form = target.form || (target.closest ? target.closest('form') : null);
  const out = { tag, inputType: type || undefined, submits: false };
  if (!form) return out;
  const submitBtn = (tag === 'button' && (type === '' || type === 'submit')) || (tag === 'input' && (type === 'submit' || type === 'image'));
  if (arg.kind === 'click') out.submits = submitBtn;
  else if (arg.key === 'Enter') out.submits = submitBtn || (tag === 'input' && !['button', 'checkbox', 'radio', 'file', 'reset', 'range', 'color'].includes(type));
  const rawAction = (out.submits && target.getAttribute('formaction')) || form.getAttribute('action') || '';
  let action;
  try { action = new URL(rawAction, document.baseURI).href; } catch (e) { action = document.URL; }
  const method = ((out.submits && target.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toLowerCase();
  const fields = [];
  let hasFilledSecret = false;
  const controls = form.querySelectorAll('input, select, textarea');
  for (let i = 0; i < controls.length && fields.length < 25; i++) {
    const f = controls[i];
    const ft = (f.getAttribute('type') || '').toLowerCase();
    if (['submit', 'button', 'reset', 'image', 'file'].includes(ft)) continue;
    if ((ft === 'checkbox' || ft === 'radio') && !f.checked) continue;
    const name = f.getAttribute('name') || f.id || f.getAttribute('aria-label') || f.tagName.toLowerCase();
    const value = String(f.value == null ? '' : f.value);
    const secret = isSecret(f);
    if (secret && value.length) hasFilledSecret = true;
    const entry = { name: name.slice(0, 60), secret, length: value.length };
    if (!secret) entry.value = value.length > 60 ? value.slice(0, 59) + '…' : value;
    fields.push(entry);
  }
  out.form = { action, method, hasFilledSecret, fields };
  return out;`,
  );
}

/** Current checked state of a checkbox / radio / switch (native or ARIA). */
export function checkedExpression(ref: string): InPage {
  return withRef(
    ref,
    null,
    `if (!el) return null;
  if (typeof el.checked === 'boolean') return el.checked;
  const a = el.getAttribute('aria-checked') || el.getAttribute('aria-pressed') || el.getAttribute('aria-selected');
  return a === 'true';`,
  );
}

/** Run a model-supplied function (source text) with the element for `ref` (or no args). */
export function userFunctionExpression(fnSource: string, ref?: string): InPage {
  return withRef(
    ref,
    { hasRef: ref !== undefined },
    `if (arg.hasRef && !el) throw new Error('stale ref');
  const fn = (${fnSource});
  const v = typeof fn === 'function' ? (arg.hasRef ? fn(el) : fn()) : fn;
  return Promise.resolve(v).then((r) => { try { return JSON.parse(JSON.stringify(r === undefined ? null : r)); } catch (e) { return String(r); } });`,
  );
}

/** Size of the document (element count and scroll height), to notice content still being added (lazy loading). */
export function domSizeExpression(): InPage {
  return withRef(undefined, null, `return document.getElementsByTagName('*').length + ':' + (document.body ? document.body.scrollHeight : 0);`);
}
