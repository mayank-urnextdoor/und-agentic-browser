/** Shared helpers for the qa-*.test.ts suites: saved real-site-shaped fixtures run through the page agent. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from '../src/engines/lite.js';
import { buildSnapshot, createAgentState, pageAgent } from '../src/advanced.js';
import type { AgentCommand, RawSnapshot, SnapshotOptions } from '../src/advanced.js';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'qa');
export const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

export function md(html: string, url = 'https://site.test/'): string {
  return pageAgent(parseDocument(html), { cmd: 'markdown', layout: false, baseUrl: url }, createAgentState()) as string;
}
export function raw(html: string, url = 'https://site.test/', extra: Partial<Extract<AgentCommand, { cmd: 'snapshot' }>> = {}): RawSnapshot {
  return pageAgent(parseDocument(html), { cmd: 'snapshot', layout: false, includeHidden: false, maxTextLength: 4000, baseUrl: url, seed: 0, prefix: '', ...extra }, createAgentState()) as RawSnapshot;
}
export function snap(html: string, options: SnapshotOptions = {}, url = 'https://site.test/') {
  return buildSnapshot({ raw: raw(html, url), engine: 'lite', options }).snapshot;
}
