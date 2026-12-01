/**
 * The shared in-page agent.
 *
 * `pageAgent` is a single self-contained function: it must not reference anything outside
 * its own body, because engines with a real browser ship it into the page as source text
 * (`pageAgent.toString()`), while the `lite` engine calls it directly against a parsed DOM
 * (linkedom). Running the exact same code in both places is what makes every engine
 * produce the same snapshot format and the same refs for the same DOM.
 *
 * Rules for editing this file:
 * - no imports used at runtime (type-only imports are fine), no module-level helpers;
 * - only DOM APIs that linkedom also implements, or guard them (`layout` flag);
 * - return plain JSON (except the `resolve` command, which returns an Element).
 */
import type { ActionTarget, FormContext } from '../policy/gate.js';
import type { LinkInfo, PageSignals, RawNode, RawSnapshot, RefInfo } from './types.js';

export interface AgentState {
  counter: number;
  byRef: Map<string, { deref(): Element | undefined }>;
  byEl: WeakMap<Element, string>;
  /** Elements temporarily marked for an action or a screenshot mask, by nonce. */
  marks?: Map<string, { deref(): Element | undefined }[]>;
}

export type AgentCommand = (
  | { cmd: 'snapshot'; layout: boolean; includeHidden: boolean; maxTextLength: number; baseUrl: string; seed: number; prefix?: string; maxNodes?: number }
  | { cmd: 'markdown'; layout: boolean; baseUrl: string }
  | { cmd: 'links'; layout: boolean; baseUrl: string }
  | { cmd: 'text'; layout: boolean }
  | { cmd: 'signals'; layout: boolean }
  | { cmd: 'resolve'; ref: string }
  | { cmd: 'describe'; ref: string }
  | { cmd: 'adopt'; refs: RefInfo[]; baseUrl?: string }
  | { cmd: 'reset' }
  | { cmd: 'refOf' }
  /** Mark the element behind `ref` with `data-und-act=nonce` so the engine can act on exactly that element. */
  | { cmd: 'stamp'; ref: string; nonce: string }
  /** Mark every secret field (password / OTP / card) with `data-und-secret=nonce` (screenshot masks). */
  | { cmd: 'markSecrets'; nonce: string }
  /** Remove marks set by `stamp` / `markSecrets`. */
  | { cmd: 'unmark'; nonce: string }
) & {
  /**
   * Name of the window slot holding the ref table. Engines that must run in the page's main
   * world pass a random per-session key so page scripts cannot pre-plant a fake table.
   */
  key?: string;
};

export interface AgentResults {
  snapshot: RawSnapshot;
  markdown: string;
  links: LinkInfo[];
  text: string;
  signals: PageSignals;
  resolve: Element | null;
  describe: RefInfo | null;
  adopt: { adopted: string[]; missing: string[] };
  reset: true;
  refOf: string | null;
  stamp: { ok: boolean; options?: string[] };
  markSecrets: number;
  unmark: number;
}

export function createAgentState(): AgentState {
  return { counter: 0, byRef: new Map(), byEl: new WeakMap() };
}

