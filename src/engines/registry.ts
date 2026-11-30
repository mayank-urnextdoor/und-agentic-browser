/**
 * Engine registry. Built-in engines register here; phase-2 engines (or third parties)
 * call `registerEngine(factory)` and the router picks them up by cost.
 */
import { cdpFactory } from './cdp.js';
import { chromiumFactory } from './chromium.js';
import { liteFactory } from './lite.js';
import type { EngineAvailability, EngineCapabilities, EngineConfig, EngineFactory } from './types.js';

const factories = new Map<string, EngineFactory>();

export function registerEngine(factory: EngineFactory): void {
  factories.set(factory.name, factory);
}

export function unregisterEngine(name: string): void {
  factories.delete(name);
}

export function getEngineFactory(name: string): EngineFactory | undefined {
  return factories.get(name);
}

/** Registered factories sorted by cost (cheapest first). */
export function engineFactories(): EngineFactory[] {
  return [...factories.values()].sort((a, b) => a.cost - b.cost);
}

export interface EngineInfo extends EngineAvailability {
  name: string;
  cost: number;
  capabilities: EngineCapabilities;
  description: string;
}

export async function detectEngines(config: EngineConfig = {}): Promise<EngineInfo[]> {
  return Promise.all(
    engineFactories().map(async (f) => {
      const a = await f.detect(config).catch((err: Error) => ({ available: false, detail: err.message }));
      return { name: f.name, cost: f.cost, capabilities: f.capabilities, description: f.description, ...a };
    }),
  );
}

registerEngine(liteFactory);
registerEngine(cdpFactory);
registerEngine(chromiumFactory);
