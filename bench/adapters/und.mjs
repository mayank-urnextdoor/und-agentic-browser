// Adapter for und-agentic-browser's own snapshot.
// Contract (see bench/README.md): snapshot(url, opts) -> the exact text an agent receives;
// optional close(), labelPatterns, info. Build the library first: `npm run build`.
export * from '../../dist/bench-adapter.js';
