/**
 * Page mirror: streams what the agent's page looks like and forwards human input during a
 * hand-off.
 *
 * - chromium / cdp engines: a CDP session on the page. Frames come from
 *   `Page.startScreencast`; input goes through `Input.dispatchMouseEvent`,
 *   `Input.dispatchKeyEvent` and `Input.insertText`.
 * - other engines that can take screenshots: a JPEG every `intervalMs` (view only).
 * - engines without rendering (lite): no picture; the UI shows the snapshot instead.
 */
import type { CDPSession, Page } from 'playwright-core';
import type { UndPage } from '../browser.js';
import { PlaywrightSession } from '../engines/chromium.js';
import type { Session } from '../engines/types.js';
import type { DescribedElement } from '../record/describe.js';
import { describeFocusedExpression, describePointExpression } from '../record/describe.js';

export interface MirrorFrame {
  /** Base64 JPEG. */
  data: string;
  /** CSS pixel size of the page viewport the frame shows. */
  width: number;
  height: number;
  ts: number;
}

export type MirrorMode = 'screencast' | 'screenshots' | 'none';

export interface MirrorInfo {
  mode: MirrorMode;
  /** Human input can be forwarded (CDP available). */
  input: boolean;
  detail: string;
}

/** Human input from the live view. Coordinates are fractions (0..1) of the displayed frame. */
export type HumanInput =
  | { type: 'click'; x: number; y: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string }
  | { type: 'scroll'; dy: number; x?: number; y?: number };

/**
 * The Playwright page behind an engine session, if the session is Playwright-backed
 * (chromium, cdp and the managed obscura / lightpanda engines), via the session's public
 * `playwrightPage()` accessor. Used only to open a CDP session for screencast and input.
 */
export function playwrightPageOf(session: Session | undefined): Page | undefined {
  return session instanceof PlaywrightSession ? session.playwrightPage() : undefined;
}

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
};

export const ALLOWED_KEYS: ReadonlySet<string> = new Set(Object.keys(KEYS));

export class PageMirror {
  readonly page: UndPage;
  private session: Session | undefined;
  /** Session the latest sync asked for (set synchronously, so concurrent syncs attach once). */
  private target: Session | undefined;
  private cdp: CDPSession | undefined;
  private timer: NodeJS.Timeout | undefined;
  private info: MirrorInfo = { mode: 'none', input: false, detail: 'no page loaded yet' };
  private viewport = { width: 1280, height: 800 };
  private syncing: Promise<void> | undefined;
  private closed = false;

  constructor(
    page: UndPage,
    private readonly onFrame: (f: MirrorFrame) => void,
    private readonly onInfo: (i: MirrorInfo) => void,
    private readonly intervalMs = 1000,
  ) {
    this.page = page;
  }

  get state(): MirrorInfo {
    return this.info;
  }

