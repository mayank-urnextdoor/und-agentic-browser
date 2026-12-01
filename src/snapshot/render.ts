/**
 * Turns a RawSnapshot (from any engine) into the LLM-facing Snapshot: mode filtering,
 * redaction, untrusted-content labelling, token budgeting and diffing.
 */
import { redactText, REDACTED } from '../policy/redact.js';
import { escapeEnvelope, inspectFragment, looksLikeInjection, newEnvelope } from '../policy/untrusted.js';
import { estimateTokens } from './tokens.js';
import type { RawNode, RawSnapshot, RefInfo, Snapshot, SnapshotMode, SnapshotOptions, SnapshotWarning } from './types.js';

type LineKind = 'interactive' | 'heading' | 'structure' | 'text';

interface Line {
  depth: number;
  body: string;
  kind: LineKind;
  ref?: string;
  parent: number;
  children: number[];
  key: string;
  /** Structure-only line: dropped automatically when all its children are dropped. */
  pure: boolean;
  role: string;
  /** Inside page chrome (navigation, banner, footer, sidebar, search landmark). */
  chrome: boolean;
  /** Pagination control (RawNode.pager): kept with the headings when a budget truncates. */
  pager?: boolean;
}

/** Per-session memory used by `diff` mode. */
export interface SnapshotHistory {
  url: string;
  entries: Map<string, string>;
  order: string[];
}

/** Smallest body a `maxTokens` budget leaves room for (header, envelope and warnings come on top). */
const MIN_BODY_TOKENS = 60;

/** Landmarks whose content is page chrome rather than the page's own content. */
const CHROME_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search']);

