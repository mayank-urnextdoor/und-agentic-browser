/**
 * Snapshot data model. Every engine produces the same shapes: the raw tree comes from
 * one shared in-page agent (`page-agent.ts`) that runs in a real browser or against a
 * parsed DOM, and the LLM-facing text is rendered by shared Node code (`render.ts`).
 */

export type SnapshotMode = 'full' | 'viewport' | 'interactive' | 'diff';

export interface SnapshotOptions {
  /**
   * - `full`: every meaningful node (default)
   * - `viewport`: only nodes currently visible in the viewport (engines without layout return `full` with a warning)
   * - `interactive`: only actionable elements, keeping their landmark/form context
   * - `diff`: only what changed since the previous snapshot taken in this session on this page
   */
  mode?: SnapshotMode;
  /** Approximate token budget for `text`. Interactive elements are kept preferentially. */
  maxTokens?: number;
  /** Include non-rendered text, flagged `[hidden]`, instead of dropping it. Default false. */
  includeHidden?: boolean;
  /** Max characters per text node before it is elided. Default 1200. */
  maxTextLength?: number;
}

/** A node of the raw tree produced by the in-page agent. Plain JSON. */
export interface RawNode {
  /** ARIA-ish role (`link`, `button`, `textbox`, `heading`, `navigation`, ...) or `text`. */
  role: string;
  /** Lower-case tag name (`#text` for text runs). */
  tag: string;
  /** Accessible name (collapsed, truncated). */
  name?: string;
  /** Text content for role `text`. */
  text?: string;
  /** Stable element ref (e.g. `e12`) for actionable elements. */
  ref?: string;
  /** Current value (never present for secret fields). */
  value?: string;
  /** Field holds a secret (password, OTP, card data...). Its value is never collected. */
  secret?: boolean;
  /** For secret fields: whether a value is currently entered. */
  hasValue?: boolean;
  level?: number;
  href?: string;
  inputType?: string;
  checked?: boolean | 'mixed';
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  required?: boolean;
  readonly?: boolean;
  /** Option labels for selects/listboxes (capped). */
  options?: string[];
  /** Node is not rendered (only present when `includeHidden`). */
  hidden?: boolean;
  /** Node intersects the viewport (engines with layout only). */
  inViewport?: boolean;
  /** Node is actionable. */
  interactive?: boolean;
  /**
   * Pagination control: a link with rel=next/prev, a link inside a pager container
   * (pagination nav / list), or a link named More / Next / Older / Previous...
   * Kept first when a token budget truncates the snapshot.
   */
  pager?: boolean;
  /** Structural CSS path used to re-locate the element in another engine. */
  path?: string;
  /** 1-based ordinal among interactive elements with the same tag, name and href (fallback for `path`). */
  nth?: number;
  children?: RawNode[];
}

export interface RawSnapshot {
  url: string;
  title: string;
  /** Whether the engine computed layout (visibility/viewport are exact) or approximated it. */
  layout: boolean;
  nodes: RawNode[];
  /** Non-rendered text that was dropped (count + a few samples for injection checks). */
  hiddenText: { count: number; samples: string[] };
  /** The walk stopped after this many nodes (pathologically large page); the rest is missing. */
  truncatedAt?: number;
  /** The page looks like a client-rendered app shell whose scripts have not rendered it ("Loading..."). */
  appShell?: boolean;
  viewport?: { width: number; height: number; scrollX: number; scrollY: number; scrollHeight: number };
}

/** What the router/gate needs to know about a ref without re-snapshotting. */
export interface RefInfo {
  ref: string;
  role: string;
  tag: string;
  name?: string;
  path?: string;
  /** Ordinal among elements with the same tag, name and href (see RawNode.nth). */
  nth?: number;
  href?: string;
  inputType?: string;
  secret?: boolean;
}

export type SnapshotWarningKind =
  | 'hidden-text'
  | 'prompt-injection-suspect'
  | 'url-fragment'
  | 'truncated'
  | 'no-layout'
  | 'diff-baseline'
  | 'redacted'
  | 'page-truncated'
  | 'app-shell';

export interface SnapshotWarning {
  kind: SnapshotWarningKind;
  message: string;
  ref?: string;
}

export interface Snapshot {
  url: string;
  title: string;
  engine: string;
  mode: SnapshotMode;
  /** LLM-ready text. Page content is wrapped in an explicit untrusted-data envelope. */
  text: string;
  /** Structured tree after mode filtering and redaction. */
  tree: RawNode[];
  /** Every ref present in the current page snapshot (not only the rendered subset). */
  refs: Record<string, RefInfo>;
  /** Estimated tokens of `text` (see `estimateTokens`). */
  tokens: number;
  /** Estimated tokens before budget truncation. */
  fullTokens: number;
  truncated: boolean;
  omittedNodes: number;
  warnings: SnapshotWarning[];
  diff?: { added: number; removed: number; changed: number; baseline: boolean };
}

export interface LinkInfo {
  text: string;
  href: string;
  rel?: string;
}

/** Raw page measurements used by the router's render-quality heuristics. */
export interface PageSignals {
  title: string;
  htmlBytes: number;
  bodyTextLength: number;
  scriptCount: number;
  noscriptTextLength: number;
  spaRootEmpty: boolean;
  jsRequiredMessage: boolean;
  interactiveCount: number;
  /** Custom elements (tag names with a dash) with no content: web components that need JS. */
  emptyCustomElements: number;
  /**
   * Script-populated containers (feed / log / listbox / grid, or aria-busy) that are empty and
   * rendered. Bare live regions, hidden containers and collapsed combobox popups are empty by
   * design and are not counted.
   */
  emptyDynamicContainers: number;
  /** `<iframe>` and `<frame>` elements. */
  iframeCount: number;
  /** Elements hosting an open shadow root. */
  openShadowRoots?: number;
  /** `<frameset>` elements (engines with the `frameset` gap escalate on these). */
  framesets?: number;
}