  /** Re-attach if the page moved to another engine session. Cheap when nothing changed. */
  sync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const current = this.page.activeSession();
    if (current === this.target) return this.syncing ?? Promise.resolve();
    this.target = current;
    this.syncing = (this.syncing ?? Promise.resolve()).then(() => this.attach(current)).catch(() => undefined);
    return this.syncing;
  }

  private setInfo(i: MirrorInfo): void {
    this.info = i;
    this.onInfo(i);
  }

  private async detach(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const c = this.cdp;
    this.cdp = undefined;
    if (c) {
      await c.send('Page.stopScreencast').catch(() => undefined);
      await c.detach().catch(() => undefined);
    }
  }

  private async attach(session: Session | undefined): Promise<void> {
    await this.detach();
    this.session = session;
    if (!session || this.closed) {
      this.setInfo({ mode: 'none', input: false, detail: 'no page loaded yet' });
      return;
    }
    const pw = playwrightPageOf(session);
    if (pw && session.capabilities.cdp) {
      try {
        const cdp = await pw.context().newCDPSession(pw);
        this.cdp = cdp;
        this.viewport = pw.viewportSize() ?? this.viewport;
        cdp.on('Page.screencastFrame', (ev: { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } }) => {
          cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => undefined);
          const width = Math.round(ev.metadata.deviceWidth ?? this.viewport.width);
          const height = Math.round(ev.metadata.deviceHeight ?? this.viewport.height);
          this.viewport = { width, height };
          this.onFrame({ data: ev.data, width, height, ts: Date.now() });
        });
        await cdp.send('Page.enable');
        await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1600, maxHeight: 1600, everyNthFrame: 1 });
        // Screencast frames only arrive on paint: send the current picture straight away.
        const shot = (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 })) as { data: string };
        this.onFrame({ data: shot.data, width: this.viewport.width, height: this.viewport.height, ts: Date.now() });
        this.setInfo({ mode: 'screencast', input: true, detail: `CDP screencast (${session.engine})` });
        return;
      } catch (err) {
        await this.detach();
        this.session = session;
        this.setInfo({ mode: 'none', input: false, detail: `screencast unavailable: ${(err as Error).message.split('\n')[0]}` });
      }
    }
    if (session.capabilities.screenshot) {
      const tick = async () => {
        if (this.page.activeSession() !== session) return;
        try {
          const buf = await session.screenshot({ type: 'jpeg', quality: 60 });
          this.onFrame({ data: buf.toString('base64'), width: this.viewport.width, height: this.viewport.height, ts: Date.now() });
        } catch {
          /* page busy or navigating */
        }
      };
      this.timer = setInterval(() => void tick(), this.intervalMs);
      this.timer.unref();
      void tick();
      this.setInfo({ mode: 'screenshots', input: false, detail: `periodic screenshots (${session.engine}); input forwarding needs a CDP engine` });
      return;
    }
    this.setInfo({ mode: 'none', input: false, detail: `${session.engine} engine has no rendering; showing the snapshot only` });
  }

  private point(x: number, y: number): { x: number; y: number } {
    const fx = Math.min(1, Math.max(0, x));
    const fy = Math.min(1, Math.max(0, y));
    return { x: Math.round(fx * this.viewport.width), y: Math.round(fy * this.viewport.height) };
  }

  /** Describe the element at a frame point (before a human click), for the recorder and timeline. */
  async describeAt(x: number, y: number): Promise<DescribedElement | null> {
    const s = this.session;
    if (!s?.capabilities.js) return null;
    const p = this.point(x, y);
    return ((await this.describe(s, describePointExpression(p.x, p.y))) as DescribedElement | null) ?? null;
  }

  async describeFocused(): Promise<DescribedElement | null> {
    const s = this.session;
    if (!s?.capabilities.js) return null;
    return ((await this.describe(s, describeFocusedExpression())) as DescribedElement | null) ?? null;
  }

  /**
   * Describe for the human side: in the snapshot agent's world (so refs resolve), unredacted
   * and outside the agent's action window (the human's input is not an agent action).
   */
  private describe(s: Session, expr: string): Promise<unknown> {
    return (s.evaluateAgentWorld ? s.evaluateAgentWorld(expr) : s.evaluate(expr)).catch(() => null);
  }

  /** Forward one human input event to the page via CDP. */
  async input(ev: HumanInput): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) throw new Error('input forwarding is not available for this engine');
    switch (ev.type) {
      case 'click': {
        const p = this.point(ev.x, ev.y);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: 1 });
        break;
      }
      case 'scroll': {
        const p = this.point(ev.x ?? 0.5, ev.y ?? 0.5);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY: Math.max(-5000, Math.min(5000, ev.dy)) });
        break;
      }
      case 'text':
        await cdp.send('Input.insertText', { text: ev.text });
        break;
      case 'key': {
        const k = KEYS[ev.key];
        if (!k) throw new Error(`key not allowed: ${ev.key}`);
        const base = { key: ev.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
        await cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        break;
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.detach();
  }
}
