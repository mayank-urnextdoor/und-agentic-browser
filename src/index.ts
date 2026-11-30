/**
 * und-agentic-browser public API.
 *
 *   const browser = await createBrowser({ engine: 'auto' });
 *   const page = await browser.newPage();
 *   await page.goto('https://example.com');
 *   const snap = await page.snapshot({ mode: 'interactive' });
 *   await page.click('e3');
 */
export { createBrowser, UndBrowser, UndPage } from './browser.js';
export type { BrowserOptions, NavigationResult, PageOptions } from './browser.js';

export { Router, RouterMemory, assessRender, DEFAULT_THRESHOLDS } from './router.js';
export type { RouterDecision, RouterAttempt, RouterOptions, RouterEngine, RenderAssessment, RenderThresholds, MemoryEntry } from './router.js';

export * from './engines/types.js';
export { registerEngine, unregisterEngine, getEngineFactory, engineFactories, detectEngines } from './engines/registry.js';
export type { EngineInfo } from './engines/registry.js';
export { BaseSession } from './engines/base-session.js';
export { LiteEngine, LiteSession, liteFactory, LITE_CAPABILITIES } from './engines/lite.js';
export { PlaywrightEngine, PlaywrightSession, chromiumFactory, CHROMIUM_CAPABILITIES } from './engines/chromium.js';
export { cdpFactory, CDP_CAPABILITIES } from './engines/cdp.js';

export * from './snapshot/types.js';
export { buildSnapshot, collectRefs } from './snapshot/render.js';
export type { SnapshotHistory, BuildSnapshotInput, BuildSnapshotOutput } from './snapshot/render.js';
export { pageAgent, agentExpression, createAgentState, PAGE_AGENT_SOURCE } from './snapshot/page-agent.js';
export type { AgentCommand, AgentState } from './snapshot/page-agent.js';
export { estimateTokens } from './snapshot/tokens.js';

export * from './policy/index.js';

export { safeFetch, policyAgent } from './net/http.js';
export type { SafeFetchOptions, SafeFetchResult } from './net/http.js';
export { RobotsTxt, RobotsCache } from './net/robots.js';
export { HostRateLimiter } from './net/rate-limit.js';

export * from './errors.js';
export { readEnvConfig, defaultCacheDir } from './config.js';
export type { EnvConfig } from './config.js';
export { VERSION, DEFAULT_USER_AGENT, BROWSER_UA_SUFFIX, PRODUCT_TOKEN, PROJECT_URL } from './version.js';

export * from './live/index.js';
export * from './record/index.js';
