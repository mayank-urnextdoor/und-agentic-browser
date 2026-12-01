/**
 * `und live <url>`: open a page with the live view and hand it to you. Press Done in the
 * live view to finish; the agent-side snapshot of where you ended up is printed.
 */
import { parseArgs } from 'node:util';
import { readEnvConfig } from '../../config.js';
import { createLiveBrowser } from '../../live/index.js';
import { sanitizeForTerminal } from '../../policy/untrusted.js';
import { SAFETY_HELP, SAFETY_OPTIONS, safetyPolicyOptions } from '../safety-flags.js';
import type { CliIO } from '../run.js';

export const LIVE_HELP = `und live <url> [options]          Open a page in the live view and take control (Done to finish)

live options:
  --engine chromium|cdp|auto          Engine (default chromium: screencast and input need CDP)
  --port N                            Live view port (default random; always 127.0.0.1)
  --reason <text>                     Hand-off reason shown in the live view
  --timeout <seconds>                 Hand-off timeout (default 900)
  --allow-private-network             Permit localhost / private IPs for the page
  --no-snapshot                       Do not print the final snapshot

${SAFETY_HELP}`;

export async function cmdLive(argv: string[], io: CliIO): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      engine: { type: 'string' },
      port: { type: 'string' },
      reason: { type: 'string' },
      timeout: { type: 'string' },
      'allow-private-network': { type: 'boolean' },
      'no-snapshot': { type: 'boolean' },
      ...SAFETY_OPTIONS,
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    io.stdout.write(LIVE_HELP);
    return 0;
  }
  const url = positionals[0];
  if (!url || positionals.length > 1) {
    io.stderr.write(`und: usage: und live <url> [options]\n\n${LIVE_HELP}`);
    return 2;
  }
  const env = readEnvConfig();
  const { browser, live } = await createLiveBrowser({
    engine: v.engine ?? 'chromium',
    memory: false,
    policy: { allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork, ...safetyPolicyOptions(v, env.auditLog) },
    live: { port: v.port ? Number(v.port) : 0 },
  });
  try {
    io.stderr.write(`live view: ${live.url}\n(the URL contains an access token; it only works on this machine)\n`);
    live.hub.events.on('pending', () => io.stderr.write(`waiting for approval in the live view: ${live.url}\n`));
    const page = await browser.newPage();
    await page.goto(url);
    await page.snapshot({ mode: 'interactive' });
    const res = await page.handoff(v.reason ?? 'Interactive session: use the page, then press Done', { timeoutMs: (v.timeout ? Number(v.timeout) : 900) * 1000 });
    io.stderr.write(`hand-off ${res.outcome}\n`);
    if (!v['no-snapshot']) io.stdout.write(sanitizeForTerminal(res.snapshot.text.endsWith('\n') ? res.snapshot.text : res.snapshot.text + '\n'));
    return res.outcome === 'done' ? 0 : 1;
  } finally {
    await live.close();
    await browser.close();
  }
}
