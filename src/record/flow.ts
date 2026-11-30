/**
 * Portable "flow" format: a recorded browser session that can be replayed without an LLM
 * (`und replay`) or exported to a Playwright Test script (`und record export`).
 *
 * Values typed into fields are stored as `{{variable}}` placeholders. Secret fields
 * (password, OTP, card) and anything a human typed during a hand-off never get a default:
 * they must be supplied at replay time (`--var name=value` or `UND_VAR_NAME`).
 */
import { z } from 'zod';
import { UndError } from '../errors.js';

export const FLOW_VERSION = 1;

const locator = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('css'), selector: z.string().min(1), source: z.enum(['testid', 'id', 'class', 'attr']).optional() }),
  z.object({ kind: z.literal('role'), role: z.string().min(1), name: z.string(), nth: z.number().int().min(0).optional() }),
  z.object({ kind: z.literal('text'), text: z.string().min(1) }),
  z.object({ kind: z.literal('path'), selector: z.string().min(1) }),
]);

const frameRef = z.object({ title: z.string().optional(), name: z.string().optional() });

const target = z.object({
  /** Human-readable, e.g. `button "Sign in"`. */
  description: z.string(),
  role: z.string().optional(),
  name: z.string().optional(),
  /** Ordered: the first is the primary locator, the rest are fallbacks used for self-healing. */
  locators: z.array(locator),
  /** The element lives in this iframe (matched by accessible name / title). */
  frame: frameRef.optional(),
});

const actor = z.enum(['agent', 'human']).optional();
const note = z.string().optional();

const baseSteps = [
  z.object({ type: z.literal('goto'), url: z.string().min(1), actor, note }),
  z.object({ type: z.literal('click'), target, actor, note }),
  z.object({ type: z.literal('fill'), target, value: z.string(), actor, note }),
  z.object({ type: z.literal('type'), target, value: z.string(), actor, note }),
  z.object({ type: z.literal('select'), target, values: z.array(z.string()), actor, note }),
  z.object({ type: z.literal('press'), key: z.string().min(1), target: target.optional(), actor, note }),
  z.object({ type: z.literal('scroll'), direction: z.enum(['up', 'down', 'left', 'right']).optional(), amount: z.number().optional(), actor, note }),
  z.object({ type: z.literal('wait'), ms: z.number().min(0).max(600_000).optional(), text: z.string().optional(), timeoutMs: z.number().optional(), note }),
  z.object({ type: z.literal('assert'), text: z.string().min(1), frame: frameRef.optional(), timeoutMs: z.number().optional(), note }),
  z.object({ type: z.literal('assertUrl'), includes: z.string().min(1), note }),
] as const;

const simpleStep = z.discriminatedUnion('type', [...baseSteps]);

const step = z.discriminatedUnion('type', [
  ...baseSteps,
  z.object({
    type: z.literal('handoff'),
    reason: z.string(),
    /** What the human did (informational; never replayed automatically). */
    humanSteps: z.array(simpleStep).optional(),
    note,
  }),
]);

const variable = z.object({ default: z.string().optional(), secret: z.boolean().optional(), description: z.string().optional() });

export const flowSchema = z.object({
  version: z.literal(FLOW_VERSION),
  name: z.string(),
  createdAt: z.string().optional(),
  engine: z.string().optional(),
  vars: z.record(z.string(), variable).default({}),
  steps: z.array(step),
});

export type Locator = z.infer<typeof locator>;
export type FlowTarget = z.infer<typeof target>;
export type FlowStep = z.infer<typeof step>;
export type SimpleFlowStep = z.infer<typeof simpleStep>;
export type FlowVariable = z.infer<typeof variable>;
export type Flow = z.infer<typeof flowSchema>;

/** Parse and validate a flow (JSON text or object). Throws UndError('INVALID_FLOW'). */
export function parseFlow(input: string | unknown): Flow {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new UndError('INVALID_FLOW', `flow is not valid JSON: ${(err as Error).message}`);
    }
  }
  const r = flowSchema.safeParse(raw);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new UndError('INVALID_FLOW', `invalid flow at ${first?.path.join('.') || '(root)'}: ${first?.message ?? 'unknown error'}`);
  }
  return r.data;
}

const VAR_RE = /\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g;

/** Variable names used in a string. */
export function varsIn(s: string): string[] {
  return [...s.matchAll(VAR_RE)].map((m) => m[1]!);
}

/** Make a variable name from a field label: "Email address" -> "email_address". */
export function varName(label: string | undefined, fallback = 'value'): string {
  const base = (label ?? '')
    .normalize('NFKD')
    .replace(/[^\w\s]/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .slice(0, 40);
  const n = base && /^[a-z_]/.test(base) ? base : base ? `v_${base}` : fallback;
  return n;
}

/**
 * Resolve variables: explicit values, then `UND_VAR_<NAME>` from the environment, then the
 * flow's defaults. Throws UndError('MISSING_VARIABLE') listing everything that is missing.
 */
export function resolveVars(flow: Flow, given: Record<string, string> = {}, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const used = new Set<string>();
  const visit = (s: FlowStep | SimpleFlowStep) => {
    if (s.type === 'goto') varsIn(s.url).forEach((v) => used.add(v));
    if (s.type === 'fill' || s.type === 'type') varsIn(s.value).forEach((v) => used.add(v));
    if (s.type === 'select') s.values.forEach((x) => varsIn(x).forEach((v) => used.add(v)));
    if (s.type === 'assert') varsIn(s.text).forEach((v) => used.add(v));
  };
  flow.steps.forEach(visit);
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of new Set([...used, ...Object.keys(flow.vars)])) {
    const v = given[name] ?? env[`UND_VAR_${name.toUpperCase()}`] ?? flow.vars[name]?.default;
    if (v === undefined) {
      if (used.has(name)) missing.push(name);
      continue;
    }
    out[name] = v;
  }
  if (missing.length) {
    throw new UndError('MISSING_VARIABLE', `missing value for variable(s): ${missing.join(', ')} (pass --var name=value or set UND_VAR_<NAME>)`);
  }
  return out;
}

export function substitute(s: string, vars: Record<string, string>): string {
  return s.replace(VAR_RE, (_m, name: string) => vars[name] ?? '');
}

/** One-line description of a step for reports and logs. Never includes variable values. */
export function describeStep(s: FlowStep): string {
  switch (s.type) {
    case 'goto':
      return `goto ${s.url}`;
    case 'click':
      return `click ${s.target.description}`;
    case 'fill':
    case 'type':
      return `${s.type} ${s.target.description} with ${varsIn(s.value).length ? s.value : JSON.stringify(s.value)}`;
    case 'select':
      return `select ${JSON.stringify(s.values)} in ${s.target.description}`;
    case 'press':
      return `press ${s.key}${s.target ? ` in ${s.target.description}` : ''}`;
    case 'scroll':
      return `scroll ${s.direction ?? 'down'}`;
    case 'wait':
      return s.text ? `wait for text ${JSON.stringify(s.text)}` : `wait ${s.ms ?? 0} ms`;
    case 'assert':
      return `assert text ${JSON.stringify(s.text)}`;
    case 'assertUrl':
      return `assert URL contains ${JSON.stringify(s.includes)}`;
    case 'handoff':
      return `hand-off to a human: ${s.reason}`;
  }
}
