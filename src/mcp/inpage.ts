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

/**
 * Synthetic hover: pointer/mouse over/enter/move events at the element's centre.
 * Triggers JS hover handlers (menus, tooltips); CSS :hover does not apply.
 */
export function hoverExpression(ref: string): InPage {
  return withRef(
    ref,
    null,
    `if (!el) return false;
  if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
  const P = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  el.dispatchEvent(new P('pointerover', o));
  el.dispatchEvent(new P('pointerenter', { ...o, bubbles: false }));
  el.dispatchEvent(new MouseEvent('mouseover', o));
  el.dispatchEvent(new MouseEvent('mouseenter', { ...o, bubbles: false }));
  el.dispatchEvent(new P('pointermove', o));
  el.dispatchEvent(new MouseEvent('mousemove', o));
  return true;`,
  );
}

export interface UploadFile {
  name: string;
  type: string;
  b64: string;
}

/** Find the file input for `ref` (the input itself, a label for it, or a container) and set its files. */
export function uploadExpression(ref: string, files: UploadFile[]): InPage {
  return withRef(
    ref,
    { files },
    `if (!el) return { error: 'stale' };
  const isFile = (x) => x && x.tagName === 'INPUT' && (x.getAttribute('type') || '').toLowerCase() === 'file';
  let input = isFile(el) ? el : null;
  if (!input && el.tagName === 'LABEL' && isFile(el.control)) input = el.control;
  if (!input && el.querySelector) { const c = el.querySelector('input[type=file]'); if (isFile(c)) input = c; }
  if (!input && el.closest) { const lbl = el.closest('label'); if (lbl && isFile(lbl.control)) input = lbl.control; }
  if (!input) return { error: 'not-file-input' };
  if (input.disabled) return { error: 'disabled' };
  if (!input.multiple && arg.files.length > 1) return { error: 'single' };
  const dt = new DataTransfer();
  for (const f of arg.files) {
    const bin = atob(f.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.type }));
  }
  input.files = dt.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, count: input.files.length };`,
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
