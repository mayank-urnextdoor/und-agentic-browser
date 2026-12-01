export { Policy, hostMatches, originMatches } from './policy.js';
export type { PolicyOptions, PolicyDecision, TaskScope, NetworkRequestInfo } from './policy.js';
export { allowAllGate, sensitiveActionGate, composeGates, WRITE_ACTIONS, autoDeny, allowAll, approveWithin, isPaymentProvider, PSP_HOSTS } from './gate.js';
export type {
  ActionKind,
  ActionTarget,
  FormContext,
  Gate,
  GateAction,
  GateVerdict,
  ConfirmHandler,
  ConfirmationSummary,
  ConfirmationData,
  SensitiveGateOptions,
  ApproveWithinOptions,
} from './gate.js';
export { JsonlAuditLog, MemoryAuditLog, nullAuditSink, redactAuditEntry, redactUrl, verifyAuditFile, chainHash, canonicalJson, GENESIS_HASH } from './audit.js';
export type { AuditEntry, AuditSink, AuditOutcome, AuditVerifyResult, JsonlAuditOptions } from './audit.js';
export { redact, redactText, redactHtml, REDACTED } from './redact.js';
export { isPublicIp, ipRange, systemResolver } from './ssrf.js';
export type { Resolver } from './ssrf.js';
export { looksLikeInjection, inspectFragment, escapeEnvelope, newEnvelope, wrapUntrusted, UNTRUSTED_TAG, UNTRUSTED_OPEN, UNTRUSTED_CLOSE, UNTRUSTED_NOTICE, ENVELOPE_TAG_REMOVED } from './untrusted.js';
export type { Envelope } from './untrusted.js';
export { matchesAnyOrigin, originOf } from './origin.js';
export { TaintTracker, decodedVariants, normaliseTaint } from './taint.js';
export type { TaintOptions, TaintHit } from './taint.js';
export { SecretVault, SecretRegistry, parseSecretRef, SECRET_MASK } from './secrets.js';
export type { SecretEntry } from './secrets.js';
export { SafetyState } from './risk.js';
export type { SafetyStatus, RuleOfTwoStatus } from './risk.js';