const CONTEXT_ROLES = new Set(['form', 'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'region', 'dialog', 'group', 'search', 'menu', 'menubar', 'tablist', 'toolbar', 'radiogroup', 'listbox', 'tree', 'grid']);

function clone(nodes: RawNode[]): RawNode[] {
  return nodes.map((n) => ({ ...n, children: n.children ? clone(n.children) : undefined }));
}

// ------------------------------------------------------------------ refs

export function collectRefs(nodes: RawNode[], out: Record<string, RefInfo> = {}): Record<string, RefInfo> {
  for (const n of nodes) {
    if (n.ref) {
      const info: RefInfo = { ref: n.ref, role: n.role, tag: n.tag };
      if (n.name) info.name = n.name;
      if (n.path) info.path = n.path;
      if (n.nth) info.nth = n.nth;
      if (n.href) info.href = n.href;
      if (n.inputType) info.inputType = n.inputType;
      if (n.secret) info.secret = true;
      out[n.ref] = info;
    }
    if (n.children) collectRefs(n.children, out);
  }
  return out;
}

// ------------------------------------------------------------------ redaction

/**
 * Redact secret-looking values in place. Returns how many values are redacted in the snapshot:
 * those this pass replaced plus the secret fields the page agent already masked (a password /
 * OTP field with a value never carries it; it renders as `value=[REDACTED]`).
 */
function redactTree(nodes: RawNode[]): number {
  let count = 0;
  const fix = (s: string | undefined): string | undefined => {
    if (!s) return s;
    const r = redactText(s);
    count += r.count;
    return r.text;
  };
  const visit = (list: RawNode[]) => {
    for (const n of list) {
      n.text = fix(n.text);
      n.name = fix(n.name);
      if (n.secret) {
        delete n.value;
        if (n.hasValue) count++;
      } else {
        n.value = fix(n.value);
      }
      if (n.options) n.options = n.options.map((o) => fix(o) ?? o);
      if (n.children) visit(n.children);
    }
  };
  visit(nodes);
  return count;
}

// ------------------------------------------------------------------ mode filters

function filterInteractive(nodes: RawNode[]): RawNode[] {
  const out: RawNode[] = [];
  for (const n of nodes) {
    const kids = n.children ? filterInteractive(n.children) : [];
    if (n.interactive) {
      out.push({ ...n, children: kids.length ? kids : undefined });
    } else if (kids.length) {
      if (CONTEXT_ROLES.has(n.role)) out.push({ ...n, children: kids });
      else out.push(...kids);
    }
  }
  return out;
}

function filterViewport(nodes: RawNode[]): RawNode[] {
  const out: RawNode[] = [];
  for (const n of nodes) {
    const kids = n.children ? filterViewport(n.children) : [];
    if (n.inViewport) out.push({ ...n, children: kids.length ? kids : undefined });
    else if (kids.length) out.push({ ...n, children: kids });
  }
  return out;
}

// ------------------------------------------------------------------ rendering

function displayHref(href: string, pageUrl: string): string {
  try {
    const u = new URL(href);
    const p = new URL(pageUrl);
    if (u.origin === p.origin) return u.pathname + u.search + u.hash;
    return u.href;
  } catch {
    return href;
  }
}

function q(s: string): string {
  return JSON.stringify(s);
}

function nodeBody(n: RawNode, pageUrl: string): string {
  if (n.role === 'text') {
    const flags = [n.hidden ? '[hidden]' : '', looksLikeInjection(n.text ?? '') ? '[suspicious: reads like instructions to an AI]' : ''].filter(Boolean).join(' ');
    return `text${flags ? ' ' + flags : ''}: ${n.text ?? ''}`;
  }
  let s = n.inputType === 'file' ? 'file input' : n.role;
  if (n.name) s += ' ' + q(n.name);
  const attrs: string[] = [];
  if (n.ref) attrs.push(`ref=${n.ref}`);
  if (n.level) attrs.push(`level=${n.level}`);
  if (n.checked === true) attrs.push('checked');
  else if (n.checked === 'mixed') attrs.push('mixed');
  else if (n.checked === false) attrs.push('unchecked');
  if (n.disabled) attrs.push('disabled');
  if (n.expanded === true) attrs.push('expanded');
  else if (n.expanded === false) attrs.push('collapsed');
  if (n.selected) attrs.push('selected');
  if (n.required) attrs.push('required');
  if (n.readonly) attrs.push('readonly');
  if (n.secret) attrs.push('secret');
  if (n.hidden) attrs.push('hidden');
  if (n.name && looksLikeInjection(n.name)) attrs.push('suspicious');
  for (const a of attrs) s += ` [${a}]`;
  if (n.inputType && n.role === 'textbox' && !['text', 'textarea'].includes(n.inputType)) s += ` type=${n.inputType}`;
  if (n.secret) {
    if (n.hasValue) s += ` value=${REDACTED}`;
  } else if (n.value !== undefined && n.value !== '' && n.value !== n.name) {
    s += ` value=${q(n.value)}`;
  }
  if (n.options && n.options.length) {
    const shown = n.options.slice(0, 10);
    s += ` options=[${shown.map((o) => q(o)).join(', ')}${n.options.length > 10 ? `, … ${n.options.length - 10} more` : ''}]`;
  }
  if (n.href) s += ` -> ${displayHref(n.href, pageUrl)}`;
  return s;
}

function kindOf(n: RawNode): LineKind {
  if (n.ref) return 'interactive';
  if (n.role === 'heading') return 'heading';
  if (n.role === 'text') return 'text';
  if (n.role === 'img' || n.role === 'iframe' || n.role === 'progressbar' || n.role === 'meter') return 'text';
  return 'structure';
}

function toLines(nodes: RawNode[], pageUrl: string, maxText: number): Line[] {
  const lines: Line[] = [];
  const occurrences = new Map<string, number>();
  const keyFor = (n: RawNode, body: string): string => {
    if (n.ref) return 'ref:' + n.ref;
    const base = n.role + '|' + body;
    const c = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, c);
    return base + '#' + c;
  };
  const visit = (list: RawNode[], depth: number, parent: number, chromeCtx: boolean) => {
    for (const n of list) {
      const kids = n.children ?? [];
      const chrome = chromeCtx || CHROME_ROLES.has(n.role);
      // Compact short plain lists ("- list: a · b · c") — a big token saver on listing pages.
      if (n.role === 'list' && !n.name && kids.length > 0 && kids.length <= 12) {
        const plain = kids.every((k) => k.role === 'listitem' && !k.ref && k.children?.length === 1 && k.children[0]!.role === 'text' && !k.children[0]!.hidden);
        const joined = plain ? kids.map((k) => k.children![0]!.text ?? '').join(' · ') : '';
        if (plain && joined.length <= 400) {
          const flag = looksLikeInjection(joined) ? '[suspicious: reads like instructions to an AI] ' : '';
          const body = `list: ${flag}${joined}`;
          const idx = lines.length;
          lines.push({ depth, body, kind: 'text', parent, children: [], key: keyFor(n, body), pure: false, role: n.role, chrome });
          if (parent >= 0) lines[parent]!.children.push(idx);
          continue;
        }
      }
      const onlyText = kids.length === 1 && kids[0]!.role === 'text' && !kids[0]!.hidden && !n.ref;
      let body = nodeBody(n, pageUrl);
      if (n.role === 'text' && body.length > maxText + 20) body = body.slice(0, maxText + 19) + '…';
      let kind = kindOf(n);
      const pure = kind === 'structure' && !n.name;
      if (onlyText) {
        const t = kids[0]!;
        body += ': ' + (looksLikeInjection(t.text ?? '') ? '[suspicious: reads like instructions to an AI] ' : '') + (t.text ?? '');
        if (pure) kind = 'text';
      }
      const idx = lines.length;
      const line: Line = { depth, body, kind, parent, children: [], key: keyFor(n, body), pure: pure && !onlyText, role: n.role, chrome };
      if (n.ref) line.ref = n.ref;
      if (n.pager) line.pager = true;
      lines.push(line);
      if (parent >= 0) lines[parent]!.children.push(idx);
      if (!onlyText && kids.length) visit(kids, depth + 1, idx, chrome);
    }
  };
  visit(nodes, 0, -1, false);
  return lines;
}

function renderLines(lines: Line[], keep: boolean[]): string {
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (!keep[i]) return;
    const hasKids = l.children.some((c) => keep[c]);
    out.push(`${'  '.repeat(l.depth)}- ${escapeEnvelope(l.body)}${hasKids ? ':' : ''}`);
  });
  return out.join('\n');
}

