/**
 * Locator construction (record time) and matching against snapshots (replay time).
 */
import type { RawNode, RefInfo, Snapshot } from '../snapshot/types.js';
import type { ElementDescriptor } from './describe.js';
import type { FlowTarget, Locator } from './flow.js';

/** A ref'd node from a snapshot, with the iframe it lives in (if any). */
export interface RefEntry {
  ref: string;
  role: string;
  name: string;
  /** Accessible name of the enclosing iframe. */
  frame?: string;
  text?: string;
}

const norm = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

/** Every ref'd node in a snapshot tree, in document order. */
export function refEntries(snap: Pick<Snapshot, 'tree'>): RefEntry[] {
  const out: RefEntry[] = [];
  const walk = (nodes: RawNode[], frame: string | undefined) => {
    for (const n of nodes) {
      if (n.ref && n.role !== 'iframe') {
        const e: RefEntry = { ref: n.ref, role: n.role, name: norm(n.name) };
        if (frame !== undefined) e.frame = frame;
        out.push(e);
      }
      if (n.children) walk(n.children, n.role === 'iframe' ? norm(n.name) : frame);
    }
  };
  walk(snap.tree, undefined);
  return out;
}

/** Every visible text run in a snapshot tree with its frame (for assertions). */
export function textEntries(snap: Pick<Snapshot, 'tree'>): { text: string; role: string; frame?: string }[] {
  const out: { text: string; role: string; frame?: string }[] = [];
  const walk = (nodes: RawNode[], frame: string | undefined, role: string) => {
    for (const n of nodes) {
      const t = norm(n.text ?? (n.role === 'heading' || n.role === 'status' || n.role === 'alert' ? n.name : undefined));
      if (t) out.push(frame !== undefined ? { text: t, role, frame } : { text: t, role });
      if (n.children) walk(n.children, n.role === 'iframe' ? norm(n.name) : frame, n.role === 'text' ? role : n.role);
    }
  };
  walk(snap.tree, undefined, 'document');
  return out;
}

export function describeTarget(role: string | undefined, name: string | undefined, fallback: string): string {
  if (role && name) return `${role} ${JSON.stringify(name)}`;
  if (role) return role;
  return fallback;
}

/**
 * Build an ordered locator list for an element. Order (primary first): test id, id, class,
 * name attribute, role + name, visible text, structural path.
 */
export function buildTarget(opts: { info?: RefInfo | null; descriptor?: ElementDescriptor | null; entries?: RefEntry[]; ref?: string }): FlowTarget {
  const { info, descriptor: d } = opts;
  const role = info?.role ?? d?.role;
  const name = norm(info?.name ?? d?.label);
  const locators: Locator[] = [];
  const entry = opts.ref && opts.entries ? opts.entries.find((e) => e.ref === opts.ref) : undefined;
  const inFrame = entry?.frame !== undefined;
  if (d && !d.inShadow && !inFrame) {
    for (const c of d.css) locators.push({ kind: 'css', selector: c.selector, source: c.kind });
  }
  if (role && role !== 'generic') {
    let nth: number | undefined;
    if (opts.entries && opts.ref) {
      const same = opts.entries.filter((e) => e.role === role && e.name === name && e.frame === entry?.frame);
      const i = same.findIndex((e) => e.ref === opts.ref);
      if (same.length > 1 && i >= 0) nth = i;
    }
    locators.push(nth === undefined ? { kind: 'role', role, name } : { kind: 'role', role, name, nth });
  }
  const text = norm(d?.text ?? (role === 'button' || role === 'link' || role === 'tab' ? name : undefined));
  if (text && text.length <= 80) locators.push({ kind: 'text', text });
  if (info?.path && !inFrame && !locators.some((l) => l.kind === 'css' && l.selector === info.path)) locators.push({ kind: 'path', selector: info.path });
  const t: FlowTarget = { description: describeTarget(role, name || undefined, d?.tag ?? 'element'), locators };
  if (role) t.role = role;
  if (name) t.name = name;
  if (entry?.frame !== undefined) t.frame = { title: entry.frame };
  return t;
}

// ---------------------------------------------------------------- fuzzy matching

/** Normalised Levenshtein similarity in [0, 1]. */
export function similarity(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return 1;
  if (!x.length || !y.length) return 0;
  const prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (x[i - 1] === y[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return 1 - prev[y.length]! / Math.max(x.length, y.length);
}

const ROLE_FAMILY: Record<string, string> = {
  button: 'press',
  link: 'press',
  menuitem: 'press',
  tab: 'press',
  textbox: 'input',
  searchbox: 'input',
  combobox: 'input',
  spinbutton: 'input',
};

/**
 * Best fuzzy match for a role + name among snapshot refs. Same role scores full, a role of
 * the same family (button/link, textbox/searchbox/combobox) scores 0.8. Names are compared
 * by edit distance and token overlap. Returns null below `threshold`.
 */
export function fuzzyMatch(entries: RefEntry[], role: string | undefined, name: string | undefined, frame?: string, threshold = 0.6): { entry: RefEntry; score: number } | null {
  const want = norm(name);
  let best: { entry: RefEntry; score: number } | null = null;
  for (const e of entries) {
    if (frame !== undefined && e.frame !== frame) continue;
    const roleScore = !role ? 0.7 : e.role === role ? 1 : ROLE_FAMILY[e.role] && ROLE_FAMILY[e.role] === ROLE_FAMILY[role] ? 0.8 : 0;
    if (!roleScore) continue;
    let nameScore = want ? similarity(want, e.name) : e.name ? 0.3 : 1;
    if (want && e.name) {
      const a = new Set(want.toLowerCase().split(/\W+/).filter(Boolean));
      const b = new Set(e.name.toLowerCase().split(/\W+/).filter(Boolean));
      const inter = [...a].filter((w) => b.has(w)).length;
      const jac = inter / Math.max(1, new Set([...a, ...b]).size);
      nameScore = Math.max(nameScore, jac);
    }
    const score = roleScore * nameScore;
    if (!best || score > best.score) best = { entry: e, score };
  }
  return best && best.score >= threshold ? best : null;
}
