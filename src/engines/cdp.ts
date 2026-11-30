/**
 * `cdp` engine slot: drive any Chrome DevTools Protocol endpoint (Obscura, Lightpanda,
 * a remote/headful Chrome, a browser grid...) through `chromium.connectOverCDP`.
 *
 * Phase 1 provides a working generic connector so the router's lite → cdp → chromium
 * chain is real. Phase 2 owns: spawning/lifecycle of specific CDP engines, their
 * capability quirks (e.g. missing Fetch-domain interception or PDF), and health checks.
 * Capabilities here are conservative; a specific engine may override them.
 */
import { PlaywrightEngine } from './chromium.js';
import type { EngineCapabilities, EngineFactory } from './types.js';

export const CDP_CAPABILITIES: EngineCapabilities = { js: true, layout: true, screenshot: true, pdf: false, cdp: true };

async function probe(endpoint: string): Promise<{ ok: boolean; detail: string }> {
  if (/^wss?:/i.test(endpoint)) return { ok: true, detail: `${endpoint} (websocket; not probed)` };
  try {
    const res = await fetch(new URL('/json/version', endpoint), { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { ok: false, detail: `${endpoint} answered HTTP ${res.status}` };
    const info = (await res.json()) as { Browser?: string };
    return { ok: true, detail: `${endpoint} (${info.Browser ?? 'unknown browser'})` };
  } catch (err) {
    return { ok: false, detail: `${endpoint} unreachable: ${(err as Error).message}` };
  }
}

export const cdpFactory: EngineFactory = {
  name: 'cdp',
  cost: 10,
  capabilities: CDP_CAPABILITIES,
  description: 'Any CDP endpoint (Obscura, Lightpanda, remote Chrome) via connectOverCDP. Set UND_CDP_ENDPOINT.',
  async detect(config) {
    if (!config.cdpEndpoint) return { available: false, detail: 'no endpoint configured (UND_CDP_ENDPOINT / --cdp-endpoint)' };
    const p = await probe(config.cdpEndpoint);
    return { available: p.ok, detail: p.detail };
  },
  create: (config) => new PlaywrightEngine('cdp', 'connect', 10, CDP_CAPABILITIES, config),
};