const LINK_ROLES = new Set(['link']);

/**
 * Keep priority of a line (lower is kept first):
 * 0. headings and form controls / buttons in the page's content, form controls anywhere
 *    (a site search box matters even inside the banner), and pagination controls anywhere
 *    ("More", "Next", rel=next, page numbers in a pager: the way to the rest of a listing);
 * 1. the page's own content: prose text, links inside prose, images;
 * 2. link lists in the content (references, "see also", tag clouds) and other structure;
 * 3. page chrome: navigation, banner, footer, sidebars.
 */
function tierOf(lines: Line[], i: number, textParent: boolean[]): number {
  const l = lines[i]!;
  const control = !!l.ref && !LINK_ROLES.has(l.role) && l.role !== 'img';
  if (control || l.pager) return 0;
  if (l.chrome) return 3;
  if (l.kind === 'heading') return 0;
  if (l.ref && LINK_ROLES.has(l.role)) {
    // A link that is alone in its list item / cell is part of a link list; one with text
    // around it is part of the prose.
    return l.parent < 0 || textParent[l.parent] ? 1 : 2;
  }
  if (l.kind === 'text') return 1;
  return 2;
}

/**
 * Choose which lines to keep within `budget` tokens: lines are taken by priority (see
 * `tierOf`), in document order within a priority, each together with its ancestors so the
 * output never has orphaned indentation. Prose stops at the first paragraph that does not
 * fit (the article reads from its start, without holes); short items keep being tried.
 * Returns the number of content lines left out.
 */
function applyBudget(lines: Line[], keep: boolean[], budget: number): number {
  const cost = lines.map((l) => estimateTokens('  '.repeat(l.depth) + '- ' + l.body + ':\n'));
  let total = 0;
  for (let i = 0; i < lines.length; i++) if (keep[i]) total += cost[i]!;
  if (total <= budget) return 0;
  const wanted = keep.slice();
  keep.fill(false);
  total = 0;
  const textParent = lines.map(() => false);
  for (const l of lines) if (l.kind === 'text' && l.parent >= 0) textParent[l.parent] = true;
  const order = lines.map((_, i) => i).filter((i) => wanted[i] && !lines[i]!.pure);
  const tiers = order.map((i) => tierOf(lines, i, textParent));
  const sorted = order.map((i, k) => ({ i, tier: tiers[k]! })).sort((a, b) => a.tier - b.tier || a.i - b.i);
  let proseStopped = false;
  for (const { i, tier } of sorted) {
    if (keep[i]) continue;
    if (tier === 1 && proseStopped) continue;
    let add = cost[i]!;
    for (let p = lines[i]!.parent; p >= 0 && !keep[p]; p = lines[p]!.parent) add += cost[p]!;
    if (total + add > budget) {
      if (tier === 1) proseStopped = true;
      continue;
    }
    total += add;
    keep[i] = true;
    for (let p = lines[i]!.parent; p >= 0 && !keep[p]; p = lines[p]!.parent) keep[p] = true;
  }
  let omitted = 0;
  for (let i = 0; i < lines.length; i++) if (wanted[i] && !keep[i] && !lines[i]!.pure) omitted++;
  return omitted;
}

