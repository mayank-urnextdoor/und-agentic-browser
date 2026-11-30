import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

/** Chromium tests run only when a Playwright Chromium build is installed. */
export const hasChromium: boolean = (() => {
  try {
    return fs.existsSync(process.env.UND_CHROMIUM_EXECUTABLE ?? chromium.executablePath());
  } catch {
    return false;
  }
})();

export function tmpDir(prefix = 'und-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Capture CLI output in memory. */
export function memoryIO() {
  let out = '';
  let err = '';
  return {
    io: { stdout: { write: (s: string) => (out += s) }, stderr: { write: (s: string) => (err += s) } },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}
