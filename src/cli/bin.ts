#!/usr/bin/env node
const argv = process.argv.slice(2);
const io = { stdout: process.stdout, stderr: process.stderr };

// `und mcp` is started by MCP clients that wait for `initialize`: go straight to the MCP
// command without loading the rest of the CLI (the browser layer loads on the first tool call).
const main: Promise<number> =
  argv[0] === 'mcp' ? import('./commands/mcp.js').then((m) => m.runMcpCommand(argv.slice(1), io)) : import('./run.js').then((m) => m.runCli(argv, io));

main.then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`und: fatal: ${(err as Error)?.stack ?? String(err)}\n`);
    process.exitCode = 1;
  },
);
