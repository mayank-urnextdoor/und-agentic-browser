// Container health check, aware of what the container runs (read from PID 1's command line):
//   und serve       GET /healthz on UND_SERVE_PORT (default 9222): unauthenticated, no data
//   und mcp --http  the MCP endpoint answers HTTP at all (401 without a token is healthy);
//                   port from --port, else 8931
//   anything else   one-shot commands (fetch, doctor, ...): nothing to probe, healthy
// UND_HEALTHCHECK_URL overrides all of this (any HTTP answer below 500 is healthy).
import fs from 'node:fs';

function argv() {
  try {
    return fs.readFileSync('/proc/1/cmdline', 'utf8').split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function flag(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i]?.startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

async function probe(url, ok) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    process.exit(ok(res.status) ? 0 : 1);
  } catch {
    process.exit(1);
  }
}

const args = argv();
const cmd = args.find((a) => ['serve', 'mcp', 'fetch', 'scrape', 'doctor', 'engines', 'replay', 'record', 'live', 'identity', 'audit'].includes(a));
if (process.env.UND_HEALTHCHECK_URL) await probe(process.env.UND_HEALTHCHECK_URL, (s) => s < 500);
else if (cmd === undefined || cmd === 'serve') {
  const port = flag(args, '--port') ?? process.env.UND_SERVE_PORT ?? '9222';
  await probe(`http://127.0.0.1:${port}/healthz`, (s) => s === 200);
} else if (cmd === 'mcp') {
  if (!args.includes('--http')) process.exit(0); // stdio: no port to probe
  const port = flag(args, '--port') ?? '8931';
  await probe(`http://127.0.0.1:${port}/mcp`, (s) => s < 500);
} else process.exit(0);
