import { describe, expect, it } from 'vitest';
import { scrubbedBrowserEnv } from '../src/net/browser-env.js';

describe('scrubbedBrowserEnv', () => {
  it('drops und secrets and API credentials, keeps ordinary variables', () => {
    const env = scrubbedBrowserEnv({
      PATH: '/usr/bin',
      HOME: '/home/u',
      LANG: 'en_US.UTF-8',
      UND_CHROMIUM_EXECUTABLE: '/opt/chrome',
      UND_SERVE_TOKEN: 'x',
      UND_SECRET_BANK: 'x',
      UND_SECRETS_FILE: '/s.json',
      UND_AUDIT_KEY: 'x',
      ANTHROPIC_API_KEY: 'x',
      OPENAI_API_KEY: 'x',
      AWS_SECRET_ACCESS_KEY: 'x',
      AWS_SESSION_TOKEN: 'x',
      GITHUB_TOKEN: 'x',
      STRIPE_SECRET: 'x',
      MY_SERVICE_API_KEY: 'x',
      DB_PASSWORD: 'x',
    });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'PATH', 'UND_CHROMIUM_EXECUTABLE']);
  });
});
