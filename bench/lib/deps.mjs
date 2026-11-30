// Optional dependency loader. The bench has no hard dependencies; playwright-core and js-tiktoken are
// looked up in this order:
//   1. normal resolution from bench/ (e.g. after `npm install` inside bench/, or in the parent repo)
//   2. $BENCH_DEPS/node_modules  (a throwaway install outside the repo, see README)
//   3. the parent repo's node_modules
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const benchDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function loadOptional(name) {
  try {
    const m = await import(name);
    return { mod: m, from: 'node resolution' };
  } catch { /* fall through */ }
  const roots = [process.env.BENCH_DEPS, path.join(benchDir, '..'), benchDir].filter(Boolean);
  for (const root of roots) {
    try {
      const req = createRequire(path.join(root, 'noop.js'));
      const resolved = req.resolve(name);
      const m = await import(pathToFileURL(resolved).href);
      return { mod: m, from: resolved };
    } catch { /* try next */ }
  }
  return null;
}

export function versionOf(name) {
  const roots = [benchDir, process.env.BENCH_DEPS, path.join(benchDir, '..')].filter(Boolean);
  for (const root of roots) {
    try {
      const req = createRequire(path.join(root, 'noop.js'));
      return req(`${name}/package.json`).version;
    } catch { /* next */ }
  }
  return null;
}
