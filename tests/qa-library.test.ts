/**
 * Library QA regressions: DNS failures are NetworkErrors (not policy violations), refusal
 * hints per caller, engine typos, the small root export surface, approveWithin, and record
 * variable naming / replay hints, and the redaction warning's count.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  buildSnapshot,
  EngineUnavailableError,
  MemoryAuditLog,
  NavigationError,
  NetworkError,
  Policy,
  approveWithin,
  createBrowser,
  replayHint,
  variableLabel,
} from '../src/advanced.js';
import type { ConfirmationSummary, Flow, FlowTarget, GateAction } from '../src/advanced.js';
import * as root from '../src/index.js';
import { raw } from './qa-helpers.js';

describe('network errors are not policy violations', () => {
  const failing = async () => {
    throw Object.assign(new Error('getaddrinfo ENOTFOUND nope.invalid'), { code: 'ENOTFOUND' });
  };

  it('DNS failure: NetworkError (a NavigationError), audited as error, hint style per caller', async () => {
    const audit = new MemoryAuditLog();
    const policy = new Policy({ resolve: failing, audit });
    const d = await policy.checkUrl('https://nope.invalid/');
    expect(d).toMatchObject({ allowed: false, rule: 'dns', network: true });
    await expect(policy.assertUrl('https://nope.invalid/')).rejects.toBeInstanceOf(NetworkError);
    const b = await createBrowser({ engine: 'lite', policy, memory: false });
    try {
      const p = await b.newPage();
      const err = await p.goto('https://nope.invalid/').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toBeInstanceOf(NavigationError);
      expect((err as NetworkError).code).toBe('NETWORK_ERROR');
    } finally {
      await b.close();
    }
    const last = audit.entries.filter((e) => e.action === 'goto').pop()!;
    expect(last.outcome).toBe('error');
    const api = await new Policy().checkUrl('http://localhost:1/');
    expect(api.allowed === false && api.reason).toContain('set allowPrivateNetwork to permit');
    const cli = await new Policy({ hintStyle: 'cli' }).checkUrl('http://localhost:1/');
    expect(cli.allowed === false && cli.reason).toContain('pass --allow-private-network to permit');
  });

});

describe('library typing and errors', () => {
  it('an engine typo throws EngineUnavailableError with suggestions', async () => {
    const err = await createBrowser({ engine: 'chromum', memory: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect(err).toMatchObject({ code: 'ENGINE_UNAVAILABLE', known: false, engine: 'chromum' });
    expect((err as EngineUnavailableError).suggestions[0]).toBe('chromium');
  });

  it('root exports stay small; internals live in /advanced', () => {
    for (const internal of ['PinningProxy', 'HostScheduler', 'PAGE_AGENT_SOURCE', 'pageAgent', 'BaseSession', 'LiteEngine', 'safeFetch', 'TaintTracker', 'startServe']) {
      expect(internal in root).toBe(false);
    }
    for (const pub of ['createBrowser', 'Policy', 'approveWithin', 'sensitiveActionGate', 'NetworkError', 'ActionError', 'Recorder', 'replayFlow', 'RobotsTxt']) {
      expect(pub in root).toBe(true);
    }
  });
});

describe('approveWithin', () => {
  const summary = (rules: string[], destination?: string): ConfirmationSummary => ({ action: 'click', page: 'https://app.example/login', destination, data: [], rules, reasons: rules.map((r) => `because ${r}`), text: '' });
  const action = (pageUrl: string, kind: GateAction['kind'] = 'click'): GateAction => ({ kind, sessionId: 's', pageUrl });

  it('approves gate / Rule-of-Two confirmations for actions inside the origins only, and audits them', async () => {
    const audit = new MemoryAuditLog();
    const policy = new Policy({ audit });
    const approved: string[] = [];
    const h = approveWithin({ origins: ['https://app.example'], audit: policy, onApprove: (a) => approved.push(a.kind) });
    expect(await h(action('https://app.example/login'), 'r', summary(['gate', 'rule-of-two'], 'https://app.example/session'))).toBe('auto'); // approved by rule, not by a person: never pre-approves what the action sends
    expect(await h(action('https://app.example/login'), 'r', summary(['gate'], 'https://evil.example/collect'))).toBe(false);
    expect(await h(action('https://other.example/'), 'r', summary(['gate']))).toBe(false);
    expect(await h(action('https://app.example/login'), 'r', summary(['taint'], 'https://app.example/x'))).toBe(false);
    expect(await h(action('https://app.example/login', 'upload'), 'r', summary(['gate']))).toBe(false);
    expect(approved).toEqual(['click']);
    expect(audit.entries.filter((e) => e.rules?.includes('pre-approved'))).toHaveLength(1);
  });

  it('works as a Policy confirm handler (sync handlers allowed) and falls back for the rest', async () => {
    const fallback = (): boolean => true;
    const h = approveWithin({ origins: ['https://app.example'], fallback });
    expect(await h(action('https://elsewhere.example/'), 'r', summary(['gate']))).toBe(true);
    expect(() => approveWithin({ origins: [] })).toThrow(/at least one origin/);
  });
});

describe('record: variable names and replay hints', () => {
  const t = (over: Partial<FlowTarget> = {}): FlowTarget => ({ description: 'textbox', role: 'textbox', locators: [], ...over });
  const d = (over: Record<string, unknown>) => ({ tag: 'input', classes: [], css: [], inShadow: false, secret: false, ...over });

  it('names variables from the label, autocomplete, name, id before the role', () => {
    expect(variableLabel(t(), d({ type: 'password', id: 'password', secret: true }))).toBe('password');
    expect(variableLabel(t(), d({ autocomplete: 'current-password', nameAttr: 'pw_field' }))).toBe('password');
    expect(variableLabel(t(), d({ autocomplete: 'one-time-code' }))).toBe('otp');
    expect(variableLabel(t(), d({ nameAttr: 'email' }))).toBe('email');
    expect(variableLabel(t({ name: 'Work email' }), d({ nameAttr: 'email' }))).toBe('Work email');
    expect(variableLabel(t(), d({ id: 'react-123456', placeholder: 'Your name' }))).toBe('Your name');
    expect(variableLabel(t(), d({ type: 'password' }))).toBe('password');
    expect(variableLabel(t(), null)).toBe('textbox');
  });

  it('replay hint uses vault references for secret variables', () => {
    const flow: Flow = { version: 1, name: 'x', vars: { username: { default: 'demo' }, password: { secret: true }, otp: { secret: true }, note: {} }, steps: [] };
    const h = replayHint(flow)!;
    expect(h).toContain('--var password=secret:password');
    expect(h).toContain('--var otp=secret:otp');
    expect(h).toContain('--var note=...');
    expect(h).not.toContain('username');
    expect(h).toContain('UND_SECRET_PASSWORD');
  });
});

describe('redaction warning counts every redacted value', () => {
  it('the renderer counts secret fields the page agent masked; the page adds vault values it scrubbed', async () => {
    const html =
      '<html><head><title>Secrets</title></head><body><main><h1>Account</h1><p>Card on file 4111 1111 1111 1111. Your recovery word is Vault-Word-7c6b5a.</p>' +
      '<form><label>Password <input type="password" value="hunter2-secret"></label><label>OTP <input name="otp" value="123456"></label><label>Empty <input type="password"></label></form></main></body></html>';
    const r = buildSnapshot({ raw: raw(html), engine: 'lite' }).snapshot;
    // card (renderer) + password + OTP (masked by the page agent); the empty password field has nothing to redact
    expect(r.warnings.find((w) => w.kind === 'redacted')?.message).toBe('3 secret-looking value(s) were redacted');
    const server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const policy = new Policy({ allowPrivateNetwork: true });
    policy.safety.secrets.add('Vault-Word-7c6b5a'); // as after the agent typed secret:word somewhere
    const b = await createBrowser({ engine: 'lite', memory: false, policy });
    try {
      const p = await b.newPage();
      await p.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      const s = await p.snapshot();
      expect(s.text).toContain('[REDACTED]:secret');
      expect(s.text).not.toContain('Vault-Word');
      const shown = (s.text.replace(/^# - \[redacted\].*$/m, '').match(/\[REDACTED\]/g) ?? []).length;
      expect(shown).toBe(4);
      expect(s.warnings.filter((w) => w.kind === 'redacted').map((w) => w.message)).toEqual(['4 secret-looking value(s) were redacted']);
      expect(s.text).toContain('# - [redacted] 4 secret-looking value(s) were redacted');
    } finally {
      await b.close();
      server.close();
    }
  });
});
