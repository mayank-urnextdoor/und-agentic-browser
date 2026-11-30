// Container health check. Default: und serve's unauthenticated /healthz on UND_SERVE_PORT.
// Set UND_HEALTHCHECK_URL for other entrypoints (e.g. the MCP HTTP server).
const url = process.env.UND_HEALTHCHECK_URL ?? `http://127.0.0.1:${process.env.UND_SERVE_PORT ?? '9222'}/healthz`;
try {
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  process.exit(res.ok ? 0 : 1);
} catch {
  process.exit(1);
}
