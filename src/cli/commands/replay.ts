/**
 * `und replay flow.json --var key=value`: deterministic replay with self-healing locators.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import type { UndBrowser } from '../../browser.js';
import { createBrowser } from '../../browser.js';
import { readEnvConfig } from '../../config.js';
import type { LiveView } from '../../live/index.js';
import { createLiveBrowser } from '../../live/index.js';
import type { ConfirmHandler } from '../../policy/gate.js';
import { approveWithin } from '../../policy/gate.js';
import { exactOrigin } from '../../policy/origin.js';
import { Policy } from '../../policy/policy.js';
import { SAFETY_HELP, SAFETY_OPTIONS, safetyPolicyOptions } from '../safety-flags.js';
import { parseFlow } from '../../record/flow.js';
import { formatReport, replayFlow } from '../../record/replay.js';
import type { CliIO } from '../common.js';
import { engineFlag, list, sanitizeForTerminal } from '../common.js';

export const REPLAY_HELP = `und replay <flow.json> [options]   Replay a recorded flow without an LLM (self-healing locators)

replay options:
  --var name=value                    Set a flow variable (repeatable; or UND_VAR_<NAME>)
  --engine chromium|cdp|auto          Engine (default: the flow's, else chromium)
  --timeout <seconds>                 Per-step timeout for finding elements and texts (default 10)
  --no-heal                           Fail instead of using fallback / fuzzy locators
  --on-handoff fail|skip|human        Hand-off steps (default fail; human with --live)
  --live                              Show the replay in the live view (needed for human steps)
  --port N                            Live view port
  --json                              Print the report as JSON
  --allow-private-network             Permit localhost / private IPs
  --approve-origin <origin>           Pre-approve confirmations (sensitive-action gate, Rule of Two) for
                                      actions that stay on this exact origin: scheme, host and port
                                      (https://app.example.com means port 443 only; a bare host name is
                                      read as https://). Repeatable / comma-separated. Each automatic
                                      approval is printed and audited. Uploads, downloads, exfiltration
                                      (taint) and write-scope checks are never pre-approved, and requests
                                      an approved action causes are checked on their own.

Sensitive steps (passwords, payments, uploads...) need a human: without --live or
--approve-origin they fail (fail closed); with --live they are approved in the live view.
Use secret:name values (UND_SECRET_<NAME> / UND_SECRETS_FILE) for passwords instead of
literal --var values, e.g.
  UND_SECRET_DEMO_PW=... und replay login.flow.json --var password=secret:demo_pw \
      --approve-origin https://app.example.com

${SAFETY_HELP}`;

export async function cmdReplay(argv: string[], io: CliIO): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      var: { type: 'string', multiple: true },
      engine: { type: 'string' },
      timeout: { type: 'string' },
      'no-heal': { type: 'boolean' },
      'on-handoff': { type: 'string' },
      live: { type: 'boolean' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      'allow-private-network': { type: 'boolean' },
      'approve-origin': { type: 'string', multiple: true },
      ...SAFETY_OPTIONS,
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    io.stdout.write(REPLAY_HELP);
    return 0;
  }
  const file = positionals[0];
  if (!file || positionals.length > 1) {
    io.stderr.write(`und: usage: und replay <flow.json> [--var name=value ...]\n\n${REPLAY_HELP}`);
    return 2;
  }
  const vars: Record<string, string> = {};
  for (const kv of v.var ?? []) {
    const i = kv.indexOf('=');
    if (i <= 0) {
      io.stderr.write(`und: --var expects name=value, got "${kv.slice(0, 40)}"\n`);
      return 2;
    }
    vars[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const onHandoff = v['on-handoff'] ?? (v.live ? 'human' : 'fail');
  if (onHandoff !== 'fail' && onHandoff !== 'skip' && onHandoff !== 'human') {
    io.stderr.write('und: --on-handoff must be fail, skip or human\n');
    return 2;
  }
  const flow = parseFlow(fs.readFileSync(file, 'utf8'));
  const env = readEnvConfig();
  const engine = engineFlag(v.engine, flow.engine ?? 'chromium');
  const approveOrigins: string[] = [];
  for (const o of list(v['approve-origin'])) {
    try {
      const { origin, note } = exactOrigin(o);
      if (note) io.stderr.write(`und: --approve-origin ${sanitizeForTerminal(note, { singleLine: true })}\n`);
      approveOrigins.push(origin);
    } catch (err) {
      io.stderr.write(`und: --approve-origin: ${sanitizeForTerminal((err as Error).message, { singleLine: true })}\n`);
      return 2;
    }
  }
  // Late-bound: the handler audits through the policy it belongs to.
  const holder: { policy?: Policy } = {};
  const confirm: ConfirmHandler | undefined = approveOrigins.length
    ? approveWithin({
        origins: approveOrigins,
        audit: { audit: (e) => holder.policy?.audit(e) },
        // Target names and URLs come from the page: never raw on a terminal.
        onApprove: (a, summary) =>
          io.stderr.write(`${sanitizeForTerminal(`und: pre-approved (--approve-origin): ${a.kind}${summary.target ? ` on ${summary.target}` : ''} at ${a.pageUrl || a.url || ''} [${summary.rules.join(', ')}]`, { singleLine: true })}\n`),
      })
    : undefined;
  const policyOptions = { allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork, ...safetyPolicyOptions(v, env.auditLog) };
  let policy: Policy | typeof policyOptions = policyOptions;
  if (confirm && !v.live) policy = holder.policy = new Policy({ ...policyOptions, confirm });
  let browser: UndBrowser;
  let live: LiveView | undefined;
  if (v.live) {
    ({ browser, live } = await createLiveBrowser({ engine, memory: false, policy, live: { port: v.port ? Number(v.port) : 0 } }));
    io.stderr.write(`live view: ${live.url}\n`);
    if (confirm) io.stderr.write('und: --approve-origin is ignored with --live (confirmations go to the live view)\n');
  } else browser = await createBrowser({ engine, memory: false, policy });
  try {
    const report = await replayFlow(flow, {
      browser,
      vars,
      heal: !v['no-heal'],
      stepTimeoutMs: (v.timeout ? Number(v.timeout) : 10) * 1000,
      onHandoff,
    });
    io.stdout.write(v.json ? JSON.stringify(report, null, 2) + '\n' : sanitizeForTerminal(formatReport(report)));
    return report.ok ? 0 : 1;
  } finally {
    await live?.close();
    await browser.close();
  }
}