export function pageAgent(doc: Document, command: AgentCommand, explicitState?: AgentState, element?: Element): unknown {
  // ---------------------------------------------------------------- state
  const win = (doc.defaultView ?? undefined) as (Window & Record<string, unknown>) | undefined;
  function newState(): AgentState {
    return { counter: 0, byRef: new Map(), byEl: new WeakMap() };
  }
  const stateKey = command.key ?? '__undAgentState';
  let state: AgentState;
  if (explicitState) state = explicitState;
  else if (win) {
    // Own, non-writable, non-configurable slot: once created, page scripts cannot swap the
    // table out. A value the page planted before us (accessor or wrong shape) is ignored.
    const desc = Object.getOwnPropertyDescriptor(win, stateKey);
    const existing = desc && 'value' in desc && !desc.configurable ? (desc.value as AgentState | undefined) : undefined;
    if (existing && existing.byRef instanceof Map) state = existing;
    else {
      state = newState();
      try {
        Object.defineProperty(win, stateKey, { value: state, writable: false, enumerable: false, configurable: false });
      } catch {
        // Slot already locked by someone else: keep a private table for this call.
      }
    }
  } else state = newState();
  // Captured once per call, before any page-provided override is consulted again.
  const getStyle: ((el: Element) => CSSStyleDeclaration) | undefined = win && typeof win.getComputedStyle === 'function' ? (win.getComputedStyle as (el: Element) => CSSStyleDeclaration).bind(win) : undefined;

  function weak(el: Element): { deref(): Element | undefined } {
    if (typeof WeakRef === 'function') return new WeakRef(el);
    return { deref: () => el };
  }

  const layout = 'layout' in command ? command.layout : false;

  // ---------------------------------------------------------------- helpers
  const SKIP_TAGS = new Set(['script', 'style', 'template', 'noscript', 'noframes', 'head', 'meta', 'link', 'title', 'base', 'svg', 'canvas', 'object', 'embed', 'param', 'source', 'track', 'datalist']);
  const INLINE_TAGS = new Set(['a', 'span', 'b', 'i', 'em', 'strong', 'small', 'code', 'abbr', 'mark', 'sub', 'sup', 'time', 'u', 's', 'q', 'cite', 'label', 'font', 'kbd', 'var', 'data', 'bdi', 'bdo', 'del', 'ins', 'samp', 'wbr', 'img']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'listbox', 'treeitem', 'gridcell', 'iframe']);
  /** Frame qualifier for refs (`f1e3`); empty for the main document. */
  const refPrefix = command.cmd === 'snapshot' ? (command.prefix ?? '') : '';
  const LEAF_ROLES = new Set(['button', 'link', 'heading', 'img', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'progressbar', 'meter', 'iframe', 'treeitem']);
  // Pager controls by name ("More", "Next ›", "« Older posts"...) and pager containers by class / id / label.
  const PAGER_NAME = /^[‹«<]?\s*(more|load more|show more|see more|next|next page|older|older posts|older entries|newer|newer posts|newer entries|prev|previous|previous page)\s*[›»>]?$/i;
  const PAGER_CONTAINER = /(^|[\s_-])(pagination|pager|paginator|paging|page-numbers|page-nav|pagenav)([\s_-]|$)/i;
  const COPY_BUTTON = /^(copy|copy code|copy to clipboard|copied!?|copy link)$/i;
  const SECRET_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/i;
  const SECRET_HINT = /pass(word|wd|code|phrase)?|\botp\b|one.?time|2fa|mfa|totp|verification.?code|security.?code|auth.?code|\bcvv|\bcvc|\bcsc\b|card.?(number|no)|cc-?num|\bpin\b|\bssn\b|secret|api.?key|token/i;

  function tagOf(el: Element): string {
    return el.tagName.toLowerCase();
  }
  function collapse(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }
  function clip(s: string, n: number): string {
    return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s;
  }
  function attr(el: Element, name: string): string | null {
    return el.getAttribute(name);
  }
  function absUrl(href: string, base: string): string {
    try {
      return new URL(href, base).href;
    } catch {
      return href;
    }
  }
  function baseFor(fallback: string): string {
    const b = doc.querySelector('base[href]');
    const h = b ? attr(b, 'href') : null;
    return h ? absUrl(h, fallback) : fallback;
  }

  function parseDecls(s: string, out: Record<string, string>): void {
    for (const decl of s.split(';')) {
      const i = decl.indexOf(':');
      if (i < 0) continue;
      out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim().toLowerCase().replace(/\s*!important$/, '');
    }
  }

  /**
   * No-layout engines: best-effort cascade from `<style>` blocks (simple rules, document
   * order, no specificity, @-rules skipped) plus inline styles.
   */
  let sheetStyles: Map<Element, Record<string, string>> | undefined;
  /** Properties the no-layout visibility check reads; rules setting none of them are skipped (one selector query less each). */
  const VIS_PROPS =
    /^(display|visibility|opacity|font-size|position|left|top|right|text-indent|overflow|overflow-x|overflow-y|height|max-height|width|clip|clip-path|color|background|background-color)$/;
  function styleRules(): Map<Element, Record<string, string>> {
    if (sheetStyles) return sheetStyles;
    sheetStyles = new Map();
    const blocks = doc.querySelectorAll('style');
    for (let b = 0; b < blocks.length; b++) {
      const css = (blocks[b]!.textContent ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
      // Drop @media/@supports/... blocks entirely (conditional; we cannot evaluate them).
      const flat = css.replace(/@[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
      const re = /([^{}]+)\{([^{}]*)\}/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(flat))) {
        const all: Record<string, string> = {};
        parseDecls(m[2]!, all);
        const decls: Record<string, string> = {};
        for (const k of Object.keys(all)) if (VIS_PROPS.test(k)) decls[k] = all[k]!;
        if (!Object.keys(decls).length) continue;
        for (const sel of m[1]!.split(',')) {
          const s = sel.trim();
          if (!s || /::?(before|after|hover|focus|active|visited|placeholder|selection)/i.test(s)) continue;
          let els: NodeListOf<Element>;
          try {
            els = doc.querySelectorAll(s);
          } catch {
            continue;
          }
          for (let i = 0; i < els.length; i++) {
            const e = els[i]!;
            const cur = sheetStyles.get(e) ?? {};
            Object.assign(cur, decls);
            sheetStyles.set(e, cur);
          }
        }
      }
    }
    return sheetStyles;
  }

  const EMPTY_STYLE: Record<string, string> = {};
  function staticStyle(el: Element): Record<string, string> {
    const sheet = styleRules().get(el);
    const s = attr(el, 'style');
    if (!s) return sheet ?? EMPTY_STYLE;
    const out: Record<string, string> = sheet ? { ...sheet } : {};
    parseDecls(s, out);
    return out;
  }

  function px(v: string | undefined): number {
    if (v === undefined) return NaN;
    const n = parseFloat(v);
    return /^-?[\d.]+(px)?$/.test(v.trim()) || n === 0 ? n : NaN;
  }

  function hasDirectText(el: Element): boolean {
    const kids = el.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i]!;
      if (k.nodeType === 3 && collapse(k.nodeValue) !== '') return true;
    }
    return false;
  }

  function parseColor(c: string): [number, number, number, number] | null {
    const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)/.exec(c);
    if (m) {
      let a = m[4] === undefined ? 1 : parseFloat(m[4]);
      if (m[4] && m[4].endsWith('%')) a = a / 100;
      return [parseFloat(m[1]!), parseFloat(m[2]!), parseFloat(m[3]!), a];
    }
    const h = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
    if (h) {
      const x = h[1]!.length === 3 ? h[1]!.split('').map((d) => d + d).join('') : h[1]!;
      return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16), 1];
    }
    if (c.trim() === 'white') return [255, 255, 255, 1];
    if (c.trim() === 'black') return [0, 0, 0, 1];
    if (c.trim() === 'transparent') return [0, 0, 0, 0];
    return null;
  }

  function luminance(c: [number, number, number, number]): number {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  }

  function contrast(a: [number, number, number, number], b: [number, number, number, number]): number {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  const bgCache = new Map<Element, [number, number, number, number]>();
  function effectiveBg(el: Element): [number, number, number, number] {
    const hit = bgCache.get(el);
    if (hit) return hit;
    let res: [number, number, number, number] = [255, 255, 255, 1];
    for (let p: Element | null = el; p; p = p.parentElement) {
      const c = parseColor(getStyle!(p).backgroundColor);
      if (c && c[3] >= 0.9) {
        res = c;
        break;
      }
      if (getStyle!(p).backgroundImage !== 'none') {
        // Text over an image: we cannot judge contrast; assume visible.
        res = [-1, -1, -1, -1];
        break;
      }
    }
    bgCache.set(el, res);
    return res;
  }

  /** isHiddenSelf results for this call (snapshot, markdown and name computation ask about the same elements many times). */
  const hiddenCache = new Map<Element, boolean>();
  /** True if the element itself (not counting ancestors) makes its subtree non-rendered. */
  function isHiddenSelf(el: Element): boolean {
    const hit = hiddenCache.get(el);
    if (hit !== undefined) return hit;
    const res = computeHiddenSelf(el);
    hiddenCache.set(el, res);
    return res;
  }

  function computeHiddenSelf(el: Element): boolean {
    if (el.hasAttribute('hidden')) return true;
    if (attr(el, 'aria-hidden') === 'true') return true;
    const t = tagOf(el);
    if (t === 'input' && (attr(el, 'type') ?? '').toLowerCase() === 'hidden') return true;
    if (t === 'dialog' && !el.hasAttribute('open')) return true;
    if (t === 'details') return false;
    if (layout && win && getStyle) {
      const cs = getStyle(el);
      if (cs.display === 'none') return true;
      if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
      if (parseFloat(cs.opacity) <= 0.05) return true;
      if (cs.display === 'contents') return false;
      const textual = hasDirectText(el);
      if (textual && parseFloat(cs.fontSize) <= 2) return true;
      const r = el.getBoundingClientRect();
      const sx = win.scrollX;
      const sy = win.scrollY;
      // Positioned far outside the document (classic off-screen text).
      if (r.width > 0 && (r.right + sx <= -100 || r.bottom + sy <= -100)) return true;
      if (parseFloat(cs.textIndent) <= -500) return true;
      // Clipped to nothing: sr-only patterns, height:0 + overflow:hidden.
      const clipsOverflow = /hidden|clip/.test(cs.overflow + ' ' + cs.overflowX + ' ' + cs.overflowY);
      if (clipsOverflow && (r.width <= 1 || r.height <= 1) && collapse(el.textContent) !== '') return true;
      if (/rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)/.test(cs.clip) || /inset\(\s*(50|100)%/.test(cs.clipPath)) return true;
      // Text drawn in (nearly) the background colour.
      if (textual) {
        const fg = parseColor(cs.color);
        if (fg && fg[3] <= 0.05) return true;
        if (fg) {
          const bg = effectiveBg(el);
          if (bg[0] >= 0 && contrast(fg, bg) < 1.25) return true;
        }
      }
      return false;
    }
    const st = staticStyle(el);
    if (st['display'] === 'none') return true;
    if (st['visibility'] === 'hidden' || st['visibility'] === 'collapse') return true;
    if (st['opacity'] !== undefined && parseFloat(st['opacity']) <= 0.05) return true;
    if (px(st['font-size']) <= 2) return true;
    if ((st['position'] === 'absolute' || st['position'] === 'fixed') && (px(st['left']) <= -500 || px(st['top']) <= -500 || px(st['right']) <= -500)) return true;
    if (px(st['text-indent']) <= -500) return true;
    const clips = /hidden|clip/.test((st['overflow'] ?? '') + (st['overflow-x'] ?? '') + (st['overflow-y'] ?? ''));
    if (clips && (px(st['height']) <= 1 || px(st['max-height']) <= 1 || px(st['width']) <= 1)) return true;
    if (/rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)/.test(st['clip'] ?? '') || /inset\(\s*(50|100)%/.test(st['clip-path'] ?? '')) return true;
    if (st['color'] && (st['background'] || st['background-color'])) {
      const fg = parseColor(st['color']);
      const bg = parseColor((st['background-color'] ?? st['background'])!);
      if (fg && bg && bg[3] >= 0.9 && contrast(fg, bg) < 1.25) return true;
    }
    return conventionallyHidden(el);
  }

  /**
   * No-layout engines cannot evaluate external stylesheets. These are the hiding conventions
   * that do not depend on the stylesheet's content and that real pages use heavily: utility
   * classes (`hidden`, `d-none`, ...; not when a breakpoint class shows the element again), CSS checkbox-hack popups (an unchecked
   * `aria-haspopup` checkbox followed by its menu), disclosure content whose controller says
   * `aria-expanded="false"`, and "skip to content" links.
   */
  // Screen-reader-only classes are deliberately absent: that text is part of accessible names.
  const HIDDEN_CLASS = /^(hidden|d-none|hide|is-hidden|u-hidden|invisible)$/;
  const SHOWN_AT_BREAKPOINT = /^(d-(sm|md|lg|xl|xxl)-|(sm|md|lg|xl|2xl):)(block|flex|inline|inline-block|inline-flex|grid|inline-grid|table|table-cell|contents|flow-root|list-item)$/;
  let collapsedIds: Set<string> | undefined;
  let popupClosed: Set<Element> | undefined;
  let autocollapse: number | undefined;
  function collapsedTable(table: Element): boolean {
    const tokens = (attr(table, 'class') ?? '').split(/\s+/);
    if (!tokens.includes('mw-collapsible')) return false;
    if (tokens.includes('mw-collapsed')) return true;
    if (!tokens.includes('autocollapse')) return false;
    // MediaWiki collapses "autocollapse" boxes when the page has more than one.
    if (autocollapse === undefined) autocollapse = doc.querySelectorAll('.autocollapse').length;
    return autocollapse > 1;
  }
  function conventionallyHidden(el: Element): boolean {
    const cls = attr(el, 'class');
    if (cls) {
      const tokens = cls.split(/\s+/);
      if (tokens.some((c) => HIDDEN_CLASS.test(c)) && !tokens.some((c) => SHOWN_AT_BREAKPOINT.test(c))) return true;
      // Bootstrap collapse panels are display:none until `.show` (`.in` in Bootstrap 3); a navbar's collapse shows on desktop.
      if (tokens.includes('collapse') && !tokens.includes('show') && !tokens.includes('in') && !tokens.includes('navbar-collapse')) return true;
    }
    const t = tagOf(el);
    // MediaWiki collapsible tables (navboxes): only the title row shows until expanded.
    if (t === 'tr') {
      const table = el.closest('table');
      if (table && collapsedTable(table) && el !== table.querySelector('tr')) return true;
    }
    if (t !== 'label' && t !== 'input') {
      if (!popupClosed) {
        // Elements after an unchecked aria-haspopup checkbox (`:not(:checked) ~ .menu`), built once.
        popupClosed = new Set();
        const boxes = doc.querySelectorAll('input[aria-haspopup]');
        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i]!;
          const hp = attr(b, 'aria-haspopup');
          if ((attr(b, 'type') ?? '').toLowerCase() !== 'checkbox' || hp === 'false' || isChecked(b)) continue;
          for (let s = b.nextElementSibling; s; s = s.nextElementSibling) {
            if (popupClosed.has(s)) break;
            popupClosed.add(s);
          }
        }
      }
      if (popupClosed.has(el)) return true;
    }
    const id = attr(el, 'id');
    if (id) {
      if (!collapsedIds) {
        collapsedIds = new Set();
        const ctl = doc.querySelectorAll('[aria-expanded="false"][aria-controls]');
        for (let i = 0; i < ctl.length; i++) {
          const c = ctl[i]!;
          if (roleOf(c) === 'combobox' || tagOf(c) === 'input') continue;
          for (const x of (attr(c, 'aria-controls') ?? '').split(/\s+/)) if (x) collapsedIds.add(x);
        }
      }
      if (collapsedIds.has(id)) return true;
    }
    if (t === 'a' && /^#/.test(attr(el, 'href') ?? '') && /^(skip|jump) to\b/i.test(collapse(el.textContent))) return true;
    return false;
  }

  function closedDetailsHides(el: Element): boolean {
    // Content of a closed <details> (other than its <summary>) is not rendered.
    const p = el.parentElement;
    return !!p && tagOf(p) === 'details' && !p.hasAttribute('open') && tagOf(el) !== 'summary';
  }

  function inViewport(el: Element): boolean | undefined {
    if (!layout || !win) return undefined;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return r.bottom > 0 && r.right > 0 && r.top < win.innerHeight && r.left < win.innerWidth;
  }

  function roleOf(el: Element): string | null {
    const explicit = collapse(attr(el, 'role')).split(' ')[0];
    if (explicit && explicit !== 'presentation' && explicit !== 'none' && explicit !== 'generic') return explicit;
    if (explicit === 'presentation' || explicit === 'none') return null;
    const t = tagOf(el);
    switch (t) {
      case 'a':
      case 'area':
        return el.hasAttribute('href') ? 'link' : null;
      case 'button':
        return 'button';
      case 'summary':
        return 'button';
      case 'input': {
        const type = (attr(el, 'type') ?? 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') return 'button';
        if (type === 'hidden') return null;
        return 'textbox';
      }
      case 'select':
        return el.hasAttribute('multiple') || parseInt(attr(el, 'size') ?? '1', 10) > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'aside':
        return 'complementary';
      case 'header':
      case 'footer':
        return el.closest('article, aside, main, nav, section') ? null : t === 'header' ? 'banner' : 'contentinfo';
      case 'form':
        return 'form';
      case 'section':
        return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null;
      case 'article':
        return 'article';
      case 'dialog':
        return 'dialog';
      case 'ul':
      case 'ol':
      case 'menu':
        return 'list';
      case 'li':
        return 'listitem';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'img':
        return attr(el, 'alt') === '' ? null : 'img';
      case 'fieldset':
        return 'group';
      case 'progress':
        return 'progressbar';
      case 'meter':
        return 'meter';
      case 'iframe':
      case 'frame':
        return 'iframe';
      case 'option':
        return null; // folded into the parent select
      default:
        return null;
    }
  }

  function isInteractive(el: Element, role: string | null): boolean {
    if (el.hasAttribute('disabled') && tagOf(el) !== 'a') return true; // still reported, flagged disabled
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('contenteditable') && attr(el, 'contenteditable') !== 'false') return true;
    if (el.hasAttribute('onclick')) return true;
    const ti = attr(el, 'tabindex');
    if (ti !== null && parseInt(ti, 10) >= 0 && role !== null) return true;
    if (role === 'img') return hoverableImage(el);
    return false;
  }

  const HOVER_HINT = /avatar|profile[-_ ]?(pic|photo|image|img)|user[-_ ]?(pic|photo|image|img)|tooltip|hovercard|popover/i;
  /**
   * Images that can be acted on although they are not links or buttons: avatars and images in
   * hover targets (tooltips, hover cards). They get a ref so an agent can hover them. Images
   * inside a link or button are reached through that control instead.
   */
  function hoverableImage(el: Element): boolean {
    if (el.closest('a[href], button, [role="button"], [role="link"], summary, label')) return false;
    if (el.hasAttribute('title') || el.hasAttribute('onmouseover') || el.hasAttribute('onmouseenter') || el.hasAttribute('usemap')) return true;
    if (HOVER_HINT.test(`${attr(el, 'class') ?? ''} ${attr(el, 'alt') ?? ''} ${attr(el, 'src') ?? ''}`)) return true;
    let p = el.parentElement;
    for (let i = 0; p && i < 3; i++, p = p.parentElement) {
      if (p.hasAttribute('title') || p.hasAttribute('aria-describedby') || p.hasAttribute('aria-haspopup') || p.hasAttribute('onmouseover') || p.hasAttribute('onmouseenter')) return true;
      if (p.hasAttribute('data-tooltip') || p.hasAttribute('data-tip') || p.hasAttribute('data-hovercard-url') || p.hasAttribute('data-hovercard-type')) return true;
      if (HOVER_HINT.test(attr(p, 'class') ?? '')) return true;
    }
    return false;
  }

  /** Text of a subtree, using img alt for images and skipping non-rendered parts and form controls. */
  function textOf(node: Node, skipControls: boolean): string {
    let out = '';
    const kids = node.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]!;
      if (c.nodeType === 3) out += c.nodeValue ?? '';
      else if (c.nodeType === 1) {
        const e = c as Element;
        const t = tagOf(e);
        if (SKIP_TAGS.has(t)) continue;
        if (isHiddenSelf(e)) continue;
        if (skipControls && (t === 'select' || t === 'textarea' || t === 'input' || t === 'option')) continue;
        if (t === 'img') out += ' ' + (attr(e, 'alt') ?? '') + ' ';
        else if (t === 'br') out += ' ';
        else out += ' ' + textOf(e, skipControls) + ' ';
      }
    }
    return out;
  }

  /** `label[for]` elements by target id, built once per call. */
  let labelsFor: Map<string, Element[]> | undefined;
  function labelText(el: Element): string {
    const id = attr(el, 'id');
    if (id) {
      if (!labelsFor) {
        labelsFor = new Map();
        const labels = doc.querySelectorAll('label[for]');
        for (let i = 0; i < labels.length; i++) {
          const l = labels[i]!;
          const f = attr(l, 'for') ?? '';
          const list = labelsFor.get(f);
          if (list) list.push(l);
          else labelsFor.set(f, [l]);
        }
      }
      for (const l of labelsFor.get(id) ?? []) {
        const t = collapse(textOf(l, true));
        if (t) return t;
      }
    }
    const wrap = el.closest('label');
    if (wrap) {
      const t = collapse(textOf(wrap, true));
      if (t) return t;
    }
    return '';
  }

  function accName(el: Element, role: string | null): string {
    const lb = attr(el, 'aria-labelledby');
    if (lb) {
      const parts: string[] = [];
      for (const id of lb.split(/\s+/)) {
        const ref = id ? doc.getElementById(id) : null;
        if (ref) parts.push(collapse(textOf(ref, false)));
      }
      const s = collapse(parts.join(' '));
      if (s) return s;
    }
    const al = collapse(attr(el, 'aria-label'));
    if (al) return al;
    const t = tagOf(el);
    if (t === 'input' || t === 'select' || t === 'textarea') {
      const type = (attr(el, 'type') ?? '').toLowerCase();
      if (t === 'input' && (type === 'submit' || type === 'reset' || type === 'button')) {
        return collapse(attr(el, 'value')) || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
      }
      if (t === 'input' && type === 'image') return collapse(attr(el, 'alt')) || collapse(attr(el, 'value')) || 'Submit';
      // A file input's own button reads "Choose File(s)" (Chromium's accessible name too).
      if (t === 'input' && type === 'file') return labelText(el) || collapse(attr(el, 'title')) || (el.hasAttribute('multiple') ? 'Choose Files' : 'Choose File');
      return labelText(el) || collapse(attr(el, 'placeholder')) || collapse(attr(el, 'aria-placeholder')) || collapse(attr(el, 'title'));
    }
    if (t === 'img' || t === 'area') return collapse(attr(el, 'alt')) || collapse(attr(el, 'title'));
    if (t === 'fieldset') {
      const lg = el.querySelector('legend');
      return lg ? collapse(textOf(lg, false)) : '';
    }
    if (t === 'table') {
      const cap = el.querySelector('caption');
      return cap ? collapse(textOf(cap, false)) : '';
    }
    if (t === 'iframe' || t === 'frame') return collapse(attr(el, 'title') ?? attr(el, 'name'));
    if (role && (LEAF_ROLES.has(role) || role === 'gridcell')) {
      const s = collapse(textOf(el, false));
      if (s) return s;
      // icon-only controls: svg <title>
      const st = el.querySelector('svg title');
      if (st) return collapse(st.textContent);
    }
    return collapse(attr(el, 'title'));
  }

  function controlValue(el: Element): string {
    const v = (el as HTMLInputElement).value;
    if (typeof v === 'string') return v;
    return attr(el, 'value') ?? '';
  }

  function isChecked(el: Element): boolean {
    const c = (el as HTMLInputElement).checked;
    if (typeof c === 'boolean') return c;
    return el.hasAttribute('checked');
  }

  function isSecretField(el: Element, name: string): boolean {
    const t = tagOf(el);
    if (t !== 'input' && t !== 'textarea' && !el.hasAttribute('contenteditable')) return false;
    const type = (attr(el, 'type') ?? '').toLowerCase();
    if (type === 'password') return true;
    if (SECRET_AUTOCOMPLETE.test(attr(el, 'autocomplete') ?? '')) return true;
    const hints = [attr(el, 'name'), attr(el, 'id'), name, attr(el, 'placeholder')].filter(Boolean).join(' ');
    return SECRET_HINT.test(hints);
  }

  /** How many elements carry each id (built once per call; a path may only anchor on a unique id). */
  let idCounts: Map<string, number> | undefined;
  function uniqueId(id: string): boolean {
    if (!idCounts) {
      idCounts = new Map();
      const all = doc.querySelectorAll('[id]');
      for (let i = 0; i < all.length; i++) {
        const v = attr(all[i]!, 'id') ?? '';
        idCounts.set(v, (idCounts.get(v) ?? 0) + 1);
      }
    }
    return idCounts.get(id) === 1;
  }
  /** `:nth-of-type` index of every element, filled one parent at a time (linear in the page, not per element). */
  const typeIndex = new Map<Element, number>();
  function nthOfType(el: Element): number {
    const hit = typeIndex.get(el);
    if (hit !== undefined) return hit;
    const p = el.parentElement;
    if (!p) return 1;
    const seen = new Map<string, number>();
    const kids = p.children;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i]!;
      const t = tagOf(k);
      const n = (seen.get(t) ?? 0) + 1;
      seen.set(t, n);
      typeIndex.set(k, n);
    }
    return typeIndex.get(el) ?? 1;
  }
  /** Structural CSS path used to re-locate the element in another engine's DOM (see `adopt`). */
  function cssPath(el: Element): string | undefined {
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur.nodeType === 1) {
      const t = tagOf(cur);
      const id = attr(cur, 'id');
      if (id && /^[A-Za-z][\w-]*$/.test(id) && uniqueId(id)) {
        parts.unshift('#' + id);
        return parts.join(' > ');
      }
      if (t === 'html') {
        parts.unshift('html');
        return parts.join(' > ');
      }
      const parent: Element | null = cur.parentElement;
      if (!parent) {
        // Detached or inside a shadow root: not addressable by a document-level path.
        return undefined;
      }
      parts.unshift(`${t}:nth-of-type(${nthOfType(cur)})`);
      cur = parent;
    }
    return parts.length ? parts.join(' > ') : undefined;
  }

  function refFor(el: Element): string {
    const existing = state.byEl.get(el);
    if (existing) {
      const live = state.byRef.get(existing);
      if (live && live.deref() === el) return existing;
    }
    const ref = refPrefix + 'e' + ++state.counter;
    state.byEl.set(el, ref);
    state.byRef.set(ref, weak(el));
    return ref;
  }

  function lookup(ref: string): Element | null {
    const w = state.byRef.get(ref);
    const el = w ? w.deref() : undefined;
    if (!el || !el.isConnected) return null;
    return el;
  }

  // ---------------------------------------------------------------- snapshot
  function snapshot(cmd: Extract<AgentCommand, { cmd: 'snapshot' }>): RawSnapshot {
    // Refs never repeat within a document: the engine passes the highest number it has
    // handed out for this document (and frame prefix) since the last navigation.
    if (state.counter < cmd.seed) state.counter = cmd.seed;
    const hidden = { count: 0, samples: [] as string[] };
    const base = baseFor(cmd.baseUrl);
    const BREAK: RawNode = { role: '#break', tag: '#break' };
    // Hard caps so a pathological page (tens of thousands of nodes) stays near-linear and
    // bounded; the snapshot says where it stopped.
    const MAX_OUT = cmd.maxNodes ?? 20000;
    const MAX_VISIT = MAX_OUT * 10;
    let produced = 0;
    let visited = 0;
    let truncatedAt = 0;
    /** Ordinal of each interactive element among those with the same tag, name and href (fallback key for `adopt`). */
    const ordinals = new Map<string, number>();

    function noteHidden(el: Element) {
      const s = collapse(el.textContent);
      if (!s) return;
      hidden.count++;
      if (hidden.samples.length < 10) hidden.samples.push(clip(s, 300));
    }

    // Pagination: rel=next/prev, a pager container, or a link named like a pager control.
    // Page-number links ("2", "3") only count inside a pager container.
    function isPager(el: Element, name: string): boolean {
      if (/(^|\s)(next|prev|previous)(\s|$)/i.test(attr(el, 'rel') ?? '')) return true;
      const label = name.replace(/\s+/g, ' ').trim();
      if (PAGER_NAME.test(label)) return true;
      let c: Element | null = el.parentElement;
      for (let i = 0; c && i < 4; i++, c = c.parentElement) {
        const hint = `${attr(c, 'aria-label') ?? ''} ${attr(c, 'class') ?? ''} ${attr(c, 'id') ?? ''}`;
        if (PAGER_CONTAINER.test(hint)) return /^[‹«<]?\s*\d{1,5}\s*[›»>]?$/.test(label) || /^(first|last|[‹«›»<>]{1,2})$/i.test(label);
        const t = tagOf(c);
        if (t === 'body' || t === 'main' || t === 'article') break;
      }
      return false;
    }

    function describeElement(el: Element, role: string, interactive: boolean, flagHidden: boolean): RawNode {
      const t = tagOf(el);
      const name = clip(accName(el, role), 120);
      const n: RawNode = { role, tag: t };
      if (name) n.name = name;
      if (flagHidden) n.hidden = true;
      if (interactive) {
        n.interactive = true;
        n.ref = refFor(el);
        const p = cssPath(el);
        if (p) n.path = p;
        const okey = t + '|' + name + '|' + (role === 'link' ? (attr(el, 'href') ?? '') : '');
        const nth = (ordinals.get(okey) ?? 0) + 1;
        ordinals.set(okey, nth);
        n.nth = nth;
      }
      const vp = inViewport(el);
      if (vp !== undefined) n.inViewport = vp;
      if (role === 'heading') {
        const lvl = /^h([1-6])$/.exec(t);
        n.level = lvl ? parseInt(lvl[1]!, 10) : parseInt(attr(el, 'aria-level') ?? '2', 10);
      }
      if (role === 'link') {
        const h = attr(el, 'href');
        if (h !== null) n.href = absUrl(h, base);
        if (h !== null && isPager(el, name)) n.pager = true;
      }
      if (t === 'input' || t === 'textarea' || t === 'select' || el.hasAttribute('contenteditable')) {
        const type = t === 'input' ? (attr(el, 'type') ?? 'text').toLowerCase() : t;
        if (t === 'input') n.inputType = type;
        if (el.hasAttribute('required') || attr(el, 'aria-required') === 'true') n.required = true;
        if (el.hasAttribute('readonly')) n.readonly = true;
        const secret = isSecretField(el, name);
        if (type === 'checkbox' || type === 'radio') {
          n.checked = isChecked(el);
        } else if (t === 'select') {
          const opts = el.querySelectorAll('option');
          const labels: string[] = [];
          const chosen: string[] = [];
          for (let i = 0; i < opts.length; i++) {
            const o = opts[i]! as HTMLOptionElement;
            const label = collapse(o.textContent) || collapse(attr(o, 'label')) || collapse(attr(o, 'value'));
            if (labels.length < 25) labels.push(clip(label, 60));
            const sel = typeof o.selected === 'boolean' ? o.selected : o.hasAttribute('selected');
            if (sel) chosen.push(label);
          }
          if (!chosen.length && opts.length && !el.hasAttribute('multiple')) {
            const o = opts[0]!;
            chosen.push(collapse(o.textContent));
          }
          if (opts.length > 25) labels.push(`… +${opts.length - 25} more`);
          n.options = labels;
          if (chosen.length) n.value = chosen.join(', ');
        } else if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
          // name already holds the label
        } else if (type === 'file') {
          // never expose local file paths
        } else {
          const v = el.hasAttribute('contenteditable') && t !== 'input' && t !== 'textarea' ? collapse(el.textContent) : controlValue(el);
          if (secret) {
            n.secret = true;
            n.hasValue = v.length > 0;
          } else if (v) {
            n.value = clip(v, 200);
          }
        }
      }
      if (el.hasAttribute('disabled') || attr(el, 'aria-disabled') === 'true') n.disabled = true;
      const exp = attr(el, 'aria-expanded');
      if (exp === 'true') n.expanded = true;
      else if (exp === 'false') n.expanded = false;
      if (t === 'details') n.expanded = el.hasAttribute('open');
      if (t === 'summary' && el.parentElement && tagOf(el.parentElement) === 'details') n.expanded = el.parentElement.hasAttribute('open');
      const sel = attr(el, 'aria-selected');
      if (sel === 'true') n.selected = true;
      const ac = attr(el, 'aria-checked');
      if (ac === 'true') n.checked = true;
      else if (ac === 'false') n.checked = false;
      else if (ac === 'mixed') n.checked = 'mixed';
      return n;
    }

    function walkChildren(parent: Node, out: RawNode[], hiddenCtx: boolean, textAllowed: boolean) {
      const kids: Node[] = [];
      const cn = parent.childNodes;
      for (let i = 0; i < cn.length; i++) kids.push(cn[i]!);
      const sr = (parent as Element).shadowRoot;
      if (sr) {
        const sk = sr.childNodes;
        for (let i = 0; i < sk.length; i++) kids.push(sk[i]!);
      }
      for (const k of kids) walk(k, out, hiddenCtx, textAllowed);
    }

    function walk(node: Node, out: RawNode[], hiddenCtx: boolean, textAllowed: boolean) {
      if (truncatedAt) return;
      if (produced >= MAX_OUT || visited >= MAX_VISIT) {
        truncatedAt = produced;
        return;
      }
      if (node.nodeType === 3) {
        if (!textAllowed) return;
        const s = collapse(node.nodeValue);
        if (!s) return;
        produced++;
        const tn: RawNode = { role: 'text', tag: '#text', text: s };
        if (hiddenCtx) tn.hidden = true;
        const pe = node.parentElement;
        if (pe) {
          const vp = inViewport(pe);
          if (vp !== undefined) tn.inViewport = vp;
        }
        out.push(tn);
        return;
      }
      if (node.nodeType !== 1) return;
      visited++;
      const el = node as Element;
      const t = tagOf(el);
      if (SKIP_TAGS.has(t)) return;
      if (t === 'br') {
        out.push(BREAK);
        return;
      }
      let isHidden = hiddenCtx;
      if (!isHidden && (isHiddenSelf(el) || closedDetailsHides(el))) {
        if (!cmd.includeHidden) {
          noteHidden(el);
          return;
        }
        isHidden = true;
      }
      if (hiddenCtx && !cmd.includeHidden) return;

      const role = roleOf(el);
      const interactive = isInteractive(el, role);
      const effRole = role ?? (interactive ? 'generic' : null);
      const block = !INLINE_TAGS.has(t);

      if (!effRole) {
        // A <label> bound to a control is already that control's name: don't repeat it.
        const labelText = t === 'label' && (el.querySelector('input, select, textarea') || (attr(el, 'for') && doc.getElementById(attr(el, 'for')!)));
        if (block) out.push(BREAK);
        walkChildren(el, out, isHidden, textAllowed && !labelText);
        if (block) out.push(BREAK);
        return;
      }

      produced++;
      const n = describeElement(el, effRole, interactive, isHidden);
      const kids: RawNode[] = [];
      if (LEAF_ROLES.has(effRole) || t === 'select' || t === 'textarea') {
        // Name already summarises the text; only keep nested actionable elements.
        if (t !== 'select' && t !== 'textarea') walkChildren(el, kids, isHidden, false);
      } else if (t === 'tr') {
        const cells = el.children;
        for (let i = 0; i < cells.length; i++) {
          if (i > 0) kids.push({ role: 'text', tag: '#text', text: '|' });
          // Walk the cell's content directly so cells merge into one "a | b | c" line.
          walkChildren(cells[i]!, kids, isHidden, textAllowed);
        }
      } else {
        walkChildren(el, kids, isHidden, textAllowed);
      }
      const merged = mergeText(kids);
      if (merged.length) n.children = merged;
      if (block) out.push(BREAK);
      out.push(n);
      if (block) out.push(BREAK);
    }

    function mergeText(list: RawNode[]): RawNode[] {
      const res: RawNode[] = [];
      let prevText: RawNode | null = null;
      for (const n of list) {
        if (n === BREAK) {
          prevText = null;
          continue;
        }
        if (n.role === 'text') {
          if (prevText && !!prevText.hidden === !!n.hidden) {
            prevText.text = prevText.text + ' ' + n.text;
            if (n.inViewport) prevText.inViewport = true;
            continue;
          }
          const copy: RawNode = { ...n };
          res.push(copy);
          prevText = copy;
          continue;
        }
        prevText = null;
        res.push(n);
      }
      for (const n of res) {
        if (n.role === 'text' && n.text) {
          n.text = clip(n.text.replace(/\s+([.,;:!?)])/g, '$1').replace(/\s*\|\s*/g, ' | '), cmd.maxTextLength);
        }
      }
      return res.filter((n) => n.role !== 'text' || (n.text && n.text !== '|'));
    }

    const raw: RawNode[] = [];
    const body = doc.body ?? doc.documentElement;
    if (body) walkChildren(body, raw, false, true);
    const nodes = mergeText(raw);
    const snap: RawSnapshot = {
      url: cmd.baseUrl,
      title: collapse(doc.title),
      layout,
      nodes,
      hiddenText: hidden,
    };
    if (truncatedAt) snap.truncatedAt = truncatedAt;
    if (looksLikeAppShell(nodes)) snap.appShell = true;
    if (layout && win) {
      snap.viewport = {
        width: win.innerWidth,
        height: win.innerHeight,
        scrollX: Math.round(win.scrollX),
        scrollY: Math.round(win.scrollY),
        scrollHeight: doc.documentElement ? doc.documentElement.scrollHeight : 0,
      };
    }
    return snap;
  }

  /**
   * A client-rendered app whose scripts have not run (or not finished): almost no text, the
   * text there is a loading placeholder or the app's mount point is empty, and the page has
   * scripts that would render it.
   */
  function looksLikeAppShell(nodes: RawNode[]): boolean {
    let textLen = 0;
    let loading = false;
    const LOADING = /^(loading|please wait|initiali[sz]ing|one moment)\b/i;
    const visit = (list: RawNode[]) => {
      for (const n of list) {
        if (textLen > 300) return;
        const s = n.role === 'text' ? (n.text ?? '') : (n.name ?? '');
        textLen += s.length;
        if (s && LOADING.test(s.trim())) loading = true;
        if (n.children) visit(n.children);
      }
    };
    visit(nodes);
    if (textLen > 300) return false;
    if (!doc.querySelector('script[src], script[type="module"]')) return false;
    if (loading) return true;
    const roots = doc.querySelectorAll('#root, #app, #__next, #__nuxt, #___gatsby, #svelte, app-root, [data-reactroot], [ng-app]');
    for (let i = 0; i < roots.length; i++) if (collapse(roots[i]!.textContent) === '' && roots[i]!.children.length === 0) return true;
    return false;
  }

  // ---------------------------------------------------------------- text / markdown / links
  function visibleText(root: Element): string {
    const BLOCK_SEP = '\n';
    let out = '';
    function rec(n: Node) {
      if (n.nodeType === 3) {
        out += (n.nodeValue ?? '').replace(/\s+/g, ' ');
        return;
      }
      if (n.nodeType !== 1) return;
      const e = n as Element;
      const t = tagOf(e);
      if (SKIP_TAGS.has(t) || isHiddenSelf(e) || closedDetailsHides(e)) return;
      if (t === 'br') {
        out += '\n';
        return;
      }
      if (t === 'img') {
        const alt = collapse(attr(e, 'alt'));
        if (alt) out += ' ' + alt + ' ';
        return;
      }
      const block = !INLINE_TAGS.has(t);
      if (block) out += BLOCK_SEP;
      const kids = e.childNodes;
      for (let i = 0; i < kids.length; i++) rec(kids[i]!);
      if (t === 'td' || t === 'th') out += '\t';
      if (block) out += BLOCK_SEP;
    }
    rec(root);
    return out
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter((l, i, arr) => l.length > 0 || (i > 0 && arr[i - 1]!.length > 0))
      .join('\n')
      .trim();
  }

  const CHROME_ROLES = new Set(['navigation', 'complementary', 'banner', 'contentinfo', 'search']);
  /** Page chrome: navigation, sidebars, site header/footer (a header/footer inside content is not chrome). */
  function isChrome(e: Element): boolean {
    const t = tagOf(e);
    if (t === 'nav' || t === 'aside') return true;
    const r = roleOf(e);
    return r !== null && CHROME_ROLES.has(r);
  }

  const PAGE_LINK = /^(next|previous|prev|older|newer|first|last)\b|\b(next|previous|older|newer) (page|posts|entries|results)\b|^[«»‹›<>←→]+$|^\d{1,4}$/i;
  const PAGER_CLASS = /pagina|pager\b|paging|page-numbers/i;
  /** A block of pagination links ("Next →", "« 1 2 3 »", rel=next/prev). */
  function isPagination(e: Element): boolean {
    if (PAGER_CLASS.test(`${attr(e, 'aria-label') ?? ''} ${attr(e, 'class') ?? ''} ${attr(e, 'id') ?? ''}`)) return true;
    const as = e.querySelectorAll('a[href]');
    if (!as.length || as.length > 40) return false;
    let pg = 0;
    for (let i = 0; i < as.length; i++) {
      const a = as[i]!;
      if (/(^|\s)(next|prev|previous)(\s|$)/i.test(attr(a, 'rel') ?? '')) return true;
      if (PAGE_LINK.test(collapse(a.textContent))) pg++;
    }
    return pg >= 1 && pg >= as.length * 0.6;
  }

  function hasText(e: Element): boolean {
    return collapse(e.textContent).length > 0;
  }

  /** `parent` holds page chrome (not pagination) outside `inner`. */
  function chromeOutside(parent: Element, inner: Element): boolean {
    const list = parent.querySelectorAll('nav, aside, header, footer, [role]');
    for (let i = 0; i < list.length; i++) {
      const x = list[i]!;
      if (inner.contains(x) || x.closest('article')) continue;
      if (isChrome(x) && !isPagination(x) && !hiddenInTree(x)) return true;
    }
    return false;
  }

  /**
   * Where the page's own content lives: `<main>` (or role=main); else a single `<article>`;
   * else, for repeated articles (product cards, posts, search results), their common
   * container widened to take in the listing's heading and pagination as long as no page
   * chrome comes with it; else the body (with chrome skipped while rendering).
   */
  function mainContentRoot(): Element | null {
    const body = doc.body ?? doc.documentElement;
    const mains = doc.querySelectorAll('main, [role="main"]');
    for (let i = 0; i < mains.length; i++) {
      const e = mains[i]!;
      if (!hiddenInTree(e) && hasText(e)) return e;
    }
    const arts: Element[] = [];
    const all = doc.querySelectorAll('article');
    for (let i = 0; i < all.length; i++) {
      const e = all[i]!;
      if (e.parentElement && e.parentElement.closest('article')) continue;
      if (!hiddenInTree(e) && hasText(e)) arts.push(e);
    }
    if (!arts.length) return body;
    if (arts.length === 1) return arts[0]!;
    let c: Element | null = arts[0]!.parentElement;
    while (c && !arts.every((a) => c!.contains(a))) c = c.parentElement;
    if (!c || c === body || c === doc.documentElement) return body;
    for (let p = c.parentElement; p && p !== body && p !== doc.documentElement && !chromeOutside(p, c); p = p.parentElement) c = p;
    return c;
  }

  const BLOCK_DISPLAY = /^(block|flex|grid|list-item|table|flow-root)$/;
  /** Inline-tag elements styled as blocks (`span { display: block }`) start a new paragraph. */
  function displaysAsBlock(e: Element): boolean {
    if (layout && getStyle) return BLOCK_DISPLAY.test(getStyle(e).display);
    const d = staticStyle(e)['display'];
    return d !== undefined && BLOCK_DISPLAY.test(d);
  }
  function isBlockElement(e: Element): boolean {
    const t = tagOf(e);
    return !INLINE_TAGS.has(t) || (t !== 'br' && t !== 'img' && t !== 'wbr' && displaysAsBlock(e));
  }

  /** UI inside code blocks that is not code: copy buttons, language labels, toolbars, line-number gutters. */
  const CODE_UI = /(^|[\s_-])(copy|clipboard|toolbar|code-language|language-label|lang-label|lineno|linenos|line-numbers?|gutter)([\s_-]|$)/i;
  function codeText(el: Element): string {
    let out = '';
    const kids = el.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i]!;
      if (k.nodeType === 3) out += k.nodeValue ?? '';
      else if (k.nodeType === 1) {
        const e = k as Element;
        const t = tagOf(e);
        if (t === 'br') out += '\n';
        else if (t === 'button' || t === 'input' || t === 'select' || t === 'textarea' || SKIP_TAGS.has(t)) continue;
        else if (isHiddenSelf(e) || CODE_UI.test(attr(e, 'class') ?? '')) continue;
        else out += codeText(e);
      }
    }
    return out;
  }
  function codeLanguage(el: Element): string {
    const m = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec(attr(el, 'class') ?? '');
    const l = m ? m[1]! : (attr(el, 'data-lang') ?? attr(el, 'data-language') ?? '');
    return l.replace(/[^\w+#.-]/g, '').slice(0, 20);
  }

  function markdown(baseUrl: string): string {
    const base = baseFor(baseUrl);
    const root = mainContentRoot();
    if (!root) return '';
    const fallbackToBody = root === doc.body || root === doc.documentElement;

    function inline(n: Node): string {
      if (n.nodeType === 3) return (n.nodeValue ?? '').replace(/\s+/g, ' ');
      if (n.nodeType !== 1) return '';
      const e = n as Element;
      const t = tagOf(e);
      if (SKIP_TAGS.has(t) || isHiddenSelf(e)) return '';
      const inner = () => {
        let s = '';
        const kids = e.childNodes;
        for (let i = 0; i < kids.length; i++) s = joinInline(s, kids[i]!, i > 0 ? kids[i - 1]! : null, inline(kids[i]!));
        return s;
      };
      switch (t) {
        case 'br':
          return '  \n';
        case 'a': {
          const text = collapse(inner());
          const href = attr(e, 'href');
          if (!href || /^javascript:/i.test(href) || !text) return text;
          // An image link keeps its image markdown intact: [![alt](src)](href).
          if (/^!\[[^\]]*\]\([^)\s]*\)$/.test(text)) return `[${text}](${absUrl(href, base)})`;
          return `[${text.replace(/([[\]])/g, '\\$1')}](${absUrl(href, base)})`;
        }
        case 'img': {
          const alt = collapse(attr(e, 'alt'));
          const src = attr(e, 'src');
          return alt && src && !/^data:/i.test(src) ? `![${alt}](${absUrl(src, base)})` : alt;
        }
        case 'strong':
        case 'b': {
          const s = collapse(inner());
          return s ? `**${s}**` : '';
        }
        case 'em':
        case 'i': {
          const s = collapse(inner());
          return s ? `_${s}_` : '';
        }
        case 'code': {
          const s = codeText(e).replace(/\s+/g, ' ').trim();
          return s ? '`' + s.replace(/`/g, '\\`') + '`' : '';
        }
        case 'button':
          return COPY_BUTTON.test(collapse(e.textContent)) ? '' : inner();
        default:
          return inner();
      }
    }

    /**
     * Append an inline piece. Two adjacent elements with no whitespace between them render
     * apart when the first ends a sentence or quotation and the second starts a word (block-
     * styled spans the no-layout engines cannot see: `<span>“…”</span><span>by …</span>`).
     */
    function joinInline(run: string, node: Node, prev: Node | null, piece: string): string {
      if (piece && prev && prev.nodeType === 1 && node.nodeType === 1 && /[.!?…"”’»)\]]$/.test(run) && /^[\p{L}\p{N}]/u.test(piece)) return run + ' ' + piece;
      return run + piece;
    }

    function tableRows(table: Element): Element[] {
      const rows: Element[] = [];
      const kids = table.children;
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i]!;
        const t = tagOf(k);
        if (t === 'tr') rows.push(k);
        else if (t === 'thead' || t === 'tbody' || t === 'tfoot') {
          const g = k.children;
          for (let j = 0; j < g.length; j++) if (tagOf(g[j]!) === 'tr') rows.push(g[j]!);
        }
      }
      return rows;
    }
    function cellsOf(tr: Element): Element[] {
      const out: Element[] = [];
      const kids = tr.children;
      for (let i = 0; i < kids.length; i++) {
        const t = tagOf(kids[i]!);
        if (t === 'td' || t === 'th') out.push(kids[i]!);
      }
      return out;
    }

    /**
     * Tables used for page layout (nested tables, presentation role, a single row or column,
     * many empty spacer cells, no header cells) are flattened into their content instead of
     * becoming markdown tables of tables.
     */
    function isLayoutTable(e: Element): boolean {
      const role = (attr(e, 'role') ?? '').toLowerCase();
      if (role === 'presentation' || role === 'none') return true;
      if (role === 'table' || role === 'grid' || role === 'treegrid') return false;
      if (e.querySelector('table')) return true;
      if (e.querySelector('caption, thead, th') || attr(e, 'summary')) return false;
      const rows = tableRows(e);
      if (rows.length < 2) return true;
      let cells = 0;
      let empty = 0;
      let maxCols = 0;
      for (const r of rows) {
        const cs = cellsOf(r);
        if (cs.length > maxCols) maxCols = cs.length;
        for (const c of cs) {
          cells++;
          if (!hasText(c) && !c.querySelector('img, input, select, textarea, button')) empty++;
        }
      }
      if (maxCols < 2) return true;
      return empty / Math.max(1, cells) >= 0.3;
    }

    /** One line per row (cells joined), rows grouped into paragraphs by empty spacer rows. */
    function layoutTable(e: Element, depth: number): string {
      let s = '';
      let pending = '';
      const flushRows = () => {
        if (pending) s += pending + '\n\n';
        pending = '';
      };
      for (const r of tableRows(e)) {
        if (isHiddenSelf(r)) continue;
        const parts: string[] = [];
        for (const c of cellsOf(r)) {
          if (isHiddenSelf(c)) continue;
          const out = children(c, depth).trim();
          if (out) parts.push(out);
        }
        if (!parts.length) {
          flushRows();
          continue;
        }
        if (parts.every((p) => !p.includes('\n'))) pending += (pending ? '\n' : '') + parts.join(' ');
        else {
          flushRows();
          s += parts.join('\n\n') + '\n\n';
        }
      }
      flushRows();
      return s;
    }

    function dataTable(e: Element): string {
      const rows: string[][] = [];
      const trs = tableRows(e);
      for (let r = 0; r < trs.length && r < 200; r++) {
        if (isHiddenSelf(trs[r]!)) continue;
        const cells: string[] = [];
        for (const td of cellsOf(trs[r]!)) cells.push(isHiddenSelf(td) ? '' : collapse(inline(td)).replace(/\|/g, '\\|'));
        if (cells.length) rows.push(cells);
      }
      if (!rows.length) return '';
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r: string[]) => '| ' + Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ') + ' |';
      return [line(rows[0]!), '| ' + Array.from({ length: width }, () => '---').join(' | ') + ' |', ...rows.slice(1).map(line)].join('\n') + '\n\n';
    }

    function codeBlock(e: Element): string {
      const codes: Element[] = [];
      const found = e.querySelectorAll('code');
      for (let i = 0; i < found.length; i++) {
        const c = found[i]!;
        if (c.parentElement && c.parentElement.closest('code')) continue;
        if (!hiddenInTree(c)) codes.push(c);
      }
      const parts = codes.length ? codes.map((c) => ({ lang: codeLanguage(c) || codeLanguage(e), text: codeText(c) })) : [{ lang: codeLanguage(e), text: codeText(e) }];
      let s = '';
      for (const p of parts) {
        const text = p.text.replace(/^\n+|\s+$/g, '');
        if (text) s += '```' + p.lang + '\n' + text + '\n```\n\n';
      }
      return s;
    }

    /** Inside skipped chrome, keep only pagination: a pager container or rel=next/prev links. */
    function paginationWithin(e: Element, depth: number): string {
      if (tagOf(e) !== 'form' && isPagination(e)) return children(e, depth);
      const box = e.querySelector('.pagination, .pager, [class*="pagination"], [aria-label*="agination"]');
      if (box && !hiddenInTree(box)) return children(box, depth);
      const rel = e.querySelectorAll('a[rel~="next"], a[rel~="prev"], a[rel~="previous"]');
      const links: string[] = [];
      for (let i = 0; i < rel.length; i++) if (!hiddenInTree(rel[i]!)) links.push(collapse(inline(rel[i]!)));
      return links.length ? links.join(' ') + '\n\n' : '';
    }

    function block(e: Element, depth: number): string {
      const t = tagOf(e);
      if (SKIP_TAGS.has(t) || isHiddenSelf(e) || closedDetailsHides(e)) return '';
      if (fallbackToBody && (t === 'form' || isChrome(e))) return paginationWithin(e, depth);
      const hm = /^h([1-6])$/.exec(t);
      if (hm) {
        const s = collapse(inline(e));
        return s ? `${'#'.repeat(parseInt(hm[1]!, 10))} ${s}\n\n` : '';
      }
      switch (t) {
        case 'p': {
          const s = inline(e).replace(/[ \t]+/g, ' ').trim();
          return s ? s + '\n\n' : '';
        }
        case 'pre':
          return codeBlock(e);
        case 'button':
          return COPY_BUTTON.test(collapse(e.textContent)) ? '' : children(e, depth);
        case 'blockquote': {
          const inner = children(e, depth).trim();
          return inner ? inner.split('\n').map((l) => '> ' + l).join('\n') + '\n\n' : '';
        }
        case 'ul':
        case 'ol': {
          let i = 0;
          let s = '';
          const items = e.children;
          for (let k = 0; k < items.length; k++) {
            const li = items[k]!;
            if (tagOf(li) !== 'li' || isHiddenSelf(li)) continue;
            i++;
            const marker = t === 'ol' ? `${i}.` : '-';
            let own = '';
            let nested = '';
            const kids = li.childNodes;
            for (let j = 0; j < kids.length; j++) {
              const c = kids[j]!;
              if (c.nodeType === 1 && (tagOf(c as Element) === 'ul' || tagOf(c as Element) === 'ol')) nested += block(c as Element, depth + 1);
              // Block content of an item stays on the item's line (a card's heading becomes bold text).
              else if (c.nodeType === 1 && isBlockElement(c as Element)) own += ' ' + collapse(block(c as Element, depth + 1).replace(/^#{1,6} (.+)$/gm, '**$1**'));
              else own = joinInline(own, c, j > 0 ? kids[j - 1]! : null, inline(c));
            }
            const line = collapse(own);
            if (!line && !nested) continue;
            s += `${'  '.repeat(depth)}${marker} ${line}\n${nested}`;
          }
          return depth === 0 && s ? s + '\n' : s;
        }
        case 'table':
          return isLayoutTable(e) ? layoutTable(e, depth) : dataTable(e);
        case 'hr':
          return '---\n\n';
        case 'img': {
          const s = inline(e);
          return s ? s + '\n\n' : '';
        }
        default:
          return children(e, depth);
      }
    }

    function children(e: Element, depth: number): string {
      let s = '';
      let run = '';
      const flush = () => {
        const r = run.replace(/[ \t]+/g, ' ').trim();
        if (r) s += r + '\n\n';
        run = '';
      };
      const kids = e.childNodes;
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]!;
        if (c.nodeType === 3 || (c.nodeType === 1 && !isBlockElement(c as Element))) run = joinInline(run, c, i > 0 ? kids[i - 1]! : null, inline(c));
        else if (c.nodeType === 1) {
          flush();
          s += block(c as Element, depth);
        }
      }
      flush();
      return s;
    }

    let out = children(root, 0);
    if (!fallbackToBody) {
      // Pagination outside the content root (a pager after <main>, next/prev links in a footer).
      const kept: Element[] = [];
      const cands = doc.querySelectorAll('.pagination, .pager, [class*="pagination"], nav, a[rel~="next"], a[rel~="prev"], a[rel~="previous"]');
      for (let i = 0; i < cands.length; i++) {
        const x = cands[i]!;
        if (root.contains(x) || x.contains(root) || kept.some((k) => k.contains(x)) || hiddenInTree(x)) continue;
        if (tagOf(x) === 'a' || isPagination(x)) kept.push(x);
      }
      const extra = kept.map((x) => (tagOf(x) === 'a' ? collapse(inline(x)) : children(x, 0).trim())).filter(Boolean);
      if (extra.length) out += '\n\n' + extra.join('\n\n');
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
  }

  function links(baseUrl: string): LinkInfo[] {
    const base = baseFor(baseUrl);
    const res: LinkInfo[] = [];
    const seen = new Set<string>();
    const all = doc.querySelectorAll('a[href], area[href]');
    for (let i = 0; i < all.length; i++) {
      const a = all[i]!;
      let hiddenAnc = false;
      for (let p: Element | null = a; p; p = p.parentElement) {
        if (isHiddenSelf(p)) {
          hiddenAnc = true;
          break;
        }
      }
      if (hiddenAnc) continue;
      const raw = attr(a, 'href') ?? '';
      if (/^\s*javascript:/i.test(raw)) continue;
      const href = absUrl(raw, base);
      const text = clip(accName(a, 'link'), 200);
      const key = href + '\u0000' + text;
      if (seen.has(key)) continue;
      seen.add(key);
      const l: LinkInfo = { text, href };
      const rel = attr(a, 'rel');
      if (rel) l.rel = rel;
      res.push(l);
    }
    return res;
  }

  /** The element or an ancestor is not rendered (hidden attribute, display:none, aria-hidden, closed dialog/details...). */
  function hiddenInTree(el: Element): boolean {
    for (let e: Element | null = el; e && e !== doc.body && e !== doc.documentElement; e = e.parentElement) {
      if (isHiddenSelf(e) || closedDetailsHides(e)) return true;
    }
    return false;
  }

  /**
   * The listbox popup of an empty, collapsed combobox (aria-controls / aria-owns): there is no
   * query yet, so there is nothing to list. A combobox that already holds a query (a prefilled
   * search) is expected to show results, so its empty listbox still counts.
   */
  function collapsedPopup(list: Element): boolean {
    const id = attr(list, 'id');
    if (!id) return false;
    const owners = doc.querySelectorAll('[aria-controls], [aria-owns]');
    for (let i = 0; i < owners.length; i++) {
      const o = owners[i]!;
      const ids = `${attr(o, 'aria-controls') ?? ''} ${attr(o, 'aria-owns') ?? ''}`.split(/\s+/);
      if (!ids.includes(id) || attr(o, 'aria-expanded') === 'true') continue;
      const query = (o as HTMLInputElement).value ?? attr(o, 'value') ?? '';
      if (collapse(String(query)) === '') return true;
    }
    return false;
  }

  function signals(): PageSignals {
    const body = doc.body;
    const bodyText = body ? visibleText(body) : '';
    const noscripts = doc.querySelectorAll('noscript');
    let nsLen = 0;
    let nsText = '';
    for (let i = 0; i < noscripts.length; i++) {
      const s = collapse(noscripts[i]!.textContent);
      nsLen += s.length;
      nsText += ' ' + s;
    }
    let spaRootEmpty = false;
    const roots = doc.querySelectorAll('#root, #app, #__next, #__nuxt, #___gatsby, #svelte, [data-reactroot], app-root, [ng-app], [data-server-rendered]');
    for (let i = 0; i < roots.length; i++) {
      const r = roots[i]!;
      if (r.children.length === 0 && collapse(r.textContent) === '') {
        spaRootEmpty = true;
        break;
      }
    }
    const js = /(enable|turn on|activate)\s+javascript|javascript\s+(is\s+)?(required|disabled|must be enabled|is not enabled)|requires\s+javascript|without\s+javascript|browser\s+does\s+not\s+support\s+javascript/i;
    const ints = doc.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [contenteditable]');
    const interactive = ints.length;
    let emptyCustom = 0;
    let shadowRoots = 0;
    const all = doc.querySelectorAll('body *');
    for (let i = 0; i < all.length; i++) {
      const e = all[i]!;
      const hasShadow = !!(e as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
      if (hasShadow) shadowRoots++;
      if (tagOf(e).includes('-') && e.children.length === 0 && collapse(e.textContent) === '' && !hasShadow) emptyCustom++;
    }
    // Containers that scripts fill with the page's content (results, feeds, logs, grids, or
    // anything marked busy) and that are still empty. Not counted, because they are empty by
    // design even after every script ran:
    // - bare live regions / status announcers (WAI-ARIA wants them present and empty before
    //   anything is announced);
    // - hidden containers and closed popups (a combobox's listbox while it is collapsed).
    let emptyDynamic = 0;
    const dyn = doc.querySelectorAll('[aria-busy="true"], [role="feed"], [role="log"], [role="listbox"], [role="grid"]');
    for (let i = 0; i < dyn.length; i++) {
      const e = dyn[i]!;
      if (tagOf(e) === 'select' || e.children.length > 0 || collapse(e.textContent) !== '') continue;
      if (hiddenInTree(e)) continue;
      if (attr(e, 'role') === 'listbox' && attr(e, 'aria-busy') !== 'true' && collapsedPopup(e)) continue;
      emptyDynamic++;
    }
    return {
      title: collapse(doc.title),
      htmlBytes: doc.documentElement ? (doc.documentElement.outerHTML ?? '').length : 0,
      bodyTextLength: bodyText.length,
      scriptCount: doc.querySelectorAll('script').length,
      noscriptTextLength: nsLen,
      spaRootEmpty,
      // <noscript> text only counts where scripts do not run (no-layout engines are the no-JS ones).
      jsRequiredMessage: js.test(bodyText) || (!layout && js.test(nsText)),
      interactiveCount: interactive,
      emptyCustomElements: emptyCustom,
      emptyDynamicContainers: emptyDynamic,
      iframeCount: doc.querySelectorAll('iframe, frame').length,
      framesets: doc.querySelectorAll('frameset').length,
      openShadowRoots: shadowRoots,
    };
  }

  // ---------------------------------------------------------------- action context
  const OTP_HINT = /\botp\b|one.?time|2fa|mfa|totp|verification.?code|security.?code|auth.?code/i;
  const CARD_HINT = /card.?(number|no)|cc-?num|\bcvv|\bcvc|\bcsc\b|expir/i;

  /** Live facts the policy needs before acting: the form (and what it would send), submit semantics, frames. */
  function actionContext(el: Element): Partial<ActionTarget> {
    const out: Partial<ActionTarget> = {};
    const t = tagOf(el);
    const type = (attr(el, 'type') ?? '').toLowerCase();
    const formProp = (el as HTMLInputElement).form;
    const form = formProp && typeof formProp === 'object' ? (formProp as Element) : el.closest('form');
    if (form) {
      const base = baseFor(doc.URL || (win && win.location ? String(win.location.href) : ''));
      const override = t === 'button' || (t === 'input' && (type === 'submit' || type === 'image'));
      const actionAttr = (override && attr(el, 'formaction')) || attr(form, 'action');
      const method = ((override && attr(el, 'formmethod')) || attr(form, 'method') || 'get').toLowerCase();
      const ctx: FormContext = {
        action: absUrl(actionAttr || base, base),
        method: method === 'post' || method === 'dialog' ? method : 'get',
        hasPassword: false,
        hasOtp: false,
        hasCard: false,
        hasFile: false,
        hasTextarea: false,
        fields: 0,
        data: [],
      };
      const fields = form.querySelectorAll('input, select, textarea, [contenteditable]');
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i]!;
        const ft = tagOf(f);
        const ftype = ft === 'input' ? (attr(f, 'type') ?? 'text').toLowerCase() : ft;
        if (ftype === 'submit' || ftype === 'button' || ftype === 'reset' || ftype === 'image') continue;
        ctx.fields++;
        const auto = attr(f, 'autocomplete') ?? '';
        const hints = [attr(f, 'name'), attr(f, 'id'), attr(f, 'placeholder'), attr(f, 'aria-label'), auto].filter(Boolean).join(' ');
        if (ftype === 'password') ctx.hasPassword = true;
        if (/one-time-code/i.test(auto) || OTP_HINT.test(hints)) ctx.hasOtp = true;
        if (/\bcc-/i.test(auto) || CARD_HINT.test(hints)) ctx.hasCard = true;
        if (ftype === 'file') ctx.hasFile = true;
        if (ft === 'textarea') ctx.hasTextarea = true;
        if (ftype === 'hidden' || ctx.data!.length >= 20) continue;
        const nm = clip(accName(f, roleOf(f)) || attr(f, 'name') || ftype, 60);
        const secret = isSecretField(f, nm);
        let v = '';
        if (!secret && ftype !== 'file') {
          if (ftype === 'checkbox' || ftype === 'radio') v = isChecked(f) ? 'checked' : 'unchecked';
          else if (ft === 'select') {
            const o = (f as HTMLSelectElement).selectedOptions;
            v = o && o.length ? collapse(o[0]!.textContent) : '';
          } else v = clip(controlValue(f), 120);
        }
        ctx.data!.push({ name: nm, value: v, secret });
      }
      out.form = ctx;
      const btnType = t === 'button' ? (attr(el, 'type') ?? 'submit').toLowerCase() : type;
      if ((t === 'button' && btnType === 'submit') || (t === 'input' && (type === 'submit' || type === 'image'))) out.submits = true;
      // Enter in a single-line text field submits the form (implicit submission).
      if (t === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden', 'range', 'color'].includes(type)) out.implicitSubmit = true;
    }
    if (t === 'a' && el.hasAttribute('download')) out.download = true;
    if (el.closest('dialog, [role="dialog"], [role="alertdialog"]')) out.inDialog = true;
    const frames = doc.querySelectorAll('iframe[src], frame[src]');
    const origins: string[] = [];
    for (let i = 0; i < frames.length && origins.length < 20; i++) {
      try {
        const o = new URL(attr(frames[i]!, 'src') ?? '', doc.URL || undefined).origin;
        if (o && o !== 'null' && !origins.includes(o)) origins.push(o);
      } catch {
        /* ignore */
      }
    }
    if (origins.length) out.frameOrigins = origins;
    return out;
  }

  function marks(): Map<string, { deref(): Element | undefined }[]> {
    if (!state.marks) state.marks = new Map();
    return state.marks;
  }

  /** All elements including those inside open shadow roots. */
  function allElements(root: Document | ShadowRoot | Element, out: Element[]): Element[] {
    const list = root.querySelectorAll('*');
    for (let i = 0; i < list.length; i++) {
      const e = list[i]!;
      out.push(e);
      const sr = (e as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
      if (sr) allElements(sr, out);
    }
    return out;
  }

  // ---------------------------------------------------------------- dispatch
  switch (command.cmd) {
    case 'snapshot':
      return snapshot(command);
    case 'markdown':
      return markdown(command.baseUrl);
    case 'links':
      return links(command.baseUrl);
    case 'text':
      return doc.body ? visibleText(doc.body) : '';
    case 'signals':
      return signals();
    case 'resolve':
      return lookup(command.ref);
    case 'describe': {
      const el = lookup(command.ref);
      if (!el) return null;
      const role = roleOf(el) ?? 'generic';
      const name = clip(accName(el, role), 120);
      const info: RefInfo = { ref: command.ref, role, tag: tagOf(el) };
      if (name) info.name = name;
      const p = cssPath(el);
      if (p) info.path = p;
      if (tagOf(el) === 'input') info.inputType = (attr(el, 'type') ?? 'text').toLowerCase();
      if (role === 'link' && attr(el, 'href') !== null) info.href = absUrl(attr(el, 'href')!, doc.baseURI || '');
      if (isSecretField(el, name)) info.secret = true;
      const full: ActionTarget = { ...info, ...actionContext(el) };
      return full;
    }
    case 'stamp': {
      const el = lookup(command.ref);
      if (!el) return { ok: false };
      el.setAttribute('data-und-act', command.nonce);
      marks().set(command.nonce, [weak(el)]);
      const res: { ok: boolean; options?: string[] } = { ok: true };
      if (tagOf(el) === 'select') {
        const opts = el.querySelectorAll('option');
        res.options = [];
        for (let i = 0; i < opts.length; i++) res.options.push(((opts[i] as HTMLOptionElement).label || collapse(opts[i]!.textContent)).trim());
      }
      return res;
    }
    case 'markSecrets': {
      const found: { deref(): Element | undefined }[] = [];
      for (const e of allElements(doc, [])) {
        const t = tagOf(e);
        if (t !== 'input' && t !== 'textarea' && !e.hasAttribute('contenteditable')) continue;
        if (!isSecretField(e, accName(e, roleOf(e)))) continue;
        e.setAttribute('data-und-secret', command.nonce);
        found.push(weak(e));
      }
      marks().set(command.nonce, found);
      return found.length;
    }
    case 'unmark': {
      const list = marks().get(command.nonce) ?? [];
      marks().delete(command.nonce);
      let n = 0;
      for (const w of list) {
        const e = w.deref();
        if (!e) continue;
        if (e.getAttribute('data-und-act') === command.nonce) e.removeAttribute('data-und-act');
        if (e.getAttribute('data-und-secret') === command.nonce) e.removeAttribute('data-und-secret');
        n++;
      }
      return n;
    }
    case 'adopt': {
      // Re-locate each ref in this DOM: by its structural path when that lands on an element
      // with the same tag and name; otherwise by tag + name (+ href) and the element's ordinal
      // among those. Parsers disagree on DOM shape (implied <tbody>, foster parenting, scripts
      // that inserted nodes), so the path alone is not enough.
      const adopted: string[] = [];
      const missing: string[] = [];
      const nameOf = (el: Element): string => clip(accName(el, roleOf(el) ?? 'generic'), 120);
      const abase = baseFor(command.baseUrl || doc.baseURI || doc.URL || '');
      const keyOf = (el: Element): string => {
        const h = roleOf(el) === 'link' ? attr(el, 'href') : null;
        return nameOf(el) + '|' + (h !== null ? absUrl(h, abase) : '');
      };
      const byTag = new Map<string, { el: Element; key: string }[]>();
      const candidates = (tag: string) => {
        let list = byTag.get(tag);
        if (!list) {
          list = [];
          let all: NodeListOf<Element> | Element[];
          try {
            all = doc.querySelectorAll(tag);
          } catch {
            all = [];
          }
          for (let i = 0; i < all.length; i++) {
            const e = all[i]!;
            if (isInteractive(e, roleOf(e)) && !hiddenInTree(e)) list.push({ el: e, key: keyOf(e) });
          }
          byTag.set(tag, list);
        }
        return list;
      };
      const taken = new Set<Element>();
      for (const r of command.refs) {
        let el: Element | null;
        try {
          el = r.path ? doc.querySelector(r.path) : null;
        } catch {
          el = null;
        }
        if (el && (tagOf(el) !== r.tag || (r.name !== undefined && nameOf(el) !== r.name))) el = null;
        if (!el && /^[a-z][a-z0-9-]*$/.test(r.tag)) {
          const want = (r.name ?? '') + '|' + (r.href ?? '');
          const same = candidates(r.tag).filter((c) => c.key === want && !taken.has(c.el));
          const pick = r.nth !== undefined ? candidates(r.tag).filter((c) => c.key === want)[r.nth - 1] : same.length === 1 ? same[0] : undefined;
          el = pick && !taken.has(pick.el) ? pick.el : null;
        }
        if (!el || taken.has(el)) {
          missing.push(r.ref);
          continue;
        }
        taken.add(el);
        state.byEl.set(el, r.ref);
        state.byRef.set(r.ref, weak(el));
        const num = parseInt(r.ref.slice(r.ref.lastIndexOf('e') + 1), 10);
        if (num > state.counter) state.counter = num;
        adopted.push(r.ref);
      }
      return { adopted, missing };
    }
    case 'refOf': {
      if (!element) return null;
      const r = state.byEl.get(element);
      return r && lookup(r) === element ? r : null;
    }
    case 'reset':
      state.counter = 0;
      state.byRef = new Map();
      state.byEl = new WeakMap();
      return true;
  }
}

/** Source of the agent, suitable for `page.evaluate` in a real browser. */
export const PAGE_AGENT_SOURCE = pageAgent.toString();

/** Build an expression that runs the agent in a browser page and returns its result. */
export function agentExpression(command: AgentCommand): string {
  return `(${PAGE_AGENT_SOURCE})(document, ${JSON.stringify(command)})`;
}

/**
 * Build a real function `(el) => agent(document, command, undefined, el)` for Playwright's
 * `evaluate(fn, elementHandle)` (used to map child frames to their iframe refs).
 */
export function agentElementFunction(command: AgentCommand): (el: Element) => unknown {
  return new Function('el', `return (${PAGE_AGENT_SOURCE})(document, ${JSON.stringify(command)}, undefined, el);`) as (el: Element) => unknown;
}
