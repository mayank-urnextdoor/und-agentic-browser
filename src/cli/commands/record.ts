/**
 * `und record <url> --out flow.json`: record a flow by using the page in the live view.
 * `und record export --to playwright flow.json`: print a Playwright Test spec for a flow.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { readEnvConfig } from '../../config.js';
import { createLiveBrowser } from '../../live/index.js';
import { exportPlaywright } from '../../record/export-playwright.js';
import { parseFlow, replayHint } from '../../record/flow.js';
import { Recorder } from '../../record/recorder.js';
import type { CliIO } from '../common.js';
import { engineFlag, normalizeUrl } from '../common.js';

export const RECORD_HELP = `und record <url> --out <flow.json>  Record a flow: use the page in the live view, press Done
und record export --to playwright <flow.json>   Print a Playwright Test spec for a flow

record options:
  --out <file>                        Where to write the flow (required)
  --name <text>                       Flow name (default: the URL)
  --engine chromium|cdp               Engine (default chromium)
  --port N                            Live view port (default random; always 127.0.0.1)
  --timeout <seconds>                 Recording time limit (default 1800)
  --allow-private-network             Permit localhost / private IPs
  Values you type are never recorded: each field becomes a {{variable}} for replay, named after
  the field (autocomplete, name, id, label). Secret fields (passwords, one-time codes, cards)
  are replayed from the local vault: --var password=secret:password with UND_SECRET_PASSWORD.

export options:
  --to playwright                     Target format (only playwright for now)
  --output <file>                     Write to a file instead of stdout
`;

async function cmdExport(argv: string[], io: CliIO): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: { to: { type: 'string' }, output: { type: 'string', short: 'o' }, title: { type: 'string' } },
  });
  const file = positionals[0];
  if (!file || positionals.length > 1) {
    io.stderr.write('und: usage: und record export --to playwright <flow.json>\n');
    return 2;
  }
  if ((v.to ?? 'playwright') !== 'playwright') {
    io.stderr.write('und: --to must be playwright\n');
    return 2;
  }
  const flow = parseFlow(fs.readFileSync(file, 'utf8'));
  const out = exportPlaywright(flow, { title: v.title });
  if (v.output) fs.writeFileSync(v.output, out);
  else io.stdout.write(out);
  return 0;
}

export async function cmdRecord(argv: string[], io: CliIO): Promise<number> {
  if (argv[0] === 'export') return cmdExport(argv.slice(1), io);
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: 'string', short: 'o' },
      name: { type: 'string' },
      engine: { type: 'string' },
      port: { type: 'string' },
      timeout: { type: 'string' },
      'allow-private-network': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    io.stdout.write(RECORD_HELP);
    return 0;
  }
  const url = positionals[0] !== undefined ? normalizeUrl(positionals[0]) : undefined;
  if (!url || positionals.length > 1 || !v.out) {
    io.stderr.write(`und: usage: und record <url> --out <flow.json>\n\n${RECORD_HELP}`);
    return 2;
  }
  const env = readEnvConfig();
  const { browser, live } = await createLiveBrowser({
    engine: engineFlag(v.engine, 'chromium'),
    memory: false,
    policy: { allowPrivateNetwork: v['allow-private-network'] === true || env.allowPrivateNetwork, hintStyle: 'cli' },
    live: { port: v.port ? Number(v.port) : 0 },
  });
  try {
    const page = await browser.newPage();
    const rec = new Recorder(page, { name: v.name ?? url, humanSteps: 'inline', human: live.hub.events });
    // Snapshot shortly after each human action: keeps refs fresh for locators and lets the
    // recorder derive assertions from what changed.
    let timer: NodeJS.Timeout | undefined;
    const onHuman = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void page.snapshot({ mode: 'full' }).catch(() => undefined), 700);
    };
    live.hub.events.on('human', onHuman);
    io.stderr.write(`live view: ${live.url}\nRecording. Use the page in the live view, then press Done.\n`);
    await page.goto(url);
    await page.snapshot({ mode: 'full' });
    const res = await page.handoff('Recording: perform the flow, then press Done', { timeoutMs: (v.timeout ? Number(v.timeout) : 1800) * 1000, snapshot: { mode: 'full' } });
    if (timer) clearTimeout(timer);
    live.hub.events.off('human', onHuman);
    rec.stop();
    const flow = rec.flow();
    fs.writeFileSync(v.out, JSON.stringify(flow, null, 2) + '\n');
    io.stderr.write(`recording ${res.outcome}: ${flow.steps.length} steps written to ${v.out}\n`);
    const hint = replayHint(flow);
    if (hint) io.stderr.write(`${hint}\n`);
    return 0;
  } finally {
    await live.close();
    await browser.close();
  }
}
