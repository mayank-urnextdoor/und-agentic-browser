/**
 * Engine registry. Built-in engines register here; phase-2 engines (or third parties)
 * call `registerEngine(factory)` and the router picks them up by cost.
 */
import { readEnvConfig } from '../config.js';
import { cdpFactory } from './cdp.js';
import { chromiumFactory } from './chromium.js';
import { lightpandaFactory } from './lightpanda.js';
import { liteFactory } from './lite.js';
import { obscuraFactory } from './obscura.js';
import type { EngineAvailability, EngineCapabilities, EngineConfig, EngineFactory, EngineGap } from './types.js';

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
  gaps?: readonly EngineGap[];
  knownGaps?: readonly string[];
}

export async function detectEngines(config: EngineConfig = {}): Promise<EngineInfo[]> {
  const disabled = new Set(readEnvConfig().disabledEngines);
  return Promise.all(
    engineFactories().map(async (f) => {
      const a = disabled.has(f.name)
        ? { available: false, detail: 'disabled (UND_DISABLE_ENGINES)' }
        : await f.detect(config).catch((err: Error) => ({ available: false, detail: err.message }));
      const info: EngineInfo = { name: f.name, cost: f.cost, capabilities: f.capabilities, description: f.description, ...a };
      if (f.gaps) info.gaps = f.gaps;
      if (f.knownGaps) info.knownGaps = f.knownGaps;
      return info;
    }),
  );
}

registerEngine(liteFactory);
registerEngine(cdpFactory);
registerEngine(chromiumFactory);
// Managed fast engines: available only when their binary is found.
registerEngine(obscuraFactory);
registerEngine(lightpandaFactory);
