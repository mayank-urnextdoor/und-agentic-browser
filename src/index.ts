/**
 * und-agentic-browser public API.
 *
 *   const browser = await createBrowser({ engine: 'auto' });
 *   try {
 *     const page = await browser.newPage();
 *     await page.goto('https://example.com');
 *     const snap = await page.snapshot({ mode: 'interactive' });
 *     await page.click('e3');
 *   } finally {
 *     await browser.close(); // required: engines run child processes that keep Node alive
 *   }
 *
 * This entry point is the documented, stable surface: browser and pages, the safety layer
 * (Policy, gates, confirmations, audit, secrets, untrusted-content envelopes), errors, the
 * live view and record/replay. Building blocks (engine classes and factories, the router, the
 * snapshot agent, the network layer, taint internals) live in `und-agentic-browser/advanced`;
 * Web Bot Auth in `/identity`, the CDP endpoint in `/serve`, the MCP server in `/mcp`.
 */
export { createBrowser, UndBrowser, UndPage } from './browser.js';
export type {
  BrowserOptions,
  EngineName,
  NavigationResult,
  PageOptions,
  PageActionEvent,
  PageActionOutcome,
  PageNavigateEvent,
  PageHandoffEvent,
  PageEventMap,
  ActionHook,
  ActionHookContext,
  HandoffHandler,
  HandoffOptions,
  HandoffRequest,
  HandoffResult,
} from './browser.js';
export type { RouterDecision, RouterAttempt } from './router.js';

export type * from './engines/types.js';
export { detectEngines } from './engines/registry.js';
export type { EngineInfo } from './engines/registry.js';

export type * from './snapshot/types.js';

export { Policy, hostMatches, originMatches } from './policy/policy.js';
export type { PolicyOptions, PolicyDecision, TaskScope, NetworkRequestInfo } from './policy/policy.js';
export { allowAllGate, sensitiveActionGate, composeGates, WRITE_ACTIONS, autoDeny, allowAll, approveWithin, isPaymentProvider, PSP_HOSTS } from './policy/gate.js';
export type {
  ActionKind,
  ActionTarget,
  FormContext,
  Gate,
  GateAction,
  GateVerdict,
  ConfirmAnswer,
  ConfirmHandler,
  ConfirmationSummary,
  ConfirmationData,
  SensitiveGateOptions,
  ApproveWithinOptions,
} from './policy/gate.js';
export { JsonlAuditLog, MemoryAuditLog, nullAuditSink, redactAuditEntry, redactUrl, verifyAuditFile } from './policy/audit.js';
export type { AuditEntry, AuditSink, AuditOutcome, AuditVerifyResult, JsonlAuditOptions } from './policy/audit.js';
export { redact, redactText, redactHtml, REDACTED } from './policy/redact.js';
export { isPublicIp } from './policy/ssrf.js';
export type { Resolver } from './policy/ssrf.js';
export { looksLikeInjection, inspectFragment, escapeEnvelope, newEnvelope, wrapUntrusted, UNTRUSTED_TAG, UNTRUSTED_OPEN, UNTRUSTED_CLOSE, UNTRUSTED_NOTICE, ENVELOPE_TAG_REMOVED } from './policy/untrusted.js';
export type { Envelope } from './policy/untrusted.js';
export { matchesAnyOrigin, originOf } from './policy/origin.js';
export { SecretVault, parseSecretRef, SECRET_MASK } from './policy/secrets.js';
export type { SecretEntry } from './policy/secrets.js';
export type { TaintOptions, TaintHit } from './policy/taint.js';
export type { SafetyStatus, RuleOfTwoStatus } from './policy/risk.js';

export { RobotsTxt } from './net/robots.js';

export * from './errors.js';
export { readEnvConfig, defaultCacheDir } from './config.js';
export type { EnvConfig } from './config.js';
export { VERSION, DEFAULT_USER_AGENT, BROWSER_UA_SUFFIX, PRODUCT_TOKEN, PROJECT_URL } from './version.js';

export * from './live/index.js';
export { Recorder, replayFlow, formatReport, formatLocator, exportPlaywright, parseFlow, resolveVars, substitute, varsIn, varName, describeStep, replayHint, flowSchema, FLOW_VERSION } from './record/index.js';
export type {
  RecorderOptions,
  HumanActionEvent,
  HumanEventSource,
  ReplayOptions,
  ReplayReport,
  StepResult,
  StepStatus,
  PlaywrightExportOptions,
  Flow,
  FlowStep,
  FlowTarget,
  FlowVariable,
  Locator,
  SimpleFlowStep,
} from './record/index.js';