// ------------------------------------------------------------------ public API

export interface BuildSnapshotInput {
  raw: RawSnapshot;
  engine: string;
  options?: SnapshotOptions;
  history?: SnapshotHistory;
}

export interface BuildSnapshotOutput {
  snapshot: Snapshot;
  history: SnapshotHistory;
}

export function buildSnapshot({ raw, engine, options = {}, history }: BuildSnapshotInput): BuildSnapshotOutput {
  const mode: SnapshotMode = options.mode ?? 'full';
  const maxText = options.maxTextLength ?? 1200;
  const warnings: SnapshotWarning[] = [];
  const fullTree = clone(raw.nodes);
  const redactions = redactTree(fullTree);
  const refs = collectRefs(fullTree);

  let tree = fullTree;
  if (mode === 'interactive') tree = filterInteractive(fullTree);
  else if (mode === 'viewport') {
    if (raw.layout) tree = filterViewport(fullTree);
    else warnings.push({ kind: 'no-layout', message: `engine "${engine}" has no layout; viewport mode returned the full page` });
  }

  // Safety warnings.
  if (raw.hiddenText.count > 0) {
    warnings.push({ kind: 'hidden-text', message: `${raw.hiddenText.count} non-rendered text block(s) were dropped from this snapshot` });
    for (const s of raw.hiddenText.samples) {
      if (looksLikeInjection(s)) {
        warnings.push({ kind: 'prompt-injection-suspect', message: 'dropped hidden text reads like instructions to an AI (not shown)' });
      }
    }
  }
  const visitInj = (list: RawNode[]) => {
    for (const n of list) {
      if ((n.role === 'text' && looksLikeInjection(n.text ?? '')) || (n.name && looksLikeInjection(n.name))) {
        const w: SnapshotWarning = { kind: 'prompt-injection-suspect', message: `page content reads like instructions to an AI${n.ref ? ` (${n.ref})` : ''}; it is marked [suspicious] inside the untrusted block` };
        if (n.ref) w.ref = n.ref;
        warnings.push(w);
      }
      if (n.children) visitInj(n.children);
    }
  };
  visitInj(fullTree);
  const frag = inspectFragment(raw.url);
  if (frag) {
    warnings.push({
      kind: frag.suspicious ? 'prompt-injection-suspect' : 'url-fragment',
      message: `URL fragment carries ${frag.fragment.length} chars of text (never sent to the server); shown only inside the untrusted block`,
    });
  }
  if (redactions > 0) warnings.push({ kind: 'redacted', message: `${redactions} secret-looking value(s) were redacted` });

  if (raw.truncatedAt) {
    warnings.push({ kind: 'page-truncated', message: `page truncated at ${raw.truncatedAt} nodes: it is too large to snapshot whole; the rest of the page is missing` });
  }
  if (raw.appShell) {
    warnings.push({
      kind: 'app-shell',
      message: `page looks like an unrendered JavaScript app shell (almost no text${raw.layout ? '' : `; engine "${engine}" runs no JavaScript`}): use a JavaScript engine, or wait and snapshot again`,
    });
  }

  const fullLines = toLines(fullTree, raw.url, maxText);
  const newHistory: SnapshotHistory = { url: raw.url, entries: new Map(fullLines.map((l) => [l.key, l.body])), order: fullLines.map((l) => l.key) };

  const env = newEnvelope();
  const truncNote = (omitted: number) =>
    `${omitted} line(s) omitted to fit the ${options.maxTokens}-token budget (headings, form controls and main content kept first); use a larger budget${mode === 'interactive' ? '' : ' or mode=interactive'}`;
  const compose = (body: string, tokens: number, refCount: number, omitted: number, addTruncWarning: boolean): string => {
    const header = [
      `# Page: ${safeLocation(raw.url)}`,
      `# Engine: ${engine} · mode: ${mode} · ~${tokens} tokens · refs: ${refCount}${omitted ? ` · truncated (${omitted} omitted)` : ''}`,
      `# ${env.notice}`,
      env.open,
      `url: ${escapeEnvelope(raw.url)}`,
      `title: ${escapeEnvelope(raw.title)}`,
      escapeEnvelope(body),
      env.close,
    ];
    const all = addTruncWarning ? [...warnings, { kind: 'truncated', message: truncNote(omitted) } as SnapshotWarning] : warnings;
    if (all.length) {
      header.push('# Warnings:');
      for (const w of all) header.push(`# - [${w.kind}] ${escapeEnvelope(w.message)}`);
    }
    return header.join('\n');
  };
  // `maxTokens` budgets the whole result: header, envelope and warnings come off the top, and
  // the body gets the rest (never less than MIN_BODY_TOKENS, so a tiny budget still shows something).
  const bodyBudget = (): number | undefined => {
    if (!options.maxTokens) return undefined;
    const overhead = estimateTokens(compose('', 999999, 99999, 99999, true));
    return Math.max(MIN_BODY_TOKENS, options.maxTokens - overhead);
  };

  let body: string;
  let fullBody: string;
  let omitted = 0;
  let refCount: number;
  let diffInfo: Snapshot['diff'];

  if (mode === 'diff' && history && stripHash(history.url) === stripHash(raw.url)) {
    const out: string[] = [];
    const outRefs: (string | undefined)[] = [];
    let added = 0;
    let removed = 0;
    let changed = 0;
    const seen = new Set<string>();
    for (const l of fullLines) {
      seen.add(l.key);
      const prev = history.entries.get(l.key);
      if (prev === undefined) {
        out.push(`+ ${l.body}`);
        outRefs.push(l.ref);
        added++;
      } else if (prev !== l.body) {
        out.push(`~ ${l.body}  (was: ${prev})`);
        outRefs.push(l.ref);
        changed++;
      }
    }
    for (const k of history.order) {
      if (!seen.has(k)) {
        out.push(`- ${history.entries.get(k)}`);
        outRefs.push(undefined);
        removed++;
      }
    }
    if (!out.length) out.push('(no changes)');
    fullBody = out.join('\n');
    const budget = bodyBudget();
    if (budget !== undefined) {
      let total = estimateTokens(fullBody);
      while (out.length > 1 && total > budget) {
        total -= estimateTokens(out.pop()! + '\n');
        omitted++;
      }
    }
    body = out.join('\n');
    refCount = new Set(outRefs.slice(0, out.length).filter(Boolean)).size;
    diffInfo = { added, removed, changed, baseline: false };
  } else {
    if (mode === 'diff') warnings.push({ kind: 'diff-baseline', message: 'no previous snapshot of this page in this session; returning the full snapshot as the baseline' });
    const lines = mode === 'full' || mode === 'diff' ? fullLines : toLines(tree, raw.url, maxText);
    const keep = lines.map(() => true);
    fullBody = renderLines(lines, keep);
    const budget = bodyBudget();
    if (budget !== undefined) omitted = applyBudget(lines, keep, budget);
    body = omitted ? renderLines(lines, keep) : fullBody;
    refCount = 0;
    lines.forEach((l, i) => {
      if (keep[i] && l.ref) refCount++;
    });
    if (mode === 'diff') diffInfo = { added: fullLines.length, removed: 0, changed: 0, baseline: true };
  }

  if (omitted > 0) warnings.push({ kind: 'truncated', message: truncNote(omitted) });
  const composeFinal = (tokens: number) => compose(body, tokens, refCount, omitted, false);
  let text = composeFinal(0);
  let tokens = estimateTokens(text);
  text = composeFinal(tokens);
  tokens = estimateTokens(text);
  const fullTokens = omitted ? tokens + estimateTokens(fullBody) - estimateTokens(body) : tokens;

  const snapshot: Snapshot = {
    url: raw.url,
    title: raw.title,
    engine,
    mode,
    text,
    tree,
    refs,
    tokens,
    fullTokens,
    truncated: omitted > 0,
    omittedNodes: omitted,
    warnings,
  };
  if (diffInfo) snapshot.diff = diffInfo;
  return { snapshot, history: newHistory };
}

/** Origin only: the path, query and fragment are attacker-controllable, so the full URL only appears inside the envelope. */
function safeLocation(u: string): string {
  try {
    const x = new URL(u);
    if (x.protocol === 'http:' || x.protocol === 'https:') return x.origin + (x.pathname !== '/' || x.search || x.hash ? ' (full URL inside the untrusted block)' : '');
    return x.protocol;
  } catch {
    return '(invalid url)';
  }
}

function stripHash(u: string): string {
  const i = u.indexOf('#');
  return i < 0 ? u : u.slice(0, i);
}
